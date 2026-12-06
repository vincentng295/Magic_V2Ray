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

    RemoteRootEngine(File moddir, File datadir, File rundir, Runnable onConfigChanged) {
        this.moddir = moddir;
        this.datadir = datadir;
        this.rundir = rundir;
        this.onConfigChanged = onConfigChanged;
    }

    @Override public String mode() { return "root"; }
    @Override public File moddir() { return moddir; }
    @Override public File datadir() { return datadir; }
    @Override public File rundir() { return rundir; }
    @Override public String socksLoopback() { return "127.17.1.3:808"; }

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
            final ByteArrayOutputStream err = new ByteArrayOutputStream();
            Thread t = new Thread(() -> drain(proc.getErrorStream(), err), "mv-web-err");
            t.setDaemon(true);
            t.start();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            drain(p.getInputStream(), out);
            if (!p.waitFor(timeoutMs, TimeUnit.MILLISECONDS)) {
                p.destroyForcibly();
                return new Result(124, out.toString("UTF-8"), "timed out");
            }
            t.join(500);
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
