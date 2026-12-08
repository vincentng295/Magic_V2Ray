package com.huskydg.magicv2ray;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.TimeUnit;

/**
 * Root mode engine: talks to the native service the same way the WebUI did, through
 * {@code <moddir>/bin/xhuskydg_helper proxy_control <verb>}, but started as an argument vector. No shell is
 * involved, so a verb can never be anything but one argument of that applet (and the verbs are checked against
 * fixed sets before they get here).
 */
final class RemoteRootEngine implements RemoteEngine {
    private final File moddir, datadir, rundir;
    private final Runnable onConfigChanged;

    // ---- node probes (Check HTTP / Check IP)
    private static final long PROBE_TTL_MS = 40_000;       // the same limit the page's own watchdog used
    private static final int PROBE_SLOTS = 16;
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
    private final java.util.Map<String, Probe> probes = new java.util.concurrent.ConcurrentHashMap<>();
    private final java.util.concurrent.ScheduledExecutorService reaper =
            java.util.concurrent.Executors.newSingleThreadScheduledExecutor(r -> {
                Thread t = new Thread(r, "mv-web-probe-reaper");
                t.setDaemon(true);
                return t;
            });

    RemoteRootEngine(File moddir, File datadir, File rundir, Runnable onConfigChanged) {
        this.moddir = moddir;
        this.datadir = datadir;
        this.rundir = rundir;
        this.onConfigChanged = onConfigChanged;
        // a probe xray carries a node's credentials: it must not outlive this daemon
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            for (String h : new ArrayList<>(probes.keySet())) probeStop(h);
        }, "mv-web-probe-cleanup"));
    }

    @Override public String mode() { return "root"; }
    @Override public File moddir() { return moddir; }
    @Override public File datadir() { return datadir; }
    @Override public File rundir() { return rundir; }
    @Override public String socksLoopback() { return "127.17.1.3:808"; }

    @Override
    public Result tcping(String hosts, int port, int timeoutMs) {
        // The helper marks its socket with the FWMARK of xray's own outbound sockets, so the probe leaves through the
        // real interface and does not measure the tunnel. Arguments are already validated; there is no shell.
        Result r = exec(timeoutMs + 4_000L, new File(moddir, "bin/xhuskydg_helper").getPath(), "tcping", hosts,
                String.valueOf(port), String.valueOf(timeoutMs));
        String[] lines = r.out.trim().split("\n");
        return new Result(r.code, lines.length == 0 ? "-1" : lines[lines.length - 1].trim(), r.err);
    }

    @Override
    public void geoFinalize(File f) {
        RemoteEngine.super.geoFinalize(f);
        // as the WebUI's own import did: owned by root and labelled like the module's files, so the engine can read it
        exec(5_000, "/system/bin/chown", "0:0", f.getPath());
        exec(5_000, "/system/bin/chcon", "u:object_r:system_file:s0", f.getPath());
    }

    @Override
    public synchronized Result probeStart(int slot, String configJson) {
        if (slot < 0 || slot >= PROBE_SLOTS) return new Result(400, "", "bad slot");
        for (java.util.Map.Entry<String, Probe> e : new ArrayList<>(probes.entrySet())) {
            if (e.getValue().slot == slot) probeStop(e.getKey());           // a stale probe on the same slot
        }
        if (probes.size() >= PROBE_SLOTS) return new Result(429, "", "too many probes");
        File xray = new File(moddir, "bin/xray");
        if (!xray.canExecute()) return new Result(127, "", "xray not found");
        File dir = new File(rundir, "nodetest");
        File cfg = new File(dir, slot + ".json");
        try {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
            //noinspection ResultOfMethodCallIgnored
            dir.setReadable(false, false);
            dir.setReadable(true, true);
            dir.setWritable(false, false);
            dir.setWritable(true, true);
            dir.setExecutable(false, false);
            dir.setExecutable(true, true);
            //noinspection ResultOfMethodCallIgnored
            cfg.delete();
            if (!cfg.createNewFile()) return new Result(500, "", "cannot create the probe config");
            cfg.setReadable(false, false);                                   // 0600 before the credentials go in
            cfg.setReadable(true, true);
            cfg.setWritable(false, false);
            cfg.setWritable(true, true);
            try (java.io.FileOutputStream o = new java.io.FileOutputStream(cfg)) {
                o.write(configJson.getBytes(StandardCharsets.UTF_8));
            }
            File geo = new File(datadir, "location_assets");
            File ip = new File(geo, "geoip.dat"), site = new File(geo, "geosite.dat");
            ProcessBuilder pb = new ProcessBuilder(xray.getPath(), "run", "-c", cfg.getPath());
            pb.environment().put("XRAY_LOCATION_ASSET",
                    (ip.length() > 0 && site.length() > 0 ? geo : new File(moddir, "bin")).getPath());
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
            reaper.schedule(() -> probeStop(handle), PROBE_TTL_MS, TimeUnit.MILLISECONDS);
            return new Result(0, handle, addr);
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            cfg.delete();
            return new Result(1, "", String.valueOf(e.getMessage()));
        }
    }

    @Override
    public Result probeObs(int slot, String configJson, int waitMs) {
        Result s = probeStart(slot, configJson);
        if (s.code != 0) return s;
        try {
            // obsprobe prints "<tag>\t<alive 0|1>\t<delay ms>" lines from the observatory
            return exec(waitMs + 5_000L, new File(moddir, "bin/xhuskydg_helper").getPath(), "obsprobe", s.err,
                    String.valueOf(waitMs), "proxy");
        } finally {
            probeStop(s.out);
        }
    }

    @Override
    public void probeStop(String handle) {
        Probe p = handle == null ? null : probes.remove(handle);
        if (p == null) return;
        p.proc.destroyForcibly();
        //noinspection ResultOfMethodCallIgnored
        p.cfg.delete();
    }

    @Override
    public boolean probeSocks(String addr) {
        for (Probe p : probes.values()) if (p.addr.equals(addr)) return true;
        return false;
    }

    @Override
    public Result proxy(String verb) {
        return exec(60_000, new File(moddir, "bin/xhuskydg_helper").getPath(), "proxy_control", verb);
    }

    @Override
    public Result traffic(String verbWithArgs) {
        // RemoteApi.buildTrafficLine already matched this against strict patterns; the applet takes the
        // verb and its arguments as separate arguments and validates them once more.
        List<String> argv = new ArrayList<>();
        argv.add(new File(moddir, "bin/xhuskydg_helper").getPath());
        argv.add("proxy_control");
        argv.addAll(Arrays.asList(verbWithArgs.split(" ")));
        return exec(30_000, argv.toArray(new String[0]));
    }

    @Override
    public String addrInfo() {
        Result r = exec(5_000, "/system/bin/ip", "-o", "addr", "show");
        return r.code == 0 ? r.out : "";
    }

    @Override
    public void onConfigChanged() {
        if (onConfigChanged != null) onConfigChanged.run();
    }

    /** Runs argv directly (no shell), stdin closed, output capped at 1 MB, killed after the timeout. */
    static Result exec(long timeoutMs, String... argv) {
        Process p = null;
        try {
            ProcessBuilder pb = new ProcessBuilder(Arrays.asList(argv));
            pb.redirectInput(ProcessBuilder.Redirect.from(new File("/dev/null")));
            p = pb.start();
            final Process proc = p;
            final ByteArrayOutputStream out = new ByteArrayOutputStream();
            final ByteArrayOutputStream err = new ByteArrayOutputStream();
            // Both pipes are drained on their own threads, so the timeout below really applies: reading stdout in
            // this thread blocked until EOF, and a helper that left a child holding the pipe open made the worker
            // (and with it the panel's request) wait forever.
            Thread to = new Thread(() -> drain(proc.getInputStream(), out), "mv-web-out");
            Thread te = new Thread(() -> drain(proc.getErrorStream(), err), "mv-web-err");
            to.setDaemon(true);
            te.setDaemon(true);
            to.start();
            te.start();
            if (!p.waitFor(timeoutMs, TimeUnit.MILLISECONDS)) {
                p.destroyForcibly();
                to.join(500);
                te.join(500);
                return new Result(124, out.toString("UTF-8"), "timed out");
            }
            to.join(1000);
            te.join(500);
            return new Result(p.exitValue(), out.toString("UTF-8"), err.toString("UTF-8"));
        } catch (IOException | InterruptedException e) {
            if (p != null) p.destroyForcibly();
            return new Result(127, "", String.valueOf(e.getMessage()));
        }
    }

    private static void drain(InputStream in, ByteArrayOutputStream to) {
        byte[] b = new byte[8192];
        try {
            for (int n; (n = in.read(b)) > 0; ) if (to.size() < (1 << 20)) to.write(b, 0, n);
        } catch (IOException ignored) {
        }
    }
}
