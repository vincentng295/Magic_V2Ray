package com.huskydg.magicv2ray;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.Map;
import java.util.regex.Pattern;

import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;

/**
 * Settings of the remote WebUI ("Expose WebUI"), kept in {@code <datadir>/webui_remote.json}:
 * <pre>{"enabled":true,"bind":"0.0.0.0,::","port":8080,"user":"admin","salt":"..","hash":"..","iter":150000}</pre>
 * The password is never stored, only a PBKDF2-HMAC-SHA256 hash. A configuration without a user name and
 * a password hash is never {@link #isUsable usable}: the server refuses to start, so the WebUI cannot be
 * exposed without credentials. No Android dependency (runs in the root daemon as well).
 */
final class RemoteConfig {
    static final String FILE_NAME = "webui_remote.json";
    static final int ITER = 150_000;
    static final int MIN_PASSWORD = 8;
    static final int MAX_PASSWORD = 128;
    static final int DEFAULT_PORT = 8080;
    private static final Pattern USER_RE = Pattern.compile("^[A-Za-z0-9._-]{3,32}$");
    private static final Pattern BIND4_RE = Pattern.compile("^(?:[0-9]{1,3}\\.){3}[0-9]{1,3}$");
    /** An IPv6 literal such as "::" or "fe80::1" (checked again by {@link #isIpv6Literal}). */
    private static final Pattern BIND6_RE = Pattern.compile("^[0-9A-Fa-f:]{2,39}$");
    static final String DEFAULT_BIND = "0.0.0.0,::";
    private static final SecureRandom RNG = new SecureRandom();

    boolean enabled;
    String bind = DEFAULT_BIND;
    int port = DEFAULT_PORT;
    String user = "";
    String salt = "";
    String hash = "";
    int iter = ITER;

    boolean hasCredentials() {
        return USER_RE.matcher(user).matches() && !salt.isEmpty() && !hash.isEmpty() && iter >= 10_000;
    }

    /** What the server needs to start: switched on, a valid address and port, credentials set. */
    boolean isUsable() {
        return enabled && hasCredentials() && validBind(bind) && port >= 1 && port <= 65535;
    }

    /** A comma separated list of listen addresses: IPv4 ("0.0.0.0") and / or IPv6 ("::") literals, at most 4. */
    static boolean validBind(String b) {
        String[] l = bindList(b);
        if (l.length == 0 || l.length > 4) return false;
        for (String a : l) if (!validAddress(a)) return false;
        return true;
    }

    /** The trimmed, non-empty entries of {@code b}. */
    static String[] bindList(String b) {
        if (b == null) return new String[0];
        java.util.List<String> out = new java.util.ArrayList<>();
        for (String a : b.split(",")) {
            a = a.trim();
            if (!a.isEmpty()) out.add(a);
        }
        return out.toArray(new String[0]);
    }

    static boolean validAddress(String a) {
        if (a == null) return false;
        if (BIND4_RE.matcher(a).matches()) {
            for (String o : a.split("\\.")) if (Integer.parseInt(o) > 255) return false;
            return true;
        }
        return isIpv6Literal(a);
    }

    static boolean isIpv6Literal(String a) {
        if (a == null || a.indexOf(':') < 0 || !BIND6_RE.matcher(a).matches()) return false;
        try {
            // only hex digits and colons get here, so this never does a DNS lookup
            return java.net.InetAddress.getByName(a) instanceof java.net.Inet6Address;
        } catch (java.net.UnknownHostException e) {
            return false;
        }
    }

    static String checkUser(String u) {
        return u != null && USER_RE.matcher(u).matches() ? null : "user: 3-32 characters of A-Z a-z 0-9 . _ -";
    }

    static String checkPassword(String p) {
        if (p == null || p.length() < MIN_PASSWORD) return "password: at least " + MIN_PASSWORD + " characters";
        if (p.length() > MAX_PASSWORD) return "password: at most " + MAX_PASSWORD + " characters";
        return null;
    }

