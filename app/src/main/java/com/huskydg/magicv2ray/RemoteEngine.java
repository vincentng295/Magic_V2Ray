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

    /** Xray's log as a plain file ({@code <files>/stubs/logs/xray.log}), written by the non-root VpnService. */
    default File xrayLogFile() {
        return new File(datadir().getAbsoluteFile().getParentFile(), "stubs/logs/xray.log");
    }

    /** The newest lines of Xray's log when it is not a file (root: the service's ring buffer); null = read the file. */
    default Result xrayLog(int lines) {
        return null;
    }

    default Result xrayLogClear() {
        try (java.io.FileOutputStream ignored = new java.io.FileOutputStream(xrayLogFile())) {
            return new Result(0, "", "");
        } catch (java.io.IOException e) {
            return new Result(1, "", String.valueOf(e.getMessage()));
        }
    }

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
    default Result resolve(String host) {
        try {
            java.util.LinkedHashSet<String> ips = new java.util.LinkedHashSet<>();
            for (java.net.InetAddress a : java.net.InetAddress.getAllByName(host)) ips.add(a.getHostAddress());
            return new Result(0, String.join(",", ips), "");
        } catch (java.io.IOException | RuntimeException e) {
            return new Result(1, "", String.valueOf(e.getMessage()));
        }
    }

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
        return RemoteReflect.reply(RemoteReflect.call("HttpBridge", "request", new Class<?>[]{String.class}, optionsJson));
    }

    /**
     * Downloads into {@code dest} with the app's HTTP client (options already reduced by {@link RemoteApi}). Same result
     * shape as {@link #http}; {@code out} is the file path on success.
     */
    default Result download(String optionsJson, File dest) {
        return RemoteReflect.reply(RemoteReflect.call("HttpBridge", "downloadTo", new Class<?>[]{String.class, File.class}, optionsJson, dest));
    }

    /** JSON array of the installed apps ({packageName, appLabel, isSystem, uid, versionName, versionCode}). */
    default String appsJson() {
        Object o = RemoteReflect.call("RemotePackages", "list", new Class<?>[0]);
        return o instanceof String ? (String) o : "[]";
    }

    /** The app's icon as PNG, or null. */
    default byte[] appIcon(String pkg) {
        Object o = RemoteReflect.call("RemotePackages", "icon", new Class<?>[]{String.class}, pkg);
        return o instanceof byte[] ? (byte[]) o : null;
    }

    /** A geo database was just written: make it readable for the engine (root: owner and SELinux label as well). */
    default void geoFinalize(File f) {
        //noinspection ResultOfMethodCallIgnored
        f.setReadable(true, false);
        //noinspection ResultOfMethodCallIgnored
        f.setWritable(true, true);
    }

    /**
     * "Export app logs": the zip (without app.log) built from the WebUI's own files plus the device's logs; null =
     * failed. The default is for the root daemon and reaches {@code LogExporter} by name (it needs Android).
     */
    default byte[] exportLogs(String webFilesJson) {
        Object o = RemoteReflect.call("LogExporter", "buildForDaemon",
                new Class<?>[]{File.class, File.class, File.class, String.class},
                moddir(), datadir(), rundir(), webFilesJson);
        return o instanceof byte[] ? (byte[]) o : null;
    }

    // ---- node probes (Check HTTP / Check IP): a throw-away xray per node, root mode only

    /**
     * Starts a throw-away xray with {@code configJson} (already checked and rewritten by {@link RemoteApi}) for test
     * slot {@code slot}; {@code out} is a handle for {@link #probeStop}. It is killed after a time limit anyway.
     */
    default Result probeStart(int slot, String configJson) {
        return new Result(501, "", "node probes need root mode");
    }

    /** Runs the whole observatory probe: start, wait for the verdict, stop. {@code out} is the helper's output. */
    default Result probeObs(int slot, String configJson, int waitMs) {
        return new Result(501, "", "node probes need root mode");
    }

    default void probeStop(String handle) {
    }

    /** True for the SOCKS inbound ("127.x.y.z:port") of a probe started with {@link #probeStart} that is still running. */
    default boolean probeSocks(String addr) {
        return false;
    }
}
