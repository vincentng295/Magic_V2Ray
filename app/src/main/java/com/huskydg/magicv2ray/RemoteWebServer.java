package com.huskydg.magicv2ray;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * The HTTP server behind "Expose WebUI". Plain HTTP/1.1 over a {@link ServerSocket}, no libraries, so it runs
 * in the app process (non-root mode) and in the bare app_process daemon (root mode) alike.
 *
 * <p>What it guarantees, in the order a request meets it:
 * <ol>
 *   <li>The server only starts with a switched-on {@link RemoteConfig} that has a user name and a password hash.</li>
 *   <li>Hard limits: 16 KB of headers, 12 MB of body (Content-Length only, no chunked), 15 s socket timeout,
 *       64 concurrent connections and 16 per client address.</li>
 *   <li>Everything except the login page and {@code POST /api/login} needs a valid session cookie.</li>
 *   <li>A request that changes something must carry the session's CSRF token, be JSON, and come from the same
 *       origin when the browser says where it comes from.</li>
 *   <li>Only a fixed file name pattern is served from the APK's webroot; there is no file system access.</li>
 * </ol>
 * The traffic is not encrypted: put it behind a VPN / SSH tunnel / reverse proxy with TLS when it leaves a
 * trusted network.
 */
final class RemoteWebServer {

    /** Source of the bundled WebUI files: {@code assets/webroot/<path>} inside the APK. */
    static final class ApkAssets {
        private final ZipFile zip;

        ApkAssets(File apk) throws IOException {
            zip = new ZipFile(apk);
        }

        byte[] read(String rel) {
            try {
                ZipEntry e = zip.getEntry("assets/webroot/" + rel);
                if (e == null || e.isDirectory() || e.getSize() > (8 << 20)) return null;
                try (InputStream in = zip.getInputStream(e)) {
                    ByteArrayOutputStream b = new ByteArrayOutputStream((int) Math.max(e.getSize(), 256));
                    byte[] buf = new byte[16384];
                    for (int n; (n = in.read(buf)) > 0; ) b.write(buf, 0, n);
                    return b.toByteArray();
                }
            } catch (IOException e) {
                return null;
            }
        }

        void close() {
            try {
                zip.close();
            } catch (IOException ignored) {
            }
        }
    }

    static final String COOKIE = "mv_session";
    private static final int MAX_HEADER_BYTES = 16 * 1024;
    private static final int MAX_BODY = 12 << 20;
    private static final int MAX_CONN = 64, MAX_PER_IP = 16;
    private static final Pattern STATIC_RE = Pattern.compile("^/[A-Za-z0-9_-]+(?:[./][A-Za-z0-9_-]+)*\\.[A-Za-z0-9]{1,5}$");
    private static final String CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; "
            + "script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
    /** Pages and scripts an anonymous visitor may fetch (the login screen and its icon, nothing else). */
    private static final String[] ANON = {"/login.html", "/remote-login.js", "/remote-login.css", "/favicon.svg", "/favicon.png", "/apple-touch-icon.png"};

    interface Log {
        void log(String msg);
    }

    private final RemoteConfig cfg;
    private final RemoteEngine engine;
    private final RemoteAuth auth = new RemoteAuth();
    private final RemoteApi api;
    private final ApkAssets assets;
    private final Log log;
    private final java.util.List<ServerSocket> servers = new java.util.ArrayList<>();
    private ThreadPoolExecutor pool;
    private volatile boolean closed;
    private final Map<String, Integer> perIp = new HashMap<>();
    private int open;

    RemoteWebServer(RemoteConfig cfg, RemoteEngine engine, File cfgFile, ApkAssets assets, Log log) {
        this.cfg = cfg;
        this.engine = engine;
        this.assets = assets;
        this.log = log != null ? log : m -> { };
        this.api = new RemoteApi(engine, auth, cfg, cfgFile);
    }

