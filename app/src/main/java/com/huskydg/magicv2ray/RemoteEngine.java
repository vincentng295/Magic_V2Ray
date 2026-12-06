package com.huskydg.magicv2ray;

import java.io.File;

/**
 * What the remote API may ask of the device. Two implementations: {@link RemoteRootEngine} (root daemon,
 * talks to the native service) and the app's own one for non-root mode (drives the VpnService). Nothing here
 * takes a shell command: every operation is a fixed verb or a fixed file, so the API cannot be used to run
 * anything else.
 */
interface RemoteEngine {
    final class Result {
        final int code;
        final String out, err;

        Result(int code, String out, String err) {
            this.code = code;
            this.out = out == null ? "" : out;
            this.err = err == null ? "" : err;
        }
    }

    /** "root" or "nonroot". */
    String mode();

    File moddir();

    File datadir();

    /** Runtime directory of the native service ({@code <stub>/run}); null in non-root mode. */
    File rundir();

    /** One of {@link RemoteApi#PROXY_VERBS}; the caller has already checked the name. */
    Result proxy(String verb);

    /** One of the fixed traffic-monitor verbs with at most two MAC / number arguments, already validated. */
    Result traffic(String verbWithArgs);

    /** {@code ip -o addr show} style dump of the underlying network, or "" when not available. */
    String addrInfo();

    /** "127.x.y.z:port" of the engine's SOCKS5 test inbound. */
    String socksLoopback();

    /** Called after the credentials or the listen address changed from the API. */
    default void onConfigChanged() {
    }
}
