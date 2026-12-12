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

    private final RemoteProbes probes;

    RemoteRootEngine(File moddir, File datadir, File rundir, Runnable onConfigChanged) {
        this.moddir = moddir;
        this.datadir = datadir;
        this.rundir = rundir;
        this.onConfigChanged = onConfigChanged;
        File geo = new File(datadir, "location_assets");
        this.probes = new RemoteProbes(new File(moddir, "bin/xray"), new File(moddir, "bin/xhuskydg_helper"),
                new File(rundir, "nodetest"), () -> {
            File ip = new File(geo, "geoip.dat"), site = new File(geo, "geosite.dat");
            return ip.length() > 0 && site.length() > 0 ? geo : new File(moddir, "bin");
        });
        // this daemon is uid 0, which the tun rules capture: without this a probe goes through the running proxy
        this.probes.runAsXrayUid = true;
    }

    @Override public String mode() { return "root"; }
    @Override public File moddir() { return moddir; }
    @Override public File datadir() { return datadir; }
    @Override public File rundir() { return rundir; }
    @Override public String socksLoopback() { return "127.17.1.3:808"; }

    @Override
    public Result resolve(String host) {
        File helper = new File(moddir, "bin/xhuskydg_helper");
        Object r = RemoteReflect.call("DnsRefresh", "resolveForTcping", new Class<?>[]{File.class, String.class}, helper, host);
        String ips = r instanceof String ? (String) r : "";
        return new Result(ips.isEmpty() ? 1 : 0, ips, "");
    }

    @Override
    public Result tcping(String hosts, int port, int timeoutMs) {
        // The helper marks its socket with the FWMARK of xray's own outbound sockets, so the probe leaves through the
        // real interface and does not measure the tunnel. Arguments are already validated; there is no shell.
        // The applet takes IP literals only (it never resolves), so node domains are resolved first through the
        // system DNS (DnsRefresh needs the Android framework: called by name). Resolution is outside the timing.
        File helper = new File(moddir, "bin/xhuskydg_helper");
        Object resolved = RemoteReflect.call("DnsRefresh", "resolveForTcping", new Class<?>[]{File.class, String.class},
                helper, hosts);
        String ips = resolved instanceof String ? (String) resolved : hosts;
        if (ips.isEmpty()) return new Result(1, "-1", "cannot resolve " + hosts);
        Result r = exec(timeoutMs + 4_000L, helper.getPath(), "tcping", ips,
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
    public Result probeStart(int slot, String configJson) {
        return probes.start(slot, configJson);
    }

    @Override
    public Result probeObs(int slot, String configJson, int waitMs) {
        return probes.obs(slot, configJson, waitMs);
    }

    @Override
    public void probeStop(String handle) {
        probes.stop(handle);
    }

    @Override
    public boolean probeSocks(String addr) {
        return probes.hasSocks(addr);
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
    public Result xrayLog(int lines) {
        return exec(10_000, new File(moddir, "bin/xhuskydg_helper").getPath(), "proxy_control", "log_read", String.valueOf(lines));
    }

    @Override
    public Result xrayLogClear() {
        return proxy("log_flush");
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
