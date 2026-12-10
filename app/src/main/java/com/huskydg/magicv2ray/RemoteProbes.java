package com.huskydg.magicv2ray;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

/**
 * The throw-away xray processes of the node tests (Check HTTP / Check IP), for both engines: the root daemon and the
 * non-root app. Each probe is one xray with a config that {@link RemoteApi} has already checked, listening on its
 * own loopback address, and is killed after {@link #TTL_MS} at the latest.
 *
 * Root: uid 0 sockets leave through the marked path (the page keeps {@code sockopt.mark}). Non-root: the process runs
 * as the app, which is outside the VPN, so the probe reaches the node over the real network and the tunnel is not
 * measured (the page strips the marks there, {@link RemoteApi} does as well).
 */
final class RemoteProbes {
    static final long TTL_MS = 40_000;                  // the same limit the page's own watchdog used
    static final int SLOTS = 16;

    private static final class Probe {
        final int slot;
        final Process proc;
        final File cfg;
        final String addr;

        Probe(int slot, Process proc, File cfg, String addr) {
            this.slot = slot;
            this.proc = proc;
            this.cfg = cfg;
            this.addr = addr;
        }
    }

    private final File xray, helper, cfgDir;
    private final Supplier<File> assets;                // XRAY_LOCATION_ASSET, asked at every start
    private final long ttlMs;
    private final Map<String, Probe> probes = new ConcurrentHashMap<>();
    private final ScheduledExecutorService reaper = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "mv-web-probe-reaper");
        t.setDaemon(true);
        return t;
    });
    private boolean swept;

    RemoteProbes(File xray, File helper, File cfgDir, Supplier<File> assets) {
        this(xray, helper, cfgDir, assets, TTL_MS);
    }

    /** Root engine only: start probe xrays through {@code helper runas}, so they run as xray's uid (all caps kept). */
    boolean runAsXrayUid;

    RemoteProbes(File xray, File helper, File cfgDir, Supplier<File> assets, long ttlMs) {
        this.xray = xray;
        this.helper = helper;
        this.cfgDir = cfgDir;
        this.assets = assets;
        this.ttlMs = ttlMs;
        // a probe xray carries a node's credentials: it must not outlive this process
        Runtime.getRuntime().addShutdownHook(new Thread(this::stopAll, "mv-web-probe-cleanup"));
    }

    synchronized RemoteEngine.Result start(int slot, String configJson) {
        if (slot < 0 || slot >= SLOTS) return new RemoteEngine.Result(400, "", "bad slot");
        if (!xray.canExecute()) return new RemoteEngine.Result(127, "", "xray not found");
        sweepStale();
        for (Map.Entry<String, Probe> e : new ArrayList<>(probes.entrySet())) {
            if (e.getValue().slot == slot) stop(e.getKey());               // a stale probe on the same slot
        }
        if (probes.size() >= SLOTS) return new RemoteEngine.Result(429, "", "too many probes");
        File cfg = new File(cfgDir, slot + ".json");
        try {
            //noinspection ResultOfMethodCallIgnored
            cfgDir.mkdirs();
            ownerOnly(cfgDir, true);
            //noinspection ResultOfMethodCallIgnored
            cfg.delete();
            if (!cfg.createNewFile()) return new RemoteEngine.Result(500, "", "cannot create the probe config");
            ownerOnly(cfg, false);                                           // 0600 before the credentials go in
            try (FileOutputStream o = new FileOutputStream(cfg)) {
                o.write(configJson.getBytes(StandardCharsets.UTF_8));
            }
            // runas execs xray in place: the Process (and its pid) is still the one to kill
            ProcessBuilder pb = runAsXrayUid
                    ? new ProcessBuilder(helper.getPath(), "runas", xray.getPath(), "run", "-c", cfg.getPath())
                    : new ProcessBuilder(xray.getPath(), "run", "-c", cfg.getPath());
            File a = assets.get();
            if (a != null) pb.environment().put("XRAY_LOCATION_ASSET", a.getPath());
            pb.redirectInput(ProcessBuilder.Redirect.from(new File("/dev/null")));
            pb.redirectOutput(ProcessBuilder.Redirect.to(new File("/dev/null")));
            pb.redirectError(ProcessBuilder.Redirect.to(new File("/dev/null")));
            Process proc = pb.start();
            String addr = "127.17.1." + (10 + slot) + ":" + (21000 + slot);
            byte[] rnd = new byte[8];
            new java.security.SecureRandom().nextBytes(rnd);
            StringBuilder h = new StringBuilder();
            for (byte b : rnd) h.append(String.format("%02x", b));
            final String handle = h.toString();
            probes.put(handle, new Probe(slot, proc, cfg, addr));
            reaper.schedule(() -> stop(handle), ttlMs, TimeUnit.MILLISECONDS);
            return new RemoteEngine.Result(0, handle, addr);
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            cfg.delete();
            return new RemoteEngine.Result(1, "", String.valueOf(e.getMessage()));
        }
    }

    /** start, wait for the observatory verdict ({@code obsprobe}), stop. */
    RemoteEngine.Result obs(int slot, String configJson, int waitMs) {
        RemoteEngine.Result s = start(slot, configJson);
        if (s.code != 0) return s;
        try {
            // obsprobe prints "<tag>\t<alive 0|1>\t<delay ms>" lines
            return RemoteRootEngine.exec(waitMs + 5_000L, helper.getPath(), "obsprobe", s.err, String.valueOf(waitMs), "proxy");
        } finally {
            stop(s.out);
        }
    }

    void stop(String handle) {
        Probe p = handle == null ? null : probes.remove(handle);
        if (p == null) return;
        p.proc.destroyForcibly();
        //noinspection ResultOfMethodCallIgnored
        p.cfg.delete();
    }

    void stopAll() {
        for (String h : new ArrayList<>(probes.keySet())) stop(h);
    }

    boolean hasSocks(String addr) {
        for (Probe p : probes.values()) if (p.addr.equals(addr)) return true;
        return false;
    }

    int active() {
        return probes.size();
    }

    private static void ownerOnly(File f, boolean dir) {
        f.setReadable(false, false);
        f.setReadable(true, true);
        f.setWritable(false, false);
        f.setWritable(true, true);
        f.setExecutable(false, false);
        if (dir) f.setExecutable(true, true);
    }

    /**
     * Once per run: kills probe xrays that an earlier run of this process left behind (it was killed or crashed before
     * its time limit), found by their config path in /proc/PID/cmdline, and removes their configs.
     */
    private void sweepStale() {
        if (swept) return;
        swept = true;
        String needle = cfgDir.getPath() + "/";
        File[] procs = new File("/proc").listFiles();
        if (procs != null) {
            for (File p : procs) {
                if (!p.getName().matches("[0-9]+")) continue;
                try {
                    String cmd = new String(Files.readAllBytes(new File(p, "cmdline").toPath()), StandardCharsets.ISO_8859_1);
                    if (cmd.contains(needle) && cmd.contains("run")) {
                        new ProcessBuilder("kill", "-9", p.getName()).redirectErrorStream(true).start().waitFor(2, TimeUnit.SECONDS);
                    }
                } catch (IOException | InterruptedException | RuntimeException ignored) {
                    // not ours / gone already
                }
            }
        }
        File[] old = cfgDir.listFiles();
        if (old != null) for (File f : old) if (f.getName().endsWith(".json")) f.delete();
    }
}
