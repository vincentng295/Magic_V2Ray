package com.huskydg.magicv2ray;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Base64;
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
 *   POST /api/probe/obs|start|stop   node probes (Check HTTP / Check IP), root mode
 *   GET  /api/geo, POST /api/geo/{delete,rename,download,install,chunk}   geo databases
 *   GET  /api/apps, GET /api/app/icon/{package}                   installed apps for the pickers
 *   GET|PUT|DELETE /api/files/{key}   key in {@link #FILES}        PUT {"content":".."}
 *   GET  /api/log?src=service|xray&lines=N,  DELETE /api/log?src=xray
 *   POST /api/logs/export      {"files":{"settings.txt":"..",..}} -> application/zip (logs, no app.log)
 *   GET  /api/latency                                              -> latest probe of the latency monitor (root)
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
        m.put("config", new String[]{"config.v3.json", "rw"});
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

        static Resp bytes(String type, byte[] data) {
            Resp r = new Resp();
            r.type = type;
            r.body = data;
            return r;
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
            if ("/api/log".equals(path) && "DELETE".equals(r.method) && "xray".equals(r.query.get("src"))) {
                RemoteEngine.Result x = engine.xrayLogClear();
                return Resp.json(200, MiniJson.obj("ok", x.code == 0, "error", x.err));
            }
            if ("/api/logs/export".equals(path) && "POST".equals(r.method)) return exportLogs(r);
            if ("/api/latency".equals(path) && "GET".equals(r.method)) return latency();
            if ("/api/traffic".equals(path)) return traffic(r);
            if ("/api/net/addr".equals(path) && "GET".equals(r.method)) {
                return Resp.json(200, MiniJson.obj("ok", true, "text", engine.addrInfo()));
            }
            if ("/api/tcping".equals(path) && "POST".equals(r.method)) return tcping(r);
            if ("/api/resolve".equals(path) && "POST".equals(r.method)) return resolve(r);
            if ("/api/http".equals(path) && "POST".equals(r.method)) return http(r);
            if (path.startsWith("/api/probe/") && "POST".equals(r.method)) return probe(r, path.substring("/api/probe/".length()));
            if ((path.equals("/api/geo") && "GET".equals(r.method)) || (path.startsWith("/api/geo/") && "POST".equals(r.method))) {
                return geo(r, path.substring("/api/geo".length()));
            }
            if ("/api/apps".equals(path) && "GET".equals(r.method)) return apps();
            if (path.startsWith("/api/app/icon/") && "GET".equals(r.method)) return appIcon(path.substring("/api/app/icon/".length()));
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
        else if ("xray".equals(src)) f = engine.xrayLogFile();
        else return Resp.error(400, "src: service or xray");
        int lines = 200;
        try {
            lines = Math.max(1, Math.min(5000, Integer.parseInt(r.query.getOrDefault("lines", "200"))));
        } catch (NumberFormatException ignored) {
        }
        if ("xray".equals(src)) {
            RemoteEngine.Result x = engine.xrayLog(lines);
            if (x != null) return Resp.json(200, MiniJson.obj("ok", x.code == 0, "text", x.out, "error", x.err));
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

    /** The only files the page may add to the export (exportlogs.js builds them). */
    private static final String[] EXPORT_WEB_FILES = {"settings.txt", "config.txt", "session.txt"};
    private final java.util.concurrent.Semaphore exportSlot = new java.util.concurrent.Semaphore(1);

    private Resp exportLogs(Req r) throws MiniJson.ParseException {
        Object files = MiniJson.parseObject(r.body).get("files");
        if (!(files instanceof Map)) return Resp.error(400, "files (object) required");
        Map<String, Object> keep = new LinkedHashMap<>();
        for (String name : EXPORT_WEB_FILES) {
            Object text = ((Map<?, ?>) files).get(name);
            if (text instanceof String) keep.put(name, text);
        }
        if (!exportSlot.tryAcquire()) return Resp.error(429, "an export is already running");
        try {
            byte[] zip = engine.exportLogs(MiniJson.write(keep));
            return zip == null ? Resp.error(500, "cannot collect the logs") : Resp.bytes("application/zip", zip);
        } finally {
            exportSlot.release();
        }
    }

    /** Root mode: keeps the service's latency probe alive (heartbeat) and returns its latest result. */
    private Resp latency() throws IOException {
        File run = engine.rundir();
        if (run == null) return Resp.error(501, "root mode only");   // non-root: the page probes through /api/http
        File hb = new File(run, "latency.hb"), time = new File(run, "time_res"), addr = new File(run, "addr_info");
        if (hb.isFile()) {
            try (FileOutputStream o = new FileOutputStream(hb)) {
                o.write((System.currentTimeMillis() / 1000 + "\n").getBytes(StandardCharsets.UTF_8));
            }
        }
        return Resp.json(200, MiniJson.obj("ok", true, "running", time.isFile(), "time", small(time), "addr", small(addr)));
    }

    private static String small(File f) {
        try {
            return f.isFile() ? new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8) : "";
        } catch (IOException e) {
            return "";   // replaced by the service while being read
        }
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

    /** A server domain -> its IPs, looked up on the device (the page has no dnsjson remotely); used to pin probe configs. */
    private Resp resolve(Req r) throws MiniJson.ParseException {
        Map<String, Object> b = MiniJson.parseObject(r.body);
        String host = b.get("host") instanceof String ? ((String) b.get("host")).trim() : "";
        if (host.isEmpty() || host.length() > 253 || !HOST_RE.matcher(host).matches()) return Resp.error(400, "bad host");
        if (!acquire(tcpSlots)) return Resp.error(429, "too many network tests at once");
        try {
            RemoteEngine.Result x = engine.resolve(host);
            List<Object> ips = new ArrayList<>();
            for (String ip : x.out.split(",")) if (!ip.trim().isEmpty() && ips.size() < 8) ips.add(ip.trim());
            return Resp.json(200, MiniJson.obj("ok", !ips.isEmpty(), "ips", ips));
        } finally {
            tcpSlots.release();
        }
    }

    /**
     * One request made by the device's HTTP client for the page: subscription download, IP / geo lookup, rules fetch.
     * The page's options are not passed on as they are: only the ones below are kept, clamped, and the request is
     * always limited to http(s) and refused for loopback / link-local targets (blockLocal). {@code socks} may only be
     * the engine's own SOCKS inbound, the one of a running node probe (or empty = direct).
     */
    private Resp http(Req r) throws MiniJson.ParseException {
        Map<String, Object> b = MiniJson.parseObject(r.body);
        String url = b.get("url") instanceof String ? (String) b.get("url") : "";
        if (url.isEmpty() || url.length() > 4096) return Resp.error(400, "bad URL");
        String method = b.get("method") instanceof String ? ((String) b.get("method")).toUpperCase(java.util.Locale.ROOT) : "GET";
        if (!method.equals("GET") && !method.equals("HEAD") && !method.equals("POST")) return Resp.error(400, "bad method");
        String socks = b.get("socks") instanceof String ? ((String) b.get("socks")).trim() : "";
        if (!socks.isEmpty() && !socks.equals(engine.socksLoopback()) && !engine.probeSocks(socks)) {
            return Resp.error(400, "SOCKS address not allowed");
        }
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

    // ------------------------------------------------------------ node probes

    private static final Pattern HANDLE_RE = Pattern.compile("^[0-9a-f]{16}$");
    private static final int MAX_PROBE_CONFIG = 6 << 20;
    private static final int PROBE_SLOTS = 16;

    /**
     * The page builds the probe config of one node (see {@code _buildXrayTestInbound}): either no inbound plus an
     * observatory-only API on 127.17.1.(10+slot):(21000+slot), or one SOCKS inbound there. Nothing else is accepted
     * (no other listener, no file logs), and the config is re-serialised, so what runs is what was checked.
     */
    static String checkProbeConfig(String b64, int slot, boolean obs) throws MiniJson.ParseException {
        return checkProbeConfig(b64, slot, obs, false);
    }

    /**
     * {@code stripMarks}: non-root. There the probe runs as the app, which may not set SO_MARK (the call would fail and
     * the node could not be reached); the page removes the marks too, this makes it hold for any client.
     */
    static String checkProbeConfig(String b64, int slot, boolean obs, boolean stripMarks) throws MiniJson.ParseException {
        if (b64 == null || b64.isEmpty() || b64.length() > MAX_PROBE_CONFIG * 4L / 3 + 8) throw new IllegalArgumentException("bad config");
        byte[] raw;
        try {
            raw = Base64.getDecoder().decode(b64);
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("bad config");
        }
        Map<String, Object> cfg = MiniJson.parseObject(new String(raw, StandardCharsets.UTF_8));
        String ip = "127.17.1." + (10 + slot);
        long port = 21000 + slot;
        if (obs) {
            Object in = cfg.get("inbounds");
            if (in != null && !(in instanceof List && ((List<?>) in).isEmpty())) throw new IllegalArgumentException("probe config must have no inbound");
            Object api = cfg.get("api");
            if (!(api instanceof Map)) throw new IllegalArgumentException("probe config needs the observatory API");
            Map<?, ?> a = (Map<?, ?>) api;
            Object sv = a.get("services");
            if (!(ip + ":" + port).equals(a.get("listen")) || !(sv instanceof List) || ((List<?>) sv).size() != 1
                    || !"ObservatoryService".equals(((List<?>) sv).get(0))) {
                throw new IllegalArgumentException("probe API must be the observatory on its own address");
            }
        } else {
            Object in = cfg.get("inbounds");
            if (!(in instanceof List) || ((List<?>) in).size() != 1 || !(((List<?>) in).get(0) instanceof Map)) {
                throw new IllegalArgumentException("probe config needs exactly one inbound");
            }
            Map<?, ?> i = (Map<?, ?>) ((List<?>) in).get(0);
            if (!"socks".equals(i.get("protocol")) || !ip.equals(i.get("listen"))
                    || !(i.get("port") instanceof Number) || ((Number) i.get("port")).longValue() != port) {
                throw new IllegalArgumentException("probe inbound must be SOCKS on its own address");
            }
            cfg.remove("api");
        }
        cfg.put("log", MiniJson.obj("loglevel", "none"));          // no log files written as root
        if (stripMarks) stripSockoptMarks(cfg);
        return MiniJson.write(cfg);
    }

    @SuppressWarnings("unchecked")
    private static void stripSockoptMarks(Object o) {
        if (o instanceof List) {
            for (Object x : (List<Object>) o) stripSockoptMarks(x);
        } else if (o instanceof Map) {
            Map<String, Object> m = (Map<String, Object>) o;
            if (m.get("sockopt") instanceof Map) ((Map<String, Object>) m.get("sockopt")).remove("mark");
            for (Object x : m.values()) stripSockoptMarks(x);
        }
    }

    private Resp probe(Req r, String what) throws MiniJson.ParseException {
        Map<String, Object> b = MiniJson.parseObject(r.body);
        if ("stop".equals(what)) {
            String h = b.get("handle") instanceof String ? (String) b.get("handle") : "";
            if (!HANDLE_RE.matcher(h).matches()) return Resp.error(400, "bad handle");
            engine.probeStop(h);
            return Resp.json(200, MiniJson.obj("ok", true));
        }
        boolean obs = "obs".equals(what);
        if (!obs && !"start".equals(what)) return Resp.error(404, "unknown endpoint");
        long slot = num(b.get("slot"), -1, -1, 1000);
        if (slot < 0 || slot >= PROBE_SLOTS) return Resp.error(400, "bad slot");
        String cfg;
        try {
            cfg = checkProbeConfig(b.get("config") instanceof String ? (String) b.get("config") : "", (int) slot, obs, !"root".equals(engine.mode()));
        } catch (IllegalArgumentException e) {
            return Resp.error(400, e.getMessage());
        }
        RemoteEngine.Result x;
        if (obs) {
            x = engine.probeObs((int) slot, cfg, (int) num(b.get("waitMs"), 12_000, 1000, 20_000));
            return Resp.json(200, MiniJson.obj("ok", x.code == 0, "code", (long) x.code, "out", x.out, "err", x.code == 0 ? "" : x.err));
        }
        x = engine.probeStart((int) slot, cfg);
        if (x.code != 0) return Resp.json(200, MiniJson.obj("ok", false, "error", x.err.isEmpty() ? "cannot start the probe" : x.err));
        return Resp.json(200, MiniJson.obj("ok", true, "handle", x.out, "addr", x.err));
    }

    // ------------------------------------------------------------ geo databases

    static final Pattern GEO_NAME_RE = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\\.dat$");
    private static final long MAX_GEO_BYTES = 256L << 20;
    private static final int MAX_CHUNK = 4 << 20;
    private final java.util.concurrent.Semaphore downloadSlots = new java.util.concurrent.Semaphore(2);

    private File geoDir() {
        return new File(engine.datadir(), "location_assets");
    }

    private File stageDir() {
        return new File(engine.datadir(), "dl");
    }

    private static String nameOf(Map<String, Object> b, String key) {
        Object o = b.get(key);
        return o instanceof String && GEO_NAME_RE.matcher((String) o).matches() ? (String) o : null;
    }

    private Resp geo(Req r, String what) throws MiniJson.ParseException, IOException {
        if (what.isEmpty()) return Resp.json(200, MiniJson.obj("ok", true, "text", geoList()));
        Map<String, Object> b = MiniJson.parseObject(r.body);
        switch (what) {
            case "/delete": {
                String n = nameOf(b, "name");
                if (n == null) return Resp.error(400, "bad name");
                Files.deleteIfExists(new File(geoDir(), n).toPath());
                reseed(n);
                return Resp.json(200, MiniJson.obj("ok", true));
            }
            case "/rename": {
                String from = nameOf(b, "from"), to = nameOf(b, "to");
                if (from == null || to == null) return Resp.error(400, "bad name");
                File d = geoDir();
                if (!d.isDirectory()) return Resp.json(200, MiniJson.obj("ok", false, "result", "FAIL"));
                File src = new File(d, from), dst = new File(d, to);
                if (from.equals(to)) return Resp.json(200, MiniJson.obj("ok", true, "result", "OK"));
                if (Files.exists(dst.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS)) {
                    return Resp.json(200, MiniJson.obj("ok", false, "result", "EXISTS"));
                }
                try {
                    Files.move(src.toPath(), dst.toPath());
                } catch (IOException e) {
                    return Resp.json(200, MiniJson.obj("ok", false, "result", "FAIL"));
                }
                reseed(from);
                return Resp.json(200, MiniJson.obj("ok", true, "result", "OK"));
            }
            case "/download": return geoDownload(b);
            case "/install": {
                String n = nameOf(b, "name");
                String src = b.get("src") instanceof String ? (String) b.get("src") : "";
                if (n == null) return Resp.error(400, "bad name");
                File f = new File(src);
                File sd = stageDir();
                if (!f.getName().matches("^dl_[0-9a-f]{16}\\.part$") || f.getParentFile() == null
                        || !f.getParentFile().getCanonicalFile().equals(sd.getCanonicalFile()) || !f.isFile()) {
                    return Resp.error(400, "unknown download");
                }
                String res = installGeo(f, n);
                return Resp.json(200, MiniJson.obj("ok", "OK".equals(res), "result", res));
            }
            case "/chunk": return geoChunk(b);
            default: return Resp.error(404, "unknown endpoint");
        }
    }

    /** name|size|mtime|bundled, one line per *.dat (the format the page's own shell listing produced). */
    private String geoList() throws IOException {
        File[] fs = geoDir().listFiles();
        if (fs == null) return "";
        Arrays.sort(fs);
        StringBuilder sb = new StringBuilder();
        for (File f : fs) {
            if (!GEO_NAME_RE.matcher(f.getName()).matches() || !f.isFile()) continue;
            File bundled = new File(new File(engine.moddir(), "bin"), f.getName());
            boolean same = bundled.isFile() && bundled.length() == f.length() && sameContent(f, bundled);
            sb.append(f.getName()).append('|').append(f.length()).append('|').append(f.lastModified() / 1000).append('|')
                    .append(same ? 1 : 0).append('\n');
        }
        return sb.toString();
    }

    private static boolean sameContent(File a, File b) throws IOException {
        try (java.io.InputStream x = new java.io.FileInputStream(a); java.io.InputStream y = new java.io.FileInputStream(b)) {
            byte[] p = new byte[64 << 10], q = new byte[64 << 10];
            for (;;) {
                int n = x.read(p);
                if (n < 0) return y.read() < 0;
                int got = 0;
                while (got < n) {
                    int m = y.read(q, got, n - got);
                    if (m < 0) return false;
                    got += m;
                }
                if (!Arrays.equals(Arrays.copyOf(p, n), Arrays.copyOf(q, n))) return false;
            }
        }
    }

    /** geoip.dat / geosite.dat: put a copy of the bundled file back (the engine also does this at every start). */
    private void reseed(String name) throws IOException {
        if (!name.equals("geoip.dat") && !name.equals("geosite.dat")) return;
        File src = new File(new File(engine.moddir(), "bin"), name);
        if (!src.isFile()) return;
        File d = geoDir();
        //noinspection ResultOfMethodCallIgnored
        d.mkdirs();
        File tmp = new File(d, name + ".new");
        Files.copy(src.toPath(), tmp.toPath(), StandardCopyOption.REPLACE_EXISTING);
        engine.geoFinalize(tmp);
        Files.move(tmp.toPath(), new File(d, name).toPath(), StandardCopyOption.REPLACE_EXISTING);
    }

    /** Same sanity checks as the native importer: not tiny, and a protobuf list (first byte 0x0a). */
    private String installGeo(File src, String name) throws IOException {
        try {
            if (src.length() < 16) return "FAIL_SIZE";
            int first;
            try (java.io.InputStream in = new java.io.FileInputStream(src)) {
                first = in.read();
            }
            if (first != 0x0a) return "FAIL_FORMAT";
            File d = geoDir();
            //noinspection ResultOfMethodCallIgnored
            d.mkdirs();
            d.setReadable(true, false);
            d.setExecutable(true, false);
            File tmp = new File(d, name + ".new");
            if (!src.equals(tmp)) {
                try {
                    Files.move(src.toPath(), tmp.toPath(), StandardCopyOption.REPLACE_EXISTING);
                } catch (IOException e) {
                    Files.copy(src.toPath(), tmp.toPath(), StandardCopyOption.REPLACE_EXISTING);
                }
            }
            engine.geoFinalize(tmp);
            try {
                Files.move(tmp.toPath(), new File(d, name).toPath(), StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException e) {
                Files.deleteIfExists(tmp.toPath());
                return "FAIL_MV";
            }
            return "OK";
        } finally {
            Files.deleteIfExists(src.toPath());
        }
    }

    private Resp geoDownload(Map<String, Object> b) {
        String url = b.get("url") instanceof String ? (String) b.get("url") : "";
        if (!url.matches("^https?://[^\\s'\"`$\\\\]+$") || url.length() > 4096) return Resp.error(400, "bad URL");
        Map<String, Object> o = new LinkedHashMap<>();
        o.put("url", url);
        o.put("schemes", "http,https");
        o.put("blockLocal", Boolean.TRUE);
        o.put("maxRedirects", num(b.get("maxRedirects"), 5, 0, 5));
        o.put("connectTimeoutMs", 15_000L);
        o.put("timeoutMs", 600_000L);
        o.put("maxBytes", MAX_GEO_BYTES);
        File sd = stageDir();
        //noinspection ResultOfMethodCallIgnored
        sd.mkdirs();
        File[] old = sd.listFiles();                                   // leftovers of interrupted downloads
        if (old != null) for (File f : old) if (System.currentTimeMillis() - f.lastModified() > 3_600_000L) f.delete();
        byte[] rnd = new byte[8];
        new java.security.SecureRandom().nextBytes(rnd);
        StringBuilder h = new StringBuilder();
        for (byte x : rnd) h.append(String.format("%02x", x));
        File dest = new File(sd, "dl_" + h + ".part");
        if (!downloadSlots.tryAcquire()) return Resp.error(429, "a download is already running");
        try {
            RemoteEngine.Result x = engine.download(MiniJson.write(o), dest);
            return Resp.json(200, MiniJson.obj("ok", x.code == 0, "code", (long) x.code, "path", x.code == 0 ? dest.getPath() : "", "meta", x.err));
        } finally {
            downloadSlots.release();
        }
    }

    /** Upload of a database picked in the browser, in sequential pieces ({@code offset} must be the size so far). */
    private Resp geoChunk(Map<String, Object> b) throws IOException {
        String n = nameOf(b, "name");
        if (n == null) return Resp.error(400, "bad name");
        long offset = num(b.get("offset"), -1, -1, MAX_GEO_BYTES);
        if (offset < 0) return Resp.error(400, "bad offset");
        byte[] data;
        try {
            data = Base64.getDecoder().decode(b.get("data") instanceof String ? (String) b.get("data") : "");
        } catch (IllegalArgumentException e) {
            return Resp.error(400, "bad data");
        }
        if (data.length > MAX_CHUNK) return Resp.error(413, "chunk too large");
        if (offset + data.length > MAX_GEO_BYTES) return Resp.error(413, "file too large");
        File d = geoDir();
        //noinspection ResultOfMethodCallIgnored
        d.mkdirs();
        d.setReadable(true, false);
        d.setExecutable(true, false);
        File tmp = new File(d, n + ".new");
        if (offset == 0) {
            Files.deleteIfExists(tmp.toPath());
        } else if (!tmp.isFile() || tmp.length() != offset) {
            return Resp.error(409, "upload out of order");
        }
        try (java.io.FileOutputStream o = new java.io.FileOutputStream(tmp, true)) {
            o.write(data);
        }
        if (!Boolean.TRUE.equals(b.get("last"))) return Resp.json(200, MiniJson.obj("ok", true, "size", tmp.length()));
        String res = installGeo(tmp, n);
        return Resp.json(200, MiniJson.obj("ok", "OK".equals(res), "result", res));
    }

    // ------------------------------------------------------------ installed apps

    private static final Pattern PKG_RE = Pattern.compile("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+$");
    private volatile String appsCache;
    private volatile long appsAt;

    private Resp apps() throws MiniJson.ParseException {
        long now = System.currentTimeMillis();
        String c = appsCache;
        if (c == null || now - appsAt > 30_000) {
            c = engine.appsJson();
            appsCache = c;
            appsAt = now;
        }
        Map<String, Object> o = MiniJson.parseObject("{\"apps\":" + (c == null || c.isEmpty() ? "[]" : c) + "}");
        o.put("ok", Boolean.TRUE);
        return Resp.json(200, o);
    }

    private Resp appIcon(String pkg) {
        if (pkg.length() > 200 || !PKG_RE.matcher(pkg).matches()) return Resp.error(400, "bad package name");
        byte[] png = engine.appIcon(pkg);
        return png == null || png.length == 0 ? Resp.error(404, "no icon") : Resp.bytes("image/png", png);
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
