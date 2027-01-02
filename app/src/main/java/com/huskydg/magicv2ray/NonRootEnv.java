package com.huskydg.magicv2ray;

import android.content.Context;
import android.system.ErrnoException;
import android.system.Os;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Files and settings of non-root mode. Everything lives in the app's private storage, laid
 * out like the root install so the WebUI only needs different base paths:
 *
 *   files/module/bin/{xray,xhuskydg_helper}  symlinks to the native libs
 *   files/module/bin/geoip.dat, geosite.dat       copied from the APK
 *   files/data/                                   DATADIR (profiles, settings, config.v3.json)
 *   files/stubs/{run,logs,proc}                   STUB_DIR (runtime state, log pipes)
 */
final class NonRootEnv {

    /** Same list as LAN_BYPASS_CIDRS in webroot/vars.js. */
    static final String[] LAN_CIDRS = {
            "10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24",
            "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.51.100.0/24", "203.0.113.0/24",
            "224.0.0.0/4", "240.0.0.0/4", "255.255.255.255/32",
            "::ffff:0:0/96", "64:ff9b::/96", "100::/64", "2001::/32", "2001:10::/28", "2001:20::/28",
            "2001:db8::/32", "2002::/16", "fc00::/7", "fe80::/10", "ff00::/8"};

    private NonRootEnv() {
    }

    static File root(Context c) {
        return c.getFilesDir();
    }

    static File moddir(Context c) {
        return new File(root(c), "module");
    }

    static File datadir(Context c) {
        return new File(root(c), "data");
    }

    static File stubdir(Context c) {
        return new File(root(c), "stubs");
    }

    static File bin(Context c, String name) {
        return new File(moddir(c), "bin/" + name);
    }

    /**
     * User-managed geo databases (geoip.dat, geosite.dat, extra *.dat used through "ext:"). Kept apart from
     * module/bin, which is re-synced from the APK; xray reads it through XRAY_LOCATION_ASSET.
     */
    static File assetsDir(Context c) {
        return new File(datadir(c), "location_assets");
    }

