package com.huskydg.magicv2ray;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * Terms of use / disclaimer acceptance. Bump {@link #VERSION} whenever TERM.md changes in a way users
 * must re-accept; the app then shows the dialog again on the next launch.
 */
final class Terms {
    static final int VERSION = 1;
    static final String URL = "https://github.com/vincentng295/Magic_V2Ray/tree/alpha/TERM.md";
    private static final String FILE = "terms";
    private static final String K_VERSION = "accepted_version";

    private Terms() {}

    private static SharedPreferences sp(Context c) {
        Context app = c.getApplicationContext();
        return (app != null ? app : c).getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    static boolean accepted(Context c) {
        return sp(c).getInt(K_VERSION, 0) >= VERSION;
    }

    static void accept(Context c) {
        sp(c).edit().putInt(K_VERSION, VERSION).apply();
    }
}
