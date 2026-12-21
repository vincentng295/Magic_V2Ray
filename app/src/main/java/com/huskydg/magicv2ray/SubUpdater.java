package com.huskydg.magicv2ray;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.Base64;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;

/**
 * Non-root twin of native/jni/service/subupdate.c: one round of the subscription auto-update.
 *   in : autocheck_sublist.txt   "<url>#<category>" per line (written by the WebUI)
 *   out: pending_sublist.txt     "<category>:<base64 of the node uris>" per line (imported by the WebUI)
 * The sublist_cache/<md5 of the entry>.{sum,line,dirty} files are the same as in root mode.
 * Plain Java (no Android classes) so it can be tested on the host.
 */
final class SubUpdater {

    /** The subscription body, or null when it cannot be downloaded. */
    interface Fetcher {
        String fetch(String url);
    }

    private static final long MAX_LIST = 1L << 20;
    private static final Pattern URI_LINE = Pattern.compile("^[A-Za-z0-9+.-]{2,16}://.*");

    private SubUpdater() {
    }

    static synchronized void updateAll(File data, Fetcher fetcher, BooleanSupplier stopped) throws IOException {
        File list = new File(data, "autocheck_sublist.txt");
        if (!list.isFile() || list.length() == 0 || list.length() > MAX_LIST) return;
        File cache = new File(data, "sublist_cache");
        if (!cache.isDirectory() && !cache.mkdirs()) throw new IOException("cannot create " + cache);
        File pending = new File(data, "pending_sublist.txt");
        // No pending file => the WebUI took the previous one, nothing is waiting any more.
        if (!pending.exists()) {
            for (File f : dirty(cache)) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }

        for (String entry : read(list).split("\n")) {
            if (stopped.getAsBoolean()) break;
            while (entry.endsWith("\r")) entry = entry.substring(0, entry.length() - 1);
            int hash = entry.lastIndexOf('#');
            if (entry.startsWith("#") || hash < 0) continue;
            String url = entry.substring(0, hash), cat = entry.substring(hash + 1);
            if (!url.startsWith("http") || cat.isEmpty() || cat.indexOf(':') >= 0) continue;

            String body = fetcher.fetch(url);
            if (body == null) continue;
            String uris = nodes(body);
            if (uris.isEmpty()) continue;

            String key = md5(entry), sum = md5(uris);
            File sumFile = new File(cache, key + ".sum");
            if (sumFile.isFile() && sum.equals(read(sumFile))) continue;     // unchanged since the last push
            write(new File(cache, key + ".line"),
                    cat + ":" + Base64.getEncoder().encodeToString(uris.getBytes(StandardCharsets.UTF_8)) + "\n");
            write(sumFile, sum);
            write(new File(cache, key + ".dirty"), "");
        }

        // Rebuild pending from every dirty entry (also the ones the WebUI has not taken yet).
        File[] dirty = dirty(cache);
        if (dirty.length == 0) return;
        StringBuilder out = new StringBuilder();
        for (File d : dirty) {
            File line = new File(cache, d.getName().replace(".dirty", ".line"));
            if (line.isFile()) out.append(read(line));
        }
        File tmp = new File(data, ".sublist.tmp.pending");
        write(tmp, out.toString());
        if (!tmp.renameTo(pending)) throw new IOException("cannot write " + pending);   // atomic
    }

    /** The node uris of a subscription body (plain or base64), one per line; empty when there is none. */
    static String nodes(String body) {
        String text = body;
        int scheme = body.indexOf("://");
        if (scheme < 0 || scheme >= 512) {
            StringBuilder b = new StringBuilder();
            for (int i = 0; i < body.length(); i++) {
                char c = body.charAt(i);
                if (c == '=') break;
                if (c == '_') c = '/';
                if (c == '-') c = '+';
                if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
                        || c == '+' || c == '/') b.append(c);
            }
            if (b.length() % 4 == 1) b.setLength(b.length() - 1);
            text = new String(Base64.getDecoder().decode(b.toString()), StandardCharsets.UTF_8);
        }
        StringBuilder res = new StringBuilder();
        for (String line : text.replace("\r", "").split("\n")) {
            if (URI_LINE.matcher(line).matches()) res.append(line).append('\n');
        }
        return res.toString();
    }

    private static File[] dirty(File cache) {
        File[] f = cache.listFiles((d, n) -> n.endsWith(".dirty"));
        if (f == null) return new File[0];
        Arrays.sort(f);
        return f;
    }

    private static String read(File f) throws IOException {
        return new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
    }

    private static void write(File f, String s) throws IOException {
        try (OutputStream o = new FileOutputStream(f)) {
            o.write(s.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static String md5(String s) {
        try {
            StringBuilder h = new StringBuilder();
            for (byte b : MessageDigest.getInstance("MD5").digest(s.getBytes(StandardCharsets.UTF_8))) {
                h.append(String.format("%02x", b & 0xff));
            }
            return h.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
