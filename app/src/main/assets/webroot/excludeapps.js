// ===== Exclude Apps tab =====
//
// Apps ticked here bypass Xray entirely (handled at the OS level by
// service.sh, same family of switches as the Network tab). This file only
// owns the UI + persistence:
//
//   advSettings.excludeApps       master switch      (settings.base64)
//   advSettings.excludeAutoApply  UI preference      (settings.base64)
//   EXCLUDE_LIST_FILE             one package name per line
//
// Pending edits live in `_exclude` (a draft) and are copied into advSettings
// only on commit. That way an unrelated save elsewhere (e.g. the Traffic
// Settings tab, which writes the whole advSettings object) can never
// persist half-edited exclude state without the engine restart it needs.
//
// The KernelSU API is called through window.ksu directly (not the npm
// `kernelsu` module). Its list-returning methods hand back JSON strings, so
// every call goes through _ksuCall(), which parses them.

const EXCLUDE_PAGE_SIZE = 40;
const EXCLUDE_AUTO_APPLY_DELAY_MS = 1000;
const EXCLUDE_PKG_RE = /^[A-Za-z0-9_.]+$/;
// A list line: "<pkg>" = the app of the owner (user 0), "<pkg>@<user>" = its instance in another Android user.
const EXCLUDE_ENTRY_RE = /^[A-Za-z0-9_.]+(@[0-9]+)?$/;

const _exclude = {
    inited: false,
    enabled: false,        // draft of advSettings.excludeApps
    set: new Set(),        // draft of the package list
    dirty: false,          // draft differs from what was last committed
    apps: [],              // [{ packageName, appLabel, isSystem }]
    filtered: [],
    loadedCount: 0,
    endReached: false,
    filter: 'user',        // user | system | all | excluded
    userFilter: 'all',     // all | <android user id>: only apps installed for that user
    users: [],             // [{ id, name }] other Android users that have apps (Dual apps, work profile, ...)
    query: '',
    searchTimer: null,
    applyTimer: null,
    committing: false
};

// ---------------------------------------------------------------------------
// window.ksu access
// ---------------------------------------------------------------------------

// Calls window.ksu[name](...args). Returns the parsed value (JSON strings are
// parsed), or null if the method is missing or throws.
function _ksuCall(name, ...args) {
    try {
        const api = window.ksu;
        if (!api || typeof api[name] !== 'function') return null;
        const res = api[name](...args);
        if (typeof res === 'string') {
            try { return JSON.parse(res); } catch (e) { return res; }
        }
        return res;
    } catch (e) {
        console.warn(`[exclude] ksu.${name} failed`, e);
        return null;
    }
}

// Apps of the other Android users: Xiaomi / Redmi "Dual apps" (user 999), Samsung Secure Folder (150), work
// profiles (10+). The package API above only sees the owner (user 0). The native side excludes a listed package in
// every user, so these only need to be listed: an app that exists only in a clone is added to the list, and the
// others get a note naming the users that have it. Needs a root shell (empty otherwise).
const _LIST_OTHER_USERS_CMD = String.raw`pm list users 2>/dev/null | sed -n 's/.*UserInfo{\([0-9]*\):\([^:]*\):.*/\1 \2/p' | while read u name; do [ "$u" = 0 ] && continue; echo "#$u $name"; pm list packages --user "$u" 2>/dev/null | cut -d: -f2; done`;

// Preferred source: UsersMain (Java, run as root through app_process): real user names, labels and system flags,
// read with the UserManager / PackageManager APIs. `pm list` (above) is the fallback when it prints nothing.
const _USERS_JAVA_CMD = `CLASSPATH=${MODDIR}/app.apk app_process /system/bin com.huskydg.magicv2ray.UsersMain 2>/dev/null`;

function _mergeOtherUsers(apps, add) {
    const byPkg = new Map(apps.map(a => [a.packageName, a]));
    add(byPkg, apps);
}

