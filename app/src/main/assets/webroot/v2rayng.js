// "v2rayNG" interface (html[data-ui="v2rayng"]): top app bar, drawer, category tabs, status bar + FAB.
// It only rearranges the existing DOM and clicks the existing buttons.
(function () {
    'use strict';
    if (document.documentElement.getAttribute('data-ui') !== 'v2rayng') return;
    var $ = function (id) { return document.getElementById(id); };
    function el(tag, cls, text, onclick) {
        var e = document.createElement(tag);
        e.className = cls;
        if (text) e.textContent = text;
        if (onclick) { e.onclick = onclick; if (tag === 'button') e.type = 'button'; }
        return e;
    }
    var box = $('profiles-container'), badge = $('service-status');
    var running = function () { return badge.classList.contains('active'); };
    function close() { document.documentElement.classList.remove('ng-drawer-open', 'ng-menu-open'); }
    function open(cls) { close(); if (typeof closeAllMenus === 'function') closeAllMenus(); document.documentElement.classList.add(cls); }

    var bar = el('div', 'ng-top'), title = el('strong', 'ng-title', 'Magic V2Ray');
    var more = el('button', 'ng-icon', '⋮', function (e) {
        e.stopPropagation();
        menu.textContent = '';
        menu.appendChild(el('button', '', t('btn_start'), function () { toggleService(running() ? 'restart' : 'start'); }));
        box.querySelectorAll('.category-group.ng-cur .category-dropdown-menu button').forEach(function (b) {
            menu.appendChild(el('button', b.className, b.textContent, function () { b.click(); }));
        });
        open('ng-menu-open');
    });
    var plusBtn = $('dash-more-btn'), plus = plusBtn.parentNode;   // reuse the Home "import / add" menu as "+"
    plusBtn.textContent = '+';
    bar.append(el('button', 'ng-icon', '☰', function (e) { e.stopPropagation(); open('ng-drawer-open'); }), title, plus, more);

    var tabs = el('div', 'ng-tabs'), menu = el('div', 'ng-menu'), scrim = el('div', 'ng-scrim', '', close);
    var drawer = el('nav', 'ng-drawer');
    drawer.appendChild(el('h2', '', 'Magic V2Ray'));
    document.querySelectorAll('.tab-menu-item').forEach(function (src) {
        var b = el('button', '', '', function () { close(); src.click(); });
        b.setAttribute('data-i18n', src.getAttribute('data-i18n'));
        b.textContent = src.textContent;
        drawer.appendChild(b);
    });
    drawer.appendChild(document.querySelector('.lang-switcher'));

    var status = el('div', 'ng-status'), info = el('div', 'ng-status-text');
    info.append(badge, $('status-ip'));
    var fab = el('button', 'ng-fab', '▶', function () { toggleService(running() ? 'stop' : 'start'); });
    status.append(info, fab);
    document.body.append(bar, scrim, drawer, menu, status);
    box.parentNode.insertBefore(tabs, box);
    document.addEventListener('click', function () { document.documentElement.classList.remove('ng-menu-open'); });

    var current = '';
    try { current = localStorage.getItem('ng-category') || ''; } catch (e) { /* no storage */ }

    function decorate(item) {
        var actions = item.querySelector('.node-menu-container');
        if (!actions || item.getAttribute('data-ng')) return;
        item.setAttribute('data-ng', '1');
        var meta = item.querySelector('.config-meta'), cut = meta.textContent.indexOf(' | ');
        if (cut > 0) {                                     // address first, protocol under it
            var proto = el('div', 'ng-proto', meta.textContent.slice(0, cut));
            meta.textContent = meta.textContent.slice(cut + 3);
            meta.after(proto);
        }
        var kebab = actions.querySelector('.btn-menu-trigger');
        [['menu_copy_payload', '⤴'], ['menu_edit', '✎'], ['menu_delete', '🗑']].forEach(function (a) {
            var src = Array.prototype.find.call(actions.querySelectorAll('.node-dropdown-menu button'),
                function (b) { return b.textContent === t(a[0]); });
            if (!src) return;
            var b = el('button', 'ng-icon ng-act', a[1], function (e) { e.stopPropagation(); src.click(); });
            b.title = src.textContent;
            actions.insertBefore(b, kebab);
        });
    }
    function render() {
        var groups = Array.prototype.slice.call(box.querySelectorAll('.category-group'));
        var names = groups.map(function (g) { return g.dataset.category; });
        if (names.indexOf(current) < 0) {
            var sel = box.querySelector('.category-group .config-item.selected');
            current = sel ? sel.closest('.category-group').dataset.category : names[0] || '';
        }
        tabs.textContent = '';
        groups.forEach(function (g) {
            var name = g.dataset.category, on = name === current;
            g.classList.toggle('ng-cur', on);
            var tab = el('button', on ? 'active' : '', name, function () {
                current = name;
                try { localStorage.setItem('ng-category', name); } catch (e) { /* no storage */ }
                render();
            });
            tab.appendChild(el('span', '', String(g.querySelectorAll('.nodes-list .config-item').length)));
            tabs.appendChild(tab);
        });
        box.querySelectorAll('.config-item').forEach(decorate);
    }
    var queued = false;
    new MutationObserver(function () {
        if (queued) return;
        queued = true;
        requestAnimationFrame(function () { queued = false; render(); });
    }).observe(box, { childList: true, subtree: true });
    new MutationObserver(function () { fab.textContent = running() ? '■' : '▶'; fab.classList.toggle('on', running()); })
        .observe(badge, { attributes: true, attributeFilter: ['class'] });
    function page() {
        var id = (document.querySelector('.tab-content.active') || {}).id;
        var src = document.querySelector('.tab-menu-item[data-tab="' + id + '"]');
        var home = id === 'tab-dashboard';
        title.textContent = home || !src ? 'Magic V2Ray' : src.textContent;
        plus.hidden = more.hidden = status.hidden = !home;
    }
    document.querySelectorAll('.tab-content').forEach(function (c) {
        new MutationObserver(page).observe(c, { attributes: true, attributeFilter: ['class'] });
    });
    page(); render();
})();