    /**
     * Binds and starts accepting on every address of {@code cfg.bind} (e.g. "0.0.0.0,::"). Throws when the
     * configuration is not usable (no credentials!) or no address could be bound.
     *
     * IPv6 is bound first: a "::" socket is normally dual-stack and then already takes IPv4, so the IPv4 bind that
     * follows can fail with "address in use" - that is fine when something is listening already. Where "::" is
     * IPv6-only (or IPv6 is off) the other bind covers IPv4. Only when nothing at all could be bound is it an error.
     */
    void start() throws IOException {
        if (!cfg.isUsable()) throw new IOException("remote WebUI is off or has no user name / password");
        String[] list = RemoteConfig.bindList(cfg.bind);
        java.util.Arrays.sort(list, (a, b) -> Boolean.compare(!RemoteConfig.isIpv6Literal(a), !RemoteConfig.isIpv6Literal(b)));
        IOException first = null;
        StringBuilder bound = new StringBuilder();
        for (String a : list) {
            ServerSocket ss = null;
            try {
                ss = new ServerSocket();
                ss.setReuseAddress(true);
                ss.bind(new InetSocketAddress(InetAddress.getByName(a), cfg.port), 50);
                servers.add(ss);
                if (bound.length() > 0) bound.append(", ");
                bound.append(a.indexOf(':') >= 0 ? "[" + a + "]" : a).append(':').append(cfg.port);
            } catch (IOException e) {
                closeQuietly(ss);
                if (first == null) first = e;
                log.log("not listening on " + a + ":" + cfg.port + " (" + e.getMessage() + ")" + (servers.isEmpty() ? "" : " - already covered by the socket bound before"));
            }
        }
        if (servers.isEmpty()) throw first != null ? first : new IOException("no listen address");
        pool = new ThreadPoolExecutor(4, MAX_CONN, 30, TimeUnit.SECONDS, new ArrayBlockingQueue<>(32), r -> {
            Thread t = new Thread(r, "mv-web");
            t.setDaemon(true);
            return t;
        });
        for (final ServerSocket ss : servers) {
            Thread t = new Thread(() -> acceptLoop(ss), "mv-web-accept");
            t.setDaemon(true);
            t.start();
        }
        log.log("remote WebUI listening on " + bound);
    }

    int port() {
        return servers.isEmpty() ? -1 : servers.get(0).getLocalPort();
    }

    void stop() {
        closed = true;
        for (ServerSocket ss : servers) closeQuietly(ss);
        if (pool != null) pool.shutdownNow();
        auth.clear();
        if (assets != null) assets.close();
    }

    private void acceptLoop(final ServerSocket server) {
        while (!closed) {
            final Socket s;
            try {
                s = server.accept();
            } catch (IOException e) {
                return;
            }
            final String ip = s.getInetAddress().getHostAddress();
            if (!admit(ip)) {
                closeQuietly(s);
                continue;
            }
            try {
                pool.execute(() -> {
                    try {
                        serve(s, ip);
                    } finally {
                        release(ip);
                        closeQuietly(s);
                    }
                });
            } catch (RejectedExecutionException e) {
                release(ip);
                closeQuietly(s);
            }
        }
    }

    private synchronized boolean admit(String ip) {
        Integer n = perIp.get(ip);
        if (open >= MAX_CONN || (n != null && n >= MAX_PER_IP)) return false;
        open++;
        perIp.put(ip, n == null ? 1 : n + 1);
        return true;
    }

    private synchronized void release(String ip) {
        open--;
        Integer n = perIp.get(ip);
        if (n == null || n <= 1) perIp.remove(ip);
        else perIp.put(ip, n - 1);
    }

    private static void closeQuietly(Socket s) {
        try {
            s.close();
        } catch (IOException ignored) {
        }
    }

    private static void closeQuietly(ServerSocket s) {
        try {
            if (s != null) s.close();
        } catch (IOException ignored) {
        }
    }

    // ------------------------------------------------------------------ HTTP

    private static final class Http {
        String method, target, path, host, origin, contentType, cookie, csrf;
        long contentLength = -1;
        boolean chunked;
        Map<String, String> query = new LinkedHashMap<>();
        byte[] body = new byte[0];
    }

    private void serve(Socket s, String ip) {
        try {
            s.setSoTimeout(15_000);
            s.setTcpNoDelay(true);
            InputStream in = s.getInputStream();
            OutputStream out = s.getOutputStream();
            Http h;
            try {
                h = parse(in);
            } catch (HttpError e) {
                write(out, e.status, "text/plain; charset=utf-8", e.getMessage().getBytes(StandardCharsets.UTF_8), null, 0, false);
                return;
            } catch (SocketTimeoutException e) {
                return;
            }
            if (h == null) return;
            dispatch(h, ip, out);
        } catch (IOException ignored) {
            // client went away
        } catch (RuntimeException e) {
            log.log("request failed: " + e);
        }
    }

    private static final class HttpError extends Exception {
        final int status;

        HttpError(int status, String m) {
            super(m);
            this.status = status;
        }
    }

