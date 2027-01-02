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

    // Core control and HTTP requests may take a while, a geo download longer still; the rest must answer quickly.
    function timeoutFor(path) {
        if (path === '/api/geo/download') return 660000;
        if (/^\/api\/(proxy\/(start|stop|restart|reload)|http)$/.test(path)) return 90000;
        if (/^\/api\/(probe|geo)\//.test(path)) return 60000;
        return 20000;
    }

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
            x.timeout = timeoutFor(path);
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

    function readLog(lines, cb) {
        xhr('GET', '/api/log?src=xray&lines=' + lines, null, true, function (r) { finish(cb, r.ok ? 0 : 1, r.text, r.error); });
    }
    function clearLog(cb) {
        xhr('DELETE', '/api/log?src=xray', null, true, function (r) { finish(cb, r.ok ? 0 : 1, '', r.error); });
    }

    // Each handler gets the regex groups and the callback(code, out, err).
    var ROUTES = [
        // Log tab: root reads the service's ring buffer, non-root tails / truncates the log file
        [new RegExp("^(" + WORD + ")\\s+proxy_control\\s+log_read\\s+([0-9]{1,4})$"), function (m, cb) {
            if (unq(m[1]) !== MOD + '/bin/xhuskydg_helper') return finish(cb, NOPE, '', 'not allowed');
            readLog(m[2], cb);
        }],
        [new RegExp("^(" + WORD + ")\\s+proxy_control\\s+log_flush$"), function (m, cb) {
            if (unq(m[1]) !== MOD + '/bin/xhuskydg_helper') return finish(cb, NOPE, '', 'not allowed');
            clearLog(cb);
        }],
        [new RegExp("^tail -n ([0-9]{1,4}) " + WORD + " 2>/dev/null$"), function (m, cb) { readLog(m[1], cb); }],
        [new RegExp("^: > (" + WORD + ")$"), function (m, cb) {
            if (!/\/logs\/xray\.log$/.test(unq(m[1]))) return finish(cb, NOPE, '', 'not allowed');
            clearLog(cb);
        }],
        // WireGuard editor, "Generate WARP account" (PC backend only): same text as `xray wg genkey` prints
        [new RegExp("^(" + WORD + ")\\s+wg\\s+genkey$"), function (m, cb) {
            if (window.MV_REMOTE.info.platform !== 'pc' || unq(m[1]) !== MOD + '/bin/xray') {
                return finish(cb, NOPE, '', 'not available over the remote WebUI');
            }
            xhr('POST', '/api/wg/genkey', {}, true, function (r) {
                if (!r.ok) return finish(cb, 1, '', r.error);
                finish(cb, 0, 'PrivateKey: ' + r.privateKey + '\nPassword (PublicKey): ' + r.publicKey + '\n', '');
            });
        }],
        // Latency tab (root): heartbeat + latest result + interface addresses in one command
        [new RegExp("^\\[ -f " + WORD + " \\] && date \\+%s > " + WORD + "; cat " + WORD + " 2>/dev/null; echo '___ADDR_INFO_SPLIT___'; "), function (m, cb) {
            xhr('GET', '/api/latency', null, true, function (r) {
                finish(cb, r.ok ? 0 : 1, (r.time || '') + '\n___ADDR_INFO_SPLIT___\n' + (r.addr || ''), r.error);
            });
        }],
        [/^\[ -f '[^']*\/run\/time_res' \] && echo 1 \|\| echo 0$/, function (m, cb) {
            xhr('GET', '/api/latency', null, true, function (r) { finish(cb, 0, r.running ? '1' : '0', ''); });
        }],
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
        // cat <file> 2>/dev/null [|| echo <fallback>]
        [new RegExp("^cat\\s+(" + WORD + ")\\s+2>/dev/null(?:\\s*\\|\\|\\s*echo\\s*(" + WORD + "?))?\\s*$"),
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
        // ---- Geo databases (geoassets.js): list / delete / rename / install a downloaded file -> /api/geo/*
        [new RegExp("^cd (" + WORD + ") 2>/dev/null \\|\\| exit 0\nfor f in \\*\\.dat; do[\\s\\S]*$"), function (m, cb) {
            if (unq(m[1]) !== DATA + '/location_assets') return finish(cb, NOPE, '', 'not allowed');
            xhr('GET', '/api/geo', null, true, function (r) { finish(cb, 0, r.ok ? r.text : '', r.error); });
        }],
        [new RegExp("^rm -f (" + WORD + ")/(" + WORD + ")\n[\\s\\S]*echo ok$"), function (m, cb) {
            if (unq(m[1]) !== DATA + '/location_assets') return finish(cb, NOPE, '', 'not allowed');
            xhr('POST', '/api/geo/delete', { name: unq(m[2]) }, true, function (r) { finish(cb, r.ok ? 0 : 1, r.ok ? 'ok' : '', r.error); });
        }],
        [new RegExp("^cd (" + WORD + ") 2>/dev/null \\|\\| \\{ echo FAIL; exit 0; \\}\n\\[ -e (" + WORD + ") \\] \\|\\| \\[ -L " + WORD + " \\] && \\{ echo EXISTS; exit 0; \\}\nmv (" + WORD + ") (" + WORD + ") && echo OK \\|\\| echo FAIL[\\s\\S]*$"), function (m, cb) {
            if (unq(m[1]) !== DATA + '/location_assets') return finish(cb, NOPE, '', 'not allowed');
            xhr('POST', '/api/geo/rename', { from: unq(m[3]), to: unq(m[4]) }, true, function (r) { finish(cb, 0, r.result || 'FAIL', r.error); });
        }],
        // the move into the geo directory after ksu.httpDownload (the file is in the server's download folder)
        [new RegExp("^umask 022\nmkdir -p (" + WORD + ") && chmod 755 " + WORD + "\ncp -f (" + WORD + ") (" + WORD + ") \\|\\| \\{[\\s\\S]*$"), function (m, cb) {
            var dir = DATA + '/location_assets', tmp = unq(m[3]);
            if (unq(m[1]) !== dir || tmp.indexOf(dir + '/') !== 0 || !/\.new$/.test(tmp)) return finish(cb, NOPE, '', 'not allowed');
            var name = tmp.slice(dir.length + 1, -4);
            xhr('POST', '/api/geo/install', { src: unq(m[2]), name: name }, true, function (r) { finish(cb, 0, r.result || 'FAIL_DL', r.error); });
        }],
        // `timeout N '<moddir>/bin/xhuskydg_helper' tcping 'host[,host]' PORT MS 2>/dev/null` (node TCPing, pre-check of Get flag)
        [new RegExp("^timeout\\s+[0-9]+\\s+(" + WORD + ")\\s+tcping\\s+(" + WORD + ")\\s+([0-9]{1,5})\\s+([0-9]{1,5})(?:\\s+2>/dev/null)?\\s*$"), function (m, cb) {
            if (unq(m[1]) !== MOD + '/bin/xhuskydg_helper') return finish(cb, NOPE, '', 'not allowed');
            xhr('POST', '/api/tcping', { host: unq(m[2]), port: +m[3], timeoutMs: +m[4] }, true, function (r) {
                finish(cb, r.ok ? 0 : 1, r._status === 0 || r.ms === undefined ? '-1' : String(r.ms), r.error);
            });
        }],
        // Network tab, upstream interface list (PC backend only; Android's remote server has no such call)
        [/^for i in \/sys\/class\/net\/\*; do /, function (m, cb) {
            if (window.MV_REMOTE.info.platform !== 'pc') return finish(cb, NOPE, '', 'not available over the remote WebUI');
            xhr('GET', '/api/net/ifaces', null, true, function (r) { finish(cb, r.ok ? 0 : 1, r.text, r.error); });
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

    // ksu.httpDownload(optionsJson, callbackName): only the geo database download uses it. The server downloads into its own
    // folder and the callback gets (code, path, metaJson); the following "move into place" command is routed to /api/geo/install.
    function httpDownload(optionsJson, cbId) {
        var cb = window[cbId];
        if (typeof cb !== 'function') return;
        var err = function (m) { cb(1, '', JSON.stringify({ ok: false, error: m })); };
        var o;
        try { o = JSON.parse(optionsJson || '{}'); } catch (e) { return err('bad options'); }
        xhr('POST', '/api/geo/download', { url: o.url, maxRedirects: o.maxRedirects }, true, function (r) {
            if (r.meta === undefined) return err(r.error || 'download failed');
            cb(r.code | 0, String(r.path || ''), String(r.meta || '{}'));
        });
    }

    // ksu.importGeoFile(target, callbackName): the browser's file picker; the file goes up in pieces (a database can be 20+ MB).
    // Callback: (0, name, '') | (1, name, reason) ('cancelled' when the dialog was dismissed).
    function importGeoFile(target, cbId) {
        var cb = window[cbId];
        if (typeof cb !== 'function') return;
        var inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = '.dat';
        inp.style.display = 'none';
        document.body.appendChild(inp);
        var settled = false;
        function done(code, name, why) {
            if (settled) return;
            settled = true;
            try { document.body.removeChild(inp); } catch (e) { /* gone */ }
            cb(code, name || '', why || '');
        }
        function upload(file, name) {
            var CH = 3 * 1024 * 1024, off = 0;
            (function next() {
                var end = Math.min(off + CH, file.size), last = end >= file.size;
                var fr = new FileReader();
                fr.onerror = function () { done(1, name, 'cannot read the file'); };
                fr.onload = function () {
                    var data = String(fr.result).replace(/^[^,]*,/, '');
                    xhr('POST', '/api/geo/chunk', { name: name, offset: off, data: data, last: last }, true, function (r) {
                        if (r._status === 0) return done(1, name, 'network error');
                        if (!last) { if (!r.ok) return done(1, name, r.error || 'upload failed'); off = end; return next(); }
                        if (r.result === 'OK') return done(0, name, '');
                        done(1, name, r.result === 'FAIL_FORMAT' ? 'not a geo database' : r.result === 'FAIL_SIZE' ? 'file too small'
                            : (r.error || 'install failed'));
                    });
                };
                fr.readAsDataURL(file.slice(off, end));
            })();
        }
        inp.addEventListener('change', function () {
            var f = inp.files && inp.files[0];
            if (!f) return done(1, '', 'cancelled');
            var name = target || f.name;
            if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.dat$/.test(name)) return done(1, name, 'invalid file name');
            upload(f, name);
        });
        inp.addEventListener('cancel', function () { done(1, '', 'cancelled'); });
        // browsers without the 'cancel' event: the page regains focus when the dialog closes; no file by then = dismissed
        window.addEventListener('focus', function once() {
            window.removeEventListener('focus', once);
            setTimeout(function () { if (!settled && !(inp.files && inp.files.length)) done(1, '', 'cancelled'); }, 1500);
        });
        inp.click();
    }

    // ksu.exportLogs(filesJson, callbackName): the device builds the zip and the browser downloads it.
    // Callback: (0, fileName, '') | (1, '', reason).
    function exportLogs(filesJson, cbId) {
        var cb = window[cbId];
        if (typeof cb !== 'function') return;
        var fail = function (why) { cb(1, '', String(why)); };
        var files;
        try { files = JSON.parse(filesJson || '{}'); } catch (e) { return fail('bad files'); }
        var x = new XMLHttpRequest();
        x.open('POST', '/api/logs/export', true);
        x.setRequestHeader('Content-Type', 'application/json');
        var c = csrf();
        if (c) x.setRequestHeader('X-MV-CSRF', c);
        x.responseType = 'blob';
        x.timeout = 180000;                       // several shell commands run on the device
        x.onerror = function () { fail('network error'); };
        x.ontimeout = function () { fail('timeout'); };
        x.onabort = function () { fail('aborted'); };
        x.onload = function () {
            if (x.status === 401) { location.replace('/login.html'); return; }
            if (x.status === 200) return save(x.response);
            var fr = new FileReader();            // an error reply is JSON inside the blob
            fr.onload = function () {
                var why = 'HTTP ' + x.status;
                try { why = JSON.parse(fr.result).error || why; } catch (e) { /* keep the status */ }
                fail(why);
            };
            fr.readAsText(x.response);
        };
        function save(blob) {
            var d = new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; };
            var name = 'MagicV2Ray_logs_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' +
                p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.zip';
            var url = URL.createObjectURL(blob), a = document.createElement('a');
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
            cb(0, name, '');
        }
        x.send(JSON.stringify({ files: files }));
    }

    // Installed apps for the pickers (Exclude apps, routing rules by app): one synchronous request, kept for the page's life.
    var appsCache = null;
    function apps() {
        if (appsCache) return appsCache;
        var r = xhr('GET', '/api/apps', null, false);
        appsCache = r && r.ok && Array.isArray(r.apps) ? r.apps : [];
        return appsCache;
    }
    function listPackages(type) {
        return JSON.stringify(apps().filter(function (a) {
            return type === 'user' ? !a.isSystem : type === 'system' ? !!a.isSystem : true;
        }).map(function (a) { return a.packageName; }));
    }
    function getPackagesInfo(namesJson) {
        var want = {};
        try { JSON.parse(namesJson || '[]').forEach(function (n) { want[n] = true; }); } catch (e) { return '[]'; }
        return JSON.stringify(apps().filter(function (a) { return want[a.packageName]; }));
    }

    // <img src="ksu://icon/<package>"> (the APK's own scheme) -> the server's icon endpoint
    try {
        var srcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
        if (srcDesc && srcDesc.set) {
            Object.defineProperty(HTMLImageElement.prototype, 'src', {
                configurable: true, enumerable: srcDesc.enumerable, get: srcDesc.get,
                set: function (v) {
                    v = String(v);
                    if (v.indexOf('ksu://icon/') === 0) v = '/api/app/icon/' + encodeURIComponent(v.slice(11));
                    srcDesc.set.call(this, v);
                }
            });
        }
    } catch (e) { /* icons stay blank */ }

    var store = null;
    try { store = window.localStorage; } catch (e) { /* blocked */ }
    window.ksu = {
        exec: exec,
        httpRequest: httpRequest,
        httpDownload: httpDownload,
        importGeoFile: importGeoFile,
        // the desktop backend has no such endpoint
        exportLogs: info.platform === 'pc' ? undefined : exportLogs,
        mode: function () { return info.mode; },
        moddir: function () { return MOD; },
        datadir: function () { return DATA; },
        // non-root reports no run dir (""): fall back to <files>/stubs, where NonRootEnv keeps it, so STUB_DIR is never empty
        stubdir: function () { return info.stubdir || DATA.replace(/\/[^\/]*$/, '') + '/stubs'; },
        // vars.js calls this at load time in non-root mode. A remote browser has no external-session override files
        // (nothing under this path is reachable through the API), so it only has to be a string.
        overrideDir: function () { return DATA.replace(/\/[^\/]*$/, '') + '/override'; },
        socksLoopback: function () { return info.socks; },
        sdk: function () { return 0; },
        // PC: the Traffic tab reads the TUN's own counters.
        trafficStats: info.platform !== 'pc' ? undefined : function () {
            var r = xhr('GET', '/api/traffic/host', null, false);
            return JSON.stringify(r && r.ok ? r : null);
        },
        // MASQUE WARP: P-256 pair from the PC backend (WebCrypto is missing when the page comes over plain HTTP)
        warpP256Key: info.platform !== 'pc' ? undefined : function () {
            return new Promise(function (resolve, reject) {
                xhr('POST', '/api/warp/p256', {}, true, function (r) {
                    if (r.ok) resolve({ privateKey: r.privateKey, publicKey: r.publicKey });
                    else reject(new Error(r.error || 'key generation failed'));
                });
            });
        },
        listPackages: listPackages,
        getPackagesInfo: getPackagesInfo,
        getAppSettings: function () { try { return store ? (store.getItem('mv_app_settings') || '') : ''; } catch (e) { return ''; } },
        setAppSettings: function (j) { try { if (store) store.setItem('mv_app_settings', String(j)); } catch (e) { /* ignore */ } },
        toast: function () { },
        openUrl: function (u) {
            if (!/^https?:\/\//i.test(u)) return;
            if (info.platform === 'pc') xhr('POST', '/api/open', { url: u }, true);   // the real browser
            else window.open(u, '_blank', 'noopener');
        }
    };
    window.MV_REMOTE = { xhr: xhr, fileKey: fileKey, info: info };

    // Clipboard: browsers only offer navigator.clipboard on HTTPS / localhost, and this page is usually plain HTTP.
    // Copy falls back to execCommand; reading is impossible there, so the user pastes into a box.
    function clipDialog(value, forPaste) {
        var vi = /^vi/i.test(navigator.language || '');
        return new Promise(function (resolve, reject) {
            var d = document.createElement('dialog'), p = document.createElement('p'), ta = document.createElement('textarea');
            d.style.cssText = 'width:min(90vw,480px);border-radius:12px;padding:12px';
            p.textContent = forPaste ? (vi ? 'Dán nội dung vào đây rồi bấm OK' : 'Paste here, then press OK')
                : (vi ? 'Hãy sao chép thủ công' : 'Copy this manually');
            ta.value = value;
            ta.style.cssText = 'width:100%;height:160px;box-sizing:border-box';
            d.appendChild(p);
            d.appendChild(ta);
            function button(label, ok) {
                var b = document.createElement('button');
                b.textContent = label;
                b.style.cssText = 'margin:8px 8px 0 0;padding:6px 16px';
                b.onclick = function () { d.close(ok ? 'ok' : ''); };
                d.appendChild(b);
            }
            button('OK', true);
            button(vi ? 'Hủy' : 'Cancel', false);
            d.addEventListener('close', function () {
                d.remove();
                if (d.returnValue === 'ok') resolve(ta.value); else reject(new Error('cancelled'));
            });
            document.body.appendChild(d);
            d.showModal();
            ta.select();
        });
    }
    function copyText(text) {
        var ta = document.createElement('textarea');
        var host = document.querySelector('dialog[open]') || document.body;
        ta.value = String(text);
        ta.style.cssText = 'position:fixed;opacity:0';
        host.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { /* refused */ }
        ta.remove();
        return ok ? Promise.resolve() : clipDialog(String(text), false).then(function () { });
    }
    if (!navigator.clipboard) {
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: copyText, readText: function () { return clipDialog('', true); } }
        });
    }

    // a small logout link
    document.addEventListener('DOMContentLoaded', function () {
        var a = document.createElement('a');
        a.href = '#'; a.textContent = /^vi/i.test(navigator.language || '') ? 'Đăng xuất' : 'Log out';
        if (info.platform === 'pc' && !info.auth) return;    // local token session, nothing to log out of
        a.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:99999;font:12px system-ui,sans-serif;padding:4px 8px;border-radius:8px;background:rgba(0,0,0,.55);color:#fff;text-decoration:none';
        a.addEventListener('click', function (e) {
            e.preventDefault();
            xhr('POST', '/api/logout', {}, true, function () { try { sessionStorage.removeItem('mv_csrf'); } catch (x) { /* ignore */ } location.replace('/login.html'); });
        });
        document.body.appendChild(a);
    });
})();
