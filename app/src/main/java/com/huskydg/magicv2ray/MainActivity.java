package com.huskydg.magicv2ray;

import android.os.Build;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.res.Configuration;
import android.view.ContextThemeWrapper;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.net.Uri;
import android.os.Bundle;
import android.util.LruCache;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.regex.Pattern;

/**
 * Host for the Magic V2Ray WebUI.
 *
 * On every launch: check root, make sure the module is installed and current in
 * /data/adb/modules/magic_v2ray, then show the bundled WebUI. The WebUI talks to
 * the module through {@link KsuBridge}.
 */
public class MainActivity extends Activity {

    private static final String HOST = "appassets.local";
    private static final String START_URL = "https://" + HOST + "/webroot/index.html";
    private static final int REQ_FILE = 1;
    private static final int REQ_SAVE = 3;
    private String pendingSaveText;
    private String pendingSaveCb;
    private static final int REQ_SAVE_ZIP = 4;
    private static final int REQ_GEO = 11;
    private String pendingGeoTarget;
    private String pendingGeoCb;
    private java.io.File pendingZip;
    private String pendingZipCb;
    private static final Pattern PKG_RE = Pattern.compile("^[A-Za-z0-9_.]+$");

    private final LruCache<String, byte[]> icons = new LruCache<>(400);

    private FrameLayout root;
    private View welcomeView;
    private View setupView;
    private ProgressBar progress;
    private TextView status;
    private TextView title;
    private View logo;
    private View errorIcon;
    private View actions;
    private Button retryBtn;
    private Button exitBtn;
    private Button nonRootBtn;
    private WebView web;
    private ValueCallback<Uri[]> filePathCallback;
    private int bg;                  // current system-bar / backdrop colour
    private boolean lightBars;       // dark bar icons (light theme)

    @Override
    protected void attachBaseContext(Context base) {
        // Apply the user's light / dark choice to the day-night resource qualifier.
        super.attachBaseContext(AppPrefs.wrap(base));
    }

    /** The visible / alive instance, for the parts of the app that need to nudge the WebUI. */
    static volatile MainActivity current;
    static volatile boolean resumed;

    /** Subscription URL from a v2rayng:// / magicv2ray:// link, waiting for the WebUI to take it. */
    static volatile String pendingLink;

    /** {"category":..,"url":..} left by {@link ProviderBrowserActivity} when its Sync link was tapped. */
    static volatile String pendingProviderSync;

    /** {"url":..,"remark":..} from magicv2ray://add-provider?url=..&remark=.. waiting for the WebUI. */
    static volatile String pendingProviderAdd;

    /** {"category":..,"icon":"data:image/png;base64,.."} the mini browser saw on the real page. */
    static volatile String pendingProviderInfo;

    /** {"category":..,"id":..}: a node tapped in the mini browser's node list. */
    static volatile String pendingProviderConnect;

    /** add-provider (and its common misspelling add-privider): the site is not fetched, the WebUI asks first. */
    private static String providerAdd(Intent i) {
        Uri u = i == null ? null : i.getData();
        if (u == null || !Intent.ACTION_VIEW.equals(i.getAction())) return null;
        String host = u.getHost();
        if (!"magicv2ray".equals(u.getScheme())
                || !("add-provider".equals(host) || "add-privider".equals(host))) return null;
        String url = u.getQueryParameter("url");
        if (url == null || url.trim().isEmpty() || url.length() > 2048) return null;
        String remark = u.getQueryParameter("remark");
        if (remark == null) remark = u.getQueryParameter("name");
        try {
            return new org.json.JSONObject().put("url", url.trim()).put("remark", remark == null ? "" : remark.trim()).toString();
        } catch (org.json.JSONException e) {
            return null;
        }
    }

