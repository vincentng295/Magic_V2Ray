package com.huskydg.magicv2ray;

import android.annotation.SuppressLint;
import android.content.Context;

import java.io.File;

/**
 * Root mode: started by the service daemon when the network changed.
 *
 *   CLASSPATH=/data/app/.../base.apk app_process /system/bin --nice-name=mv2r_dnsrefresh \
 *       com.huskydg.magicv2ray.DnsRefreshMain <config.v2.json> <xhuskydg_helper>
 *
 * Rewrites the network-dependent part of the config (see {@link DnsRefresh}) and prints one line on stdout:
 * "changed", "unchanged" or "skipped: ...". The daemon restarts xray only on "changed". Touches no other class
 * of the app: only the APK is on the class path, there is no Application.
 */
public final class DnsRefreshMain {

    private DnsRefreshMain() {
    }

    @SuppressLint({"PrivateApi", "DiscouragedPrivateApi"})
    public static void main(String[] args) {
        if (args.length < 2) {
            System.out.println("error: usage: DnsRefreshMain <config> <helper>");
            System.exit(2);
            return;
        }
        int rc = 0;
        try {
            // ActivityThread.systemMain() creates Handlers: the main thread of a bare app_process has no Looper yet
            try {
                android.os.Looper.prepareMainLooper();
            } catch (IllegalStateException alreadyPrepared) {
                // fine
            }
            Class<?> at = Class.forName("android.app.ActivityThread");
            Object systemMain = at.getMethod("systemMain").invoke(null);
            Context ctx = (Context) at.getMethod("getSystemContext").invoke(systemMain);
            System.out.println(DnsRefresh.refresh(ctx, new File(args[0]), new File(args[1])));
        } catch (Throwable t) {
            Throwable c = t;
            while (c.getCause() != null) c = c.getCause();
            System.out.println("error: " + c);
            rc = 1;
        }
        System.out.flush();
        System.exit(rc);
    }
}