    private static Http parse(InputStream in) throws IOException, HttpError {
        ByteArrayOutputStream head = new ByteArrayOutputStream(1024);
        int m = 0, c;
        while (m < 4 && (c = in.read()) >= 0) {
            head.write(c);
            if (head.size() > MAX_HEADER_BYTES) throw new HttpError(431, "headers too large");
            if (c == '\r') m = (m == 0 || m == 2) ? m + 1 : 1;
            else if (c == '\n') m = (m == 1 || m == 3) ? m + 1 : 0;
            else m = 0;
        }
        if (m < 4) return null;                                   // closed before a full request
        String[] lines = new String(head.toByteArray(), StandardCharsets.ISO_8859_1).split("\r\n");
        String[] rl = lines[0].split(" ");
        if (rl.length != 3 || !rl[2].startsWith("HTTP/1.")) throw new HttpError(400, "bad request line");
        Http h = new Http();
        h.method = rl[0];
        h.target = rl[1];
        if (!h.method.matches("^(GET|HEAD|POST|PUT|DELETE)$")) throw new HttpError(405, "method not allowed");
        if (h.target.length() > 2048 || !h.target.startsWith("/")) throw new HttpError(400, "bad target");
        int q = h.target.indexOf('?');
        h.path = q < 0 ? h.target : h.target.substring(0, q);
        if (q >= 0) parseQuery(h.target.substring(q + 1), h.query);
        for (int i = 1; i < lines.length && lines[i].length() > 0; i++) {
            int col = lines[i].indexOf(':');
            if (col <= 0) throw new HttpError(400, "bad header");
            String k = lines[i].substring(0, col).trim().toLowerCase(Locale.ROOT), v = lines[i].substring(col + 1).trim();
            switch (k) {
                case "host": h.host = v; break;
                case "origin": h.origin = v; break;
                case "content-type": h.contentType = v.toLowerCase(Locale.ROOT); break;
                case "cookie": h.cookie = v; break;
                case "x-mv-csrf": h.csrf = v; break;
                case "transfer-encoding": h.chunked = true; break;
                case "content-length":
                    try {
                        h.contentLength = Long.parseLong(v);
                    } catch (NumberFormatException e) {
                        throw new HttpError(400, "bad Content-Length");
                    }
                    break;
                default: break;
            }
        }
        if (h.chunked) throw new HttpError(501, "chunked bodies are not supported");
        if (h.contentLength > MAX_BODY) throw new HttpError(413, "body too large");
        if (h.contentLength > 0) {
            h.body = new byte[(int) h.contentLength];
            for (int off = 0; off < h.body.length; ) {
                int n = in.read(h.body, off, h.body.length - off);
                if (n < 0) throw new HttpError(400, "truncated body");
                off += n;
            }
        } else if (("POST".equals(h.method) || "PUT".equals(h.method)) && h.contentLength < 0) {
            throw new HttpError(411, "Content-Length required");
        }
        return h;
    }

    private static void parseQuery(String qs, Map<String, String> out) {
        for (String kv : qs.split("&")) {
            int e = kv.indexOf('=');
            String k = e < 0 ? kv : kv.substring(0, e), v = e < 0 ? "" : kv.substring(e + 1);
            try {
                if (!k.isEmpty() && out.size() < 16) {
                    out.put(java.net.URLDecoder.decode(k, "UTF-8"), java.net.URLDecoder.decode(v, "UTF-8"));
                }
            } catch (IOException | IllegalArgumentException ignored) {
            }
        }
    }

    private void dispatch(Http h, String ip, OutputStream out) throws IOException {
        long now = System.currentTimeMillis();
        String token = cookieValue(h.cookie, COOKIE);
        RemoteAuth.Session session = auth.get(token, now);
        boolean head = "HEAD".equals(h.method);

        if (h.path.startsWith("/api/")) {
            boolean mutating = !"GET".equals(h.method) && !"HEAD".equals(h.method);
            if (mutating) {
                if (!sameOrigin(h)) { sendApi(out, RemoteApi.Resp.error(403, "cross-origin request refused"), head); return; }
                if (h.body.length > 0 && (h.contentType == null || !h.contentType.startsWith("application/json"))) {
                    sendApi(out, RemoteApi.Resp.error(415, "application/json required"), head);
                    return;
                }
                if (session != null && !RemoteAuth.constEq(session.csrf, h.csrf)) {
                    sendApi(out, RemoteApi.Resp.error(403, "missing or wrong CSRF token"), head);
                    return;
                }
            }
            RemoteApi.Req r = new RemoteApi.Req();
            r.method = h.method;
            r.path = h.path;
            r.ip = ip;
            r.query = h.query;
            r.body = new String(h.body, StandardCharsets.UTF_8);
            r.session = session;
            sendApi(out, api.handle(r), head);
            return;
        }

        if (!"GET".equals(h.method) && !head) {
            write(out, 405, "text/plain; charset=utf-8", "method not allowed".getBytes(StandardCharsets.UTF_8), null, 0, false);
            return;
        }
        String path = "/".equals(h.path) ? "/index.html" : h.path;
        boolean anon = false;
        for (String a : ANON) if (a.equals(path)) anon = true;
        if (!anon && session == null) {
            if ("/index.html".equals(path)) redirect(out, "/login.html");
            else write(out, 401, "text/plain; charset=utf-8", "login required".getBytes(StandardCharsets.UTF_8), null, 0, head);
            return;
        }
        if (!STATIC_RE.matcher(path).matches() || path.contains("..") || path.contains("//")) {
            write(out, 404, "text/plain; charset=utf-8", "not found".getBytes(StandardCharsets.UTF_8), null, 0, head);
            return;
        }
        byte[] data = assets.read(path.substring(1));
        if (data == null) {
            write(out, 404, "text/plain; charset=utf-8", "not found".getBytes(StandardCharsets.UTF_8), null, 0, head);
            return;
        }
        if ("/index.html".equals(path)) data = injectShim(data);
        write(out, 200, mime(path), data, null, 0, head);
    }

