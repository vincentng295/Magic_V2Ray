// Bottom navigation bar (Home / Log / Settings). Only visible when html[data-ui="bottombar"],
// i.e. App settings > App interface = "Bottom bar". It reuses switchTab(), so unsaved-form guards,
// Back-button history (backnav.js) and per-tab start/stop hooks all keep working.
// Home = Dashboard, Log = Xray Log, Settings = a hub (#tab-hub) that lists every other tab.
(function () {
    'use strict';
    var nav = document.getElementById('mg-nav');
    if (!nav) return;
    var btns = nav.querySelectorAll('button[data-mg]');

    function current() {
        var el = document.querySelector('.tab-content.active');
        return el ? el.id : 'tab-dashboard';
    }
    function sync() {
        var id = current();
        var key = (id === 'tab-dashboard' || id === 'tab-log') ? id : 'tab-hub';
        for (var i = 0; i < btns.length; i++) {
            var on = btns[i].getAttribute('data-mg') === key;
            btns[i].classList.toggle('active', on);
            if (on) btns[i].setAttribute('aria-current', 'page'); else btns[i].removeAttribute('aria-current');
        }
    }
    // switchTab, Back navigation and restores all just flip the "active" class: watch that.
    var mo = new MutationObserver(sync);
    document.querySelectorAll('.tab-content').forEach(function (el) {
        mo.observe(el, { attributes: true, attributeFilter: ['class'] });
    });
    sync();
})();
