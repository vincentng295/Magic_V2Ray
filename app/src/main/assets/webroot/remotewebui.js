// "Expose WebUI" box of the App settings tab. Only in the APK (window.ksu.remoteWebGet): the remote page itself
// has no such bridge, so a remote browser cannot reconfigure the listener (it can change its password through
// /api/account, which asks for the current one).
//
// The toggle starts / stops listening at once. Turning it ON without a stored user name and password opens the
// dialog first; cancelling it puts the toggle back. The dialog also edits user, password, address and port.
(function () {
    'use strict';
    var k = window.ksu, $ = function (id) { return document.getElementById(id); };
    if (!k || typeof k.remoteWebGet !== 'function') return;
    var state = { hasPassword: false, user: '', bind: '0.0.0.0,::', port: 8080, enabled: false };
    var pendingEnable = false;

    function tr(key, fb) { try { var v = window.t && window.t(key); return v && v !== key ? v : fb; } catch (e) { return fb; } }
    function call(fn, arg, cb) {
        var id = 'cb_rw_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        window[id] = function (json) { delete window[id]; var r = {}; try { r = JSON.parse(json); } catch (e) { /* {} */ } cb(r); };
        if (arg === null) k[fn](id); else k[fn](arg, id);
    }
    function paint(r) {
        state = { hasPassword: !!r.hasPassword, user: r.user || '', bind: r.bind || '0.0.0.0,::', port: r.port || r.defaultPort || 8080, enabled: !!r.enabled };
        $('rw-enabled').checked = state.enabled;
        $('rw-summary').textContent = state.bind + ':' + state.port + (state.user ? ' - ' + state.user : '');
        $('rw-status').textContent = state.enabled
            ? (r.listening ? tr('remote_status_up', 'Listening') + ' ' + state.bind + ':' + state.port
                           : tr('remote_status_down', 'Not listening') + (r.log ? ' - ' + r.log : ''))
            : '';
    }
    function load(cb) { call('remoteWebGet', null, function (r) { paint(r); if (cb) cb(); }); }
    function reload() { load(); setTimeout(load, 2500); setTimeout(load, 6000); }   // the daemon / service needs a moment to (re)bind

    function apply(body, done) {
        call('remoteWebApply', JSON.stringify(body), function (r) { done(r); });
    }
    function openDialog(enableAfter) {
        pendingEnable = !!enableAfter;
        $('rw-user').value = state.user; $('rw-pass').value = '';
        $('rw-bind').value = state.bind; $('rw-port').value = state.port;
        $('rw-msg').textContent = '';
        $('remote-web-modal').style.display = 'block';
        $(state.hasPassword ? 'rw-pass' : 'rw-user').focus();
    }
    function closeDialog() { $('remote-web-modal').style.display = 'none'; }

    function init() {
        if (!$('remote-web-box')) return;
        $('remote-web-box').style.display = '';
        load();

        $('rw-enabled').addEventListener('change', function () {
            var on = $('rw-enabled').checked;
            if (on && !state.hasPassword) { $('rw-enabled').checked = false; openDialog(true); return; }
            $('rw-enabled').disabled = true;
            apply({ enabled: on, user: state.user, bind: state.bind, port: state.port }, function (r) {
                $('rw-enabled').disabled = false;
                if (!r.ok) { $('rw-enabled').checked = !on; $('rw-status').textContent = r.error || 'error'; return; }
                state.enabled = on;
                reload();
            });
        });
        $('rw-config').addEventListener('click', function () { openDialog(false); });
        $('rw-cancel').addEventListener('click', function () { pendingEnable = false; closeDialog(); });
        $('rw-ok').addEventListener('click', function () {
            var enable = pendingEnable || state.enabled;
            var body = { enabled: enable, bind: $('rw-bind').value, port: parseInt($('rw-port').value, 10) || 0,
                         user: $('rw-user').value, password: $('rw-pass').value };
            if (!state.hasPassword && !body.password) { $('rw-msg').textContent = tr('remote_need_login', 'A user name and a password are required.'); return; }
            $('rw-ok').disabled = true;
            apply(body, function (r) {
                $('rw-ok').disabled = false;
                if (!r.ok) { $('rw-msg').textContent = r.error || 'error'; return; }
                pendingEnable = false;
                closeDialog();
                reload();
            });
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