    /** Replaces the credentials (new random salt). Returns an error text or null. */
    String setCredentials(String u, String password) {
        String e = checkUser(u);
        if (e == null) e = checkPassword(password);
        if (e != null) return e;
        byte[] saltB = new byte[16];
        RNG.nextBytes(saltB);
        try {
            byte[] h = pbkdf2(password, saltB, ITER);
            Base64.Encoder b64 = Base64.getEncoder();
            user = u;
            salt = b64.encodeToString(saltB);
            hash = b64.encodeToString(h);
            iter = ITER;
            return null;
        } catch (GeneralSecurityException ex) {
            return "cannot hash the password: " + ex.getMessage();
        }
    }

    /** Constant-time check; does the same work for an unknown user name, so timing does not tell them apart. */
    boolean verify(String u, String password) {
        if (!hasCredentials() || password == null || password.length() > MAX_PASSWORD) return false;
        try {
            byte[] want = Base64.getDecoder().decode(hash);
            byte[] got = pbkdf2(password, Base64.getDecoder().decode(salt), iter);
            boolean passOk = MessageDigest.isEqual(want, got);
            boolean userOk = MessageDigest.isEqual(user.getBytes(StandardCharsets.UTF_8),
                    (u == null ? "" : u).getBytes(StandardCharsets.UTF_8));
            return passOk & userOk;
        } catch (GeneralSecurityException | IllegalArgumentException e) {
            return false;
        }
    }

    private static byte[] pbkdf2(String password, byte[] salt, int iter) throws GeneralSecurityException {
        PBEKeySpec spec = new PBEKeySpec(password.toCharArray(), salt, iter, 256);
        try {
            return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).getEncoded();
        } finally {
            spec.clearPassword();
        }
    }

    // ----------------------------------------------------------------- persistence

    static RemoteConfig load(File f) {
        try {
            if (!f.isFile() || f.length() > 16 * 1024) return new RemoteConfig();
            return fromJson(new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8));
        } catch (IOException | RuntimeException e) {
            return new RemoteConfig();                  // unreadable: stays switched off
        }
    }

    /** Never throws; anything unreadable gives a switched-off configuration. */
    static RemoteConfig fromJson(String text) {
        RemoteConfig c = new RemoteConfig();
        try {
            Map<String, Object> m = MiniJson.parseObject(text);
            c.enabled = Boolean.TRUE.equals(m.get("enabled"));
            if (m.get("bind") instanceof String && validBind((String) m.get("bind"))) c.bind = (String) m.get("bind");
            if (m.get("port") instanceof Number) c.port = ((Number) m.get("port")).intValue();
            if (m.get("user") instanceof String) c.user = (String) m.get("user");
            if (m.get("salt") instanceof String) c.salt = (String) m.get("salt");
            if (m.get("hash") instanceof String) c.hash = (String) m.get("hash");
            if (m.get("iter") instanceof Number) c.iter = ((Number) m.get("iter")).intValue();
        } catch (MiniJson.ParseException | RuntimeException e) {
            return new RemoteConfig();
        }
        return c;
    }

    String toJson() {
        return MiniJson.write(MiniJson.obj("enabled", enabled, "bind", bind, "port", (long) port,
                "user", user, "salt", salt, "hash", hash, "iter", (long) iter));
    }

    /** Public view for the settings screen: everything except salt and hash. */
    Map<String, Object> publicView() {
        return MiniJson.obj("enabled", enabled, "bind", bind, "port", (long) port, "user", user,
                "hasPassword", hasCredentials());
    }

    /** Atomic (temp file + rename) and owner-only (0600). */
    void save(File f) throws IOException {
        File tmp = new File(f.getPath() + ".tmp");
        try (FileOutputStream o = new FileOutputStream(tmp)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.setReadable(false, false);
            tmp.setReadable(true, true);
            tmp.setWritable(true, true);
            o.write(toJson().getBytes(StandardCharsets.UTF_8));
            o.getFD().sync();
        }
        Files.move(tmp.toPath(), f.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                java.nio.file.StandardCopyOption.ATOMIC_MOVE);
    }
}
