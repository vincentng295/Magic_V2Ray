package com.huskydg.magicv2ray;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * REST API of the remote WebUI. The WebUI used to run shell command strings through {@code ksu.exec}; here
 * there is no such thing. Every operation is a typed endpoint:
 *
 * <pre>
 *   POST /api/login            {"user","password"}                 -> {"ok":true,"csrf":".."} + session cookie
 *   POST /api/logout
 *   GET  /api/session                                              -> {"ok":true,"csrf":".."}
 *   GET  /api/info                                                 -> mode, version, socks ...
 *   GET  /api/proxy/status                                         -> {"state":"running|stopped|crashed"}
 *   POST /api/proxy/{verb}     verb in {@link #PROXY_VERBS}        -> {"code","out","err"}
 *   POST /api/tcping           {"host":"a[,b]","port","timeoutMs"} -> {"ok","ms"}   (ms -1 = no connection)
 *   POST /api/http             {"url", ...}, see {@link #http}      -> {"ok","code","body","meta"}
 *   GET|PUT|DELETE /api/files/{key}   key in {@link #FILES}        PUT {"content":".."}
 *   GET  /api/log?src=service|xray&lines=N
 *   GET  /api/traffic                                              -> raw snapshot of the Traffic Monitor
 *   POST /api/traffic          {"verb":"traffic_block","args":["aa:bb:cc:dd:ee:ff"]}
 *   GET  /api/net/addr
 *   POST /api/account          {"current","user","password"}       -> new credentials, sessions end
 * </pre>
 *
 * Nothing the client sends is ever part of a command line or a path: verbs come from fixed sets, file keys map
 * to fixed names inside the data directory, and the few arguments (MAC address, number) are matched against
 * strict patterns. Process arguments are passed as an argument vector (no shell) in {@link RemoteRootEngine}.
 */
final class RemoteApi {

    static final Set<String> PROXY_VERBS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
            "status", "start", "stop", "restart", "reload", "reapply",
            "start_monitor_latency", "stop_monitor_latency", "latency_heartbeat",
            "reset_mobile_network")));

    /** key -> {file name in the data directory, "rw" or "r"}. webui_remote.json is deliberately not here. */
    static final Map<String, String[]> FILES;
    static {
        Map<String, String[]> m = new LinkedHashMap<>();
        m.put("profiles", new String[]{"profiles.base64", "rw"});
        m.put("active", new String[]{"active_config.txt", "rw"});
        m.put("settings", new String[]{"settings.base64", "rw"});
        m.put("config", new String[]{"config.v2.json", "rw"});
        m.put("hosts", new String[]{"hosts", "rw"});
        m.put("excludelist", new String[]{"excludelist.txt", "rw"});
        m.put("bypassiface", new String[]{"bypassIface.txt", "rw"});
        m.put("autocheck", new String[]{"autocheck_sublist.txt", "rw"});
        m.put("pending", new String[]{"pending_sublist.txt", "rw"});
        m.put("iphunt", new String[]{"ip_hunt.list", "r"});
        FILES = Collections.unmodifiableMap(m);
    }

    static final int MAX_FILE_BYTES = 8 << 20;
    private static final Pattern KEY_RE = Pattern.compile("^[a-z]{2,16}$");
    private static final Pattern MAC_RE = Pattern.compile("^[0-9a-f]{2}(:[0-9a-f]{2}){5}$");
    private static final Pattern NUM_RE = Pattern.compile("^[0-9]{1,12}$");
    private static final Set<String> TRAFFIC_PLAIN = new HashSet<>(Arrays.asList(
            "traffic_poll", "traffic_readonly", "traffic_start", "traffic_stop", "traffic_reset"));
    private static final Set<String> TRAFFIC_MAC = new HashSet<>(Arrays.asList(
            "traffic_block", "traffic_unblock", "traffic_reset_mac"));
    private static final Set<String> TRAFFIC_MAC_NUM = new HashSet<>(Arrays.asList("traffic_limit"));
    private static final Set<String> TRAFFIC_NUM = new HashSet<>(Arrays.asList("traffic_limit_all"));

    static final class Req {
        String method = "GET", path = "/", ip = "?", body = "";
        Map<String, String> query = new LinkedHashMap<>();
        RemoteAuth.Session session;
    }

    static final class Resp {
        int status = 200;
        String type = "application/json; charset=utf-8";
        byte[] body = new byte[0];
        final List<String> setCookie = new ArrayList<>();
        int retryAfter;

        static Resp json(int status, Object v) {
            Resp r = new Resp();
            r.status = status;
            r.body = MiniJson.write(v).getBytes(StandardCharsets.UTF_8);
            return r;
        }

        static Resp error(int status, String msg) {
            return json(status, MiniJson.obj("ok", false, "error", msg));
        }
    }

    private final RemoteEngine engine;
    private final RemoteAuth auth;
    private volatile RemoteConfig cfg;
    private final File cfgFile;

    RemoteApi(RemoteEngine engine, RemoteAuth auth, RemoteConfig cfg, File cfgFile) {
        this.engine = engine;
        this.auth = auth;
        this.cfg = cfg;
        this.cfgFile = cfgFile;
    }

    void setConfig(RemoteConfig c) {
        cfg = c;
    }

    /** Endpoints that need no session. */
    static boolean isPublic(String method, String path) {
        return "POST".equals(method) && "/api/login".equals(path);
    }

    Resp handle(Req r) {
        try {
            String path = r.path;
            if (isPublic(r.method, path)) return login(r);
            if (r.session == null) return Resp.error(401, "login required");
            if ("/api/session".equals(path)) return Resp.json(200, MiniJson.obj("ok", true, "csrf", r.session.csrf));
            if ("/api/logout".equals(path) && "POST".equals(r.method)) {
                auth.logout(r.session.token);
                Resp o = Resp.json(200, MiniJson.obj("ok", true));
                o.setCookie.add(RemoteWebServer.cookie("", 0));
                return o;
            }
            if ("/api/info".equals(path) && "GET".equals(r.method)) return info();
            if (path.startsWith("/api/proxy/")) return proxy(r, path.substring("/api/proxy/".length()));
            if (path.startsWith("/api/files/")) return files(r, path.substring("/api/files/".length()));
            if ("/api/log".equals(path) && "GET".equals(r.method)) return log(r);
            if ("/api/traffic".equals(path)) return traffic(r);
            if ("/api/net/addr".equals(path) && "GET".equals(r.method)) {
                return Resp.json(200, MiniJson.obj("ok", true, "text", engine.addrInfo()));
            }
            if ("/api/tcping".equals(path) && "POST".equals(r.method)) return tcping(r);
            if ("/api/http".equals(path) && "POST".equals(r.method)) return http(r);
            if ("/api/account".equals(path) && "POST".equals(r.method)) return account(r);
            return Resp.error(404, "unknown endpoint");
        } catch (MiniJson.ParseException e) {
            return Resp.error(400, "bad JSON: " + e.getMessage());
        } catch (IOException e) {
            return Resp.error(500, "I/O error");
        } catch (RuntimeException e) {
            return Resp.error(500, "internal error");
        }
    }

    // ---------------------------------------------------------------- session

    private Resp login(Req r) throws MiniJson.ParseException {
        long now = System.currentTimeMillis();
        int wait = auth.retryAfter(r.ip, now);
        if (wait > 0) {
            Resp o = Resp.error(429, "too many attempts, wait " + wait + " s");
            o.retryAfter = wait;
            return o;
        }
        Map<String, Object> b = MiniJson.parseObject(r.body);
        String u = b.get("user") instanceof String ? (String) b.get("user") : "";
        String p = b.get("password") instanceof String ? (String) b.get("password") : "";
        RemoteConfig c = cfg;
        if (!c.isUsable() || !c.verify(u, p)) {
            auth.failed(r.ip, now);
            return Resp.error(401, "wrong user name or password");
        }
        RemoteAuth.Session s = auth.login(r.ip, now);
        Resp o = Resp.json(200, MiniJson.obj("ok", true, "csrf", s.csrf));
        o.setCookie.add(RemoteWebServer.cookie(s.token, (int) (RemoteAuth.MAX_AGE_MS / 1000)));
        return o;
    }

    private Resp account(Req r) throws MiniJson.ParseException, IOException {
        Map<String, Object> b = MiniJson.parseObject(r.body);
        String cur = b.get("current") instanceof String ? (String) b.get("current") : "";
        String u = b.get("user") instanceof String ? (String) b.get("user") : "";
        String p = b.get("password") instanceof String ? (String) b.get("password") : "";
        RemoteConfig c = cfg;
        if (!c.verify(c.user, cur)) {
            auth.failed(r.ip, System.currentTimeMillis());
            return Resp.error(403, "current password is wrong");
        }
        RemoteConfig n = RemoteConfig.load(cfgFile);
        String e = n.setCredentials(u, p);
        if (e != null) return Resp.error(400, e);
        n.save(cfgFile);
        cfg = n;
        auth.clear();                                   // every session, this one included, must log in again
        engine.onConfigChanged();
        return Resp.json(200, MiniJson.obj("ok", true));
    }

    // ------------------------------------------------------------------- info

    private Resp info() {
        String version = "";
        try {
            File mp = new File(engine.moddir(), "module.prop");
            if (mp.isFile() && mp.length() < 8192) {
                for (String line : new String(Files.readAllBytes(mp.toPath()), StandardCharsets.UTF_8).split("\n")) {
                    if (line.startsWith("version=")) { version = line.substring(8).trim(); break; }
                }
            }
        } catch (IOException ignored) {
        }
        return Resp.json(200, MiniJson.obj("ok", true, "mode", engine.mode(), "version", version,
                "moddir", engine.moddir().getPath(), "datadir", engine.datadir().getPath(),
                "stubdir", engine.rundir() == null ? "" : engine.rundir().getParentFile().getPath(),
                "socks", engine.socksLoopback()));
    }

    // ------------------------------------------------------------------ proxy

    private Resp proxy(Req r, String verb) {
        if (!PROXY_VERBS.contains(verb)) return Resp.error(404, "unknown verb");
        if ("status".equals(verb) ? !"GET".equals(r.method) && !"POST".equals(r.method) : !"POST".equals(r.method)) {
            return Resp.error(405, "method not allowed");
        }
        RemoteEngine.Result x = engine.proxy(verb);
        Map<String, Object> o = MiniJson.obj("ok", x.code == 0, "code", (long) x.code, "out", x.out, "err", x.err);
        if ("status".equals(verb)) {
            String s = x.out.trim();
            o.put("state", s.equals("running") || s.equals("crashed") ? s : "stopped");
        }
        return Resp.json(200, o);
    }

    // ------------------------------------------------------------------ files

    private Resp files(Req r, String key) throws MiniJson.ParseException, IOException {
        String[] ent = KEY_RE.matcher(key).matches() ? FILES.get(key) : null;
        if (ent == null) return Resp.error(404, "unknown file");
        File f = new File(engine.datadir(), ent[0]);
        boolean rw = ent[1].equals("rw");
        switch (r.method) {
            case "GET": {
                if (!f.isFile()) return Resp.json(200, MiniJson.obj("ok", true, "exists", false, "content", ""));
                if (f.length() > MAX_FILE_BYTES) return Resp.error(413, "file too large");
                String text = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
                return Resp.json(200, MiniJson.obj("ok", true, "exists", true, "content", text));
            }
            case "PUT": {
                if (!rw) return Resp.error(403, "read-only file");
                Map<String, Object> b = MiniJson.parseObject(r.body);
                if (!(b.get("content") instanceof String)) return Resp.error(400, "content (string) required");
                byte[] data = ((String) b.get("content")).getBytes(StandardCharsets.UTF_8);
                if (data.length > MAX_FILE_BYTES) return Resp.error(413, "content too large");
                for (byte x : data) if (x == 0) return Resp.error(400, "NUL byte in content");
                writeAtomic(f, data);
                return Resp.json(200, MiniJson.obj("ok", true, "size", (long) data.length));
            }
            case "DELETE": {
                if (!rw) return Resp.error(403, "read-only file");
                //noinspection ResultOfMethodCallIgnored
                f.delete();
                return Resp.json(200, MiniJson.obj("ok", true));
            }
            default:
                return Resp.error(405, "method not allowed");
        }
    }

    static void writeAtomic(File f, byte[] data) throws IOException {
        File tmp = new File(f.getParentFile(), f.getName() + ".tmp." + Long.toHexString(System.nanoTime()));
        try (FileOutputStream o = new FileOutputStream(tmp)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.setReadable(false, false);
            tmp.setReadable(true, true);
            tmp.setWritable(true, true);
            o.write(data);
            o.getFD().sync();
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw e;
        }
        try {
            Files.move(tmp.toPath(), f.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw e;
        }
    }

    // -------------------------------------------------------------------- log

    private Resp log(Req r) throws IOException {
        String src = r.query.getOrDefault("src", "service");
        File f;
        if ("service".equals(src)) f = new File(engine.datadir(), "service.log");
        else if ("xray".equals(src)) f = new File(engine.datadir(), "xray.log");
        else return Resp.error(400, "src: service or xray");
        int lines = 200;
        try {
            lines = Math.max(1, Math.min(2000, Integer.parseInt(r.query.getOrDefault("lines", "200"))));
        } catch (NumberFormatException ignored) {
        }
        if (!f.isFile()) return Resp.json(200, MiniJson.obj("ok", true, "text", ""));
        final int window = 512 * 1024;
        byte[] buf;
        try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
            long len = raf.length();
            int n = (int) Math.min(len, window);
            buf = new byte[n];
            raf.seek(len - n);
            raf.readFully(buf);
        }
        String text = new String(buf, StandardCharsets.UTF_8);
        int end = text.length(), count = 0, i = end;
        while (i > 0 && count <= lines) {
            i = text.lastIndexOf('\n', i - 1);
            if (i < 0) break;
            count++;
        }
        return Resp.json(200, MiniJson.obj("ok", true, "text", text.substring(i < 0 ? 0 : i + 1)));
    }

    // ------------------------------------------------------- network tests

    /** A host name or an IP literal; never starts with '-' (it ends up in an argument vector). */
    private static final Pattern HOST_RE = Pattern.compile("^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?|[0-9A-Fa-f:.]{2,45})$");
    private static final Pattern HEADER_NAME_RE = Pattern.compile("^[A-Za-z0-9-]{1,64}$");
    private static final Set<String> FORBIDDEN_HEADERS = new HashSet<>(Arrays.asList(
            "host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "expect"));
    private static final int MAX_HTTP_BODY = 256 << 10;
    private final java.util.concurrent.Semaphore httpSlots = new java.util.concurrent.Semaphore(6);
    private final java.util.concurrent.Semaphore tcpSlots = new java.util.concurrent.Semaphore(12);

    private static long num(Object o, long def, long lo, long hi) {
        long v = o instanceof Number ? ((Number) o).longValue() : def;
        return Math.max(lo, Math.min(hi, v));
    }

    private Resp tcping(Req r) throws MiniJson.ParseException {
        Map<String, Object> b = MiniJson.parseObject(r.body);
        String host = b.get("host") instanceof String ? ((String) b.get("host")).trim() : "";
        if (host.isEmpty() || host.length() > 700) return Resp.error(400, "bad host");
        String[] parts = host.split(",", -1);
        if (parts.length > 8) return Resp.error(400, "too many hosts");
        for (String h : parts) if (!HOST_RE.matcher(h).matches()) return Resp.error(400, "bad host");
        if (!(b.get("port") instanceof Number)) return Resp.error(400, "bad port");
        long port = ((Number) b.get("port")).longValue();
        if (port < 1 || port > 65535) return Resp.error(400, "bad port");
        int timeout = (int) num(b.get("timeoutMs"), 1000, 200, 10_000);
        if (!acquire(tcpSlots)) return Resp.error(429, "too many network tests at once");
        try {
            RemoteEngine.Result x = engine.tcping(host, (int) port, timeout);
            long ms;
            try {
                ms = Long.parseLong(x.out.trim());
            } catch (NumberFormatException e) {
                ms = -1;
            }
            return Resp.json(200, MiniJson.obj("ok", ms >= 0, "ms", ms));
        } finally {
            tcpSlots.release();
        }
    }

    /**
     * One request made by the device's HTTP client for the page: subscription download, IP / geo lookup, rules fetch.
     * The page's options are not passed on as they are: only the ones below are kept, clamped, and the request is
     * always limited to http(s) and refused for loopback / link-local targets (blockLocal). {@code socks} may only be
     * the engine's own SOCKS inbound (or empty = direct).
     */
    private Resp http(Req r) throws MiniJson.ParseException {
        Map<String, Object> b = MiniJson.parseObject(r.body);
        String url = b.get("url") instanceof String ? (String) b.get("url") : "";
        if (url.isEmpty() || url.length() > 4096) return Resp.error(400, "bad URL");
        String method = b.get("method") instanceof String ? ((String) b.get("method")).toUpperCase(java.util.Locale.ROOT) : "GET";
        if (!method.equals("GET") && !method.equals("HEAD") && !method.equals("POST")) return Resp.error(400, "bad method");
        String socks = b.get("socks") instanceof String ? ((String) b.get("socks")).trim() : "";
        if (!socks.isEmpty() && !socks.equals(engine.socksLoopback())) return Resp.error(400, "SOCKS address not allowed");
        String enc = "base64".equals(b.get("encoding")) ? "base64" : "text";

        Map<String, Object> o = new LinkedHashMap<>();
        o.put("url", url);
        o.put("method", method);
        o.put("schemes", "http,https");
        o.put("blockLocal", Boolean.TRUE);
        o.put("encoding", enc);
        if (!socks.isEmpty()) o.put("socks", socks);
        if (method.equals("POST")) {
            String body = b.get("body") instanceof String ? (String) b.get("body") : "";
            if (body.length() > MAX_HTTP_BODY) return Resp.error(400, "request body too large");
            o.put("body", body);
        }
        if (b.get("headers") instanceof Map) {
            Map<String, Object> hs = new LinkedHashMap<>();
            for (Map.Entry<?, ?> e : ((Map<?, ?>) b.get("headers")).entrySet()) {
                if (hs.size() >= 16) break;
                String k = String.valueOf(e.getKey());
                if (!HEADER_NAME_RE.matcher(k).matches() || FORBIDDEN_HEADERS.contains(k.toLowerCase(java.util.Locale.ROOT))) continue;
                if (!(e.getValue() instanceof String)) continue;
                String v = (String) e.getValue();
                if (v.length() > 1024 || v.indexOf('\r') >= 0 || v.indexOf('\n') >= 0) continue;
                hs.put(k, v);
            }
            if (!hs.isEmpty()) o.put("headers", hs);
        }
        o.put("maxRedirects", num(b.get("maxRedirects"), 3, 0, 5));
        o.put("timeoutMs", num(b.get("timeoutMs"), 15_000, 1000, 60_000));
        o.put("connectTimeoutMs", num(b.get("connectTimeoutMs"), 15_000, 1000, 60_000));
        o.put("maxBytes", num(b.get("maxBytes"), 4L << 20, 1, 16L << 20));
        o.put("failOnError", !Boolean.FALSE.equals(b.get("failOnError")));
        o.put("allowInsecureTls", Boolean.TRUE.equals(b.get("allowInsecureTls")));

        if (!acquire(httpSlots)) return Resp.error(429, "too many requests at once");
        try {
            RemoteEngine.Result x = engine.http(MiniJson.write(o));
            return Resp.json(200, MiniJson.obj("ok", x.code == 0, "code", (long) x.code, "body", x.out, "meta", x.err));
        } finally {
            httpSlots.release();
        }
    }

    private static boolean acquire(java.util.concurrent.Semaphore s) {
        try {
            return s.tryAcquire(10, java.util.concurrent.TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    // ---------------------------------------------------------------- traffic

    private Resp traffic(Req r) throws MiniJson.ParseException {
        File rd = engine.rundir();
        if (rd == null) return Resp.error(501, "Traffic Monitor needs root mode");
        if ("GET".equals(r.method)) {
            RemoteEngine.Result x = engine.traffic("traffic_poll");
            if (x.code != 0) return Resp.json(200, MiniJson.obj("ok", false, "text", "", "err", x.err));
            try {
                File f = new File(rd, "traffic");
                String t = f.isFile() && f.length() < (4 << 20)
                        ? new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8) : "";
                return Resp.json(200, MiniJson.obj("ok", true, "text", t));
            } catch (IOException e) {
                return Resp.error(500, "cannot read the snapshot");
            }
        }
        if (!"POST".equals(r.method)) return Resp.error(405, "method not allowed");
        Map<String, Object> b = MiniJson.parseObject(r.body);
        String verb = b.get("verb") instanceof String ? (String) b.get("verb") : "";
        List<String> args = new ArrayList<>();
        if (b.get("args") instanceof List) {
            for (Object o : (List<?>) b.get("args")) {
                if (!(o instanceof String)) return Resp.error(400, "args must be strings");
                args.add((String) o);
            }
        }
        String line = buildTrafficLine(verb, args);
        if (line == null) return Resp.error(400, "bad traffic verb or arguments");
        RemoteEngine.Result x = engine.traffic(line);
        return Resp.json(200, MiniJson.obj("ok", x.code == 0, "code", (long) x.code, "out", x.out, "err", x.err));
    }

    /** The one place where client text becomes part of a service request: strict patterns only. */
    static String buildTrafficLine(String verb, List<String> args) {
        if (TRAFFIC_PLAIN.contains(verb)) return args.isEmpty() ? verb : null;
        if (TRAFFIC_MAC.contains(verb)) {
            return args.size() == 1 && MAC_RE.matcher(args.get(0)).matches() ? verb + " " + args.get(0) : null;
        }
        if (TRAFFIC_MAC_NUM.contains(verb)) {
            return args.size() == 2 && MAC_RE.matcher(args.get(0)).matches() && NUM_RE.matcher(args.get(1)).matches()
                    ? verb + " " + args.get(0) + " " + args.get(1) : null;
        }
        if (TRAFFIC_NUM.contains(verb)) {
            return args.size() == 1 && NUM_RE.matcher(args.get(0)).matches() ? verb + " " + args.get(0) : null;
        }
        return null;
    }
}
