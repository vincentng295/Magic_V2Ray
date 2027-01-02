// First-run interface chooser: shown once, until an interface has been saved (new install or upgrade).
(function () {
    'use strict';
    var T = window.MVTheme;
    if (!T || T.hasUiChoice() || window.MV_REMOTE) return;

    // Small drawings of each layout (viewBox 60 x 110). c: 'fg' text, 'card' surface, 'hi' accent.
    function r(x, y, w, h, c, rx) { return '<rect class="uip-' + (c === 'card' ? 'soft' : c) + '" x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="' + (rx === undefined ? 2 : rx) + '"/>'; }
    function lines(ys) { return ys.map(function (y) { return r(9, y, 26, 3, 'fg') + r(9, y + 5, 36, 2, 'card', 1); }).join(''); }
    var buttons = r(6, 24, 23, 9, 'card', 4) + r(31, 24, 23, 9, 'hi', 4);
    var art = {
        classic: r(6, 7, 28, 5, 'fg') + r(46, 6, 8, 1.5, 'fg', 0) + r(46, 9, 8, 1.5, 'fg', 0) + r(46, 12, 8, 1.5, 'fg', 0) +
            buttons + r(4, 39, 52, 66, 'box', 4) + lines([46, 62, 78]),
        bottombar: r(6, 7, 28, 5, 'fg') + buttons + r(4, 39, 52, 22, 'box', 7) + r(4, 65, 52, 22, 'box', 7) + lines([45, 71]) +
            r(0, 93, 60, 17, 'card', 0) + r(7, 97, 12, 7, 'hi', 4) + r(27, 98, 6, 6, 'fg', 3) + r(45, 98, 6, 6, 'fg', 3),
        v2rayng: r(5, 7, 7, 1.5, 'fg', 0) + r(5, 10, 7, 1.5, 'fg', 0) + r(5, 13, 7, 1.5, 'fg', 0) + r(16, 7, 22, 6, 'fg') + r(52, 6, 2, 10, 'fg', 1) +
            r(4, 22, 52, 11, 'card', 6) + r(6, 24, 23, 7, 'hi', 4) + r(4, 40, 2, 13, 'hi', 1) + lines([42, 60, 76]) +
            r(4, 93, 52, 13, 'card', 7) + '<circle class="uip-hi" cx="48" cy="99.5" r="8"/>'
    };

    var pick = T.get().ui;
    var root = document.createElement('div');
    root.className = 'uip';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    function add(parent, tag, cls, text, key) {
        var e = document.createElement(tag);
        e.className = cls;
        if (key) e.setAttribute('data-i18n', key);
        e.textContent = key ? t(key) : text;
        parent.appendChild(e);
        return e;
    }
    var panel = add(root, 'div', 'uip-panel', '');
    add(panel, 'h2', '', '', 'uipick_title');
    add(panel, 'p', '', '', 'uipick_hint');
    var grid = add(panel, 'div', 'uip-grid', '');
    [['classic', '', 'ui_classic'], ['bottombar', '', 'ui_bottombar'], ['v2rayng', 'v2rayNG']].forEach(function (o) {
        var b = add(grid, 'button', 'uip-card', '');
        b.type = 'button';
        b.innerHTML = '<svg viewBox="0 0 60 110" aria-hidden="true">' + art[o[0]] + '</svg>';   // static markup above
        add(b, 'span', '', o[1], o[2]);
        b.setAttribute('aria-pressed', String(o[0] === pick));
        b.onclick = function () {
            pick = o[0];
            grid.querySelectorAll('button').forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        };
    });
    var ok = add(panel, 'button', 'btn btn-primary uip-ok', '', 'uipick_ok');
    ok.type = 'button';
    ok.onclick = function () {
        var changed = pick !== T.get().ui;
        T.set({ ui: pick });                 // saving it is what stops this screen from showing again
        root.remove();
        if (!changed) return;
        try { if (window.ksu && typeof window.ksu.applyUiScale === 'function') { window.ksu.applyUiScale(); return; } } catch (e) { /* fall through */ }
        location.reload();
    };
    document.body.appendChild(root);
})();
