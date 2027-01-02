package com.huskydg.magicv2ray;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import java.io.File;

/**
 * Non-root mode: serves the remote WebUI from inside the app ("non-root mode just opens the port"). A foreground
 * service so the system keeps the process while the port is open. Root mode does not use this class: there the
 * native service keeps {@link RemoteWebMain} running (see native/jni/service/webui.c).
 *
 * The server only starts for a switched-on configuration with credentials ({@link RemoteConfig#isUsable}).
 * Non-root apps cannot bind ports below 1024: the error is kept in {@link #lastError} for the settings screen.
 */
public final class RemoteWebService extends Service {
    private static final String CHANNEL = "mv_remote_webui";
    private static final int NOTIF_ID = 7312;

    static volatile RemoteWebServer server;
    static volatile String lastError = "";
    private static final Object LOCK = new Object();

    static boolean isListening() {
        return server != null;
    }

    /** Starts or stops the service to match the saved configuration. Cheap; safe to call often. */
    static void ensure(Context c) {
        Context app = c.getApplicationContext();
        if (!RunMode.isNonRoot(app)) return;
        RemoteConfig cfg = RemoteConfig.load(new File(NonRootEnv.datadir(app), RemoteConfig.FILE_NAME));
        Intent i = new Intent(app, RemoteWebService.class);
        if (cfg.isUsable()) {
            try {
                if (Build.VERSION.SDK_INT >= 26) app.startForegroundService(i);
                else app.startService(i);
            } catch (RuntimeException e) {
                lastError = "cannot start the service: " + e.getMessage();   // e.g. started from the background
            }
        } else {
            app.stopService(i);
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        HttpBridge.useCurl(this);
        ensureChannel(this);
        Notification.Builder nb = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        Notification n = nb.setContentTitle(getString(R.string.app_name))
                .setContentText(getString(R.string.remote_webui_notif))
                .setSmallIcon(R.drawable.ic_tile)
                .setOngoing(true)
                .build();
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        else startForeground(NOTIF_ID, n);

        final Context app = getApplicationContext();
        new Thread(() -> restartServer(app), "mv-web-start").start();
        return START_STICKY;
    }

    private void restartServer(Context app) {
        synchronized (LOCK) {
            stopServer();
            File dir = NonRootEnv.datadir(app);
            File cfgFile = new File(dir, RemoteConfig.FILE_NAME);
            RemoteConfig cfg = RemoteConfig.load(cfgFile);
            if (!cfg.isUsable()) {
                lastError = "";
                stopSelf();
                return;
            }
            try {
                RemoteWebServer s = new RemoteWebServer(cfg, new AppEngine(app, this::onConfigChanged), cfgFile,
                        new RemoteWebServer.ApkAssets(new File(app.getApplicationInfo().sourceDir)), null);
                s.start();
                server = s;
                lastError = "";
            } catch (Exception e) {
                lastError = e.getMessage() == null ? e.toString() : e.getMessage();
            }
        }
    }

    /** The credentials were changed through the API: the running server holds the new ones already; nothing to do. */
    private void onConfigChanged() {
    }

    private static void stopServer() {
        RemoteWebServer s = server;
        server = null;
        if (s != null) s.stop();
    }

    @Override
    public void onDestroy() {
        synchronized (LOCK) {
            stopServer();
        }
        super.onDestroy();
    }

    private static void ensureChannel(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        c.getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel(CHANNEL, c.getString(R.string.remote_webui_channel), NotificationManager.IMPORTANCE_LOW));
    }

    /** Non-root engine: the VpnService instead of the native service, files in the app's own data directory. */
    static final class AppEngine implements RemoteEngine {
        private final Context ctx;
        private final Runnable onChanged;

        private final RemoteProbes probes;

        AppEngine(Context ctx, Runnable onChanged) {
            this.ctx = ctx;
            this.onChanged = onChanged;
            RemotePackages.setContext(ctx);
            // node tests: an xray of its own as the app (outside the VPN), as the in-app WebUI's probe script ran it
            this.probes = new RemoteProbes(NonRootEnv.bin(ctx, "xray"), NonRootEnv.bin(ctx, "xhuskydg_helper"),
                    new File(ctx.getFilesDir(), "run/nodetest"), () -> NonRootEnv.runtimeAssets(ctx));
        }

        @Override public Result probeStart(int slot, String configJson) { return probes.start(slot, configJson); }
        @Override public Result probeObs(int slot, String configJson, int waitMs) { return probes.obs(slot, configJson, waitMs); }
        @Override public void probeStop(String handle) { probes.stop(handle); }
        @Override public boolean probeSocks(String addr) { return probes.hasSocks(addr); }

        @Override
        public byte[] exportLogs(String webFilesJson) {
            try {
                // the process may have been started by this service alone
                RootShell.setNonRoot(true);
                RootShell.init(ctx);
                return LogExporter.buildForRemote(ctx, webFilesJson);
            } catch (java.io.IOException | RuntimeException e) {
                android.util.Log.w("RemoteWebService", "cannot export the logs", e);
                return null;
            }
        }

        @Override public String mode() { return "nonroot"; }
        @Override public File moddir() { return NonRootEnv.moddir(ctx); }
        @Override public File datadir() { return NonRootEnv.datadir(ctx); }
        @Override public File rundir() { return null; }
        @Override public String socksLoopback() { return NonRootEnv.socksLoopback(ctx); }

        @Override
        public Result proxy(String verb) {
            // host = null: nothing can be shown on a screen; a missing VPN permission comes back as an error text
            RootShell.Result r = VpnController.handle(ctx, null, verb);
            return new Result(r.code, r.out, r.err);
        }

        @Override
        public Result traffic(String verbWithArgs) {
            return new Result(501, "", "Traffic Monitor needs root mode");
        }

        @Override
        public String addrInfo() {
            return "";
        }

        @Override
        public void onConfigChanged() {
            if (onChanged != null) onChanged.run();
        }
    }
}
