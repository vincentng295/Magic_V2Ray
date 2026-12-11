package com.huskydg.magicv2ray;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * Non-root twin of the root service's latency monitor (native/jni/service/latency.c): the
 * "Network Latency" tab's probe through xray's loopback SOCKS5 inbound.
 *
 * Measured like v2rayNG's measureDelay (AndroidLibXrayLite measureInstDelay): one keep-alive
 * connection through the proxy is reused, and a sample is the time from sending
 * {@code GET /generate_204} to the first response byte on the already-open connection, so the
 * TCP / proxy (VLESS, REALITY, TLS...) handshakes to the node are not counted. When the
 * connection has to be (re)opened, a warm-up request is sent first and its time discarded.
 * Calls are serialized; the WebUI drives one probe per tick.
 */
final class LatencyProbe {
    private static final String HOST = "gstatic.com";
    private static final int TIMEOUT_MS = 3000;
    private static final byte[] REQ = ("GET /generate_204 HTTP/1.1\r\nHost: " + HOST
            + "\r\nConnection: keep-alive\r\n\r\n").getBytes(StandardCharsets.US_ASCII);

    private static Socket sock;
    private static String sockKey = "";

    private LatencyProbe() {}

    /** Milliseconds to the first byte on a warm connection, or -1. Only loopback SOCKS addresses. */
    static synchronized long probe(String socksHost, int socksPort) {
        String key = socksHost + ":" + socksPort;
        try {
            InetAddress a = InetAddress.getByName(socksHost);
            if (!a.isLoopbackAddress() || socksPort < 1 || socksPort > 65535) return -1;
            if (sock != null && key.equals(sockKey)) {
                long r = requestOnce();
                if (r >= 0) return r;
                // stale (idle timeout, node switch...): reopen below
            }
            open(new InetSocketAddress(a, socksPort));
            sockKey = key;
            if (requestOnce() < 0 || sock == null) { close(); return -1; }   // warm-up, discarded
            return requestOnce();
        } catch (IOException | RuntimeException e) {
            close();
            return -1;
        }
    }

    static synchronized void reset() { close(); }

    private static void close() {
        if (sock != null) try { sock.close(); } catch (IOException ignored) { }
        sock = null;
    }

    private static void open(InetSocketAddress proxy) throws IOException {
        close();
        Socket s = new Socket();
        try {
            s.setTcpNoDelay(true);
            s.connect(proxy, TIMEOUT_MS);
            s.setSoTimeout(TIMEOUT_MS);
            OutputStream out = s.getOutputStream();
            InputStream in = s.getInputStream();
            out.write(new byte[] { 5, 1, 0 });
            byte[] b2 = readN(in, 2);
            if (b2[0] != 5 || b2[1] != 0) throw new IOException("socks auth");
            byte[] h = HOST.getBytes(StandardCharsets.US_ASCII);
            byte[] req = new byte[7 + h.length];
            req[0] = 5; req[1] = 1; req[2] = 0; req[3] = 3; req[4] = (byte) h.length;
            System.arraycopy(h, 0, req, 5, h.length);
            req[5 + h.length] = 0; req[6 + h.length] = 80;
            out.write(req);
            byte[] rep = readN(in, 4);
            if (rep[1] != 0) throw new IOException("socks connect " + rep[1]);
            int rest = rep[3] == 1 ? 6 : rep[3] == 4 ? 18 : rep[3] == 3 ? (readN(in, 1)[0] & 0xff) + 2 : 0;
            if (rest > 0) readN(in, rest);
            sock = s;
        } catch (IOException e) {
            try { s.close(); } catch (IOException ignored) { }
            throw e;
        }
    }

    /** One request on the open connection: ms to the first byte, or -1 (connection dropped). */
    private static long requestOnce() {
        Socket s = sock;
        if (s == null) return -1;
        try {
            InputStream in = s.getInputStream();
            long t0 = System.nanoTime();
            s.getOutputStream().write(REQ);
            int first = in.read();
            if (first < 0) throw new IOException("eof");
            long ttfb = Math.max(1, (System.nanoTime() - t0) / 1_000_000L);
            // headers
            StringBuilder hdr = new StringBuilder().append((char) first);
            while (!hdr.toString().endsWith("\r\n\r\n")) {
                if (hdr.length() > 8192) throw new IOException("header too long");
                int c = in.read();
                if (c < 0) throw new IOException("eof");
                hdr.append((char) c);
            }
            String head = hdr.toString();
            if (!head.startsWith("HTTP/1.")) throw new IOException("not http");
            int status = Integer.parseInt(head.substring(9, 12));
            if (status != 204 && status != 200) throw new IOException("status " + status);
            long clen = 0;
            boolean closing = false;
            for (String line : head.split("\r\n")) {
                String l = line.toLowerCase(Locale.ROOT);
                if (l.startsWith("content-length:")) clen = Long.parseLong(l.substring(15).trim());
                else if (l.startsWith("connection:") && l.contains("close")) closing = true;
                else if (l.startsWith("transfer-encoding:")) closing = true;
            }
            if (clen < 0 || clen > 65536) throw new IOException("body");
            if (clen > 0) readN(in, (int) clen);
            if (closing) close();
            return ttfb;
        } catch (IOException | RuntimeException e) {
            close();
            return -1;
        }
    }

    private static byte[] readN(InputStream in, int n) throws IOException {
        byte[] b = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(b, off, n - off);
            if (r < 0) throw new IOException("eof");
            off += r;
        }
        return b;
    }
}
