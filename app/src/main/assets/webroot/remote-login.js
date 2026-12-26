// Login page of the remote WebUI. Posts the credentials to /api/login (JSON); the session itself is an
// HttpOnly cookie, so this script only keeps the CSRF token for the main page.
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    var T = {
        en: { sub: 'Sign in to the control board', user: 'User name', pass: 'Password', go: 'Sign in', remember: 'Remember user name and password', empty: 'Enter the user name and the password.', net: 'Cannot reach the server.' },
        vi: { sub: 'Đăng nhập vào bảng điều khiển', user: 'Tên đăng nhập', pass: 'Mật khẩu', go: 'Đăng nhập', remember: 'Nhớ tài khoản và mật khẩu', empty: 'Nhập tên đăng nhập và mật khẩu.', net: 'Không kết nối được tới máy chủ.' }
    };
    var lang = /^vi/i.test(navigator.language || '') ? 'vi' : 'en', L = T[lang];
    document.documentElement.lang = lang;
    $('sub').textContent = L.sub; $('l-user').textContent = L.user; $('l-pass').textContent = L.pass; $('go').textContent = L.go;
    $('l-remember').textContent = L.remember;

    try {
        var saved = JSON.parse(localStorage.getItem('mv_login'));
        if (saved) { $('user').value = saved.u; $('pass').value = saved.p; $('remember').checked = true; }
    } catch (e) { /* storage blocked */ }
    $('remember').addEventListener('change', function () {
        if (!this.checked) { try { localStorage.removeItem('mv_login'); } catch (e) { /* storage blocked */ } }
    });

    function submit() {
        var u = $('user').value.trim(), p = $('pass').value;
        if (!u || !p) { $('msg').textContent = L.empty; return; }
        $('go').disabled = true; $('msg').textContent = '';
        var x = new XMLHttpRequest();
        x.open('POST', '/api/login');
        x.setRequestHeader('Content-Type', 'application/json');
        x.onload = function () {
            var r = {};
            try { r = JSON.parse(x.responseText); } catch (e) { /* keep {} */ }
            if (x.status === 200 && r.ok) {
                try { sessionStorage.setItem('mv_csrf', r.csrf); } catch (e) { /* the main page asks /api/session */ }
                try {
                    if ($('remember').checked) localStorage.setItem('mv_login', JSON.stringify({ u: u, p: p }));
                    else localStorage.removeItem('mv_login');
                } catch (e) { /* storage blocked */ }
                location.replace('/');
                return;
            }
            $('go').disabled = false;
            $('pass').value = '';
            $('msg').textContent = r.error || ('HTTP ' + x.status);
        };
        x.onerror = function () { $('go').disabled = false; $('msg').textContent = L.net; };
        x.send(JSON.stringify({ user: u, password: p }));
    }
    $('go').addEventListener('click', submit);
    ['user', 'pass'].forEach(function (id) {
        $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
    });
})();