    /** Only http(s) subscription URLs get through; the WebUI still asks the user before adding. */
    private static String linkUrl(Intent i) {
        Uri u = i == null ? null : i.getData();
        if (u == null || !Intent.ACTION_VIEW.equals(i.getAction())) return null;
        String sch = u.getScheme();
        if (!"v2rayng".equals(sch) && !"magicv2ray".equals(sch)) return null;
        String url = u.getQueryParameter("url");          // already url-decoded
        if (url == null) return null;
        url = url.trim();
        return url.matches("(?i)^https?://\\S+$") ? url : null;
    }

    /** Runs a JS snippet in the WebUI (if it is loaded). */
    void pokeWeb(final String js) {
        final WebView w = web;
        if (w != null) w.post(() -> w.evaluateJavascript(js, null));
    }

    /**
     * magicv2ray://connect | disconnect, or the CONNECT / DISCONNECT actions, or a tap on the
     * "review request" notification. A connect is parked for the WebUI, which asks the user; a
     * disconnect only ever ends the external session, which puts the user's own node back.
     * Must run inside onCreate / onNewIntent: the system's referrer is only valid there.
     * @return true when the intent was an external-control one
     */
    private boolean handleExternal(Intent intent) {
        if (intent == null) return false;
        if (ExternalSession.ACTION_REVIEW.equals(intent.getAction())) {
            pokeWeb("window.checkExternalRequest&&window.checkExternalRequest()");
            return true;
        }
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return false;   // do not replay
        if (ExternalSession.hasFileParts(intent)) {
            // API level 3: files (overridesUri / assets) are read and hashed off the main thread. The caller is worked out
            // here: the system's referrer is only valid inside onCreate / onNewIntent.
            final Context app = getApplicationContext();
            final String who = ExternalSession.callerOf(this, intent);
            final Intent in = intent;
            new Thread(() -> {
                final org.json.JSONObject r = ExternalSession.request(app, in, who, false);
                runOnUiThread(() -> {
                    if (r == null) {
                        String why = ExternalSession.takeError();
                        if (!why.isEmpty()) Toast.makeText(this, getString(R.string.ext_err_files, why), Toast.LENGTH_LONG).show();
                        return;
                    }
                    ExternalSession.queue(app, r);
                    pokeWeb("window.checkExternalRequest&&window.checkExternalRequest()");
                });
            }, "mv-ext-req").start();
            return true;
        }
        final org.json.JSONObject req = ExternalSession.request(this, intent, ExternalSession.callerOf(this, intent), false);
        if (req == null) return false;
        if ("disconnect".equals(req.optString("action"))) {
            final Context app = getApplicationContext();
            new Thread(() -> {
                final boolean had = ExternalSession.isActive(app);
                ExternalSession.end(app);
                runOnUiThread(() -> Toast.makeText(this,
                        had ? R.string.ext_ended : R.string.ext_no_session, Toast.LENGTH_SHORT).show());
            }, "mv-ext-end").start();
            return true;
        }
        ExternalSession.queue(this, req);
        pokeWeb("window.checkExternalRequest&&window.checkExternalRequest()");
        return true;
    }

    /** An update check finished (maybe in the background): let the WebUI refresh its banner. */
    static void updateChanged() {
        final MainActivity a = current;
        if (a == null) return;
        a.runOnUiThread(() -> {
            if (a.web != null) a.web.evaluateJavascript("window.onUpdateInfo&&window.onUpdateInfo()", null);
        });
    }

    /** Android 8..10: needed to write the update APK to /sdcard/Download. True when a dialog was opened. */
    static boolean askDownloadsPermission() {
        final MainActivity a = current;
        if (a == null || android.os.Build.VERSION.SDK_INT >= 30) return false;
        final String p = android.Manifest.permission.WRITE_EXTERNAL_STORAGE;
        if (a.checkSelfPermission(p) == android.content.pm.PackageManager.PERMISSION_GRANTED) return false;
        a.runOnUiThread(() -> a.requestPermissions(new String[]{p}, 38));
        return true;
    }