    /**
     * Makes sure geoip.dat / geosite.dat exist in {@link #assetsDir}: a name the user has no file for gets a COPY of
     * the bundled one, so deleting a user file brings a bundled copy back. Returns the directory for
     * XRAY_LOCATION_ASSET, or the bundled bin dir when it cannot be prepared. Never throws.
     */
    static File prepareAssets(Context c) {
        File dir = assetsDir(c);
        try {
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
            for (String g : new String[]{"geoip.dat", "geosite.dat"}) {
                File f = new File(dir, g);
                if (f.isFile() && !isLink(f) && f.length() > 0) continue;   // the user's file, or an earlier copy
                //noinspection ResultOfMethodCallIgnored
                f.delete();                                                  // empty file / link from an older build
                File tmp = new File(dir, g + ".new");
                try (InputStream in = new FileInputStream(bin(c, g)); FileOutputStream out = new FileOutputStream(tmp)) {
                    byte[] b = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(b)) > 0) out.write(b, 0, n);
                }
                if (!tmp.renameTo(f)) throw new IOException("cannot replace " + f);
            }
            return dir;
        } catch (IOException e) {
            android.util.Log.w("NonRootEnv", "location_assets: " + e.getMessage() + " (using the bundled databases)");
            return new File(moddir(c), "bin");
        }
    }

    /**
     * What xray is given as XRAY_LOCATION_ASSET: the user's databases ({@link #prepareAssets}), or, while an external
     * session (API level 3) brings its own .dat files, the session's {@code assets} directory. The user's other *.dat files
     * that the session does not replace are COPIED in beside them (xray is given one directory), so geoip.dat /
     * geosite.dat / "ext:" files that the session leaves alone keep working. The directory is in the cache and goes with
     * the session. Never throws; falls back to the user's databases.
     */
    static File runtimeAssets(Context c) {
        File user = prepareAssets(c);
        try {
            if (!ExternalSession.isActive(c)) return user;
            File ov = new File(overrideDir(c), "assets");
            if (!ov.isDirectory()) return user;
            File[] have = user.listFiles();
            if (have != null) {
                for (File f : have) {
                    String n = f.getName();
                    if (!n.endsWith(".dat") || !f.isFile()) continue;
                    File to = new File(ov, n);
                    if (to.isFile() && to.length() > 0) continue;                 // the session's own file
                    try (InputStream in = new FileInputStream(f); FileOutputStream out = new FileOutputStream(to)) {
                        byte[] b = new byte[64 * 1024];
                        int k;
                        while ((k = in.read(b)) > 0) out.write(b, 0, k);
                    }
                }
            }
            return ov;
        } catch (IOException | RuntimeException e) {
            android.util.Log.w("NonRootEnv", "session assets: " + e.getMessage() + " (using the user's databases)");
            return user;
        }
    }

    private static boolean isLink(File f) {
        try {
            return android.system.Os.lstat(f.getPath()).st_mode >> 12 == 012;   // S_IFLNK
        } catch (ErrnoException e) {
            return false;
        }
    }

    /** Xray's stdout/stderr (written by MagicVpnService, tailed by the WebUI's Log tab). */
    static File logFile(Context c) {
        return new File(stubdir(c), "logs/xray.log");
    }

    /**
     * Temporary override session (magicv2ray://connect with a node and/or setting overrides). PRIVACY: the session
     * never writes into {@link #datadir}; config, settings, hosts and exclude list live in the cache directory and
     * the user's own files are only ever read. Deleted when the session ends, and swept on the next app start after
     * a reboot (see ExternalSession.sweepStale).
     */
    static File overrideDir(Context c) {
        return new File(c.getCacheDir(), "override");
    }

    /** True while a session owns the engine's config. */
    static boolean overrideActive(Context c) {
        File f = new File(overrideDir(c), "config.v3.json");
        return f.isFile() && f.length() > 0 && ExternalSession.isActive(c);
    }

    /** File a session replaces with its own copy, or the user's file. */
    private static File pick(Context c, String name) {
        if (ExternalSession.isActive(c)) {
            File o = new File(overrideDir(c), name);
            if (o.isFile()) return o;
        }
        return new File(datadir(c), name);
    }

    /** Directory for files derived from the running config (config.nonroot.json, config.hotspot.json). */
    private static File workdir(Context c) {
        return overrideActive(c) ? overrideDir(c) : datadir(c);
    }

    static File config(Context c) {
        return pick(c, "config.v3.json");
    }

    static boolean configReady(Context c) {
        File f = config(c);
        return f.isFile() && f.length() > 0;
    }

    /** Creates the directories, the executable symlinks and the geo databases. Idempotent. */
    static void ensure(Context c) throws IOException {
        for (File d : new File[]{datadir(c), new File(moddir(c), "bin"), new File(stubdir(c), "run"),
                new File(stubdir(c), "logs"), new File(stubdir(c), "proc")}) {
            if (!d.isDirectory() && !d.mkdirs()) throw new IOException("cannot create " + d);
        }
        File lib = new File(c.getApplicationInfo().nativeLibraryDir);
        String[][] links = {{"xray", "libxray.so"}, {"xhuskydg_helper", "libxhuskydg_helper.so"},
                {"curl", "libxhuskydg_helper.so"}};   // curl -> helper; argv[0] picks the curl applet
        for (String[] l : links) {
            File target = new File(lib, l[1]);
            File link = bin(c, l[0]);
            if (!target.isFile()) throw new IOException("missing native binary: " + l[1]);
            try {
                String cur = null;
                try {
                    cur = Os.readlink(link.getPath());
                } catch (ErrnoException ignored) {
                }
                if (!target.getPath().equals(cur)) {
                    //noinspection ResultOfMethodCallIgnored
                    link.delete();
                    Os.symlink(target.getPath(), link.getPath());
                }
            } catch (ErrnoException e) {
                throw new IOException("symlink " + link + ": " + e.getMessage());
            }
        }
        installBusybox(c, lib);
        try (ZipFile zf = new ZipFile(c.getApplicationInfo().sourceDir)) {
            for (String g : new String[]{"geoip.dat", "geosite.dat"}) {
                ZipEntry e = zf.getEntry("bin/" + g);
                if (e == null) throw new IOException("not in APK: bin/" + g);
                File dst = bin(c, g);
                if (dst.isFile() && dst.length() == e.getSize()) continue;
                File tmp = new File(dst.getPath() + ".new");
                try (InputStream in = zf.getInputStream(e); FileOutputStream out = new FileOutputStream(tmp)) {
                    byte[] b = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(b)) > 0) out.write(b, 0, n);
                }
                if (!tmp.renameTo(dst)) throw new IOException("cannot replace " + dst);
            }
        }
        // First start in non-root mode: pick the random SOCKS5 loopback now (the helper symlink exists by here) and
        // keep it for good. Best effort: socksLoopback() tries again on its next call.
        if (RunMode.isNonRoot(c)) {
            try {
                socksLoopback(c);
            } catch (RuntimeException e) {
                android.util.Log.w("NonRootEnv", "socks loopback: " + e.getMessage());
            }
        }
    }

    /** Module dir the WebUI shell works against: the app's own in non-root mode, the root module otherwise. */
    static String activeModdir(Context c) {
        return RunMode.isNonRoot(c) ? moddir(c).getPath() : ModuleInstaller.MODDIR;
    }

    /**
     * BusyBox ships as libbusybox.so. Its applets are symlinked into the module's bin dir next to
     * xray and curl (files/module/bin in non-root mode, /data/adb/modules/magic_v2ray/bin in root
     * mode); the WebUI appends that directory to PATH (see KsuBridge), so Android's own tools
     * win and busybox only fills the gaps. An applet is invoked through its symlink, which is how
     * busybox picks the applet from argv[0]. Best effort: a failure here never blocks the VPN.
     */
    static void installBusybox(Context c, File lib) {
        if (RunMode.isNonRoot(c)) installBusyboxNonRoot(c, lib);
        else installBusyboxRoot(c, lib);
    }

    /**
     * Root mode: the module dir belongs to root, so the work is done by an su script. busybox is
     * copied into the module (like xray/curl, so it survives the app being removed) and the
     * applets are symlinked to that copy. Idempotent, stamped like the non-root variant.
     */
    private static void installBusyboxRoot(Context c, File lib) {
        File src = new File(lib, "libbusybox.so");
        if (!src.isFile() || src.length() == 0) return;
        String want = src.getPath() + "|" + src.length() + "|" + src.lastModified();
        String script =
                "SRC=" + RootShell.sq(src.getPath()) + "\n"
                        + "WANT=" + RootShell.sq(want) + "\n"
                        + "B=" + RootShell.sq(ModuleInstaller.MODDIR + "/bin") + "\n"
                        + "[ -d \"$B\" ] || exit 0\n"
                        + "umask 022\n"
                        + "if [ -x \"$B/busybox\" ] && [ \"$(cat \"$B/.busybox.stamp\" 2>/dev/null)\" = \"$WANT\" ]; then exit 0; fi\n"
                        // copy + rename: replacing a running binary fails with ETXTBSY, a rename does not
                        + "cp \"$SRC\" \"$B/busybox.new\" || exit 1\n"
                        + "chmod 0755 \"$B/busybox.new\" && chown 0:0 \"$B/busybox.new\" || exit 1\n"
                        + "chcon u:object_r:system_file:s0 \"$B/busybox.new\" 2>/dev/null\n"
                        + "mv -f \"$B/busybox.new\" \"$B/busybox\" || exit 1\n"
                        + "LIST=$(\"$B/busybox\" --list) || exit 1\n"
                        + "for a in $LIST; do\n"
                        // plain names only; never replace our own binaries
                        + "  case \"$a\" in busybox|xray|curl|xhuskydg_helper|'') continue ;; esac\n"
                        + "  case \"$a\" in *[!A-Za-z0-9._-]*) continue ;; esac\n"
                        + "  if [ -L \"$B/$a\" ]; then\n"
                        + "    [ \"$(readlink \"$B/$a\")\" = \"$B/busybox\" ] && continue\n"
                        + "    rm -f \"$B/$a\"\n"
                        + "  elif [ -e \"$B/$a\" ]; then continue; fi\n"      // a real file that is not ours
                        + "  ln -s \"$B/busybox\" \"$B/$a\" 2>/dev/null\n"
                        + "done\n"
                        + "printf '%s' \"$WANT\" > \"$B/.busybox.stamp\"\n"
                        + "exit 0\n";
        RootShell.run(script, 120_000);     // best effort: the result is ignored
    }

    /** Non-root mode: symlinks straight to libbusybox.so in the app's native lib dir. */
    private static void installBusyboxNonRoot(Context c, File lib) {
        File target = new File(lib, "libbusybox.so");
        if (!target.isFile()) return;
        File bin = new File(moddir(c), "bin");
        File stamp = new File(bin, ".busybox.stamp");
        String want = target.getPath() + "|" + target.length() + "|" + target.lastModified();
        try {
            if (stamp.isFile() && want.equals(new String(java.nio.file.Files.readAllBytes(stamp.toPath()),
                    StandardCharsets.UTF_8)) && new File(bin, "busybox").exists()) return;
        } catch (IOException ignored) {
        }
        try {
            Process p = new ProcessBuilder(target.getPath(), "--list").redirectErrorStream(true).start();
            p.getOutputStream().close();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] b = new byte[4096];
            int n;
            try (InputStream in = p.getInputStream()) {
                while ((n = in.read(b)) > 0) bo.write(b, 0, n);
            }
            if (p.waitFor() != 0) return;
            List<String> names = new ArrayList<>();
            names.add("busybox");
            for (String a : bo.toString("UTF-8").split("\\s+")) {
                // plain names only; never replace our own binaries or shell metacharacter lookalikes
                if (a.matches("[A-Za-z0-9._-]+") && !a.equals("xray") && !a.equals("curl")
                        && !a.equals("xhuskydg_helper")) names.add(a);
            }
            for (String name : names) {
                File link = new File(bin, name);
                String cur = null;
                try {
                    cur = Os.readlink(link.getPath());
                } catch (ErrnoException ignored) {
                }
                if (target.getPath().equals(cur)) continue;
                if (cur == null && link.exists()) continue;     // a real file that is not ours: leave it
                //noinspection ResultOfMethodCallIgnored
                link.delete();
                try {
                    Os.symlink(target.getPath(), link.getPath());
                } catch (ErrnoException ignored) {
                }
            }
            try (FileOutputStream out = new FileOutputStream(stamp)) {
                out.write(want.getBytes(StandardCharsets.UTF_8));
            }
        } catch (IOException | InterruptedException ignored) {
        }
    }

    /** settings.base64 = base64(JSON). Missing or unreadable -> empty object (defaults apply). */
    static JSONObject settings(Context c) {
        File f = pick(c, "settings.base64");
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            while ((n = in.read(b)) > 0) bo.write(b, 0, n);
            String raw = bo.toString("UTF-8").replaceAll("\\s+", "");
            byte[] dec = Base64.decode(raw, Base64.DEFAULT);
            return new JSONObject(new String(dec, StandardCharsets.UTF_8));
        } catch (IOException | JSONException | IllegalArgumentException e) {
            return new JSONObject();
        }
    }

    /**
     * Packages that skip the VPN: the Exclude Apps list when that feature is switched on, plus the
     * apps of a running external session (magicv2ray://connect), which apply whatever the switch says
     * (an app that serves the SOCKS5 node must not be captured by the tunnel that leads back to it).
     */
    static List<String> excludedApps(Context c, JSONObject settings) {
        List<String> out = new ArrayList<>();
        if (settings.optBoolean("excludeApps", false) && !whitelist(settings)) readPkgList(pick(c, "excludelist.txt"), out);
        if (ExternalSession.isActive(c)) readPkgList(new File(overrideDir(c), ExternalSession.SESSION_EXCLUDE_FILE), out);
        return out;
    }

    static boolean whitelist(JSONObject settings) {
        return settings.optBoolean("excludeApps", false) && "whitelist".equals(settings.optString("excludeMode"));
    }

    /** Whitelist mode: the only packages that go into the VPN (never this app or a session's apps). */
    static List<String> includedApps(Context c, JSONObject settings) {
        List<String> out = new ArrayList<>();
        readPkgList(pick(c, "excludelist.txt"), out);
        out.removeAll(excludedApps(c, settings));
        out.remove(c.getPackageName());
        return out;
    }

    private static void readPkgList(File f, List<String> out) {
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            while ((n = in.read(b)) > 0) bo.write(b, 0, n);
            for (String line : bo.toString("UTF-8").split("\n")) {
                String p = line.trim();
                // "<pkg>@<user>" names an instance in another Android user: this VPN only covers the user it runs in
                if (p.matches("^[A-Za-z0-9_.]+$") && !out.contains(p)) out.add(p);
            }
        } catch (IOException ignored) {
        }
    }

    /** LAN ranges that skip the tunnel: all of them except the ones the user unticked. */
    static List<String> lanBypass(JSONObject settings) {
        Set<String> proxied = new HashSet<>();
        for (String s : settings.optString("lanProxyCidrs", "").split("\\s+")) if (!s.isEmpty()) proxied.add(s);
        List<String> out = new ArrayList<>();
        for (String cidr : LAN_CIDRS) if (!proxied.contains(cidr)) out.add(cidr);
        return out;
    }

    /**
     * The config the WebUI wrote targets the root engine: every outbound carries
     * sockopt.mark = 255 so the iptables rules can tell Xray's own packets apart. An
     * unprivileged process may not set SO_MARK (EPERM), and it is not needed here because the
     * app itself is excluded from the VPN. Writes a copy without those marks.
     */
    static File runtimeConfig(Context c, boolean blockIpv6) throws IOException {
        File src = config(c);
        try (FileInputStream in = new FileInputStream(src)) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] b = new byte[16 * 1024];
            int n;
            while ((n = in.read(b)) > 0) bo.write(b, 0, n);
            Object root = new org.json.JSONTokener(bo.toString("UTF-8")).nextValue();
            stripMarks(root);
            if (root instanceof JSONObject) {
                JSONArray ins = ((JSONObject) root).optJSONArray("inbounds");
                if (ins != null) pinSocksInbound(ins, socksHost(c), socksPort(c));
                if (ins != null && RunMode.isProxyOnly(c)) toProxyOnly((JSONObject) root);
            }
            if (blockIpv6 && root instanceof JSONObject) dropIpv6((JSONObject) root);
            File dst = new File(workdir(c), "config.nonroot.json");
            File dstDir = dst.getParentFile();
            if (dstDir != null && !dstDir.isDirectory()) dstDir.mkdirs();
            try (FileOutputStream out = new FileOutputStream(dst)) {
                out.write(root.toString().getBytes(StandardCharsets.UTF_8));
            }
            return dst;
        } catch (JSONException e) {
            throw new IOException("config.v3.json is not valid JSON: " + e.getMessage());
        }
    }

    /** Proxy-only mode: the local SOCKS5 / HTTP endpoint for other apps. */
    static final int PROXY_ONLY_PORT = 10808;

    /**
     * Proxy-only mode has no tun: the tun inbound becomes a loopback SOCKS5 / HTTP inbound that keeps its tag and
     * sniffing, so routing and DNS rules apply unchanged. Rules with "process" are dropped: only a VpnService may ask
     * who owns a connection, and an unresolved owner would match "unknown apps" for every connection.
     */
    static void toProxyOnly(JSONObject root) throws JSONException {
        JSONArray ins = root.getJSONArray("inbounds");
        boolean taken = false;          // "Expose SOCKS" may already listen on the port (on every address)
        for (int i = 0; i < ins.length(); i++) {
            JSONObject in = ins.optJSONObject(i);
            if (in != null && !"tun".equals(in.optString("protocol")) && in.optInt("port") == PROXY_ONLY_PORT) taken = true;
        }
        for (int i = ins.length() - 1; i >= 0; i--) {
            JSONObject in = ins.optJSONObject(i);
            if (in == null || !"tun".equals(in.optString("protocol"))) continue;
            if (taken) {
                ins.remove(i);
                continue;
            }
            in.put("protocol", "mixed").put("listen", "127.0.0.1").put("port", PROXY_ONLY_PORT)
                    .put("settings", new JSONObject().put("auth", "noauth").put("udp", true).put("ip", "127.0.0.1"));
            in.remove("streamSettings");
            taken = true;
        }
        JSONObject routing = root.optJSONObject("routing");
        JSONArray rules = routing == null ? null : routing.optJSONArray("rules");
        for (int i = rules == null ? -1 : rules.length() - 1; i >= 0; i--) {
            JSONObject r = rules.optJSONObject(i);
            if (r != null && r.has("process")) rules.remove(i);
        }
    }

    /**
     * Root mode: where the root engine's socks-test-in inbound listens (iptables keeps app UIDs away from it).
     * Non-root mode used to listen on this address too, shifted by +50000, which any app could probe; it now
     * listens on a random loopback endpoint of its own, see {@link #socksLoopback}.
     */
    private static final String SOCKS_TEST_HOST = "127.17.1.3";
    private static final int SOCKS_TEST_PORT = 808;

    /** Pre-randomisation non-root endpoint: used only while {@code get_randport} cannot produce one. */
    private static final String SOCKS_LEGACY_HOST = "127.17.1.3";
    private static final int SOCKS_LEGACY_PORT = 808 + 50000;     // NONROOT_PORT_OFFSET in helper.js

    private static final java.util.regex.Pattern LOOPBACK_RE =
            java.util.regex.Pattern.compile("^127\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3}):(\\d{1,5})$");

    /** The permanent random endpoint of non-root mode. In filesDir, outside DATADIR: never backed up or imported. */
    static File socksLoopbackFile(Context c) {
        return new File(root(c), "socks_loopback");
    }

    /** "127.a.b.c:port" when {@code s} is a usable loopback endpoint (host byte 1..254, port 1024..65535), else null. */
    static String parseLoopback(String s) {
        if (s == null) return null;
        java.util.regex.Matcher m = LOOPBACK_RE.matcher(s.trim());
        if (!m.matches()) return null;
        int a = Integer.parseInt(m.group(1)), b = Integer.parseInt(m.group(2)), d = Integer.parseInt(m.group(3));
        int port = Integer.parseInt(m.group(4));
        if (a > 255 || b > 255 || d < 1 || d > 254 || port < 1024 || port > 65535) return null;
        return "127." + a + "." + b + "." + d + ":" + port;
    }

    /**
     * The loopback endpoint ("127.x.y.z:port") of the non-root engine's SOCKS5 inbound (socks-test-in).
     *
     * <p>The inbound has no authentication and every app may connect to loopback, so a fixed, well-known
     * address would let any app probe for the proxy. The first call picks a random free endpoint with
     * {@code xhuskydg_helper get_randport} and keeps it for good (until the user asks for another one in
     * Traffic Settings, see {@link #rerollSocksLoopback}). If the helper cannot run, the legacy fixed endpoint
     * is returned for now and nothing is stored, so the next call tries again.
     */
    static synchronized String socksLoopback(Context c) {
        try {
            String saved = parseLoopback(readText(socksLoopbackFile(c)));
            if (saved != null) return saved;
        } catch (IOException ignored) {
            // first start (or an unreadable file): pick one below
        }
        String fresh = randomLoopback(c);
        if (fresh != null && storeLoopback(c, fresh)) return fresh;
        return SOCKS_LEGACY_HOST + ":" + SOCKS_LEGACY_PORT;
    }

    /** Picks and stores a new random endpoint. Returns it, or null (nothing changed) when none could be had. */
    static synchronized String rerollSocksLoopback(Context c) {
        String old = null;
        try {
            old = parseLoopback(readText(socksLoopbackFile(c)));
        } catch (IOException ignored) {
        }
        for (int i = 0; i < 4; i++) {
            String fresh = randomLoopback(c);
            if (fresh == null) return null;
            if (fresh.equals(old)) continue;
            return storeLoopback(c, fresh) ? fresh : null;
        }
        return null;
    }

    static String socksHost(Context c) {
        String s = socksLoopback(c);
        return s.substring(0, s.lastIndexOf(':'));
    }

    static int socksPort(Context c) {
        String s = socksLoopback(c);
        return Integer.parseInt(s.substring(s.lastIndexOf(':') + 1));
    }

    private static boolean storeLoopback(Context c, String spec) {
        File dst = socksLoopbackFile(c);
        File tmp = new File(dst.getPath() + ".new");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write((spec + "\n").getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        } catch (IOException e) {
            android.util.Log.w("NonRootEnv", "socks_loopback: " + e.getMessage());
            return false;
        }
        if (!tmp.renameTo(dst)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            return false;
        }
        return true;
    }

    /** Runs {@code xhuskydg_helper get_randport} (prints one "A:B" line). Null when it fails or times out. */
    private static String randomLoopback(Context c) {
        File helper = bin(c, "xhuskydg_helper");      // the symlink ensure() creates
        Process p = null;
        try {
            p = new ProcessBuilder(helper.getPath(), "get_randport").redirectErrorStream(true).start();
            p.getOutputStream().close();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] b = new byte[256];
            int n;
            try (InputStream in = p.getInputStream()) {
                while ((n = in.read(b)) > 0 && bo.size() < 1024) bo.write(b, 0, n);
            }
            if (!p.waitFor(5, java.util.concurrent.TimeUnit.SECONDS) || p.exitValue() != 0) return null;
            return parseLoopback(bo.toString("UTF-8"));
        } catch (IOException | InterruptedException e) {
            if (e instanceof InterruptedException) Thread.currentThread().interrupt();
            android.util.Log.w("NonRootEnv", "get_randport: " + e.getMessage());
            return null;
        } finally {
            if (p != null) p.destroy();
        }
    }

    /**
     * Forces the SOCKS5 inbound (tag socks-test-in) of a non-root config onto {@link #socksLoopback}, whatever the
     * file says. That covers a config.v3.json written by an older version (fixed 127.17.1.3:50808), a
     * professional-mode config written by hand, and an external session's config: none of them has to know the
     * random endpoint.
     */
    private static void pinSocksInbound(JSONArray inbounds, String host, int port) throws JSONException {
        for (int i = 0; i < inbounds.length(); i++) {
            JSONObject in = inbounds.optJSONObject(i);
            if (in != null && "socks-test-in".equals(in.optString("tag")) && "socks".equals(in.optString("protocol"))) {
                in.put("listen", host);
                in.put("port", port);
            }
        }
    }

    static File hotspotConfigFile(Context c) {
        return new File(workdir(c), "config.hotspot.json");
    }

    static File hotspotLogFile(Context c) {
        return new File(stubdir(c), "logs/hotspot.log");
    }

    /**
     * Config of the "hotspot bridge" xray (Share proxy via Shizuku): a tun inbound on the fd of
     * the tethering upstream (XRAY_TUN_FD, handed over by vpnrun exactly like the VpnService fd)
     * whose only outbound is a SOCKS5 connection to the main engine's socks-test-in inbound.
     *
     * Everything the user configured (node, chain, routing rules, DNS, fake DNS, sniffing) lives
     * in the main xray, and socks-test-in is routed there exactly like tun-in, so hotspot clients
     * get the same treatment as the phone itself without a second copy of that config, and without
     * a second connection to the server. Written after the main config exists: the port is read
     * from the runtime config the main xray actually runs with.
     */
    static File hotspotConfig(Context c, boolean blockIpv6) throws IOException {
        return hotspotConfig(c, blockIpv6, false);
    }

    /**
     * @param rootEngine root mode: the main engine is the root service, whose socks-test-in sits on
     *                   127.17.1.3:808 (fixed, behind iptables) and whose config the app cannot read.
     */
    static File hotspotConfig(Context c, boolean blockIpv6, boolean rootEngine) throws IOException {
        String host = rootEngine ? SOCKS_TEST_HOST : socksHost(c);
        int port = rootEngine ? SOCKS_TEST_PORT : socksPort(c);
        if (!rootEngine) try {
            JSONObject main = new JSONObject(readText(new File(workdir(c), "config.nonroot.json")));
            JSONArray inbounds = main.optJSONArray("inbounds");
            for (int i = 0; inbounds != null && i < inbounds.length(); i++) {
                JSONObject in = inbounds.optJSONObject(i);
                if (in != null && "socks-test-in".equals(in.optString("tag"))) {
                    host = in.optString("listen", host);
                    port = in.optInt("port", port);
                }
            }
        } catch (IOException | JSONException ignored) {
            // the main engine is not up yet or the file is unreadable: use the stored random endpoint
        }
        try {
            JSONObject cfg = new JSONObject();
            cfg.put("log", new JSONObject().put("loglevel", "warning"));

            JSONObject tun = new JSONObject();
            tun.put("tag", "tun-in");
            tun.put("protocol", "tun");
            tun.put("settings", new JSONObject().put("name", "xraytun1").put("mtu", HotspotService.TUN_MTU));
            cfg.put("inbounds", new JSONArray().put(tun));

            JSONObject server = new JSONObject().put("address", host).put("port", port);
            JSONObject mainOut = new JSONObject();
            mainOut.put("tag", "main");
            mainOut.put("protocol", "socks");
            mainOut.put("settings", server);
            JSONObject reject = new JSONObject().put("action", "block").put("delay", 0).put("logLevel", "none");
            JSONObject block = new JSONObject().put("tag", "block").put("protocol", "freedom")
                    .put("settings", new JSONObject().put("firewall", new JSONArray().put(reject)));
            // "drop": silent block (delay 0, no log, no reply), used for the IPv6 drop rule
            JSONObject dropRule = new JSONObject().put("action", "block").put("delay", 0).put("logLevel", "none");
            JSONObject dropOut = new JSONObject().put("tag", "drop").put("protocol", "freedom")
                    .put("settings", new JSONObject().put("firewall", new JSONArray().put(dropRule)));
            cfg.put("outbounds", new JSONArray().put(mainOut).put(block).put(dropOut));

            JSONArray rules = new JSONArray();
            if (blockIpv6) {
                // "Enable IPv6" off: the main engine only drops IPv6 coming from tun-in, which is
                // not where these clients enter it, so drop it here.
                rules.put(new JSONObject().put("type", "field")
                        .put("ip", new JSONArray().put("::/0")).put("outboundTag", "drop"));
            }
            rules.put(new JSONObject().put("type", "field")
                    .put("inboundTag", new JSONArray().put("tun-in")).put("outboundTag", "main"));
            cfg.put("routing", new JSONObject().put("domainStrategy", "AsIs").put("rules", rules));

            File dst = hotspotConfigFile(c);
            try (FileOutputStream out = new FileOutputStream(dst)) {
                out.write(cfg.toString().getBytes(StandardCharsets.UTF_8));
            }
            return dst;
        } catch (JSONException e) {
            throw new IOException("cannot build the hotspot bridge config: " + e.getMessage());
        }
    }

    private static String readText(File f) throws IOException {
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] b = new byte[16 * 1024];
            int n;
            while ((n = in.read(b)) > 0) bo.write(b, 0, n);
            return bo.toString("UTF-8");
        }
    }

    /**
     * "Enable IPv6" off: put a first routing rule that sends every IPv6 destination coming from
     * the tun to the "drop" outbound (the root engine does the same with ip6tables).
     */
    private static void dropIpv6(JSONObject cfg) throws JSONException {
        JSONObject routing = cfg.optJSONObject("routing");
        if (routing == null) {
            routing = new JSONObject();
            cfg.put("routing", routing);
        }
        // A config written by an older WebUI, or a Professional-mode one, may have no "drop" outbound:
        // add it, or the rule below would point at a missing tag and the IPv6 traffic would leak to the default outbound.
        JSONArray outbounds = cfg.optJSONArray("outbounds");
        if (outbounds == null) {
            outbounds = new JSONArray();
            cfg.put("outbounds", outbounds);
        }
        boolean hasDrop = false;
        for (int i = 0; i < outbounds.length(); i++) {
            JSONObject ob = outbounds.optJSONObject(i);
            if (ob != null && "drop".equals(ob.optString("tag"))) { hasDrop = true; break; }
        }
        if (!hasDrop) {
            JSONObject dropRule = new JSONObject().put("action", "block").put("delay", 0).put("logLevel", "none");
            outbounds.put(new JSONObject().put("tag", "drop").put("protocol", "freedom")
                    .put("settings", new JSONObject().put("firewall", new JSONArray().put(dropRule))));
        }
        JSONArray rules = routing.optJSONArray("rules");
        JSONArray out = new JSONArray();
        JSONObject drop = new JSONObject();
        drop.put("type", "field");
        drop.put("inboundTag", new JSONArray().put("tun-in"));
        drop.put("ip", new JSONArray().put("::/0"));
        drop.put("outboundTag", "drop");
        out.put(drop);
        if (rules != null) for (int i = 0; i < rules.length(); i++) out.put(rules.get(i));
        routing.put("rules", out);
    }

    private static void stripMarks(Object node) throws JSONException {
        if (node instanceof JSONObject) {
            JSONObject o = (JSONObject) node;
            JSONObject so = o.optJSONObject("sockopt");
            if (so != null) so.remove("mark");
            JSONArray names = o.names();
            if (names != null) {
                for (int i = 0; i < names.length(); i++) stripMarks(o.get(names.getString(i)));
            }
        } else if (node instanceof JSONArray) {
            JSONArray a = (JSONArray) node;
            for (int i = 0; i < a.length(); i++) stripMarks(a.get(i));
        }
    }
}