function _withOtherUsers(apps, callback) {
    execShell(_USERS_JAVA_CMD, (out) => {
        let done = false;
        try {
            const line = String(out || '').split('\n').map(l => l.trim()).find(l => l.startsWith('{"users"'));
            if (line) {
                const j = JSON.parse(line);
                const names = new Map((j.users || []).map(u => [u.id, u.name || '']));
                _mergeOtherUsers(apps, (byPkg, list) => {
                    (j.apps || []).forEach(x => {
                        if (!x || !EXCLUDE_PKG_RE.test(x.p)) return;
                        const u = { id: String(x.u), name: names.get(x.u) || '' };
                        let app = byPkg.get(x.p);
                        if (!app) {
                            app = { packageName: x.p, appLabel: x.l || x.p, isSystem: x.s === true, owner: false, users: [] };
                            byPkg.set(x.p, app);
                            list.push(app);
                        }
                        (app.users = app.users || []).push(u);
                    });
                });
                done = true;
            }
        } catch (e) {
            console.warn('[exclude] UsersMain output unusable, using pm', e);
        }
        if (done) { callback(apps); return; }
        _withOtherUsersPm(apps, callback);
    });
}

function _withOtherUsersPm(apps, callback) {
    execShell(_LIST_OTHER_USERS_CMD, (out) => {
        try {
            const byPkg = new Map(apps.map(a => [a.packageName, a]));
            let cur = null;
            String(out || '').split('\n').forEach(raw => {
                const line = raw.trim();
                if (!line) return;
                if (line[0] === '#') {
                    const m = line.match(/^#(\d+)\s*(.*)$/);
                    cur = m ? { id: m[1], name: m[2] } : null;
                    return;
                }
                if (!cur || !EXCLUDE_PKG_RE.test(line)) return;
                let app = byPkg.get(line);
                if (!app) {
                    app = { packageName: line, appLabel: line, isSystem: false, owner: false, users: [] };
                    byPkg.set(line, app);
                    apps.push(app);
                }
                (app.users = app.users || []).push(cur);
            });
        } catch (e) {
            console.warn('[exclude] other users failed', e);
        }
        callback(apps);
    });
}

function _userNote(app) {
    if (!app.users || !app.users.length) return '';
    return ' \u00b7 ' + app.users.map(u => (u.name ? u.name + ' ' : '') + '(' + u.id + ')').join(', ');
}

// Installed apps with labels. Prefers the KernelSU package API; falls back to
// `pm list packages` (no labels, no system flag from the API) if it is
// unavailable, so the tab is still usable on older WebUI hosts.
function _loadInstalledApps(callback) {
    const names = _ksuCall('listPackages', 'all');

    if (Array.isArray(names) && names.length) {
        const unique = Array.from(new Set(names.filter(n => EXCLUDE_PKG_RE.test(n))));
        const infoByPkg = {};
        // Chunks are processed on separate ticks so the "loading" indicator keeps painting/animating.
        const step = (i) => {
            if (i >= unique.length) {
                _withOtherUsers(unique.map(pkg => {
                    const x = infoByPkg[pkg] || {};
                    return {
                        packageName: pkg,
                        appLabel: x.appLabel || pkg,
                        isSystem: x.isSystem === true
                    };
                }), callback);
                return;
            }
            const chunk = unique.slice(i, i + 100);
            const infos = _ksuCall('getPackagesInfo', JSON.stringify(chunk));
            if (Array.isArray(infos)) infos.forEach(x => { if (x && x.packageName) infoByPkg[x.packageName] = x; });
            setTimeout(() => step(i + 100), 0);
        };
        step(0);
        return;
    }

    // Fallback: pm. "-3" = third-party only; the set difference gives system apps.
    execShell(`pm list packages -3 | cut -d: -f2; echo ---; pm list packages | cut -d: -f2`, (out) => {
        const [userPart = '', allPart = ''] = (out || '').split('---');
        const toList = s => s.split('\n').map(l => l.trim()).filter(n => EXCLUDE_PKG_RE.test(n));
        const user = new Set(toList(userPart));
        const all = Array.from(new Set(toList(allPart)));
        _withOtherUsers(all.map(pkg => ({ packageName: pkg, appLabel: pkg, isSystem: !user.has(pkg) })), callback);
    });
}

// ---------------------------------------------------------------------------
// Tab lifecycle
// ---------------------------------------------------------------------------

// "Loading apps..." row: shown until the installed-app list is fully loaded.
function _setExcludeLoading(on) {
    const el = document.getElementById('exclude-loading');
    if (el) el.style.display = on ? 'flex' : 'none';
    const empty = document.getElementById('exclude-empty-state');
    if (on && empty) empty.style.display = 'none';
}

function onExcludeTabOpened() {
    if (_exclude.inited) return;
    _exclude.inited = true;

    _exclude.enabled = advSettings.excludeApps === true;
    document.getElementById('set-exclude-enabled').checked = _exclude.enabled;
    document.getElementById('set-exclude-autoapply').checked = advSettings.excludeAutoApply === true;
    _syncExcludeChrome();

    _setExcludeLoading(true);
    // Let the loading indicator paint before the (synchronous) package queries start.
    setTimeout(() => {
        execShell(`cat ${shQuote(EXCLUDE_LIST_FILE)} 2>/dev/null`, (raw) => {
            _exclude.set = new Set(_parseExcludeList(raw));
            _loadInstalledApps((apps) => {
                _exclude.apps = apps.sort((a, b) =>
                    a.appLabel.localeCompare(b.appLabel, undefined, { sensitivity: 'base' }));
                _setExcludeLoading(false);
                _collectExcludeUsers();
                _renderExcludeUserBar();
                renderExcludeList();
            });
        });
    }, 50);
}

function _parseExcludeList(text) {
    return String(text || '')
        .split(/\r?\n/)
        .map(l => l.replace(/#.*/, '').trim())
        .filter(n => EXCLUDE_ENTRY_RE.test(n));
}

// Counter, pending bar and dimming - everything that depends on draft state.
function _syncExcludeChrome() {
    const autoApply = document.getElementById('set-exclude-autoapply').checked;

    const installed = new Set(_exclude.apps.map(a => a.packageName));
    const count = _exclude.apps.length
        ? Array.from(_exclude.set).filter(p => installed.has(p.split('@')[0])).length
        : _exclude.set.size;
    document.getElementById('exclude-count').textContent = t('exclude_count', { count });

    document.getElementById('exclude-apply-bar').style.display = autoApply ? 'none' : '';
    const btn = document.getElementById('btn-exclude-apply');
    btn.disabled = !_exclude.dirty;
    document.getElementById('exclude-pending-text').style.visibility = _exclude.dirty ? 'visible' : 'hidden';

    document.getElementById('exclude-list-wrap').classList.toggle('exclude-list-dimmed', !_exclude.enabled);
}

// ---------------------------------------------------------------------------
// List rendering (filtered in memory, DOM filled a page at a time on scroll)
// ---------------------------------------------------------------------------

function renderExcludeList() {
    const q = _exclude.query.toLowerCase();
    _exclude.filtered = _exclude.apps.filter(a => {
        if (_exclude.filter === 'user' && a.isSystem) return false;
        if (_exclude.filter === 'system' && !a.isSystem) return false;
        if (_exclude.filter === 'excluded' && !_instances(a).some(i => _exclude.set.has(i.key))) return false;
        if (!_inExcludeUser(a)) return false;
        return !q || a.appLabel.toLowerCase().includes(q) || a.packageName.toLowerCase().includes(q);
    });

    _exclude.loadedCount = 0;
    _exclude.endReached = false;
    const container = document.getElementById('exclude-list-container');
    container.innerHTML = '';
    container.scrollTop = 0;

    document.getElementById('exclude-empty-state').style.display =
        _exclude.filtered.length ? 'none' : 'block';

    loadExcludePage();
    _syncExcludeChrome();
}

function loadExcludePage() {
    if (_exclude.endReached) return;
    const page = _exclude.filtered.slice(_exclude.loadedCount, _exclude.loadedCount + EXCLUDE_PAGE_SIZE);
    if (!page.length) { _exclude.endReached = true; return; }

    const container = document.getElementById('exclude-list-container');
    page.forEach(app => container.appendChild(_buildExcludeRow(app)));
    _exclude.loadedCount += page.length;
    if (_exclude.loadedCount >= _exclude.filtered.length) _exclude.endReached = true;
}

function onExcludeListScroll() {
    const c = document.getElementById('exclude-list-container');
    if (c.scrollTop + c.clientHeight >= c.scrollHeight - 160) loadExcludePage();
}

function _buildExcludeRow(app) {
    const row = document.createElement('div');
    row.className = 'setting-item-row toggle-row exclude-row';
    row.dataset.pkg = app.packageName;

    const label = document.createElement('label');
    label.className = 'exclude-label';

    const icon = document.createElement('img');
    icon.className = 'exclude-icon';
    icon.loading = 'lazy';
    icon.alt = '';
    icon.src = 'ksu://icon/' + app.packageName;
    icon.onerror = () => { icon.style.visibility = 'hidden'; icon.onerror = null; };

    const text = document.createElement('span');
    text.className = 'exclude-text';
    const name = document.createElement('span');
    name.className = 'exclude-name';
    name.textContent = app.appLabel;
    const pkg = document.createElement('small');
    pkg.textContent = app.packageName + _userNote(app);
    text.append(name, pkg);

    label.append(icon, text);

    const insts = _visibleInstances(app);
    const group = document.createElement('span');
    group.className = 'exclude-cbs';
    insts.forEach(inst => {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.dataset.key = inst.key;
        cb.checked = _exclude.set.has(inst.key);
        cb.setAttribute('aria-label', app.appLabel + (inst.user === '0' ? '' : ' (' + inst.user + ')'));
        cb.addEventListener('change', () => {
            if (cb.checked) _exclude.set.add(inst.key);
            else _exclude.set.delete(inst.key);
            // On the "Excluded" filter the row stays until the next re-render, so
            // an accidental untick can be undone in place.
            _onExcludeDraftChanged();
        });
        if (_instances(app).length > 1) {
            // more than one instance: say which user each box is for
            const wrap = document.createElement('label');
            wrap.className = 'exclude-inst';
            const tag = document.createElement('small');
            tag.textContent = inst.user === '0' ? t('exclude_users_owner') : (inst.name ? inst.name + ' ' : '') + '(' + inst.user + ')';
            wrap.append(cb, tag);
            group.appendChild(wrap);
        } else {
            group.appendChild(cb);
        }
    });

    // Tapping the label toggles the checkbox - only when there is exactly one box to toggle.
    label.addEventListener('click', (e) => {
        e.preventDefault();
        const only = group.querySelectorAll('input[type="checkbox"]');
        if (only.length === 1) only[0].click();
    });

    row.append(label, group);
    return row;
}

// ---------------------------------------------------------------------------
// Filters / bulk actions
// ---------------------------------------------------------------------------

// ---- instances: one app can be installed for several Android users, each one is excluded on its own ----------
function _exKey(pkg, user) { return String(user) === '0' ? pkg : pkg + '@' + user; }

// Every instance of the app: the owner's (unless it only exists in a clone) and one per other user.
function _instances(app) {
    const out = [];
    if (app.owner !== false) out.push({ user: '0', name: '', key: app.packageName });
    (app.users || []).forEach(u => out.push({ user: String(u.id), name: u.name || '', key: _exKey(app.packageName, u.id) }));
    return out;
}

// The instances the current "user" filter shows (all of them when it is on All users).
function _visibleInstances(app) {
    const f = _exclude.userFilter;
    const all = _instances(app);
    return f === 'all' ? all : all.filter(i => i.user === f);
}

// ---- per-Android-user filter ----------------------------------------------------------------------------------
// Apps come from the owner (user 0) unless `owner === false` (installed only in a clone, see _withOtherUsers);
// `users` lists the other users that have the app too.
function _inExcludeUser(app) {
    const f = _exclude.userFilter;
    if (f === 'all') return true;
    if (f === '0') return app.owner !== false;
    return Array.isArray(app.users) && app.users.some(u => String(u.id) === f);
}

function _collectExcludeUsers() {
    const byId = new Map();
    _exclude.apps.forEach(a => (a.users || []).forEach(u => {
        const id = String(u.id);
        if (!byId.has(id) || (!byId.get(id).name && u.name)) byId.set(id, { id, name: u.name || '' });
    }));
    _exclude.users = Array.from(byId.values()).sort((a, b) => Number(a.id) - Number(b.id));
    if (_exclude.userFilter !== 'all' && _exclude.userFilter !== '0' && !byId.has(_exclude.userFilter)) _exclude.userFilter = 'all';
}

function _renderExcludeUserBar() {
    const bar = document.getElementById('exclude-user-bar');
    if (!bar) return;
    bar.innerHTML = '';
    if (!_exclude.users.length) { bar.style.display = 'none'; return; }
    const add = (id, text) => {
        const b = document.createElement('button');
        b.className = 'log-filter-chip' + (_exclude.userFilter === id ? ' active' : '');
        b.dataset.user = id;
        b.textContent = text;
        b.addEventListener('click', () => setExcludeUserFilter(id));
        bar.appendChild(b);
    };
    add('all', t('exclude_users_all'));
    add('0', t('exclude_users_owner'));
    _exclude.users.forEach(u => add(u.id, (u.name ? u.name + ' ' : '') + '(' + u.id + ')'));
    bar.style.display = '';
}

function setExcludeUserFilter(id) {
    _exclude.userFilter = String(id);
    document.querySelectorAll('#exclude-user-bar .log-filter-chip').forEach(el =>
        el.classList.toggle('active', el.dataset.user === _exclude.userFilter));
    renderExcludeList();
}

function setExcludeFilter(filter) {
    _exclude.filter = filter;
    document.querySelectorAll('#exclude-filter-bar .log-filter-chip').forEach(el =>
        el.classList.toggle('active', el.dataset.filter === filter));
    renderExcludeList();
}

function onExcludeSearchInput() {
    clearTimeout(_exclude.searchTimer);
    _exclude.searchTimer = setTimeout(() => {
        const raw = document.getElementById('exclude-search-input').value.trim();
        // Strip HTML-significant characters and cap length so this value stays
        // safe even if a future change reflects it outside a textContent sink.
        _exclude.query = raw.replace(/[<>"'&]/g, '').slice(0, 100);
        renderExcludeList();
    }, 250);
}

// Acts on the apps currently matching the filter + search, not the whole device.
function excludeSelectVisible(select) {
    // every instance the user filter shows: on All users that is the app in every Android user
    _exclude.filtered.forEach(a => _visibleInstances(a).forEach(i => {
        if (select) _exclude.set.add(i.key);
        else _exclude.set.delete(i.key);
    }));
    document.querySelectorAll('#exclude-list-container .exclude-row input[type="checkbox"]').forEach(cb => {
        cb.checked = _exclude.set.has(cb.dataset.key);
    });
    _onExcludeDraftChanged();
}

// ---------------------------------------------------------------------------
// Draft -> disk
// ---------------------------------------------------------------------------

function onExcludeEnabledChange(cb) {
    _exclude.enabled = cb.checked;
    _onExcludeDraftChanged();
}

// The auto-apply flag is a UI preference, so it is saved on its own and never
// restarts the engine. Pending edits are left in the draft.
function onExcludeAutoApplyChange(cb) {
    advSettings.excludeAutoApply = cb.checked;
    writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)), () => {});
    // Switching auto-apply ON with edits already pending: apply them now.
    if (cb.checked && _exclude.dirty) _scheduleExcludeApply();
    _syncExcludeChrome();
}

function _onExcludeDraftChanged() {
    _exclude.dirty = true;
    _syncExcludeChrome();
    if (document.getElementById('set-exclude-autoapply').checked) _scheduleExcludeApply();
}

// Debounced so ticking several apps in a row costs one restart, not many.
function _scheduleExcludeApply() {
    clearTimeout(_exclude.applyTimer);
    _exclude.applyTimer = setTimeout(applyExcludeChanges, EXCLUDE_AUTO_APPLY_DELAY_MS);
}

// Writes the list + settings, then fully restarts the engine: the exclusion
// is enforced by the OS-level rules that apply_routing_rules builds, so a
// soft xray reload would not pick it up.
function applyExcludeChanges() {
    clearTimeout(_exclude.applyTimer);
    if (_exclude.committing) {            // a commit is in flight; run again after it
        _scheduleExcludeApply();
        return;
    }
    if (!_exclude.dirty) return;
    _exclude.committing = true;
    _exclude.dirty = false;
    _syncExcludeChrome();

    // Keep packages that are not installed right now (e.g. app uninstalled
    // temporarily) so the selection comes back with them.
    const lines = Array.from(_exclude.set).filter(p => EXCLUDE_ENTRY_RE.test(p)).sort();
    advSettings.excludeApps = _exclude.enabled;

    execShell(`mkdir -p ${shQuote(DATADIR)} && chmod 700 ${shQuote(DATADIR)}`, () => {
        writeFileB64(EXCLUDE_LIST_FILE, lines.length ? lines.join('\n') + '\n' : '', () => {
            writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)), () => {
                showToast(t('toast_settings_saved'), 'success');
                applyActiveConfig({
                    force: true,
                    onDone: () => {
                        _exclude.committing = false;
                        if (_exclude.dirty && document.getElementById('set-exclude-autoapply').checked) {
                            _scheduleExcludeApply();
                        }
                    }
                });
            });
        });
    });
}