    /** The remote shim has to run before anything that touches {@code window.ksu}. */
    static byte[] injectShim(byte[] html) {
        String s = new String(html, StandardCharsets.UTF_8);
        String tag = "<script src=\"theme.js\"></script>";
        int i = s.indexOf(tag);
        if (i < 0) return html;
        return (s.substring(0, i) + "<script src=\"remote-shim.js\"></script>\n    " + s.substring(i)
                .replace("<script src=\"main.js\"></script>", "<script src=\"main.js\"></script>\n    <script src=\"remote-override.js\"></script>"))
                .getBytes(StandardCharsets.UTF_8);
    }

    private static boolean sameOrigin(Http h) {
        if (h.origin == null) return true;                        // not a browser cross-site request
        if (h.host == null) return false;
        String o = h.origin.toLowerCase(Locale.ROOT);
        return o.equals("http://" + h.host.toLowerCase(Locale.ROOT)) || o.equals("https://" + h.host.toLowerCase(Locale.ROOT));
    }

    private static String cookieValue(String header, String name) {
        if (header == null) return null;
        for (String part : header.split(";")) {
            String p = part.trim();
            if (p.startsWith(name + "=")) return p.substring(name.length() + 1);
        }
        return null;
    }

    static String cookie(String token, int maxAgeSec) {
        return COOKIE + "=" + token + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + maxAgeSec;
    }

    private static String mime(String path) {
        String p = path.toLowerCase(Locale.ROOT);
        if (p.endsWith(".html")) return "text/html; charset=utf-8";
        if (p.endsWith(".js")) return "application/javascript; charset=utf-8";
        if (p.endsWith(".css")) return "text/css; charset=utf-8";
        if (p.endsWith(".json")) return "application/json; charset=utf-8";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".ico")) return "image/x-icon";
        if (p.endsWith(".woff2")) return "font/woff2";
        return "application/octet-stream";
    }

    private void sendApi(OutputStream out, RemoteApi.Resp r, boolean head) throws IOException {
        write(out, r.status, r.type, r.body, r.setCookie, r.retryAfter, head);
    }

    private static void redirect(OutputStream out, String to) throws IOException {
        String h = "HTTP/1.1 302 Found\r\nLocation: " + to + "\r\nContent-Length: 0\r\nConnection: close\r\n"
                + "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\n"
                + "Referrer-Policy: no-referrer\r\nContent-Security-Policy: " + CSP + "\r\n\r\n";
        out.write(h.getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }

    private static void write(OutputStream out, int status, String type, byte[] body, java.util.List<String> cookies,
                              int retryAfter, boolean head) throws IOException {
        StringBuilder b = new StringBuilder(256);
        b.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
        b.append("Content-Type: ").append(type).append("\r\n");
        b.append("Content-Length: ").append(body.length).append("\r\n");
        b.append("Connection: close\r\n");
        b.append("Cache-Control: no-store\r\n");
        b.append("X-Content-Type-Options: nosniff\r\n");
        b.append("X-Frame-Options: DENY\r\n");
        b.append("Referrer-Policy: no-referrer\r\n");
        b.append("Content-Security-Policy: ").append(CSP).append("\r\n");
        if (retryAfter > 0) b.append("Retry-After: ").append(retryAfter).append("\r\n");
        if (cookies != null) for (String c : cookies) b.append("Set-Cookie: ").append(c).append("\r\n");
        b.append("\r\n");
        out.write(b.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (!head) out.write(body);
        out.flush();
    }

    private static String reason(int s) {
        switch (s) {
            case 200: return "OK";
            case 302: return "Found";
            case 400: return "Bad Request";
            case 401: return "Unauthorized";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 405: return "Method Not Allowed";
            case 411: return "Length Required";
            case 413: return "Payload Too Large";
            case 415: return "Unsupported Media Type";
            case 429: return "Too Many Requests";
            case 431: return "Request Header Fields Too Large";
            case 501: return "Not Implemented";
            default: return s >= 500 ? "Internal Server Error" : "Error";
        }
    }
}
