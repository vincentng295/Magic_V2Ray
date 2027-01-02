package com.huskydg.magicv2ray;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.TrafficStats;
import android.net.Uri;
import android.os.Process;
import android.system.OsConstants;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.Iterator;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

/**
 * JavaScript bridge exposed to the WebUI as {@code window.ksu}.
 *
 * It implements the subset of the KernelSU WebUI API the Magic V2Ray UI uses
 * (exec, listPackages, getPackagesInfo) with the same signatures and result
 * formats, so webroot code written for the module's KSU WebUI runs unchanged.
 * Everything here runs as root-capable code: the WebView that hosts it must
 * only ever load the app's own bundled pages (see MainActivity).
 */
final class KsuBridge {

    private static final Pattern CB_RE = Pattern.compile("^[A-Za-z0-9_]{1,64}$");
    private static final Pattern ENV_KEY_RE = Pattern.compile("^[A-Za-z_][A-Za-z0-9_]*$");
    private static final Pattern IFACE_RE = Pattern.compile("^[A-Za-z0-9_.:-]{1,15}$");
    private static final ExecutorService POOL = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "ksu-exec");
        t.setDaemon(true);
        return t;
    });

    /** Posts to the main thread. Unlike View.post it also runs for a WebView that is not attached to a window (see ExternalHeadless). */
    private static final android.os.Handler MAIN = new android.os.Handler(android.os.Looper.getMainLooper());

    private final Context ctx;
    /** The host activity, or null when the WebView runs without one (ExternalHeadless): nothing that needs a screen works then. */
    private final Activity activity;
    private final WebView web;

    KsuBridge(Activity activity, WebView web) {
        this(activity, activity, web);
    }

    KsuBridge(Context ctx, Activity activity, WebView web) {
        this.ctx = ctx;
        this.activity = activity;
        this.web = web;
        HttpBridge.useCurl(ctx);
    }

    /** ksu.exec(command, optionsJson, callbackName) -> window[callbackName](errno, stdout, stderr). */
    @JavascriptInterface
    public void exec(final String command, final String options, final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        final String script = buildScript(command == null ? "" : command, options);
        POOL.execute(() -> {
            RootShell.Result r = null;
            if (RunMode.isNonRoot(ctx)) {          // no root engine without root: drive the VpnService
                r = VpnController.intercept(ctx.getApplicationContext(), activity, command);
            }
            if (r == null) r = RootShell.run(script, 0);
            final String js = "window['" + callback + "']&&window['" + callback + "']("
                    + r.code + "," + JSONObject.quote(r.out) + "," + JSONObject.quote(r.err) + ")";
            MAIN.post(() -> web.evaluateJavascript(js, null));
        });
    }

    /**
     * ksu.httpRequest(optionsJson, callbackName) -> window[callbackName](code, body, metaJson).
     * The WebUI's replacement for curl; options and result are described in {@link HttpBridge}.
     * code 0 = ok, 1 = failed (metaJson.error says why). Runs in the app process, off the UI thread.
     */
    @JavascriptInterface
    public void httpRequest(final String options, final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        POOL.execute(() -> {
            HttpBridge.Reply r = HttpBridge.request(options);
            deliver(callback, r.code, r.body, r.meta);
        });
    }

    /**
     * ksu.latencyProbe(socksHost, socksPort, callbackName) -> window[callbackName](ms).
     * Non-root "Network Latency" sample through xray's loopback SOCKS inbound on a kept-alive
     * connection (see {@link LatencyProbe}); ms = -1 on failure. Loopback addresses only.
     */
    @JavascriptInterface
    public void latencyProbe(final String host, final int port, final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        POOL.execute(() -> {
            long ms = LatencyProbe.probe(host == null ? "" : host, port);
            final String js = "window['" + callback + "']&&window['" + callback + "'](" + ms + ")";
            MAIN.post(() -> web.evaluateJavascript(js, null));
        });
    }

    /** ksu.latencyProbeReset(): drops the kept-alive latency connection (tab closed). */
    @JavascriptInterface
    public void latencyProbeReset() {
        POOL.execute(LatencyProbe::reset);
    }

    /**
     * ksu.httpDownload(optionsJson, callbackName) -> window[callbackName](code, path, metaJson).
     * Like httpRequest, but the body is streamed into a file in the app cache and {@code path} is that
     * file. The caller moves it into place and removes it.
     */
    @JavascriptInterface
    public void httpDownload(final String options, final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        final Context app = ctx.getApplicationContext();
        POOL.execute(() -> {
            HttpBridge.Reply r = HttpBridge.download(app, options);
            deliver(callback, r.code, r.body, r.meta);
        });
    }

    private String buildScript(String command, String options) {
        StringBuilder sb = new StringBuilder();
        // busybox applets (<moddir>/bin, root or non-root) come after the system tools in PATH
        sb.append("export PATH=\"$PATH:").append(NonRootEnv.activeModdir(ctx)).append("/bin\"\n");
        try {
            JSONObject o = new JSONObject(options == null || options.isEmpty() ? "{}" : options);
            JSONObject env = o.optJSONObject("env");
            if (env != null) {
                Iterator<String> it = env.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    if (ENV_KEY_RE.matcher(k).matches()) {
                        sb.append("export ").append(k).append('=').append(RootShell.sq(env.optString(k))).append('\n');
                    }
                }
            }
            String cwd = o.optString("cwd", "");
            if (!cwd.isEmpty()) sb.append("cd ").append(RootShell.sq(cwd)).append(" || exit 1\n");
        } catch (JSONException ignored) {
        }
        return sb.append(command).toString();
    }

    /** ksu.listPackages(type) -> JSON array of package names. type: all | user | system. */
    @JavascriptInterface
    public String listPackages(String type) {
        PackageManager pm = ctx.getPackageManager();
        JSONArray arr = new JSONArray();
        List<ApplicationInfo> apps = pm.getInstalledApplications(0);
        for (ApplicationInfo ai : apps) {
            boolean system = (ai.flags & ApplicationInfo.FLAG_SYSTEM) != 0;
            if ("user".equals(type) && system) continue;
            if ("system".equals(type) && !system) continue;
            arr.put(ai.packageName);
        }
        return arr.toString();
    }

    /** ksu.getPackagesInfo(jsonArrayOfNames) -> JSON array of {packageName, appLabel, isSystem, uid, versionName, versionCode}. */
    @JavascriptInterface
    public String getPackagesInfo(String namesJson) {
        PackageManager pm = ctx.getPackageManager();
        JSONArray out = new JSONArray();
        try {
            JSONArray names = new JSONArray(namesJson);
            for (int i = 0; i < names.length(); i++) {
                String pkg = names.optString(i, "");
                if (pkg.isEmpty()) continue;
                try {
                    PackageInfo pi = pm.getPackageInfo(pkg, 0);
                    ApplicationInfo ai = pi.applicationInfo;
                    if (ai == null) continue;
                    JSONObject o = new JSONObject();
                    o.put("packageName", pkg);
                    o.put("appLabel", String.valueOf(pm.getApplicationLabel(ai)));
                    o.put("versionName", pi.versionName == null ? "" : pi.versionName);
                    o.put("versionCode", pi.versionCode);
                    o.put("isSystem", (ai.flags & ApplicationInfo.FLAG_SYSTEM) != 0);
                    o.put("uid", ai.uid);
                    out.put(o);
                } catch (PackageManager.NameNotFoundException ignored) {
                }
            }
        } catch (JSONException ignored) {
        }
        return out.toString();
    }

    /**
     * Geo databases (Routing settings): opens the system file picker and installs the chosen .dat file into
     * location_assets. {@code target} = name to store it as, or "" to keep the file's name. Callback gets
     * (0, name, "") on success, (1, name, reason) otherwise ("cancelled" when the picker was dismissed).
     */
    @JavascriptInterface
    public void importGeoFile(final String target, final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches() || !(activity instanceof MainActivity)) return;
        final String t = target == null ? "" : target;
        if (!t.isEmpty() && !GeoAssets.NAME_RE.matcher(t).matches()) return;
        activity.runOnUiThread(() -> ((MainActivity) activity).pickGeoFile(t, callback));
    }

    /** Where user geo databases live (root: under /data/adb, so only a root shell can list it). */
    @JavascriptInterface
    public String assetsdir() {
        return GeoAssets.dir(ctx);
    }

    /** Save dialog for a text file; callback(0) saved, callback(1) cancelled / failed. */
    @JavascriptInterface
    public void saveTextFile(final String name, final String text, final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches() || !(activity instanceof MainActivity)) return;
        final String safe = (name == null ? "hosts.txt" : name).replaceAll("[^A-Za-z0-9._-]", "_");
        activity.runOnUiThread(() -> ((MainActivity) activity).saveTextFile(safe, text == null ? "" : text, callback));
    }

    /**
     * "Export app logs": builds the zip (LogExporter) from the files the WebUI composed
     * ({name: text} JSON: settings.txt, config.txt) plus the logs / device info collected here,
     * then saves it to Download/MagicV2Ray. Callback gets (0, "Download/MagicV2Ray/<file>", "") on
     * success, (1, "", reason) on failure, (1, "", "cancelled") when the save dialog was dismissed
     * (Android 9 and older only).
     */
    @JavascriptInterface
    public void exportLogs(final String filesJson, final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        POOL.execute(() -> {
            java.io.File zip = null;
            try {
                zip = LogExporter.build(ctx.getApplicationContext(), filesJson);
                String where = LogExporter.saveToDownloads(ctx.getApplicationContext(), zip);
                if (where == null && activity instanceof MainActivity) {   // Android 9-: ask where to save
                    final java.io.File pending = zip;
                    zip = null;                                            // MainActivity deletes it
                    activity.runOnUiThread(() -> ((MainActivity) activity).saveZipFile(pending, callback));
                    return;
                }
                deliver(callback, 0, where == null ? "" : where, "");
            } catch (Exception e) {
                deliver(callback, 1, "", String.valueOf(e.getMessage()));
            } finally {
                if (zip != null) {
                    //noinspection ResultOfMethodCallIgnored
                    zip.delete();
                }
            }
        });
    }

    /** The URL of a pending deep link ("" if none); returns it once. */
    @JavascriptInterface
    public String takePendingLink() {
        String u = MainActivity.pendingLink;
        MainActivity.pendingLink = null;
        return u == null ? "" : u;
    }

    // ------------------------------------------------ external control (see ExternalSession)

    /** The connect request parked by a deep link / intent / broadcast as JSON ("" if none); returns it once. */
    @JavascriptInterface
    public String takeExternalRequest() {
        return ExternalSession.take(ctx.getApplicationContext());
    }

    /** {"active":false} or the running external session (name, uri, caller, callerLabel, exclude, wasRunning). */
    @JavascriptInterface
    public String extState() {
        return ExternalSession.state(ctx.getApplicationContext()).toString();
    }

    /** The WebUI wrote the external config and the base copy: remember the session. */
    @JavascriptInterface
    public boolean extBegin(String json) {
        return ExternalSession.begin(ctx.getApplicationContext(), json);
    }

    /** Ends the session and puts the previous node back. Callback gets (0, "", ""). */
    @JavascriptInterface
    public void extEnd(final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        POOL.execute(() -> {
            ExternalSession.end(ctx.getApplicationContext());
            deliver(callback, 0, "", "");
        });
    }

    /** The session lost its engine: drop it without touching the engine. Callback gets (0|1, "", ""), 0 = dropped. */
    @JavascriptInterface
    public void extAbandon(final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        POOL.execute(() -> deliver(callback, ExternalSession.abandon(ctx.getApplicationContext()) ? 0 : 1, "", ""));
    }

    /**
     * API level 3: puts the custom .dat files that came with the request (staged under {@code stageId}) into the session
     * directory. Callback gets (0, "", "") or (1, "", reason).
     */
    @JavascriptInterface
    public void extInstallAssets(final String stageId, final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        POOL.execute(() -> {
            String err = ExternalSession.installAssets(ctx.getApplicationContext(), stageId);
            deliver(callback, err == null ? 0 : 1, "", err == null ? "" : err);
        });
    }

    /** The request was denied, failed or is done: deletes whatever of it is still staged. No-op for an unknown id. */
    @JavascriptInterface
    public void extDiscardStage(final String stageId) {
        if (stageId == null || stageId.isEmpty()) return;
        POOL.execute(() -> ExternalSession.discardStage(ctx.getApplicationContext(), stageId));
    }

    /** Where an external session keeps its files (RAM under /dev in root mode, the cache dir otherwise). Never the data dir. */
    @JavascriptInterface
    public String overrideDir() {
        return ExternalSession.overrideDir(ctx.getApplicationContext());
    }

    /** Apps trusted to connect without a prompt, as JSON [{pkg,label,since,installed}]. */
    @JavascriptInterface
    public String trustList() {
        return ExternalSession.trustedJson(ctx.getApplicationContext()).toString();
    }

    /** "Always trust this app": only for the caller of the request that was just taken, and only if it is trustable. */
    @JavascriptInterface
    public boolean trustAdd(String pkg) {
        return ExternalSession.trust(ctx.getApplicationContext(), pkg);
    }

    /** What the verified app {@code pkg} may read of the user's nodes: "" | "anonymous" | "full" (see ExternalNodes). */
    @JavascriptInterface
    public String nodeAccessLevel(String pkg) {
        return ExternalNodes.accessLevel(ctx.getApplicationContext(), pkg);
    }

    /** The activity log of one app ("App permission" > log), newest first: [{ts, k, d}]. */
    @JavascriptInterface
    public String appLog(String pkg) {
        return ExternalAppLog.list(ctx.getApplicationContext(), pkg).toString();
    }

    /** Adds an entry to an app's log (kind codes: see ExternalAppLog). Only for a package name. */
    @JavascriptInterface
    public void appLogAdd(String pkg, String kind, String detail) {
        if (pkg == null || !pkg.matches("[A-Za-z0-9_.]{1,255}") || kind == null || !kind.matches("[a-z_]{1,32}")) return;
        ExternalAppLog.add(ctx.getApplicationContext(), pkg, kind, detail);
    }

    @JavascriptInterface
    public void appLogClear(String pkg) {
        ExternalAppLog.clear(ctx.getApplicationContext(), pkg);
    }

    @JavascriptInterface
    public void trustRemove(String pkg) {
        ExternalSession.untrust(ctx.getApplicationContext(), pkg);
    }

    /**
     * Called by the WebUI when it has no external request left to handle. Only the headless host
     * (ExternalHeadless) reacts: it shuts its hidden WebView down. In the normal screen it does nothing.
     */
    @JavascriptInterface
    public void headlessIdle() {
        if (activity != null) return;
        ExternalHeadless.onIdle();
    }

    /** Sends the app to the background, which returns the user to the app that asked for a connection. */
    @JavascriptInterface
    public void moveToBack() {
        if (activity == null) return;      // headless: there is no screen to step back from
        activity.runOnUiThread(() -> activity.moveTaskToBack(true));
    }

    /** Opens a provider website in the sandboxed mini browser (https only; the page gets no bridge). */
    @JavascriptInterface
    public void openProvider(final String url, final String category, final String nodesJson) {
        if (url == null || category == null || !url.matches("(?i)^https://\\S+$")) return;
        if (activity == null) return;      // headless host: no screen
        activity.runOnUiThread(() -> ProviderBrowserActivity.start(activity, url, category, nodesJson));
    }

    /** Persists a provider category's node list so a home-screen shortcut can show it without the WebUI. */
    @JavascriptInterface
    public void storeProviderNodes(final String category, final String nodesJson) {
        if (category == null || nodesJson == null) return;
        ProviderBrowserActivity.storeNodes(ctx, category, nodesJson);
    }

    /** Asks the launcher to pin a home-screen shortcut that opens the provider mini browser. */
    @JavascriptInterface
    public boolean pinProviderShortcut(final String url, final String category, final String iconDataUri) {
        if (url == null || category == null || !url.matches("(?i)^https://\\S+$")) return false;
        if (activity == null) return false;     // headless host: no screen
        return ProviderBrowserActivity.pinShortcut(activity, url, category, iconDataUri);
    }

    /** A node picked in the mini browser ("" if none); returns it once. */
    @JavascriptInterface
    public String takeProviderConnect() {
        String j = MainActivity.pendingProviderConnect;
        MainActivity.pendingProviderConnect = null;
        return j == null ? "" : j;
    }

    /** Favicon the mini browser saw ("" if none); returns it once. */
    @JavascriptInterface
    public String takeProviderInfo() {
        String j = MainActivity.pendingProviderInfo;
        MainActivity.pendingProviderInfo = null;
        return j == null ? "" : j;
    }

    /** A pending magicv2ray://add-provider request as JSON ("" if none); returns it once. */
    @JavascriptInterface
    public String takeProviderAdd() {
        String j = MainActivity.pendingProviderAdd;
        MainActivity.pendingProviderAdd = null;
        return j == null ? "" : j;
    }

    /** The sync request left by the provider mini browser ("" if none); returns it once. */
    @JavascriptInterface
    public String takeProviderSync() {
        String j = MainActivity.pendingProviderSync;
        MainActivity.pendingProviderSync = null;
        return j == null ? "" : j;
    }

    /**
     * Byte counters of the VPN tunnel interface for the Traffic Monitor tab, as JSON:
     * {"iface":"tun0","tx":n,"rx":n,"src":"TrafficStats","uidTx":n,"uidRx":n}.
     * tx = bytes the system pushed INTO the tunnel (upload), rx = bytes that came back out of it
     * (download). iface is "" while no VPN network exists; tx/rx are -1 when Android gives no
     * counter for it. Without root there is no per-IP data, only these per-interface counters.
     * uidTx/uidRx are this app's own totals (Xray talking to the physical network).
     */
    @JavascriptInterface
    public String trafficStats() {
        JSONObject o = new JSONObject();
        try {
            String iface = vpnInterfaceName();
            long tx = -1, rx = -1;
            String src = "";
            if (iface != null) {
                tx = ifaceStat(iface, true);
                rx = ifaceStat(iface, false);
                if (tx >= 0 && rx >= 0) {
                    src = "TrafficStats";
                } else {
                    long stx = sysfsStat(iface, "tx_bytes");
                    long srx = sysfsStat(iface, "rx_bytes");
                    if (stx >= 0 && srx >= 0) {
                        tx = stx;
                        rx = srx;
                        src = "sysfs";
                    } else {
                        tx = -1;
                        rx = -1;
                    }
                }
            }
            o.put("iface", iface == null ? "" : iface);
            o.put("tx", tx);
            o.put("rx", rx);
            o.put("src", src);
            o.put("uidTx", TrafficStats.getUidTxBytes(Process.myUid()));
            o.put("uidRx", TrafficStats.getUidRxBytes(Process.myUid()));
        } catch (Exception ignored) {
        }
        return o.toString();
    }

    /** Interface name of the VPN network (normally "tun0"), or null when no VPN network exists. */
    private String vpnInterfaceName() {
        return TrafficMeter.vpnInterfaceName(ctx);
    }

    private static long ifaceStat(String iface, boolean tx) {
        return TrafficMeter.ifaceStat(iface, tx);
    }

    private static long sysfsStat(String iface, String name) {
        return TrafficMeter.sysfsStat(iface, name);
    }

    /** App Settings toggle: show live tunnel speed / totals in the "proxy is active" notification. */
    @JavascriptInterface
    public boolean getNotifTraffic() {
        return ProxyNotifier.trafficEnabled(ctx.getApplicationContext());
    }

    @JavascriptInterface
    public void setNotifTraffic(boolean on) {
        ProxyNotifier.setTrafficEnabled(ctx.getApplicationContext(), on);
    }

    /** "root" or "nonroot": decides which base paths and engine the WebUI uses. */
    @JavascriptInterface
    public String mode() {
        return RunMode.isNonRoot(ctx) ? RunMode.NONROOT : RunMode.ROOT;
    }

    /** Proxy-only mode. {@link #mode} still says "nonroot": paths and engine host are the same. */
    @JavascriptInterface
    public boolean proxyOnly() {
        return RunMode.isProxyOnly(ctx);
    }

    /**
     * "127.x.y.z:port" of the engine's SOCKS5 inbound (socks-test-in), which the latency / IP checks and
     * the app's own HTTP bridge dial. Non-root mode: a random loopback endpoint picked once with
     * {@code xhuskydg_helper get_randport} and kept (NonRootEnv.socksLoopback), so apps cannot find the
     * proxy by probing a well-known port. Root mode: the fixed 127.17.1.3:808, which iptables already
     * keeps app UIDs away from.
     */
    @JavascriptInterface
    public String socksLoopback() {
        return RunMode.isNonRoot(ctx) ? NonRootEnv.socksLoopback(ctx) : "127.17.1.3:808";
    }

    /**
     * Non-root mode, Traffic Settings: picks another random loopback endpoint and keeps it. The engine has
     * to be restarted to listen there. Returns "" in root mode or when no free endpoint could be had
     * (the stored one is then unchanged).
     */
    @JavascriptInterface
    public String rerollSocksLoopback() {
        if (!RunMode.isNonRoot(ctx)) return "";
        String s = NonRootEnv.rerollSocksLoopback(ctx);
        return s != null ? s : "";
    }

    @JavascriptInterface
    public String moddir() {
        return NonRootEnv.moddir(ctx).getPath();
    }

    @JavascriptInterface
    public String datadir() {
        return NonRootEnv.datadir(ctx).getPath();
    }

    @JavascriptInterface
    public String stubdir() {
        return NonRootEnv.stubdir(ctx).getPath();
    }

    /**
     * Underlying (non-VPN) network as an `ip addr show` style dump, which is what the WebUI's
     * parseAddrInfo() reads. This app is excluded from its own VPN, so it sees the physical network.
     */
    @JavascriptInterface
    public String networkInfo() {
        try {
            ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return "";
            Network pick = null;
            Network act = cm.getActiveNetwork();
            if (act != null && isPhysical(cm, act)) pick = act;
            if (pick == null) {
                for (Network n : cm.getAllNetworks()) {
                    if (isPhysical(cm, n)) {
                        pick = n;
                        break;
                    }
                }
            }
            if (pick == null) return "";
            LinkProperties lp = cm.getLinkProperties(pick);
            if (lp == null || lp.getInterfaceName() == null) return "";
            StringBuilder sb = new StringBuilder("1: ").append(lp.getInterfaceName()).append(": <UP>\n");
            for (LinkAddress la : lp.getLinkAddresses()) {
                java.net.InetAddress a = la.getAddress();
                if (a.isLoopbackAddress() || a.isLinkLocalAddress()) continue;
                String host = a.getHostAddress();
                int pct = host.indexOf('%');
                if (pct >= 0) host = host.substring(0, pct);
                if (a instanceof java.net.Inet4Address) {
                    sb.append("    inet ").append(host).append('/').append(la.getPrefixLength()).append('\n');
                } else if (la.getScope() == OsConstants.RT_SCOPE_UNIVERSE) {
                    sb.append("    inet6 ").append(host).append('/').append(la.getPrefixLength()).append(" scope global\n");
                }
            }
            return sb.toString();
        } catch (RuntimeException e) {
            return "";
        }
    }

    /**
     * Every usable local address of this device as a JSON array of {iface, addr}: what the
     * "Expose SOCKS5 port to LAN" box lists. The WebUI used to fall back to `ip -o addr show`,
     * which Android refuses to a normal app (no netlink), so non-root mode showed nothing.
     * Two sources, merged: ConnectivityManager (Wi-Fi / mobile, works on every version) and
     * NetworkInterface (also sees hotspot / USB-tether interfaces such as ap0 / rndis0, which
     * are not Networks). Loopback, link-local, wildcard and VPN addresses are dropped.
     */
    @JavascriptInterface
    public String localAddresses() {
        return NetInfo.localAddresses(ctx).toString();
    }

    private static void addLocalAddr(JSONArray out, java.util.Set<String> seen, String iface, java.net.InetAddress a) {
        if (a == null || a.isLoopbackAddress() || a.isLinkLocalAddress() || a.isAnyLocalAddress()
                || a.isMulticastAddress()) return;
        String host = a.getHostAddress();
        int pct = host.indexOf('%');
        if (pct >= 0) host = host.substring(0, pct);
        if (!seen.add(host)) return;
        try {
            out.put(new JSONObject().put("iface", iface == null ? "" : iface).put("addr", host));
        } catch (JSONException e) { /* cannot happen for plain strings */ }
    }

    private static boolean isPhysical(ConnectivityManager cm, Network n) {
        NetworkCapabilities c = cm.getNetworkCapabilities(n);
        return c != null && !c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                && c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    /**
     * DNS servers of the underlying (non-VPN) network as a JSON array of IP strings, in the
     * order Android uses them. Unusable entries are dropped here: the wildcard address
     * (0.0.0.0 / ::), loopback and IPv6 link-local servers (they need a scope id that a bare
     * UDP query to "fe80::1" cannot carry). Returns "[]" when nothing usable is known.
     */
    @JavascriptInterface
    public String getSystemDnsServers() {
        return NetInfo.systemDnsServers(ctx).toString();
    }

    @JavascriptInterface
    public int sdk() {
        return android.os.Build.VERSION.SDK_INT;
    }

    /**
     * The tethering hardware acceleration (offload) switch of Developer options: Settings.Global
     * "tether_offload_disabled". "1" = switched off, "0" or "" (never set) = on if the device supports it,
     * "?" = could not be read. Global settings are readable by any app, so no root shell is needed. The key is
     * fixed on purpose: the WebUI cannot use this to read other settings.
     */
    @JavascriptInterface
    public String tetherOffloadDisabled() {
        try {
            String v = android.provider.Settings.Global.getString(ctx.getContentResolver(), "tether_offload_disabled");
            return v == null ? "" : v.trim();
        } catch (Throwable t) {
            return "?";
        }
    }

    /** Switches between root, VpnService and proxy-only mode; the old engine is stopped first. */
    @JavascriptInterface
    public void setMode(final String mode) {
        if (!RunMode.ROOT.equals(mode) && !RunMode.NONROOT.equals(mode) && !RunMode.PROXY.equals(mode)) return;
        if (mode.equals(RunMode.get(ctx))) return;
        POOL.execute(() -> {
            if (RunMode.isNonRoot(ctx)) {
                VpnController.stop();
            } else {
                RootShell.run(RootShell.sq(ModuleInstaller.HELPER) + " proxy_control stop", 30_000);
            }
            RunMode.set(ctx, mode);
            if (activity != null) activity.runOnUiThread(activity::recreate);
        });
    }

    @JavascriptInterface
    public void toast(final String msg) {
        MAIN.post(() -> Toast.makeText(ctx.getApplicationContext(), String.valueOf(msg), Toast.LENGTH_SHORT).show());
    }

    @JavascriptInterface
    public String readClipboard() {
        ClipboardManager cm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm == null || !cm.hasPrimaryClip()) return "";
        ClipData d = cm.getPrimaryClip();
        if (d == null || d.getItemCount() == 0) return "";
        CharSequence cs = d.getItemAt(0).coerceToText(ctx);
        return cs == null ? "" : cs.toString();
    }

    @JavascriptInterface
    public void writeClipboard(String text) {
        ClipboardManager cm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("Magic V2Ray", text));
    }

    // ------------------------------------------------ Always-on VPN (VpnService mode, see AlwaysOn)

    /** JSON: {"known":bool,"alwaysOn":bool,"lockdown":bool}; "known" is false when Android does not tell. */
    @JavascriptInterface
    public String getAlwaysOnState() {
        return AlwaysOn.state(ctx.getApplicationContext()).toString();
    }

    /** Opens Android's VPN settings, where "Always-on VPN" and "Block connections without VPN" live. */
    @JavascriptInterface
    public void openVpnSettings() {
        if (activity == null) return;      // headless host: no screen
        activity.runOnUiThread(() -> AlwaysOn.openSettings(activity));
    }

    // ------------------------------------------------ App update check (see UpdateChecker)

    /** App Settings toggle: check for a new version in the background and notify. */
    @JavascriptInterface
    public boolean getAutoUpdateCheck() {
        return UpdateChecker.autoEnabled(ctx.getApplicationContext());
    }

    @JavascriptInterface
    public void setAutoUpdateCheck(boolean on) {
        UpdateChecker.setAutoEnabled(ctx.getApplicationContext(), on);
    }

    /** JSON: {"current":{"name","code"},"last":{...last good check...}}; no network. */
    @JavascriptInterface
    public String getUpdateInfo() {
        return UpdateChecker.info(ctx.getApplicationContext());
    }

    /** ksu.checkUpdate(callbackName) -> window[callbackName](resultJson); the WebUI JSON.parse()s it. */
    @JavascriptInterface
    public void checkUpdate(final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        final Context app = ctx.getApplicationContext();
        POOL.execute(() -> {
            final JSONObject r = UpdateChecker.check(app);
            final String js = "window['" + callback + "']&&window['" + callback + "'](" + JSONObject.quote(r.toString()) + ")";
            MAIN.post(() -> web.evaluateJavascript(js, null));
        });
    }

    /**
     * Downloads the announced update into the app cache and installs it, no browser. The address comes from the
     * last update check (UpdateChecker), never from the page. Progress: window.mvApkInstall(json), see ApkInstaller.
     */
    @JavascriptInterface
    public void installUpdate() {
        ApkInstaller.start(ctx.getApplicationContext());
    }

    @JavascriptInterface
    public void cancelUpdateInstall() {
        ApkInstaller.cancel();
    }

    /** Opens an http(s) URL in the browser. */
    @JavascriptInterface
    public void openUrl(String url) {
        if (url == null || !url.matches("^https?://[^\\s]+$")) return;
        if (activity == null) return;      // headless host: no screen
        activity.runOnUiThread(() -> {
            try {
                activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
            } catch (Exception ignored) {
            }
        });
    }

    /**
     * The WebUI reports the proxy status and the selected node's name after every status check.
     * The name goes into the notification; in root mode this also posts / removes it.
     */
    @JavascriptInterface
    public void syncStatus(final boolean running, final String nodeName) {
        final Context app = ctx.getApplicationContext();
        ProxyNotifier.setNode(app, nodeName);
        if (RunMode.isNonRoot(ctx)) {
            MagicVpnService s = VpnController.svc;
            if (s != null) s.updateNode();
        } else {
            ProxyNotifier.showRoot(app, running);
        }
    }

    // ------------------------------------------------ Share proxy via Shizuku (non-root)

    /** JSON state for the WebUI card (see ShizukuHotspot.info). */
    @JavascriptInterface
    public String hotspotInfo() {
        return ShizukuHotspot.info(ctx.getApplicationContext());
    }

    /** "requested" | "denied_forever" | "unavailable". */
    @JavascriptInterface
    public String hotspotRequestPermission() {
        return ShizukuHotspot.requestPermission();
    }

    @JavascriptInterface
    public void hotspotOpenShizuku() {
        ShizukuHotspot.openShizuku(ctx.getApplicationContext());
    }

    /** Opens the one-time adb pairing screen (the no-Shizuku way to start the hotspot helper). */
    @JavascriptInterface
    public void hotspotOpenAdbPairing() {
        if (activity == null) return;      // headless host: no screen
        android.content.Intent i = new android.content.Intent(activity, AdbPairActivity.class);
        activity.startActivity(i);
    }

    /** options: {"wifi":bool,"usb":bool}. Callback gets (errno, stdout, "code|detail"). */
    @JavascriptInterface
    public void hotspotStart(String options, String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches() || activity == null) return;
        ShizukuHotspot.start(activity, options, (code, out, err) -> deliver(callback, code, out, err));
    }

    @JavascriptInterface
    public void hotspotStop(String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches() || activity == null) return;
        ShizukuHotspot.stop(activity, (code, out, err) -> deliver(callback, code, out, err));
    }

    private void deliver(String callback, int code, String out, String err) {
        final String js = "window['" + callback + "']&&window['" + callback + "'](" + code + ","
                + JSONObject.quote(out) + "," + JSONObject.quote(err) + ")";
        MAIN.post(() -> web.evaluateJavascript(js, null));
    }

    // ------------------------------------------------------------ remote WebUI ("Expose WebUI")

    /** Settings of the remote WebUI as JSON (never the password hash); see {@link RemoteWebSettings#get}. Blocking (root shell). */
    @JavascriptInterface
    public void remoteWebGet(final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        POOL.execute(() -> deliverJson(callback, RemoteWebSettings.get(ctx.getApplicationContext())));
    }

    /** Applies {enabled, bind, port, user, password}; answers {"ok":true} or {"ok":false,"error":".."}. */
    @JavascriptInterface
    public void remoteWebApply(final String json, final String callback) {
        if (callback == null || !CB_RE.matcher(callback).matches()) return;
        POOL.execute(() -> deliverJson(callback, RemoteWebSettings.apply(ctx.getApplicationContext(), json)));
    }

    private void deliverJson(String callback, String json) {
        final String js = "window['" + callback + "']&&window['" + callback + "'](" + JSONObject.quote(json) + ")";
        MAIN.post(() -> web.evaluateJavascript(js, null));
    }

    // ------------------------------------------------------------ app appearance

    /** The WebUI's appearance settings as JSON ("" until first saved). */
    @JavascriptInterface
    public String getAppSettings() {
        return AppPrefs.getJson(ctx);
    }

    @JavascriptInterface
    public void setAppSettings(String json) {
        AppPrefs.setJson(ctx, json);
    }

    /** Re-creates the screen so a changed UI scale (AppPrefs.uiScale) takes effect. */
    @JavascriptInterface
    public void applyUiScale() {
        if (activity == null) return;      // headless host: no screen
        activity.runOnUiThread(activity::recreate);
    }

    /** True when the SYSTEM is in dark mode, whatever theme the app itself is showing. */
    @JavascriptInterface
    public boolean isSystemNight() {
        return AppPrefs.systemIsNight(ctx);
    }

    /**
     * Android 13+ dynamic colour: the system accent1-3 / neutral1-2 shades as
     * {"a1":{"0":"#FFFFFF","10":...,"1000":"#000000"},"a2":...,"n1":...,"n2":...}; "" when unavailable.
     */
    @JavascriptInterface
    public String getSystemPalette() {
        if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.TIRAMISU) return "";
        final String[][] groups = {{"a1", "accent1"}, {"a2", "accent2"}, {"a3", "accent3"}, {"n1", "neutral1"}, {"n2", "neutral2"}};
        final int[] shades = {0, 10, 50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000};
        try {
            JSONObject out = new JSONObject();
            for (String[] g : groups) {
                JSONObject o = new JSONObject();
                for (int sh : shades) {
                    int id = ctx.getResources().getIdentifier("system_" + g[1] + "_" + sh, "color", "android");
                    if (id == 0) return "";
                    o.put(String.valueOf(sh), String.format("#%06X", 0xFFFFFF & ctx.getResources().getColor(id, ctx.getTheme())));
                }
                out.put(g[0], o);
            }
            return out.toString();
        } catch (JSONException | RuntimeException e) {
            return "";
        }
    }

    /** Colours the status / navigation bars (and the WebView backdrop) to match the WebUI's surface. */
    @JavascriptInterface
    public void setChrome(final String bgHex, final boolean lightBars) {
        if (bgHex == null || !bgHex.matches("^#[0-9A-Fa-f]{6}$") || !(activity instanceof MainActivity)) return;
        final int color = android.graphics.Color.parseColor(bgHex);
        activity.runOnUiThread(() -> ((MainActivity) activity).applyChrome(color, lightBars));
    }
}
