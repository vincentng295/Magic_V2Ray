package com.huskydg.magicv2ray;

import java.lang.reflect.Method;

/**
 * Calls the few classes that need the Android framework ({@link HttpBridge}, {@link RemotePackages}) by name, so that
 * {@link RemoteEngine} and {@link RemoteApi} can be built and tested on a plain JVM. Returns null on any failure.
 */
final class RemoteReflect {
    private RemoteReflect() {
    }

    static Object call(String cls, String method, Class<?>[] types, Object... args) {
        try {
            Method m = Class.forName("com.huskydg.magicv2ray." + cls).getDeclaredMethod(method, types);
            m.setAccessible(true);
            return m.invoke(null, args);
        } catch (ReflectiveOperationException | RuntimeException | LinkageError e) {
            return null;
        }
    }

    /** {@code Reply.code / body / meta} of {@link HttpBridge} -> a {@link RemoteEngine.Result} (body in out, meta in err). */
    static RemoteEngine.Result reply(Object reply) {
        if (reply == null) return new RemoteEngine.Result(1, "", "{\"ok\":false,\"error\":\"HTTP client not available\"}");
        try {
            Class<?> rc = reply.getClass();
            java.lang.reflect.Field fc = rc.getDeclaredField("code"), fb = rc.getDeclaredField("body"), fm = rc.getDeclaredField("meta");
            fc.setAccessible(true);
            fb.setAccessible(true);
            fm.setAccessible(true);
            return new RemoteEngine.Result(fc.getInt(reply), (String) fb.get(reply), (String) fm.get(reply));
        } catch (ReflectiveOperationException | RuntimeException e) {
            return new RemoteEngine.Result(1, "", "{\"ok\":false,\"error\":\"HTTP client not available\"}");
        }
    }
}
