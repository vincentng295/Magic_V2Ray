// Back navigation for the WebUI, built on the History API.
//
// Every tab change and every opened modal pushes one history entry, so the system Back button
// (MainActivity.onBackPressed -> WebView.goBack) first closes the top-most modal, then walks back
// through the tabs visited, and only when nothing is left does the app go to the background.
//
// `entries` is what the history above the base page should look like. The real history is brought
// in line by sync(), one step at a time: history.go() is asynchronous, and a pushState() made while
// it is still in flight gets undone by it, after which a later back leaves the WebUI altogether
// (e.g. menu -> "Edit" closes one overlay and opens another in the same turn).
(function () {
    'use strict';
    if (!window.history || typeof history.pushState !== 'function') return;

    // Modals closed by calling a global function / by clicking a button (so promises resolve,
    // temporary state is reset, ...). Anything else visible gets display:none as a last resort.
    var CLOSE_FN = {
        'edit-node-modal': 'backEditNodeModal',          // asks to save when edited
        'proxy-chain-modal': 'closeProxyChainModal',
        'import-routing-modal': 'closeImportRoutingModal',
        'routing-rule-modal': 'closeRoutingRuleModal',
        'hosts-modal': 'closeHostModal',
        'dns-modal': 'closeDnsModal',
        'edit-sub-modal': 'closeEditSubModal',
        'add-provider-modal': 'closeAddProviderModal',
        'add-category-modal': 'closeAddCategoryModal',
        'move-node-modal': 'closeMoveNodeModal',
        'policy-group-modal': 'closePolicyGroupModal',
        'sio-modal': 'closeSettingsIoModal',
        'geo-download-modal': 'geoCloseDownload',
        'action-menu-overlay': 'closeActionMenu'
    };
    var CLOSE_BTN = {
        'confirm-modal-overlay': 'confirm-modal-cancel',
        'traffic-limit-overlay': 'traffic-limit-cancel',
        'update-modal-overlay': 'update-modal-x',
        'test-log-overlay': 'test-log-x',
        'ext-modal-overlay': 'ext-modal-cancel',          // Back = Deny
        'access-help-overlay': 'access-help-close',
        'color-picker-modal': 'cp-cancel'
    };
    var OVERLAYS = Object.keys(CLOSE_FN).concat(Object.keys(CLOSE_BTN));   // loading-overlay is never dismissible

    var entries = [];          // [{kind:'tab'|'modal', id}]
    var depth = 0;             // history entries really above the base page
    var traveling = false;     // our own history.go() has not landed yet
    var scheduled = false;
    var currentTab = null;

    function activeTab() {
        var el = document.querySelector('.tab-content.active');
        return el ? el.id : null;
    }

    function isShown(el) {
        return !!el && getComputedStyle(el).display !== 'none';
    }

    // Deferred, so that everything one click opens and closes is seen together.
    function schedule() {
        if (scheduled) return;
        scheduled = true;
        setTimeout(sync, 0);
    }

    function sync() {
        scheduled = false;
        if (traveling) return;              // popstate calls us again
        try {
            if (depth > entries.length) {
                traveling = true;
                history.go(entries.length - depth);
                return;
            }
            while (depth < entries.length) {
                history.pushState({ mv: depth + 1 }, '');
                depth++;
            }
        } catch (e) {
            traveling = false;
        }
    }

    function push(kind, id) {
        entries.push({ kind: kind, id: id });
        schedule();
    }

    function find(id) {
        for (var i = entries.length - 1; i >= 0; i--) {
            if (entries[i].kind === 'modal' && entries[i].id === id) return i;
        }
        return -1;
    }

    function dismiss(id) {
        var el = document.getElementById(id);
        if (!isShown(el)) return;
        try {
            var fn = CLOSE_FN[id] && window[CLOSE_FN[id]];
            if (typeof fn === 'function') {
                // 'stay': the page keeps the modal open (e.g. an unsaved-changes prompt). Its entry is gone now;
                // the page calls mvKeepModal() if it ends up staying open.
                if (fn() === 'stay') return;
            }
            else if (CLOSE_BTN[id]) {
                var b = document.getElementById(CLOSE_BTN[id]);
                if (b) b.click();
            }
        } catch (e) { /* fall through to the hard close */ }
        if (isShown(el)) el.style.display = 'none';
    }

    // ---- tabs --------------------------------------------------------------------------------

    var rawSwitchTab = window.switchTab;
    if (typeof rawSwitchTab === 'function') {
        window.switchTab = function (tabId, evt) {
            var r = rawSwitchTab.apply(this, arguments);
            var now = activeTab();
            if (now && now !== currentTab) {
                currentTab = now;
                // Modals do not survive a tab change made by code (e.g. a deep link).
                push('tab', now);
            }
            return r;
        };
    }

    // ---- modals ------------------------------------------------------------------------------

    function onOverlayChange(el) {
        var id = el.id;
        var shown = isShown(el);
        var live = find(id);
        if (shown && live < 0) {
            push('modal', id);
        } else if (!shown && live >= 0) {       // closed by the page: take our entry back
            entries.splice(live, 1);
            schedule();
        }
    }

    function watchOverlays() {
        var mo = new MutationObserver(function (list) {
            var seen = [];
            list.forEach(function (m) {
                if (seen.indexOf(m.target) < 0) { seen.push(m.target); onOverlayChange(m.target); }
            });
        });
        OVERLAYS.forEach(function (id) {
            var el = document.getElementById(id);
            if (!el) return;
            mo.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
            if (isShown(el)) onOverlayChange(el);
        });
    }

    // ---- Back --------------------------------------------------------------------------------

    // The user (or other code) stepped back one entry.
    function goneBack() {
        var e = entries.pop();
        if (!e) return;
        if (e.kind === 'modal') {
            dismiss(e.id);                                    // the observer finds no entry: no-op
        } else {
            // back to the tab below this entry (the base page is the dashboard)
            var prev = 'tab-dashboard';
            for (var i = entries.length - 1; i >= 0; i--) {
                if (entries[i].kind === 'tab') { prev = entries[i].id; break; }
            }
            currentTab = prev;
            rawSwitchTab(prev);
        }
    }

    window.addEventListener('popstate', function () {
        depth = (history.state && history.state.mv) || 0;
        if (traveling) {
            traveling = false;
        } else {
            while (entries.length > depth) goneBack();
        }
        schedule();
    });

    // Re-adds the history entry of a modal that stayed open after Back (nothing to do if it closed).
    window.mvKeepModal = function (id) {
        if (isShown(document.getElementById(id)) && find(id) < 0) push('modal', id);
    };

    function init() {
        currentTab = activeTab();
        try { history.replaceState({ mv: 0 }, ''); } catch (e) { /* ignore */ }
        watchOverlays();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
