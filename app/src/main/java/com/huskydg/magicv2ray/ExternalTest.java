package com.huskydg.magicv2ray;

import android.content.Context;

import org.json.JSONObject;

import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.Socket;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;

/**
 * API level 5, apps only: latency tests.
 *
 * <ul>
 *   <li><b>Connection</b>: real delay through the running engine's loopback SOCKS5 inbound, measured by
 *       {@link LatencyProbe} (the same number as the "Network Latency" tab).</li>
 *   <li><b>Node</b>: TCPing outside the proxy of a saved node (by id, any node access) or of a link the app passes
 *       (full node access, see {@link ExternalNodes}). Only milliseconds come back.</li>
 * </ul>
 *
 * Both block the caller for a few seconds at most. The work runs on an own thread, so the caller's binder identity
 * and StrictMode policy do not apply to it.
 */
final class ExternalTest {

    static final String STATUS_OK = "ok";
    static final String STATUS_BUSY = "busy";
    static final String STATUS_UNAVAILABLE = "unavailable";
    static final String STATUS_NOT_CONNECTED = "not_connected";
    static final String STATUS_NOT_FOUND = "not_found";
    static final String STATUS_UNSUPPORTED = "unsupported";

    private static final int TCP_TIMEOUT_MS = 2_000;
    private static final long TEST_TIMEOUT_MS = 20_000;
    private static final long CONNECTION_CACHE_MS = 2_000;
    /** A name or an IP literal: nothing else may reach the root shell. */
    private static final Pattern HOST_RE = Pattern.compile("^[A-Za-z0-9_:][A-Za-z0-9._:-]{0,252}$");

