// "Expose WebUI" box of the App settings tab. Only in the APK (window.ksu.remoteWebGet): the remote page itself
// has no such bridge, so a remote browser cannot reconfigure the listener (it can change its password through
// /api/account, which asks for the current one).
(function () {
    'use strict';
    var k = window.ksu, $ = function (id) { return document.getElementById(id); };
    if (!k || typeof k.remoteWebGet !== 'function') return;
    function tr(key, fb) { try { var v = window.t && window.t(key); return v && v !== key ? v : fb; } catch (e) { return fb; } }
    function call(fn, arg, cb) {
        var id = 'cb_rw_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        window[id] = function (json) { delete window[id]; var r = {}; try { r = JSON.parse(json); } catch (e) { /* {} */ } cb(r); };
        if (arg === null) k[fn](id); else k[fn](arg, id);
    }
    function load() {
        call('remoteWebGet', null, function (r) {
            $('rw-enabled').checked = !!r.enabled;
            $('rw-bind').value = r.bind || '0.0.0.0';
            $('rw-port').value = r.port || r.defaultPort || 8080;
            $('rw-user').value = r.user || '';
            $('rw-pass').value = '';
            $('rw-status').textContent = r.enabled ? (r.listening ? tr('remote_status_up', 'Listening') : tr('remote_status_down', 'Not listening') + (r.log ? ' - ' + r.log : '')) : '';
        });
    }
    function init() {
        if (!$('remote-web-box')) return;
        $('remote-web-box').style.display = '';
        load();
        $('rw-save').addEventListener('click', function () {
            var body = { enabled: $('rw-enabled').checked, bind: $('rw-bind').value, port: parseInt($('rw-port').value, 10) || 0,
                         user: $('rw-user').value, password: $('rw-pass').value };
            $('rw-save').disabled = true;
            call('remoteWebApply', JSON.stringify(body), function (r) {
                $('rw-save').disabled = false;
                $('rw-msg').textContent = r.ok ? tr('remote_saved', 'Saved') : (r.error || 'error');
                if (r.ok) setTimeout(load, 2500);              // the daemon / service needs a moment to (re)bind
            });
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
