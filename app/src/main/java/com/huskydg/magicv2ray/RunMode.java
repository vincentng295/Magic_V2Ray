package com.huskydg.magicv2ray;

import android.content.Context;
import android.content.SharedPreferences;

/** Which engine the app drives: the root service (iptables / netlink), a VpnService, or a local proxy only. */
final class RunMode {
    static final String ROOT = "root";
    static final String NONROOT = "nonroot";
    /** No root and no VPN: xray only serves a local SOCKS5 / HTTP proxy. */
    static final String PROXY = "proxy";
    private static final String PREFS = "run_mode";

    private RunMode() {
    }

    /** Null until the first setup decided (root available -> root, otherwise the user's choice). */
    static String get(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("mode", null);
    }

    static void set(Context c, String mode) {
        SharedPreferences.Editor e = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit();
        e.putString("mode", mode).apply();
    }

    /** No root engine: the app hosts xray itself (VpnService or proxy-only), with app-private paths. */
    static boolean isNonRoot(Context c) {
        String m = get(c);
        return NONROOT.equals(m) || PROXY.equals(m);
    }

    static boolean isProxyOnly(Context c) {
        return PROXY.equals(get(c));
    }
}
