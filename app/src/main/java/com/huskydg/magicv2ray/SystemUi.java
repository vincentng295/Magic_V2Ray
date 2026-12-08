package com.huskydg.magicv2ray;

import android.app.Activity;
import android.graphics.Insets;
import android.os.Build;
import android.view.View;
import android.view.WindowInsets;

/** Edge-to-edge is forced from targetSdk 35/36: pad the content root by the system insets. */
final class SystemUi {
    private SystemUi() {
    }

    /**
     * The root's background shows behind the transparent system bars. Replaces the root's padding, so
     * the root must not have padding of its own. Below Android 11 the window still fits the system bars.
     */
    @SuppressWarnings("deprecation")
    static void fitSystemBars(Activity a, View root) {
        if (Build.VERSION.SDK_INT < 30) return;
        a.getWindow().setDecorFitsSystemWindows(false);          // same layout on Android 11-14 as on 15+
        a.getWindow().setNavigationBarContrastEnforced(false);   // no scrim over the root's colour
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            Insets i = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            v.setPadding(i.left, i.top, i.right, i.bottom);
            return WindowInsets.CONSUMED;
        });
        root.requestApplyInsets();
    }
}