    private static final ExecutorService EXEC = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "mv-ext-test");
        t.setDaemon(true);
        return t;
    });
    private static final Semaphore CONNECTION_SLOT = new Semaphore(1);
    private static final Semaphore NODE_SLOTS = new Semaphore(4);

    private static volatile Result lastConnection;
    private static volatile long lastConnectionAt;

    /** {@code ms} is -1 when there is no number: the test failed (status ok) or did not run (any other status). */
    static final class Result {
        final String status;
        final long ms;

        Result(String status, long ms) {
            this.status = status;
            this.ms = ms;
        }
    }

    private interface Job {
        Result run() throws Exception;
    }

    private ExternalTest() {
    }

    private static Result failure(String status) {
        return new Result(status, -1);
    }

    /** The slot is given back by the job itself, so a job that outlives the wait still counts. */
    private static Result limited(Semaphore slots, Job job) {
        if (!slots.tryAcquire()) return failure(STATUS_BUSY);
        Future<Result> f = EXEC.submit(() -> {
            try {
                return job.run();
            } finally {
                slots.release();
            }
        });
        try {
            return f.get(TEST_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return failure(STATUS_UNAVAILABLE);
        } catch (ExecutionException | TimeoutException e) {
            return failure(STATUS_UNAVAILABLE);
        }
    }

    // =============================================================== the connection

    static Result connection(Context c) {
        Context app = c.getApplicationContext();
        Result cached = lastConnection;
        // any app may ask: repeated calls must not turn into a stream of requests
        if (cached != null && System.currentTimeMillis() - lastConnectionAt < CONNECTION_CACHE_MS) return cached;
        return limited(CONNECTION_SLOT, () -> {
            if (!ExternalApi.state(app).optBoolean("connected")) return failure(STATUS_NOT_CONNECTED);
            Proxy p = LocalProxy.detect(app);
            if (!(p.address() instanceof InetSocketAddress)) return failure(STATUS_UNAVAILABLE);
            InetSocketAddress a = (InetSocketAddress) p.address();
            LatencyProbe.reset();       // a connection kept from before could belong to another node
            Result r = new Result(STATUS_OK, LatencyProbe.probe(a.getHostString(), a.getPort()));
            lastConnection = r;
            lastConnectionAt = System.currentTimeMillis();
            return r;
        });
    }

    // =============================================================== a node

    /** A node link of the app's own, as opposed to a saved node's id or {@code nodeid://}. */
    static boolean isLink(String ref) {
        return ref != null && ref.contains("://") && !ExternalNodes.isNodeId(ref.trim());
    }

    /**
     * {@code ref} is a node id, {@code nodeid://<id>} or a node link that is not saved. The caller has already checked
     * the app's node access: a link needs the full level, because the app picks the server, and a probe outside the
     * proxy shows that server the real address of the device.
     */
    static Result node(Context c, String ref) {
        Context app = c.getApplicationContext();
        if (ref == null || ref.trim().isEmpty()) return failure(STATUS_NOT_FOUND);
        String value = ref.trim();
        return limited(NODE_SLOTS, () -> {
            if (isLink(value)) {
                NodeEndpoint e = NodeEndpoint.parse(value);
                return e == null ? failure(STATUS_UNSUPPORTED) : ping(app, e.host, e.port, e.tcp, false);
            }
            String id = ExternalNodes.isNodeId(value) ? ExternalNodes.idOf(value) : value;
            JSONObject n = ExternalNodes.savedNode(app, id);
            if (n == null) return failure(STATUS_UNAVAILABLE);
            if (n.length() == 0) return failure(STATUS_NOT_FOUND);
            NodeEndpoint e = NodeEndpoint.parse(n.optString("rawUri"));
            if (e == null) return failure(STATUS_UNSUPPORTED);
            String host = n.optString("address").trim();
            if (host.startsWith("[") && host.endsWith("]")) host = host.substring(1, host.length() - 1);
            int port;
            try {
                port = Integer.parseInt(n.optString("port").trim());
            } catch (NumberFormatException x) {
                return failure(STATUS_UNSUPPORTED);
            }
            return ping(app, host, port, e.tcp, true);
        });
    }

    /** {@code local}: whether this device's own addresses may be probed (saved nodes only, no port scanning). */
    private static Result ping(Context app, String host, int port, boolean tcp, boolean local) {
        if (!tcp || !HOST_RE.matcher(host).matches() || port < 1 || port > 65535) return failure(STATUS_UNSUPPORTED);
        return new Result(STATUS_OK,
                RunMode.isNonRoot(app) ? tcpDirect(host, port, local) : tcpRoot(app, host, port, local));
    }

    /** Loopback or "any": connecting there reaches this device itself. False for a name. */
    private static boolean isSelf(String ip) {
        if (ip.indexOf(':') < 0 && !ip.matches("[0-9.]+")) return false;
        try {
            InetAddress a = InetAddress.getByName(ip);          // a literal: nothing is looked up
            return a.isLoopbackAddress() || a.isAnyLocalAddress();
        } catch (IOException e) {
            return true;
        }
    }

    /** Non-root: the app is outside the VPN, a plain socket already goes over the real network. */
    private static long tcpDirect(String host, int port, boolean local) {
        try {
            InetAddress[] all = InetAddress.getAllByName(host);           // resolved before the clock starts
            long deadline = System.nanoTime() + TCP_TIMEOUT_MS * 1_000_000L;
            for (InetAddress a : all) {
                if (!local && (a.isLoopbackAddress() || a.isAnyLocalAddress())) continue;
                int left = (int) ((deadline - System.nanoTime()) / 1_000_000L);
                if (left < 1) break;
                long t0 = System.nanoTime();
                try (Socket s = new Socket()) {
                    s.connect(new InetSocketAddress(a, port), left);
                    return Math.max(1, (System.nanoTime() - t0) / 1_000_000L);
                } catch (IOException ignored) {
                    // next address
                }
            }
        } catch (IOException | RuntimeException ignored) {
        }
        return -1;
    }

    /**
     * Root: the app's own sockets go into the tun, so the helper does both steps as the WebUI's TCPing does:
     * {@code dnsjson} against the physical network's DNS, then {@code tcping}, which connects as xray's uid.
     */
    private static long tcpRoot(Context app, String host, int port, boolean local) {
        RootShell.init(app);
        String ips = host.contains(":") || host.matches("[0-9.]+") ? host : resolveRoot(app, host);
        if (!local) {
            java.util.List<String> remote = new java.util.ArrayList<>();
            for (String ip : ips.split(",")) if (!isSelf(ip)) remote.add(ip);
            ips = String.join(",", remote);
        }
        if (ips.isEmpty()) return -1;
        RootShell.Result r = RootShell.run(RootShell.sq(ModuleInstaller.HELPER) + " tcping " + RootShell.sq(ips)
                + " " + port + " " + TCP_TIMEOUT_MS + " 2>/dev/null; exit 0", TCP_TIMEOUT_MS + 4_000L);
        String[] lines = r.out.trim().split("\n");
        try {
            return Long.parseLong(lines[lines.length - 1].trim());
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    private static String resolveRoot(Context app, String host) {
        Set<String> servers = new LinkedHashSet<>();
        org.json.JSONArray sys = NetInfo.systemDnsServers(app);
        for (int i = 0; i < sys.length() && servers.size() < 2; i++) {
            if (HOST_RE.matcher(sys.optString(i)).matches()) servers.add(sys.optString(i));
        }
        if (servers.isEmpty()) servers.add("1.1.1.1");
        for (String server : servers) {
            RootShell.Result r = RootShell.run(RootShell.sq(ModuleInstaller.HELPER) + " dnsjson " + RootShell.sq(host)
                    + " " + RootShell.sq(server) + " 2>/dev/null; exit 0", 5_000);
            try {
                JSONObject j = new JSONObject(r.out.trim());
                if (j.optBoolean("error", true)) continue;
                Set<String> ips = new LinkedHashSet<>();
                for (String k : new String[]{"ipv4", "ipv6"}) {
                    org.json.JSONArray a = j.optJSONArray(k);
                    for (int i = 0; a != null && i < a.length() && ips.size() < 8; i++) {
                        if (HOST_RE.matcher(a.optString(i)).matches()) ips.add(a.optString(i));
                    }
                }
                if (!ips.isEmpty()) return String.join(",", ips);
            } catch (org.json.JSONException ignored) {
                // no usable answer from this server
            }
        }
        return "";
    }
}
