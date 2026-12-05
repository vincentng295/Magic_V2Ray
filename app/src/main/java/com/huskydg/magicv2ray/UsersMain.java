package com.huskydg.magicv2ray;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;

/**
 * Root mode, run through app_process as uid 0 (which passes every permission check, unlike the app's own uid:
 * MANAGE_USERS / INTERACT_ACROSS_USERS are signature permissions that cannot be granted to it):
 *
 *   CLASSPATH=/data/adb/modules/magic_v2ray/app.apk app_process /system/bin com.huskydg.magicv2ray.UsersMain
 *
 * Prints one JSON line with every Android user other than the owner (Xiaomi "Dual apps" = 999, Samsung Secure
 * Folder = 150, work profiles = 10+) and the apps installed there, with their labels:
 *
 *   {"users":[{"id":999,"name":"Second space","flags":4096}],
 *    "apps":[{"u":999,"p":"com.example","l":"Example","s":false,"uid":99910234}]}
 *
 * Used by the Exclude apps tab (excludeapps.js), which falls back to `pm list` when this prints nothing.
 */
public final class UsersMain {

    private UsersMain() {
    }

    @SuppressLint({"PrivateApi", "DiscouragedPrivateApi"})
    public static void main(String[] args) {
        int rc = 0;
        try {
            try {
                android.os.Looper.prepareMainLooper();
            } catch (IllegalStateException alreadyPrepared) {
                // fine
            }
            Class<?> at = Class.forName("android.app.ActivityThread");
            Object systemMain = at.getMethod("systemMain").invoke(null);
            Context ctx = (Context) at.getMethod("getSystemContext").invoke(systemMain);
            PackageManager pm = ctx.getPackageManager();

            Object um = ctx.getSystemService(Context.USER_SERVICE);
            List<?> infos = (List<?>) um.getClass().getMethod("getUsers").invoke(um);   // List<UserInfo>, hidden
            JSONArray users = new JSONArray(), apps = new JSONArray();
            for (Object ui : infos) {
                int id = intField(ui, "id");
                if (id == 0) continue;
                String name = strField(ui, "name");
                users.put(new JSONObject().put("id", id).put("name", name == null ? "" : name)
                        .put("flags", intField(ui, "flags")));
                for (ApplicationInfo ai : installedAsUser(pm, id)) {
                    String label;
                    try {
                        label = String.valueOf(ai.loadLabel(pm));
                    } catch (RuntimeException e) {
                        label = ai.packageName;
                    }
                    apps.put(new JSONObject().put("u", id).put("p", ai.packageName).put("l", label)
                            .put("s", (ai.flags & ApplicationInfo.FLAG_SYSTEM) != 0).put("uid", ai.uid));
                }
            }
            System.out.println(new JSONObject().put("users", users).put("apps", apps));
        } catch (Throwable t) {
            Throwable c = t;
            while (c.getCause() != null) c = c.getCause();
            System.out.println("error: " + c);
            rc = 1;
        }
        System.out.flush();
        System.exit(rc);
    }

    /** PackageManager.getInstalledApplicationsAsUser: hidden; its flags argument changed type in Android 13. */
    @SuppressWarnings("unchecked")
    private static List<ApplicationInfo> installedAsUser(PackageManager pm, int user) throws Exception {
        try {
            Method m = PackageManager.class.getMethod("getInstalledApplicationsAsUser", int.class, int.class);
            return (List<ApplicationInfo>) m.invoke(pm, 0, user);
        } catch (NoSuchMethodException old) {
            Class<?> flags = Class.forName("android.content.pm.PackageManager$ApplicationInfoFlags");
            Object f = flags.getMethod("of", long.class).invoke(null, 0L);
            Method m = PackageManager.class.getMethod("getInstalledApplicationsAsUser", flags, int.class);
            return (List<ApplicationInfo>) m.invoke(pm, f, user);
        }
    }

    private static int intField(Object o, String name) throws Exception {
        Field f = o.getClass().getField(name);
        return f.getInt(o);
    }

    private static String strField(Object o, String name) throws Exception {
        Object v = o.getClass().getField(name).get(o);
        return v == null ? null : v.toString();
    }
}
