package com.huskydg.magicv2ray;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.List;

/**
 * Installed apps for the remote WebUI (what {@code ksu.listPackages / getPackagesInfo} and {@code ksu://icon/} give
 * the page inside the APK). Reached by name from {@link RemoteEngine} because it needs the Android framework.
 *
 * In the app (non-root mode) the service hands over its Context; in the root daemon, a bare {@code app_process} with
 * no Application, the system Context is taken from {@code ActivityThread.systemMain()}, the same way
 * {@link UsersMain} and {@link DnsRefreshMain} do it.
 */
final class RemotePackages {
    private static volatile Context ctx;
    private static final int ICON_PX = 96;

    private RemotePackages() {
    }

    static void setContext(Context c) {
        if (c != null) ctx = c.getApplicationContext() != null ? c.getApplicationContext() : c;
    }

    @SuppressLint({"PrivateApi", "DiscouragedPrivateApi"})
    private static synchronized Context context() throws ReflectiveOperationException {
        if (ctx != null) return ctx;
        try {
            android.os.Looper.prepareMainLooper();      // systemMain() creates Handlers; a bare app_process has no Looper
        } catch (IllegalStateException alreadyPrepared) {
            // fine
        }
        Class<?> at = Class.forName("android.app.ActivityThread");
        Object systemMain = at.getMethod("systemMain").invoke(null);
        ctx = (Context) at.getMethod("getSystemContext").invoke(systemMain);
        return ctx;
    }

    /** JSON array of {packageName, appLabel, isSystem, uid, versionName, versionCode}; "[]" when it cannot be read. */
    static String list() {
        JSONArray out = new JSONArray();
        try {
            PackageManager pm = context().getPackageManager();
            List<PackageInfo> all = pm.getInstalledPackages(0);
            for (PackageInfo pi : all) {
                ApplicationInfo ai = pi.applicationInfo;
                if (ai == null || pi.packageName == null) continue;
                String label;
                try {
                    label = String.valueOf(ai.loadLabel(pm));
                } catch (RuntimeException e) {
                    label = pi.packageName;
                }
                JSONObject o = new JSONObject();
                o.put("packageName", pi.packageName);
                o.put("appLabel", label);
                o.put("versionName", pi.versionName == null ? "" : pi.versionName);
                o.put("versionCode", pi.versionCode);
                o.put("isSystem", (ai.flags & ApplicationInfo.FLAG_SYSTEM) != 0);
                o.put("uid", ai.uid);
                out.put(o);
            }
        } catch (ReflectiveOperationException | RuntimeException | JSONException e) {
            // an empty list: the pickers then show no apps instead of failing
        }
        return out.toString();
    }

    /** The app's launcher icon as a PNG, or null. */
    static byte[] icon(String pkg) {
        try {
            Drawable d = context().getPackageManager().getApplicationIcon(pkg);
            Bitmap bm = Bitmap.createBitmap(ICON_PX, ICON_PX, Bitmap.Config.ARGB_8888);
            Canvas c = new Canvas(bm);
            d.setBounds(0, 0, ICON_PX, ICON_PX);
            d.draw(c);
            ByteArrayOutputStream o = new ByteArrayOutputStream(8192);
            bm.compress(Bitmap.CompressFormat.PNG, 100, o);
            bm.recycle();
            return o.toByteArray();
        } catch (ReflectiveOperationException | PackageManager.NameNotFoundException | RuntimeException e) {
            return null;
        }
    }
}
