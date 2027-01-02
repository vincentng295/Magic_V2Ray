package com.huskydg.magicv2ray;

import java.io.File;
import java.util.Arrays;
import java.io.FileOutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

public class RemoteWebTest {
    static int fails = 0, passes = 0;
    static void check(String name, boolean ok) {
        if (ok) { passes++; System.out.println("PASS " + name); } else { fails++; System.out.println("FAIL " + name); }
    }

    static final List<String> calls = new ArrayList<>();

    static class Stub implements RemoteEngine {
        File dd, md;
        Stub(File dd, File md) { this.dd = dd; this.md = md; }
        public String mode() { return "root"; }
        public File moddir() { return md; }
        public File datadir() { return dd; }
        public File rundir() { return new File(dd, "run"); }
        public Result proxy(String v) { calls.add("proxy:" + v); return new Result(v.equals("status") ? 0 : 0, v.equals("status") ? "running\n" : "ok\n", ""); }
        public Result traffic(String v) { calls.add("traffic:" + v); return new Result(0, "", ""); }
        volatile String lastExport;
        public byte[] exportLogs(String files) { lastExport = files; return "PK-zip".getBytes(); }
        public String addrInfo() { return "1: lo inet 127.0.0.1/8"; }
        public String socksLoopback() { return "127.17.1.3:808"; }
        public void onConfigChanged() { calls.add("cfgchanged"); }
        volatile String lastProbeCfg;
        public Result probeObs(int slot, String cfg, int waitMs) { lastProbeCfg = cfg; return new Result(0, "proxy\t1\t123\n", ""); }
        public Result probeStart(int slot, String cfg) { lastProbeCfg = cfg; return new Result(0, "0123456789abcdef", "127.17.1." + (10 + slot) + ":" + (21000 + slot)); }
        public void probeStop(String h) { calls.add("probestop:" + h); }
        public boolean probeSocks(String addr) { return addr.equals("127.17.1.10:21000"); }
        public Result download(String opts, File dest) {
            lastDownload = opts;
            try {
                byte[] d = new byte[40]; d[0] = 0x0a;
                if (opts.contains("tiny")) d = new byte[3];
                if (opts.contains("wrongformat")) d[0] = 0x00;
                Files.write(dest.toPath(), d);
            } catch (Exception e) { return new Result(1, "", "{}"); }
            return new Result(0, dest.getPath(), "{\"ok\":true}");
        }
        volatile String lastDownload;
        public String appsJson() { return "[{\"packageName\":\"com.a.b\",\"appLabel\":\"Aa\",\"isSystem\":false,\"uid\":10001,\"versionName\":\"1\",\"versionCode\":1}]"; }
        public byte[] appIcon(String pkg) { return pkg.equals("com.a.b") ? new byte[]{(byte) 0x89, 'P', 'N', 'G'} : null; }
        volatile String lastHttp;
        // HttpBridge needs the Android framework; the test only looks at the options the API hands over.
        public Result http(String o) { lastHttp = o; return new Result(0, "body-ok", "{\"ok\":true,\"status\":200}"); }
    }
    static Stub stub;

    static HttpClient http = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
    static String base;

