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
    // ---- wide / landscape: use the free space as a second pane (master-detail)
    //   Home     -> Dashboard full width (nodes in several columns)
    //   Log      -> Log full width
    //   Settings -> settings list | the selected settings page
    // Layout is only a set of classes (mg-left / mg-right / mg-full) on the tab panels; switchTab() is untouched.
    var mq = window.matchMedia ? matchMedia('(orientation: landscape) and (max-height: 600px), (min-width: 900px)') : null;
    var tabs = document.querySelectorAll('.tab-content');
    var hub = document.getElementById('tab-hub'), logTab = document.getElementById('tab-log');
    var lastDetail = 'tab-settings', logPane = false;
    function setCls(el, cls, on) { if (el) el.classList.toggle(cls, on); }
    function layout() {
        var split = !!(mq && mq.matches) && document.documentElement.getAttribute('data-ui') === 'bottombar';
        var id = current(), left = null, right = null, full = null, wantLog = false;
        if (split) {
            if (id === 'tab-hub') {                       // nothing selected yet: open the last (or first) settings page
                if (typeof window.switchTab === 'function') { window.switchTab(lastDetail); return; }
            } else if (id === 'tab-dashboard') {
                full = document.getElementById(id);           // Home uses the full width; its nodes flow into columns
            } else if (id === 'tab-log') {
                full = logTab;
            } else {
                lastDetail = id; left = hub; right = document.getElementById(id);
            }
        }
        for (var i = 0; i < tabs.length; i++) {
            setCls(tabs[i], 'mg-left', tabs[i] === left);
            setCls(tabs[i], 'mg-right', tabs[i] === right);
            setCls(tabs[i], 'mg-full', tabs[i] === full);
        }
        setCls(document.querySelector('.container > header'), 'mg-full', !!full);   // header spans the full width with its page
        var rows = document.querySelectorAll('.mg-hub-row');
        for (var j = 0; j < rows.length; j++) rows[j].classList.toggle('selected', split && rows[j].getAttribute('data-tab') === id);
        // The Log panel beside the Dashboard needs the same live refresh the Log tab has.
        if (wantLog && !logPane) { logPane = true; if (typeof window.startLogAutoRefresh === 'function') window.startLogAutoRefresh(); }
        else if (!wantLog && logPane) { logPane = false; if (id !== 'tab-log' && typeof window.stopLogAutoRefresh === 'function') window.stopLogAutoRefresh(); }
    }
    function sync() {
        layout();
        var id = current();
        // Bottom bar: the app header (title, status, Start/Stop) is shown on Home only (see style.css).
        document.documentElement.classList.toggle('mg-no-header', id !== 'tab-dashboard');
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
    if (mq) { try { mq.addEventListener('change', sync); } catch (e) { mq.addListener(sync); } }
    sync();
})();
