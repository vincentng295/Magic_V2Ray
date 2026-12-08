package com.huskydg.magicv2ray;

import java.io.File;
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
        public String addrInfo() { return "1: lo inet 127.0.0.1/8"; }
        public String socksLoopback() { return "127.17.1.3:808"; }
        public void onConfigChanged() { calls.add("cfgchanged"); }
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
        File apk = new File(tmp, "app.apk");
        try (ZipOutputStream z = new ZipOutputStream(new FileOutputStream(apk))) {
            String[][] f = {
                {"assets/webroot/index.html", "<html><head><script src=\"theme.js\"></script></head><body><script src=\"main.js\"></script></body></html>"},
                {"assets/webroot/login.html", "<html>login</html>"},
                {"assets/webroot/remote-login.js", "//login"},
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