    static HttpResponse<String> req(String method, String path, String body, String cookie, String csrf, String origin) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(base + path));
        if (body != null) b.header("Content-Type", "application/json");
        if (cookie != null) b.header("Cookie", "mv_session=" + cookie);
        if (csrf != null) b.header("X-MV-CSRF", csrf);
        if (origin != null) b.header("Origin", origin);
        b.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
        return http.send(b.build(), HttpResponse.BodyHandlers.ofString());
    }

    static String cookieOf(HttpResponse<String> r) {
        for (String c : r.headers().allValues("set-cookie")) if (c.startsWith("mv_session=")) return c.substring(11, c.indexOf(';'));
        return null;
    }
    static String jstr(String json, String key) throws Exception {
        Object o = MiniJson.parseObject(json).get(key);
        return o == null ? null : o.toString();
    }

    public static void main(String[] a) throws Exception {
        File tmp = Files.createTempDirectory("mvweb").toFile();
        File dd = new File(tmp, "data"); dd.mkdirs();
        File md = new File(tmp, "mod"); md.mkdirs();
        Files.write(new File(md, "module.prop").toPath(), "id=x\nversion=v6.0.1\n".getBytes());
        new File(md, "bin").mkdirs();
        byte[] bundledGeo = new byte[64]; bundledGeo[0] = 0x0a; Arrays.fill(bundledGeo, 1, 64, (byte) 7);
        Files.write(new File(md, "bin/geoip.dat").toPath(), bundledGeo);
        File apk = new File(tmp, "app.apk");
        try (ZipOutputStream z = new ZipOutputStream(new FileOutputStream(apk))) {
            String[][] f = {
                {"assets/webroot/index.html", "<html><head><script src=\"theme.js\"></script></head><body><script src=\"main.js\"></script></body></html>"},
                {"assets/webroot/login.html", "<html>login</html>"},
                {"assets/webroot/remote-login.js", "//login"},
                {"assets/webroot/favicon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"/>"},
                {"assets/webroot/main.js", "//main"},
                {"assets/webroot/theme.js", "//theme"}};
            for (String[] e : f) { z.putNextEntry(new ZipEntry(e[0])); z.write(e[1].getBytes()); z.closeEntry(); }
        }
        File cfgFile = new File(dd, RemoteConfig.FILE_NAME);

        // 1. no credentials -> must refuse to start
        RemoteConfig bad = new RemoteConfig(); bad.enabled = true; bad.bind = "127.0.0.1"; bad.port = 18931;
        boolean refused = false;
        try { new RemoteWebServer(bad, new Stub(dd, md), cfgFile, new RemoteWebServer.ApkAssets(apk), null).start(); } catch (Exception e) { refused = true; }
        check("refuses to start without credentials", refused);
        check("weak password rejected", new RemoteConfig().setCredentials("admin", "short") != null);
        check("bad user rejected", new RemoteConfig().setCredentials("a;b", "longenough1") != null);

        // listen addresses: IPv4 and IPv6 literals, comma separated
        check("bind: default is v4 + v6", RemoteConfig.validBind(RemoteConfig.DEFAULT_BIND) && new RemoteConfig().bind.equals("0.0.0.0,::"));
        check("bind: single v4 still valid", RemoteConfig.validBind("127.0.0.1"));
        check("bind: v6 literals", RemoteConfig.validBind("::") && RemoteConfig.validBind("::1") && RemoteConfig.validBind("0.0.0.0, fe80::1"));
        check("bind: junk refused", !RemoteConfig.validBind("") && !RemoteConfig.validBind("localhost") && !RemoteConfig.validBind("256.1.1.1")
                && !RemoteConfig.validBind("0.0.0.0;id") && !RemoteConfig.validBind(":::::") && !RemoteConfig.validBind("a,b"));
        {
            RemoteConfig dual = new RemoteConfig();
            dual.enabled = true; dual.bind = "0.0.0.0,::"; dual.port = 18933;
            dual.setCredentials("admin", "S3cret-pass!");
            RemoteWebServer ds = new RemoteWebServer(dual, new Stub(dd, md), cfgFile, new RemoteWebServer.ApkAssets(apk), System.out::println);
            ds.start();
            String keep = base;
            base = "http://127.0.0.1:18933";
            check("dual bind: reachable over IPv4", req("GET", "/login.html", null, null, null, null).statusCode() == 200);
            boolean v6 = false;
            try (java.net.Socket probe = new java.net.Socket()) { probe.bind(new java.net.InetSocketAddress(java.net.InetAddress.getByName("::1"), 0)); v6 = true; } catch (Exception e) { /* no IPv6 loopback here */ }
            if (v6) {
                base = "http://[::1]:18933";
                check("dual bind: reachable over IPv6", req("GET", "/login.html", null, null, null, null).statusCode() == 200);
            } else System.out.println("SKIP dual bind over IPv6 (no ::1 on this host)");
            base = keep;
            ds.stop();
        }

        RemoteConfig cfg = new RemoteConfig();
        cfg.enabled = true; cfg.bind = "127.0.0.1"; cfg.port = 18932;
        check("set credentials", cfg.setCredentials("admin", "S3cret-pass!") == null);
        cfg.save(cfgFile);
        check("config file has no plaintext password", !new String(Files.readAllBytes(cfgFile.toPath())).contains("S3cret"));
        check("reload keeps hash", RemoteConfig.load(cfgFile).verify("admin", "S3cret-pass!"));
        check("wrong password fails", !cfg.verify("admin", "nope-nope-nope"));

        RemoteWebServer srv = new RemoteWebServer(cfg, (stub = new Stub(dd, md)), cfgFile, new RemoteWebServer.ApkAssets(apk), System.out::println);
        srv.start();
        base = "http://127.0.0.1:18932";

        // 2. anonymous access
        HttpResponse<String> r = req("GET", "/", null, null, null, null);
        check("anon / redirects to login", r.statusCode() == 302 && r.headers().firstValue("location").orElse("").equals("/login.html"));
        check("login page public", req("GET", "/login.html", null, null, null, null).statusCode() == 200);
        HttpResponse<String> fav = req("GET", "/favicon.svg", null, null, null, null);
        check("favicon public", fav.statusCode() == 200 && fav.headers().firstValue("content-type").orElse("").startsWith("image/svg+xml"));
        check("main.js needs login", req("GET", "/main.js", null, null, null, null).statusCode() == 401);
        check("api needs login", req("GET", "/api/info", null, null, null, null).statusCode() == 401);
        check("security headers", r.headers().firstValue("x-frame-options").isPresent() && r.headers().firstValue("content-security-policy").isPresent());

        // 3. login
        r = req("POST", "/api/login", "{\"user\":\"admin\",\"password\":\"S3cret-pass!\"}", null, null, "http://evil.example");
        check("cross-origin login refused", r.statusCode() == 403);
        r = req("POST", "/api/login", "{\"user\":\"admin\",\"password\":\"S3cret-pass!\"}", null, null, null);
        check("login ok", r.statusCode() == 200);
        String ck = cookieOf(r), csrf = jstr(r.body(), "csrf");
        check("cookie flags", r.headers().allValues("set-cookie").get(0).contains("HttpOnly") && r.headers().allValues("set-cookie").get(0).contains("SameSite=Strict"));

        // 4. authenticated
        r = req("GET", "/api/info", null, ck, null, null);
        check("info", r.statusCode() == 200 && r.body().contains("\"mode\":\"root\"") && r.body().contains("v6.0.1"));
        r = req("GET", "/", null, ck, null, null);
        check("index served with shim injected", r.statusCode() == 200 && r.body().indexOf("remote-shim.js") > 0 && r.body().indexOf("remote-shim.js") < r.body().indexOf("theme.js") && r.body().contains("remote-override.js"));
        check("static file after login", req("GET", "/main.js", null, ck, null, null).statusCode() == 200);
        for (String bad2 : new String[]{"/../etc/passwd", "/..%2f..%2fetc/passwd", "/a//b.js", "/data/adb/x", "/main.js%00.png", "/.hidden.js", "/webui_remote.json"}) {
            int sc = req("GET", bad2, null, ck, null, null).statusCode();
            check("static traversal blocked: " + bad2, sc == 404 || sc == 400);
        }
        check("config file not served", req("GET", "/api/files/webui_remote", null, ck, null, null).statusCode() == 404);

        // CSRF
        calls.clear();
        check("POST without csrf refused", req("POST", "/api/proxy/stop", "{}", ck, null, null).statusCode() == 403);
        check("POST wrong csrf refused", req("POST", "/api/proxy/stop", "{}", ck, "deadbeef", null).statusCode() == 403);
        check("no engine call without csrf", calls.isEmpty());
        check("cross-origin POST refused", req("POST", "/api/proxy/stop", "{}", ck, csrf, "http://evil.example").statusCode() == 403);
        r = req("POST", "/api/proxy/restart", "{}", ck, csrf, "http://127.0.0.1:18932");
        check("proxy restart ok", r.statusCode() == 200 && calls.contains("proxy:restart"));
        r = req("GET", "/api/proxy/status", null, ck, null, null);
        check("status running", r.body().contains("\"state\":\"running\""));
        calls.clear();
        for (String v : new String[]{"start;reboot", "start%20;id", "$(id)", "status%0aid", "..%2fstart", "exec", "rm"}) {
            check("verb rejected: " + v, req("POST", "/api/proxy/" + v, "{}", ck, csrf, null).statusCode() == 404);
        }
        check("no engine call for bad verbs", calls.isEmpty());
        HttpRequest fr = HttpRequest.newBuilder(URI.create(base + "/api/proxy/stop")).header("Content-Type", "application/x-www-form-urlencoded")
            .header("Cookie", "mv_session=" + ck).header("X-MV-CSRF", csrf).POST(HttpRequest.BodyPublishers.ofString("x=1")).build();
        check("form-style body refused", http.send(fr, HttpResponse.BodyHandlers.ofString()).statusCode() == 415 && !calls.contains("proxy:stop"));

        // files
        r = req("PUT", "/api/files/config", "{\"content\":\"{\\\"a\\\":1}\"}", ck, csrf, null);
        check("PUT config", r.statusCode() == 200 && new String(Files.readAllBytes(new File(dd, "config.v3.json").toPath())).equals("{\"a\":1}"));
        r = req("GET", "/api/files/config", null, ck, null, null);
        check("GET config", jstr(r.body(), "content").equals("{\"a\":1}"));
        r = req("POST", "/api/logs/export", "{\"files\":{\"settings.txt\":\"s\",\"app.log\":\"x\"}}", ck, csrf, null);
        check("log export is a zip", r.statusCode() == 200 && r.body().equals("PK-zip")
                && r.headers().firstValue("content-type").orElse("").equals("application/zip"));
        check("log export keeps only the page's files", stub.lastExport.contains("settings.txt") && !stub.lastExport.contains("app.log"));
        check("log export needs csrf", req("POST", "/api/logs/export", "{\"files\":{}}", ck, null, null).statusCode() == 403);
        check("log export needs files", req("POST", "/api/logs/export", "{}", ck, csrf, null).statusCode() == 400);
        check("PUT unknown key", req("PUT", "/api/files/passwd", "{\"content\":\"x\"}", ck, csrf, null).statusCode() == 404);
        check("PUT traversal key", req("PUT", "/api/files/..%2f..%2fetc%2fcron", "{\"content\":\"x\"}", ck, csrf, null).statusCode() == 404);
        check("PUT NUL refused", req("PUT", "/api/files/hosts", "{\"content\":\"a\\u0000b\"}", ck, csrf, null).statusCode() == 400);
        check("PUT read-only refused", req("PUT", "/api/files/iphunt", "{\"content\":\"x\"}", ck, csrf, null).statusCode() == 403);
        check("DELETE file", req("DELETE", "/api/files/config", null, ck, csrf, null).statusCode() == 200 && !new File(dd, "config.v3.json").exists());
        check("no tmp files left", dd.list((d, n) -> n.contains(".tmp.")).length == 0);

        // traffic
        calls.clear();
        check("traffic bad mac", req("POST", "/api/traffic", "{\"verb\":\"traffic_block\",\"args\":[\"aa:bb;rm -rf /\"]}", ck, csrf, null).statusCode() == 400);
        check("traffic bad verb", req("POST", "/api/traffic", "{\"verb\":\"traffic_block; id\",\"args\":[]}", ck, csrf, null).statusCode() == 400);
        check("traffic no calls so far", calls.isEmpty());
        // ---- network tests
        try (java.net.ServerSocket open = new java.net.ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1"))) {
            r = req("POST", "/api/tcping", "{\"host\":\"127.0.0.1\",\"port\":" + open.getLocalPort() + ",\"timeoutMs\":2000}", ck, csrf, null);
            check("tcping open port", r.statusCode() == 200 && r.body().contains("\"ok\":true") && !r.body().contains("\"ms\":-1"));
            r = req("POST", "/api/tcping", "{\"host\":\"203.0.113.1,127.0.0.1\",\"port\":" + open.getLocalPort() + ",\"timeoutMs\":2000}", ck, csrf, null);
            check("tcping host list falls through", r.statusCode() == 200 && r.body().contains("\"ok\":true"));
        }
        int closedPort;
        try (java.net.ServerSocket spare = new java.net.ServerSocket(0)) { closedPort = spare.getLocalPort(); }
        r = req("POST", "/api/tcping", "{\"host\":\"127.0.0.1\",\"port\":" + closedPort + ",\"timeoutMs\":1000}", ck, csrf, null);
        check("tcping closed port", r.statusCode() == 200 && r.body().contains("\"ms\":-1") && r.body().contains("\"ok\":false"));
        for (String h : new String[]{"-oProxyCommand=id", "a;id", "a b", "$(id)", "", "a,,b", "host\\nx"}) {
            check("tcping bad host: " + h, req("POST", "/api/tcping", "{\"host\":\"" + h + "\",\"port\":443}", ck, csrf, null).statusCode() == 400);
        }
        check("tcping port 0", req("POST", "/api/tcping", "{\"host\":\"a.b\",\"port\":0}", ck, csrf, null).statusCode() == 400);
        check("tcping port 70000", req("POST", "/api/tcping", "{\"host\":\"a.b\",\"port\":70000}", ck, csrf, null).statusCode() == 400);
        check("tcping needs csrf", req("POST", "/api/tcping", "{\"host\":\"a.b\",\"port\":443}", ck, null, null).statusCode() == 403);
        check("http needs a session", req("POST", "/api/http", "{\"url\":\"https://a.b\"}", null, null, null).statusCode() == 401);
        r = req("POST", "/api/http", "{\"url\":\"https://example.com/sub\",\"socks\":\"127.17.1.3:808\",\"headers\":{\"User-Agent\":\"clash\",\"Host\":\"evil.example\",\"X-Bad\":\"a\\r\\nInjected: 1\",\"Bad Name\":\"x\"},"
                + "\"maxRedirects\":99,\"timeoutMs\":999999,\"maxBytes\":999999999,\"schemes\":\"file\",\"blockLocal\":false,\"path\":\"/etc/passwd\"}", ck, csrf, null);
        String ho = stub.lastHttp == null ? "" : stub.lastHttp;
        check("http ok", r.statusCode() == 200 && r.body().contains("body-ok") && r.body().contains("\"ok\":true"));
        check("http: forced http(s) only + no local targets", ho.contains("\"schemes\":\"http,https\"") && ho.contains("\"blockLocal\":true"));
        check("http: unknown options dropped", !ho.contains("passwd") && !ho.contains("file"));
        check("http: headers filtered", ho.contains("clash") && !ho.contains("evil.example") && !ho.contains("Injected") && !ho.contains("Bad Name"));
        check("http: limits clamped", ho.contains("\"maxRedirects\":5") && ho.contains("\"timeoutMs\":60000") && ho.contains("\"maxBytes\":16777216"));
        check("http: own socks kept", ho.contains("\"socks\":\"127.17.1.3:808\""));
        check("http: foreign socks refused", req("POST", "/api/http", "{\"url\":\"https://a.b\",\"socks\":\"127.0.0.1:9050\"}", ck, csrf, null).statusCode() == 400);
        check("http: remote socks refused", req("POST", "/api/http", "{\"url\":\"https://a.b\",\"socks\":\"10.0.0.1:1080\"}", ck, csrf, null).statusCode() == 400);
        check("http: bad method", req("POST", "/api/http", "{\"url\":\"https://a.b\",\"method\":\"DELETE\"}", ck, csrf, null).statusCode() == 400);
        check("http: empty url", req("POST", "/api/http", "{\"url\":\"\"}", ck, csrf, null).statusCode() == 400);
        check("http: huge POST body", req("POST", "/api/http", "{\"url\":\"https://a.b\",\"method\":\"POST\",\"body\":\"" + "x".repeat(300_000) + "\"}", ck, csrf, null).statusCode() == 400);

        // ---- node probes
        java.util.function.Function<String, String> b64 = x -> java.util.Base64.getEncoder().encodeToString(x.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        String obsCfg = "{\"inbounds\":[],\"api\":{\"tag\":\"api\",\"listen\":\"127.17.1.10:21000\",\"services\":[\"ObservatoryService\"]},"
                + "\"observatory\":{\"subjectSelector\":[\"proxy\"],\"probeUrl\":\"https://www.gstatic.com/generate_204\"},\"log\":{\"access\":\"/data/evil\"},\"outbounds\":[]}";
        r = req("POST", "/api/probe/obs", "{\"slot\":0,\"config\":\"" + b64.apply(obsCfg) + "\"}", ck, csrf, null);
        check("probe obs ok", r.statusCode() == 200 && r.body().contains("\"ok\":true") && r.body().contains("123"));
        check("probe obs: log files removed", stub.lastProbeCfg != null && stub.lastProbeCfg.contains("\"loglevel\":\"none\"") && !stub.lastProbeCfg.contains("evil"));
        String[] badObs = {
            obsCfg.replace("127.17.1.10:21000", "0.0.0.0:21000"),
            obsCfg.replace("\"ObservatoryService\"", "\"HandlerService\""),
            obsCfg.replace("\"inbounds\":[]", "\"inbounds\":[{\"protocol\":\"socks\",\"listen\":\"0.0.0.0\",\"port\":1080}]"),
            obsCfg.replace("\"services\":[\"ObservatoryService\"]", "\"services\":[\"ObservatoryService\",\"StatsService\"]"),
            "{\"inbounds\":[]}",
            "not json"};
        for (int i = 0; i < badObs.length; i++) {
            check("probe obs refused #" + i, req("POST", "/api/probe/obs", "{\"slot\":0,\"config\":\"" + b64.apply(badObs[i]) + "\"}", ck, csrf, null).statusCode() == 400);
        }
        check("probe obs: slot out of range", req("POST", "/api/probe/obs", "{\"slot\":99,\"config\":\"" + b64.apply(obsCfg) + "\"}", ck, csrf, null).statusCode() == 400);
        check("probe obs: slot must match the address", req("POST", "/api/probe/obs", "{\"slot\":1,\"config\":\"" + b64.apply(obsCfg) + "\"}", ck, csrf, null).statusCode() == 400);
        check("probe obs: bad base64", req("POST", "/api/probe/obs", "{\"slot\":0,\"config\":\"***\"}", ck, csrf, null).statusCode() == 400);
        String sockCfg = "{\"inbounds\":[{\"tag\":\"socks-test-in\",\"port\":21000,\"listen\":\"127.17.1.10\",\"protocol\":\"socks\",\"settings\":{\"auth\":\"noauth\",\"udp\":true}}],"
                + "\"api\":{\"tag\":\"api\",\"listen\":\"0.0.0.0:9999\",\"services\":[\"HandlerService\"]},\"outbounds\":[]}";
        r = req("POST", "/api/probe/start", "{\"slot\":0,\"config\":\"" + b64.apply(sockCfg) + "\"}", ck, csrf, null);
        check("probe start ok", r.statusCode() == 200 && r.body().contains("0123456789abcdef") && r.body().contains("127.17.1.10:21000"));
        check("probe start: foreign API dropped", !stub.lastProbeCfg.contains("9999") && !stub.lastProbeCfg.contains("HandlerService"));
        check("probe start: inbound on 0.0.0.0 refused", req("POST", "/api/probe/start", "{\"slot\":0,\"config\":\"" + b64.apply(sockCfg.replace("127.17.1.10\"", "0.0.0.0\"")) + "\"}", ck, csrf, null).statusCode() == 400);
        check("probe start: two inbounds refused", req("POST", "/api/probe/start", "{\"slot\":0,\"config\":\"" + b64.apply(sockCfg.replace("\"inbounds\":[", "\"inbounds\":[{\"protocol\":\"http\",\"port\":8080,\"listen\":\"0.0.0.0\"},")) + "\"}", ck, csrf, null).statusCode() == 400);
        check("probe stop bad handle", req("POST", "/api/probe/stop", "{\"handle\":\"../../x\"}", ck, csrf, null).statusCode() == 400);
        check("probe stop", req("POST", "/api/probe/stop", "{\"handle\":\"0123456789abcdef\"}", ck, csrf, null).statusCode() == 200 && calls.contains("probestop:0123456789abcdef"));
        check("http through a running probe's socks", req("POST", "/api/http", "{\"url\":\"https://icanhazip.com\",\"socks\":\"127.17.1.10:21000\"}", ck, csrf, null).statusCode() == 200);
        check("http through another probe address refused", req("POST", "/api/http", "{\"url\":\"https://icanhazip.com\",\"socks\":\"127.17.1.11:21001\"}", ck, csrf, null).statusCode() == 400);

        // ---- node probe processes (RemoteProbes) with a fake xray and a fake helper
        {
            File pdir = Files.createTempDirectory("probes").toFile();
            File fx = new File(pdir, "xray"), fh = new File(pdir, "helper"), cdir = new File(pdir, "run/nodetest"), assetsDir = new File(pdir, "assets");
            assetsDir.mkdirs();
            Files.write(fx.toPath(), ("#!/bin/sh\necho \"$XRAY_LOCATION_ASSET\" > \"" + pdir + "/env.txt\"\nexec sh -c 'while :; do sleep 1; done' sh \"$@\"\n").getBytes());
            Files.write(fh.toPath(), ("#!/bin/sh\necho \"$@\" > \"" + pdir + "/helper.args\"\nprintf 'proxy\\t1\\t42\\n'\n").getBytes());
            fx.setExecutable(true); fh.setExecutable(true);
            java.util.function.Supplier<File> as = () -> assetsDir;
            java.util.function.Function<String, Integer> procs = needle -> {
                int n = 0;
                File[] ps = new File("/proc").listFiles();
                if (ps != null) for (File q : ps) {
                    if (!q.getName().matches("[0-9]+")) continue;
                    try { if (new String(Files.readAllBytes(new File(q, "cmdline").toPath()), StandardCharsets.ISO_8859_1).contains(needle)) n++; } catch (Exception e) { /* gone */ }
                }
                return n;
            };
            if (new File("/proc/self/cmdline").canRead()) {
                RemoteProbes rp = new RemoteProbes(fx, fh, cdir, as);
                RemoteEngine.Result st = rp.start(0, "{\"secret\":\"node-credentials\"}");
                check("probes: start", st.code == 0 && st.out.matches("[0-9a-f]{16}") && st.err.equals("127.17.1.10:21000") && rp.hasSocks("127.17.1.10:21000"));
                File cf = new File(cdir, "0.json");
                check("probes: config written", cf.isFile() && new String(Files.readAllBytes(cf.toPath())).contains("node-credentials"));
                check("probes: config is private (0600, dir 0700)", Files.getPosixFilePermissions(cf.toPath()).equals(java.nio.file.attribute.PosixFilePermissions.fromString("rw-------"))
                        && Files.getPosixFilePermissions(cdir.toPath()).equals(java.nio.file.attribute.PosixFilePermissions.fromString("rwx------")));
                Thread.sleep(300);
                check("probes: xray got the assets dir", new String(Files.readAllBytes(new File(pdir, "env.txt").toPath())).trim().equals(assetsDir.getPath()));
                check("probes: xray process is running", procs.apply(cdir.getPath() + "/0.json") == 1);
                RemoteEngine.Result st2 = rp.start(0, "{\"secret\":\"two\"}");
                check("probes: same slot replaces the old one", st2.code == 0 && rp.active() == 1 && !rp.hasSocks("x") && !st2.out.equals(st.out));
                Thread.sleep(300);
                check("probes: the replaced xray is gone", procs.apply(cdir.getPath() + "/0.json") == 1);
                rp.stop(st2.out);
                Thread.sleep(300);
                check("probes: stop kills xray and removes the config", rp.active() == 0 && !cf.exists() && procs.apply(cdir.getPath() + "/0.json") == 0);
                check("probes: bad slot", rp.start(99, "{}").code == 400 && rp.start(-1, "{}").code == 400);
                RemoteEngine.Result ob = rp.obs(2, "{}", 12000);
                check("probes: obs returns the helper's output and cleans up", ob.code == 0 && ob.out.contains("42") && rp.active() == 0 && !new File(cdir, "2.json").exists());
                check("probes: obsprobe arguments", new String(Files.readAllBytes(new File(pdir, "helper.args").toPath())).trim().equals("obsprobe 127.17.1.12:21002 12000 proxy"));
                RemoteProbes shortLived = new RemoteProbes(fx, fh, cdir, as, 400);
                shortLived.start(3, "{}");
                Thread.sleep(1200);
                check("probes: killed after the time limit", shortLived.active() == 0 && !new File(cdir, "3.json").exists() && procs.apply(cdir.getPath() + "/3.json") == 0);
                RemoteProbes orphanMaker = new RemoteProbes(fx, fh, cdir, as);
                orphanMaker.start(4, "{}");
                Thread.sleep(300);
                check("probes: orphan exists", procs.apply(cdir.getPath() + "/4.json") == 1);
                RemoteProbes after = new RemoteProbes(fx, fh, cdir, as);            // the next run of the process
                after.start(5, "{}");
                Thread.sleep(500);
                check("probes: leftovers of an earlier run are killed", procs.apply(cdir.getPath() + "/4.json") == 0 && !new File(cdir, "4.json").exists() && procs.apply(cdir.getPath() + "/5.json") == 1);
                after.stopAll(); orphanMaker.stopAll();
                check("probes: no xray at all without the binary", new RemoteProbes(new File(pdir, "nope"), fh, cdir, as).start(0, "{}").code == 127);
            } else System.out.println("SKIP probe process tests (no /proc)");
            String withMark = "{\"inbounds\":[{\"tag\":\"socks-test-in\",\"port\":21000,\"listen\":\"127.17.1.10\",\"protocol\":\"socks\"}],\"outbounds\":[{\"tag\":\"proxy\",\"streamSettings\":{\"sockopt\":{\"mark\":255,\"tcpFastOpen\":true}}}]}";
            String kept = RemoteApi.checkProbeConfig(b64.apply(withMark), 0, false, false), stripped = RemoteApi.checkProbeConfig(b64.apply(withMark), 0, false, true);
            check("probe config: root keeps sockopt.mark", kept.contains("\"mark\":255"));
            check("probe config: non-root drops it (and only it)", !stripped.contains("\"mark\"") && stripped.contains("tcpFastOpen"));
        }

        // ---- geo databases
        File geo = new File(dd, "location_assets");
        byte[] g1 = new byte[40]; g1[0] = 0x0a; Arrays.fill(g1, 1, 40, (byte) 5);
        String d1 = java.util.Base64.getEncoder().encodeToString(Arrays.copyOfRange(g1, 0, 25)), d2 = java.util.Base64.getEncoder().encodeToString(Arrays.copyOfRange(g1, 25, 40));
        check("geo list empty", req("GET", "/api/geo", null, ck, null, null).body().contains("\"text\":\"\""));
        check("geo chunk 1", req("POST", "/api/geo/chunk", "{\"name\":\"my.dat\",\"offset\":0,\"data\":\"" + d1 + "\",\"last\":false}", ck, csrf, null).statusCode() == 200);
        check("geo chunk out of order", req("POST", "/api/geo/chunk", "{\"name\":\"my.dat\",\"offset\":7,\"data\":\"" + d2 + "\",\"last\":true}", ck, csrf, null).statusCode() == 409);
        r = req("POST", "/api/geo/chunk", "{\"name\":\"my.dat\",\"offset\":25,\"data\":\"" + d2 + "\",\"last\":true}", ck, csrf, null);
        check("geo chunk last installs", r.statusCode() == 200 && r.body().contains("\"result\":\"OK\"") && Arrays.equals(Files.readAllBytes(new File(geo, "my.dat").toPath()), g1) && !new File(geo, "my.dat.new").exists());
        r = req("GET", "/api/geo", null, ck, null, null);
        check("geo list shows it, not bundled", r.body().contains("my.dat|40|") && r.body().contains("|0\\n"));
        check("geo upload wrong format", req("POST", "/api/geo/chunk", "{\"name\":\"bad.dat\",\"offset\":0,\"data\":\"" + java.util.Base64.getEncoder().encodeToString(new byte[40]) + "\",\"last\":true}", ck, csrf, null).body().contains("FAIL_FORMAT") && !new File(geo, "bad.dat").exists());
        check("geo upload too small", req("POST", "/api/geo/chunk", "{\"name\":\"tiny.dat\",\"offset\":0,\"data\":\"AAo=\",\"last\":true}", ck, csrf, null).body().contains("FAIL_SIZE"));
        for (String bn : new String[]{"../x.dat", "a/b.dat", "x.txt", ".dat", "a b.dat", ""}) {
            check("geo bad name: " + bn, req("POST", "/api/geo/chunk", "{\"name\":\"" + bn + "\",\"offset\":0,\"data\":\"AA==\",\"last\":true}", ck, csrf, null).statusCode() == 400);
        }
        check("geo rename", req("POST", "/api/geo/rename", "{\"from\":\"my.dat\",\"to\":\"your.dat\"}", ck, csrf, null).body().contains("\"result\":\"OK\"") && new File(geo, "your.dat").isFile() && !new File(geo, "my.dat").exists());
        Files.write(new File(geo, "other.dat").toPath(), g1);
        check("geo rename onto existing", req("POST", "/api/geo/rename", "{\"from\":\"your.dat\",\"to\":\"other.dat\"}", ck, csrf, null).body().contains("EXISTS") && new File(geo, "your.dat").isFile());
        check("geo rename traversal refused", req("POST", "/api/geo/rename", "{\"from\":\"your.dat\",\"to\":\"../evil.dat\"}", ck, csrf, null).statusCode() == 400);
        check("geo delete", req("POST", "/api/geo/delete", "{\"name\":\"other.dat\"}", ck, csrf, null).statusCode() == 200 && !new File(geo, "other.dat").exists());
        Files.write(new File(geo, "geoip.dat").toPath(), g1);
        check("geo delete geoip.dat puts the bundled copy back", req("POST", "/api/geo/delete", "{\"name\":\"geoip.dat\"}", ck, csrf, null).statusCode() == 200 && Arrays.equals(Files.readAllBytes(new File(geo, "geoip.dat").toPath()), bundledGeo));
        check("geo list: bundled copy flagged", req("GET", "/api/geo", null, ck, null, null).body().contains("geoip.dat|64|") );
        r = req("POST", "/api/geo/download", "{\"url\":\"https://example.com/geosite-x.dat\"}", ck, csrf, null);
        String dlPath = jstr(r.body(), "path");
        check("geo download", r.statusCode() == 200 && dlPath != null && new File(dlPath).isFile() && stub.lastDownload.contains("\"blockLocal\":true") && stub.lastDownload.contains("\"schemes\":\"http,https\""));
        check("geo download bad url", req("POST", "/api/geo/download", "{\"url\":\"file:///etc/passwd\"}", ck, csrf, null).statusCode() == 400);
        check("geo download url with a quote", req("POST", "/api/geo/download", "{\"url\":\"https://a.b/x'y.dat\"}", ck, csrf, null).statusCode() == 400);
        check("geo install", req("POST", "/api/geo/install", "{\"src\":\"" + dlPath + "\",\"name\":\"geosite-x.dat\"}", ck, csrf, null).body().contains("\"result\":\"OK\"") && new File(geo, "geosite-x.dat").isFile() && !new File(dlPath).exists());
        check("geo install outside the download folder refused", req("POST", "/api/geo/install", "{\"src\":\"" + new File(geo, "your.dat").getPath() + "\",\"name\":\"z.dat\"}", ck, csrf, null).statusCode() == 400 && new File(geo, "your.dat").isFile());
        check("geo install traversal refused", req("POST", "/api/geo/install", "{\"src\":\"" + new File(dd, "dl/../location_assets/your.dat").getPath() + "\",\"name\":\"z.dat\"}", ck, csrf, null).statusCode() == 400);
        r = req("POST", "/api/geo/download", "{\"url\":\"https://example.com/tiny.dat\"}", ck, csrf, null);
        check("geo install: too small", req("POST", "/api/geo/install", "{\"src\":\"" + jstr(r.body(), "path") + "\",\"name\":\"tiny.dat\"}", ck, csrf, null).body().contains("FAIL_SIZE") && !new File(geo, "tiny.dat").exists());
        check("geo needs csrf", req("POST", "/api/geo/delete", "{\"name\":\"your.dat\"}", ck, null, null).statusCode() == 403);

        // ---- installed apps
        r = req("GET", "/api/apps", null, ck, null, null);
        check("apps list", r.statusCode() == 200 && r.body().contains("com.a.b") && r.body().contains("\"uid\":10001"));
        r = req("GET", "/api/app/icon/com.a.b", null, ck, null, null);
        check("app icon", r.statusCode() == 200 && r.headers().firstValue("content-type").orElse("").equals("image/png"));
        check("app icon unknown", req("GET", "/api/app/icon/com.no.such", null, ck, null, null).statusCode() == 404);
        check("app icon bad name", req("GET", "/api/app/icon/nodots", null, ck, null, null).statusCode() == 400 && req("GET", "/api/app/icon/a..b%2f..", null, ck, null, null).statusCode() == 400);
        check("apps need a session", req("GET", "/api/apps", null, null, null, null).statusCode() == 401 && req("GET", "/api/app/icon/com.a.b", null, null, null, null).statusCode() == 401);
        check("traffic good", req("POST", "/api/traffic", "{\"verb\":\"traffic_limit\",\"args\":[\"aa:bb:cc:dd:ee:ff\",\"1000\"]}", ck, csrf, null).statusCode() == 200 && calls.contains("traffic:traffic_limit aa:bb:cc:dd:ee:ff 1000"));

        // account change
        check("account wrong current", req("POST", "/api/account", "{\"current\":\"wrongwrong\",\"user\":\"root2\",\"password\":\"another-pass-1\"}", ck, csrf, null).statusCode() == 403);
        check("account weak new", req("POST", "/api/account", "{\"current\":\"S3cret-pass!\",\"user\":\"root2\",\"password\":\"x\"}", ck, csrf, null).statusCode() == 400);
        r = req("POST", "/api/account", "{\"current\":\"S3cret-pass!\",\"user\":\"root2\",\"password\":\"another-pass-1\"}", ck, csrf, null);
        check("account changed", r.statusCode() == 200 && calls.contains("cfgchanged"));
        check("old session ended", req("GET", "/api/info", null, ck, null, null).statusCode() == 401);
        check("old password refused", req("POST", "/api/login", "{\"user\":\"admin\",\"password\":\"S3cret-pass!\"}", null, null, null).statusCode() == 401);
        r = req("POST", "/api/login", "{\"user\":\"root2\",\"password\":\"another-pass-1\"}", null, null, null);
        check("new password works", r.statusCode() == 200);
        String ck2 = cookieOf(r), csrf2 = jstr(r.body(), "csrf");
        r = req("POST", "/api/logout", "{}", ck2, csrf2, null);
        check("logout", r.statusCode() == 200 && req("GET", "/api/info", null, ck2, null, null).statusCode() == 401);

        // 5. brute force lock
        int got429 = 0;
        for (int i = 0; i < 8; i++) {
            r = req("POST", "/api/login", "{\"user\":\"root2\",\"password\":\"guess-guess-" + i + "\"}", null, null, null);
            if (r.statusCode() == 429) got429++;
        }
        check("brute force locked out", got429 >= 3);
        r = req("POST", "/api/login", "{\"user\":\"root2\",\"password\":\"another-pass-1\"}", null, null, null);
        check("correct password also refused while locked", r.statusCode() == 429 && r.headers().firstValue("retry-after").isPresent());

        srv.stop();
        System.out.println("\n" + passes + " passed, " + fails + " failed");
        System.exit(fails == 0 ? 0 : 1);
    }
}
