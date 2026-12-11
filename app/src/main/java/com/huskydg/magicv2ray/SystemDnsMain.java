package com.huskydg.magicv2ray;

import android.content.Context;

import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Root mode: persistent {@code app_process} helper started by the native service daemon
 * ({@code native/jni/service/sysdns.c}) to answer dynamic {@code localdns} requests over stdin/stdout:
 *
 * <pre>
 *   CLASSPATH=&lt;moddir&gt;/app.apk app_process /system/bin --nice-name=mv2r_sysdns \
 *       com.huskydg.magicv2ray.SystemDnsMain
 * </pre>
 */
public final class SystemDnsMain {

    private SystemDnsMain() {
    }

    public static void main(String[] args) {
        // Reserve fd 0/1 strictly for the line protocol; redirect System.out so framework logs cannot leak into it.
        InputStream in = new FileInputStream(FileDescriptor.in);
        OutputStream out = new FileOutputStream(FileDescriptor.out);
        System.setOut(System.err);
        try {
            Context ctx = DnsRefreshMain.systemContext();
            SystemDnsServer.serveStream(ctx, in, out);
        } catch (Throwable t) {
            Throwable c = t;
            while (c.getCause() != null) c = c.getCause();
            System.err.println("SystemDnsMain error: " + c);
            System.exit(1);
            return;
        }
        System.exit(0);
    }
}
