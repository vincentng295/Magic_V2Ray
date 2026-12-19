package com.huskydg.magicv2ray;

import android.content.Context;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.Socket;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Lets the app's own downloads (update check, APK download) use the engine's loopback SOCKS5 inbound while the
 * proxy is running. The app is excluded from the proxy (root: Exclude Apps / non-root: disallowed application),
 * so without this its traffic would always leave directly.
 *
 * "Running" is decided by trying to connect to the inbound: nothing listens there while the engine is stopped, so
 * the connect is refused at once and the caller goes direct. The host name is passed to the proxy unresolved
 * (okhttp does that for a SOCKS proxy), so DNS is done by the engine too.
 */
final class LocalProxy {
    private static final String ROOT_ENDPOINT = "127.17.1.3:808";
    private static final Pattern ENDPOINT = Pattern.compile("^(127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}):(\\d{1,5})$");
    private static final int PROBE_TIMEOUT_MS = 500;

    private LocalProxy() {
    }

    /** The SOCKS proxy when the engine's inbound accepts a connection right now, else {@link Proxy#NO_PROXY}. */
    static Proxy detect(Context c) {
        try {
            String spec = RunMode.isNonRoot(c) ? NonRootEnv.socksLoopback(c) : ROOT_ENDPOINT;
            Matcher m = ENDPOINT.matcher(spec == null ? "" : spec.trim());
            if (!m.matches()) return Proxy.NO_PROXY;
            int port = Integer.parseInt(m.group(2));
            if (port < 1 || port > 65535) return Proxy.NO_PROXY;
            InetSocketAddress addr = new InetSocketAddress(m.group(1), port);
            try (Socket s = new Socket()) {
                s.connect(addr, PROBE_TIMEOUT_MS);
            }
            return new Proxy(Proxy.Type.SOCKS, addr);
        } catch (IOException | RuntimeException e) {
            return Proxy.NO_PROXY;
        }
    }

    /** Tried in this order: through the proxy when it is up, and always directly as the last resort. */
    static Proxy[] order(Context c) {
        Proxy p = detect(c);
        return p == Proxy.NO_PROXY ? new Proxy[]{Proxy.NO_PROXY} : new Proxy[]{p, Proxy.NO_PROXY};
    }
}
