package com.huskydg.magicv2ray;

import android.content.Context;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;

import org.json.JSONArray;

import java.io.BufferedReader;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Serves dynamic system DNS server lookups over an inherited stream socket/pipe
 * ({@code MV_DNS_SYSTEM_FD} in xray-core).
 *
 * <p>Used in two places:
 * <ul>
 *   <li>Non-root ({@link MagicVpnService}): opens an {@code AF_UNIX} {@code SOCK_STREAM} socketpair,
 *       passes one end to {@code xray} via {@code vpnrun} ({@code SCM_RIGHTS}), and runs the server
 *       loop on the other end.</li>
 *   <li>Root ({@link SystemDnsMain}): runs inside a persistent {@code app_process} daemon spawned by
 *       the native service ({@code sysdns.c}) and serves requests over stdin/stdout.</li>
 * </ul>
 *
 * <p>Line protocol (ASCII):
 * <pre>
 *   request : get SEQ
 *   reply   : SEQ IP1,IP2,...   (empty after SEQ when no usable DNS servers exist)
 *           | SEQ err MESSAGE
 * </pre>
 */
final class SystemDnsServer {

    private final Context ctx;
    private final FileDescriptor parentFd;
    private final FileDescriptor childFd;
    private final Thread thread;
    private boolean parentClosed;
    private boolean childClosed;

    SystemDnsServer(Context ctx) throws IOException {
        this.ctx = ctx.getApplicationContext();
        this.parentFd = new FileDescriptor();
        this.childFd = new FileDescriptor();
        try {
            Os.socketpair(OsConstants.AF_UNIX, OsConstants.SOCK_STREAM, 0, parentFd, childFd);
        } catch (ErrnoException e) {
            throw new IOException("socketpair for system DNS failed: " + e.getMessage(), e);
        }
        this.thread = new Thread(this::runLoop, "mv-dns-sys");
        this.thread.setDaemon(true);
        this.thread.start();
    }

    FileDescriptor childFd() {
        return childFd;
    }

    synchronized void closeChildFd() {
        if (childClosed) return;
        childClosed = true;
        try {
            Os.close(childFd);
        } catch (ErrnoException ignored) {
        }
    }

    private synchronized void closeParentFd() {
        if (parentClosed) return;
        parentClosed = true;
        try {
            Os.close(parentFd);
        } catch (ErrnoException ignored) {
        }
    }

    private void runLoop() {
        try {
            serveStream(ctx, new FileInputStream(parentFd), new FileOutputStream(parentFd));
        } catch (IOException ignored) {
        } finally {
            closeParentFd();
        }
    }

    void close() {
        closeChildFd();
        try {
            Os.shutdown(parentFd, OsConstants.SHUT_RDWR);
        } catch (ErrnoException ignored) {
        }
        try {
            thread.join(250);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        closeParentFd();
    }

    static void serveStream(Context ctx, InputStream in, OutputStream out) throws IOException {
        BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.US_ASCII), 256);
        String line;
        while ((line = reader.readLine()) != null) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) continue;
            if ("quit".equalsIgnoreCase(trimmed)) break;

            String seq = parseSeq(trimmed);
            String reply;
            try {
                JSONArray dns = NetInfo.systemDnsServers(ctx);
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < dns.length(); i++) {
                    String ip = dns.optString(i, "").trim();
                    if (ip.isEmpty()) continue;
                    if (sb.length() > 0) sb.append(',');
                    sb.append(ip);
                }
                reply = seq + " " + sb;
            } catch (Throwable t) {
                reply = seq + " err " + t.getClass().getSimpleName();
            }
            out.write((reply + "\n").getBytes(StandardCharsets.US_ASCII));
            out.flush();
        }
    }

    private static String parseSeq(String req) {
        if (req.regionMatches(true, 0, "get", 0, 3)) {
            String rest = req.substring(3).trim();
            int sp = rest.indexOf(' ');
            String tok = sp >= 0 ? rest.substring(0, sp) : rest;
            return tok.isEmpty() ? "0" : tok;
        }
        int sp = req.indexOf(' ');
        String tok = sp >= 0 ? req.substring(0, sp) : req;
        return tok.isEmpty() ? "0" : tok;
    }
}
