// Remote WebUI host: loaded FIRST (before theme.js) only when the page is served by the app's own HTTP server
// (RemoteWebServer injects it). It provides the small part of the APK's `window.ksu` bridge the page needs and
// maps it onto the REST API of RemoteApi.java.
//
// There is no remote shell. ksu.exec() receives the WebUI's command strings, but it NEVER sends them anywhere:
// each one is matched against a short list of known shapes (a control verb, `cat`/`rm` of one of the WebUI's own
// data files, ...) and turned into a typed request (POST /api/proxy/<verb>, GET /api/files/<key>, ...). Anything
// else is answered with "not available remotely". The server enforces the same whitelists, so a modified page
// cannot do more than this file does.
(function () {
    'use strict';
    if (window.ksu) return;                                   // inside the APK: the real bridge is there

    function xhr(method, path, body, async, cb) {
        var x = new XMLHttpRequest();
        x.open(method, path, !!async);
        x.setRequestHeader('Content-Type', 'application/json');
        var c = csrf();
        if (c) x.setRequestHeader('X-MV-CSRF', c);
        var done = function () {
            if (x.status === 401) { location.replace('/login.html'); return null; }
            var r = null;
            try { r = JSON.parse(x.responseText); } catch (e) { r = { ok: false, error: 'bad response' }; }
            r._status = x.status;
            return r;
        };
        if (async) {
            // No request may hang for ever: a reply lost while the core restarts used to leave the loading overlay up
            // until the page was reloaded. Core control verbs get longer, everything else fails fast.
            x.timeout = /^\/api\/(proxy\/(start|stop|restart|reload)|http)$/.test(path) ? 90000 : 20000;
            var fail = function (why) { if (cb) cb({ ok: false, error: why, _status: 0 }); };
            x.onload = function () { var r = done(); if (r && cb) cb(r); };
            x.onerror = function () { fail('network error'); };
            x.ontimeout = function () { fail('timeout'); };
            x.onabort = function () { fail('aborted'); };
            x.send(body == null ? null : JSON.stringify(body));
            return null;
        }
        x.send(body == null ? null : JSON.stringify(body));
        return done();
    }

    var _csrf = null;
    function csrf() {
        if (_csrf) return _csrf;
        try { _csrf = sessionStorage.getItem('mv_csrf'); } catch (e) { /* storage blocked */ }
        if (!_csrf) {
            var x = new XMLHttpRequest();
            x.open('GET', '/api/session', false);
            x.send();
            if (x.status === 401) { location.replace('/login.html'); return ''; }
            try { _csrf = JSON.parse(x.responseText).csrf || ''; sessionStorage.setItem('mv_csrf', _csrf); } catch (e) { /* ignore */ }
        }
        return _csrf || '';
    }

    var info = xhr('GET', '/api/info', null, false) || {};
    if (!info.ok) return;
    var DATA = info.datadir, MOD = info.moddir;

    var FILES = {
        'profiles.base64': 'profiles', 'active_config.txt': 'active', 'settings.base64': 'settings',
        'config.v3.json': 'config', 'hosts': 'hosts', 'excludelist.txt': 'excludelist',
        'bypassIface.txt': 'bypassiface', 'autocheck_sublist.txt': 'autocheck',
        'pending_sublist.txt': 'pending', 'ip_hunt.list': 'iphunt'
    };
    var VERBS = /^(start|stop|restart|reload|reapply|status|start_monitor_latency|stop_monitor_latency|latency_heartbeat|reset_mobile_network)$/;
    var TRAFFIC = /^traffic_(poll|readonly|start|stop|reset|block|unblock|limit|limit_all|reset_mac)$/;

    // One shell word as the WebUI writes it: 'single quoted' (with '\'' for a quote) or a bare word.
    var WORD = "(?:'(?:[^']|'\\\\'')*'|[^\\s'\"]+)";
    function unq(w) {
        if (w.charAt(0) !== "'") return w;
        return w.slice(1, -1).replace(/'\\''/g, "'");
    }
    function fileKey(path) {
        if (path.indexOf(DATA + '/') !== 0) return null;
        var rel = path.slice(DATA.length + 1);
        return Object.prototype.hasOwnProperty.call(FILES, rel) ? FILES[rel] : null;
    }
    function finish(cb, code, out, err) { cb(code, String(out == null ? '' : out), String(err == null ? '' : err)); }
    var NOPE = 126;

    // Each handler gets the regex groups and the callback(code, out, err).
    var ROUTES = [
        // <moddir>/bin/xhuskydg_helper proxy_control <verb> [mac [n]] [>/dev/null 2>&1 (; echo $? | && cat <file>)]
        [new RegExp("^(" + WORD + ")\\s+proxy_control\\s+([a-z_]+)((?:\\s+[0-9a-fA-F:]+){0,2})\\s*(>/dev/null 2>&1\\s*(?:;\\s*echo \\$\\?|&&\\s*cat\\s+" + WORD + "))?\\s*$"),
            function (m, cb) {
                var bin = unq(m[1]), verb = m[2], args = (m[3] || '').trim() ? m[3].trim().split(/\s+/) : [], tail = m[4] || '';
                if (bin !== MOD + '/bin/xhuskydg_helper') return finish(cb, NOPE, '', 'not allowed');
                if (TRAFFIC.test(verb)) {
                    var quiet = tail.indexOf('echo') >= 0;
                    if (verb === 'poll' || verb === 'traffic_poll' || tail.indexOf('cat') >= 0) {
                        return xhr('GET', '/api/traffic', null, true, function (r) { finish(cb, r.ok ? 0 : 1, r.text, r.error || r.err); });
                    }
                    return xhr('POST', '/api/traffic', { verb: verb, args: args }, true, function (r) {
                        if (quiet) finish(cb, 0, r.ok ? '0' : '1', '');
                        else finish(cb, r.ok ? 0 : 1, r.out, r.err || r.error);
                    });
                }
                if (!VERBS.test(verb) || args.length) return finish(cb, NOPE, '', 'not allowed');
                var go = function (r) { finish(cb, typeof r.code === 'number' ? r.code : 1, r.out, r.err || r.error); };
                if (verb === 'status') return xhr('GET', '/api/proxy/status', null, true, go);
                // The panel can lose its own connection while the core is being restarted (the reply is in flight when
                // the network path changes). A dropped / timed-out request is then NOT a failure: wait until the panel
                // answers again and report what the core is doing.
                var restarting = /^(start|stop|restart|reload)$/.test(verb);
                xhr('POST', '/api/proxy/' + verb, {}, true, function (r) {
                    if (!restarting || r._status !== 0) return go(r);
                    var tries = 0;
                    (function poll() {
                        xhr('GET', '/api/proxy/status', null, true, function (s) {
                            if (s._status !== 0) return finish(cb, 0, (s.out || s.state || 'unknown') + '\n', '');
                            if (++tries >= 30) return go(r);                    // ~1 min without an answer: give up
                            setTimeout(poll, 2000);
                        });
                    })();
                });
            }],
        // cat <file> 2>/dev/null || echo <fallback>
        [new RegExp("^cat\\s+(" + WORD + ")\\s+2>/dev/null\\s*\\|\\|\\s*echo\\s*(" + WORD + "?)\\s*$"),
            function (m, cb) {
                var key = fileKey(unq(m[1])), fb = m[2] ? unq(m[2]) : '';
                if (!key) return finish(cb, NOPE, '', 'not allowed');
                xhr('GET', '/api/files/' + key, null, true, function (r) {
                    if (!r.ok) return finish(cb, 1, '', r.error);
                    finish(cb, 0, r.exists && r.content !== '' ? r.content : fb + '\n', '');
                });
            }],
        // rm -f <file>
        [new RegExp("^rm\\s+-f\\s+(" + WORD + ")\\s*$"),
            function (m, cb) {
                var p = unq(m[1]), key = fileKey(p);
                if (key === 'pending' || /\.processing$/.test(p)) return finish(cb, 0, '', '');
                if (!key) return finish(cb, NOPE, '', 'not allowed');
                xhr('DELETE', '/api/files/' + key, null, true, function (r) { finish(cb, r.ok ? 0 : 1, '', r.error); });
            }],
        // the pending subscription list: [ -f f ] && mv -f f f.processing && cat f.processing
        [new RegExp("^\\[ -f (" + WORD + ") \\] && mv -f " + WORD + " " + WORD + " && cat " + WORD + "$"),
            function (m, cb) {
                if (fileKey(unq(m[1])) !== 'pending') return finish(cb, NOPE, '', 'not allowed');
                xhr('GET', '/api/files/pending', null, true, function (r) {
                    if (!r.ok || !r.exists || !r.content) return finish(cb, 1, '', '');
                    xhr('DELETE', '/api/files/pending', null, true, function () { finish(cb, 0, r.content, ''); });
                });
            }],
        [new RegExp("^rm\\s+-rf\\s+" + WORD + "\\s+" + WORD + "\\s*$"), function (m, cb) { finish(cb, 0, '', ''); }],
        [new RegExp("^mkdir -p " + WORD + " && chmod 700 " + WORD + "$"), function (m, cb) { finish(cb, 0, '', ''); }],
        [new RegExp("^grep -m1 '\\^version=' " + WORD + " \\| cut -d= -f2-$"), function (m, cb) { finish(cb, 0, info.version, ''); }],
        // `timeout N '<moddir>/bin/xhuskydg_helper' tcping 'host[,host]' PORT MS 2>/dev/null` (node TCPing, pre-check of Check HTTP)
        [new RegExp("^timeout\\s+[0-9]+\\s+(" + WORD + ")\\s+tcping\\s+(" + WORD + ")\\s+([0-9]{1,5})\\s+([0-9]{1,5})(?:\\s+2>/dev/null)?\\s*$"), function (m, cb) {
            if (unq(m[1]) !== MOD + '/bin/xhuskydg_helper') return finish(cb, NOPE, '', 'not allowed');
            xhr('POST', '/api/tcping', { host: unq(m[2]), port: +m[3], timeoutMs: +m[4] }, true, function (r) {
                finish(cb, r.ok ? 0 : 1, r._status === 0 || r.ms === undefined ? '-1' : String(r.ms), r.error);
            });
        }],
        [/^ip -o addr show( 2>\/dev\/null)?$/, function (m, cb) {
            xhr('GET', '/api/net/addr', null, true, function (r) { finish(cb, r.ok ? 0 : 1, r.text, r.error); });
        }],
        [new RegExp("^\\[ -f " + WORD + " \\] && echo 1 \\|\\| echo 0$"), function (m, cb) { finish(cb, 0, '0', ''); }]
    ];

    function exec(command, options, callback) {
        var cb = window[callback];
        if (typeof cb !== 'function') return;
        var cmd = String(command == null ? '' : command).trim();
        for (var i = 0; i < ROUTES.length; i++) {
            var m = ROUTES[i][0].exec(cmd);
            if (m) { try { ROUTES[i][1](m, cb); } catch (e) { finish(cb, 1, '', String(e)); } return; }
        }
        finish(cb, NOPE, '', 'not available over the remote WebUI');
    }

    // ksu.httpRequest(optionsJson, callbackName): the same call the app's HttpBridge answers, made by the device through
    // POST /api/http. The callback gets (code, body, metaJson) like the APK one. httpDownload (geo assets, which end in
    // a root shell) is not offered remotely.
    function httpRequest(optionsJson, cbId) {
        var cb = window[cbId];
        if (typeof cb !== 'function') return;
        var err = function (m) { cb(1, '', JSON.stringify({ ok: false, error: m })); };
        var o;
        try { o = JSON.parse(optionsJson || '{}'); } catch (e) { return err('bad options'); }
        xhr('POST', '/api/http', o, true, function (r) {
            if (r.meta === undefined) return err(r.error || 'request failed');
            cb(r.code | 0, String(r.body == null ? '' : r.body), String(r.meta || '{}'));
        });
    }

    var store = null;
    try { store = window.localStorage; } catch (e) { /* blocked */ }
    window.ksu = {
        exec: exec,
        httpRequest: httpRequest,
        mode: function () { return info.mode; },
        moddir: function () { return MOD; },
        datadir: function () { return DATA; },
        stubdir: function () { return info.stubdir; },
        socksLoopback: function () { return info.socks; },
        sdk: function () { return 0; },
        listPackages: function () { return '[]'; },
        getPackagesInfo: function () { return '[]'; },
        getAppSettings: function () { try { return store ? (store.getItem('mv_app_settings') || '') : ''; } catch (e) { return ''; } },
        setAppSettings: function (j) { try { if (store) store.setItem('mv_app_settings', String(j)); } catch (e) { /* ignore */ } },
        toast: function () { },
        openUrl: function (u) { if (/^https?:\/\//i.test(u)) window.open(u, '_blank', 'noopener'); }
    };
    window.MV_REMOTE = { xhr: xhr, fileKey: fileKey, info: info };

    // a small logout link
    document.addEventListener('DOMContentLoaded', function () {
        var a = document.createElement('a');
        a.href = '#'; a.textContent = /^vi/i.test(navigator.language || '') ? 'Đăng xuất' : 'Log out';
        a.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:99999;font:12px system-ui,sans-serif;padding:4px 8px;border-radius:8px;background:rgba(0,0,0,.55);color:#fff;text-decoration:none';
        a.addEventListener('click', function (e) {
            e.preventDefault();
            xhr('POST', '/api/logout', {}, true, function () { try { sessionStorage.removeItem('mv_csrf'); } catch (x) { /* ignore */ } location.replace('/login.html'); });
        });
        document.body.appendChild(a);
    });
})();
