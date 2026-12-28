package com.huskydg.magicv2ray;

import java.io.File;

/**
 * Root mode: the remote WebUI daemon. Started (and restarted) by the native service while
 * {@code <datadir>/webui_remote.json} says "enabled":
 *
 * <pre>
 *   CLASSPATH=&lt;moddir&gt;/app.apk app_process /system/bin --nice-name=mv2r_webui \
 *       com.huskydg.magicv2ray.RemoteWebMain &lt;moddir&gt; &lt;datadir&gt; &lt;rundir&gt;
 * </pre>
 *
 * It runs as root next to the service, serves the WebUI files from the APK on the configured address and port,
 * and answers the REST API of {@link RemoteApi} through {@link RemoteRootEngine}. Touches no other class of
 * the app: only the APK is on the class path, there is no Application.
 *
 * Exit codes: 0 = the configuration changed (the service starts it again with the new one), 2 = usage,
 * 3 = switched off or no credentials (the service does not start it again), 4 = cannot listen.
 */
public final class RemoteWebMain {
    private static final long POLL_MS = 2_000;

    private RemoteWebMain() {
    }

    public static void main(String[] args) throws Exception {
        if (args.length < 3) {
            System.err.println("usage: RemoteWebMain <moddir> <datadir> <rundir>");
            System.exit(2);
            return;
        }
        final File moddir = new File(args[0]), datadir = new File(args[1]), rundir = new File(args[2]);
        final File cfgFile = new File(datadir, RemoteConfig.FILE_NAME);
        final File apk = new File(moddir, "app.apk");
        HttpBridge.useCurl(new File(moddir, "bin/xhuskydg_helper"));
        RemoteConfig cfg = RemoteConfig.load(cfgFile);
        if (!cfg.isUsable()) {
            System.err.println("remote WebUI is off or has no credentials, not starting");
            System.exit(3);
            return;
        }
        RemoteWebServer server;
        try {
            server = new RemoteWebServer(cfg, new RemoteRootEngine(moddir, datadir, rundir, null), cfgFile,
                    new RemoteWebServer.ApkAssets(apk), m -> System.out.println(m));
            server.start();
        } catch (Exception e) {
            System.err.println("cannot start the remote WebUI: " + e);
            System.exit(4);
            return;
        }
        final long stamp = cfgFile.lastModified(), size = cfgFile.length();
        for (;;) {
            Thread.sleep(POLL_MS);
            // a changed file (new credentials, port, address, switched off) ends the process; the service restarts it
            if (cfgFile.lastModified() != stamp || cfgFile.length() != size || !cfgFile.isFile()) {
                server.stop();
                System.exit(0);
                return;
            }
        }
    }
}
