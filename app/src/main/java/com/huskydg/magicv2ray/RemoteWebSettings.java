package com.huskydg.magicv2ray;

import android.content.Context;
import android.util.Base64;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * The "Expose WebUI" settings screen's backend ({@code ksu.remoteWebGet / remoteWebApply}). Root mode keeps the
 * configuration in {@code /data/adb/magic_v2ray/webui_remote.json}, which only root can touch, so it is read and
 * written through the root shell; the native service notices the new file and restarts the daemon. Non-root mode
 * keeps it in the app's data directory and starts or stops {@link RemoteWebService}.
 *
 * It enforces the one rule that matters: the WebUI cannot be switched on without a user name and a password.
 */
final class RemoteWebSettings {
    private RemoteWebSettings() {
    }

    private static boolean root(Context c) {
        return !RunMode.isNonRoot(c);
    }

    /** Root: the module's data directory (only root can reach it); non-root: the app's own. */
    private static File dir(Context c) {
        return root(c) ? new File(ModuleInstaller.DATADIR) : NonRootEnv.datadir(c);
    }

    private static File file(Context c) {
        return new File(dir(c), RemoteConfig.FILE_NAME);
    }

    private static RemoteConfig load(Context c) {
        if (!root(c)) return RemoteConfig.load(file(c));
        RootShell.Result r = RootShell.run("cat " + RootShell.sq(file(c).getPath()) + " 2>/dev/null", 10_000);
        return r.code == 0 ? RemoteConfig.fromJson(r.out) : new RemoteConfig();
    }

    private static String store(Context c, RemoteConfig cfg) {
        try {
            if (!root(c)) {
                cfg.save(file(c));
                return null;
            }
            String b64 = Base64.encodeToString(cfg.toJson().getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
            String p = RootShell.sq(file(c).getPath()), t = RootShell.sq(file(c).getPath() + ".new");
            RootShell.Result r = RootShell.run("umask 077; printf '%s' " + RootShell.sq(b64) + " | base64 -d > " + t
                    + " && chmod 600 " + t + " && mv -f " + t + " " + p, 15_000);
            return r.code == 0 ? null : "cannot save: " + r.err.trim();
        } catch (IOException e) {
            return "cannot save: " + e.getMessage();
        }
    }

    /** JSON for the settings screen: the stored values (never the hash) and what the server is doing. */
    static String get(Context c) {
        RemoteConfig cfg = load(c);
        Map<String, Object> o = cfg.publicView();
        o.put("mode", root(c) ? "root" : "nonroot");
        o.put("defaultPort", (long) RemoteConfig.DEFAULT_PORT);
        if (root(c)) {
            RootShell.Result r = RootShell.run("pidof mv2r_webui >/dev/null 2>&1 && echo up || echo down; "
                    + "tail -n 3 " + RootShell.sq(dir(c).getPath() + "/webui.log") + " 2>/dev/null", 10_000);
            String[] lines = r.out.split("\n", 2);
            o.put("listening", lines.length > 0 && lines[0].trim().equals("up"));
            o.put("log", lines.length > 1 ? lines[1].trim() : "");
        } else {
            o.put("listening", RemoteWebService.isListening());
            o.put("log", RemoteWebService.lastError);
        }
        return MiniJson.write(o);
    }

    /**
     * Applies {"enabled","bind","port","user","password"}; "password" may be left out to keep the stored one.
     * Returns {"ok":true} or {"ok":false,"error":".."}.
     */
    static String apply(Context c, String json) {
        try {
            Map<String, Object> m = MiniJson.parseObject(json);
            RemoteConfig cfg = load(c);
            boolean enabled = Boolean.TRUE.equals(m.get("enabled"));
            String user = m.get("user") instanceof String ? ((String) m.get("user")).trim() : cfg.user;
            String pass = m.get("password") instanceof String ? (String) m.get("password") : "";
            String bind = m.get("bind") instanceof String ? ((String) m.get("bind")).trim() : cfg.bind;
            int port = m.get("port") instanceof Number ? ((Number) m.get("port")).intValue() : cfg.port;

            if (!RemoteConfig.validBind(bind)) return err("listen address: IPv4 / IPv6 addresses separated by commas, e.g. 0.0.0.0,::");
            if (port < 1 || port > 65535) return err("port: 1-65535");
            if (!root(c) && port < 1024) return err("port: below 1024 needs root mode, use 1024-65535");
            String e = RemoteConfig.checkUser(user);
            if (e != null) return err(e);
            if (!cfg.hasCredentials() && pass.isEmpty()) return err("a user name and a password are required");
            if (!pass.isEmpty() || !user.equals(cfg.user)) {
                e = cfg.setCredentials(user, pass);                  // a new user name always comes with a new password
                if (e != null) return err(e);
            }
            if (enabled && !cfg.hasCredentials()) return err("a user name and a password are required");
            cfg.enabled = enabled;
            cfg.bind = bind;
            cfg.port = port;
            e = store(c, cfg);
            if (e != null) return err(e);
            if (!root(c)) RemoteWebService.ensure(c);
            return MiniJson.write(MiniJson.obj("ok", true));
        } catch (MiniJson.ParseException e) {
            return err("bad request");
        }
    }

    private static String err(String m) {
        return MiniJson.write(MiniJson.obj("ok", false, "error", m));
    }
}