    /** Progress / result of the in-app update (ApkInstaller): window.mvApkInstall(json). */
    static void apkEvent(final String json) {
        final MainActivity a = current;
        if (a == null) return;
        final String js = "window.mvApkInstall&&window.mvApkInstall(" + org.json.JSONObject.quote(json) + ")";
        a.runOnUiThread(() -> {
            if (a.web != null) a.web.evaluateJavascript(js, null);
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (handleExternal(intent)) return;
        String add = providerAdd(intent);
        if (add != null) {
            pendingProviderAdd = add;
            if (web != null) web.post(() -> web.evaluateJavascript("window.checkProviderAdd&&window.checkProviderAdd()", null));
            return;
        }
        String url = linkUrl(intent);
        if (url == null) return;
        pendingLink = url;
        if (web != null) web.post(() -> web.evaluateJavascript("window.checkDeepLink&&window.checkDeepLink()", null));
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ExternalHeadless.releaseForUi();        // the hidden WebUI (external API without a screen) steps aside
        ExternalSession.sweepStale(this);       // leftover of a session that did not survive a reboot / crash
        UpdateChecker.maybeAutoCheck(this);     // background, at most every 12 h; no-op when switched off
        SubUpdateJobService.syncJob(this);      // non-root: hourly subscription auto-update
        ApkInstaller.cleanupAsync(this);        // drops a downloaded update that is already installed
        RemoteWebService.ensure(this);          // non-root: opens the remote WebUI port when it is switched on
        current = this;
        // not on recreate() / process-death restore: the same intent must not ask again
        if (savedInstanceState == null) handleExternal(getIntent());
        pendingLink = linkUrl(getIntent());
        pendingProviderAdd = providerAdd(getIntent());
        // Until the WebUI reports its real surface colour, use the cached one (or the resource default).
        boolean light = !AppPrefs.isNight(this);
        bg = AppPrefs.hasChrome(this) ? AppPrefs.chromeBg(this, getColor(R.color.mv_bg)) : getColor(R.color.mv_bg);
        lightBars = AppPrefs.hasChrome(this) ? AppPrefs.chromeLight(this) : light;
        paintChrome();
        buildSetupViews();
        if (Build.VERSION.SDK_INT >= 33) {      // Android 16 no longer calls onBackPressed()
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
        final Runnable proceed = () -> {
            if (RunMode.get(this) == null) {
                showWelcome();          // first launch: let the user pick root / VPN
            } else {
                startSetup();
            }
        };
        // Nothing runs (no root check, no module install, no engine) until the terms are accepted.
        if (Terms.accepted(this)) proceed.run(); else showTerms(proceed);
    }

    /** Terms of use + disclaimer; cannot be dismissed, Decline closes the app. Full text: TERM.md (Terms.URL). */
    private void showTerms(final Runnable onAccept) {
        final Context dc = dialogContext();
        TextView body = new TextView(dc);
        body.setText(R.string.terms_body);
        body.setTextSize(14);
        body.setLineSpacing(0, 1.1f);
        body.setPadding(dp(20), dp(8), dp(20), dp(8));
        android.widget.ScrollView sv = new android.widget.ScrollView(dc);
        sv.addView(body);
        final AlertDialog dlg = new AlertDialog.Builder(dc)
                .setTitle(R.string.terms_title)
                .setView(sv)
                .setCancelable(false)
                .setPositiveButton(R.string.terms_agree, (d, w) -> {
                    Terms.accept(this);
                    onAccept.run();
                })
                .setNegativeButton(R.string.terms_decline, (d, w) -> finishAffinity())
                .setNeutralButton(R.string.terms_read, null)     // listener set below: must not dismiss
                .create();
        dlg.show();
        // Opens the full text in the browser and leaves the dialog up.
        dlg.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener(v -> {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(Terms.URL)));
            } catch (ActivityNotFoundException e) {
                Toast.makeText(this, Terms.URL, Toast.LENGTH_LONG).show();
            }
        });
    }

