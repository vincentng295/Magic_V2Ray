package com.huskydg.magicv2ray;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.TimeUnit;

/**
 * One HTTP exchange made by the bundled curl applet (BoringSSL, TLS 1.3), for Android 9 and older where the platform
 * TLS stops at 1.2 and a TLS 1.3-only server fails the handshake. Redirects are not followed: {@link HttpBridge}
 * checks every hop itself. No shell is involved, each argument is passed as it is.
 */
final class CurlFetch {

    private static final String[] CA_DIRS = {"/apex/com.android.conscrypt/cacerts", "/system/etc/security/cacerts"};

    static final class Request {
        URL url;
        String method = "GET";
        Map<String, String> headers;
        String body;                 // POST / PATCH only
        String socks = "";           // "127.x.y.z:port", or empty for a direct request
        boolean insecure;
        boolean checkLocal;          // remote WebUI: refuse a host that resolves to a local address
        int connectTimeoutMs;
        long timeoutMs;
        long maxBytes;
    }

    static final class Response {
        int status;
        String location, userinfo;
    }

    private CurlFetch() {
    }

    static List<String> command(File helper, Request q, File headerFile, File bodyFile) throws IOException {
        List<String> a = new ArrayList<>();
        a.add(helper.getPath());
        a.add("curl");
        add(a, "-q");                                    // first: no .curlrc
        add(a, "-sS", "-g");                             // -g: [] and {} in a URL are literal
        add(a, "--proto", "=http,https");
        if (!q.socks.isEmpty()) {
            add(a, "--socks5-hostname", q.socks);
        } else {
            // the static binary cannot rely on the system resolver: resolve here, like the platform client does
            String pin = pin(q.url, q.checkLocal);
            if (pin != null) add(a, "--resolve", pin);
        }
        for (String d : CA_DIRS) {
            if (new File(d).canRead()) {
                add(a, "--capath", d);
                break;
            }
        }
        if (q.insecure) add(a, "-k");
        add(a, "--connect-timeout", seconds(q.connectTimeoutMs));
        add(a, "--max-time", seconds(q.timeoutMs));
        add(a, "--max-filesize", Long.toString(q.maxBytes));
        if (q.headers != null) {
            for (Map.Entry<String, String> h : q.headers.entrySet()) {
                // "Name;" is curl's way of sending an empty header
                add(a, "-H", h.getValue().isEmpty() ? h.getKey() + ";" : h.getKey() + ": " + h.getValue());
            }
        }
        if ("HEAD".equals(q.method)) add(a, "-I");
        else if ("POST".equals(q.method)) add(a, "--data-raw", q.body == null ? "" : q.body);
        else if ("PATCH".equals(q.method)) add(a, "-X", "PATCH", "--data-raw", q.body == null ? "" : q.body);
        add(a, "-D", headerFile.getPath());
        add(a, "-o", bodyFile.getPath());
        add(a, "--url", q.url.toString());
        return a;
    }

    /** Runs curl; the body ends up in {@code bodyFile}. */
    static Response fetch(File helper, Request q, File bodyFile) throws IOException {
        File headers = File.createTempFile("curl", ".h");
        File errors = File.createTempFile("curl", ".e");
        try {
            ProcessBuilder pb = new ProcessBuilder(command(helper, q, headers, bodyFile));
            for (String v : new String[]{"http_proxy", "https_proxy", "HTTPS_PROXY", "ALL_PROXY", "all_proxy"}) {
                pb.environment().remove(v);
            }
            pb.redirectOutput(errors).redirectErrorStream(true);
            Process p = pb.start();
            try {
                if (!p.waitFor(q.timeoutMs + 2000, TimeUnit.MILLISECONDS)) throw new SocketTimeoutException("timed out");
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IOException("interrupted");
            } finally {
                p.destroy();
            }
            if (p.exitValue() != 0) {
                String why = reason(errors);
                throw new IOException(why.isEmpty() ? "curl exit " + p.exitValue() : why);
            }
            if (bodyFile.length() > q.maxBytes) throw new IOException("response too large");
            return parse(headers);
        } finally {
            //noinspection ResultOfMethodCallIgnored
            headers.delete();
            //noinspection ResultOfMethodCallIgnored
            errors.delete();
        }
    }

    /** The last header block counts: a proxy or "100 Continue" answer may precede it. */
    private static Response parse(File f) throws IOException {
        Response r = new Response();
        try (BufferedReader in = reader(f)) {
            String line;
            while ((line = in.readLine()) != null) {
                if (line.startsWith("HTTP/")) {
                    String[] s = line.split(" ");
                    r = new Response();
                    try {
                        r.status = s.length > 1 ? Integer.parseInt(s[1].trim()) : 0;
                    } catch (NumberFormatException e) {
                        r.status = 0;
                    }
                    continue;
                }
                int c = line.indexOf(':');
                if (c <= 0) continue;
                String name = line.substring(0, c).toLowerCase(Locale.ROOT);
                String value = line.substring(c + 1).trim();
                if (name.equals("location")) r.location = value;
                else if (name.equals("subscription-userinfo")) r.userinfo = value;
            }
        }
        if (r.status == 0) throw new IOException("curl: no response");
        return r;
    }

    /** The "host:port:ip,..." argument of --resolve, or null when the host is a literal address. */
    private static String pin(URL u, boolean checkLocal) throws IOException {
        String host = u.getHost();
        if (host.indexOf(':') >= 0 || host.matches("[0-9.]+")) return null;
        StringBuilder s = new StringBuilder(host).append(':')
                .append(u.getPort() < 0 ? u.getDefaultPort() : u.getPort()).append(':');
        String sep = "";
        for (InetAddress i : InetAddress.getAllByName(host)) {
            if (checkLocal && (i.isLoopbackAddress() || i.isAnyLocalAddress() || i.isLinkLocalAddress()
                    || i.isMulticastAddress())) {
                throw new IOException("local address not allowed");
            }
            String ip = i.getHostAddress();
            s.append(sep).append(ip.indexOf(':') >= 0 ? "[" + ip + "]" : ip);
            sep = ",";
        }
        return s.toString();
    }

    /** curl's own "curl: (NN) ..." line; hints may follow it. */
    private static String reason(File f) throws IOException {
        String last = "";
        try (BufferedReader in = reader(f)) {
            String line;
            while ((line = in.readLine()) != null) {
                if (line.startsWith("curl:")) return line.trim();
                if (!line.trim().isEmpty()) last = line.trim();
            }
        }
        return last;
    }

    private static BufferedReader reader(File f) throws IOException {
        return new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.ISO_8859_1));
    }

    private static String seconds(long ms) {
        return String.format(Locale.ROOT, "%.3f", Math.max(ms, 1) / 1000.0);
    }

    private static void add(List<String> a, String... s) {
        for (String x : s) a.add(x);
    }
}
