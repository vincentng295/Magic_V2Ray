package com.huskydg.magicv2ray;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.provider.Settings;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * Android's "Always-on VPN" for the VpnService engine. The switch itself belongs to the system
 * (Settings > Network > VPN > gear icon next to Magic V2Ray); the app only has to answer when the
 * system starts {@link MagicVpnService} by itself (see its onStartCommand) and to show the state.
 */
final class AlwaysOn {
    private AlwaysOn() {
    }

    /** {"known","alwaysOn","lockdown"}. A running service knows for sure (API 29+); otherwise the system settings are read. */
    static JSONObject state(Context c) {
        boolean known = false, on = false, lock = false;
        MagicVpnService s = VpnController.svc;
        if (s != null && Build.VERSION.SDK_INT >= 29) {
            try {
                on = s.isAlwaysOn();
                lock = on && s.isLockdownEnabled();
                known = true;
            } catch (RuntimeException ignored) {
            }
        }
        if (!known) {
            try {
                ContentResolver cr = c.getContentResolver();
                String pkg = Settings.Secure.getString(cr, "always_on_vpn_app");
                on = c.getPackageName().equals(pkg);
                lock = on && Settings.Secure.getInt(cr, "always_on_vpn_lockdown", 0) == 1;
                known = true;
            } catch (RuntimeException ignored) {    // not readable on this Android version / ROM
            }
        }
        JSONObject o = new JSONObject();
        try {
            o.put("known", known).put("alwaysOn", on).put("lockdown", lock);
        } catch (JSONException ignored) {
        }
        return o;
    }

    static void openSettings(Activity a) {
        try {
            a.startActivity(new Intent(Settings.ACTION_VPN_SETTINGS));
        } catch (RuntimeException e) {
            try {
                a.startActivity(new Intent(Settings.ACTION_WIRELESS_SETTINGS));
            } catch (RuntimeException ignored) {
            }
        }
    }
}
