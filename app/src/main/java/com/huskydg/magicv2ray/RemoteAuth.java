package com.huskydg.magicv2ray;

import java.security.MessageDigest;
import java.security.SecureRandom;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;

/**
 * Login, sessions and brute-force protection of the remote WebUI.
 *
 * <ul>
 *   <li>A session is a random 256-bit token in an HttpOnly, SameSite=Strict cookie. It ends after
 *       {@link #IDLE_MS} without a request or {@link #MAX_AGE_MS} in all.</li>
 *   <li>Every session has its own CSRF token; all state-changing requests must send it in the
 *       {@code X-MV-CSRF} header (the cookie alone is not enough).</li>
 *   <li>Failed logins back off per client address (and, more loosely, for all clients together):
 *       5 failures lock that address for 30 s, doubling up to 15 minutes. A locked address is refused
 *       before the password is even hashed.</li>
 * </ul>
 */
final class RemoteAuth {
    static final long IDLE_MS = 30L * 60_000;
    static final long MAX_AGE_MS = 12L * 3_600_000;
    static final int MAX_SESSIONS = 16;
    private static final int FREE_FAILURES = 5;
    private static final long BASE_LOCK_MS = 30_000, MAX_LOCK_MS = 15L * 60_000;
    private static final int GLOBAL_FAILURES_PER_MIN = 60;

    static final class Session {
        final String token, csrf;
        final long created;
        volatile long lastSeen;

        Session(String token, String csrf, long now) {
            this.token = token;
            this.csrf = csrf;
            this.created = now;
            this.lastSeen = now;
        }
    }

    private static final class Fail {
        int count;
        long lockedUntil;
        long last;
    }

    private final SecureRandom rng = new SecureRandom();
    private final Map<String, Session> sessions = new HashMap<>();
    private final Map<String, Fail> fails = new HashMap<>();
    private long globalWindowStart, globalCount;

    private String token() {
        byte[] b = new byte[32];
        rng.nextBytes(b);
        StringBuilder sb = new StringBuilder(64);
        for (byte x : b) sb.append(Character.forDigit((x >> 4) & 15, 16)).append(Character.forDigit(x & 15, 16));
        return sb.toString();
    }

    /** Seconds the client has to wait, 0 = may try. */
    synchronized int retryAfter(String ip, long now) {
        Fail f = fails.get(ip);
        int w = f != null && f.lockedUntil > now ? (int) ((f.lockedUntil - now + 999) / 1000) : 0;
        if (now - globalWindowStart < 60_000 && globalCount >= GLOBAL_FAILURES_PER_MIN) {
            w = Math.max(w, (int) ((globalWindowStart + 60_000 - now + 999) / 1000));
        }
        return w;
    }

    synchronized void failed(String ip, long now) {
        if (now - globalWindowStart >= 60_000) {
            globalWindowStart = now;
            globalCount = 0;
        }
        globalCount++;
        Fail f = fails.get(ip);
        if (f == null) {
            if (fails.size() > 4096) prune(now);
            f = new Fail();
            fails.put(ip, f);
        }
        f.count++;
        f.last = now;
        if (f.count >= FREE_FAILURES) {
            int step = Math.min(f.count - FREE_FAILURES, 10);
            f.lockedUntil = now + Math.min(MAX_LOCK_MS, BASE_LOCK_MS << step);
        }
    }

    private void prune(long now) {
        for (Iterator<Fail> it = fails.values().iterator(); it.hasNext(); ) {
            Fail f = it.next();
            if (f.lockedUntil < now && now - f.last > 3_600_000) it.remove();
        }
        if (fails.size() > 4096) fails.clear();
    }

    synchronized Session login(String ip, long now) {
        fails.remove(ip);
        expire(now);
        if (sessions.size() >= MAX_SESSIONS) {          // the oldest one makes room
            Session old = null;
            for (Session s : sessions.values()) if (old == null || s.lastSeen < old.lastSeen) old = s;
            if (old != null) sessions.remove(old.token);
        }
        Session s = new Session(token(), token(), now);
        sessions.put(s.token, s);
        return s;
    }

    synchronized Session get(String token, long now) {
        if (token == null || token.length() != 64) return null;
        expire(now);
        Session s = sessions.get(token);
        if (s != null) s.lastSeen = now;
        return s;
    }

    synchronized void logout(String token) {
        if (token != null) sessions.remove(token);
    }

    /** Ends every session (credentials changed, or the server restarts). */
    synchronized void clear() {
        sessions.clear();
    }

    private void expire(long now) {
        for (Iterator<Session> it = sessions.values().iterator(); it.hasNext(); ) {
            Session s = it.next();
            if (now - s.lastSeen > IDLE_MS || now - s.created > MAX_AGE_MS) it.remove();
        }
    }

    static boolean constEq(String a, String b) {
        if (a == null || b == null) return false;
        return MessageDigest.isEqual(a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
    }
}