    // ------------------------------------------------------------------ appearance

    /** Called (on the UI thread) by the WebUI whenever its theme changes. */
    void applyChrome(int color, boolean light) {
        bg = color;
        lightBars = light;
        AppPrefs.saveChrome(this, color, light);
        paintChrome();
        if (root != null) root.setBackgroundColor(color);
        if (web != null) web.setBackgroundColor(color);
    }

    @SuppressWarnings("deprecation")
    private void paintChrome() {
        getWindow().setStatusBarColor(bg);
        getWindow().setNavigationBarColor(bg);
        int flags = 0;
        if (lightBars) {
            flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        getWindow().getDecorView().setSystemUiVisibility(flags);
    }

    /** Native dialogs (JS alert / confirm / prompt) follow the app's current light / dark state. */
    private Context dialogContext() {
        return new ContextThemeWrapper(this, lightBars
                ? android.R.style.Theme_DeviceDefault_Light_Dialog_Alert
                : android.R.style.Theme_DeviceDefault_Dialog_Alert);
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        // System dark mode or dynamic colours changed: let the WebUI re-resolve its theme.
        if (web != null) web.evaluateJavascript("window.mvThemeSystemChanged && mvThemeSystemChanged()", null);
    }

    // ------------------------------------------------------------ setup screens

    private void buildSetupViews() {
        root = new FrameLayout(this);
        root.setBackgroundColor(bg);
        LayoutInflater inflater = LayoutInflater.from(this);

        // Welcome page: two cards, root and VPN (layout after AdAway's welcome page).
        welcomeView = inflater.inflate(R.layout.view_welcome, root, false);
        fillFeatures(welcomeView.findViewById(R.id.features_root), inflater,
                new int[]{R.string.feat_faster, R.string.feat_battery, R.string.feat_needs_root},
                new boolean[]{true, true, false});
        fillFeatures(welcomeView.findViewById(R.id.features_vpn), inflater,
                new int[]{R.string.feat_slower, R.string.feat_background, R.string.feat_compatible},
                new boolean[]{false, false, true});
        welcomeView.findViewById(R.id.card_root).setOnClickListener(v -> {
            // The mode is stored once root is confirmed (see startSetup), so a failed
            // root check never leaves the app locked to a mode that cannot run.
            startSetup();
        });
        welcomeView.findViewById(R.id.card_vpn).setOnClickListener(v -> {
            RunMode.set(this, RunMode.NONROOT);
            startSetup();
        });
        welcomeView.setVisibility(View.GONE);
        root.addView(welcomeView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Progress / error page.
        setupView = inflater.inflate(R.layout.view_setup, root, false);
        logo = setupView.findViewById(R.id.setup_logo);
        errorIcon = setupView.findViewById(R.id.setup_error_icon);
        title = setupView.findViewById(R.id.setup_title);
        progress = setupView.findViewById(R.id.setup_progress);
        status = setupView.findViewById(R.id.setup_status);
        actions = setupView.findViewById(R.id.setup_actions);
        retryBtn = setupView.findViewById(R.id.btn_retry);
        nonRootBtn = setupView.findViewById(R.id.btn_nonroot);
        exitBtn = setupView.findViewById(R.id.btn_exit);
        retryBtn.setOnClickListener(v -> startSetup());
        nonRootBtn.setOnClickListener(v -> {
            RunMode.set(this, RunMode.NONROOT);
            startSetup();
        });
        exitBtn.setOnClickListener(v -> finish());
        setupView.setVisibility(View.GONE);
        root.addView(setupView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(root);
        SystemUi.fitSystemBars(this, root);
    }

    /** Adds one "+ / -" row per entry to a mode card. */
    private static void fillFeatures(ViewGroup parent, LayoutInflater inflater, int[] texts, boolean[] positive) {
        for (int i = 0; i < texts.length; i++) {
            View row = inflater.inflate(R.layout.item_feature, parent, false);
            ((ImageView) row.findViewById(R.id.feature_icon))
                    .setImageResource(positive[i] ? R.drawable.ic_feat_plus : R.drawable.ic_feat_minus);
            ((TextView) row.findViewById(R.id.feature_text)).setText(texts[i]);
            parent.addView(row);
        }
    }

    private void showWelcome() {
        setupView.setVisibility(View.GONE);
        welcomeView.setVisibility(View.VISIBLE);
    }

    private void showBusy(int msgRes) {
        welcomeView.setVisibility(View.GONE);
        setupView.setVisibility(View.VISIBLE);
        logo.setVisibility(View.VISIBLE);
        errorIcon.setVisibility(View.GONE);
        title.setVisibility(View.GONE);
        progress.setVisibility(View.VISIBLE);
        actions.setVisibility(View.GONE);
        nonRootBtn.setVisibility(View.GONE);
        status.setText(msgRes);
    }

    private void showError(int titleRes, CharSequence msg) {
        welcomeView.setVisibility(View.GONE);
        setupView.setVisibility(View.VISIBLE);
        logo.setVisibility(View.GONE);
        errorIcon.setVisibility(View.VISIBLE);
        title.setText(titleRes);
        title.setVisibility(View.VISIBLE);
        progress.setVisibility(View.GONE);
        actions.setVisibility(View.VISIBLE);
        status.setText(msg);
    }

    private void startSetup() {
        if (RunMode.isNonRoot(this)) {
            startNonRootSetup();
            return;
        }
        RootShell.setNonRoot(false);
        showBusy(R.string.setup_checking_root);
        new Thread(() -> {
            final ModuleInstaller.Outcome o = ModuleInstaller.ensureInstalled(
                    getApplicationContext(), res -> runOnUiThread(() -> status.setText(res)));
            runOnUiThread(() -> {
                if (isFinishing()) return;
                switch (o.status) {
                    case OK:
                        if (RunMode.get(this) == null) RunMode.set(this, RunMode.ROOT);
                        OomGuard.start(getApplicationContext());
                        if (o.rebootRecommended) {
                            Toast.makeText(this, R.string.reboot_hint, Toast.LENGTH_LONG).show();
                        }
                        showWebUi();
                        break;
                    case NO_ROOT:
                        showError(R.string.err_no_root_title, getString(R.string.err_no_root_body));
                        nonRootBtn.setVisibility(View.VISIBLE);     // no root: offer the VpnService mode
                        break;
                    default:
                        showError(R.string.err_install_title, getString(R.string.err_install) + "\n\n" + o.detail);
                        break;
                }
            });
        }, "mv-setup").start();
    }

    /** Non-root mode: no su, no module; the engine is xray driven by MagicVpnService. */
    private void startNonRootSetup() {
        showBusy(R.string.setup_starting);
        RootShell.setNonRoot(true);
        RootShell.init(getApplicationContext());
        new Thread(() -> {
            String err = null;
            try {
                NonRootEnv.ensure(getApplicationContext());
            } catch (java.io.IOException e) {
                err = String.valueOf(e.getMessage());
            }
            final String e = err;
            runOnUiThread(() -> {
                if (isFinishing()) return;
                if (e == null) showWebUi();
                else showError(R.string.err_install_title, getString(R.string.err_install) + "\n\n" + e);
            });
        }, "mv-setup-nonroot").start();
    }

    // ------------------------------------------------------------------ WebUI

    private void showWebUi() {
        if (web == null) {
            web = new WebView(this);
            web.setBackgroundColor(bg);
            configureWebView(web);
            root.addView(web, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            web.loadUrl(START_URL);
        }
        setupView.setVisibility(View.GONE);
        welcomeView.setVisibility(View.GONE);
        // One system dialog at a time: notifications first, battery optimisation after the answer.
        if (!ProxyNotifier.askPermissionOnce(this) && !askLocalNetworkOnce()) BatteryOpt.askOnce(this);
    }

    private void configureWebView(WebView w) {
        boolean debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        WebView.setWebContentsDebuggingEnabled(debuggable);

        WebSettings s = w.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        // Only bundled pages are ever loaded, and they hold a root shell bridge.
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setSupportMultipleWindows(false);
        s.setGeolocationEnabled(false);
        s.setTextZoom(100);

        w.addJavascriptInterface(new KsuBridge(this, w), "ksu");
        w.setWebViewClient(new HostClient());
        w.setWebChromeClient(new HostChromeClient());
    }

    private final class HostClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri u = request.getUrl();
            String scheme = u.getScheme();
            if ("ksu".equals(scheme) && "icon".equals(u.getHost())) {
                return iconResponse(u.getLastPathSegment());
            }
            if ("https".equals(scheme) && HOST.equals(u.getHost())) {
                return assetResponse(u.getPath());
            }
            if ("http".equals(scheme) || "https".equals(scheme)) {
                return blocked();   // the UI never needs the network; the shell does that
            }
            return null;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri u = request.getUrl();
            if ("https".equals(u.getScheme()) && HOST.equals(u.getHost())) return false;
            if ("http".equals(u.getScheme()) || "https".equals(u.getScheme())) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, u));
                } catch (ActivityNotFoundException ignored) {
                }
            }
            return true;
        }
    }

    private final class HostChromeClient extends WebChromeClient {
        @Override
        public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
            new AlertDialog.Builder(dialogContext())
                    .setMessage(message)
                    .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                    .setOnCancelListener(d -> result.cancel())
                    .show();
            return true;
        }

        @Override
        public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
            new AlertDialog.Builder(dialogContext())
                    .setMessage(message)
                    .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                    .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                    .setOnCancelListener(d -> result.cancel())
                    .show();
            return true;
        }

        @Override
        public boolean onJsPrompt(WebView view, String url, String message, String def, JsPromptResult result) {
            final EditText input = new EditText(dialogContext());
            if (def != null) input.setText(def);
            new AlertDialog.Builder(dialogContext())
                    .setMessage(message)
                    .setView(input)
                    .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm(input.getText().toString()))
                    .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                    .setOnCancelListener(d -> result.cancel())
                    .show();
            return true;
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (filePathCallback != null) filePathCallback.onReceiveValue(null);
            filePathCallback = callback;
            try {
                startActivityForResult(params.createIntent(), REQ_FILE);
            } catch (ActivityNotFoundException e) {
                filePathCallback = null;
                return false;
            }
            return true;
        }
    }

    /** Asks the user where to save {@code text} (system "create document" dialog); reports back to JS. */
    void saveTextFile(String name, String text, String callback) {
        pendingSaveText = text;
        pendingSaveCb = callback;
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("text/plain")
                .putExtra(Intent.EXTRA_TITLE, name);
        try {
            startActivityForResult(i, REQ_SAVE);
        } catch (ActivityNotFoundException e) {
            finishSave(null);
        }
    }

    private void finishSave(Uri uri) {
        String text = pendingSaveText, cb = pendingSaveCb;
        pendingSaveText = null;
        pendingSaveCb = null;
        int code = 1;
        if (uri != null && text != null) {
            try (java.io.OutputStream o = getContentResolver().openOutputStream(uri, "wt")) {
                if (o != null) {
                    o.write(text.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                    code = 0;
                }
            } catch (java.io.IOException | RuntimeException ignored) {
            }
        }
        if (cb != null && web != null) {
            final String js = "window['" + cb + "']&&window['" + cb + "'](" + code + ")";
            web.post(() -> web.evaluateJavascript(js, null));
        }
    }

    /**
     * Routing settings > geo databases: lets the user pick a .dat file and installs it into location_assets.
     * {@code target} is the name to store it under ("geoip.dat", "geosite.dat"), or "" to keep the picked
     * file's own name. Reports back to JS as callback(code, installedName, error); code 1 + "cancelled" when
     * the picker was dismissed.
     */
    void pickGeoFile(String target, String callback) {
        pendingGeoTarget = target;
        pendingGeoCb = callback;
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("*/*");
        try {
            startActivityForResult(i, REQ_GEO);
        } catch (ActivityNotFoundException e) {
            finishGeoImport(null);
        }
    }

    private void finishGeoImport(final Uri uri) {
        final String target = pendingGeoTarget == null ? "" : pendingGeoTarget;
        final String cb = pendingGeoCb;
        pendingGeoTarget = null;
        pendingGeoCb = null;
        if (cb == null) return;
        if (uri == null) {
            reportGeo(cb, 1, "", "cancelled");
            return;
        }
        final Context app = getApplicationContext();
        new Thread(() -> {
            String name = target;
            if (name.isEmpty()) {
                try (android.database.Cursor q = getContentResolver().query(uri,
                        new String[]{android.provider.OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                    if (q != null && q.moveToFirst()) name = GeoAssets.sanitize(q.getString(0));
                } catch (RuntimeException ignored) {
                }
                if (name.isEmpty()) name = GeoAssets.sanitize(uri.getLastPathSegment());
            }
            String err;
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                err = in == null ? "cannot open the file" : GeoAssets.install(app, in, name);
            } catch (IOException | RuntimeException e) {
                err = "cannot read the file: " + e.getMessage();
            }
            reportGeo(cb, err == null ? 0 : 1, name, err == null ? "" : err);
        }, "geo-import").start();
    }

    private void reportGeo(String cb, int code, String name, String err) {
        if (web == null) return;
        final String js = "window['" + cb + "']&&window['" + cb + "'](" + code + ","
                + org.json.JSONObject.quote(name) + "," + org.json.JSONObject.quote(err) + ")";
        web.post(() -> web.evaluateJavascript(js, null));
    }

    /** Android 9 and older: asks where to save the exported logs zip; reports back to JS as (code, "", reason). */
    void saveZipFile(java.io.File zip, String callback) {
        pendingZip = zip;
        pendingZipCb = callback;
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/zip")
                .putExtra(Intent.EXTRA_TITLE, zip.getName());
        try {
            startActivityForResult(i, REQ_SAVE_ZIP);
        } catch (ActivityNotFoundException e) {
            finishSaveZip(null);
        }
    }

    private void finishSaveZip(Uri uri) {
        java.io.File zip = pendingZip;
        String cb = pendingZipCb;
        pendingZip = null;
        pendingZipCb = null;
        int code = 1;
        String err = "cancelled";
        if (uri != null && zip != null) {
            try (java.io.OutputStream o = getContentResolver().openOutputStream(uri, "wt")) {
                if (o != null) {
                    LogExporter.copy(zip, o);
                    code = 0;
                    err = "";
                }
            } catch (java.io.IOException | RuntimeException e) {
                err = String.valueOf(e.getMessage());
            }
        }
        if (zip != null) {
            //noinspection ResultOfMethodCallIgnored
            zip.delete();
        }
        if (cb != null && web != null) {
            final String js = "window['" + cb + "']&&window['" + cb + "'](" + code + ",\"\"," + org.json.JSONObject.quote(err) + ")";
            web.post(() -> web.evaluateJavascript(js, null));
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == VpnController.REQ_VPN) {
            VpnController.onPermissionResult(resultCode == RESULT_OK);
            return;
        }
        if (requestCode == REQ_SAVE) {
            finishSave(resultCode == RESULT_OK && data != null ? data.getData() : null);
            return;
        }
        if (requestCode == REQ_SAVE_ZIP) {
            finishSaveZip(resultCode == RESULT_OK && data != null ? data.getData() : null);
            return;
        }
        if (requestCode == REQ_GEO) {
            finishGeoImport(resultCode == RESULT_OK && data != null ? data.getData() : null);
            return;
        }
        if (requestCode == REQ_FILE && filePathCallback != null) {
            filePathCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            filePathCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    // --------------------------------------------------------------- resources

    private WebResourceResponse assetResponse(String path) {
        if (path == null || path.contains("..") || path.length() < 2) return notFound();
        try {
            InputStream in = getAssets().open(path.substring(1));
            return new WebResourceResponse(mimeFor(path), "utf-8", in);
        } catch (IOException e) {
            return notFound();
        }
    }

    private WebResourceResponse iconResponse(String pkg) {
        if (pkg == null || !PKG_RE.matcher(pkg).matches()) return notFound();
        byte[] png = icons.get(pkg);
        if (png == null) {
            try {
                PackageManager pm = getPackageManager();
                Drawable d = pm.getApplicationIcon(pkg);
                int size = 96;
                Bitmap b = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
                d.setBounds(0, 0, size, size);
                d.draw(new Canvas(b));
                ByteArrayOutputStream bo = new ByteArrayOutputStream();
                b.compress(Bitmap.CompressFormat.PNG, 100, bo);
                b.recycle();
                png = bo.toByteArray();
                icons.put(pkg, png);
            } catch (PackageManager.NameNotFoundException | RuntimeException e) {
                return notFound();
            }
        }
        return new WebResourceResponse("image/png", null, new ByteArrayInputStream(png));
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null,
                new ByteArrayInputStream(new byte[0]));
    }

    private static WebResourceResponse blocked() {
        return new WebResourceResponse("text/plain", "utf-8", 403, "Blocked", null,
                new ByteArrayInputStream(new byte[0]));
    }

    private static String mimeFor(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".js")) return "text/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".woff2")) return "font/woff2";
        if (p.endsWith(".woff")) return "font/woff";
        return "application/octet-stream";
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    // --------------------------------------------------------------- lifecycle

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        ApkInstaller.resumeAfterPermission(this);   // back from "install unknown apps": continue the update
        ExternalSession.clearPendingNotification(this);
        UpdateChecker.clearNotification(this);
        // Back from the provider mini browser with a sync request: let the WebUI import it.
        if (pendingProviderConnect != null && web != null) {
            web.post(() -> web.evaluateJavascript("window.checkProviderConnect&&window.checkProviderConnect()", null));
        }
        if (pendingProviderInfo != null && web != null) {
            web.post(() -> web.evaluateJavascript("window.checkProviderInfo&&window.checkProviderInfo()", null));
        }
        if (pendingProviderSync != null && web != null) {
            web.post(() -> web.evaluateJavascript("window.checkProviderSync&&window.checkProviderSync()", null));
        }
    }

    @Override
    protected void onPause() {
        resumed = false;
        super.onPause();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (!askLocalNetworkOnce()) BatteryOpt.askOnce(this);
    }

    /** Android 17, non-root mode only (root processes are not the app's uid). True if a prompt was shown. */
    private boolean askLocalNetworkOnce() {
        String permission = "android.permission.ACCESS_LOCAL_NETWORK";
        if (android.os.Build.VERSION.SDK_INT < 37 || !RunMode.NONROOT.equals(RunMode.get(this))
                || checkSelfPermission(permission) == android.content.pm.PackageManager.PERMISSION_GRANTED) return false;
        android.content.SharedPreferences sp = getSharedPreferences("local_network", MODE_PRIVATE);
        if (sp.getBoolean("asked", false)) return false;
        sp.edit().putBoolean("asked", true).apply();
        requestPermissions(new String[]{permission}, 37);
        return true;
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        handleBack();
    }

    private void handleBack() {
        // The WebUI keeps one history entry per tab / modal (backnav.js): Back closes the top-most
        // modal, then goes back through the tabs. Only on the base page does the app go to the background.
        if (web != null && web.getVisibility() == View.VISIBLE && web.canGoBack()) {
            web.goBack();
            return;
        }
        moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        if (current == this) current = null;
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        if (web != null) {
            root.removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
