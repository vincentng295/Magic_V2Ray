package com.huskydg.magicv2ray;

import java.io.File;

/**
 * What the remote API may ask of the device. Two implementations: {@link RemoteRootEngine} (root daemon,
 * talks to the native service) and the app's own one for non-root mode (drives the VpnService). Nothing here
 * takes a shell command: every operation is a fixed verb or a fixed file, so the API cannot be used to run
 * anything else.
 */
interface RemoteEngine {
    final class Result {
        final int code;
        final String out, err;

        Result(int code, String out, String err) {
            this.code = code;
            this.out = out == null ? "" : out;
            this.err = err == null ? "" : err;
        }
    }

    /** "root" or "nonroot". */
    String mode();

    File moddir();

    File datadir();

    /** Runtime directory of the native service ({@code <stub>/run}); null in non-root mode. */
    File rundir();

    /** One of {@link RemoteApi#PROXY_VERBS}; the caller has already checked the name. */
    Result proxy(String verb);

    /** One of the fixed traffic-monitor verbs with at most two MAC / number arguments, already validated. */
    Result traffic(String verbWithArgs);

    /** {@code ip -o addr show} style dump of the underlying network, or "" when not available. */
    String addrInfo();

    /** "127.x.y.z:port" of the engine's SOCKS5 test inbound. */
    String socksLoopback();

    /** Called after the credentials or the listen address changed from the API. */
    default void onConfigChanged() {
    }

    /**
     * Times one TCP handshake to the first reachable of {@code hosts} (a comma separated list of already validated
     * host names / IP literals). {@code out} is the time in ms (>= 1), or -1 when nothing connected. The default
     * uses plain sockets, which is right where the process is outside the proxy anyway (non-root mode).
     */
    default Result tcping(String hosts, int port, int timeoutMs) {
        long deadline = System.nanoTime() + timeoutMs * 1_000_000L;
        for (String h : hosts.split(",")) {
            long left = (deadline - System.nanoTime()) / 1_000_000L;
            if (left < 1) break;
            try {
                java.net.InetAddress a = java.net.InetAddress.getByName(h);   // resolved before the clock starts
                long t0 = System.nanoTime();
                try (java.net.Socket s = new java.net.Socket()) {
                    s.connect(new java.net.InetSocketAddress(a, port), (int) left);
                }
                return new Result(0, String.valueOf(Math.max(1, (System.nanoTime() - t0) / 1_000_000L)), "");
            } catch (java.io.IOException ignored) {
                // try the next address
            }
        }
        return new Result(1, "-1", "");
    }

    /**
     * One HTTP request made by the app's HTTP client ({@code HttpBridge.request}); {@code optionsJson} has already been
     * reduced to the allowed options by {@link RemoteApi}. {@code out} is the body, {@code err} the result meta JSON
     * (status, timings, error ...) and {@code code} 0 on success. The default reaches {@code HttpBridge} by name
     * because that class needs the Android framework (org.json); the JVM test build has none and overrides this.
     */
    default Result http(String optionsJson) {
        try {
            Class<?> c = Class.forName("com.huskydg.magicv2ray.HttpBridge");
            java.lang.reflect.Method m = c.getDeclaredMethod("request", String.class);
            m.setAccessible(true);
            Object reply = m.invoke(null, optionsJson);
            Class<?> rc = reply.getClass();
            java.lang.reflect.Field fc = rc.getDeclaredField("code"), fb = rc.getDeclaredField("body"), fm = rc.getDeclaredField("meta");
            fc.setAccessible(true);
            fb.setAccessible(true);
            fm.setAccessible(true);
            return new Result(fc.getInt(reply), (String) fb.get(reply), (String) fm.get(reply));
        } catch (ReflectiveOperationException | RuntimeException e) {
            return new Result(1, "", "{\"ok\":false,\"error\":\"HTTP client not available\"}");
        }
    }
}
