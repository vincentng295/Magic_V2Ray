package com.huskydg.magicv2ray;

import android.content.Context;
import android.system.Os;
import android.system.StructStat;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * Re-computes the parts of a generated config that depend on the network the device is on, without the WebUI.
 *
 * <p>The WebUI pins three kinds of names in {@code dns.hosts} when it writes the config: {@code localdns} /
 * {@code dns-gateway.local} (the DNS servers of the current network), {@code gateway.local} (the device's own
 * addresses) and the IPs of the outbound server domains (resolved through the system DNS). All of them go stale
 * when the network changes. The WebUI also stores, under {@link #KEY}, which names it pinned and how it resolved
 * them; this class replays exactly that against the current network and rewrites the config only when
 * something differs. It is called before xray starts (non-root: {@link MagicVpnService}; root: the service daemon,
 * through {@link DnsRefreshMain}); a network change while xray runs does not restart it.
 *
 * <p>Meta format (written by finalizeConfigDns() in main.js):
 * <pre>{"v":1,"localdns":["localdns","dns-gateway.local"],"gateway":["gateway.local"],
 *  "resolve":{"domains":["a.example"],"servers":["localdns","1.1.1.1"]}}</pre>
 * A config without the key (Professional mode, old config) is never touched.
 */
final class DnsRefresh {

    static final String KEY = "_mv2r_dyn";
    /** Xray's "fail this name at once" host entry (rcode 3), same as LOCAL_DNS_NO_RESOLVER_HOSTS in vars.js. */
    private static final String[] NO_RESOLVER = {"#3"};
    private static final int MAX_SERVERS = 3;
    private static final long TOTAL_TIMEOUT_MS = 8000;
    private static final long ONE_QUERY_TIMEOUT_MS = 4000;

    private DnsRefresh() {
    }

    /** @return "changed", "unchanged" or "skipped: reason". Throws only when the config could not be written. */
    static String refresh(Context ctx, File cfgFile, File helper) throws IOException {
        String text = read(cfgFile);
        if (text == null) return "skipped: no config";
        JSONObject cfg;
        try {
            cfg = new JSONObject(text);
        } catch (JSONException e) {
            return "skipped: config is not JSON";
        }
        JSONObject meta = cfg.optJSONObject(KEY);
        if (meta == null) return "skipped: no dynamic DNS meta";
        JSONObject dns = cfg.optJSONObject("dns");
        if (dns == null) return "skipped: no dns section";
        JSONObject hosts = dns.optJSONObject("hosts");
        if (hosts == null) hosts = new JSONObject();
        String before = hosts.toString();

        JSONArray sys = NetInfo.systemDnsServers(ctx);
        try {
            // localdns, dns-gateway.local -> DNS servers of the current network
            JSONArray ld = meta.optJSONArray("localdns");
            if (ld != null) {
                // No usable DNS yet (right after boot, between networks): keep the previous pin, it is replaced as
                // soon as a network is up. Only a config that has none at all gets the "no resolver" placeholder.
                for (int i = 0; i < ld.length(); i++) {
                    String name = ld.getString(i);
                    if (sys.length() > 0) hosts.put(name, copy(sys));
                    else if (!hosts.has(name)) hosts.put(name, new JSONArray(java.util.Arrays.asList(NO_RESOLVER)));
                }
            }
            // gateway.local -> own addresses (kept as is when the device reports none, like the WebUI)
            JSONArray gw = meta.optJSONArray("gateway");
            if (gw != null) {
                JSONArray addrs = NetInfo.gatewayAddresses(ctx);
                if (addrs.length() > 0) for (int i = 0; i < gw.length(); i++) hosts.put(gw.getString(i), copy(addrs));
            }
            // outbound server domains -> IPs through the current system DNS
            JSONObject rs = meta.optJSONObject("resolve");
            if (rs != null) resolveInto(rs, sys, helper, hosts);
        } catch (JSONException e) {
            return "skipped: bad meta (" + e.getMessage() + ")";
        }
        if (hosts.toString().equals(before)) return "unchanged";
        try {
            dns.put("hosts", hosts);
            cfg.put("dns", dns);
            write(cfgFile, cfg.toString());
        } catch (JSONException e) {
            throw new IOException(e);
        }
        return "changed";
    }

    private static JSONArray copy(JSONArray a) throws JSONException {
        JSONArray o = new JSONArray();
        for (int i = 0; i < a.length(); i++) o.put(a.get(i));
        return o;
    }

    private static void resolveInto(JSONObject rs, JSONArray sys, File helper, JSONObject hosts) throws JSONException {
        JSONArray doms = rs.optJSONArray("domains"), srv = rs.optJSONArray("servers");
        if (doms == null || srv == null || doms.length() == 0) return;
        final List<String> servers = new ArrayList<>();
        for (int i = 0; i < srv.length(); i++) {
            String s = srv.getString(i);
            if ("localdns".equalsIgnoreCase(s)) {
                for (int k = 0; k < sys.length(); k++) if (!servers.contains(sys.getString(k))) servers.add(sys.getString(k));
            } else if (!servers.contains(s)) {
                servers.add(s);
            }
        }
        if (servers.isEmpty() || !helper.canExecute()) return;
        ExecutorService pool = Executors.newFixedThreadPool(Math.min(4, doms.length()));
        try {
            List<String> names = new ArrayList<>();
            List<Future<List<String>>> fs = new ArrayList<>();
            for (int i = 0; i < doms.length(); i++) {
                final String d = doms.getString(i);
                names.add(d);
                fs.add(pool.submit((Callable<List<String>>) () -> lookup(helper, d, servers)));
            }
            long end = System.currentTimeMillis() + TOTAL_TIMEOUT_MS;
            for (int i = 0; i < fs.size(); i++) {
                try {
                    List<String> ips = fs.get(i).get(Math.max(1, end - System.currentTimeMillis()), TimeUnit.MILLISECONDS);
                    if (ips != null && !ips.isEmpty()) hosts.put(names.get(i), new JSONArray(ips));
                } catch (Exception ignored) {   // keep the old pin for this domain
                }
            }
        } finally {
            pool.shutdownNow();
        }
    }

    /** Last resort when the system DNS servers cannot be read (no context, no physical network reported yet). */
    private static final String FALLBACK_DNS = "8.8.8.8";
    private static Context sysCtx;
    private static boolean sysCtxFailed;

    private static synchronized Context systemContext() {
        if (sysCtx == null && !sysCtxFailed) {
            try {
                sysCtx = DnsRefreshMain.systemContext();
            } catch (Throwable t) {
                sysCtxFailed = true;
            }
        }
        return sysCtx;
    }

    /**
     * Root remote WebUI TCPing ({@link RemoteRootEngine}, called by name): "a,b" (names / IP literals, already
     * validated) -> "ip,ip,..." in the same order, IP literals kept as given. Names are resolved through the DNS
     * servers of the current physical network, the same way the config's server domains are pinned: the remote
     * WebUI daemon is uid 0, which the tun captures, so getaddrinfo() there would ask the running proxy's DNS /
     * FakeDNS, while dnsjson with an explicit server queries as xray's uid and leaves through the real interface.
     */
    static String resolveForTcping(File helper, String hosts) {
        LinkedHashSet<String> out = new LinkedHashSet<>();
        List<String> servers = null;
        for (String h : hosts.split(",")) {
            h = h.trim();
            if (h.isEmpty()) continue;
            String bare = h.startsWith("[") && h.endsWith("]") ? h.substring(1, h.length() - 1) : h;
            if (bare.indexOf(':') >= 0 || bare.matches("\\d{1,3}(?:\\.\\d{1,3}){3}")) {
                out.add(h);
                continue;
            }
            if (servers == null) {
                servers = new ArrayList<>();
                Context ctx = systemContext();
                if (ctx != null) {
                    JSONArray sys = NetInfo.systemDnsServers(ctx);
                    for (int i = 0; i < sys.length(); i++) {
                        String s = sys.optString(i);
                        if (!s.isEmpty() && !servers.contains(s)) servers.add(s);
                    }
                }
                if (servers.isEmpty()) servers.add(FALLBACK_DNS);
            }
            if (helper.canExecute()) out.addAll(lookup(helper, h, servers));
        }
        return String.join(",", out);
    }

    /** First server that answers wins, same as _resolveDomainViaServers() in main.js. */
    private static List<String> lookup(File helper, String domain, List<String> servers) {
        for (int i = 0; i < servers.size() && i < MAX_SERVERS; i++) {
            List<String> ips = dnsjson(helper, domain, servers.get(i));
            if (!ips.isEmpty()) return ips;
        }
        return new ArrayList<>();
    }

    private static List<String> dnsjson(File helper, String domain, String server) {
        LinkedHashSet<String> out = new LinkedHashSet<>();
        Process p = null;
        try {
            p = new ProcessBuilder(helper.getPath(), "dnsjson", domain, server).redirectErrorStream(false).start();
            p.getOutputStream().close();
            final Process fp = p;
            StringBuilder sb = new StringBuilder();
            Thread t = new Thread(() -> {
                try (BufferedReader r = new BufferedReader(new InputStreamReader(fp.getInputStream(), StandardCharsets.UTF_8))) {
                    String l;
                    while ((l = r.readLine()) != null) sb.append(l);
                } catch (IOException ignored) {
                }
            });
            t.start();
            t.join(ONE_QUERY_TIMEOUT_MS);
            JSONObject j = new JSONObject(sb.toString());
            if (j.optBoolean("error", true)) return new ArrayList<>();   // the key is always printed
            for (String k : new String[]{"ipv4", "ipv6"}) {
                JSONArray a = j.optJSONArray(k);
                if (a != null) for (int i = 0; i < a.length(); i++) if (!a.optString(i).isEmpty()) out.add(a.getString(i));
            }
        } catch (Exception ignored) {
        } finally {
            if (p != null) p.destroy();
        }
        return new ArrayList<>(out);
    }

    private static String read(File f) throws IOException {
        if (!f.isFile()) return null;
        try (java.io.FileInputStream in = new java.io.FileInputStream(f)) {
            java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            while ((n = in.read(b)) > 0) bo.write(b, 0, n);
            return bo.toString("UTF-8");
        }
    }

    /** tmp + rename in the same directory, keeping owner and mode (root: the file is root-only). */
    private static void write(File f, String text) throws IOException {
        File tmp = new File(f.getParentFile(), f.getName() + ".dnsrefresh.tmp");
        try (FileOutputStream o = new FileOutputStream(tmp)) {
            o.write(text.getBytes(StandardCharsets.UTF_8));
            o.getFD().sync();
        }
        try {
            StructStat st = Os.stat(f.getPath());
            Os.chmod(tmp.getPath(), st.st_mode & 07777);
            try {
                Os.chown(tmp.getPath(), st.st_uid, st.st_gid);
            } catch (Exception ignored) {   // not root: already ours
            }
            Os.rename(tmp.getPath(), f.getPath());
        } catch (Exception e) {
            tmp.delete();
            throw new IOException("cannot replace " + f + ": " + e.getMessage());
        }
    }
}
