function applyI18n() {
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const key = el.getAttribute('data-i18n');
        if (i18n[currentLang][key]) {
            el.innerHTML = i18n[currentLang][key];
        }
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
        const key = el.getAttribute('data-i18n-placeholder');
        if (i18n[currentLang][key]) {
            el.setAttribute('placeholder', i18n[currentLang][key]);
        }
    });
    document.querySelectorAll('[data-i18n-aria]').forEach(el => {
        const key = el.getAttribute('data-i18n-aria');
        if (i18n[currentLang][key]) {
            el.setAttribute('aria-label', i18n[currentLang][key]);
        }
    });
    document.querySelectorAll('[data-i18n-title]').forEach(el => {
        const key = el.getAttribute('data-i18n-title');
        if (i18n[currentLang][key]) {
            el.setAttribute('title', i18n[currentLang][key]);
            el.setAttribute('aria-label', i18n[currentLang][key]);
        }
    });
    const select = document.getElementById('lang-select');
    // "auto" stays selected while no language has been chosen explicitly.
    if (select) select.value = advSettings.lang ? currentLang : 'auto';
    document.documentElement.lang = ({ 'zh': 'zh-CN', 'zh-tw': 'zh-TW' })[currentLang] || currentLang;
    document.documentElement.dir = currentLang === 'fa' ? 'rtl' : 'ltr';
}

// Maps the system / WebView locale list (navigator.languages, most preferred
// first) onto one of the languages in i18n.js. First match wins; anything
// unsupported falls back to English.
function detectSystemLanguage() {
    const list = (navigator.languages && navigator.languages.length)
        ? navigator.languages
        : [navigator.language || navigator.userLanguage || ''];
    for (const raw of list) {
        const tag = String(raw || '').toLowerCase().replace(/_/g, '-');
        if (!tag) continue;
        const base = tag.split('-')[0];
        if (base === 'zh') {
            // Traditional: zh-TW / zh-HK / zh-MO / zh-Hant-*. Everything else
            // (zh, zh-CN, zh-SG, zh-Hans-*) is Simplified.
            return /(^|-)(tw|hk|mo|hant)(-|$)/.test(tag) ? 'zh-tw' : 'zh';
        }
        if (i18n[base]) return base;
    }
    return 'en';
}

// Explicit choice (advSettings.lang) wins; otherwise follow the system.
function resolveLanguage() {
    if (advSettings.lang && i18n[advSettings.lang]) return advSettings.lang;
    return detectSystemLanguage();
}

function t(key, variables = {}) {
    let text = i18n[currentLang][key] || i18n['en'][key] || key;
    Object.keys(variables).forEach(v => {
        text = text.replace(new RegExp(`{${v}}`, 'g'), variables[v]);
    });
    return text;
}

function changeLanguage(lang) {
    if (lang === 'auto') {
        delete advSettings.lang;          // back to following the system
        currentLang = detectSystemLanguage();
    } else {
        if (!i18n[lang]) return;
        currentLang = lang;
        advSettings.lang = lang;
    }
    applyI18n();
    updateLanBypassSummary();
    updateDnsSummary();
    updateStatusDisplay();
    renderProfiles();
    saveAdvancedSettingsForm(true); 
}

function showLoading(textKey) {
    const overlay = document.getElementById('loading-overlay');
    const textEl = document.getElementById('loading-text');
    if (overlay && textEl) {
        textEl.innerHTML = (typeof t === 'function' && i18n[currentLang]?.[textKey]) ? t(textKey) : textKey;
        overlay.style.display = 'flex';
    }
}

async function asyncShowLoading(textKey) {
    return new Promise((resolve) => {
        showLoading(textKey);
        setTimeout(resolve, 100); // Allow the UI to update
    });
}

function hideLoading() {
    const overlay = document.getElementById('loading-overlay');
    if (overlay) {
        overlay.style.display = 'none';
    }
}
 
function execShell(command, callback) {
    if (typeof ksu === "object" && typeof ksu.exec === "function") {
        const cbId = `cb_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
        window[cbId] = (errno, stdout, stderr) => {
            delete window[cbId];
            if (callback) callback(stdout.trim(), stderr.trim(), errno);
        };
        ksu.exec(command, "{}", cbId);
    } else {
        showToast("window.ksu not available", "error");
        if (callback) callback("ERROR", "", 1);
    }
}

function execShellAsync(cmd) {
    return new Promise((resolve) => {
        execShell(cmd, (output) => {
            resolve(output ? output.trim() : "");
        });
    });
}
// ---------------------------------------------------------------------------
// HTTP through the APK bridge (ksu.httpRequest / ksu.httpDownload, see HttpBridge.java).
// The WebUI makes its HTTP requests in the app itself (system trust store and
// resolver), so nothing from a URL, a header or a body ever reaches a shell.
//
// httpRequest({url, method, headers, body, socks, schemes, maxRedirects, timeoutMs, connectTimeoutMs,
//              maxBytes, failOnError, allowInsecureTls, encoding}) resolves, never rejects, with
//   {ok, status, body, finalUrl, userinfo, ttfbMs, totalMs, size, error}
// httpDownload(...) takes the same options and puts the body in a cache file: the result's `path`.
// `socks` ("127.x.y.z:port") sends the request through a loopback SOCKS5 inbound, host name unresolved.
// ---------------------------------------------------------------------------
function _bridgeHttp(fn, opts) {
    return new Promise((resolve) => {
        const fail = (error) => resolve({
            ok: false, status: 0, body: '', path: '', finalUrl: '', ttfbMs: null, totalMs: null, size: 0, error
        });
        const k = window.ksu;
        if (!k || typeof k[fn] !== 'function') { fail('HTTP bridge not available'); return; }
        const cbId = `cb_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
        window[cbId] = (code, body, metaJson) => {
            delete window[cbId];
            let meta = {};
            try { meta = JSON.parse(metaJson || '{}'); } catch (e) { /* keep {} */ }
            const ok = code === 0 && meta.ok !== false;
            resolve({
                ok,
                status: meta.status || 0,
                body: fn === 'httpDownload' ? '' : String(body || ''),
                path: fn === 'httpDownload' && ok ? String(body || '') : '',
                finalUrl: meta.finalUrl || '',
                userinfo: meta.userinfo || '',
                ttfbMs: typeof meta.ttfbMs === 'number' ? meta.ttfbMs : null,
                totalMs: typeof meta.totalMs === 'number' ? meta.totalMs : null,
                size: meta.size || 0,
                error: ok ? '' : (meta.error || 'request failed')
            });
        };
        try { k[fn](JSON.stringify(opts || {}), cbId); }
        catch (e) { delete window[cbId]; fail(String(e && e.message || e)); }
    });
}
function httpRequest(opts) { return _bridgeHttp('httpRequest', opts); }
function httpDownload(opts) { return _bridgeHttp('httpDownload', opts); }
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// While the engine runs, fetches go out through its local SOCKS5 inbound so they use the tunnel;
// otherwise '' = a direct request.
async function _socksIfRunning() {
    const status = await execShellAsync(`${MODDIR}/bin/xhuskydg_helper proxy_control status`);
    return status === 'running' ? `${SOCKS_TEST_ADDR}:${SOCKS_TEST_PORT}` : '';
}

// ---------------------------------------------------------------------------
// Shell-safety layer.
//
// execShell() hands its argument to a root shell. Any value that originates
// outside this file — a subscription payload, a node field, a category name,
// a routing rule — is attacker-controlled and MUST NOT be interpolated into a
// command as raw text. JSON does not escape the single quote, so a value
// containing ' escapes single-quote wrapping and executes as root.
//
// Two safe primitives, and nothing else may build a command containing
// untrusted text:
//   shQuote(s)          - POSIX single-quote escaping, for short literals.
//   writeFileB64(p, c)  - writes arbitrary bytes via base64, which cannot
//                         contain a quote or metacharacter by construction.
// ---------------------------------------------------------------------------

// Wraps a value in single quotes, escaping any embedded quote as '\''.
// Safe for any byte sequence; the result is a single shell word.
function shQuote(str) {
    return "'" + String(str).replace(/'/g, "'\\''") + "'";
}

// Writes `content` to `path` without ever placing it in the command line as
// text. Base64 output is [A-Za-z0-9+/=] only, so it cannot break quoting.
// Files are created 0600 under a 077 umask — they hold server credentials.
// A single exec() carrying the whole payload only works while the command stays small: a
// plain `sh -c <command>` (KernelSU WebUI, root managers) is capped at ~128 KB per
// argument, so a config holding a large dns.hosts was cut off / refused and the core then
// started from a missing, empty or truncated config.json. Big payloads are therefore
// appended to a staging file in WRITE_CHUNK-sized pieces (each exec stays far below the
// limit) and decoded once at the end.
const WRITE_CHUNK = 48000; // base64 chars per exec; multiple of 4, well under 128 KB
let _writeSeq = 0;

function writeFileB64(path, content, callback) {
    let encoded;
    try {
        encoded = utoa(String(content));
    } catch (e) {
        console.error('[writeFileB64] encode failed', e);
        if (callback) callback('', String(e), 1);
        return;
    }
    const cb = callback || (() => {});
    const p = shQuote(path);

    if (encoded.length <= WRITE_CHUNK) {
        execShell(
            `umask 077; printf '%s' ${shQuote(encoded)} | base64 -d > ${p} && chmod 600 ${p}`,
            cb
        );
        return;
    }

    const stage = shQuote(`${path}.${Date.now().toString(36)}${(++_writeSeq).toString(36)}.b64`);
    let pos = 0;
    const step = (out, err, errno) => {
        if (errno) {
            execShell(`rm -f ${stage}`, () => cb(out, err, errno));
            return;
        }
        if (pos >= encoded.length) {
            execShell(
                `umask 077; base64 -d ${stage} > ${p}; rc=$?; rm -f ${stage}; ` +
                `[ $rc -eq 0 ] && chmod 600 ${p}; exit $rc`,
                cb
            );
            return;
        }
        const part = encoded.slice(pos, pos + WRITE_CHUNK);
        const redirect = pos === 0 ? '>' : '>>';
        pos += WRITE_CHUNK;
        execShell(`umask 077; printf '%s' ${shQuote(part)} ${redirect} ${stage}`, step);
    };
    step('', '', 0);
}

// A category's display name and subscription URL are both editable. Neither is its identity.
function _ensureSubscriptionIds() {
    const taken = new Set();
    let changed = false;
    for (const cat of Object.values(profiles)) {
        if (!cat) continue;
        if (typeof cat.id !== 'string' || !cat.id || taken.has(cat.id)) {
            do {
                const words = crypto.getRandomValues(new Uint32Array(4));
                cat.id = 's_' + Array.from(words, n => n.toString(36)).join('');
            } while (taken.has(cat.id));
            changed = true;
        }
        taken.add(cat.id);
    }
    return changed;
}

// `callback` (optional) runs once the file is written; the write is asynchronous.
function saveProfiles(callback) {
    _ensureSubscriptionIds();
    writeFileB64(PROFILES_FILE, utoa(JSON.stringify(profiles)), callback);
    syncAutocheckList();
    syncProviderNodesToNative();
}

// Keeps the native "saved nodes" list of every provider site current, so the home-screen shortcut
// (which opens the mini browser without the WebUI) shows the same nodes as the in-app entry.
function _providerNodeList(cat) {
    return (cat.nodes || []).filter(n => !_isGroupNode(n)).map(n => ({
        n: _nodeRemark(n),
        i: n.id,
        p: n.protocol || '',
        a: n.address ? (n.address + (n.port ? ':' + n.port : '')) : ''
    }));
}
function syncProviderNodesToNative() {
    const k = window.ksu;
    if (!k || typeof k.storeProviderNodes !== 'function') return;
    try {
        Object.keys(profiles || {}).forEach(name => {
            const cat = profiles[name];
            if (cat && cat.website) k.storeProviderNodes(name, JSON.stringify(_providerNodeList(cat)));
        });
    } catch (e) { /* best effort */ }
}

function saveActiveConfig(callback) {
    if (activeConfig) {
        writeFileB64(ACTIVE_FILE, activeConfig, callback);
    } else {
        execShell(`rm -f ${shQuote(ACTIVE_FILE)}`, callback || (() => {}));
    }
}

// Builds the Xray config for a node and refuses to hand back anything that
// would not start. convert_uri_to_xray_json() signals failure by returning a
// JSON document with an `error` key; writing that to config.json used to
// produce an engine that exits on launch while the routing rules stayed
// applied — i.e. a silent total blackhole that also survived reboot.
// Returns { ok: true, config } or { ok: false, error }.
function resolveXrayConfigChecked(rawUri) {
    let configStr;
    try {
        configStr = _resolveXrayConfig(rawUri);
    } catch (e) {
        return { ok: false, error: e.message || String(e) };
    }
    if (!configStr || typeof configStr !== 'string') {
        return { ok: false, error: 'empty config' };
    }
    let parsed;
    try {
        parsed = JSON.parse(configStr);
    } catch (e) {
        return { ok: false, error: 'generated config is not valid JSON' };
    }
    if (parsed && parsed.error) {
        return { ok: false, error: parsed.error };
    }
    if (!parsed || !Array.isArray(parsed.outbounds) || parsed.outbounds.length === 0) {
        return { ok: false, error: 'generated config has no outbounds' };
    }
    return { ok: true, config: configStr };
}

// ===== System DNS resolver for outbound domains =====
// Before the config is written (i.e. before every connect / restart / reload) the
// domain(s) of the outbound server(s) are resolved with the DEVICE's DNS servers
// (ksu.getSystemDnsServers) through `xhuskydg_helper dnsjson <domain> <server>`, and
// every returned IP (v4 + v6) is pinned in dns.hosts of the generated config:
//     "example.com": ["1.2.3.4", "2001:db8::1234"]
// so Xray never has to resolve its own server through its (not yet usable) DNS chain.
// Best effort: any failure just leaves the config as it was.
const SYSDNS_MAX_SERVERS = 3;        // servers tried per domain, in system order
const SYSDNS_TOTAL_TIMEOUT_MS = 8000; // never hold up connecting for longer than this
const SYSDNS_DOMAIN_RE = /^(?=.{1,253}$)[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*$/;

// Names that are answered by the config itself (dns.hosts) or by the device, and must NEVER
// be sent to the system / upstream DNS: localhost, localdns, gateway.local, dns-gateway.local
// and anything under .local / .localhost / .localdomain. They are resolved from dns.hosts
// (DEFAULT_DNS_HOSTS, injectGatewayLocalHosts, injectLocalDnsHost) or not at all.
const RESERVED_LOCAL_NAMES = new Set(['localhost', 'localdns', 'gateway.local', 'dns-gateway.local']);
const RESERVED_LOCAL_SUFFIX_RE = /\.(?:local|localhost|localdomain)$/i;
function _isReservedLocalName(name) {
    const h = String(name || '').trim().toLowerCase().replace(/\.$/, '');
    if (!h) return false;
    if (RESERVED_LOCAL_NAMES.has(h) || RESERVED_LOCAL_SUFFIX_RE.test(h)) return true;
    // Constants owned by the gateway / local-dns feature, in case they are renamed.
    try { if (typeof GATEWAY_LOCAL_HOST === 'string' && h === GATEWAY_LOCAL_HOST.toLowerCase()) return true; } catch (e) {}
    try { if (typeof LOCAL_DNS_HOST === 'string' && h === LOCAL_DNS_HOST.toLowerCase()) return true; } catch (e) {}
    try { if (typeof LOCAL_DNS_HOST_DOTTED === 'string' && h === LOCAL_DNS_HOST_DOTTED.toLowerCase()) return true; } catch (e) {}
    return false;
}

// System DNS servers, minus anything unusable: 0.0.0.0 / :: (the wildcard address is
// not a resolver) and non-IP junk. Resolves to [] when the bridge is missing (plain
// KernelSU WebUI) or the device reports nothing.
function _getSystemDnsServers() {
    try {
        if (typeof ksu !== 'object' || typeof ksu.getSystemDnsServers !== 'function') return [];
        const arr = JSON.parse(ksu.getSystemDnsServers() || '[]');
        if (!Array.isArray(arr)) return [];
        const out = [];
        arr.forEach(x => {
            const ip = String(x || '').trim().replace(/%.*$/, '');
            if (!ip || ip === '0.0.0.0' || ip === '::') return;
            if (typeof isIpAddr === 'function' && !isIpAddr(ip)) return;
            if (!out.includes(ip)) out.push(ip);
        });
        return out;
    } catch (e) {
        console.warn('[sysdns] getSystemDnsServers failed', e);
        return [];
    }
}

// IPs that `dnsjson` may ask for the pre-connect lookup, taken from the "DNS domain outbound" list of the DNS modal.
// `localdns` expands to the device's own resolvers; a full DNS address (`quic+local://223.5.5.5`, `1.1.1.1:53`,
// `[2606:4700::1111]`) contributes its IP; hostnames are skipped because dnsjson takes IPs only. An empty list behaves
// like the default, `localdns`.
function _getOutboundResolverServers() {
    // Option ON: the outbound DNS is localdns only, i.e. the device's own servers (probes pin with them: their
    // throw-away xray has no live localdns bridge).
    if (dnsSetting('dnsSystemResolveOutbound') !== false) return _getSystemDnsServers();
    const raw = typeof dnsSetting('dnsOutboundDomain') === 'string' ? dnsSetting('dnsOutboundDomain') : '';
    const entries = raw.split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);
    if (!entries.length) entries.push(LOCAL_DNS_HOST);
    const out = [];
    const add = ip => { if (ip && !out.includes(ip)) out.push(ip); };
    entries.forEach(entry => {
        if (_hostOf(entry).toLowerCase() === LOCAL_DNS_HOST) { _getSystemDnsServers().forEach(add); return; }
        const host = _hostOf(entry).replace(/%.*$/, '');
        if (!host || host === '0.0.0.0' || host === '::') return;
        if (typeof isIpAddr === 'function' && isIpAddr(host)) add(host);
    });
    return out;
}

// Host part of "host", "host:port", "[v6]:port" or a URL-ish string.
function _hostOf(v) {
    let h = String(v || '').trim();
    if (!h) return '';
    h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[\/?#].*$/, '');
    if (h.startsWith('[')) {
        const i = h.indexOf(']');
        return i > 0 ? h.slice(1, i) : '';
    }
    if ((h.match(/:/g) || []).length === 1) h = h.slice(0, h.indexOf(':'));
    return h;
}

// Domains (not IPs) the generated outbounds will have to dial: settings.address,
// vnext[]/servers[] addresses, peers[].endpoint, ... of every real proxy outbound.
function _collectOutboundDomains(cfg) {
    const found = new Set();
    const SKIP_PROTO = ['freedom', 'blackhole', 'dns', 'loopback'];
    const KEYS = ['address', 'endpoint', 'server', 'host'];
    const walk = (o, depth) => {
        if (!o || depth > 6) return;
        if (Array.isArray(o)) { o.forEach(x => walk(x, depth + 1)); return; }
        if (typeof o !== 'object') return;
        Object.keys(o).forEach(k => {
            const v = o[k];
            if (typeof v === 'string' && KEYS.includes(k)) {
                const h = _hostOf(v).toLowerCase();
                if (h && SYSDNS_DOMAIN_RE.test(h) && !(typeof isIpAddr === 'function' && isIpAddr(h))
                    && h.indexOf('.') > 0 && !_isReservedLocalName(h)) found.add(h);
            } else if (v && typeof v === 'object') {
                walk(v, depth + 1);
            }
        });
    };
    (Array.isArray(cfg.outbounds) ? cfg.outbounds : []).forEach(ob => {
        if (!ob || SKIP_PROTO.includes(ob.protocol)) return;
        walk(ob.settings, 0);
    });
    return Array.from(found);
}

// Domains used as dns.servers addresses: "tls://dns.adguard.com", "https://dns.adguard.com/dns-query",
// "quic+local://...", "tcp://host:53", or a bare "dns.adguard.com" (== udp://host:53). Servers may be
// plain strings or { address, ... } objects. IPs, "localhost", "fakedns" and dotless names are skipped.
function _collectDnsServerDomains(cfg) {
    const found = new Set();
    const servers = cfg && cfg.dns && Array.isArray(cfg.dns.servers) ? cfg.dns.servers : [];
    servers.forEach(s => {
        const addr = typeof s === 'string' ? s : (s && typeof s.address === 'string' ? s.address : '');
        if (!addr) return;
        const h = _hostOf(addr).toLowerCase();
        if (h && SYSDNS_DOMAIN_RE.test(h) && !(typeof isIpAddr === 'function' && isIpAddr(h))
            && h !== 'localhost' && h !== 'fakedns' && h.indexOf('.') > 0
            && !_isReservedLocalName(h)) found.add(h);
    });
    return Array.from(found);
}

// One `dnsjson` run -> list of IPs (v4 first, then v6), or [] on any failure.
function _dnsjsonQuery(domain, server) {
    return new Promise(resolve => {
        if (_isReservedLocalName(domain)) return resolve([]);   // never ask system DNS for these
        execShell(`${shQuote(MODDIR + '/bin/xhuskydg_helper')} dnsjson ${shQuote(domain)} ${shQuote(server)}`, (out) => {
            try {
                const j = JSON.parse(out);
                if (!j || j.error) return resolve([]);
                resolve([].concat(j.ipv4 || [], j.ipv6 || []).filter(x => typeof x === 'string' && x));
            } catch (e) {
                resolve([]);
            }
        });
    });
}

async function _resolveDomainViaServers(domain, servers) {
    if (_isReservedLocalName(domain)) return [];
    for (const server of servers.slice(0, SYSDNS_MAX_SERVERS)) {
        const ips = await _dnsjsonQuery(domain, server);
        if (ips.length) return Array.from(new Set(ips));
    }
    return [];
}

// Probe path (Check HTTP / Check IP): up to NODE_TEST_CONCURRENCY probes run at once and a
// category usually shares a handful of server domains, so lookups are shared between
// concurrent probes and kept for a short while. Empty answers are never kept.
const SYSDNS_PROBE_TTL_MS = 30000;
const SYSDNS_PROBE_TIMEOUT_MS = 4000; // a probe must not wait long for DNS before its own 3s request
const _sysDnsProbeCache = new Map();  // "domain|servers" -> { at, p }

function _resolveDomainCached(domain, servers) {
    const key = domain + '|' + servers.join(',');
    const hit = _sysDnsProbeCache.get(key);
    if (hit && Date.now() - hit.at < SYSDNS_PROBE_TTL_MS) return hit.p;
    const entry = { at: Date.now(), p: null };
    entry.p = _resolveDomainViaServers(domain, servers).then(ips => {
        if (!ips.length && _sysDnsProbeCache.get(key) === entry) _sysDnsProbeCache.delete(key);
        return ips;
    });
    _sysDnsProbeCache.set(key, entry);
    return entry.p;
}

// Takes the generated config text, returns it with the resolved outbound domains added
// to dns.hosts. Never rejects; returns the input unchanged when nothing applies.
// Does nothing when "Use system DNS resolver to resolve outbound domain" is off.
// opts.cache: share/keep lookups (probes); opts.timeoutMs: overall cap.
async function resolveOutboundViaSystemDns(configStr, opts = {}) {
    if (dnsSetting('dnsSystemResolveOutbound') === false) return configStr;
    try {
        const cfg = JSON.parse(configStr);
        const domains = Array.from(new Set([..._collectOutboundDomains(cfg), ..._collectDnsServerDomains(cfg)]));
        if (!domains.length) return configStr;
        const servers = _getOutboundResolverServers();
        if (!servers.length) return configStr;

        const resolveOne = opts.cache ? _resolveDomainCached : _resolveDomainViaServers;
        // One deadline, applied per domain: a slow DoH server name must not throw away the node's own answer.
        const timeout = new Promise(r => setTimeout(() => r([]), opts.timeoutMs || SYSDNS_TOTAL_TIMEOUT_MS));
        const results = await Promise.all(domains.map(async d => [d, await Promise.race([resolveOne(d, servers), timeout])]));

        if (!cfg.dns || typeof cfg.dns !== 'object') cfg.dns = {};
        const hosts = (cfg.dns.hosts && typeof cfg.dns.hosts === 'object') ? cfg.dns.hosts : {};
        let added = 0;
        results.forEach(([domain, ips]) => {
            if (!ips.length) return;
            if (Object.prototype.hasOwnProperty.call(hosts, domain)) return; // user / built-in entry wins
            hosts[domain] = ips;
            added++;
        });
        if (!added) return configStr;
        cfg.dns.hosts = hosts;
        return JSON.stringify(cfg);
    } catch (e) {
        console.warn('[sysdns] resolve failed, config left unchanged', e);
        return configStr;
    }
}

// ===== Network-dependent parts of the config =====
// localdns / dns-gateway.local (DNS servers of the current network), gateway.local (own addresses) and the IPs of
// the outbound domains are pinned in dns.hosts when the config is written, so they go stale when the network
// changes. This runs the three steps and records in the config, under "_mv2r_dyn", which names it pinned and how it
// resolved them, so the native side can redo exactly that on a network change without the WebUI:
//   non-root: MagicVpnService (DnsRefresh.java) and root: the service daemon (DnsRefreshMain through app_process)
//   redo it before xray starts. A network change while running does not restart xray. Format: see DnsRefresh.java.
const DYN_DNS_KEY = '_mv2r_dyn';

async function finalizeConfigDns(configStr) {
    const hostKeys = s => { try { const c = JSON.parse(s); return Object.keys((c.dns && c.dns.hosts) || {}); } catch (e) { return []; } };
    try {
        // The outbound domain is no longer pinned here: with "Use system DNS resolver to resolve outbound domain"
        // the outbound DNS is `localdns` only (helper.js, _buildOutboundDnsServers), which xray asks live.
        const k0 = hostKeys(configStr);
        const s2 = await injectGatewayLocalHosts(configStr);
        const k2 = hostKeys(s2);
        const cfg = JSON.parse(s2);
        const meta = { v: 1 };
        const gw = k2.filter(k => k === GATEWAY_LOCAL_HOST && !k0.includes(k));
        if (gw.length) meta.gateway = gw;
        if (!meta.gateway) return s2;
        cfg[DYN_DNS_KEY] = meta;
        return JSON.stringify(cfg);
    } catch (e) {
        console.warn('[dyn-dns] meta failed, config left without it', e);
        return configStr;
    }
}

// Regenerates config.json for the currently active node and restarts the
// engine only if it is already running. Used by every "settings changed"
// path so the write/validate/restart sequence exists in exactly one place.
// Full restart for `force`. With `onlyIfRunning` (saving settings) a stopped core stays
// stopped: the new config is already on disk and is used on the next start.
function _forceRestart(options, onDone) {
    const done = () => {
        hideLoading();
        if (onDone) onDone(true);
    };
    if (!options.onlyIfRunning) {
        execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control restart`, done);
        return;
    }
    execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control status`, (status) => {
        if (status === 'running') execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control restart`, done);
        else done();
    });
}

function applyActiveConfig(options = {}) {
    const { force = false, onDone } = options;
    // Professional mode owns config.json outright — never regenerate it from
    // the selected node, or a settings save would silently wipe the hand
    // written config.
    if (advSettings.proMode) {
        writeProConfigAndReload(customConfigText, options);
        return;
    }
    // No node selected === the built-in "no proxy" node, which is always
    // selectable and always valid, so this is a normal path rather than a
    // bail-out.
    let rawUri;
    // An external session (magicv2ray://connect) may be running: the engine reads the session's own files from the
    // override dir and ignores CONFIG_JSON, so the user's config is still written (it is what comes back when the session
    // ends) but the engine is left alone.
    const sessionOn = extState().active;
    if (!activeConfig) {
        rawUri = DIRECT_NODE_URI;
    } else {
        const [category, id] = activeConfig.split(':');
        const node = profiles[category]?.nodes?.find(n => n.id === id);
        if (!node) {
            if (onDone) onDone(false);
            return;
        }
        rawUri = node.rawUri;
    }

    const res = resolveXrayConfigChecked(rawUri);
    if (!res.ok) {
        showToast(t('toast_config_invalid', { reason: res.error }), 'error');
        if (onDone) onDone(false);
        return;
    }
    showLoading(t("toast_reload_xray"));

    finalizeConfigDns(res.config).then(finalConfig => writeFileB64(CONFIG_JSON, _dropMark255Text(finalConfig), () => {
        if (sessionOn) {
            hideLoading();
            showToast(t('ext_select_deferred'), 'info');
            if (onDone) onDone(true);
            return;
        }
        if (force) {
            _forceRestart(options, onDone);
            return;
        }
        execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control status`, (status) => {
            if (status === 'running') {
                // Node/config changed but nothing that apply_routing_rules
                // reads did — swap the xray process only, leave the
                // iptables/policy routing rules exactly as they are.
                execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control reload`, () => {
                    hideLoading();
                    _markStatusPending();
                });
            } else {
                hideLoading();
            }
            if (onDone) onDone(true);
        });
    }));
}
 
// ===== Professional mode (hand written config.json) =====
//
// When advSettings.proMode is on, the node pickers on the Dashboard are
// hidden and CONFIG_JSON is whatever the user typed, written verbatim to the
// exact file service.sh reads — no separate draft file to fall out of sync.
// The flag lives in settings.base64 next to every other UI switch.

function bindProModeToFormView() {
    const toggle = document.getElementById('set-promode');
    const area = document.getElementById('pro-config-input');
    if (toggle) toggle.checked = !!advSettings.proMode;
    if (area && !area.value) area.value = customConfigText || '';
    updateProModeVisibility();
}

// The import card is collapsed by default and opened from the [...] menu.
let _importCardOpen = false;
function toggleImportCard() {
    _importCardOpen = !_importCardOpen;
    updateProModeVisibility();
    if (_importCardOpen) {
        const sec = document.getElementById('import-section');
        const input = document.getElementById('import-input');
        if (sec) sec.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        if (input) input.focus();
    }
}

function updateProModeVisibility() {
    const on = !!advSettings.proMode;
    const proSec = document.getElementById('pro-config-section');
    const importSec = document.getElementById('import-section');
    const profSec = document.getElementById('profiles-section');
    if (proSec) proSec.style.display = on ? 'block' : 'none';
    if (importSec) importSec.style.display = (on || !_importCardOpen) ? 'none' : 'block';
    const importItems = document.getElementById('dash-import-items');
    if (importItems) importItems.style.display = on ? 'none' : '';
    if (profSec) profSec.style.display = on ? 'none' : 'block';

    // One header serves both views: the title follows the mode, and the [...]
    // button shows a dot while professional mode is on.
    const title = document.getElementById('dash-title');
    if (title) {
        const key = on ? 'pro_title' : 'categories_title';
        title.setAttribute('data-i18n', key);
        title.textContent = t(key);
    }
    const moreBtn = document.getElementById('dash-more-btn');
    if (moreBtn) moreBtn.classList.toggle('is-on', on);
}

// Structural sanity check. Only the things that make the difference between
// "a tunnel" and "a bricked device" are hard errors; style choices are
// warnings the user is free to ignore.
function validateCustomConfig(text) {
    const warnings = [];
    const raw = (text || '').trim();
    if (!raw) return { ok: false, error: t('pro_err_empty'), warnings };

    let cfg;
    try {
        cfg = JSON.parse(raw);
    } catch (e) {
        return { ok: false, error: t('pro_err_json', { reason: e.message || String(e) }), warnings };
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
        return { ok: false, error: t('pro_err_json', { reason: 'root is not an object' }), warnings };
    }

    const inbounds = Array.isArray(cfg.inbounds) ? cfg.inbounds : [];
    const outbounds = Array.isArray(cfg.outbounds) ? cfg.outbounds : [];

    if (!outbounds.length) {
        return { ok: false, error: t('pro_err_no_outbounds'), warnings };
    }

    const tunIn = inbounds.find(i => i && i.protocol === 'tun');
    if (!tunIn) {
        return { ok: false, error: t('pro_err_no_tun'), warnings };
    }
    if ((tunIn.settings?.name || '') !== 'xraytun0') {
        return { ok: false, error: t('pro_err_tun_name'), warnings };
    }
    if (tunIn.tag !== 'tun-in') warnings.push(t('pro_warn_tun_tag'));

    // There is no fwmark any more: xray runs as its own uid (9999), which the tun rules always bypass.
    // A sockopt.mark = 255 left over from a config.v3.json would send the socket to netId 255 (no such network),
    // so it is only warned about here and removed from the saved config.
    const dialing = outbounds.filter(o => o && o.protocol !== 'blackhole' && o.protocol !== 'dns');
    dialing.forEach(o => {
        if (o.streamSettings?.sockopt?.mark === 255) {
            warnings.push(t('pro_warn_mark', { tag: o.tag || o.protocol || '?' }));
        }
    });
    _stripMark255(cfg);

    const socksIn = inbounds.find(i => i && i.protocol === 'socks' && i.tag === 'socks-test-in');
    if (!socksIn) warnings.push(t('pro_warn_no_socks'));
    else if (!MV_NONROOT && (String(socksIn.port) !== String(SOCKS_TEST_PORT) || socksIn.listen !== SOCKS_TEST_ADDR)) {
        // non-root: the APK moves this inbound onto the random loopback endpoint when it starts xray
        warnings.push(t('pro_warn_socks_addr'));
    }

    if (!outbounds.some(o => o && o.tag === 'direct')) warnings.push(t('pro_warn_no_direct'));
    if (!outbounds.some(o => o && o.tag === 'block')) warnings.push(t('pro_warn_no_block'));

    const rules = cfg.routing?.rules;
    if (!Array.isArray(rules) || !rules.length) warnings.push(t('pro_warn_no_rules'));
    else if (!rules.some(r => r && String(r.port || '') === '53')) warnings.push(t('pro_warn_no_dns_rule'));

    return { ok: true, config: JSON.stringify(cfg, null, 2), warnings };
}

function validateCustomConfigUi() {
    const area = document.getElementById('pro-config-input');
    const res = validateCustomConfig(area ? area.value : customConfigText);
    if (!res.ok) {
        showToast(t('toast_pro_invalid', { reason: res.error }), 'error');
        return false;
    }
    if (res.warnings.length) {
        showToast(res.warnings.join(' • '), 'error');
        return true;
    }
    showToast(t('toast_pro_valid'), 'success');
    return true;
}

function formatCustomConfig() {
    const area = document.getElementById('pro-config-input');
    if (!area) return;
    try {
        area.value = JSON.stringify(JSON.parse(area.value), null, 2);
        showToast(t('toast_pro_formatted'), 'success');
    } catch (e) {
        showToast(t('toast_pro_invalid', { reason: e.message || String(e) }), 'error');
    }
}

async function loadCustomConfigTemplate() {
    const area = document.getElementById('pro-config-input');
    if (!area) return;
    if (area.value.trim()) {
        const ok = await showConfirm(t('confirm_pro_template'));
        if (!ok) return;
    }
    area.value = customConfigTemplate();
}

// Writes `text` straight to config.json and reloads/restarts the engine the
// same way applyActiveConfig() does for generated configs.
function writeProConfigAndReload(text, options = {}) {
    const { force = false, onDone } = options;
    const res = validateCustomConfig(text);
    if (!res.ok) {
        showToast(t('toast_pro_invalid', { reason: res.error }), 'error');
        if (onDone) onDone(false);
        return;
    }
    showLoading(t("toast_reload_xray"));
    writeFileB64(CONFIG_JSON, res.config, () => {
        if (force) {
            _forceRestart(options, onDone);
            return;
        }
        execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control status`, (status) => {
            if (status === 'running') {
                execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control reload`, () => {
                    hideLoading();
                    _markStatusPending();
                });
            } else {
                hideLoading();
            }
            if (onDone) onDone(true);
        });
    });
}

function applyCustomConfig() {
    const area = document.getElementById('pro-config-input');
    const text = area ? area.value : customConfigText;
    const res = validateCustomConfig(text);
    if (!res.ok) {
        showToast(t('toast_pro_invalid', { reason: res.error }), 'error');
        return;
    }
    if (area) area.value = res.config;
    customConfigText = res.config;

    // Writes straight to CONFIG_JSON — the same file service.sh reads —
    // there is no separate draft file to keep in sync.
    writeProConfigAndReload(customConfigText, {
        onDone: (ok) => {
            if (!ok) return;
            if (res.warnings.length) showToast(res.warnings.join(' • '), 'error');
            else showToast(t('toast_pro_applied'), 'success');
        }
    });
}

// Flipping the switch only changes which editor the Dashboard shows; the
// engine is left alone until the user presses a button that applies. The one
// exception is turning professional mode OFF, which puts the selected node
// back in charge of config.json straight away.
function toggleProMode(checkbox) {
    const on = !!checkbox.checked;
    advSettings.proMode = on;

    const area = document.getElementById('pro-config-input');
    if (on && area && !area.value.trim()) {
        area.value = customConfigText || customConfigTemplate();
    }
    updateProModeVisibility();

    writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)), () => {
        if (on) {
            showToast(t('toast_pro_on'), 'success');
        } else {
            showToast(t('toast_pro_off'), 'success');
            if (activeConfig) applyActiveConfig();
        }
    });
}

// Loads profiles, the active-node pointer and advanced settings, in that
// order, then binds the settings form. This used to be two functions, the
// second monkey-patching the first at parse time; it only worked because of
// statement ordering relative to the DOMContentLoaded listener.
function loadState(callback) {
    execShell(`cat '${PROFILES_FILE}' 2>/dev/null || echo '{}'`, (profilesRaw) => {
        try {
            const parsed = JSON.parse(decodeBase64(profilesRaw));
            // MIGRATION PATCH: older builds stored a bare array per category.
            profiles = {};
            Object.keys(parsed).forEach(cat => {
                if (Array.isArray(parsed[cat])) {
                    profiles[cat] = { url: cat === "Manual" ? null : cat, nodes: parsed[cat] };
                } else {
                    profiles[cat] = parsed[cat];
                }
            });
        } catch (e) {
            console.warn("[loadState] profiles parse error, reset to {}");
            profiles = {};
        }

        execShell(`cat '${ACTIVE_FILE}' 2>/dev/null || echo ''`, (activeRaw) => {
            activeConfig = activeRaw.trim() || null;

            execShell(`cat '${SETTINGS_FILE}' 2>/dev/null || echo ''`, (settingsRaw) => {
                if (settingsRaw.trim()) {
                    try {
                        advSettings = JSON.parse(decodeBase64(settingsRaw.trim()));
                    } catch (e) {
                        console.warn("[loadState] settings corrupt, falling back to defaults.");
                    }
                }
                // config.v3.json missing but an older config.v2.json exists: carry it over without its fwmark 255
                const cfgCmd = `if [ -s '${CONFIG_JSON}' ]; then echo V4; cat '${CONFIG_JSON}'; else echo V2; cat '${LEGACY_CONFIG_JSON}' 2>/dev/null; fi`;
                execShell(cfgCmd, (configOut) => {
                    const nl = (configOut || '').indexOf('\n');
                    const legacy = (configOut || '').slice(0, nl < 0 ? undefined : nl).trim() === 'V2';
                    customConfigText = (nl < 0 ? '' : configOut.slice(nl + 1)).trim();
                    if (legacy && customConfigText) {
                        customConfigText = _dropMark255Text(customConfigText);
                        writeFileB64(CONFIG_JSON, customConfigText, () => {});
                    }
                    execShell(`cat '${HOSTS_FILE}' 2>/dev/null || echo ''`, (hostsRaw) => {
                        initHostsFileIfNeeded(hostsRaw || '', (finalText) => {
                            hostsFileText = finalText;
                            syncProviderNodesToNative();
                            bindSettingsToFormView();
                            if (callback) callback();
                        });
                    });
                });
            });
        });
    });
}

document.addEventListener('DOMContentLoaded', () => {
    loadState(() => {
        applyI18n();
        applyRunModeUi();
        updateStatusDisplay();
        _migrateNodeIds();
        renderProfiles();
        syncAutocheckList();
        sioAfterReload();
        importPendingSublist();
        checkDeepLink();
        checkProviderSync();
        checkProviderAdd();
        checkProviderInfo();
        checkProviderConnect();
        checkExternalRequest();
        extReconcile();
        renderExtBanner();
    });
});
 
// Turning Spoof SNI on suggests the server's own domain as the spoof domain. A value the user
// already has is kept, and an IP address is never suggested (it is not a valid SNI).
function onSpoofToggle() {
    const spoof = document.getElementById('edit-spoof');
    if (document.getElementById('edit-spoof-enabled').checked && !spoof.value.trim()) {
        const address = document.getElementById('edit-address').value.trim();
        if (address.includes('.') && !isIpAddr(address.replace(/^\[|\]$/g, ''))) spoof.value = address;
    }
    updateSpoofUi();
}

// Spoof SNI toggle of the node editor: the fields only show while it is on. Every method except
// decoy222 needs the root engine (raw packets), so non-root mode offers decoy222 only.
function updateSpoofUi() {
    const on = !!document.getElementById('edit-spoof-enabled')?.checked;
    const box = document.getElementById('spoof-fields');
    if (box) box.style.display = on ? '' : 'none';
    const method = document.getElementById('edit-spoof-method');
    if (!method) return;
    for (const o of method.options) o.disabled = !!MV_NONROOT && o.value !== 'decoy222';
    if (MV_NONROOT && on) method.value = 'decoy222';
    // decoy222 ignores spoofCount, and measures the TTL itself when it is empty
    const decoy = method.value === 'decoy222';
    const count = document.getElementById('edit-spoof-count');
    if (count) count.disabled = decoy;
    const ttl = document.getElementById('edit-spoof-ttl');
    if (ttl) ttl.placeholder = 'auto';
}

// Run mode (root / non-root). The mode box only exists in the APK host. In non-root mode the
// engine is a VpnService, so everything that is implemented with iptables / ip rules / netlink
// is greyed out (the values are still saved, they just have no effect).
function _runModeValue() {
    return MV_PROXYONLY ? 'proxy' : MV_NONROOT ? 'nonroot' : 'root';
}

function applyRunModeUi() {
    const k = window.ksu;
    const box = document.getElementById('runmode-box');
    if (box && k && typeof k.setMode === 'function') {
        box.style.display = '';
        const sel = document.getElementById('set-runmode');
        if (sel) sel.value = _runModeValue();
    }
    // "Root engine" (TUN / bpf2socks) only exists for the root engine: hide it in non-root mode
    const reRow = document.getElementById('set-rootengine')?.closest('.setting-item-row');
    if (reRow) reRow.style.display = MV_NONROOT ? 'none' : '';
    if (!MV_NONROOT) return;
    const notice = document.getElementById('nonroot-notice');
    if (notice) notice.style.display = '';
    refreshSocksLoopbackUi();
    // Professional mode doc: in non-root mode the app, not the config, decides where socks-test-in listens
    const socksDoc = document.querySelector('[data-i18n="pro_doc_socks"]');
    if (socksDoc) {
        socksDoc.setAttribute('data-i18n', 'pro_doc_socks_nonroot');
        socksDoc.innerHTML = t('pro_doc_socks_nonroot');
    }
    const hint = t('hint_root_only');
    const grey = (el, noNote) => {
        if (!el) return;
        el.classList.add('root-only-disabled');
        el.title = hint;
        el.querySelectorAll('input, select, button').forEach(c => { c.disabled = true; });
        // Red note right after the greyed block (a sibling, so the block's dimming doesn't fade it)
        if (!noNote && !el.dataset.rootNote) {
            el.dataset.rootNote = '1';
            const note = document.createElement('div');
            note.className = 'root-only-note';
            note.setAttribute('data-i18n', 'nonroot_unavailable');
            note.textContent = t('nonroot_unavailable');
            el.insertAdjacentElement('afterend', note);
        }
    };
    // "Apply proxy on" is NOT greyed out: the VpnService keeps the VPN up but leaves it idle
    // (no routes, xray stopped) on the network that is not selected. Only its hint differs.
    const nmDesc = document.querySelector('[data-i18n="desc_networkmode"]');
    if (nmDesc) {
        nmDesc.setAttribute('data-i18n', 'desc_networkmode_nonroot');
        nmDesc.textContent = t('desc_networkmode_nonroot');
    }
    if (MV_PROXYONLY) {
        // No VPN: nothing captures traffic, so the options about what gets captured have no effect
        if (notice) {
            notice.setAttribute('data-i18n', 'proxyonly_notice');
            notice.textContent = t('proxyonly_notice');
        }
        ['set-networkmode', 'set-mtu'].forEach(id => grey(document.getElementById(id)?.closest('.setting-item-row'), true));
        grey(document.getElementById('lan-bypass-list')?.closest('.settings-group-box'), true);
    }
    // The PC backend implements the upstream interface, and tethering on Linux.
    const pc = pcBackend();
    ['set-upstreamiface', 'set-enableipv6ula', 'set-allowtether',
     'set-bypassvpn', 'set-bypassiface', 'set-bypassiface-list']
    .filter(id => !(pc && (id === 'set-upstreamiface' || (id === 'set-allowtether' && pc.os === 'linux'))))
    .forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.disabled = true;
        grey(el.closest('.setting-item-row'));
    });
    grey(document.getElementById('bypassiface-sub-fields'), true);   // its row already has the note
    // Bypass LAN uses VpnService.Builder.excludeRoute(), Android 13+
    if (!(k && typeof k.sdk === 'function' && k.sdk() >= 33)) {
        const list = document.getElementById('lan-bypass-list');
        grey(list ? list.closest('.settings-group-box') : null);
    }
}

// Traffic Settings (non-root only): the SOCKS5 loopback endpoint of this install. The APK picks it at random on
// the first start (xhuskydg_helper get_randport) and keeps it, so apps cannot find the proxy by probing a
// well-known port; the button rolls a new one. Root mode has no such box: iptables keeps apps out already.
function refreshSocksLoopbackUi() {
    const box = document.getElementById('socks-loopback-box');
    if (!box) return;
    const k = window.ksu;
    box.style.display = (MV_NONROOT && k && typeof k.rerollSocksLoopback === 'function') ? '' : 'none';
    const v = document.getElementById('socks-loopback-value');
    if (v) v.textContent = `${SOCKS_TEST_ADDR}:${SOCKS_TEST_PORT}`;
}

async function rerollSocksLoopbackUi() {
    const k = window.ksu;
    if (!MV_NONROOT || !k || typeof k.rerollSocksLoopback !== 'function') return;
    if (!(await showConfirm(t('confirm_socks_loopback_roll')))) return;
    let spec = '';
    try { spec = k.rerollSocksLoopback(); } catch (e) { spec = ''; }
    if (!setSocksTestEndpoint(spec)) {
        showToast(t('toast_socks_loopback_failed'), 'error');
        return;
    }
    refreshSocksLoopbackUi();
    showToast(t('toast_socks_loopback_rolled'), 'success');
    // Rebuild config.v3.json with the new endpoint; restart the engine only if it is running (it starts
    // listening on the new endpoint then; the APK pins the inbound even if the config were stale).
    applyActiveConfig({ force: true, onlyIfRunning: true });
}

function changeRunMode(mode) {
    const k = window.ksu;
    if (!k || typeof k.setMode !== 'function') return;
    if (!confirm(t('runmode_switch_confirm'))) {
        const sel = document.getElementById('set-runmode');
        if (sel) sel.value = _runModeValue();
        return;
    }
    k.setMode(mode);
}

// Name of the node the service is (or will be) running with, for the status
// chip. Mirrors the resolution order used when the config is generated:
// professional mode > built-in direct node > selected profile node.
function getActiveNodeLabel() {
    const ext = extState();
    if (ext.active) return ext.name || ext.callerLabel || t('ext_unnamed');
    if (advSettings.proMode) return t('status_node_pro');
    if (!activeConfig) return t('builtin_direct_name');
    const sep = activeConfig.indexOf(':');
    const category = activeConfig.slice(0, sep);
    const id = activeConfig.slice(sep + 1);
    const node = profiles[category]?.nodes?.find(n => n.id === id);
    return node ? (node.name || node.address || id) : '';
}

// Rebuilt with textContent (never innerHTML): node names come from
// subscriptions and are untrusted.
function _setStatusBadge(text, nodeName, isExternal = false) {
    const badge = document.getElementById('service-status');
    if (!badge) return;
    badge.textContent = '';
    const textEl = document.createElement('span');
    textEl.className = 'status-text';
    textEl.textContent = text;
    badge.appendChild(textEl);
    if (nodeName) {
        const nodeEl = document.createElement('span');
        nodeEl.className = 'status-node' + (isExternal ? ' ext' : '');
        nodeEl.textContent = nodeName;
        badge.appendChild(nodeEl);
        badge.title = nodeName;
    } else {
        badge.removeAttribute('title');
    }
}

function updateStatusDisplay(done) {
    execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control status`, (status, stderr, errno) => {
        const badge = document.getElementById('service-status');
        const s = status || 'stopped';
        // "RUNNING - <name>" while an external session (magicv2ray://connect) is on
        _setStatusBadge(
            t('status_prefix') + s.toUpperCase(),
            errno === 0 ? getActiveNodeLabel() : '',
            errno === 0 && extState().active
        );
        renderExtBanner();
        if (errno !== 0) extReconcile();       // a session whose engine is gone is dropped
        badge.className = `status-badge ${errno === 0 ? 'active' : 'inactive'}`;
        // Tell the APK host, which shows the "proxy active" notification with the node name.
        try {
            if (window.ksu && typeof window.ksu.syncStatus === 'function') {
                window.ksu.syncStatus(errno === 0, getActiveNodeLabel());
            }
        } catch (e) { /* not running inside the APK */ }
        if (errno == 2) {
            showToast(t('toast_xray_core_crash'), "error");
        }
        if (typeof done === 'function') done(s, errno);
    });
}

// Tap on the status chip: open the "Proxy connection" page and look up the
// exit IP through the running service's socks-test-in inbound (api.ip.sb/geoip).
// Tapping "Check again" on that page re-checks (useful right after switching node).
function openProxyInfo() {
    const badge = document.getElementById('service-status');
    if (!badge) return;
    if (!badge.classList.contains('active')) {
        showToast(t('status_ip_not_running'), 'error');
        return;
    }
    switchTab('tab-proxyinfo');
    refreshProxyInfo();
}

const _PINFO_FIELDS = ['ip', 'isp', 'org', 'asn', 'node', 'latency', 'country', 'region', 'city',
                       'timezone', 'postal', 'continent', 'lat', 'lon'];
let _pinfoBusy = false;

function _pinfoSet(field, value) {
    const el = document.getElementById('pinfo-' + field);
    if (!el) return;
    const v = (value === undefined || value === null || value === '') ? '-' : String(value);
    el.textContent = v;   // textContent only: the reply comes from a third-party API
}

function _pinfoState(text, kind) {
    const el = document.getElementById('pinfo-state');
    if (!el) return;
    el.textContent = '';
    el.className = 'pinfo-state' + (kind ? ' ' + kind : '');
    if (!text) { el.hidden = true; return; }
    if (kind === 'busy') {
        const sp = document.createElement('div');
        sp.className = 'spinner-sm';
        el.appendChild(sp);
    }
    const tx = document.createElement('span');
    tx.textContent = text;
    el.appendChild(tx);
    el.hidden = false;
}


// ALPN <select>: a stored value that is not one of the presets is kept as an extra option.
function _setAlpnSelect(id, val) {
    const el = document.getElementById(id);
    if (!el) return;
    val = String(val || '').trim();
    if (val && ![...el.options].some(o => o.value === val)) {
        const o = document.createElement('option');
        o.value = val; o.textContent = val;
        el.appendChild(o);
    }
    el.value = val;
}

// ---- Geo-IP sources for the proxy info panel (raced in parallel) ----
const _GEO_IP_RE = /^[0-9a-fA-F:.]{3,45}$/;

function _normGeoIpSb(d) {
    if (!d || typeof d !== 'object' || !_GEO_IP_RE.test(String(d.ip || ''))) return null;
    return {
        ip: d.ip, isp: d.isp, organization: d.organization || d.asn_organization,
        asn: d.asn, country: d.country, country_code: d.country_code,
        region: d.region, region_code: d.region_code, city: d.city,
        timezone: d.timezone, postal_code: d.postal_code,
        continent_code: d.continent_code, latitude: d.latitude, longitude: d.longitude
    };
}

function _normGeoIpWho(d) {
    if (!d || typeof d !== 'object' || d.success === false || !_GEO_IP_RE.test(String(d.ip || ''))) return null;
    const c = d.connection || {}, tz = d.timezone || {};
    return {
        ip: d.ip, isp: c.isp, organization: c.org, asn: c.asn,
        country: d.country, country_code: d.country_code,
        region: d.region, region_code: d.region_code, city: d.city,
        timezone: tz.id, postal_code: d.postal,
        continent_code: d.continent_code, latitude: d.latitude, longitude: d.longitude
    };
}

// "Complete" = enough fields to fill the panel: address, ISP/ASN, country, region/city, coordinates.
function _geoComplete(d) {
    return !!(d && d.ip && d.country_code && (d.isp || d.organization) && d.asn &&
        (d.city || d.region) && d.latitude != null && d.longitude != null);
}

const _GEO_SOURCES = [
    { url: 'https://api.ip.sb/geoip', norm: _normGeoIpSb },
    { url: 'https://ipwho.is/', norm: _normGeoIpWho }
];

// Resolves { d, ms } with the first complete reply, else the first valid one, else { d: null }.
function _fetchGeoRace() {
    return new Promise((resolve) => {
        let pending = _GEO_SOURCES.length, done = false, partial = null;
        const finish = (v) => { if (!done) { done = true; resolve(v); } };
        _GEO_SOURCES.forEach((src) => {
            (async () => {
                try {
                    const res = await httpRequest({
                        url: src.url,
                        socks: `${SOCKS_TEST_ADDR}:${SOCKS_TEST_PORT}`,
                        timeoutMs: 8000,
                        failOnError: false
                    });
                    let d = null;
                    try { d = src.norm(JSON.parse(res.body.trim())); } catch (e) { /* invalid */ }
                    if (d) {
                        const ms = res.ok && res.totalMs !== null ? res.totalMs : null;
                        if (_geoComplete(d)) finish({ d, ms });
                        else if (!partial) partial = { d, ms };
                    }
                } catch (e) { /* this source failed; the other may still answer */ }
                if (--pending === 0) finish(partial || { d: null, ms: null });
            })();
        });
    });
}

// Real ping of the server through the running proxy. ksu.latencyProbe (LatencyProbe.java) sends a warm-up
// request and times only the second one on the same connection, like "Check HTTP", so the handshakes are not
// counted. Without that bridge call (remote WebUI, older APK) it falls back to a fresh request, which counts them.
// Independent of the IP lookup, so it shows even if that fails.
async function _testServerResponse() {
    const el = document.getElementById('pinfo-server');
    if (!el) return;
    el.className = '';
    el.textContent = t('pinfo_server_checking');
    let ms;
    if (window.ksu && typeof ksu.latencyProbe === 'function') {
        // drop a connection left from an earlier node, so this measures the current one
        if (typeof ksu.latencyProbeReset === 'function') ksu.latencyProbeReset();
        ms = await _latencyProbeKeepAlive();
    } else {
        ms = await _latencyProbeFresh();
    }
    el.className = ms === null ? 'error' : 'ok';
    el.textContent = ms === null ? t('pinfo_server_failed') : Math.round(ms) + ' ms';
}

async function refreshProxyInfo() {
    if (_pinfoBusy) return;
    _pinfoBusy = true;
    const panel = document.querySelector('.pinfo-panel');
    const btn = document.getElementById('pinfo-refresh-btn');
    if (btn) btn.disabled = true;
    if (panel) panel.classList.add('loading');
    _pinfoState(t('pinfo_checking'), 'busy');
    const serverTest = _testServerResponse();
    try {
        // api.ip.sb and ipwho.is are queried in parallel; the first reply that is
        // valid AND complete wins. An incomplete reply is only used when the
        // other source fails or is incomplete too.
        const { d, ms } = await _fetchGeoRace();
        if (!d) {
            _PINFO_FIELDS.forEach(f => _pinfoSet(f, null));
            _pinfoState(t('pinfo_failed'), 'error');
            return;
        }
        const isp = d.isp || '';
        const org = d.organization || '';
        _pinfoSet('ip', d.ip);
        _pinfoSet('isp', isp);
        _pinfoSet('org', org);
        _pinfoSet('asn', d.asn ? 'AS' + d.asn : '');
        _pinfoSet('node', getActiveNodeLabel());
        _pinfoSet('latency', ms !== null ? ms + ' ms' : '');
        _pinfoSet('country', d.country ? (d.country + (d.country_code ? ' (' + d.country_code + ')' : '')) : d.country_code);
        _pinfoSet('region', d.region ? (d.region + (d.region_code ? ' (' + d.region_code + ')' : '')) : d.region_code);
        _pinfoSet('city', d.city);
        _pinfoSet('timezone', d.timezone);
        _pinfoSet('postal', d.postal_code);
        _pinfoSet('continent', d.continent_code);
        _pinfoSet('lat', d.latitude);
        _pinfoSet('lon', d.longitude);
        _pinfoState(ms !== null ? t('pinfo_check_ok', { ms }) : '', ms !== null ? 'ok' : '');
    } finally {
        await serverTest;   // "Check again" stays disabled until both are done
        _pinfoBusy = false;
        if (btn) btn.disabled = false;
        if (panel) panel.classList.remove('loading');
    }
}

// After an action the engine takes a while to settle (a restart has a window where xray is untracked, and
// bpf2socks adds a probe + ~1.5 s start check), so ONE check 1.2 s later could land in that window and leave the
// badge on STOPPED until the app was reopened. Poll until the state the action should lead to is reached
// (`expect` = 'running' / 'stopped', or null for a single check), for at most ~12 s.
let _statusPendingSeq = 0;
function _markStatusPending(expect = 'running') {
    const badge = document.getElementById('service-status');
    if (!badge) return;
    _setStatusBadge(t('status_loading'), '');
    badge.className = 'status-badge active';
    const seq = ++_statusPendingSeq;          // a newer action takes over the polling
    let tries = 0;
    const poll = () => {
        if (seq !== _statusPendingSeq) return;
        updateStatusDisplay((s) => {
            if (seq !== _statusPendingSeq) return;
            if (expect && s !== expect && ++tries < 12) setTimeout(poll, 1000);
        });
    };
    setTimeout(poll, 1200);
}

// Only these verbs may be forwarded to `xhuskydg_helper proxy_control`. `action` reaches us
// from inline handlers, so it is validated against a fixed list rather than
// interpolated straight into the command.
const PROXY_CONTROL_ACTIONS = [
    'start', 'stop', 'restart', 'reload', 'status', 'reapply',
    'start_monitor_latency', 'stop_monitor_latency', 'reset_mobile_network',
    'gateway_start', 'gateway_stop', 'gateway_status'
];

async function toggleService(action) {
    // Stop while an external session runs = end it, which puts the node selected before it back.
    if (action === 'stop' && extState().active) {
        endExternalSession();
        return;
    }
    if (action === 'start' || action === 'restart') {
        if (advSettings.proMode) {
            const check = validateCustomConfig(customConfigText);
            if (!check.ok) {
                showToast(t('toast_pro_invalid', { reason: check.error }), "error");
                return;
            }
        }
        // No `!activeConfig` guard any more: an empty selection is the
        // built-in no-proxy node, which produces a perfectly startable
        // router-only config.
        showLoading(t("toast_reload_xray"));
        // Re-apply the mark rule for the live interface first, and only start
        // once that has actually completed — this used to be fire-and-forget,
        // racing the engine start against the routing rule it depends on.
        execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control reapply`, () => {
            applyActiveConfig({
                force: true,
                onDone: (ok) => { if (ok) _markStatusPending(); }
            });
        });
        hideLoading();
        return;
    }
    if (!PROXY_CONTROL_ACTIONS.includes(action)) {
        console.error('[toggleService] refusing unknown action:', action);
        return;
    }
    const expect = action === 'stop' ? 'stopped' : action === 'reload' ? 'running' : null;
    execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control ${action}`, () => {
        _markStatusPending(expect);
    });
}

const extractUrisFromText = (text) => {
    let uris = [];
    const rawLines = text.split(/\r?\n/);

    rawLines.forEach(line => {
        let trimmedLine = line.trim();
        if (!trimmedLine) return;

        if (trimmedLine.startsWith('{') && trimmedLine.endsWith('}')) {
            // It must be one line
            try {
                const parsedObj = JSON.parse(trimmedLine);
                uris.push(convert_outbound_to_uri(parsedObj));
            } catch (e) {
                console.warn("Cannot parse JSON:", trimmedLine);
                console.warn(e);
            };
        } else if (!trimmedLine.includes('://') && /^[A-Za-z0-9+/=]+$/.test(trimmedLine)) {
            try {
                const decoded = decodeBase64(trimmedLine);
                if (decoded) {
                    uris = uris.concat(extractUrisFromText(decoded));
                }
            } catch (e) {
                console.warn("Line looks like Base64 but failed to decode safely:", trimmedLine);
            }
        } else if (trimmedLine.includes('://')) {
            // Accept known proxy protocol schemes
            if (/^(vmess|vless|trojan|ss|shadowsocks|wireguard|wg|hysteria2|hy2|masque|socks|socks5|http):\/\//i.test(trimmedLine)) {
                uris.push(trimmedLine);
            }
        }
    });
    return uris;
};
 
function processImport() {
    const input = document.getElementById('import-input').value.trim();
    if (!input) return showToast(t('toast_empty_import'), "error");

    if (input.startsWith('http://') || input.startsWith('https://')) {
        if (!_importSubscriptionUrl(input)) return;
    } else {
        const xrayConfigs = extractUrisFromText(input);
        parseAndAppendNodes("Manual", xrayConfigs, null);
    }

    document.getElementById('import-input').value = "";
}

// Categories whose subscription is being fetched right now. Shown by
// renderProfiles() as a category with a loading row under it, instead of a
// full-screen overlay: the page stays usable while the fetch runs.
const _subFetching = new Map(); // category -> URL, including imports that haven't created a profile yet

function _endSubFetch(category, render = true) {
    _subFetching.delete(category);
    if (render) renderProfiles();
}

// The hostname is only a suggested display name. Two different links can
// share it, including when the first request is still in flight.
function _importSubscriptionUrl(url) {
    let link;
    try { link = new URL(url); }
    catch (e) { showToast(t('toast_invalid_sub'), 'error'); return false; }

    function sameLink(other) {
        if (!other) return false;
        try { return new URL(other).href === link.href; } catch (e) { return false; }
    }
    for (const pending of _subFetching.values()) {
        if (sameLink(pending)) return true;
    }
    const existing = Object.keys(profiles).find(c => sameLink(profiles[c]?.url));
    if (existing) {
        showConfirm(t('confirm_refresh_sub', { name: existing }), { okText: t('menu_reload') }).then(ok => {
            if (ok && sameLink(profiles[existing]?.url)) reloadCategory(existing);
        });
    } else {
        fetchSubscription(_freeSubscriptionName(link.hostname), url);
    }
    return true;
}

function _freeSubscriptionName(host) {
    let name = host, i = 2;
    while (name in profiles || _subFetching.has(name)) name = `${host} (${i++})`;
    return name;
}

async function fetchSubscription(category, url, isReload = false) {
    if (_subFetching.has(category)) return;   // this category is already being fetched
    const original = profiles[category], originalUrl = original?.url;
    _subFetching.set(category, url);
    renderProfiles();

    const socks = await _socksIfRunning();

    // Certificate validation is ON by default. It used to be disabled
    // unconditionally, which let any on-path attacker substitute the
    // subscription body — and subscription content reaches a root shell.
    // Hosts with a self-signed certificate can opt out per subscription.
    const allowInsecure = original?.insecure === true;
    if (allowInsecure) {
        showToast(t('toast_sub_insecure_warn'), 'info');
    }

    const userAgent = (original?.useragent || "").trim() || DEFAULT_SUB_USERAGENT;

    // Made by the app (HttpBridge): the system trust store validates https, and the URL, the
    // user agent and the flag never pass through a shell.
    const r = await httpRequest({
        url,
        socks,
        headers: { 'User-Agent': userAgent },
        schemes: 'http,https',
        maxRedirects: 3,
        timeoutMs: 15000,
        maxBytes: 16 * 1024 * 1024,
        allowInsecureTls: allowInsecure
    });

    {
        const res = r.ok ? r.body : '';
        const stderr = r.error || '';
        const errno = r.ok ? 0 : 1;
        if (!res || res.trim() === "") {
            _endSubFetch(category);
            const why = (stderr || '').split('\n').filter(Boolean).pop() || (errno ? 'exit ' + errno : '');
            return showToast(t('toast_fetch_failed') + (why ? ' — ' + why : ''), "error");
        }

        // A subscription body is either a plain URI list or one big base64
        // blob wrapping that list.
        let parsedContent = res.trim();
        const cleanRes = parsedContent.replace(/[\s\r\n]+/g, '');
        if (/^[A-Za-z0-9+/=_-]+$/.test(cleanRes)) {
            const decodedAll = tryDecodeBase64(cleanRes);
            if (decodedAll && decodedAll.includes('://')) {
                parsedContent = decodedAll;
            }
        }

        // Drop the loading row first; parseAndAppendNodes renders the result
        // (or, when nothing usable came back, the placeholder just disappears).
        _endSubFetch(category, false);
        // The user can rename, replace or delete a category while the request is in flight.
        if (original && (profiles[category] !== original || original.url !== originalUrl)) return renderProfiles();
        if (!original && profiles[category]) category = _freeSubscriptionName(category);
        categoryExpandedState[category] = true;   // show the full node list
        if (!parseAndAppendNodes(category, extractUrisFromText(parsedContent), url, isReload)) {
            categoryExpandedState[category] = false;
            renderProfiles();
        }
        // Quota / expiry from the Subscription-Userinfo response header. A reload without the
        // header clears a stale value, so a provider that dropped it doesn't keep showing old data.
        if (profiles[category]) {
            const usage = parseSubUserinfo(r.userinfo);
            if (usage) profiles[category].usage = usage; else delete profiles[category].usage;
            saveProfiles();
            renderProfiles();
        }
    }
}

// "upload=3227862256; download=49747199155; total=1073741822926258200; expire=1798437240"
// -> {up, down, total, expire} (bytes / unix seconds), or null when nothing usable is in it.
// Values past 2^53 lose their last digits as Numbers, which is irrelevant for a GB display.
function parseSubUserinfo(header) {
    if (!header || typeof header !== 'string') return null;
    const f = {};
    header.split(';').forEach(part => {
        const i = part.indexOf('=');
        if (i < 0) return;
        const v = parseFloat(part.slice(i + 1).trim());
        if (isFinite(v) && v >= 0) f[part.slice(0, i).trim().toLowerCase()] = v;
    });
    const up = f.upload || 0, down = f.download || 0;
    const total = f.total || 0, expire = f.expire || 0;
    if (!total && !expire && !up && !down) return null;
    return { up, down, total, expire };
}

function _fmtBytesGB(n, nf) {
    const GB = 1024 * 1024 * 1024;
    if (n < GB) return nf.format(n / (1024 * 1024)) + ' MB';
    if (n >= GB * 1024) return nf.format(n / (GB * 1024)) + ' TB';
    return nf.format(n / GB) + ' GB';
}

// Usage bar + expiry line shown under a subscription's header.
function _mkSubUsageRow(usage) {
    const nf = new Intl.NumberFormat(currentLang === 'zh-tw' ? 'zh-TW' : currentLang, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const used = usage.up + usage.down;
    const row = document.createElement('div');
    row.className = 'sub-usage-row';
    if (usage.total > 0) {
        const pct = Math.min(100, used / usage.total * 100);
        const bar = document.createElement('div');
        bar.className = 'sub-usage-bar' + (pct >= 90 ? ' danger' : '');
        const fill = document.createElement('div');
        fill.className = 'sub-usage-fill';
        fill.style.width = pct + '%';
        const label = document.createElement('span');
        label.textContent = `${_fmtBytesGB(used, nf)}/${_fmtBytesGB(usage.total, nf)}`;
        bar.appendChild(fill);
        bar.appendChild(label);
        row.appendChild(bar);
    } else {
        const label = document.createElement('span');
        label.className = 'sub-usage-text';
        label.textContent = _fmtBytesGB(used, nf);
        row.appendChild(label);
    }
    if (usage.expire > 0) {
        const exp = document.createElement('small');
        exp.className = 'sub-usage-expire' + (usage.expire * 1000 < Date.now() ? ' expired' : '');
        const d = new Date(usage.expire * 1000);
        const when = d.toLocaleString(currentLang === 'zh-tw' ? 'zh-TW' : currentLang, { dateStyle: 'medium', timeStyle: 'short' });
        exp.textContent = t(usage.expire * 1000 < Date.now() ? 'sub_expired_at' : 'sub_valid_until', { date: when });
        row.appendChild(exp);
    }
    return row;
}
 
function buildNodeKey(node) {
    if (node.protocol === 'vmess') {
        try {
            const b64 = (node.rawUri || '').substring('vmess://'.length).split('#')[0].trim();
            const obj = JSON.parse(decodeBase64(b64));
            delete obj.ps;
            return 'vmess|' + JSON.stringify(obj, Object.keys(obj).sort());
        } catch (e) {
            return ['vmess', node.address, node.port, node.uuid, node.security].join('|');
        }
    }
    const rawNoFragment = (node.rawUri || '').replace(/#.*$/, '');
    return [
        node.protocol || '',
        node.address  || '',
        node.port     || '',
        node.uuid     || '',
        node.security || '',
        rawNoFragment
    ].join('|');
}

function parseAndAppendNodes(category, xrayConfigs, url = null, isReload = false, silent = false) {
    if (!Array.isArray(xrayConfigs) || xrayConfigs.length === 0) {
        if (!silent) showToast(t('toast_no_configs_extracted'), "error");
        return false;
    }

    const previous = isReload && !silent ? profiles[category]?.nodes : null;
    // The order before this reload, for a category the user sorted by hand.
    const customOrder = isReload && profiles[category]?.customOrder ? profiles[category].nodes : null;
    // Flags already looked up survive a reload: node ids are stable hashes.
    const _oldFlags = new Map();
    if (isReload && profiles[category]) {
        profiles[category].nodes.forEach(n => {
            if (n.loc || n.locFail) _oldFlags.set(n.id, { loc: n.loc, locFail: n.locFail });
        });
        // Policy groups are user-made nodes that merely live in this category.
        profiles[category].nodes = profiles[category].nodes.filter(_isGroupNode);
    }

    if (!profiles[category]) {
        profiles[category] = { url: url, nodes: [] };
    } else if (url) {
        profiles[category].url = url;
    }
 
    let importedCount = 0;
    const shouldDedup = profiles[category].dedup !== false; // default true
    const existingKeys = shouldDedup
        ? new Set(profiles[category].nodes.map(n => buildNodeKey(n)))
        : null;
    const takenIds = new Set(profiles[category].nodes.map(n => n.id));
    xrayConfigs.forEach(line => {
        const parsedNode = parseProxyUri(line);
        if (parsedNode) {
            const duplicate = shouldDedup && existingKeys.has(buildNodeKey(parsedNode));
            if (!duplicate) {
                // Stable id: the same node keeps the same "category:id" across reloads,
                // so a pinned (selected) node survives a subscription refresh.
                parsedNode.id = _hashNodeId(parsedNode, takenIds);
                takenIds.add(parsedNode.id);
                const _f = _oldFlags.get(parsedNode.id);
                if (_f) { if (_f.loc) parsedNode.loc = _f.loc; if (_f.locFail) parsedNode.locFail = _f.locFail; }
                profiles[category].nodes.push(parsedNode);
                if (shouldDedup) existingKeys.add(buildNodeKey(parsedNode));
                importedCount++;
            }
        }
    });

    if (customOrder) profiles[category].nodes = _keepNodeOrder(customOrder, profiles[category].nodes);

    if (isReload) {
        if (!silent) showToast(t('toast_reload_success', { count: profiles[category].nodes.length, cat: category }), "success");
        if (activeConfig && activeConfig.startsWith(category + ':')) {
            const [_, currentId] = activeConfig.split(':');
            const stillExists = profiles[category].nodes.some(n => n.id === currentId);
            if (!stillExists) {
                activeConfig = null;
                saveActiveConfig();
            }
        }
    } else if (!silent) {
        if (importedCount === 0) {
            showToast(t('toast_no_new_configs'), "info");
        } else {
            showToast(t('toast_imported_count', { count: importedCount, cat: category }), "info");
        }
    }
 
    if (!silent) {            // silent callers (background import) save and render once at the end
        const routeChanges = previous && _syncRouteNodes(profiles[category], previous);
        saveProfiles();
        renderProfiles();
        _refreshIfPolicyGroupsUsed();
        if (routeChanges?.changed) writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)));
        if (routeChanges?.missing) showToast(t('toast_route_node_invalid'), 'error');
        else if (routeChanges?.changed) showToast(t('toast_route_node_updated'), 'info');
        autoFetchFlags(category);
    }
    return true;
}

// Sorts the freshly imported `nodes` of a subscription back into the order of `previous` (the list the
// user arranged by hand). A node is recognised by its id (a hash of its settings) plus name, then by id
// alone (renamed by the provider), then by protocol + name when that pair is unique on both sides (the
// provider rotated the server or the credentials). Nodes that are really new go to the end, in the
// provider's order; nodes that are gone simply drop out.
function _keepNodeOrder(previous, nodes) {
    const rank = new Map();             // node -> index in `previous`
    const taken = new Set();
    const match = (keyOf, uniqueOnly) => {
        const olds = new Map(), news = new Map();
        const add = (map, key, value) => map.has(key) ? map.get(key).push(value) : map.set(key, [value]);
        previous.forEach((n, i) => { if (!taken.has(i)) add(olds, keyOf(n), i); });
        nodes.forEach(n => { if (!rank.has(n)) add(news, keyOf(n), n); });
        news.forEach((list, key) => {
            const from = olds.get(key);
            if (!from || (uniqueOnly && (from.length > 1 || list.length > 1))) return;
            list.slice(0, from.length).forEach((n, i) => { rank.set(n, from[i]); taken.add(from[i]); });
        });
    };
    match(n => JSON.stringify([n.id, n.name]));
    match(n => n.id);
    match(n => JSON.stringify([n.protocol, n.name]), true);
    const at = n => rank.has(n) ? rank.get(n) : previous.length;
    return nodes.slice().sort((a, b) => at(a) - at(b));     // stable: new nodes keep their order
}

function reloadCategory(category) {
    const catData = profiles[category];
    if (!catData || !catData.url) {
        return showToast(t('toast_no_sub_url'), "info");
    }
    fetchSubscription(category, catData.url, true);
}
 
function parseProxyUri(uri) {
    try {
        uri = uri.trim();
        // Normalize once, up front: a bare (un-bracketed) IPv6 host, e.g.
        // "vless://uuid@2606:4700::1:443", is invalid per RFC 3986 and the
        // WHATWG URL parser rejects it outright. From here on `uri` (and
        // therefore every `rawUri` we persist below) is the corrected,
        // properly-bracketed form — the fix lives in the stored URI itself,
        // not just in a transient copy used for parsing.
        uri = normalizeUriIPv6Host(uri);
        const protocolMatch = uri.match(/^([^:]+):\/\//);
        if (!protocolMatch) return null;
        const protocol = protocolMatch[1].toLowerCase();
        if (!['vless', 'vmess', 'trojan', 'ss', 'shadowsocks', 'wireguard', 'wg', 'hysteria2', 'hy2', 'masque', 'socks', 'socks5', 'http'].includes(protocol)) return null;

        // vmess uses a base64-encoded JSON payload — parse it differently
        if (protocol === 'vmess') {
            const base64Part = uri.substring('vmess://'.length).split('#')[0].trim();
            let name = "Unnamed Node";
            const hashIdx = uri.lastIndexOf('#');
            if (hashIdx !== -1) {
                try { name = decodeURIComponent(uri.substring(hashIdx + 1)).trim(); } catch (e) {}
            }
            try {
                const rawJson = decodeBase64(base64Part);
                const c = JSON.parse(rawJson);
                if (!c.add || !c.port || !c.id) return null;
                if (c.ps) name = c.ps;
                return {
                    id: Math.random().toString(36).substr(2, 9),
                    name,
                    protocol: 'vmess',
                    address: c.add,
                    port: String(c.port),
                    uuid: c.id,
                    security: c.tls || "none",
                    rawUri: uri
                };
            } catch (e) {
                console.error("[parseProxyUri] vmess base64/JSON parse error:", e, uri);
                return null;
            }
        }

        // Shadowsocks: ss://base64(method:password)@host:port#name
        // or          ss://method:password@host:port#name
        if (protocol === 'ss' || protocol === 'shadowsocks') {
            try {
                let remaining = uri.substring(uri.indexOf('://') + 3);
                let name = "Unnamed Node";
                if (remaining.includes('#')) {
                    const hashIdx = remaining.lastIndexOf('#');
                    try { name = decodeURIComponent(remaining.substring(hashIdx + 1)).trim(); } catch(e) {}
                    remaining = remaining.substring(0, hashIdx);
                }
                // Remove plugin params (?plugin=...)
                const qIdx = remaining.indexOf('?');
                if (qIdx !== -1) remaining = remaining.substring(0, qIdx);

                let method = "aes-256-gcm", password = "", address = "", port = "8388";
                const atIdx = remaining.lastIndexOf('@');
                if (atIdx !== -1) {
                    const userPart = remaining.substring(0, atIdx);
                    const hostPart = remaining.substring(atIdx + 1);
                    // Try base64 decode userPart
                    let decoded = null;
                    try { decoded = decodeBase64(userPart); } catch(e) {}
                    if (decoded && decoded.includes(':')) {
                        const ci = decoded.indexOf(':');
                        method = decoded.substring(0, ci);
                        password = decoded.substring(ci + 1);
                    } else if (userPart.includes(':')) {
                        const ci = userPart.indexOf(':');
                        method = decodeURIComponent(userPart.substring(0, ci));
                        password = decodeURIComponent(userPart.substring(ci + 1));
                    }
                    const lastColon = hostPart.lastIndexOf(':');
                    address = unwrapIPv6(hostPart.substring(0, lastColon));
                    port = hostPart.substring(lastColon + 1);
                } else {
                    // Entire remaining is base64
                    let decoded = null;
                    try { decoded = decodeBase64(remaining); } catch(e) {}
                    if (decoded) {
                        const atI = decoded.lastIndexOf('@');
                        if (atI !== -1) {
                            const u = decoded.substring(0, atI);
                            const h = decoded.substring(atI + 1);
                            const ci = u.indexOf(':');
                            if (ci !== -1) { method = u.substring(0, ci); password = u.substring(ci + 1); }
                            const lc = h.lastIndexOf(':');
                            address = unwrapIPv6(h.substring(0, lc)); port = h.substring(lc + 1);
                        }
                    }
                }
                if (!address) return null;
                return {
                    id: Math.random().toString(36).substr(2, 9),
                    name,
                    protocol: 'shadowsocks',
                    address,
                    port,
                    uuid: password,
                    security: method,
                    rawUri: uri
                };
            } catch(e) { return null; }
        }

        // WireGuard: wireguard://secretKey@host:port?publickey=...&...#name
        if (protocol === 'wireguard' || protocol === 'wg') {
            try {
                const fixedUri = uri.replace(/^(wg|wireguard):\/\//i, 'https://');
                const u = new URL(fixedUri);
                const p = new URLSearchParams(u.search);
                const name = u.hash ? decodeURIComponent(u.hash.substring(1)) : "WireGuard";
                return {
                    id: Math.random().toString(36).substr(2, 9),
                    name,
                    protocol: 'wireguard',
                    address: unwrapIPv6(u.hostname),
                    port: u.port || "443",
                    uuid: u.username ? decodeURIComponent(u.username) : "",
                    security: "none",
                    rawUri: uri
                };
            } catch(e) { return null; }
        }

        // Hysteria2: hysteria2://password@host:port?...#name
        if (protocol === 'hysteria2' || protocol === 'hy2') {
            try {
                const fixedUri = uri.replace(/^(hy2|hysteria2):\/\//i, 'https://');
                const u = new URL(fixedUri);
                const p = new URLSearchParams(u.search);
                const name = u.hash ? decodeURIComponent(u.hash.substring(1)) : "Hysteria2";
                return {
                    id: Math.random().toString(36).substr(2, 9),
                    name,
                    protocol: 'hysteria2',
                    address: unwrapIPv6(u.hostname),
                    port: u.port || "443",
                    uuid: decodeURIComponent(u.username),
                    security: "tls",
                    hy2ObfsPassword: p.get('obfs-password') || p.get('obfsPassword') || "",
                    rawUri: uri
                };
            } catch(e) { return null; }
        }

        // MASQUE: masque://[user[:pass]@]host:port?...#name
        if (protocol === 'masque') {
            try {
                const u = new URL(uri.replace(/^masque:\/\//i, 'https://'));
                const name = u.hash ? decodeURIComponent(u.hash.substring(1)) : "MASQUE";
                return {
                    id: Math.random().toString(36).substr(2, 9),
                    name,
                    protocol: 'masque',
                    address: unwrapIPv6(u.hostname),
                    port: u.port || "443",
                    uuid: "",
                    security: "tls",
                    rawUri: uri
                };
            } catch(e) { return null; }
        }

        // SOCKS / SOCKS5: socks5://user:pass@host:port#name
        if (protocol === 'socks' || protocol === 'socks5') {
            try {
                const fixedUri = uri.replace(/^(socks5|socks):\/\//i, 'https://');
                const u = new URL(fixedUri);
                const name = u.hash ? decodeURIComponent(u.hash.substring(1)) : "SOCKS";
                return {
                    id: Math.random().toString(36).substr(2, 9),
                    name,
                    protocol: 'socks',
                    address: unwrapIPv6(u.hostname),
                    port: u.port || "443",
                    uuid: u.username ? decodeURIComponent(u.username) : "",
                    security: "none",
                    rawUri: uri
                };
            } catch(e) { return null; }
        }

        // HTTP proxy: http://user:pass@host:port#name
        if (protocol === 'http') {
            try {
                const u = new URL(uri);
                const name = u.hash ? decodeURIComponent(u.hash.substring(1)) : "HTTP Proxy";
                return {
                    id: Math.random().toString(36).substr(2, 9),
                    name,
                    protocol: 'http',
                    address: unwrapIPv6(u.hostname),
                    port: u.port || "8080",
                    uuid: u.username ? decodeURIComponent(u.username) : "",
                    security: "none",
                    rawUri: uri
                };
            } catch(e) { return null; }
        }

        // vless / trojan use standard user@host:port?params format
        let remaining = uri.substring(protocol.length + 3);
 
        let name = "Unnamed Node";
        if (remaining.includes('#')) {
            const hashIdx = remaining.lastIndexOf('#');
            name = decodeURIComponent(remaining.substring(hashIdx + 1)).trim();
            remaining = remaining.substring(0, hashIdx);
        }
 
        const atIndex = remaining.lastIndexOf('@');
        if (atIndex === -1) return null;
 
        const uuid = remaining.substring(0, atIndex);
        const hostAndParams = remaining.substring(atIndex + 1);
 
        const hostBlock = hostAndParams.split('?')[0];
        let address = hostBlock;
        let port = "443";
 
        if (hostBlock.startsWith('[')) {
            const bracketEnd = hostBlock.indexOf(']');
            address = unwrapIPv6(hostBlock.substring(0, bracketEnd + 1));
            if (hostBlock[bracketEnd + 1] === ':') {
                port = hostBlock.substring(bracketEnd + 2);
            }
        } else if (hostBlock.includes(':')) {
            const lastColon = hostBlock.lastIndexOf(':');
            address = hostBlock.substring(0, lastColon);
            port = hostBlock.substring(lastColon + 1);
        }
 
        let security = "none";
        const secMatch = hostAndParams.match(/[?&]security=([^&]+)/);
        if (secMatch) security = secMatch[1];
 
        return {
            id: Math.random().toString(36).substr(2, 9),
            name,
            protocol,
            address,
            port,
            uuid,
            security,
            rawUri: uri
        };
    } catch (e) {
        console.error("[parseProxyUri] error:", e, uri);
        return null;
    }
}

// Legacy rules use the first matching remark. New selections also store the
// subscription and node IDs; their display names need not be unique.
const ROUTING_BUILTIN_TAGS_UI = ['proxy', 'direct', 'block', 'drop'];

function _nodeRemark(node) {
    return (node && (node.name || node.address)) || '';
}

function _ruleOutboundFields(rule) {
    const fields = { outboundTag: String(rule.outboundTag || 'proxy') };
    if (typeof rule.subscriptionId === 'string' && rule.subscriptionId) fields.subscriptionId = rule.subscriptionId;
    if (typeof rule.nodeId === 'string' && rule.nodeId) fields.nodeId = rule.nodeId;
    return fields;
}

function _ruleOutboundType(rule) {
    if (rule.subscriptionId || rule.nodeId) return 'node';
    const tag = rule.outboundTag || 'proxy';
    if (ROUTING_BUILTIN_TAGS_UI.includes(tag)) return 'builtin';
    return tag.startsWith(POLICY_GROUP_PREFIX) ? 'group' : 'node';
}

// Number duplicates for display only. Build this once per expanded category.
function _routeNodeLabels(category) {
    const groups = new Map(), labels = new Map();
    for (const node of profiles[category].nodes) {
        if (_isGroupNode(node)) continue;
        const name = _nodeRemark(node);
        if (!groups.has(name)) groups.set(name, []);
        groups.get(name).push(node);
        labels.set(node, name);
    }
    for (const [name, nodes] of groups) {
        if (nodes.length > 1) nodes.forEach((n, i) => labels.set(n, `${name} (${i + 1})`));
    }
    return labels;
}

function _uniqueRouteNode(nodes, name) {
    const matches = nodes.filter(n => !_isGroupNode(n) && _nodeRemark(n) === name);
    return matches.length === 1 ? matches[0] : null;
}

function _boundRouteNode(nodes, rule) {
    return rule.nodeId ? nodes.find(n => !_isGroupNode(n) && n.id === rule.nodeId)
        : _uniqueRouteNode(nodes, rule.outboundTag);
}

function _resolveRouteNode(rule) {
    if (rule.nodeId && !rule.subscriptionId) return null;
    for (const category of Object.keys(profiles)) {
        const cat = profiles[category];
        if (rule.subscriptionId && cat?.id !== rule.subscriptionId) continue;
        const node = rule.subscriptionId ? _boundRouteNode(cat.nodes, rule)
            : cat?.nodes?.find(n => !_isGroupNode(n) && _nodeRemark(n) === rule.outboundTag);
        if (node) return { category, node };
    }
    return null;
}

// Only a refresh can recover a missing ID by name. Both lists must have
// exactly one match, otherwise deleting a duplicate could switch the route.
function _syncRouteNodes(cat, previous) {
    let changed = false, missing = false;
    for (const rule of advSettings.routingRules || []) {
        if (!rule || !cat.id || rule.subscriptionId !== cat.id) continue;
        let node = _boundRouteNode(cat.nodes, rule);
        if (!node) {
            if (!previous.some(n => n.id === rule.nodeId)) continue;
            const old = _uniqueRouteNode(previous, rule.outboundTag);
            if (old?.id === rule.nodeId) node = _uniqueRouteNode(cat.nodes, rule.outboundTag);
            if (!node) { missing = true; continue; }
        }
        if (rule.nodeId !== node.id || rule.outboundTag !== _nodeRemark(node)) {
            rule.nodeId = node.id;
            rule.outboundTag = _nodeRemark(node);
            changed = true;
        }
    }
    return { changed, missing };
}

function _syncRouteNodeName(cat, index, node) {
    const name = _nodeRemark(node);
    if (!cat.id || name === _nodeRemark(cat.nodes[index])) return;
    const rules = (advSettings.routingRules || []).filter(r => r?.subscriptionId === cat.id && r.nodeId === node.id);
    if (!rules.length) return;
    rules.forEach(r => { r.outboundTag = name; });
    writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)));
}

// helper.js already turns {remark: URI} into node outbounds. Give bound
// rules a private remark only in the generated copy, never in saved rules.
function _resolveRouteTargets() {
    const routeNodeUris = Object.create(null);
    const routingRules = (advSettings.routingRules || []).map(rule => {
        if (!rule || rule.enabled === false || rule.ext === true) return rule;
        if (_ruleOutboundType(rule) !== 'node') return rule;
        const tag = rule.outboundTag;
        const node = _resolveRouteNode(rule)?.node;
        if (!node?.rawUri) return null;
        // Keep legacy names out of the ID namespace, even when they start with "ref:".
        const key = rule.subscriptionId ? `ref:id:${rule.subscriptionId}:${node.id}`
            : tag.startsWith('ref:') ? `ref:name:${tag}` : tag;
        routeNodeUris[key] = node.rawUri;
        return key === tag ? rule : { ...rule, outboundTag: key };
    }).filter(Boolean);
    return { routingRules, routeNodeUris };
}

// "DNS Configuration" off: its settings are ignored and the defaults apply (the saved values are kept).
function dnsSettingsFor(settings) {
    return applyDnsPreset(settings && settings.localDns ? settings : Object.assign({}, settings, DNS_SETTINGS_DEFAULTS));
}
function dnsSetting(key) {
    return dnsSettingsFor(advSettings)[key];
}

function _resolveXrayConfig(rawUri) {
    // A copy, so routeNodeUris never leaks into the persisted advSettings.
    const genSettings = Object.assign({}, dnsSettingsFor(advSettings), {
        ..._resolveRouteTargets(),
        policyGroupsResolved: _collectPolicyGroupsResolved()
    });
    let config_json = {};
    // An active policy group: the base config is built from its first member
    // (that node becomes the `proxy` outbound / fallback) and helper.js then
    // points every "proxy" rule at the group's balancer.
    if (rawUri && rawUri.startsWith('pgroup://')) {
        const gid = rawUri.slice('pgroup://'.length);
        const eg = window._extGroup;       // a group an external session defined in its connect uri (never saved)
        if (eg && eg.id === gid && Array.isArray(eg.uris) && eg.uris.length) {
            genSettings.policyGroupsResolved = [{ id: eg.id, type: eg.type, uris: eg.uris }]
                .concat(_collectPolicyGroupsResolved().filter(x => x.id !== eg.id));
            genSettings.activeGroupId = gid;
            rawUri = eg.uris[0];
        } else {
            const g = _findPolicyGroup(gid);
            const members = g ? _policyGroupNodes(g) : [];
            if (!members.length) throw new Error(t('toast_pg_empty'));
            genSettings.policyGroupsResolved = _collectPolicyGroupsResolved(gid);
            genSettings.activeGroupId = gid;
            rawUri = members[0].rawUri;
        }
    }
    if (rawUri && rawUri.startsWith('chain://')) {
        config_json = convert_chain_hops_to_xray_json(parseChainHops(rawUri), genSettings, MV_NONROOT);
    } else {
        config_json = convert_uri_to_xray_json(rawUri, genSettings, MV_NONROOT);
    }
    return config_json;
}

async function selectNode(category, id) {
    const node = profiles[category]?.nodes?.find(n => n.id === id);
    if (!node) return false;
 
    // Reject a node whose config cannot be generated *before* making it
    // active — otherwise the next start writes an unusable config.json,
    // xray exits, and the routing rules blackhole the device.
    const res = resolveXrayConfigChecked(node.rawUri);
    if (!res.ok) {
        showToast(t('toast_config_invalid', { reason: res.error }), 'error');
        return false;
    }

    // Plaintext VLESS (no TLS/REALITY, no VLESS Encryption) or plaintext Trojan
    // (no TLS): swap the usual confirmation for an explicit warning, so it is a
    // deliberate choice. A chain with both kinds of hop shows both warnings.
    const nodeName = node.name || node.address || id;
    const plainWarnings = [];
    if (isPlainVlessUri(node.rawUri)) plainWarnings.push(t('warn_plain_vless', { name: nodeName }));
    if (isPlainTrojanUri(node.rawUri)) plainWarnings.push(t('warn_plain_trojan', { name: nodeName }));
    const confirmed = plainWarnings.length
        ? await showConfirm(plainWarnings.join('\n\n'), { okText: t('warn_plain_vless_ok') })
        : await showConfirm(t('confirm_connect_node', { name: nodeName }));
    if (!confirmed) return false;

    activeConfig = `${category}:${id}`;
    saveActiveConfig();
    renderProfiles();

    // An external session owns the engine: the new selection is used when it ends.
    if (extState().active) {
        extRefreshBase();
        showToast(t('ext_select_deferred'), 'info');
        return true;
    }

    // Write the config and restart only if the engine is already running.
    applyActiveConfig();
    return true;
}
 
// Selecting the built-in node simply clears the node pointer: activeConfig
// null is what every other code path already treats as "nothing selected",
// and applyActiveConfig() turns it into the router-only config.
async function selectDirectNode() {
    if (!activeConfig) return;
    const confirmed = await showConfirm(t('confirm_connect_direct'));
    if (!confirmed) return;

    activeConfig = null;
    saveActiveConfig();
    renderProfiles();
    applyActiveConfig();
}

async function removeCategory(category) {
    const count = (profiles[category]?.nodes || []).length;
    if (!await showConfirm(t('confirm_delete_category', { name: category, count }))) return;
    delete profiles[category];
    _refreshIfPolicyGroupsUsed();
    if (activeConfig && activeConfig.startsWith(category + ':')) {
        activeConfig = null;
        saveActiveConfig();
    }
    saveProfiles();
    renderProfiles();
}
 
// Builds a <button> whose handler is attached as a function reference.
// Category names and node fields come from subscriptions and free-text user
// input; interpolating them into an onclick="" attribute (as this used to do)
// let a name containing a double quote break out of the attribute and inject
// script into a page that holds a root exec bridge.
function _mkButton(label, className, handler) {
    const btn = document.createElement('button');
    if (className) btn.className = className;
    btn.textContent = label;
    btn.addEventListener('click', handler);
    return btn;
}

// The pinned built-in node. Rendered outside any category, always first, and
// deliberately without the ⋮ menu: there is nothing to edit, copy, delete or
// latency-test on a node that never leaves the local network.
function _mkDirectNodeItem() {
    const isSelected = !activeConfig;
    const item = document.createElement('div');
    item.className = `config-item builtin-node${isSelected ? ' selected' : ''}`;

    const info = document.createElement('div');
    info.className = 'config-info';
    info.style.cssText = "flex: 1; display: flex; flex-direction: column;";

    const nameEl = document.createElement('div');
    nameEl.className = 'config-name';
    nameEl.textContent = t('builtin_direct_name');

    const metaEl = document.createElement('div');
    metaEl.className = 'config-meta';
    metaEl.textContent = t('builtin_direct_meta');

    info.appendChild(nameEl);
    info.appendChild(metaEl);
    info.addEventListener('click', () => selectDirectNode());
    item.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'node-actions-container';
    if (isSelected) {
        const pin = document.createElement('span');
        pin.textContent = '📌';
        actions.appendChild(pin);
    }
    item.appendChild(actions);
    return item;
}

function _mkCategoryLoadingRow() {
    const row = document.createElement('div');
    row.className = 'category-loading';
    const sp = document.createElement('div');
    sp.className = 'spinner-sm';
    const tx = document.createElement('span');
    tx.textContent = t('sub_fetching_row');
    row.appendChild(sp);
    row.appendChild(tx);
    return row;
}

// "VLESS / ws / tls": protocol, transport, security ("none" is left out), read from the node URI.
function _nodeProtoLine(node) {
    const protocol = (node.protocol || '').toLowerCase();
    let net = '', security = '';
    try {
        const uri = String(node.rawUri || '');
        if (protocol === 'vmess') {
            const c = JSON.parse(decodeBase64(uri.slice('vmess://'.length).split('#')[0].trim()));
            net = c.net || 'tcp';
            security = c.tls || '';
        } else if (protocol === 'vless' || protocol === 'trojan') {
            const q = new URLSearchParams(uri.split('#')[0].split('?')[1] || '');
            net = q.get('type') || 'tcp';
            security = q.get('security') || (protocol === 'trojan' ? 'tls' : '');
        } else if (protocol === 'hysteria2' || protocol === 'hy2' || protocol === 'masque') {
            security = 'tls';
        }
    } catch (e) { /* unreadable URI: show the protocol only */ }
    return [protocol.toUpperCase(), net, security === 'none' ? '' : security].filter(Boolean).join(' / ');
}

function renderProfiles() {
    _migrateLegacyPolicyGroups();
    const container = document.getElementById('profiles-container');
    _initLongPressSort(container);
    closeActionMenu();   // its [⋮] button is about to be rebuilt
    container.innerHTML = "";
    container.appendChild(_mkDirectNodeItem());
    const categories = Object.keys(profiles).filter(c => profiles[c]?.nodes?.length > 0 || profiles[c]?.custom || _subFetching.has(c));
    // A brand-new subscription has no entry in `profiles` until its nodes arrive.
    for (const c of _subFetching.keys()) if (!categories.includes(c)) categories.push(c);
    if (categories.length === 0) {
        const p = document.createElement('p');
        p.style.cssText = "color: var(--text-muted); font-size:14px; text-align:center; padding: 24px 0;";
        p.innerHTML = t('no_configs');
        container.appendChild(p);
        return;
    }
    for (const category of categories) {
        const group = document.createElement('div');
        group.className = "category-group";
        group.dataset.category = category;
        const catData = profiles[category] || { nodes: [] };
        const fetching = _subFetching.has(category);
        const hasUrl = !!catData.url;
        const isExpanded = categoryExpandedState[category] || false;

        const header = document.createElement('div');
        header.className = 'category-header';
        header.style.cssText = "position: relative; display: flex; justify-content: space-between; align-items: center;";

        const title = document.createElement('strong');
        title.textContent = `${category} (${catData.nodes.length})`;
        title.title = title.textContent; // full name on long-press/hover when truncated
        if (catData.website) {
            // Provider category: site icon + name, with the site's <title> underneath.
            const left = document.createElement('div');
            left.style.cssText = 'display:flex; align-items:center; gap:10px; min-width:0;';
            if (catData.icon && /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(catData.icon)) {
                const img = document.createElement('img');
                img.src = catData.icon;
                img.alt = '';
                img.style.cssText = 'width:28px; height:28px; border-radius:6px; object-fit:contain; flex:none;';
                left.appendChild(img);
            }
            const col = document.createElement('div');
            col.style.cssText = 'display:flex; flex-direction:column; min-width:0;';
            col.appendChild(title);
            if (catData.siteTitle) {
                const sub = document.createElement('small');
                sub.textContent = catData.siteTitle;
                sub.style.cssText = 'color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;';
                col.appendChild(sub);
            }
            left.appendChild(col);
            header.appendChild(left);
        } else {
            header.appendChild(title);
        }

        if (fetching && !profiles[category]) {
            group.appendChild(header);
            group.appendChild(_mkCategoryLoadingRow());
            container.appendChild(group);
            continue;
        }

        const menuWrap = document.createElement('div');
        menuWrap.className = 'category-menu-container';
        menuWrap.style.cssText = "display: flex; align-items: center; gap: 8px;";

        if (!fetching) {
            const catGrip = _mkDragHandle();
            catGrip.addEventListener('pointerdown', (ev) => _startDragSort(ev, container, group, '.category-group', {
                containerClass: 'sorting-categories',
                onDrop: () => dropCategory(
                    Array.from(container.querySelectorAll(':scope > .category-group')).map(g => g.dataset.category)),
                onCancel: renderProfiles
            }));
            menuWrap.appendChild(catGrip);
        }

        const expandBtn = _mkButton(isExpanded ? "▽" : "▷", 'btn-menu-trigger',
            (e) => toggleCategoryExpand(e, category));
        expandBtn.style.cssText = "font-weight: bold; width: 28px;";
        menuWrap.appendChild(expandBtn);

        const kebab = _mkButton("⋮", 'btn-menu-trigger', function (e) { toggleCategoryMenu(e, this); });
        menuWrap.appendChild(kebab);

        const dropdown = document.createElement('div');
        dropdown.className = 'category-dropdown-menu';
        if (catData.website) {
            dropdown.appendChild(_mkButton(t('menu_open_provider'), '',
                () => { openProviderSite(category); closeAllMenus(); }));
        if (catData.website) {
            dropdown.appendChild(_mkButton(t('menu_pin_provider'), '',
                () => { pinProviderShortcut(category); closeAllMenus(); }));
        }
        }
        if (hasUrl) {
            dropdown.appendChild(_mkButton(t('menu_reload'), '',
                () => { reloadCategory(category); closeAllMenus(); }));
        }
        dropdown.appendChild(_mkButton(t('menu_edit_sub'), '',
            () => { openEditSubModal(category); closeAllMenus(); }));
        dropdown.appendChild(_mkButton(t('menu_deduplicate'), '',
            () => { deduplicateCategory(category); closeAllMenus(); }));
        dropdown.appendChild(_mkButton(t('menu_tcping'), 'btn-ping-category',
            (e) => runCategoryTest(e, category, 'tcp')));
        dropdown.appendChild(_mkButton(t('menu_check_http'), 'btn-ping-category',
            (e) => runCategoryTest(e, category, 'http')));
        dropdown.appendChild(_mkButton(t('menu_check_ip'), 'btn-ping-category',
            (e) => runCategoryTest(e, category, 'ip')));
        dropdown.appendChild(_mkButton(t('menu_get_flag'), 'btn-ping-category',
            (e) => runCategoryFlags(e, category)));
        dropdown.appendChild(_mkButton(t('menu_delete'), 'btn-delete-item',
            () => { removeCategory(category); closeAllMenus(); }));
        menuWrap.appendChild(dropdown);

        header.appendChild(menuWrap);
        group.appendChild(header);
        if (catData.usage) group.appendChild(_mkSubUsageRow(catData.usage));
        if (fetching) group.appendChild(_mkCategoryLoadingRow());

        const listNode = document.createElement('div');
        listNode.className = 'nodes-list';
        listNode.style.display = isExpanded ? "block" : "none";
        group.appendChild(listNode);
        catData.nodes.forEach(node => {
            const isSelected = activeConfig === `${category}:${node.id}`;
            const isChain = node.protocol === 'chain';
            const item = document.createElement('div');
            item.className = `config-item${isSelected ? ' selected' : ''}`;
            _attachLongPressSort(listNode, item,
                (from, to) => dropNode(category, catData.nodes, from, to));

            // Chain nodes show hop labels instead of address:port
            const isGroup = _isGroupNode(node);
            let metaLine, protoLine = '';
            if (isGroup) {
                const g = _findPolicyGroup(node.id);
                metaLine = g ? _policyGroupMeta(g) : '';
            } else if (isChain) {
                const chainHops = parseChainHops(node.rawUri);
                metaLine = chainHops.length
                    ? `⛓ CHAIN: ${chainHops.map(hop => hop.split('://')[0].toUpperCase()).join(' → ')}`
                    : '⛓ CHAIN';
            } else {
                // Assigned via textContent below, so no manual escaping here.
                protoLine = _nodeProtoLine(node);
                metaLine = `${bracketIPv6(node.address)}:${node.port}`;
            }

            const info = document.createElement('div');
            info.className = 'config-info';
            info.style.cssText = "flex: 1; display: flex; flex-direction: column;";
            const nameEl = document.createElement('div');
            nameEl.className = 'config-name';
            nameEl.textContent = node.name;
            const metaEl = document.createElement('div');
            metaEl.className = 'config-meta';
            metaEl.textContent = metaLine;
            info.appendChild(nameEl);
            if (protoLine) {
                const protoEl = document.createElement('div');
                protoEl.className = 'config-proto';
                protoEl.textContent = protoLine;
                info.appendChild(protoEl);
            }
            info.appendChild(metaEl);
            info.addEventListener('click', () => selectNode(category, node.id));
            if (!isGroup) {
                const flagImg = _mkFlagImg(node);
                flagImg.addEventListener('click', () => selectNode(category, node.id));
                item.appendChild(flagImg);          // left of the name
            }
            item.appendChild(info);

            const actions = document.createElement('div');
            actions.className = 'node-actions-container';
            if (isSelected) {
                const pin = document.createElement('span');
                pin.textContent = '📌';
                actions.appendChild(pin);
            }

            const nodeMenuWrap = document.createElement('div');
            nodeMenuWrap.className = 'node-menu-container';
            nodeMenuWrap.style.cssText = "display: flex; align-items: center; justify-content: flex-end; gap: 8px; position: relative;";

            const pingSpan = document.createElement('span');
            pingSpan.id = `ping-${category}-${node.id}`;
            pingSpan.className = 'ping-info';
            pingSpan.style.cssText = "text-align: right; white-space: nowrap;";
            _restorePingResult(pingSpan, category, node.id);
            if (!isGroup) nodeMenuWrap.appendChild(pingSpan);

            const nodeKebab = _mkButton("⋮", 'btn-menu-trigger', function (e) { toggleNodeMenu(e, this); });
            nodeKebab.style.flexShrink = '0';
            nodeMenuWrap.appendChild(nodeKebab);

            const nodeDropdown = document.createElement('div');
            nodeDropdown.className = 'node-dropdown-menu';
            // Chain nodes open the chain modal; regular nodes open edit-node-modal
            nodeDropdown.appendChild(_mkButton(t('menu_edit'), '', (e) => {
                if (isGroup) { e.stopPropagation(); closeAllMenus(); openPolicyGroupModal(node.id); return; }
                return isChain ? openProxyChainEditModal(e, category, node.id)
                               : openEditNodeModal(e, category, node.id);
            }));
            nodeDropdown.appendChild(_mkButton(t('menu_move_node'), '',
                (e) => openMoveNodeModal(e, category, node.id)));
            if (isGroup) {
                nodeDropdown.appendChild(_mkButton(t('menu_delete'), 'btn-delete-item',
                    (e) => deleteNode(e, category, node.id)));
                nodeMenuWrap.appendChild(nodeDropdown);
                actions.appendChild(nodeMenuWrap);
                item.appendChild(actions);
                listNode.appendChild(item);
                return;
            }
            nodeDropdown.appendChild(_mkButton(t('menu_copy_payload'), '',
                (e) => copyNodePayloadUrl(e, category, node.id)));
            nodeDropdown.appendChild(_mkButton(t('menu_copy_full_config'), '',
                (e) => copyNodeFullConfig(e, category, node.id)));
            nodeDropdown.appendChild(_mkButton(t('menu_tcping'), 'btn-ping-category',
                (e) => runNodeTest(e, category, node.id, 'tcp')));
            nodeDropdown.appendChild(_mkButton(t('menu_check_http'), 'btn-ping-category',
                (e) => runNodeTest(e, category, node.id, 'http')));
            nodeDropdown.appendChild(_mkButton(t('menu_check_ip'), 'btn-ping-category',
                (e) => runNodeTest(e, category, node.id, 'ip')));
            nodeDropdown.appendChild(_mkButton(t('menu_get_flag'), 'btn-ping-category',
                (e) => runNodeFlag(e, category, node.id)));
            nodeDropdown.appendChild(_mkButton(t('menu_delete'), 'btn-delete-item',
                (e) => deleteNode(e, category, node.id)));
            nodeMenuWrap.appendChild(nodeDropdown);

            actions.appendChild(nodeMenuWrap);
            item.appendChild(actions);
            listNode.appendChild(item);
        });
        container.appendChild(group);
    }
}

function toggleCategoryExpand(event, category) {
    event.stopPropagation();
    categoryExpandedState[category] = !categoryExpandedState[category];
    renderProfiles();
}

function toggleCategoryMenu(event, button) {
    event.stopPropagation();
    const currentMenu = button.nextElementSibling;
    closeAllMenus();
    if (currentMenu) openActionMenu(currentMenu, button.closest('.category-group')?.dataset.category);
}

// Category and node menus are moved into a full-screen overlay while open, and
// put back next to its [⋮] button when it closes.
let _actionMenu = null;   // { menu, home, heading }

function openActionMenu(menu, title) {
    const overlay = document.getElementById('action-menu-overlay');
    const heading = document.createElement('div');
    heading.className = 'action-menu-title';
    heading.textContent = title || '';
    if (title) menu.prepend(heading);   // e.g. the Routing [⋮] menu has no name to show
    _actionMenu = { menu, home: menu.parentNode, heading };
    // A tap on the title or padding must not reach the document handler that closes menus.
    menu.onclick = (e) => { if (!e.target.closest('button')) e.stopPropagation(); };
    overlay.appendChild(menu);
    menu.classList.add('show');
    menu.scrollTop = 0;
    overlay.style.display = 'flex';
}

function closeActionMenu() {
    if (!_actionMenu) return;
    const { menu, home, heading } = _actionMenu;
    _actionMenu = null;
    menu.classList.remove('show');
    heading.remove();
    home.appendChild(menu);   // `home` may be detached after a re-render; then both are simply dropped
    document.getElementById('action-menu-overlay').style.display = 'none';
}

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeActionMenu();
});

function toggleNodeMenu(event, button) {
    event.stopPropagation();
    const currentMenu = button.nextElementSibling;
    closeAllMenus();
    if (currentMenu) openActionMenu(currentMenu, button.closest('.config-item')?.querySelector('.config-name')?.textContent);
}

async function deleteNode(event, category, id) {
    event.stopPropagation();
    closeAllMenus();
    if (!profiles[category]) return;
    const node = profiles[category].nodes.find(n => n.id === id);
    if (!node) return;
    if (!await showConfirm(t('confirm_delete_node', { name: _nodeRemark(node) }))) return;
    if (!profiles[category]) return;
    profiles[category].nodes = profiles[category].nodes.filter(n => n.id !== id);
    _refreshIfPolicyGroupsUsed();
    if (activeConfig === `${category}:${id}`) {
        activeConfig = null;
        saveActiveConfig();
    }
    saveProfiles();
    renderProfiles();
}

function copyNodePayloadUrl(event, category, id) {
    event.stopPropagation();
    closeAllMenus();
    const node = profiles[category]?.nodes?.find(n => n.id === id);
    if (!node) return;
    navigator.clipboard.writeText(node.rawUri || '').then(() => {
        showToast(t('toast_node_payload_copied'), 'success');
    }).catch(() => {
        showToast(t('toast_node_payload_copy_fail'), 'error');
    });
}

function copyNodeFullConfig(event, category, id) {
    event.stopPropagation();
    closeAllMenus();
    const node = profiles[category]?.nodes?.find(n => n.id === id);
    if (!node) return;

    let configStr;
    try {
        configStr = _resolveXrayConfig(node.rawUri);
    } catch (e) {
        showToast(t('toast_node_config_gen_fail'), 'error');
        return;
    }

    try {
        const parsed = JSON.parse(configStr);
        if (parsed && parsed.error) {
            showToast(t('toast_node_config_gen_fail'), 'error');
            return;
        }
    } catch (e) { /* not JSON-parseable — fall through and copy as-is */ }

    navigator.clipboard.writeText(configStr).then(() => {
        showToast(t('toast_node_config_copied'), 'success');
    }).catch(() => {
        showToast(t('toast_node_config_copy_fail'), 'error');
    });
}

// FinalMask lives at streamSettings.finalmask — a network-agnostic block, so it
// is carried in links as a single JSON blob: the `finalmask` query param for
// vless/trojan/ss/hysteria2, and the `finalmask` key inside the vmess JSON.
// Same round-trip convention already used for XHTTP `extra`.
function _normalizeFinalMask(v) {
    if (!v) return "";
    try {
        return JSON.stringify(typeof v === 'string' ? JSON.parse(v) : v);
    } catch (e) {
        // Keep whatever the user/subscription gave us so it survives a round
        // trip instead of being silently dropped; save-time validation warns.
        return typeof v === 'string' ? v : "";
    }
}

function getFullNodeDetails(node) {
    const uri = node.rawUri.trim();
    const protocol = node.protocol;
    let d = {
        name: node.name || "Unnamed Node",
        address: node.address || "",
        port: node.port || "443",
        uuid: node.uuid || "",
        encryption: "none",
        // VLESS Encryption (post-quantum, outbound `encryption` field on the
        // vless user object). Distinct from `encryption` above, which is
        // VMess's legacy cipher (scy) — the two protocols never coexist on a
        // single node so no naming collision in practice.
        vlessEncryption: "none",
        flow: "",
        network: "tcp",
        // TCP HTTP header
        tcpHeaderType: "none",
        tcpHttpHost: "",
        tcpHttpPath: "/",
        // KCP
        kcpHeader: "none",
        kcpHost: "",
        kcpSeed: "",
        // WS
        wsPath: "/",
        wsHost: "",
        // HTTPUpgrade
        httpupgradeHost: "",
        httpupgradePath: "/",
        // XHTTP
        xhttpMode: "auto",
        xhttpHost: "",
        xhttpPath: "/",
        xhttpExtra: "",
        // XDRIVE
        xdriveService: "google-drive",
        xdriveFolder: "",
        xdriveSecrets: "",
        xdriveExtra: "",
        // FinalMask (streamSettings.finalmask, network-agnostic)
        finalMask: "",
        dialMode: _dialModeFromUri(uri),
        // gRPC
        grpcMode: "gun",
        grpcAuth: "",
        grpcServiceName: "",
        // Security
        security: "none",
        sni: "",
        fingerprint: "chrome",
        alpn: "",
        publicKey: "",
        shortId: "",
        spiderX: "",
        pqv: "",
        allowInsecure: false,
        pcs: "",
        ech: "",
        vcn: "",
        spoof: "", spoofMethod: "wrong-sequence", spoofCount: "1", spoofTTL: "",
        alterId: "0",
        headerType: "none",
        // WireGuard
        wgSecretKey: "",
        wgPublicKey: "",
        wgPresharedKey: "",
        wgReserved: "",
        wgLocalAddress: "172.16.0.2/32",
        // Hysteria2
        hy2ObfsType: "",
        hy2ObfsPassword: "",
        hy2MinPacket: "",
        hy2MaxPacket: "",
        hy2PortHopping: "",
        hy2HopInterval: "",
        hy2BandwidthDown: "",
        hy2BandwidthUp: "",
        hy2Sni: "",
        // MASQUE
        masqueHost: "",
        masquePath: "",
        masqueHeaders: "",
        masqueDns: "",
        masqueWarpPrivateKey: "",
        masqueWarpPublicKey: "",
        masqueAddress: "",
        // SOCKS / HTTP proxy auth
        proxyUsername: "",
        proxyPassword: "",
        // Shadowsocks method
        ssMethod: "aes-256-gcm"
    };

    if (protocol === 'vmess') {
        try {
            const base64Part = uri.includes("://") ? uri.split("://")[1] : uri;
            const rawJson = decodeBase64(base64Part.trim());
            const c = JSON.parse(rawJson);
            d.address = c.add || "";
            d.port = c.port || "443";
            d.uuid = c.id || "";
            d.encryption = c.scy || "none";
            d.network = c.net || "tcp";
            d.security = c.tls || "none";
            d.sni = c.sni || "";
            d.alpn = c.alpn || "";
            d.allowInsecure = c.allowInsecure === true || c.allowInsecure === "1" || c.allowInsecure === 1;
            d.pcs = c.pcs || "";
            d.ech = c.ech || "";
            d.vcn = c.vcn || "";
            d.alterId = c.aid !== undefined ? String(c.aid) : "0";
            d.headerType = c.type || "none";
            // Per-network fields
            d.finalMask = _normalizeFinalMask(c.fm || c.finalmask);

            if (c.net === 'tcp') {
                d.tcpHeaderType = c.type || "none";
                if (c.type === 'http') {
                    d.tcpHttpHost = c.host || "";
                    d.tcpHttpPath = c.path || "/";
                }
            } else if (c.net === 'kcp' || c.net === 'mkcp') {
                d.kcpHeader = c.type || "none";
                d.kcpHost = c.host || "";
                d.kcpSeed = c.seed || "";
            } else if (c.net === 'ws') {
                d.wsPath = c.path || "/";
                d.wsHost = c.host || "";
            } else if (c.net === 'httpupgrade') {
                d.httpupgradeHost = c.host || "";
                d.httpupgradePath = c.path || "/";
            } else if (c.net === 'xhttp' || c.net === 'splithttp') {
                d.xhttpMode = c.mode || "auto";
                d.xhttpHost = c.host || "";
                d.xhttpPath = c.path || "/";
                d.xhttpExtra = c.extra ? JSON.stringify(c.extra) : "";
            } else if (c.net === 'grpc') {
                d.grpcServiceName = c.path || "";
                d.grpcMode = c.mode || "gun";
                d.grpcAuth = c.authority || "";
            }
        } catch (e) { console.error("Error parsing vmess json", e); }
    } else {
        try {
            // Fix parser on old Chrome
            // NOTE: ss/shadowsocks must be included here too — on older
            // WebView engines, `new URL()` only extracts authority
            // (hostname/port/username) for "special" schemes (http, https,
            // ws, wss, ftp, file). A non-special scheme like "ss:" silently
            // yields an EMPTY hostname/port instead of throwing, so without
            // this swap the block below unconditionally overwrote a
            // correctly-parsed d.address/d.port (from parseProxyUri) with
            // blank values when the edit modal was opened.
            const fakeHttpUri = normalizeUriIPv6Host(uri).replace(/^(vless|trojan|wg|wireguard|hy2|hysteria2|masque|socks5|socks|ss|shadowsocks):\/\//i, 'https://');
            const u = new URL(fakeHttpUri);
            const p = new URLSearchParams(u.search);
            d.uuid = decodeURIComponent(u.username);
            // Shadowsocks keeps the address/port already parsed by
            // parseProxyUri (node.address/node.port, set as d's defaults
            // above) instead of trusting `u.hostname`/`u.port` here: the
            // legacy fully-base64-encoded ss:// form (no literal "@") has
            // no real authority for the URL parser to find, so this would
            // otherwise overwrite a correct address with garbage.
            if (protocol !== 'shadowsocks' && protocol !== 'ss') {
                d.address = unwrapIPv6(u.hostname);
                d.port = u.port || "443";
            }
            d.network = p.get('type') || 'tcp';
            d.security = p.get('security') || 'none';
            d.flow = p.get('flow') || '';
            d.sni = p.get('sni') || '';
            d.alpn = p.get('alpn') || '';
            d.fingerprint = p.get('fp') || 'chrome';
            d.spoof = p.get('spoof') || '';
            d.spoofMethod = p.get('spoofMethod') || 'wrong-sequence';
            d.spoofCount = p.get('spoofCount') || '1';
            d.spoofTTL = p.get('spoofTTL') || '';
            d.allowInsecure = p.get('insecure') === '1' || p.get('allowInsecure') === '1' || p.get('allowInsecure') === 'true';
            d.pcs = p.get('pcs') || '';
            d.ech = p.get('ech') || '';
            d.vcn = p.get('vcn') || '';
            d.finalMask = _normalizeFinalMask(p.get('fm') || p.get('finalmask'));
            d.vlessEncryption = p.get('encryption') || 'none';

            // Per-network fields
            if (d.network === 'tcp') {
                d.tcpHeaderType = p.get('headerType') || 'none';
                if (d.tcpHeaderType === 'http') {
                    d.tcpHttpHost = p.get('host') || '';
                    d.tcpHttpPath = p.get('path') || '/';
                }
            } else if (d.network === 'kcp' || d.network === 'mkcp') {
                d.kcpHeader = p.get('headerType') || 'none';
                d.kcpHost = p.get('host') || '';
                d.kcpSeed = p.get('seed') || '';
            } else if (d.network === 'ws') {
                d.wsPath = p.get('path') || '/';
                d.wsHost = p.get('host') || '';
            } else if (d.network === 'httpupgrade') {
                d.httpupgradeHost = p.get('host') || '';
                d.httpupgradePath = p.get('path') || '/';
            } else if (d.network === 'xhttp' || d.network === 'splithttp') {
                d.xhttpMode = p.get('mode') || 'auto';
                d.xhttpHost = p.get('host') || '';
                d.xhttpPath = p.get('path') || '/';
                try { d.xhttpExtra = p.get('extra') ? JSON.stringify(JSON.parse(p.get('extra'))) : ''; } catch(e) { d.xhttpExtra = p.get('extra') || ''; }
            } else if (d.network === 'xdrive') {
                d.xdriveService = p.get('service') || 'google-drive';
                d.xdriveFolder = p.get('folder') || '';
                d.xdriveSecrets = p.get('secrets') || '';
                try { d.xdriveExtra = p.get('extra') ? JSON.stringify(JSON.parse(p.get('extra'))) : ''; } catch(e) { d.xdriveExtra = p.get('extra') || ''; }
            } else if (d.network === 'grpc') {
                d.grpcServiceName = p.get('serviceName') || p.get('path') || '';
                d.grpcMode = p.get('mode') || 'gun';
                d.grpcAuth = p.get('authority') || '';
            }

            if (d.security === 'reality') {
                d.publicKey = p.get('pbk') || '';
                d.shortId = p.get('sid') || '';
                d.spiderX = p.get('spx') || '';
                d.pqv = p.get('pqv') || '';
            }
        } catch (e) { console.error("Error parsing standard URL mapping", e); }
    }

    // Shadowsocks
    if (protocol === 'shadowsocks') {
        // Parse method directly from the URI (base64 or plain-text userinfo)
        try {
            const atIdx = uri.indexOf('@');
            if (atIdx !== -1) {
                const schemeEnd = uri.indexOf('://') + 3;
                const rawUser = uri.substring(schemeEnd, atIdx);
                let method = null;
                // Try base64 decode first
                try {
                    const decoded = decodeBase64(rawUser);
                    if (decoded && decoded.includes(':')) {
                        method = decoded.substring(0, decoded.indexOf(':'));
                    }
                } catch(e) {}
                // Fallback: plain-text URL-encoded
                if (!method) {
                    const plain = decodeURIComponent(rawUser);
                    if (plain.includes(':')) method = plain.substring(0, plain.indexOf(':'));
                }
                if (method) d.ssMethod = method;
            }
        } catch(e) {}
        // Final fallback to stored node.security
        if (!d.ssMethod) d.ssMethod = node.security || "aes-256-gcm";
        d.uuid = node.uuid || ""; // password

        // Transport/security: either the extended type=/security= query params
        // (this project's own format, same shape as vless/trojan), or a legacy
        // SIP003 plugin= param translated into the equivalent network/security
        // fields so it renders correctly in the standard Transport/Security UI.
        try {
            const qIdx = uri.indexOf('?');
            if (qIdx !== -1) {
                const hashIdx = uri.indexOf('#');
                const qEnd = (hashIdx !== -1 && hashIdx > qIdx) ? hashIdx : uri.length;
                const p = new URLSearchParams(uri.substring(qIdx + 1, qEnd));

                if (p.get('type')) {
                    d.network = p.get('type') || 'tcp';
                    d.security = p.get('security') || 'none';
                    d.sni = p.get('sni') || '';
                    d.alpn = p.get('alpn') || '';
                    d.fingerprint = p.get('fp') || 'chrome';
                    d.spoof = p.get('spoof') || '';
                    d.spoofMethod = p.get('spoofMethod') || 'wrong-sequence';
                    d.spoofCount = p.get('spoofCount') || '1';
            d.spoofTTL = p.get('spoofTTL') || '';
                    d.allowInsecure = p.get('insecure') === '1' || p.get('allowInsecure') === '1' || p.get('allowInsecure') === 'true';
                    d.pcs = p.get('pcs') || '';
                    d.ech = p.get('ech') || '';
            d.vcn = p.get('vcn') || '';
                    d.finalMask = _normalizeFinalMask(p.get('fm') || p.get('finalmask'));

                    if (d.network === 'tcp') {
                        d.tcpHeaderType = p.get('headerType') || 'none';
                        if (d.tcpHeaderType === 'http') {
                            d.tcpHttpHost = p.get('host') || '';
                            d.tcpHttpPath = p.get('path') || '/';
                        }
                    } else if (d.network === 'kcp' || d.network === 'mkcp') {
                        d.kcpHeader = p.get('headerType') || 'none';
                        d.kcpHost = p.get('host') || '';
                        d.kcpSeed = p.get('seed') || '';
                    } else if (d.network === 'ws') {
                        d.wsPath = p.get('path') || '/';
                        d.wsHost = p.get('host') || '';
                    } else if (d.network === 'httpupgrade') {
                        d.httpupgradeHost = p.get('host') || '';
                        d.httpupgradePath = p.get('path') || '/';
                    } else if (d.network === 'xhttp' || d.network === 'splithttp') {
                        d.xhttpMode = p.get('mode') || 'auto';
                        d.xhttpHost = p.get('host') || '';
                        d.xhttpPath = p.get('path') || '/';
                        try { d.xhttpExtra = p.get('extra') ? JSON.stringify(JSON.parse(p.get('extra'))) : ''; } catch(e) { d.xhttpExtra = p.get('extra') || ''; }
                    } else if (d.network === 'grpc') {
                        d.grpcServiceName = p.get('serviceName') || p.get('path') || '';
                        d.grpcMode = p.get('mode') || 'gun';
                        d.grpcAuth = p.get('authority') || '';
                    }

                    if (d.security === 'reality') {
                        d.publicKey = p.get('pbk') || '';
                        d.shortId = p.get('sid') || '';
                        d.spiderX = p.get('spx') || '';
                        d.pqv = p.get('pqv') || '';
                    }
                } else {
                    const pluginStr = p.get('plugin');
                    if (pluginStr) {
                        const parts = pluginStr.split(';');
                        if (parts[0] === 'v2ray-plugin') {
                            const opts = {};
                            for (let i = 1; i < parts.length; i++) {
                                const seg = parts[i];
                                if (!seg) continue;
                                const eq = seg.indexOf('=');
                                if (eq === -1) opts[seg] = true;
                                else opts[seg.substring(0, eq)] = seg.substring(eq + 1);
                            }
                            // quic legacy mode isn't editable in the UI; still land
                            // on ws so the node opens with sane defaults.
                            d.network = 'ws';
                            d.security = opts.tls ? 'tls' : 'none';
                            d.wsHost = opts.host || '';
                            d.wsPath = opts.path || '/';
                            if (opts.tls) d.sni = opts.host || '';
                        }
                    }
                }
            }
        } catch(e) {}
    }

    // WireGuard
    if (protocol === 'wireguard') {
        try {
            const u = new URL(normalizeUriIPv6Host(uri).replace(/^(wg|wireguard):\/\//i, 'https://'));
            const p = new URLSearchParams(u.search);
            d.wgSecretKey = u.username ? decodeURIComponent(u.username) : "";
            d.wgPublicKey = p.get('publickey') || p.get('PublicKey') || "";
            d.wgPresharedKey = p.get('presharedkey') || p.get('PreSharedKey') || "";
            d.wgReserved = p.get('reserved') || "";
            d.wgLocalAddress = p.get('address') || p.get('ip') || "172.16.0.2/32";
            d.wgMTU = p.get('mtu') || 1420;
        } catch(e) {}
    }

    // Hysteria2
    if (protocol === 'hysteria2') {
        try {
            const fixedUri = normalizeUriIPv6Host(uri).replace(/^(hy2|hysteria2):\/\//i, 'https://');
            const u = new URL(fixedUri);
            const p = new URLSearchParams(u.search);
            d.uuid = decodeURIComponent(u.username);
            const obfs = p.get('obfs-password') || p.get('obfsPassword') || "";
            d.hy2ObfsPassword = obfs;
            const obfsT = (p.get('obfs') || "").toLowerCase();
            d.hy2ObfsType = obfs ? (obfsT === 'gecko' ? 'gecko' : 'salamander') : "";
            d.hy2MinPacket = p.get('minPacketSize') || "";
            d.hy2MaxPacket = p.get('maxPacketSize') || "";
            d.pcs = p.get('pinSHA256') || p.get('pcs') || "";
            d.allowInsecure = p.get('insecure') === '1' || p.get('allowInsecure') === '1';
            d.hy2Sni = p.get('sni') || p.get('peer') || "";
            d.hy2BandwidthDown = p.get('down') || p.get('bandwidth') || "";
            d.hy2BandwidthUp = p.get('up') || "";
            d.hy2PortHopping = p.get('mport') || "";
            d.hy2HopInterval = p.get('hopInterval') || "";
            d.ech = p.get('ech') || "";
            d.finalMask = _normalizeFinalMask(p.get('fm') || p.get('finalmask'));
        } catch(e) {}
    }

    // MASQUE
    if (protocol === 'masque') {
        try {
            const u = new URL(normalizeUriIPv6Host(uri).replace(/^masque:\/\//i, 'https://'));
            const p = new URLSearchParams(u.search);
            d.uuid = "";
            d.security = 'tls';
            // v2rayNG shape: with `publickey` (or legacy wpk/wpub) the userinfo
            // is the WARP private key, otherwise it is Basic auth user[:pass].
            const mqWpub = p.get('publickey') || p.get('wpub') || "";
            const mqWpk = p.get('wpk') || (mqWpub && u.username ? decodeURIComponent(u.username) : "");
            const mqIsWarp = !!mqWpk;
            d.proxyUsername = (!mqIsWarp && u.username) ? decodeURIComponent(u.username) : "";
            d.proxyPassword = (!mqIsWarp && u.password) ? decodeURIComponent(u.password) : "";
            d.masqueHost = p.get('host') || "";
            d.masquePath = p.get('path') || "";
            d.masqueHeaders = p.get('headers') || "";
            d.masqueDns = p.get('dns') || "";
            d.masqueWarpPrivateKey = mqWpk;
            d.masqueWarpPublicKey = mqWpub;
            d.masqueAddress = p.get('address') || "";
            d.sni = p.get('sni') || "";
            d.alpn = p.get('alpn') || "";
            d.fingerprint = p.get('fp') || "chrome";
            d.pcs = p.get('pcs') || "";
            d.vcn = p.get('vcn') || "";
            d.ech = "";
            d.finalMask = _normalizeFinalMask(p.get('fm') || p.get('finalmask'));
        } catch(e) {}
    }

    // SOCKS
    if (protocol === 'socks') {
        try {
            const u = new URL(normalizeUriIPv6Host(uri));
            d.proxyUsername = u.username ? decodeURIComponent(u.username) : "";
            d.proxyPassword = u.password ? decodeURIComponent(u.password) : "";
        } catch(e) {}
    }

    // HTTP proxy
    if (protocol === 'http') {
        try {
            const u = new URL(normalizeUriIPv6Host(uri));
            d.proxyUsername = u.username ? decodeURIComponent(u.username) : "";
            d.proxyPassword = u.password ? decodeURIComponent(u.password) : "";
        } catch(e) {}
    }

    return d;
}

function serializeNodeDetailsToUri(d, protocol) {
    return _withDialMode(_serializeNodeDetailsToUri(d, protocol), d.dialMode);
}

function _serializeNodeDetailsToUri(d, protocol) {
    // Shadowsocks
    if (protocol === 'shadowsocks') {
        const method = d.ssMethod || "aes-256-gcm";
        const password = d.uuid || "";
        const userPart = btoa(`${method}:${password}`);
        let urlStr = `ss://${userPart}@${bracketIPv6(d.address)}:${d.port}`;

        // Same transport/security query params as vless/trojan — covers
        // tcp/kcp/ws/httpupgrade/xhttp/grpc plus tls/reality.
        let params = new URLSearchParams();
        params.set('type', d.network || 'tcp');
        params.set('security', d.security || 'none');
        if (d.security === 'tls' || d.security === 'reality') {
            if (d.sni) params.set('sni', d.sni);
            if (d.alpn) params.set('alpn', d.alpn);
            if (d.fingerprint) params.set('fp', d.fingerprint);
            if (d.spoof) {
                params.set('spoof', d.spoof);
                params.set('spoofMethod', d.spoofMethod || 'wrong-sequence');
                params.set('spoofCount', d.spoofCount || '1');
                if ((d.spoofMethod === 'low-ttl' || d.spoofMethod === 'decoy222') && parseInt(d.spoofTTL, 10) > 0) params.set('spoofTTL', String(parseInt(d.spoofTTL, 10)));
            }
        }
        if (d.security === 'tls') {
            // "allowInsecure" was removed by Xray-core; never emit it into the exported URI.
            if (d.pcs) params.set('pcs', d.pcs);
            if (d.ech) params.set('ech', d.ech);
            if (d.vcn) params.set('vcn', d.vcn);
        }
        if (d.network === 'tcp' && d.tcpHeaderType && d.tcpHeaderType !== 'none') {
            params.set('headerType', d.tcpHeaderType);
            if (d.tcpHeaderType === 'http') {
                if (d.tcpHttpHost) params.set('host', d.tcpHttpHost);
                if (d.tcpHttpPath) params.set('path', d.tcpHttpPath);
            }
        } else if (d.network === 'kcp' || d.network === 'mkcp') {
            if (d.kcpHeader && d.kcpHeader !== 'none') params.set('headerType', d.kcpHeader);
            if (d.kcpHost) params.set('host', d.kcpHost);
            if (d.kcpSeed) params.set('seed', d.kcpSeed);
        } else if (d.network === 'ws') {
            if (d.wsPath) params.set('path', d.wsPath);
            if (d.wsHost) params.set('host', d.wsHost);
        } else if (d.network === 'httpupgrade') {
            if (d.httpupgradeHost) params.set('host', d.httpupgradeHost);
            if (d.httpupgradePath) params.set('path', d.httpupgradePath);
        } else if (d.network === 'xhttp' || d.network === 'splithttp') {
            if (d.xhttpMode && d.xhttpMode !== 'auto') params.set('mode', d.xhttpMode);
            if (d.xhttpHost) params.set('host', d.xhttpHost);
            if (d.xhttpPath) params.set('path', d.xhttpPath);
            if (d.xhttpExtra) { try { params.set('extra', d.xhttpExtra); } catch(e) {} }
        } else if (d.network === 'xdrive') {
            if (d.xdriveService) params.set('service', d.xdriveService);
            if (d.xdriveFolder) params.set('folder', d.xdriveFolder);
            if (d.xdriveSecrets) params.set('secrets', d.xdriveSecrets);
            if (d.xdriveExtra) params.set('extra', d.xdriveExtra);
        } else if (d.network === 'grpc') {
            if (d.grpcServiceName) params.set('serviceName', d.grpcServiceName);
            if (d.grpcMode && d.grpcMode !== 'gun') params.set('mode', d.grpcMode);
            if (d.grpcAuth) params.set('authority', d.grpcAuth);
        }
        if (d.security === 'reality') {
            if (d.publicKey) params.set('pbk', d.publicKey);
            if (d.shortId) params.set('sid', d.shortId);
            if (d.spiderX) params.set('spx', d.spiderX);
            if (d.pqv) params.set('pqv', d.pqv);
        }
        if (d.finalMask) params.set('fm', d.finalMask);
        let pStr = params.toString();
        if (pStr) urlStr += "?" + pStr;

        if (d.name) urlStr += "#" + encodeURIComponent(d.name);
        return urlStr;
    }

    // WireGuard
    if (protocol === 'wireguard') {
        const params = new URLSearchParams();
        if (d.wgPublicKey) params.set('publickey', d.wgPublicKey);
        if (d.wgPresharedKey) params.set('presharedkey', d.wgPresharedKey);
        if (d.wgReserved) params.set('reserved', d.wgReserved);
        if (d.wgLocalAddress) params.set('address', d.wgLocalAddress);
        if (d.wgMTU) params.set('mtu', d.wgMTU);
        const user = d.wgSecretKey ? encodeURIComponent(d.wgSecretKey) : "";
        let urlStr = `wireguard://${user}@${bracketIPv6(d.address)}:${d.port}`;
        const pStr = params.toString();
        if (pStr) urlStr += "?" + pStr;
        if (d.name) urlStr += "#" + encodeURIComponent(d.name);
        return urlStr;
    }

    // Hysteria2
    if (protocol === 'hysteria2') {
        const params = new URLSearchParams();
        params.set('security', 'tls');
        params.set('insecure', d.allowInsecure ? '1' : '0');
        if (d.hy2ObfsPassword && d.hy2ObfsType !== 'none') {
            const isGecko = (d.hy2ObfsType === 'gecko');
            params.set('obfs', isGecko ? 'gecko' : 'salamander');
            params.set('obfs-password', d.hy2ObfsPassword);
            if (isGecko) {
                if (d.hy2MinPacket) params.set('minPacketSize', d.hy2MinPacket);
                if (d.hy2MaxPacket) params.set('maxPacketSize', d.hy2MaxPacket);
            }
        }
        if (d.pcs) params.set('pinSHA256', d.pcs);
        if (d.hy2Sni) params.set('sni', d.hy2Sni);
        if (d.hy2BandwidthDown) params.set('down', d.hy2BandwidthDown);
        if (d.hy2BandwidthUp) params.set('up', d.hy2BandwidthUp);
        if (d.hy2PortHopping) params.set('mport', d.hy2PortHopping);
        if (d.hy2HopInterval) params.set('hopInterval', d.hy2HopInterval);
        if (d.ech) params.set('ech', d.ech);
        if (d.finalMask) params.set('fm', d.finalMask);
        const user = d.uuid ? encodeURIComponent(d.uuid) : "";
        let urlStr = `hysteria2://${user}@${bracketIPv6(d.address)}:${d.port}`;
        const pStr = params.toString();
        if (pStr) urlStr += "?" + pStr;
        if (d.name) urlStr += "#" + encodeURIComponent(d.name);
        return urlStr;
    }

    // MASQUE
    if (protocol === 'masque') {
        const params = new URLSearchParams();
        params.set('type', 'masque');
        params.set('security', 'tls');
        if (d.masqueHost) params.set('host', d.masqueHost);
        if (d.masquePath) params.set('path', d.masquePath);
        if (d.masqueHeaders) params.set('headers', d.masqueHeaders);
        if (d.masqueDns) params.set('dns', d.masqueDns);
        if (d.masqueWarpPrivateKey) {
            if (d.masqueWarpPublicKey) params.set('publickey', d.masqueWarpPublicKey);
            if (d.masqueAddress) params.set('address', d.masqueAddress);
        }
        if (d.sni) params.set('sni', d.sni);
        params.set('alpn', d.alpn || 'h3');
        if (d.fingerprint && d.fingerprint !== 'chrome') params.set('fp', d.fingerprint);
        if (d.pcs) params.set('pcs', d.pcs);
        if (d.vcn) params.set('vcn', d.vcn);
        params.set('insecure', '0');
        params.set('allowInsecure', '0');
        if (d.finalMask) params.set('fm', d.finalMask);
        // The WARP private key is the userinfo (v2rayNG); user/pass cannot be
        // combined with a WARP device.
        let auth = "";
        if (d.masqueWarpPrivateKey) {
            auth = encodeURIComponent(d.masqueWarpPrivateKey) + "@";
        } else if (d.proxyUsername || d.proxyPassword) {
            auth = encodeURIComponent(d.proxyUsername || "");
            if (d.proxyPassword) auth += ":" + encodeURIComponent(d.proxyPassword);
            auth += "@";
        }
        let urlStr = `masque://${auth}${bracketIPv6(d.address)}:${d.port}`;
        const pStr = params.toString();
        if (pStr) urlStr += "?" + pStr;
        if (d.name) urlStr += "#" + encodeURIComponent(d.name);
        return urlStr;
    }

    // SOCKS
    if (protocol === 'socks') {
        let auth = "";
        if (d.proxyUsername) {
            auth = encodeURIComponent(d.proxyUsername);
            if (d.proxyPassword) auth += ":" + encodeURIComponent(d.proxyPassword);
            auth += "@";
        }
        let urlStr = `socks://${auth}${bracketIPv6(d.address)}:${d.port}`;
        if (d.name) urlStr += "#" + encodeURIComponent(d.name);
        return urlStr;
    }

    // HTTP proxy
    if (protocol === 'http') {
        let auth = "";
        if (d.proxyUsername) {
            auth = encodeURIComponent(d.proxyUsername);
            if (d.proxyPassword) auth += ":" + encodeURIComponent(d.proxyPassword);
            auth += "@";
        }
        let urlStr = `http://${auth}${bracketIPv6(d.address)}:${d.port}`;
        if (d.name) urlStr += "#" + encodeURIComponent(d.name);
        return urlStr;
    }

    if (protocol === 'vmess') {
        let c = {
            v: "2", ps: d.name, add: d.address, port: parseInt(d.port) || 443, id: d.uuid,
            aid: parseInt(d.alterId) || 0, scy: d.encryption || "none", net: d.network,
            tls: d.security === 'tls' ? 'tls' : 'none',
            sni: d.security === 'tls' ? d.sni : "",
            alpn: d.security === 'tls' ? d.alpn : "",
            type: "none", host: "", path: ""
        };
        if (d.security === 'tls') {
            // "allowInsecure" was removed by Xray-core; never emit it into the exported vmess link.
            if (d.pcs) c.pcs = d.pcs;
            if (d.ech) c.ech = d.ech;
            if (d.vcn) c.vcn = d.vcn;
            if (d.spoof) {
                c.spoof = d.spoof;
                c.spoofMethod = d.spoofMethod || "wrong-sequence";
                c.spoofCount = parseInt(d.spoofCount, 10) || 1;
                c.spoofTTL = d.spoofTTL || "";
            }
        }
        if (d.network === 'tcp') {
            c.type = d.tcpHeaderType || "none";
            if (d.tcpHeaderType === 'http') { c.host = d.tcpHttpHost; c.path = d.tcpHttpPath; }
        } else if (d.network === 'kcp' || d.network === 'mkcp') {
            c.type = d.kcpHeader || "none";
            c.host = d.kcpHost || "";
            c.seed = d.kcpSeed || "";
        } else if (d.network === 'ws') {
            c.path = d.wsPath || "/"; c.host = d.wsHost || "";
        } else if (d.network === 'httpupgrade') {
            c.host = d.httpupgradeHost || ""; c.path = d.httpupgradePath || "/";
        } else if (d.network === 'xhttp' || d.network === 'splithttp') {
            c.mode = d.xhttpMode || "auto";
            c.host = d.xhttpHost || ""; c.path = d.xhttpPath || "/";
            if (d.xhttpExtra) { try { c.extra = JSON.parse(d.xhttpExtra); } catch(e) {} }
        } else if (d.network === 'grpc') {
            c.path = d.grpcServiceName || "";
            c.mode = d.grpcMode || "gun";
            c.authority = d.grpcAuth || "";
        }
        if (d.finalMask) { try { c.fm = JSON.parse(d.finalMask); } catch(e) {} }
        return "vmess://" + utoa(JSON.stringify(c));
    } else {
        let urlStr = `${protocol}://${encodeURIComponent(d.uuid)}@${bracketIPv6(d.address)}:${d.port}`;
        let params = new URLSearchParams();
        if (d.network && d.network !== 'tcp') params.set('type', d.network);
        if (d.security !== 'none') params.set('security', d.security);
        if (protocol === 'vless' && d.flow && (d.security === 'tls' || d.security === 'reality')) params.set('flow', d.flow);
        if (d.security === 'tls' || d.security === 'reality') {
            if (d.sni) params.set('sni', d.sni);
            if (d.alpn) params.set('alpn', d.alpn);
            if (d.fingerprint) params.set('fp', d.fingerprint);
            if (d.spoof) {
                params.set('spoof', d.spoof);
                params.set('spoofMethod', d.spoofMethod || 'wrong-sequence');
                params.set('spoofCount', d.spoofCount || '1');
                if ((d.spoofMethod === 'low-ttl' || d.spoofMethod === 'decoy222') && parseInt(d.spoofTTL, 10) > 0) params.set('spoofTTL', String(parseInt(d.spoofTTL, 10)));
            }
        }
        if (d.security === 'tls') {
            // "allowInsecure" was removed by Xray-core; never emit it into the exported URI.
            if (d.pcs) params.set('pcs', d.pcs);
            if (d.ech) params.set('ech', d.ech);
            if (d.vcn) params.set('vcn', d.vcn);
        }
        // Per-network params
        if (d.network === 'tcp' && d.tcpHeaderType && d.tcpHeaderType !== 'none') {
            params.set('headerType', d.tcpHeaderType);
            if (d.tcpHeaderType === 'http') {
                if (d.tcpHttpHost) params.set('host', d.tcpHttpHost);
                if (d.tcpHttpPath) params.set('path', d.tcpHttpPath);
            }
        } else if (d.network === 'kcp' || d.network === 'mkcp') {
            if (d.kcpHeader && d.kcpHeader !== 'none') params.set('headerType', d.kcpHeader);
            if (d.kcpHost) params.set('host', d.kcpHost);
            if (d.kcpSeed) params.set('seed', d.kcpSeed);
        } else if (d.network === 'ws') {
            if (d.wsPath) params.set('path', d.wsPath);
            if (d.wsHost) params.set('host', d.wsHost);
        } else if (d.network === 'httpupgrade') {
            if (d.httpupgradeHost) params.set('host', d.httpupgradeHost);
            if (d.httpupgradePath) params.set('path', d.httpupgradePath);
        } else if (d.network === 'xhttp' || d.network === 'splithttp') {
            if (d.xhttpMode && d.xhttpMode !== 'auto') params.set('mode', d.xhttpMode);
            if (d.xhttpHost) params.set('host', d.xhttpHost);
            if (d.xhttpPath) params.set('path', d.xhttpPath);
            if (d.xhttpExtra) { try { params.set('extra', d.xhttpExtra); } catch(e) {} }
        } else if (d.network === 'xdrive') {
            if (d.xdriveService) params.set('service', d.xdriveService);
            if (d.xdriveFolder) params.set('folder', d.xdriveFolder);
            if (d.xdriveSecrets) params.set('secrets', d.xdriveSecrets);
            if (d.xdriveExtra) params.set('extra', d.xdriveExtra);
        } else if (d.network === 'grpc') {
            if (d.grpcServiceName) params.set('serviceName', d.grpcServiceName);
            if (d.grpcMode && d.grpcMode !== 'gun') params.set('mode', d.grpcMode);
            if (d.grpcAuth) params.set('authority', d.grpcAuth);
        }
        if (d.security === 'reality') {
            if (d.publicKey) params.set('pbk', d.publicKey);
            if (d.shortId) params.set('sid', d.shortId);
            if (d.spiderX) params.set('spx', d.spiderX);
            if (d.pqv) params.set('pqv', d.pqv);
        }
        if (protocol === 'vless' && d.vlessEncryption && d.vlessEncryption !== 'none') {
            params.set('encryption', d.vlessEncryption);
        }
        if (d.finalMask) params.set('fm', d.finalMask);
        let pStr = params.toString();
        if (pStr) urlStr += "?" + pStr;
        if (d.name) urlStr += "#" + encodeURIComponent(d.name);
        return urlStr;
    }
}

function openEditNodeModal(event, category, id) {
    event.stopPropagation();
    closeAllMenus();

    const node = profiles[category]?.nodes?.find(n => n.id === id);
    if (!node) return;

    currentEditingCategory = category;
    currentEditingNodeId = id;
    currentEditingProtocol = node.protocol;
    _populateEditModal(node);
    _populateEditCategory(category);
    _markEditNodeClean();
}

// Category selector at the bottom of the node modal. New nodes default to
// Manual; editing preselects the node's current category.
function _populateEditCategory(selected) {
    const sel = document.getElementById('edit-node-category');
    if (!sel) return;
    sel.innerHTML = '';
    const cats = Object.keys(profiles);
    if (!cats.includes(selected)) cats.unshift(selected);
    cats.forEach(c => {
        const o = document.createElement('option');
        o.value = c;
        o.textContent = c;
        sel.appendChild(o);
    });
    sel.value = selected;
}

function openNewNodeModal(protocol) {
    // Create a temporary empty node so we can reuse the same modal
    const tempId = '__new__' + Math.random().toString(36).substr(2, 9);
    // Ensure Manual category exists
    if (!profiles['Manual']) profiles['Manual'] = { url: null, nodes: [] };
    const emptyNode = {
        id: tempId,
        name: "",
        protocol,
        address: "",
        port: protocol === 'wireguard' ? "51820" : protocol === 'socks' ? "1080" : protocol === 'http' ? "8080" : "443",
        uuid: "",
        security: (protocol === 'hysteria2' || protocol === 'masque') ? "tls" : "none",
        rawUri: `${protocol}://@:`
    };
    currentEditingCategory = 'Manual';
    currentEditingNodeId = tempId;
    currentEditingProtocol = protocol;
    _populateEditModal(emptyNode, true);
    _populateEditCategory('Manual');
    _markEditNodeClean();
}

// Parses the plain-text output of `xray wg genkey`:
//   PrivateKey: <base64>
//   Password (PublicKey): <base64>
// Done in JS (not sed) so the shell side stays a single, literal, argument-
// free command. Returns { privateKey, publicKey }, either empty on failure.
function _parseXrayWgGenkey(out) {
    let privateKey = '', publicKey = '';
    for (const line of String(out).split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('PrivateKey:')) {
            privateKey = trimmed.slice('PrivateKey:'.length).trim();
        } else if (trimmed.startsWith('Password (PublicKey):')) {
            publicKey = trimmed.slice('Password (PublicKey):'.length).trim();
        }
    }
    return { privateKey, publicKey };
}

// Decodes a WARP `client_id` (base64, always 3 bytes) into the comma-separated
// decimal reserved bytes the WireGuard outbound needs — the same value
// wgcf-cli used to expose as `reserved_dec`.
function _warpReservedFromClientId(clientId) {
    try {
        const bin = atob(clientId);
        return Array.from(bin, ch => ch.charCodeAt(0)).join(',');
    } catch (e) {
        return '';
    }
}

// Registers a fresh, free Cloudflare WARP account straight against
// Cloudflare's API (no wgcf-cli involved) and fills the currently-open
// WireGuard editor fields with it (endpoint, private key, server public key,
// reserved bytes, local address). Nothing is persisted until the user
// presses Save — running it again just overwrites the form fields with a
// brand-new account ("Generate new account").
//
// Two steps: (1) run `xray wg genkey` in the shell and parse its text output in JS,
// (2) POST the parsed public key to the registration endpoint through the app's HTTP bridge
// (no shell involved, so nothing needs quoting) and parse the JSON response in JS.
async function generateWarpAccount() {
    await asyncShowLoading(t('btn_generate_warp_running'));
    try {
        const genkeyOut = await execShellAsync(`${MODDIR}/bin/xray wg genkey`);
        const { privateKey, publicKey } = _parseXrayWgGenkey(genkeyOut);
        if (!privateKey || !publicKey) {
            showToast(t('toast_warp_failed'), 'error');
            return;
        }

        const body = JSON.stringify({
            key: publicKey,
            type: 'Android',
            model: 'Android',
            locale: 'en_US'
        });
        const regRes = await httpRequest({
            url: 'https://api.cloudflareclient.com/v0a2158/reg',
            method: 'POST',
            headers: {
                'CF-Client-Version': 'a-7.21-0721',
                'User-Agent': 'okhttp/0.7.21',
                'Content-Type': 'application/json; charset=UTF-8'
            },
            body,
            timeoutMs: 15000
        });
        const jsonText = regRes.ok ? regRes.body : '';

        let reg = null;
        try { reg = JSON.parse(jsonText); } catch (e) { reg = null; }
        const c = reg && reg.config;
        const peer = c && c.peers && c.peers[0];
        if (!c || !peer || !peer.public_key) {
            showToast(t('toast_warp_failed'), 'error');
            return;
        }

        const endpointHost = (peer.endpoint && (peer.endpoint.host || peer.endpoint.v4)) || 'engage.cloudflareclient.com:2408';
        const hostPart = endpointHost.split(':')[0];
        const portPart = endpointHost.includes(':') ? endpointHost.split(':').pop() : '2408';
        const reserved = c.client_id ? _warpReservedFromClientId(c.client_id) : '';
        const addrs = [];
        if (c.interface?.addresses?.v4) addrs.push(`${c.interface.addresses.v4}/32`);
        if (c.interface?.addresses?.v6) addrs.push(`${c.interface.addresses.v6}/128`);

        document.getElementById('edit-address').value = hostPart;
        document.getElementById('edit-port').value = portPart || '2408';
        document.getElementById('edit-wg-secret-key').value = privateKey;
        document.getElementById('edit-wg-public-key').value = peer.public_key;
        document.getElementById('edit-wg-preshared-key').value = '';
        document.getElementById('edit-wg-reserved').value = reserved;
        document.getElementById('edit-wg-local-address').value = addrs.length ? addrs.join(',') : '172.16.0.2/32';
        document.getElementById('edit-wg-mtu').value = 1280;
        const nameEl = document.getElementById('edit-remarks');
        if (nameEl && !nameEl.value.trim()) nameEl.value = 'WARP';

        showToast(t('toast_warp_success'), 'success');
    } catch (e) {
        showToast(t('toast_warp_failed'), 'error');
    } finally {
        hideLoading();
    }
}

// ---- Cloudflare WARP over MASQUE (the same steps as `usque register`) ----
const WARP_MASQUE_API = 'https://api.cloudflareclient.com/v0a4471';
const WARP_MASQUE_H2_HOST = '162.159.198.2';   // the API returns the HTTP/3 endpoint only

const _b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const _fromB64Url = s => Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

// P-256 key pair as base64 DER: private = SEC1 "EC PRIVATE KEY" (what Xray parses), public = PKIX.
async function _warpP256KeyPair() {
    // PC: the page may be served over plain HTTP, where WebCrypto does not exist, so the server makes the key
    if (window.ksu && typeof ksu.warpP256Key === 'function') return ksu.warpP256Key();
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const d = _fromB64Url(jwk.d), x = _fromB64Url(jwk.x), y = _fromB64Url(jwk.y);
    // WebCrypto only exports PKCS#8, so the SEC1 structure (with the curve OID) is put together here
    const sec1 = [0x30, 0x77, 0x02, 0x01, 0x01, 0x04, 0x20, ...d,
        0xa0, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
        0xa1, 0x44, 0x03, 0x42, 0x00, 0x04, ...x, ...y];
    return { privateKey: _b64(sec1), publicKey: _b64(await crypto.subtle.exportKey('spki', pair.publicKey)) };
}

async function _warpApi(method, path, body, token) {
    const headers = {
        'User-Agent': 'WARP for Android',
        'CF-Client-Version': 'a-6.35-4471',
        'Content-Type': 'application/json; charset=UTF-8'
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await httpRequest({ url: WARP_MASQUE_API + path, method, headers, body: JSON.stringify(body), timeoutMs: 30000 });
    if (!res.ok) throw new Error(`${method} ${path.split('/')[1]}: ${res.error || res.status}`);
    return JSON.parse(res.body);
}

async function _registerMasqueWarp() {
    const key = await _warpP256KeyPair();     // first, so a failure here does not leave an unused account
    const random = n => crypto.getRandomValues(new Uint8Array(n));
    // 1: register like the Android app, with a throwaway WireGuard key
    const account = await _warpApi('POST', '/reg', {
        key: _b64(random(32)), install_id: '', fcm_token: '', tos: new Date().toISOString(), model: 'PC',
        serial_number: Array.from(random(8), b => b.toString(16).padStart(2, '0')).join(''),
        os_version: '', key_type: 'curve25519', tunnel_type: 'wireguard', locale: 'en_US'
    });
    // 2: swap it for the P-256 key, which switches the device to MASQUE
    const path = `/reg/${encodeURIComponent(account.id)}`;
    let device = await _warpApi('PATCH', path,
        { key: key.publicKey, key_type: 'secp256r1', tunnel_type: 'masque' }, account.token);
    if (device.warp_enabled === false) {
        device = Object.assign({}, device, await _warpApi('PATCH', path, { warp_enabled: true }, account.token));
    }
    const { peers, interface: iface } = device.config;
    return {
        privateKey: key.privateKey,
        edgeKey: peers[0].public_key.replace(/-----[^-]+-----|\s/g, ''),
        address: `${iface.addresses.v4}/32,${iface.addresses.v6}/128`
    };
}

async function generateMasqueWarpAccount() {
    if (!(await showConfirm(t('confirm_warp_tos')))) return;
    await asyncShowLoading(t('btn_generate_warp_running'));
    try {
        const warp = await _registerMasqueWarp();
        const set = (id, value) => { document.getElementById(id).value = value; };
        set('edit-address', WARP_MASQUE_H2_HOST);
        set('edit-port', '443');
        set('edit-masque-sni', 'consumer-masque.cloudflareclient.com');
        _setAlpnSelect('edit-masque-alpn', 'h2');
        set('edit-masque-wpk', warp.privateKey);
        set('edit-masque-wpub', warp.edgeKey);
        set('edit-masque-address', warp.address);
        set('edit-masque-dns', '1.1.1.1');
        // leftovers of another server would break the WARP edge
        ['edit-masque-host', 'edit-masque-path', 'edit-masque-headers', 'edit-masque-pcs', 'edit-masque-vcn',
            'edit-proxy-username', 'edit-proxy-password'].forEach(id => set(id, ''));
        const name = document.getElementById('edit-remarks');
        if (name && !name.value.trim()) name.value = 'MASQUE-H2';
        showToast(t('toast_warp_success'), 'success');
    } catch (e) {
        console.warn('MASQUE WARP registration failed:', e && e.message);
        showToast(t('toast_warp_failed'), 'error');
    } finally {
        hideLoading();
    }
}

function _populateEditModal(node, isNew = false) {
    const d = isNew ? {
        name: "", address: "", port: node.port || "443", uuid: "", encryption: "auto", vlessEncryption: "none",
        flow: "", network: "tcp", tcpHeaderType: "none", tcpHttpHost: "", tcpHttpPath: "/",
        kcpHeader: "none", kcpHost: "", kcpSeed: "", wsPath: "/", wsHost: "",
        httpupgradeHost: "", httpupgradePath: "/", xhttpMode: "auto", xhttpHost: "",
        xhttpPath: "/", xhttpExtra: "", xdriveService: "google-drive", xdriveFolder: "", xdriveSecrets: "", 
        xdriveExtra: "", finalMask: "", dialMode: "", grpcMode: "gun",
        grpcAuth: "", grpcServiceName: "", security: node.security || "none", sni: "",
        fingerprint: "chrome", alpn: "", publicKey: "", shortId: "", spiderX: "", pqv: "", spoof: "", spoofMethod: "wrong-sequence", spoofCount: "1", spoofTTL: "", alterId: "0",
        headerType: "none", wgSecretKey: "", wgPublicKey: "", wgPresharedKey: "",
        wgReserved: "", wgLocalAddress: "172.16.0.2/32", hy2ObfsPassword: "",
        hy2ObfsType: "", hy2MinPacket: "", hy2MaxPacket: "",
        hy2PortHopping: "", hy2HopInterval: "", hy2BandwidthDown: "", hy2BandwidthUp: "",
        hy2Sni: "", proxyUsername: "", proxyPassword: "", ssMethod: "aes-256-gcm",
        masqueHost: "", masquePath: "", masqueHeaders: "", masqueDns: "",
        masqueWarpPrivateKey: "", masqueWarpPublicKey: "", masqueAddress: ""
    } : getFullNodeDetails(node);

    const proto = node.protocol;

    document.getElementById('edit-remarks').value = d.name;
    document.getElementById('edit-address').value = d.address;
    document.getElementById('edit-port').value = d.port;
    document.getElementById('edit-uuid').value = d.uuid;
    const vlessEncEl = document.getElementById('edit-vless-encryption');
    if (vlessEncEl) vlessEncEl.value = (d.vlessEncryption && d.vlessEncryption !== 'none') ? d.vlessEncryption : '';

    const encSelect = document.getElementById('edit-encryption');
    const encVal = d.encryption || 'auto';
    encSelect.value = [...encSelect.options].some(o => o.value === encVal) ? encVal : 'auto';
    document.getElementById('edit-flow').value = d.flow;
    document.getElementById('edit-network').value = d.network;
    // TCP
    document.getElementById('edit-header-type').value = d.tcpHeaderType || 'none';
    document.getElementById('edit-tcp-http-host').value = d.tcpHttpHost;
    document.getElementById('edit-tcp-http-path').value = d.tcpHttpPath;
    // KCP
    document.getElementById('edit-kcp-header').value = d.kcpHeader || 'none';
    document.getElementById('edit-kcp-host').value = d.kcpHost;
    document.getElementById('edit-kcp-seed').value = d.kcpSeed;
    // WS
    document.getElementById('edit-ws-path').value = d.wsPath;
    document.getElementById('edit-ws-host').value = d.wsHost;
    // HTTPUpgrade
    document.getElementById('edit-httpupgrade-host').value = d.httpupgradeHost;
    document.getElementById('edit-httpupgrade-path').value = d.httpupgradePath;
    // XHTTP
    document.getElementById('edit-xhttp-mode').value = d.xhttpMode || 'auto';
    document.getElementById('edit-xhttp-host').value = d.xhttpHost;
    document.getElementById('edit-xhttp-path').value = d.xhttpPath;
    document.getElementById('edit-xhttp-extra').value = d.xhttpExtra;
    // XDRIVE
    document.getElementById('edit-xdrive-service').value = d.xdriveService || 'google-drive';
    document.getElementById('edit-xdrive-folder').value = d.xdriveFolder || '';
    document.getElementById('edit-xdrive-secrets').value = d.xdriveSecrets || '';
    document.getElementById('edit-xdrive-extra').value = d.xdriveExtra || '';
    // FinalMask — pretty-printed so a multi-layer mask is readable in the textarea
    document.getElementById('edit-dialmode').value = d.dialMode || '';
    const fmEl = document.getElementById('edit-finalmask');
    if (fmEl) {
        let fmText = d.finalMask || "";
        if (fmText) { try { fmText = JSON.stringify(JSON.parse(fmText), null, 2); } catch(e) {} }
        fmEl.value = fmText;
    }
    // H2
    // gRPC
    document.getElementById('edit-grpc-mode').value = d.grpcMode;
    document.getElementById('edit-grpc-auth').value = d.grpcAuth;
    document.getElementById('edit-grpc-service').value = d.grpcServiceName;
    // Security
    document.getElementById('edit-security').value = d.security;
    document.getElementById('edit-sni').value = d.sni;
    document.getElementById('edit-fingerprint').value = d.fingerprint;
    document.getElementById('edit-spoof').value = d.spoof || '';
    document.getElementById('edit-spoof-method').value = d.spoofMethod || 'wrong-sequence';
    document.getElementById('edit-spoof-enabled').checked = !!d.spoof && (!MV_NONROOT || d.spoofMethod === 'decoy222');
    document.getElementById('edit-spoof-count').value = d.spoofCount || '1';
    document.getElementById('edit-spoof-ttl').value = d.spoofTTL || '';
    updateSpoofUi();
    _setAlpnSelect('edit-alpn', d.alpn);
    document.getElementById('edit-allowinsecure').checked = !!d.allowInsecure;
    document.getElementById('edit-pcs').value = d.pcs || '';
    document.getElementById('edit-ech').value = d.ech || '';
    document.getElementById('edit-vcn').value = d.vcn || '';
    document.getElementById('edit-pbk').value = d.publicKey;
    document.getElementById('edit-sid').value = d.shortId;
    document.getElementById('edit-spx').value = d.spiderX || '';
    document.getElementById('edit-pqv').value = d.pqv || '';
    document.getElementById('edit-alterid').value = d.alterId;
    // WireGuard
    document.getElementById('edit-wg-secret-key').value = d.wgSecretKey;
    document.getElementById('edit-wg-public-key').value = d.wgPublicKey;
    document.getElementById('edit-wg-preshared-key').value = d.wgPresharedKey;
    document.getElementById('edit-wg-reserved').value = d.wgReserved;
    document.getElementById('edit-wg-local-address').value = d.wgLocalAddress;
    document.getElementById('edit-wg-mtu').value = d.wgMTU || 1420;
    // Hysteria2
    document.getElementById('edit-hy2-obfs-type').value = d.hy2ObfsPassword ? (d.hy2ObfsType === 'gecko' ? 'gecko' : 'salamander') : 'none';
    document.getElementById('edit-hy2-obfs-password').value = d.hy2ObfsPassword;
    document.getElementById('edit-hy2-min-packet').value = d.hy2MinPacket || '';
    document.getElementById('edit-hy2-max-packet').value = d.hy2MaxPacket || '';
    document.getElementById('edit-hy2-ech').value = d.ech || '';
    document.getElementById('edit-hy2-pcs').value = d.pcs || '';
    document.getElementById('edit-hy2-allowinsecure').checked = !!d.allowInsecure;
    _updateHy2ObfsVisibility();
    document.getElementById('edit-hy2-port-hopping').value = d.hy2PortHopping;
    document.getElementById('edit-hy2-hop-interval').value = d.hy2HopInterval;
    document.getElementById('edit-hy2-bandwidth-down').value = d.hy2BandwidthDown;
    document.getElementById('edit-hy2-bandwidth-up').value = d.hy2BandwidthUp;
    document.getElementById('edit-hy2-sni').value = d.hy2Sni;
    // MASQUE
    {
        const mqAlpn = String(d.alpn || '');
        _setAlpnSelect('edit-masque-alpn', mqAlpn || 'h3');
        document.getElementById('edit-masque-sni').value = d.sni || '';
        const mqFp = document.getElementById('edit-masque-fp');
        mqFp.value = [...mqFp.options].some(o => o.value === d.fingerprint) ? d.fingerprint : 'chrome';
        document.getElementById('edit-masque-host').value = d.masqueHost || '';
        document.getElementById('edit-masque-path').value = d.masquePath || '';
        document.getElementById('edit-masque-headers').value = d.masqueHeaders || '';
        document.getElementById('edit-masque-dns').value = d.masqueDns || '';
        document.getElementById('edit-masque-pcs').value = d.pcs || '';
        document.getElementById('edit-masque-vcn').value = d.vcn || '';
        document.getElementById('edit-masque-wpk').value = d.masqueWarpPrivateKey || '';
        document.getElementById('edit-masque-wpub').value = d.masqueWarpPublicKey || '';
        document.getElementById('edit-masque-address').value = d.masqueAddress || '';
    }
    // SOCKS / HTTP proxy auth
    document.getElementById('edit-proxy-username').value = d.proxyUsername;
    document.getElementById('edit-proxy-password').value = d.proxyPassword;
    // SS method
    const ssMethodSel = document.getElementById('edit-ss-method');
    if (ssMethodSel) {
        const ssVal = d.ssMethod || 'aes-256-gcm';
        ssMethodSel.value = [...ssMethodSel.options].some(o => o.value === ssVal) ? ssVal : 'aes-256-gcm';
    }
    // Show/hide standard protocol fields
    const isSimpleProxy = (proto === 'socks' || proto === 'http');
    const isWireGuard = (proto === 'wireguard');
    const isHysteria2 = (proto === 'hysteria2');
    const isMasque = (proto === 'masque');
    const isShadowsocks = (proto === 'shadowsocks');
    const isClassic = (proto === 'vmess' || proto === 'vless' || proto === 'trojan' || proto === 'shadowsocks');

    document.getElementById('field-group-uuid').style.display = (proto === 'wireguard' || proto === 'masque') ? 'none' : 'flex';
    document.getElementById('field-group-encryption').style.display = (proto === 'vmess') ? 'flex' : 'none';
    document.getElementById('field-group-flow').style.display = (proto === 'vless') ? 'flex' : 'none';
    document.getElementById('field-group-vless-encryption').style.display = (proto === 'vless') ? 'flex' : 'none';
    document.getElementById('field-group-alterid').style.display = (proto === 'vmess') ? 'flex' : 'none';
    document.getElementById('field-group-ss-method').style.display = isShadowsocks ? 'flex' : 'none';

    // Transport section: only for vmess/vless/trojan
    document.getElementById('section-transport-wrapper').style.display = isClassic ? 'block' : 'none';
    // Security section: only for vmess/vless/trojan
    document.getElementById('section-security-wrapper').style.display = isClassic ? 'block' : 'none';
    // FinalMask section: classic protocols plus Hysteria2 (quicParams / udpHop /
    // salamander all live under finalmask for the hysteria transport too).
    const fmWrap = document.getElementById('section-finalmask-wrapper');
    if (fmWrap) fmWrap.style.display = (isClassic || isHysteria2 || isMasque) ? 'block' : 'none';

    // WireGuard fields
    document.getElementById('subfields-wireguard').style.display = isWireGuard ? 'flex' : 'none';
    // Hysteria2 fields
    document.getElementById('subfields-hysteria2').style.display = isHysteria2 ? 'flex' : 'none';
    // MASQUE fields
    document.getElementById('subfields-masque').style.display = isMasque ? 'flex' : 'none';
    // Proxy auth fields
    document.getElementById('subfields-proxy-auth').style.display = (isSimpleProxy || isMasque) ? 'flex' : 'none';

    // UUID label: "Password" for trojan/SS/Hysteria2, "ID" for vmess/vless
    const uuidLabel = document.querySelector('#edit-uuid')?.closest('.edit-item-field')?.querySelector('label');
    if (uuidLabel) {
        if (proto === 'trojan' || proto === 'shadowsocks' || proto === 'hysteria2') {
            uuidLabel.setAttribute('data-i18n', 'lbl_id');
        } else if (proto === 'http' || proto === 'socks') {
        // Hide uuid field entirely for http (auth handled by proxyUsername/Password)
            uuidLabel.style.display = 'none';
            document.getElementById('edit-uuid').closest('.edit-item-field').style.display = 'none';
        } else {
            uuidLabel.setAttribute('data-i18n', 'lbl_id');
        }
    }

    if (isNew) {
        document.getElementById('modal-edit-title-text').setAttribute('data-i18n', 'modal_edit_title');
    }

    updateEditFormVisibility();
    applyI18n();
    document.getElementById('edit-node-modal').style.display = 'block';
}

function updateEditFormVisibility() {
    const net = document.getElementById('edit-network').value;
    const sec = document.getElementById('edit-security').value;
    const tcpHeader = document.getElementById('edit-header-type').value;

    // xdrive transport exists only for VLESS (Xray requires VLESS + encryption + mux)
    const xdOpt = document.querySelector('#edit-network option[value="xdrive"]');
    if (xdOpt) {
        const vlessOnly = (currentEditingProtocol === 'vless');
        xdOpt.disabled = !vlessOnly;
        xdOpt.hidden = !vlessOnly;
        if (!vlessOnly && net === 'xdrive') {
            document.getElementById('edit-network').value = 'tcp';
            return updateEditFormVisibility();
        }
    }

    // TCP header-type row: only for tcp (and vmess tcp)
    const showTcpHeaderRow = (net === 'tcp');
    document.getElementById('field-group-header-type').style.display = showTcpHeaderRow ? 'flex' : 'none';
    // TCP HTTP subfields: only when tcp + http header
    document.getElementById('subfields-tcp-http').style.display = (showTcpHeaderRow && tcpHeader === 'http') ? 'flex' : 'none';

    // Per-network subfield panels
    document.getElementById('subfields-kcp').style.display = (net === 'kcp' || net === 'mkcp') ? 'flex' : 'none';
    document.getElementById('subfields-ws').style.display = (net === 'ws') ? 'flex' : 'none';
    document.getElementById('subfields-httpupgrade').style.display = (net === 'httpupgrade') ? 'flex' : 'none';
    document.getElementById('subfields-xhttp').style.display = (net === 'xhttp' || net === 'splithttp') ? 'flex' : 'none';
    document.getElementById('subfields-xdrive').style.display = (net === 'xdrive') ? 'flex' : 'none';
    document.getElementById('subfields-grpc').style.display = (net === 'grpc') ? 'flex' : 'none';

    // Security subfields
    document.getElementById('subfields-tls').style.display = (sec === 'tls' || sec === 'reality') ? 'flex' : 'none';
    document.getElementById('subfields-tls-only').style.display = (sec === 'tls') ? 'flex' : 'none';
    document.getElementById('subfields-reality').style.display = (sec === 'reality') ? 'flex' : 'none';

    // Flow: vless only with tls or reality
    if (currentEditingProtocol === 'vless') {
        document.getElementById('field-group-flow').style.display = (sec === 'tls' || sec === 'reality') ? 'flex' : 'none';
    }

}

// Back gesture on the node editor: close at once when nothing changed, otherwise ask whether to save.
let _editNodeBaseline = null;
let _editNodeAsking = false;

function _editNodeState() {
    try {
        return JSON.stringify([_collectEditFormData(), document.getElementById('edit-node-category')?.value || '']);
    } catch (e) {
        return null;
    }
}

function _markEditNodeClean() {
    _editNodeBaseline = _editNodeState();
}

function _editNodeDirty() {
    return _editNodeBaseline !== null && _editNodeState() !== _editNodeBaseline;
}

// Returns 'stay' while the modal has to remain open (backnav.js then keeps its history entry).
function backEditNodeModal() {
    if (_editNodeAsking) return 'stay';
    if (!_editNodeDirty()) {
        closeEditNodeModal();
        return;
    }
    _editNodeAsking = true;
    showChoice(t('edit_unsaved_msg'), {
        okText: t('edit_unsaved_save'),
        neutralText: t('edit_unsaved_discard'),
        cancelText: t('edit_unsaved_keep')
    }).then(choice => {
        _editNodeAsking = false;
        if (choice === 'ok') saveEditedNode();          // invalid input: toast, stays open
        else if (choice === 'neutral') closeEditNodeModal();
        if (typeof mvKeepModal === 'function') mvKeepModal('edit-node-modal');
    });
    return 'stay';
}

function closeEditNodeModal() {
    document.getElementById('edit-node-modal').style.display = 'none';
    _editNodeBaseline = null;
    currentEditingCategory = null;
    currentEditingNodeId = null;
    currentEditingProtocol = null;
}

function _collectEditFormData() {
    const d = {
        name: document.getElementById('edit-remarks').value.trim() || "Unnamed Node",
        address: document.getElementById('edit-address').value.trim(),
        port: document.getElementById('edit-port').value.trim() || "443",
        uuid: document.getElementById('edit-uuid').value.trim(),
        encryption: document.getElementById('edit-encryption').value.trim(),
        vlessEncryption: (document.getElementById('edit-vless-encryption')?.value || '').trim() || 'none',
        flow: document.getElementById('edit-flow').value,
        network: document.getElementById('edit-network').value,
        // TCP
        tcpHeaderType: document.getElementById('edit-header-type').value,
        tcpHttpHost: document.getElementById('edit-tcp-http-host').value.trim(),
        tcpHttpPath: document.getElementById('edit-tcp-http-path').value.trim() || "/",
        // KCP
        kcpHeader: document.getElementById('edit-kcp-header').value,
        kcpHost: document.getElementById('edit-kcp-host').value.trim(),
        kcpSeed: document.getElementById('edit-kcp-seed').value.trim(),
        // WS
        wsPath: document.getElementById('edit-ws-path').value.trim() || "/",
        wsHost: document.getElementById('edit-ws-host').value.trim(),
        // HTTPUpgrade
        httpupgradeHost: document.getElementById('edit-httpupgrade-host').value.trim(),
        httpupgradePath: document.getElementById('edit-httpupgrade-path').value.trim() || "/",
        // XHTTP
        xhttpMode: document.getElementById('edit-xhttp-mode').value,
        xhttpHost: document.getElementById('edit-xhttp-host').value.trim(),
        xhttpPath: document.getElementById('edit-xhttp-path').value.trim() || "/",
        xhttpExtra: document.getElementById('edit-xhttp-extra').value.trim(),
        // XDRIVE
        xdriveService: document.getElementById('edit-xdrive-service').value,
        xdriveFolder: document.getElementById('edit-xdrive-folder').value.trim(),
        xdriveSecrets: document.getElementById('edit-xdrive-secrets').value.trim(),
        xdriveExtra: (() => {
            const raw = document.getElementById('edit-xdrive-extra').value.trim();
            if (!raw) return "";
            try { return JSON.stringify(JSON.parse(raw)); } catch (e) { return raw; }
        })(),
        // FinalMask — stored minified; the textarea holds the pretty-printed form
        dialMode: document.getElementById('edit-dialmode').value.trim(),
        finalMask: (() => {
            const raw = (document.getElementById('edit-finalmask')?.value || "").trim();
            if (!raw) return "";
            try { return JSON.stringify(JSON.parse(raw)); } catch (e) { return raw; }
        })(),
        // gRPC
        grpcMode: document.getElementById('edit-grpc-mode').value,
        grpcAuth: document.getElementById('edit-grpc-auth').value.trim(),
        grpcServiceName: document.getElementById('edit-grpc-service').value.trim(),
        // Security
        security: document.getElementById('edit-security').value,
        sni: document.getElementById('edit-sni').value.trim(),
        fingerprint: document.getElementById('edit-fingerprint').value,
        // non-root: the toggle is locked off and its fields hidden, so keep whatever the node already had
        // non-root shows a root-only method as off: keep its saved values
        spoof: (document.getElementById('edit-spoof-enabled').checked
            || (MV_NONROOT && document.getElementById('edit-spoof-method').value !== 'decoy222')) ? document.getElementById('edit-spoof').value.trim() : '',
        spoofMethod: document.getElementById('edit-spoof-method').value,
        spoofCount: document.getElementById('edit-spoof-count').value.trim() || "1",
        spoofTTL: document.getElementById('edit-spoof-ttl').value.trim(),
        alpn: document.getElementById('edit-alpn').value.trim(),
        // "allowInsecure" was removed by Xray-core; always save as false, ignoring the (disabled) checkbox.
        allowInsecure: false,
        pcs: document.getElementById('edit-pcs').value.trim(),
        ech: document.getElementById('edit-ech').value.trim(),
        vcn: document.getElementById('edit-vcn').value.trim(),
        publicKey: document.getElementById('edit-pbk').value.trim(),
        shortId: document.getElementById('edit-sid').value.trim(),
        spiderX: document.getElementById('edit-spx').value.trim(),
        pqv: document.getElementById('edit-pqv').value.trim(),
        alterId: document.getElementById('edit-alterid').value.trim() || "0",
        headerType: document.getElementById('edit-header-type').value,
        // WireGuard
        wgSecretKey: document.getElementById('edit-wg-secret-key').value.trim(),
        wgPublicKey: document.getElementById('edit-wg-public-key').value.trim(),
        wgPresharedKey: document.getElementById('edit-wg-preshared-key').value.trim(),
        wgReserved: document.getElementById('edit-wg-reserved').value.trim(),
        wgLocalAddress: document.getElementById('edit-wg-local-address').value.trim() || "172.16.0.2/32",
        wgMTU: parseInt(document.getElementById('edit-wg-mtu').value, 10) || 1420,
        // Hysteria2
        hy2ObfsType: document.getElementById('edit-hy2-obfs-type').value,
        hy2ObfsPassword: document.getElementById('edit-hy2-obfs-password').value.trim(),
        hy2MinPacket: document.getElementById('edit-hy2-min-packet').value.trim(),
        hy2MaxPacket: document.getElementById('edit-hy2-max-packet').value.trim(),
        hy2PortHopping: document.getElementById('edit-hy2-port-hopping').value.trim(),
        hy2HopInterval: document.getElementById('edit-hy2-hop-interval').value.trim(),
        hy2BandwidthDown: document.getElementById('edit-hy2-bandwidth-down').value.trim(),
        hy2BandwidthUp: document.getElementById('edit-hy2-bandwidth-up').value.trim(),
        hy2Sni: document.getElementById('edit-hy2-sni').value.trim(),
        // SOCKS/HTTP proxy auth
        proxyUsername: document.getElementById('edit-proxy-username').value.trim(),
        proxyPassword: document.getElementById('edit-proxy-password').value.trim(),
        // Shadowsocks
        ssMethod: document.getElementById('edit-ss-method').value,
        // MASQUE
        masqueHost: document.getElementById('edit-masque-host').value.trim(),
        masquePath: document.getElementById('edit-masque-path').value.trim(),
        masqueHeaders: (() => {
            const raw = (document.getElementById('edit-masque-headers').value || "").trim();
            if (!raw) return "";
            try { return JSON.stringify(JSON.parse(raw)); } catch (e) { return raw; }
        })(),
        masqueDns: document.getElementById('edit-masque-dns').value.trim(),
        masqueWarpPrivateKey: document.getElementById('edit-masque-wpk').value.trim(),
        masqueWarpPublicKey: document.getElementById('edit-masque-wpub').value.trim(),
        masqueAddress: document.getElementById('edit-masque-address').value.trim()
    };
    if (currentEditingProtocol === 'masque') {
        // MASQUE has its own TLS inputs (the generic Security section is hidden).
        d.uuid = "";
        d.security = 'tls';
        d.sni = document.getElementById('edit-masque-sni').value.trim();
        d.alpn = document.getElementById('edit-masque-alpn').value;
        d.fingerprint = document.getElementById('edit-masque-fp').value;
        d.pcs = document.getElementById('edit-masque-pcs').value.trim();
        d.vcn = document.getElementById('edit-masque-vcn').value.trim();
        d.ech = "";
    }
    if (currentEditingProtocol === 'hysteria2') {
        // Hysteria2 has its own TLS inputs (the generic Security section is hidden).
        d.ech = document.getElementById('edit-hy2-ech').value.trim();
        d.pcs = document.getElementById('edit-hy2-pcs').value.trim();
        d.allowInsecure = document.getElementById('edit-hy2-allowinsecure').checked;
        if (d.hy2ObfsType === 'none') {
            d.hy2ObfsPassword = "";
            d.hy2MinPacket = "";
            d.hy2MaxPacket = "";
        } else if (d.hy2ObfsType !== 'gecko') {
            d.hy2MinPacket = "";
            d.hy2MaxPacket = "";
        }
    }
    return d;
}

// Packet-size window only applies to gecko; password only when obfs is on.
function _updateHy2ObfsVisibility() {
    const type = document.getElementById('edit-hy2-obfs-type')?.value || 'none';
    const show = (id, on) => {
        const el = document.getElementById(id);
        if (el) el.style.display = on ? 'flex' : 'none';
    };
    show('field-hy2-obfs-password', type !== 'none');
    show('field-hy2-min-packet', type === 'gecko');
    show('field-hy2-max-packet', type === 'gecko');
}

function saveEditedNode() {
    if (!currentEditingCategory || !currentEditingNodeId) return;

    const isNew = currentEditingNodeId.startsWith('__new__');
    const d = _collectEditFormData();

    // an old h2 node matches no option of the transport list: saving would turn it into tcp
    if (!d.network) return showToast(t('toast_transport_removed'), "error");

    // FinalMask must be a JSON object, otherwise it would be silently dropped
    // when the link is rebuilt — tell the user instead of losing their input.
    if (d.finalMask) {
        let fmOk = false;
        try {
            const parsed = JSON.parse(d.finalMask);
            fmOk = parsed && typeof parsed === 'object' && !Array.isArray(parsed);
        } catch (e) { fmOk = false; }
        if (!fmOk) return showToast(t('toast_finalmask_invalid'), "error");
    }

    // MASQUE extra headers must be a JSON object, otherwise they would be
    // silently dropped when the config is generated.
    if (currentEditingProtocol === 'masque' && d.masqueHeaders) {
        let hOk = false;
        try {
            const parsed = JSON.parse(d.masqueHeaders);
            hOk = parsed && typeof parsed === 'object' && !Array.isArray(parsed);
        } catch (e) { hOk = false; }
        if (!hOk) return showToast(t('toast_masque_headers_invalid'), "error");
    }

    const proto = currentEditingProtocol;
    const newUri = serializeNodeDetailsToUri(d, proto);

    // Determine security/uuid for stored node summary
    let storedSecurity = d.security;
    let storedUuid = d.uuid;
    if (proto === 'shadowsocks') { storedSecurity = d.ssMethod; storedUuid = d.uuid; }
    if (proto === 'hysteria2' || proto === 'masque') { storedSecurity = 'tls'; }

    const nodeEntry = {
        id: isNew ? _hashNodeId({ rawUri: newUri, protocol: proto, address: d.address, port: d.port, uuid: storedUuid, security: storedSecurity }, new Set((profiles[document.getElementById('edit-node-category').value || currentEditingCategory]?.nodes || []).map(n => n.id))) : currentEditingNodeId,
        name: d.name,
        protocol: proto,
        address: d.address,
        port: d.port,
        uuid: storedUuid,
        security: storedSecurity,
        rawUri: newUri
    };

    // Same server as before -> same country, keep the flag; a new or moved server needs a new lookup.
    if (!isNew) {
        const prev = profiles[currentEditingCategory]?.nodes?.find(n => n.id === currentEditingNodeId);
        if (prev && prev.loc && prev.address === nodeEntry.address && String(prev.port) === String(nodeEntry.port)) {
            nodeEntry.loc = prev.loc;
        }
    }

    const destCat = document.getElementById('edit-node-category').value || currentEditingCategory;
    let wasActive = !isNew && activeConfig === `${currentEditingCategory}:${currentEditingNodeId}`;

    if (isNew) {
        if (!profiles[destCat]) profiles[destCat] = { url: null, nodes: [] };
        profiles[destCat].nodes.push(nodeEntry);
        showToast(t('toast_new_node_saved'), "success");
    } else {
        const nodeIdx = profiles[currentEditingCategory]?.nodes?.findIndex(n => n.id === currentEditingNodeId);
        if (nodeIdx === -1) return;
        if (destCat === currentEditingCategory) {
            _syncRouteNodeName(profiles[destCat], nodeIdx, nodeEntry);
            profiles[currentEditingCategory].nodes[nodeIdx] = nodeEntry;
        } else {
            // Moved to another category while editing. Ids are only unique
            // within a category, so re-issue one on collision.
            if (!profiles[destCat]) profiles[destCat] = { url: null, nodes: [] };
            if (profiles[destCat].nodes.some(n => n.id === nodeEntry.id)) {
                nodeEntry.id = _uniqueNodeId(profiles[destCat].nodes, nodeEntry.id);
            }
            profiles[currentEditingCategory].nodes.splice(nodeIdx, 1);
            profiles[destCat].nodes.push(nodeEntry);
            categoryExpandedState[destCat] = true;
            if (wasActive) {
                activeConfig = `${destCat}:${nodeEntry.id}`;
                saveActiveConfig();
            }
        }
    }

    saveProfiles();
    closeEditNodeModal();
    renderProfiles();
    autoFetchFlags(destCat);

    if (wasActive) applyActiveConfig();
}

function openEditSubModal(category) {
    const catData = profiles[category];
    if (!catData) return;

    document.getElementById('edit-sub-cat-name').value = category;
    document.getElementById('edit-sub-url').value = catData.url || '';
    document.getElementById('edit-sub-dedup').checked = catData.dedup !== false; // default true
    document.getElementById('edit-sub-insecure').checked = catData.insecure === true; // default false
    document.getElementById('edit-sub-autoupdate').checked = catData.autoupdate === true; // default false
    document.getElementById('edit-sub-useragent').value = catData.useragent || DEFAULT_SUB_USERAGENT;
    document.getElementById('edit-sub-modal').dataset.originalCat = category;
    document.getElementById('edit-sub-modal').style.display = 'block';
}

function closeEditSubModal() {
    document.getElementById('edit-sub-modal').style.display = 'none';
}

function saveEditedSubscription() {
    const modal = document.getElementById('edit-sub-modal');
    const originalCat = modal.dataset.originalCat;
    const newName = document.getElementById('edit-sub-cat-name').value.trim();
    const newUrl = document.getElementById('edit-sub-url').value.trim();
    const newDedup = document.getElementById('edit-sub-dedup').checked;
    const newInsecure = document.getElementById('edit-sub-insecure').checked;
    const newAutoUpdate = document.getElementById('edit-sub-autoupdate').checked;
    const newUserAgent = document.getElementById('edit-sub-useragent').value.trim() || DEFAULT_SUB_USERAGENT;

    if (!newName) return;
    if (!profiles[originalCat]) return;
    if (newName !== originalCat) {
        if (newName.indexOf(':') !== -1) return showToast(t('toast_category_bad_name'), 'error');
        if (profiles[newName]) return showToast(t('toast_category_exists'), 'error');
    }

    // Rename category if name changed
    if (newName !== originalCat) {
        Object.keys(profiles).forEach(c => (profiles[c].nodes || []).forEach(n => { if (_isGroupNode(n) && n.pg.source === originalCat) n.pg.source = newName; }));
        writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)));
        profiles[newName] = { ...profiles[originalCat] };
        delete profiles[originalCat];

        // Update activeConfig if it referenced old category name
        if (activeConfig && activeConfig.startsWith(originalCat + ':')) {
            activeConfig = newName + ':' + activeConfig.split(':')[1];
            saveActiveConfig();
        }
    }

    profiles[newName].url = newUrl || null;
    profiles[newName].dedup = newDedup;
    profiles[newName].insecure = newInsecure;
    profiles[newName].autoupdate = newAutoUpdate;
    profiles[newName].useragent = newUserAgent;

    saveProfiles();
    closeEditSubModal();
    renderProfiles();
}

function deduplicateCategory(category) {
    const catData = profiles[category];
    if (!catData || !catData.nodes) return;

    const seen = new Set();
    const before = catData.nodes.length;
    catData.nodes = catData.nodes.filter(node => {
        const key = buildNodeKey(node);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    const removed = before - catData.nodes.length;

    // If active node was removed, clear it
    if (activeConfig && activeConfig.startsWith(category + ':')) {
        const [_, currentId] = activeConfig.split(':');
        if (!catData.nodes.some(n => n.id === currentId)) {
            activeConfig = null;
            saveActiveConfig();
        }
    }

    saveProfiles();
    renderProfiles();
    showToast(t('toast_dedup_done', { removed, total: catData.nodes.length }), removed > 0 ? 'success' : 'info');
}

function closeAllMenus() {
    closeActionMenu();
    document.querySelectorAll('.category-dropdown-menu').forEach(menu => menu.classList.remove('show'));
    document.querySelectorAll('.node-dropdown-menu').forEach(menu => menu.classList.remove('show'));
    closeImportAddMenu();
    closeDashMenu();
    closeTabMenu();
}

// [...] menu on the Dashboard header. It stays reachable in professional mode
// (when the import card and its [+] menu are hidden), so the switch that turns
// professional mode back off can never disappear.
function toggleDashMenu(event) {
    event.stopPropagation();
    const menu = document.getElementById('dash-more-menu');
    const isOpen = menu.classList.contains('show');
    closeAllMenus();
    if (!isOpen) {
        menu.classList.add('show');
        document.getElementById('dash-more-btn').setAttribute('aria-expanded', 'true');
    }
}

function closeDashMenu() {
    const menu = document.getElementById('dash-more-menu');
    if (menu) menu.classList.remove('show');
    const btn = document.getElementById('dash-more-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
}

document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const menu = document.getElementById('dash-more-menu');
    if (menu && menu.classList.contains('show')) {
        closeDashMenu();
        document.getElementById('dash-more-btn').focus();
    }
});

function toggleTabMenu(event) {
    event.stopPropagation();
    const menu = document.getElementById('tab-menu');
    const isOpen = menu.classList.contains('show');
    closeAllMenus();
    if (!isOpen) {
        menu.classList.add('show');
        document.getElementById('tab-menu-btn').setAttribute('aria-expanded', 'true');
        const current = menu.querySelector('.tab-menu-item.active') || menu.querySelector('.tab-menu-item');
        if (current) current.focus();
    }
}

function closeTabMenu() {
    const menu = document.getElementById('tab-menu');
    if (menu) menu.classList.remove('show');
    const btn = document.getElementById('tab-menu-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
}

// Keyboard support for the tab menu: Esc closes and returns focus to the
// button, arrow keys / Home / End move between items.
document.addEventListener('keydown', (e) => {
    const menu = document.getElementById('tab-menu');
    if (!menu || !menu.classList.contains('show')) return;
    if (e.key === 'Escape') {
        closeTabMenu();
        document.getElementById('tab-menu-btn').focus();
        return;
    }
    const items = Array.from(menu.querySelectorAll('.tab-menu-item'));
    const i = items.indexOf(document.activeElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (i + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    if (next >= 0) {
        e.preventDefault();
        items[next].focus();
    }
});

function toggleImportAddMenu(event) {
    event.stopPropagation();
    const dropdown = document.getElementById('import-add-dropdown');
    const isOpen = dropdown.classList.contains('show');
    closeAllMenus();
    if (!isOpen) {
        dropdown.classList.add('show');
    }
}

function closeImportAddMenu() {
    const dropdown = document.getElementById('import-add-dropdown');
    if (dropdown) dropdown.classList.remove('show');
}

// Proxy Chain Modal

function _getAllNodeOptions() {
    const options = [];
    Object.keys(profiles).forEach(category => {
        const nodes = profiles[category]?.nodes;
        if (!nodes || nodes.length === 0) return;
        nodes.forEach(node => {
            // Chain nodes cannot be used as hops inside another chain
            if (node.protocol === 'chain') return;
            options.push({
                value: `${category}:${node.id}`,
                label: `[${category}] ${node.name || node.address} — ${(node.protocol || '').toUpperCase()}`
            });
        });
    });
    return options;
}

// Hop picker state: one "category:id" key per hop (entry hop first, exit hop last);
// '' = not chosen yet. The rows are rebuilt from this array by _renderChainHops().
let _chainHopKeys = [];

function _findNodeByKey(key) {
    if (!key) return null;
    for (const cat of Object.keys(profiles)) {
        const node = profiles[cat]?.nodes?.find(n => `${cat}:${n.id}` === key);
        if (node) return node;
    }
    return null;
}

function _findKeyByRawUri(rawUri) {
    if (!rawUri) return '';
    for (const cat of Object.keys(profiles)) {
        const node = profiles[cat]?.nodes?.find(n => n.rawUri === rawUri && n.protocol !== 'chain');
        if (node) return `${cat}:${node.id}`;
    }
    return '';
}

function _renderChainHops() {
    const box = document.getElementById('chain-hop-list');
    if (!box) return;
    box.innerHTML = '';
    const opts = _getAllNodeOptions();
    const n = _chainHopKeys.length;

    _chainHopKeys.forEach((key, i) => {
        const field = document.createElement('div');
        field.className = 'edit-item-field';

        const head = document.createElement('div');
        head.className = 'chain-hop-head';
        const label = document.createElement('label');
        label.textContent = (i === 0)
            ? t('lbl_hop_outer', { n: i + 1 })
            : (i === n - 1 ? t('lbl_hop_inner', { n: i + 1, prev: i }) : t('lbl_hop_middle', { n: i + 1, prev: i }));
        head.appendChild(label);
        if (n > CHAIN_MIN_HOPS) {
            const rm = document.createElement('button');
            rm.type = 'button';
            rm.className = 'chain-hop-remove';
            rm.textContent = '×';
            rm.title = t('btn_remove_hop');
            rm.setAttribute('aria-label', t('btn_remove_hop'));
            rm.addEventListener('click', () => removeChainHop(i));
            head.appendChild(rm);
        }
        field.appendChild(head);

        const sel = document.createElement('select');
        const ph = document.createElement('option');
        ph.value = '';
        ph.textContent = t('chain_select_node');
        sel.appendChild(ph);
        opts.forEach(o => {
            const opt = document.createElement('option');
            opt.value = o.value;
            opt.textContent = o.label;
            sel.appendChild(opt);
        });
        sel.value = key;
        if (sel.value !== key) { sel.value = ''; _chainHopKeys[i] = ''; }
        sel.addEventListener('change', () => { _chainHopKeys[i] = sel.value; });
        field.appendChild(sel);
        box.appendChild(field);

        if (i < n - 1) {
            const arrow = document.createElement('div');
            arrow.className = 'chain-arrow';
            arrow.textContent = '↓';
            box.appendChild(arrow);
        }
    });

    // [+] adds one more hop after the last one (it becomes the new exit hop)
    if (n < CHAIN_MAX_HOPS) {
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'chain-add-hop';
        add.textContent = t('btn_add_hop');
        add.addEventListener('click', addChainHop);
        box.appendChild(add);
    }
}

function addChainHop() {
    if (_chainHopKeys.length >= CHAIN_MAX_HOPS) return;
    _chainHopKeys.push('');
    _renderChainHops();
}

function removeChainHop(index) {
    if (_chainHopKeys.length <= CHAIN_MIN_HOPS) return;
    _chainHopKeys.splice(index, 1);
    _renderChainHops();
}

function openProxyChainModal() {
    _chainHopKeys = new Array(CHAIN_MIN_HOPS).fill('');
    _renderChainHops();
    document.getElementById('chain-name').value = '';
    const modal = document.getElementById('proxy-chain-modal');
    delete modal.dataset.editingId;
    delete modal.dataset.editingCat;
    applyI18n();
    modal.style.display = 'block';
}

function closeProxyChainModal() {
    const modal = document.getElementById('proxy-chain-modal');
    modal.style.display = 'none';
    delete modal.dataset.editingId;
    delete modal.dataset.editingCat;
}

function saveProxyChain() {
    const keys = _chainHopKeys.slice();

    if (keys.length < CHAIN_MIN_HOPS || keys.some(k => !k)) {
        showToast(t('toast_chain_select_nodes'), 'error');
        return;
    }

    const hopNodes = keys.map(_findNodeByKey);
    if (hopNodes.some(n => !n)) return;

    // Chain nodes cannot be used as hops inside another chain
    if (hopNodes.some(n => n.protocol === 'chain')) {
        showToast(t('toast_chain_no_chain_hop'), 'error');
        return;
    }

    const exitNode = hopNodes[hopNodes.length - 1];
    const chainName = document.getElementById('chain-name').value.trim()
        || hopNodes.map(n => n.name || n.address).join(' → ');
    const chainUri = buildChainUri(hopNodes.map(n => n.rawUri));

    // Store chain as a synthetic node in Manual category
    if (!profiles['Manual']) profiles['Manual'] = { url: null, nodes: [] };

    // If editing an existing chain node, update it in-place
    const editingId = document.getElementById('proxy-chain-modal').dataset.editingId;
    const editingCat = document.getElementById('proxy-chain-modal').dataset.editingCat;

    const chainEntry = {
        id: editingId || _hashNodeId({ rawUri: chainUri }, new Set((profiles['Manual'].nodes || []).map(n => n.id))),
        name: chainName,
        protocol: 'chain',
        address: exitNode.address,
        port: exitNode.port,
        uuid: '',
        security: '',
        rawUri: chainUri
    };

    if (editingId && editingCat) {
        const idx = profiles[editingCat]?.nodes?.findIndex(n => n.id === editingId);
        if (idx !== undefined && idx !== -1) {
            _syncRouteNodeName(profiles[editingCat], idx, chainEntry);
            profiles[editingCat].nodes[idx] = chainEntry;
            // Regenerate config if this chain is active
            if (activeConfig === `${editingCat}:${editingId}`) {
                applyActiveConfig();
            }
        }
    } else {
        profiles['Manual'].nodes.push(chainEntry);
    }

    saveProfiles();
    closeProxyChainModal();
    renderProfiles();
    showToast(t('toast_chain_saved'), 'success');
    autoFetchFlags(editingId && editingCat ? editingCat : 'Manual');
}

function openProxyChainEditModal(event, category, id) {
    event.stopPropagation();
    closeAllMenus();
    const node = profiles[category]?.nodes?.find(n => n.id === id);
    if (!node || node.protocol !== 'chain') return;

    // Pre-fill the modal with the existing hops (any number, at least 2 rows)
    document.getElementById('chain-name').value = node.name || '';
    _chainHopKeys = parseChainHops(node.rawUri).map(_findKeyByRawUri);
    while (_chainHopKeys.length < CHAIN_MIN_HOPS) _chainHopKeys.push('');
    _renderChainHops();

    // Store editing context on the modal element
    document.getElementById('proxy-chain-modal').dataset.editingId = id;
    document.getElementById('proxy-chain-modal').dataset.editingCat = category;

    applyI18n();
    document.getElementById('proxy-chain-modal').style.display = 'block';
}

// Shared by clipboard / file import. Accepts what the paste box accepts:
//   - a subscription link (single http/https URL) -> fetched like a pasted one
//   - node URIs (vless://, vmess://, ...) one per line
//   - a base64 blob wrapping a URI list
// Returns the number of URIs imported directly (0 when a subscription fetch
// was started or nothing usable was found; both report via their own toast).
function importFromText(raw) {
    const text = String(raw || '').trim();
    if (!text) { showToast(t('toast_clipboard_empty'), 'error'); return 0; }

    if (/^https?:\/\/\S+$/i.test(text)) {
        _importSubscriptionUrl(text);
        return 0;
    }

    let uris = extractUrisFromText(text);
    if (uris.length === 0) {
        const compact = text.replace(/\s+/g, '');
        if (/^[A-Za-z0-9+/=_-]+$/.test(compact)) {
            const decoded = tryDecodeBase64(compact);
            if (decoded && decoded.includes('://')) uris = extractUrisFromText(decoded);
        }
    }
    if (uris.length === 0) {
        showToast(t('toast_no_configs_extracted'), 'error');
        return 0;
    }
    parseAndAppendNodes('Manual', uris, null);
    return uris.length;
}

async function importFromClipboard() {
    try {
        const text = await navigator.clipboard.readText();
        if (!text || !text.trim()) {
            showToast(t('toast_clipboard_empty'), 'error');
            return;
        }
        const count = importFromText(text);
        if (count > 0) showToast(t('toast_clipboard_imported', { count }), 'success');
    } catch(e) {
        showToast(t('toast_clipboard_empty'), 'error');
    }
}

function importFromFile() {
    document.getElementById('import-file-input').click();
}

function handleFileImport(event) {
    const file = event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
        importFromText(e.target.result);
    };
    reader.readAsText(file);
    // Reset so same file can be imported again
    event.target.value = '';
}

document.addEventListener('click', () => {
    closeAllMenus();
});

// ---------------------------------------------------------------------------
// Background-work gating.
//
// Every recurring task in this UI drives a root shell exec, and some of them
// drive a network probe on the device. None of that should keep running when
// the user is not looking at it. Two levels:
//
//   * visibilitychange - the WebUI is backgrounded (home button, app switch).
//     Timers are suspended; the backend latency probe then stops on its own
//     once its heartbeat goes stale.
//   * pagehide - the WebUI is being torn down. Stop the backend probe
//     explicitly rather than waiting for the heartbeat timeout.
// ---------------------------------------------------------------------------
function _suspendBackgroundWork() {
    stopLatencyPolling();
    stopLogAutoRefresh();
    stopTrafficPolling();
}

function _resumeBackgroundWork() {
    const activeTab = document.querySelector('.tab-content.active')?.id;
    if (activeTab === 'tab-latency') {
        syncLatencyMonitorState();
    } else if (activeTab === 'tab-log') {
        startLogAutoRefresh();
    } else if (activeTab === 'tab-traffic') {
        startTrafficPolling();
    }
}

document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        _suspendBackgroundWork();
    } else {
        _resumeBackgroundWork();
        // The tile or the notification button may have started/stopped the core while the UI was away.
        updateStatusDisplay();
    }
});

window.addEventListener('pagehide', () => {
    _suspendBackgroundWork();
    // Best-effort: the exec may not complete if we are killed immediately,
    // which is exactly why the backend also self-terminates on heartbeat
    // timeout rather than relying on this.
    if (_isLatencyTabActive()) {
        execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control stop_monitor_latency`, () => {});
    }
});
 
// NOTE: the profile/node list is now built with createElement + textContent,
// so no manual escaping is needed there. escapeAttr() was deleted outright —
// it only escaped ' and was being interpolated into "-quoted attributes,
// which was the XSS vector. Do not reintroduce string-built event handlers.
function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
 
// ===== Unsaved changes on the Traffic / Network settings tabs =====
// Leaving one of these tabs with edits that were not saved asks what to do:
// apply them (save + apply like the Save button), drop them, or stay on the tab.
// "Changed" = the tab's form (and the DNS lists staged by the DNS modal) differs from
// how it looked when the tab was entered or last saved.
const _TAB_FORM_IGNORE = new Set(['set-runmode', 'set-shizuku-wifi', 'set-shizuku-usb', 'set-shizuku-auto']);
const _tabBaselines = {};

const TAB_UNSAVED_GUARDS = {
    'tab-settings': {
        msg: 'confirm_unsaved_traffic',
        save: () => saveAdvancedSettingsForm(),
        // the three DNS lists live on advSettings until the form is saved
        extra: () => DNS_LIST_DEFS.map(d => advSettings[d.field]),
        restoreExtra: (saved) => DNS_LIST_DEFS.forEach((d, i) => { advSettings[d.field] = saved[i]; }),
        rebind: () => bindSettingsToFormView()
    },
    'tab-network': {
        msg: 'confirm_unsaved_network',
        save: () => saveNetworkSettingsForm(),
        rebind: () => bindSettingsToFormView()
    }
};

function _tabFormState(tabId) {
    const root = document.getElementById(tabId);
    const g = TAB_UNSAVED_GUARDS[tabId];
    const fields = {};
    if (root) {
        root.querySelectorAll('input, select, textarea').forEach((el, i) => {
            if (el.id && _TAB_FORM_IGNORE.has(el.id)) return;
            if (el.type === 'button' || el.type === 'submit' || el.type === 'file') return;
            const key = el.id || el.name || ('#' + i);
            fields[key] = (el.type === 'checkbox' || el.type === 'radio') ? el.checked : el.value;
        });
    }
    return { fields, extra: g && g.extra ? g.extra() : null };
}

// The form as it is now is the saved state (just entered, just bound or just saved).
function markTabClean(tabId) {
    if (!TAB_UNSAVED_GUARDS[tabId]) return;
    const st = _tabFormState(tabId);
    _tabBaselines[tabId] = { json: JSON.stringify(st), extra: st.extra };
}

function isTabDirty(tabId) {
    const b = _tabBaselines[tabId];
    if (!b) return false;
    return JSON.stringify(_tabFormState(tabId)) !== b.json;
}

let _tabGuardBusy = false;

function switchTab(tabId, evt) {
    const prevTabId = document.querySelector('.tab-content.active')?.id;
    const g = TAB_UNSAVED_GUARDS[prevTabId];
    if (g && prevTabId !== tabId && isTabDirty(prevTabId)) {
        if (_tabGuardBusy) return;
        _tabGuardBusy = true;
        showChoice(t(g.msg), {
            okText: t('btn_unsaved_apply'),
            neutralText: t('btn_unsaved_discard'),
            cancelText: t('btn_unsaved_stay')
        }).then((choice) => {
            _tabGuardBusy = false;
            if (choice === 'cancel') return;                       // stay on the tab
            if (choice === 'ok') {
                if (g.save() === false) return;                    // invalid form: stay and let the user fix it
            } else {                                               // discard: put the saved values back
                const b = _tabBaselines[prevTabId];
                if (g.restoreExtra && b && b.extra) g.restoreExtra(b.extra);
                g.rebind();
            }
            markTabClean(prevTabId);
            _switchTabNow(tabId, null);
        });
        return;
    }
    _switchTabNow(tabId, evt);
}

function _switchTabNow(tabId, evt) {
    const prevTabId = document.querySelector('.tab-content.active')?.id;
    document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.tab-menu-item').forEach(el => {
        el.classList.remove('active');
        el.removeAttribute('aria-current');
    });

    document.getElementById(tabId).classList.add('active');
    // Was reading the deprecated global `event`, which is undefined in strict
    // mode and on non-Chromium engines. Fall back to matching by tab id.
    const trigger = (evt && evt.currentTarget)
        || document.querySelector(`.tab-menu-item[data-tab="${tabId}"]`);
    if (trigger) {
        trigger.classList.add('active');
        trigger.setAttribute('aria-current', 'page');
    }

    if (tabId === 'tab-log') {
        startLogAutoRefresh();
    } else {
        stopLogAutoRefresh();
    }

    // The latency monitor lives exactly as long as its tab is open: started
    // on entry, stopped on exit (re-clicking the current tab changes nothing).
    if (tabId === 'tab-latency') {
        if (prevTabId !== 'tab-latency') startLatencyMonitor();
        syncIpHunterState();
    } else if (prevTabId === 'tab-latency') {
        stopLatencyMonitor();
    }

    // The traffic monitor polls only while its tab is open. In root mode the iptables
    // counters keep running in the kernel in between; only the polling stops.
    if (tabId === 'tab-traffic') {
        if (prevTabId !== 'tab-traffic') startTrafficMonitor();
    } else if (prevTabId === 'tab-traffic') {
        stopTrafficPolling();
    }

    if (tabId === 'tab-routing') {
        renderRoutingRules();
    }

    if (tabId === 'tab-settings' && document.getElementById('set-exposesocks')?.checked) {
        refreshExposeSocksInfo();
    }

    // Interfaces come and go (Wi-Fi off, hotspot on), so re-list them each
    // time the Network tab is opened.
    if (tabId === 'tab-network' && prevTabId !== 'tab-network') {
        refreshUpstreamIfaceOptions(document.getElementById('set-upstreamiface')?.value,
            () => markTabClean('tab-network'));
    }
    if (prevTabId !== tabId && TAB_UNSAVED_GUARDS[tabId]) markTabClean(tabId);

    if (tabId === 'tab-hosts') {
        onHostsTabOpened();
    }

    if (tabId === 'tab-exclude') {
        onExcludeTabOpened();
    }

    if (tabId === 'tab-access') {
        renderAccessTab();
    }

    if (tabId === 'tab-about') {
        onAboutTabOpened();
    }
}

// ===== About tab =====
// Static content lives in index.html; URLs live in ABOUT_LINKS (vars.js).
// One-shot setup on first open: fill in the hrefs (hiding any row whose URL
// is empty, e.g. the Telegram group until its link is set) and read the
// module version from module.prop.
let _aboutInited = false;

function onAboutTabOpened() {
    if (!_donorsLoaded) loadDonors();      // tried again on the next visit until it succeeds
    if (_aboutInited) return;
    _aboutInited = true;

    document.getElementById('donate-bank-name').textContent = DONATE_BANK.bank;
    document.getElementById('donate-bank-account').textContent = DONATE_BANK.account;
    document.getElementById('donate-bank-holder').textContent = DONATE_BANK.holder;

    document.querySelectorAll('[data-about-link]').forEach(el => {
        const url = ABOUT_LINKS[el.dataset.aboutLink];
        if (!/^https?:\/\/\S+$/i.test(url || '')) {
            el.hidden = true;
            return;
        }
        el.href = url;
    });

    execShell(`grep -m1 '^version=' ${shQuote(MODDIR + '/module.prop')} | cut -d= -f2-`, (out) => {
        const version = (out || '').trim();
        if (!version || version === 'ERROR') return;
        document.getElementById('about-version').textContent = version;
        document.getElementById('about-version-row').hidden = false;
    });
}

function copyDonateAccount() {
    navigator.clipboard.writeText(DONATE_BANK.account)
        .then(() => showToast(t('about_donate_copied'), 'success'))
        .catch(() => showToast(t('about_donate_copy_failed'), 'error'));
}

let _donorsLoaded = false;
let _donorsLoading = false;

// Returns [{ name, amount, link }] in file order, or null when the body is not a donor list.
function parseDonors(body) {
    let data;
    try { data = JSON.parse(body); } catch (e) { return null; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return Object.entries(data).map(([name, value]) => {
        const info = value && typeof value === 'object' ? value : { donated: value };
        return {
            name,
            amount: typeof info.donated === 'string' ? info.donated : '',
            link: typeof info.link === 'string' && /^https?:\/\/[^\s'"]+$/i.test(info.link) ? info.link : ''
        };
    });
}

// The list is downloaded text: it only ever reaches the page through textContent and a checked href.
function renderDonors(donors) {
    const list = document.getElementById('donor-list');
    list.textContent = '';
    donors.forEach(donor => {
        const row = document.createElement(donor.link ? 'a' : 'div');
        row.className = 'about-donor';
        if (donor.link) {
            row.href = donor.link;
            row.addEventListener('click', (e) => openExternalLink(e, row));
        }
        const name = document.createElement('span');
        name.className = 'about-donor-name';
        name.textContent = donor.name;
        const amount = document.createElement('span');
        amount.className = 'about-donor-amount';
        amount.textContent = donor.amount;
        row.appendChild(name);
        row.appendChild(amount);
        list.appendChild(row);
    });
}

async function loadDonors() {
    if (_donorsLoading) return;
    _donorsLoading = true;
    const status = document.getElementById('donor-status');
    const retry = document.getElementById('donor-retry');
    const say = (key) => {
        status.hidden = !key;
        if (!key) return;
        status.setAttribute('data-i18n', key);     // follows a language change
        status.textContent = t(key);
    };
    retry.hidden = true;
    say('about_donors_loading');
    try {
        const r = await httpRequest({ url: DONATION_LIST_URL, socks: await _socksIfRunning(), maxBytes: 1024 * 1024 });
        const donors = r.ok ? parseDonors(r.body) : null;
        if (!donors) {
            say('about_donors_failed');
            retry.hidden = false;
            return;
        }
        renderDonors(donors);
        say(donors.length ? '' : 'about_donors_empty');
        _donorsLoaded = true;
    } finally {
        _donorsLoading = false;
    }
}

// WebUI WebViews don't reliably hand target=_blank links to a browser, so go
// through the root shell (we already have one) and only fall back to
// window.open if that doesn't report success. Only http(s) URLs pass.
function openExternalLink(event, el) {
    event.preventDefault();
    const url = el.getAttribute('href') || '';
    if (!/^https?:\/\/[^\s'"]+$/i.test(url)) return;
    execShell(
        `am start --user 0 -a android.intent.action.VIEW -d ${shQuote(url)} >/dev/null 2>&1 && echo ok`,
        (out) => {
            if (out !== 'ok') window.open(url, '_blank', 'noopener');
        }
    );
}

// ----- Traffic Settings: Expose SOCKS5 port to LAN -----

// Returns a usable port (1024-65535); anything else falls back to the default.
function sanitizeExposeSocksPort(v) {
    const n = parseInt(v, 10);
    return (Number.isInteger(n) && n >= EXPOSE_SOCKS_PORT_MIN && n <= EXPOSE_SOCKS_PORT_MAX) ? n : 10808;
}

// Copies the form into advSettings. Returns false (after a toast) when the option is on
// and the port or the credentials are invalid, so the caller can abort the save.
function readExposeSocksForm() {
    const on = document.getElementById('set-exposesocks').checked;
    const auth = document.getElementById('set-exposesocks-auth').checked;
    const portRaw = document.getElementById('set-exposesocks-port').value.trim();
    const portNum = Number(portRaw);
    const user = document.getElementById('set-exposesocks-user').value.trim();
    const pass = document.getElementById('set-exposesocks-pass').value;

    if (on) {
        if (!/^\d+$/.test(portRaw) || portNum < EXPOSE_SOCKS_PORT_MIN || portNum > EXPOSE_SOCKS_PORT_MAX) {
            showToast(t('toast_exposesocks_port_invalid'), 'error');
            return false;
        }
        if (auth && (!user || !pass)) {
            showToast(t('toast_exposesocks_auth_empty'), 'error');
            return false;
        }
    }
    advSettings.exposeSocks = on;
    advSettings.exposeSocksPort = sanitizeExposeSocksPort(portRaw);
    advSettings.exposeSocksAuth = auth;
    advSettings.exposeSocksUser = user;
    advSettings.exposeSocksPass = pass;
    return true;
}

function updateExposeSocksVisibility() {
    const on = document.getElementById('set-exposesocks').checked;
    const auth = document.getElementById('set-exposesocks-auth').checked;
    document.getElementById('exposesocks-sub-fields').style.display = on ? 'block' : 'none';
    document.getElementById('exposesocks-auth-fields').style.display = (on && auth) ? 'block' : 'none';
    if (on) refreshExposeSocksInfo();
}

// ----- Local addresses of this device (hotspot / Wi-Fi / USB tethering ...) -----

// Interfaces whose addresses never help a LAN client: loopback and Xray's own tun.
const LOCAL_ADDR_SKIP_IFACE_RE = /^(lo|xraytun\d*|tun\d*)$/i;
let _localAddrCache = [];

// Parses `ip -o addr show`:  "12: ap0    inet 192.168.43.1/24 brd ... scope global ap0\"
function parseLocalAddrs(raw) {
    const out = [];
    const seen = new Set();
    String(raw || '').split('\n').forEach(line => {
        const m = line.match(/^\d+:\s+([^\s:@]+)\S*\s+(inet6?)\s+([0-9a-fA-F.:]+)\/\d+.*?\bscope\s+(\w+)/);
        if (!m) return;
        const [, iface, fam, addr, scope] = m;
        if (LOCAL_ADDR_SKIP_IFACE_RE.test(iface)) return;
        if (scope === 'host' || scope === 'link') return;      // loopback, fe80::
        if (seen.has(addr)) return;
        seen.add(addr);
        out.push({ iface, addr, v6: fam === 'inet6' });
    });
    return out;
}

// Every non-loopback, non-link-local address on the device except the tun interface.
// The APK bridge answers directly (works without root); the module WebUI falls back to `ip`.
function getLocalAddresses() {
    return new Promise(resolve => {
        try {
            if (typeof ksu === 'object' && typeof ksu.localAddresses === 'function') {
                const arr = JSON.parse(ksu.localAddresses() || '[]');
                resolve(arr.filter(x => x && x.addr && !LOCAL_ADDR_SKIP_IFACE_RE.test(x.iface || ''))
                           .map(x => ({ iface: x.iface || '', addr: x.addr, v6: x.addr.indexOf(':') >= 0 })));
                return;
            }
        } catch (e) { /* fall through to the shell */ }
        execShell('ip -o addr show 2>/dev/null', (out) => resolve(parseLocalAddrs(out)));
    });
}

// Adds `gateway.local` -> all local addresses to dns.hosts of a generated config, so a
// client that uses this device as its DNS (hotspot) resolves it to an address it can reach.
// A user / built-in entry with the same name wins; nothing is added when no address is found.
async function injectGatewayLocalHosts(configStr) {
    try {
        const addrs = await getLocalAddresses();
        _localAddrCache = addrs;
        if (!addrs.length) return configStr;
        const cfg = JSON.parse(configStr);
        if (!cfg.dns || typeof cfg.dns !== 'object') return configStr;
        const hosts = (cfg.dns.hosts && typeof cfg.dns.hosts === 'object') ? cfg.dns.hosts : {};
        if (Object.prototype.hasOwnProperty.call(hosts, GATEWAY_LOCAL_HOST)) return configStr;
        hosts[GATEWAY_LOCAL_HOST] = addrs.map(a => a.addr);
        cfg.dns.hosts = hosts;
        return JSON.stringify(cfg);
    } catch (e) {
        console.warn('[gateway.local] inject failed, config left unchanged', e);
        return configStr;
    }
}

// Adds `localdns` and `dns-gateway.local` -> the DNS servers of the device's current network (the same list the
// system-resolver feature uses) to dns.hosts of a generated config. A user / built-in entry with
// the same name wins. When the device reports no usable server the names get
// LOCAL_DNS_NO_RESOLVER_HOSTS (["0.0.0.0", "::"]) instead of being left undefined.
async function injectLocalDnsHost(configStr) {
    try {
        const found = _getSystemDnsServers();
        const servers = found.length ? found : LOCAL_DNS_NO_RESOLVER_HOSTS.slice();
        const cfg = JSON.parse(configStr);
        if (!cfg.dns || typeof cfg.dns !== 'object') return configStr;
        const hosts = (cfg.dns.hosts && typeof cfg.dns.hosts === 'object') ? cfg.dns.hosts : {};
        let added = 0;
        [LOCAL_DNS_HOST, LOCAL_DNS_HOST_DOTTED].forEach(name => {
            if (Object.prototype.hasOwnProperty.call(hosts, name)) return;   // user entry wins
            hosts[name] = servers.slice();
            added++;
        });
        if (!added) return configStr;
        cfg.dns.hosts = hosts;
        return JSON.stringify(cfg);
    } catch (e) {
        console.warn('[localdns] inject failed, config left unchanged', e);
        return configStr;
    }
}

// Connection info under the toggle: gateway.local first, then each local address. Rows copy
// to the clipboard when tapped. Addresses are re-read each time the tab / toggle is touched.
async function refreshExposeSocksInfo() {
    _localAddrCache = await getLocalAddresses();
    updateExposeSocksInfo();
}

function updateExposeSocksInfo() {
    const box = document.getElementById('exposesocks-conn-info');
    if (!box) return;
    const portRaw = document.getElementById('set-exposesocks-port').value.trim();
    const n = Number(portRaw);
    const port = (/^\d+$/.test(portRaw) && n >= EXPOSE_SOCKS_PORT_MIN && n <= EXPOSE_SOCKS_PORT_MAX) ? String(n) : 'xxxxx';
    box.textContent = '';
    const addRow = (text, title) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'exposesocks-conn-row';
        b.textContent = text;
        if (title) b.title = title;
        b.onclick = () => {
            navigator.clipboard.writeText(text).then(
                () => showToast(t('toast_exposesocks_copied'), 'success'),
                () => showToast(t('toast_log_copy_fail'), 'error')
            );
        };
        box.appendChild(b);
    };
    if (!_localAddrCache.length) {
        const p = document.createElement('p');
        p.className = 'lan-bypass-desc';
        p.textContent = t('desc_exposesocks_noaddr');
        box.appendChild(p);
        return;
    }
    addRow(`${GATEWAY_LOCAL_HOST}:${port}`);
    _localAddrCache.forEach(a => addRow(a.v6 ? `[${a.addr}]:${port}` : `${a.addr}:${port}`, a.iface));
}

function toggleSubSettingField(triggerId, subPanelId) {
    const isChecked = document.getElementById(triggerId).checked;
    document.getElementById(subPanelId).style.display = isChecked ? 'block' : 'none';
}

function updateDnsGroupVisibility() {
    const localDnsOn = document.getElementById('set-localdns').checked;
    const hijackDnsOn = document.getElementById('set-hijackdns').checked;
    const dnsViaProxyOn = document.getElementById('set-dnsviaproxy').checked;
    const dnsLeakWarn = document.getElementById('dns-leak-warning');
    if (dnsLeakWarn) dnsLeakWarn.style.display = (localDnsOn && (!hijackDnsOn || !dnsViaProxyOn)) ? '' : 'none';

    const subFields = document.getElementById('dns-sub-fields');
    subFields.style.display = localDnsOn ? '' : 'none';

    // Fake DNS depends on Local DNS and needs Hijack DNS enabled to take effect
    const fakeDnsRow = document.getElementById('dns-row-fakedns-local');
    const fakeDnsHijackHint = document.getElementById('fakedns-hijack-hint');
    if (localDnsOn && hijackDnsOn) {
        fakeDnsRow.classList.remove('setting-row-disabled');
        document.getElementById('set-fakedns-local').disabled = false;
        if (fakeDnsHijackHint) fakeDnsHijackHint.style.display = 'none';
    } else {
        fakeDnsRow.classList.add('setting-row-disabled');
        document.getElementById('set-fakedns-local').disabled = true;
        if (localDnsOn && !hijackDnsOn && fakeDnsHijackHint) {
            fakeDnsHijackHint.style.display = '';
        } else if (fakeDnsHijackHint) {
            fakeDnsHijackHint.style.display = 'none';
        }
    }
}

// ===== DNS servers modal =====
// Three editable lists (Direct DNS, domains answered by Direct DNS, Proxy DNS)
// kept on advSettings as comma-separated strings: directDns,
// directDnsDomains, foreignDns. The modal works on a draft; the check button
// commits it to advSettings, and "Save & apply" on the Traffic tab persists it.

// Settings saved by older versions had one `domesticDns` string and no
// domain list. Converts once; the old key is dropped on the next save.
function migrateDnsSettings() {
    if (typeof advSettings.directDns !== 'string') {
        advSettings.directDns = typeof advSettings.domesticDns === 'string'
            ? advSettings.domesticDns : "quic+local://223.5.5.5";
    }
    delete advSettings.domesticDns;
    if (typeof advSettings.directDnsDomains !== 'string') {
        advSettings.directDnsDomains = DEFAULT_DIRECT_DNS_DOMAINS;
    }
    if (typeof advSettings.foreignDns !== 'string') {
        advSettings.foreignDns = DEFAULT_FOREIGN_DNS;
    }
    // Settings saved by older versions have no outbound DNS: default localdns.
    if (typeof advSettings.dnsOutboundDomain !== 'string' || !advSettings.dnsOutboundDomain.trim()) {
        advSettings.dnsOutboundDomain = LOCAL_DNS_HOST + ", " + DEFAULT_FOREIGN_DNS;
    }
    // Saved before the built-in sets existed: untouched lists are the Chinese set, anything else is Custom.
    if (typeof advSettings.dnsPreset !== 'string') {
        const chinese = DNS_PRESETS.chinese;
        const sameLists = ['directDns', 'directDnsDomains', 'foreignDns']
            .every(k => advSettings[k] === chinese[k]);
        const sameOutbound = advSettings.dnsOutboundDomain === chinese.dnsOutboundDomain
            || (advSettings.dnsSystemResolveOutbound !== false
                && advSettings.dnsOutboundDomain === LOCAL_DNS_HOST + ", " + DEFAULT_FOREIGN_DNS);
        advSettings.dnsPreset = sameLists && sameOutbound ? 'chinese' : 'custom';
    }
}

// Follows the (not yet saved) selector: Configure is for Custom only.
function syncDnsPreset() {
    const custom = document.getElementById('set-dns-preset').value === 'custom';
    document.getElementById('btn-dns-configure').style.display = custom ? '' : 'none';
    updateDnsSummary();
}

const DNS_LIST_DEFS = [
    { key: 'direct',  field: 'directDns',        title: 'dns_card_direct',  desc: 'dns_card_direct_desc',  ph: 'quic+local://223.5.5.5' },
    { key: 'domains', field: 'directDnsDomains', title: 'dns_card_domains', desc: 'dns_card_domains_desc', ph: 'geosite:cn' },
    { key: 'proxy',   field: 'foreignDns',       title: 'dns_card_proxy',   desc: 'dns_card_proxy_desc',   ph: 'https://8.8.8.8/dns-query' },
    // Servers tagged purpose:["outbound"] in the generated config (see helper.js): used only to resolve the
    // address an outbound dials. `localdns` = the device's own resolver.
    { key: 'outbound', field: 'dnsOutboundDomain', title: 'dns_card_outbound', desc: 'dns_card_outbound_desc', ph: 'localdns' },
];

const _DNS_SVG = (inner) => '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
const DNS_ICON_EDIT = _DNS_SVG('<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>');
const DNS_ICON_CHECK = _DNS_SVG('<polyline points="20 6 9 17 4 12"/>');
const DNS_ICON_PLUS = _DNS_SVG('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>');
const DNS_ICON_DELETE = _DNS_SVG('<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>');

let dnsDraft = null;   // { direct: [], domains: [], proxy: [] } while the modal is open
let dnsCards = {};     // key -> { textarea, bulk, renderList }

// Splits typed/pasted text into clean, de-duplicated entries. DNS addresses
// and domain rules never contain spaces or commas, so both are separators.
function parseDnsEntries(str) {
    return [...new Set(String(str || '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
}

function updateDnsSummary() {
    const el = document.getElementById('dns-servers-summary');
    if (!el) return;
    const select = document.getElementById('set-dns-preset');
    const s = applyDnsPreset(Object.assign({}, advSettings, { dnsPreset: select ? select.value : advSettings.dnsPreset }));
    const auto = select && select.value === 'auto';
    el.textContent = (auto ? t(`dns_preset_${resolveDnsPresetName('auto')}`) + ' · ' : '') + t('dns_summary', {
        direct: parseDnsEntries(s.directDns).length,
        domains: parseDnsEntries(s.directDnsDomains).length,
        proxy: parseDnsEntries(s.foreignDns).length,
        outbound: parseDnsEntries(s.dnsOutboundDomain).length
    });
}

function _dnsEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}

function _dnsIconBtn(svg, title, onClick, extraCls) {
    const b = _dnsEl('button', 'dns-icon-btn' + (extraCls ? ' ' + extraCls : ''));
    b.type = 'button';
    b.title = title;
    b.innerHTML = svg;   // constant SVG markup only, never user data
    b.onclick = onClick;
    return b;
}

function openDnsModal() {
    migrateDnsSettings();
    dnsDraft = {};
    DNS_LIST_DEFS.forEach(d => { dnsDraft[d.key] = parseDnsEntries(advSettings[d.field]); });
    dnsCards = {};
    const body = document.getElementById('dns-modal-body');
    body.innerHTML = '';
    DNS_LIST_DEFS.forEach(d => body.appendChild(_buildDnsCard(d)));
    document.getElementById('dns-modal').style.display = 'block';
}

function closeDnsModal() {
    document.getElementById('dns-modal').style.display = 'none';
    dnsDraft = null;
    dnsCards = {};
}

function saveDnsModal() {
    if (!dnsDraft) return;
    DNS_LIST_DEFS.forEach(d => {
        const c = dnsCards[d.key];
        if (c && c.bulk) dnsDraft[d.key] = parseDnsEntries(c.textarea.value);
        advSettings[d.field] = dnsDraft[d.key].join(', ');
    });
    if (!advSettings.dnsOutboundDomain.trim()) advSettings.dnsOutboundDomain = LOCAL_DNS_HOST + ", " + DEFAULT_FOREIGN_DNS;
    updateDnsSummary();
    closeDnsModal();
    showToast(t('toast_dns_staged'), 'success');
}

function _buildDnsCard(def) {
    const card = _dnsEl('div', 'dns-card');
    const state = { textarea: null, bulk: false, renderList: null };
    dnsCards[def.key] = state;

    // Header: title + "edit all as text" toggle
    const head = _dnsEl('div', 'dns-card-head');
    const titleWrap = _dnsEl('div', 'dns-card-titlewrap');
    titleWrap.appendChild(_dnsEl('div', 'dns-card-title', t(def.title)));
    titleWrap.appendChild(_dnsEl('div', 'dns-card-desc', t(def.desc)));
    head.appendChild(titleWrap);
    card.appendChild(head);

    // Add row
    const addRow = _dnsEl('div', 'dns-add-row');
    const addInput = _dnsEl('input', 'dns-add-input');
    addInput.type = 'text';
    addInput.placeholder = def.ph;
    addInput.autocapitalize = 'off';
    addInput.autocomplete = 'off';
    addInput.spellcheck = false;
    const doAdd = () => {
        const toAdd = parseDnsEntries(addInput.value);
        if (!toAdd.length) return;
        dnsDraft[def.key] = [...new Set([...dnsDraft[def.key], ...toAdd])];
        addInput.value = '';
        state.renderList();
    };
    addInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } });
    addRow.appendChild(addInput);
    addRow.appendChild(_dnsIconBtn(DNS_ICON_PLUS, t('dns_btn_add'), doAdd));
    card.appendChild(addRow);

    // List
    const list = _dnsEl('div', 'dns-list');
    card.appendChild(list);

    // Bulk (text) editor, hidden until the header icon is pressed
    const textarea = _dnsEl('textarea', 'dns-bulk');
    textarea.placeholder = t('dns_bulk_ph');
    textarea.spellcheck = false;
    textarea.style.display = 'none';
    state.textarea = textarea;
    card.appendChild(textarea);

    const bulkBtn = _dnsIconBtn(DNS_ICON_EDIT, t('dns_btn_edit_all'), () => {
        if (!state.bulk) {
            state.bulk = true;
            textarea.value = dnsDraft[def.key].join('\n');
            addRow.style.display = 'none';
            list.style.display = 'none';
            textarea.style.display = '';
            bulkBtn.innerHTML = DNS_ICON_CHECK;
            bulkBtn.title = t('dns_btn_done');
            textarea.focus();
        } else {
            state.bulk = false;
            dnsDraft[def.key] = parseDnsEntries(textarea.value);
            textarea.style.display = 'none';
            addRow.style.display = '';
            list.style.display = '';
            bulkBtn.innerHTML = DNS_ICON_EDIT;
            bulkBtn.title = t('dns_btn_edit_all');
            state.renderList();
        }
    });
    head.appendChild(bulkBtn);

    state.renderList = () => {
        list.innerHTML = '';
        const items = dnsDraft[def.key];
        if (!items.length) {
            list.appendChild(_dnsEl('div', 'dns-empty',
                def.key === 'domains' ? t('hint_dns_domains_empty') : t('dns_list_empty')));
            return;
        }
        items.forEach((value, idx) => list.appendChild(_buildDnsItem(def, value, idx, state)));
    };
    state.renderList();
    return card;
}

function _buildDnsItem(def, value, idx, state) {
    const row = _dnsEl('div', 'dns-item');
    const text = _dnsEl('div', 'dns-item-text', value);
    row.appendChild(text);

    let editing = false;
    let input = null;
    const editBtn = _dnsIconBtn(DNS_ICON_EDIT, t('dns_btn_edit_item'), () => {
        if (!editing) {
            editing = true;
            input = _dnsEl('input', 'dns-item-input');
            input.type = 'text';
            input.value = value;
            input.autocapitalize = 'off';
            input.spellcheck = false;
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); editBtn.click(); }
                else if (e.key === 'Escape') { state.renderList(); }
            });
            row.replaceChild(input, text);
            editBtn.innerHTML = DNS_ICON_CHECK;
            input.focus();
            input.select();
        } else {
            const parts = parseDnsEntries(input.value);
            if (parts.length) {
                const next = dnsDraft[def.key].slice();
                next.splice(idx, 1, ...parts);
                dnsDraft[def.key] = [...new Set(next)];
            }
            state.renderList();
        }
    });
    const delBtn = _dnsIconBtn(DNS_ICON_DELETE, t('btn_delete'), () => {
        dnsDraft[def.key] = dnsDraft[def.key].filter((_, i) => i !== idx);
        state.renderList();
    }, 'btn-delete-item');
    row.appendChild(editBtn);
    row.appendChild(delBtn);
    return row;
}

// Grey out DNS engine options that have no effect given the others:
// serveStale needs the cache, its TTL needs serveStale, and
// disableFallbackIfMatch is moot once fallback is fully disabled.
function syncDnsEngineOptions() {
    const on = id => { const e = document.getElementById(id); return !!(e && e.checked); };
    const setDisabled = (rowId, inputId, disabled) => {
        const row = document.getElementById(rowId);
        const inp = document.getElementById(inputId);
        if (row) row.classList.toggle('setting-row-disabled', disabled);
        if (inp) inp.disabled = disabled;
    };
    const noCache = on('set-dns-disablecache');
    const noStale = noCache || !on('set-dns-servestale');
    setDisabled('row-dns-servestale', 'set-dns-servestale', noCache);
    setDisabled('row-dns-servettl', 'set-dns-servettl', noStale);
    setDisabled('row-dns-disablefallbackifmatch', 'set-dns-disablefallbackifmatch', on('set-dns-disablefallback'));
}

function syncQueryStrategyHint() {
    const select = document.getElementById('set-query-strategy');
    const hint = document.getElementById('query-strategy-hint');
    if (!select || !hint) return;
    const key = DNS_QUERY_STRATEGY_HINT_KEYS[select.value] || DNS_QUERY_STRATEGY_HINT_KEYS.UseIPv4;
    hint.setAttribute('data-i18n', key); // so a language switch re-translates it
    hint.innerHTML = t(key);
}

function bindSettingsToFormView() {
    migrateDnsSettings();
    currentLang = resolveLanguage();
    applyI18n();

    document.getElementById('set-loglevel').value = advSettings.loglevel || "none";
    document.getElementById('set-sniffing').checked = advSettings.sniffing;
    document.getElementById('set-routeonly').checked = advSettings.routeOnly;
    document.getElementById('set-enableipv6').checked = advSettings.enableIPv6;
    document.getElementById('set-enableipv6ula').checked = advSettings.enableIPv6ULA === true;
    toggleSubSettingField('set-enableipv6', 'enableipv6ula-sub-fields');
    // Migrate the legacy boolean `preferIpv6` into `queryStrategy` once.
    advSettings.queryStrategy = resolveDnsQueryStrategy(advSettings);
    delete advSettings.preferIpv6;
    document.getElementById('set-query-strategy').value = advSettings.queryStrategy;
    syncQueryStrategyHint();
    // `x || true` is always true — the checkbox could never render unchecked
    // even though the value was being persisted correctly.
    document.getElementById('set-dnsviaproxy').checked = advSettings.dnsViaProxy !== false;
    // Default ON: settings saved by older versions have no value.
    document.getElementById('set-hijackdns').checked = advSettings.hijackDns !== false;

    // DNS engine options
    document.getElementById('set-dns-disablecache').checked = advSettings.dnsDisableCache === true;
    document.getElementById('set-dns-servestale').checked = advSettings.dnsServeStale === true;
    document.getElementById('set-dns-servettl').value = Math.max(0, parseInt(advSettings.dnsServeExpiredTTL, 10) || 0);
    document.getElementById('set-dns-disablefallback').checked = advSettings.dnsDisableFallback === true;
    document.getElementById('set-dns-disablefallbackifmatch').checked = advSettings.dnsDisableFallbackIfMatch === true;
    // Default ON: settings saved by older versions have no value.
    document.getElementById('set-dns-parallel').checked = advSettings.dnsParallelQuery !== false;
    document.getElementById('set-dns-systemhosts').checked = advSettings.dnsUseSystemHosts === true;
    // Default ON: settings saved by older versions have no value.
    document.getElementById('set-dns-sysresolve').checked = advSettings.dnsSystemResolveOutbound !== false;
    syncDnsEngineOptions();

    // DNS group
    document.getElementById('set-localdns').checked = advSettings.localDns || false;
    document.getElementById('set-fakedns-local').checked = advSettings.fakeDnsLocal || false;
    document.getElementById('set-dns-preset').value =
        advSettings.dnsPreset === 'auto' || Object.prototype.hasOwnProperty.call(DNS_PRESETS, advSettings.dnsPreset)
            ? advSettings.dnsPreset : 'custom';
    syncDnsPreset();
    updateDnsGroupVisibility();
    
    document.getElementById('set-mux').checked = advSettings.mux;
    document.getElementById('set-mux-connections').value = advSettings.mux_connections;
    toggleSubSettingField('set-mux', 'mux-sub-fields');

    document.getElementById('set-auto-spoof').checked = !!advSettings.auto_spoof_sni;
    document.getElementById('set-fragment').checked = advSettings.fragment;
    document.getElementById('set-fragment-packets').value = advSettings.fragment_packets || "tlshello";
    document.getElementById('set-fragment-length').value = advSettings.fragment_length || "50-100";
    document.getElementById('set-fragment-interval').value = advSettings.fragment_interval || "10-20";
    document.getElementById('set-fragment-maxsplit').value = advSettings.fragment_maxsplit || "";
    toggleSubSettingField('set-fragment', 'fragment-sub-fields');
    document.getElementById('set-tcpfastopen').checked = !!advSettings.tcpFastOpen;

    document.getElementById('set-mtu').value = advSettings.mtu || 1350;

    // Expose SOCKS5 port to LAN
    document.getElementById('set-exposesocks').checked = advSettings.exposeSocks === true;
    document.getElementById('set-exposesocks-port').value = sanitizeExposeSocksPort(advSettings.exposeSocksPort);
    document.getElementById('set-exposesocks-auth').checked = advSettings.exposeSocksAuth === true;
    document.getElementById('set-exposesocks-user').value = advSettings.exposeSocksUser || "";
    document.getElementById('set-exposesocks-pass').value = advSettings.exposeSocksPass || "";
    updateExposeSocksVisibility();

    document.getElementById('set-networkmode').value = advSettings.networkMode ?? 0;
    refreshUpstreamIfaceOptions(advSettings.upstreamIface);
    document.getElementById('set-allowtether').checked = advSettings.allowTether !== false;
    updateTetherOffloadWarning();
    document.getElementById('set-rootengine').value =
        (advSettings.rootEngine === 'bpf2socks' || advSettings.rootEngine === 'tproxy')
            ? advSettings.rootEngine : 'tun';
    document.getElementById('set-bypassvpn').checked = advSettings.bypassVpnService !== false;
    migrateLanBypassSetting();
    renderLanBypassList();

    // null/missing: never had rules. An empty array is the user's choice and stays.
    if (advSettings.routingRules == null) advSettings.routingRules = buildRoutingPreset('auto');
    else if (!Array.isArray(advSettings.routingRules)) advSettings.routingRules = [];
    renderRoutingRules();
    syncDomainStrategyForm();

    syncBypassIfaceState();
    bindProModeToFormView();
    markTabClean('tab-settings');
    markTabClean('tab-network');
}

function saveAdvancedSettingsForm(isLangOnly = false) {
    // Validate the Expose SOCKS5 fields first: a bad port or empty credentials must not
    // be saved (and must not silently drop the listener). Skipped for the language-only
    // save, which only persists what is already in memory.
    if (!isLangOnly && !readExposeSocksForm()) return false;
    advSettings.loglevel = document.getElementById('set-loglevel').value;
    advSettings.sniffing = document.getElementById('set-sniffing').checked;
    advSettings.routeOnly = document.getElementById('set-routeonly').checked;
    {
        const qs = document.getElementById('set-query-strategy').value;
        advSettings.queryStrategy = DNS_QUERY_STRATEGIES.includes(qs) ? qs : "UseIPv4";
        delete advSettings.preferIpv6;
    }
    advSettings.dnsViaProxy = document.getElementById('set-dnsviaproxy').checked;
    advSettings.hijackDns = document.getElementById('set-hijackdns').checked;

    // DNS engine options
    advSettings.dnsDisableCache = document.getElementById('set-dns-disablecache').checked;
    advSettings.dnsServeStale = document.getElementById('set-dns-servestale').checked;
    advSettings.dnsServeExpiredTTL = Math.max(0, parseInt(document.getElementById('set-dns-servettl').value, 10) || 0);
    advSettings.dnsDisableFallback = document.getElementById('set-dns-disablefallback').checked;
    advSettings.dnsDisableFallbackIfMatch = document.getElementById('set-dns-disablefallbackifmatch').checked;
    advSettings.dnsParallelQuery = document.getElementById('set-dns-parallel').checked;
    advSettings.dnsUseSystemHosts = document.getElementById('set-dns-systemhosts').checked;
    advSettings.dnsSystemResolveOutbound = document.getElementById('set-dns-sysresolve').checked;

    // DNS group
    advSettings.localDns = document.getElementById('set-localdns').checked;
    advSettings.fakeDnsLocal = document.getElementById('set-fakedns-local').checked;
    advSettings.dnsPreset = document.getElementById('set-dns-preset').value;
    delete advSettings.vpnDns; // removed setting: drop leftovers from older saved configs
    // The three DNS lists are edited in the DNS servers modal (saveDnsModal)
    // and already live on advSettings.

    advSettings.mux = document.getElementById('set-mux').checked;
    advSettings.mux_connections = parseInt(document.getElementById('set-mux-connections').value) || 8;

    advSettings.auto_spoof_sni = document.getElementById('set-auto-spoof').checked;
    advSettings.fragment = document.getElementById('set-fragment').checked;
    advSettings.fragment_packets = document.getElementById('set-fragment-packets').value;
    advSettings.fragment_length = document.getElementById('set-fragment-length').value || "50-100";
    advSettings.fragment_interval = document.getElementById('set-fragment-interval').value || "10-20";
    advSettings.fragment_maxsplit = document.getElementById('set-fragment-maxsplit').value.trim();
    advSettings.tcpFastOpen = document.getElementById('set-tcpfastopen').checked;

    { const m = parseInt(document.getElementById('set-mtu').value, 10); advSettings.mtu = (m >= 1280 && m <= 9000) ? m : 1350; }

    // advSettings.lang is only written by changeLanguage() (explicit choice);
    // persisting currentLang here would turn auto-detection into a fixed choice.

    writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)), () => {
        if (isLangOnly) return;
        showToast(t('toast_settings_saved'), "success");
        // Nothing on this form is read by apply_routing_rules, so the
        // default soft reload is enough: swap the xray process, leave the
        // iptables/policy routing rules as they are. The OS-level switches
        // (apply-on mode, IPv6, tether, bypass interfaces) live on the
        // Network tab and are saved by saveNetworkSettingsForm() below.
        applyActiveConfig();
    });
    if (!isLangOnly) markTabClean('tab-settings');
    return true;
}

// Traffic Settings tab: restore every field it owns (TRAFFIC_SETTING_KEYS in
// vars.js) to its default, then save and apply like the Save button does.
// Other tabs' settings are left alone.
async function resetTrafficSettings() {
    const ok = await showConfirm(t('confirm_reset_traffic'));
    if (!ok) return;
    TRAFFIC_SETTING_KEYS.forEach(k => { advSettings[k] = TRAFFIC_SETTINGS_DEFAULTS[k]; });
    delete advSettings.preferIpv6;
    bindSettingsToFormView();
    saveAdvancedSettingsForm();
}

// Network tab: the switches apply_routing_rules reads directly (apply-on
// mode, IPv6, tether, LAN, bypass interfaces). Unlike a node switch or an Xray-level
// routing-rule edit, changing them requires the iptables rules to be torn
// down and rebuilt, so this always forces the full restart.
// Only touches its own fields on advSettings; everything else already lives
// in memory from the last load/save of the Traffic form.
function saveNetworkSettingsForm() {
    advSettings.networkMode = parseInt(document.getElementById('set-networkmode').value) || 0;
    advSettings.upstreamIface = sanitizeUpstreamIface(document.getElementById('set-upstreamiface').value);
    advSettings.enableIPv6 = document.getElementById('set-enableipv6').checked;
    advSettings.enableIPv6ULA = document.getElementById('set-enableipv6ula').checked;
    advSettings.allowTether = document.getElementById('set-allowtether').checked;
    {
        const re = document.getElementById('set-rootengine').value;
        advSettings.rootEngine = (re === 'bpf2socks' || re === 'tproxy') ? re : 'tun';
    }
    advSettings.bypassVpnService = document.getElementById('set-bypassvpn').checked;
    advSettings.lanProxyCidrs = collectLanProxyCidrs();
    delete advSettings.includeLan;

    writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)), () => {
        applyBypassIfaceForm(() => {
            showToast(t('toast_settings_saved'), "success");
            applyActiveConfig({ force: true, onlyIfRunning: true });
        });
    });
    markTabClean('tab-network');
    return true;
}

// ===== Upstream network interface =====
// advSettings.upstreamIface: "auto" (default) or an interface name. Read by
// the native service (iface.c), which always pins Xray's own egress
// (ip rule uidrange <xray uid> lookup <table>) to the physical network
// ("auto") or to that interface's routing table. IFNAMSIZ is 16 incl. NUL,
// so a name is at most 15 chars; the charset matches the native check.
// "auto_workaround" (the removed "Auto (Workaround)" option) is now plain "auto".
// Info of the desktop (Linux / Windows) backend, or null everywhere else.
function pcBackend() {
    const info = window.MV_REMOTE && window.MV_REMOTE.info;
    return info && info.platform === 'pc' ? info : null;
}

// Windows names have spaces and non-Latin letters ("Ethernet 2"); the PC backend only compares them.
function isIfaceName(v) {
    return pcBackend() ? v.length > 0 && v.length <= 256 : /^[A-Za-z0-9_.-]{1,15}$/.test(v);
}

function sanitizeUpstreamIface(raw) {
    const v = String(raw || '').trim();
    if (!v || v.toLowerCase() === 'auto' || v === 'auto_workaround') return 'auto';
    return isIfaceName(v) ? v : 'auto';
}

// Fills the dropdown with "Auto" plus the interfaces currently present.
// A saved name that is not up right now is still listed (marked) so opening
// the tab never silently rewrites the user's choice to "auto".
// Hardware tethering offload forwards hotspot traffic in the SoC/modem and never reaches netfilter, so clients are
// neither proxied nor counted (see docs/DEVELOPMENT.md, section 13). Android keeps the user's choice in
// Settings.Global "tether_offload_disabled" (1 = off; unset/0 = on when the device supports it). Root mode only: the
// remote WebUI has no shell (the command fails -> warning stays hidden) and non-root routes tethering differently.
function updateTetherOffloadWarning() {
    const box = document.getElementById('tether-offload-warning');
    if (!box) return;
    const tetherOn = document.getElementById('set-allowtether')?.checked;
    if (MV_NONROOT || !tetherOn) { box.style.display = 'none'; return; }
    // The APK bridge reads it through the Android API (no root shell). Other hosts (KernelSU WebUI) fall back to `settings`.
    if (typeof ksu === 'object' && typeof ksu.tetherOffloadDisabled === 'function') {
        let v = '?';
        try { v = String(ksu.tetherOffloadDisabled()).trim(); } catch (e) { /* unreadable: stay hidden */ }
        box.style.display = (v !== '1' && v !== '?') ? '' : 'none';
        return;
    }
    execShell('settings get global tether_offload_disabled', (out, err, errno) => {
        const stillWanted = !MV_NONROOT && document.getElementById('set-allowtether')?.checked;
        box.style.display = (errno === 0 && out !== '1' && stillWanted) ? '' : 'none';
    });
}

function refreshUpstreamIfaceOptions(selected, onBuilt) {
    const sel = document.getElementById('set-upstreamiface');
    if (!sel) return;
    const want = sanitizeUpstreamIface(selected);
    const build = (names) => {
        const present = new Set(names);
        sel.innerHTML = '';
        const auto = document.createElement('option');
        auto.value = 'auto';
        auto.textContent = t('upstream_iface_auto');
        sel.appendChild(auto);
        const list = names.slice();
        if (want !== 'auto' && !present.has(want)) list.push(want);
        list.forEach(name => {
            const o = document.createElement('option');
            o.value = name;
            o.textContent = present.has(name) ? name : t('upstream_iface_missing', { name });
            sel.appendChild(o);
        });
        sel.value = want;
        if (typeof onBuilt === 'function') onBuilt();
    };
    // Loopback, our own tun and tunnel/dummy pseudo-devices are never a
    // sensible upstream; everything else in /sys/class/net is offered.
    execShell(
        `for i in /sys/class/net/*; do n=\${i##*/}; case "$n" in lo|${TUN_NAME_UI}|dummy*|ifb*|sit*|ip6tnl*|ip_vti*|ip6_vti*|ip6gre*|gre*|erspan*|bond*|tunl*) continue ;; esac; echo "$n"; done`,
        (out) => {
            const names = (out && out !== 'ERROR' ? out : '')
                .split('\n').map(x => x.trim())
                .filter(isIfaceName);
            build(names);
        }
    );
}

// ===== Bypass LAN =====
// One switch per range of LAN_BYPASS_CIDRS (vars.js). Ticked = the range skips
// Xray (the default for all of them); unticked = it is sent into Xray.
// Persisted in settings.base64 as `lanProxyCidrs`: the space-separated list of
// UNticked CIDRs (no commas, which service.sh's query_settings cannot parse).
// Storing the unticked ones keeps "everything bypassed" as the default, also
// for ranges added in a later version. service.sh re-reads it on every apply.

// Older versions had one boolean `includeLan` (true = send all LAN ranges
// except loopback through Xray). Converts it once; the old key is dropped on
// the next save.
function migrateLanBypassSetting() {
    if (typeof advSettings.lanProxyCidrs !== 'string') {
        advSettings.lanProxyCidrs = advSettings.includeLan === true
            ? LAN_BYPASS_CIDRS.map(e => e.cidr).join(' ')
            : '';
    }
    delete advSettings.includeLan;
}

function renderLanBypassList() {
    const box = document.getElementById('lan-bypass-list');
    if (!box) return;
    const unticked = new Set(String(advSettings.lanProxyCidrs || '').split(/\s+/).filter(Boolean));
    let html = '';
    [4, 6].forEach(v => {
        html += `<div class="lan-family-title" data-i18n="lan_family_v${v}">IPv${v}</div>`;
        LAN_BYPASS_CIDRS.filter(e => e.v === v).forEach(e => {
            const id = 'lan-cidr-' + e.cidr.replace(/[^0-9a-z]/gi, '_');
            const checked = !unticked.has(e.cidr);
            html += `<div class="setting-item-row toggle-row">` +
                `<label for="${id}"><span class="lan-cidr-code">${e.cidr}</span><small>${e.name}</small></label>` +
                `<input type="checkbox" id="${id}" data-cidr="${e.cidr}"` +
                `${checked ? ' checked' : ''} onchange="updateLanBypassSummary()">` +
                `</div>`;
        });
    });
    box.innerHTML = html;
    applyI18n();
    updateLanBypassSummary();
}

// Ticks/unticks every listed range (loopback is not listed, always bypassed).
function setLanBypassAll(on) {
    document.querySelectorAll('#lan-bypass-list input[data-cidr]').forEach(el => {
        el.checked = on;
    });
    updateLanBypassSummary();
}

function updateLanBypassSummary() {
    const el = document.getElementById('lan-bypass-summary');
    if (!el) return;
    const boxes = document.querySelectorAll('#lan-bypass-list input[data-cidr]');
    const on = Array.from(boxes).filter(b => b.checked).length;
    el.textContent = t('lan_bypass_summary', { on, total: boxes.length });
}

// The value to store in advSettings.lanProxyCidrs: every unticked range.
function collectLanProxyCidrs() {
    return Array.from(document.querySelectorAll('#lan-bypass-list input[data-cidr]'))
        .filter(el => !el.checked)
        .map(el => el.dataset.cidr)
        .join(' ');
}

// ===== Bypass network interface =====
// Stored as a standalone file (BYPASS_IFACE_FILE) rather than inside
// settings.base64 — same pattern as the Mobile IP Hunter panel: file
// existence means the feature is enabled, and its content is the
// comma-separated interface list, re-read live by service.sh on apply.
//
// Unlike the IP Hunter panel, this one does NOT write on every toggle/input
// change. The checkbox only shows/hides the sub-fields (toggleSubSettingField),
// and the list field is plain text — nothing is persisted to disk until the
// user presses "Save & Restart Engine" on the Network tab, which calls
// applyBypassIfaceForm() below as part of saveNetworkSettingsForm().

function syncBypassIfaceState() {
    execShell(
        `if [ -f ${shQuote(BYPASS_IFACE_FILE)} ]; then echo 1; cat ${shQuote(BYPASS_IFACE_FILE)}; else echo 0; fi`,
        (output) => {
            const toggle = document.getElementById('set-bypassiface');
            const input = document.getElementById('set-bypassiface-list');
            const lines = (output || '').split('\n');
            const fileEnabled = lines[0].trim() === '1';
            // The VpnService pattern is managed by its own switch; keep it out
            // of the user-visible list.
            const userList = sanitizeBypassIfaceList(lines.slice(1).join('\n'))
                .split(',').filter(x => x && x !== VPN_IFACE_PATTERN).join(',');
            const enabled = fileEnabled && !!userList;

            if (toggle) toggle.checked = enabled;
            if (input) input.value = userList || "tailscale0,wt0";
            toggleSubSettingField('set-bypassiface', 'bypassiface-sub-fields');
        }
    );
}

function sanitizeBypassIfaceList(raw) {
    return (raw || '')
        .split(/[,\s]+/)
        .map(p => p.trim())
        .filter(Boolean)
        .join(',');
}

// Persists the current state of the bypass-interface form to disk. Called
// only from saveNetworkSettingsForm() (the Network tab's save button), not
// on every checkbox/input change.
function applyBypassIfaceForm(callback) {
    const toggle = document.getElementById('set-bypassiface');
    const input = document.getElementById('set-bypassiface-list');
    const vpnBypass = !!document.getElementById('set-bypassvpn')?.checked;
    const done = callback || (() => {});

    let list = [];
    if (toggle?.checked) {
        const sanitized = sanitizeBypassIfaceList(input?.value || '') || "tailscale0,wt0";
        if (input) input.value = sanitized;
        list = sanitized.split(',').filter(x => x && x !== VPN_IFACE_PATTERN);
    }
    if (vpnBypass) list.push(VPN_IFACE_PATTERN);

    if (!list.length) {
        execShell(`rm -f ${shQuote(BYPASS_IFACE_FILE)}`, done);
        return;
    }

    execShell(`mkdir -p ${shQuote(DATADIR)} && chmod 700 ${shQuote(DATADIR)}`, () => {
        writeFileB64(BYPASS_IFACE_FILE, list.join(','), done);
    });
}

// ===== Routing Settings tab =====

function _summarizeRoutingRule(rule) {
    const parts = [];
    if (rule.domain && rule.domain.trim()) parts.push(`domain: ${rule.domain.trim()}`);
    if (rule.ip && rule.ip.trim()) parts.push(`ip: ${rule.ip.trim()}`);
    if (rule.port && String(rule.port).trim()) parts.push(`port: ${String(rule.port).trim()}`);
    if (rule.sourceIP && String(rule.sourceIP).trim()) parts.push(`sourceIP: ${String(rule.sourceIP).trim()}`);
    if (rule.sourcePort && String(rule.sourcePort).trim()) parts.push(`sourcePort: ${String(rule.sourcePort).trim()}`);
    if (rule.process && String(rule.process).trim()) parts.push(`process: ${String(rule.process).trim()}`);
    if (rule.protocol && rule.protocol.trim()) parts.push(`protocol: [${rule.protocol.trim()}]`);
    if (rule.network && rule.network.trim()) parts.push(`network: [${rule.network.trim()}]`);
    return parts.join('  ·  ') || t('rule_no_conditions');
}

// ===== Drag & drop reordering (touch + mouse) =====
// HTML5 drag events do not fire on touch in the Android WebView, so this uses
// pointer events on a dedicated grip handle (touch-action: none keeps the page
// from scrolling while the handle is held). The dragged element is moved in the
// DOM live; when the finger lifts, onDrop(fromIndex, toIndex) receives the
// position among the sortable siblings before and after the drag.
const DRAG_GRIP_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
    '<circle cx="9" cy="6" r="1.8"/><circle cx="15" cy="6" r="1.8"/>' +
    '<circle cx="9" cy="12" r="1.8"/><circle cx="15" cy="12" r="1.8"/>' +
    '<circle cx="9" cy="18" r="1.8"/><circle cx="15" cy="18" r="1.8"/></svg>';

function _mkDragHandle() {
    const h = document.createElement('button');
    h.type = 'button';
    h.className = 'drag-handle';
    h.title = t('btn_drag_reorder');
    h.setAttribute('aria-label', t('btn_drag_reorder'));
    h.innerHTML = DRAG_GRIP_SVG;
    h.addEventListener('click', (e) => e.stopPropagation());
    return h;
}

function _scrollParentOf(el) {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const oy = getComputedStyle(p).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p;
    }
    return document.scrollingElement || document.documentElement;
}

// container: element holding the sortable items (direct children matching itemSelector)
// item:      the element being dragged (the handle's owner)
// opts.onDrop(from, to), opts.containerClass (added to container while dragging)
function _startDragSort(e, container, item, itemSelector, opts) {
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();
    closeAllMenus();

    const handle = e.currentTarget;
    const siblings = () => Array.from(container.children).filter(c => c.matches(itemSelector));
    const fromIndex = siblings().indexOf(item);
    if (fromIndex < 0) return;

    try { handle.setPointerCapture(e.pointerId); } catch (_) { }
    item.classList.add('drag-sorting');
    if (opts.containerClass) container.classList.add(opts.containerClass);

    const scroller = _scrollParentOf(item);
    let lastY = e.clientY;
    let rafId = 0;

    // Moving the item in the DOM (insertBefore/after) makes the browser drop the
    // pointer capture, so it is taken again after every move; the move/up listeners
    // sit on document so the drag survives even when the capture is lost.
    const _recapture = () => {
        if (!handle.isConnected) return;
        try { if (!handle.hasPointerCapture(e.pointerId)) handle.setPointerCapture(e.pointerId); } catch (_) { }
    };

    const place = () => {
        const others = siblings().filter(s => s !== item);
        let before = null;
        for (const s of others) {
            const r = s.getBoundingClientRect();
            if (lastY < r.top + r.height / 2) { before = s; break; }
        }
        if (before) {
            if (item.nextElementSibling !== before) container.insertBefore(item, before);
        } else if (others.length) {
            const last = others[others.length - 1];
            if (last.nextElementSibling !== item) last.after(item);
        }
        _recapture();
    };

    const tick = () => {
        // The list was rebuilt underneath the drag (e.g. a background subscription update).
        if (!item.isConnected) return finish(false);
        // Auto-scroll when the finger is near the top/bottom edge of the scroll area.
        const box = scroller === document.scrollingElement || scroller === document.documentElement
            ? { top: 0, bottom: window.innerHeight }
            : scroller.getBoundingClientRect();
        const zone = 70, maxStep = 18;
        let dy = 0;
        if (lastY < box.top + zone) dy = -maxStep * (1 - Math.max(0, lastY - box.top) / zone);
        else if (lastY > box.bottom - zone) dy = maxStep * (1 - Math.max(0, box.bottom - lastY) / zone);
        if (dy) { scroller.scrollTop += dy; place(); }
        rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    const onMove = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        lastY = ev.clientY;
        place();
    };
    const finish = (commit) => {
        cancelAnimationFrame(rafId);
        document.removeEventListener('pointermove', onMove, true);
        document.removeEventListener('pointerup', onUp, true);
        document.removeEventListener('pointercancel', onCancel, true);
        try { handle.releasePointerCapture(e.pointerId); } catch (_) { }
        item.classList.remove('drag-sorting');
        if (opts.containerClass) container.classList.remove(opts.containerClass);
        const toIndex = siblings().indexOf(item);
        if (commit && toIndex !== fromIndex && toIndex >= 0) opts.onDrop(fromIndex, toIndex);
        else if (toIndex !== fromIndex && opts.onCancel) opts.onCancel();
        if (opts.onEnd) opts.onEnd();
    };
    const onUp = (ev) => { if (ev.pointerId === e.pointerId) finish(true); };
    // A cancel that fires only because the item was moved in the DOM must not end
    // the drag: treat it as a drop, which keeps the position the user reached.
    const onCancel = (ev) => { if (ev.pointerId === e.pointerId) finish(true); };
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onCancel, true);
}

// Node rows have no grip: holding a row still starts the drag, so a swipe over it still scrolls the page.
const LONG_PRESS_MS = 400;
const LONG_PRESS_SLOP = 10;         // px of finger jitter allowed while holding
let _longPressDragging = false;
let _longPressClickBlockUntil = 0;  // the release after a long press must not select the node

function _initLongPressSort(container) {
    if (container._longPressSortReady) return;
    container._longPressSortReady = true;
    // Once a drag has started the finger moves the row, not the page.
    container.addEventListener('touchmove', (e) => {
        if (_longPressDragging) e.preventDefault();
    }, { passive: false });
    container.addEventListener('contextmenu', (e) => {
        if (e.target.closest('.nodes-list .config-item')) e.preventDefault();
    });
    container.addEventListener('click', (e) => {
        if (Date.now() < _longPressClickBlockUntil) { e.preventDefault(); e.stopPropagation(); }
    }, true);
}

function _attachLongPressSort(list, item, onDrop) {
    item.addEventListener('pointerdown', (e) => {
        if (_longPressDragging || !e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
        if (e.target.closest('.node-menu-container')) return;
        _longPressClickBlockUntil = 0;
        const { pointerId, clientX, clientY } = e;
        const abort = () => {
            clearTimeout(timer);
            document.removeEventListener('pointermove', onMove, true);
            document.removeEventListener('pointerup', abort, true);
            document.removeEventListener('pointercancel', abort, true);
        };
        const onMove = (ev) => {
            if (ev.pointerId === pointerId &&
                Math.hypot(ev.clientX - clientX, ev.clientY - clientY) > LONG_PRESS_SLOP) abort();
        };
        const timer = setTimeout(() => {
            abort();
            if (!item.isConnected || _longPressDragging) return;
            _longPressClickBlockUntil = Infinity;
            _startDragSort({
                currentTarget: item, pointerId, clientY, pointerType: e.pointerType, button: 0,
                preventDefault() {}, stopPropagation() {}
            }, list, item, '.config-item', {
                onDrop,
                onCancel: renderProfiles,
                onEnd: () => {
                    _longPressDragging = false;
                    _longPressClickBlockUntil = Date.now() + 350;
                }
            });
            _longPressDragging = item.classList.contains('drag-sorting');
        }, LONG_PRESS_MS);
        document.addEventListener('pointermove', onMove, true);
        document.addEventListener('pointerup', abort, true);
        document.addEventListener('pointercancel', abort, true);
    });
}

// Moves one node inside its category. The array order is the display order and is what gets saved;
// customOrder makes later subscription updates keep it (see _keepNodeOrder).
function dropNode(category, nodes, from, to) {
    const cat = profiles[category];
    if (!cat || cat.nodes !== nodes || !nodes[from]) return renderProfiles();
    const [moved] = nodes.splice(from, 1);
    nodes.splice(to, 0, moved);
    cat.customOrder = true;
    saveProfiles();
    renderProfiles();
}

// Moves one routing rule to a new position (drag & drop). The list re-renders
// at once; the save (config regeneration + xray reload) is debounced.
function dropRoutingRule(from, to) {
    const rules = advSettings.routingRules;
    if (!Array.isArray(rules) || !rules[from]) return;
    const [moved] = rules.splice(from, 1);
    rules.splice(to, 0, moved);
    renderRoutingRules();
    clearTimeout(_routingPersistTimer);
    _routingPersistTimer = setTimeout(persistRoutingRules, 800);
}

// Reorders the categories. `profiles` is an object, so its key order is the
// display order: the keys are re-inserted in place in the new order. Empty
// categories that renderProfiles() hides keep their relative position at the end.
function dropCategory(order) {
    const visible = order.filter(c => profiles[c]);
    const rest = Object.keys(profiles).filter(c => !visible.includes(c));
    const final = visible.concat(rest);
    const entries = final.map(c => [c, profiles[c]]);
    Object.keys(profiles).forEach(c => delete profiles[c]);
    entries.forEach(([c, v]) => { profiles[c] = v; });
    saveProfiles();
    renderProfiles();
}

// A rule with "process" needs Android 10+: the owner of a connection is looked up through
// ConnectivityManager.getConnectionOwnerUid / the socket tables. RouteOnly is not needed: Xray looks the
// owner up with the original target, so sniffing cannot break it (XTLS/Xray-core#7623).
function _ruleHasProcess(rule) {
    const p = rule && rule.process;
    if (Array.isArray(p)) return p.some(x => String(x).trim());
    return typeof p === 'string' && p.trim() !== '';
}

function _ruleMayNotWork(rule) {
    if (!_ruleHasProcess(rule)) return false;
    const k = window.ksu;
    const sdk = (k && typeof k.sdk === 'function') ? Number(k.sdk()) : NaN;
    return !isNaN(sdk) && sdk < 29;
}

function renderRoutingRules() {
    const container = document.getElementById('routing-rules-container');
    const emptyState = document.getElementById('routing-empty-state');
    if (!container) return;

    const labels = new Map();
    const rules = Array.isArray(advSettings.routingRules) ? advSettings.routingRules : [];
    container.innerHTML = '';

    if (rules.length === 0) {
        if (emptyState) emptyState.style.display = 'block';
        return;
    }
    if (emptyState) emptyState.style.display = 'none';

    rules.forEach((rule, index) => {
        const row = document.createElement('div');
        row.className = `routing-rule-row${rule.enabled === false ? ' rule-disabled' : ''}`;

        // Rule order is match priority in Xray (first match wins), so the list
        // can be reordered by dragging the grip (pointer events: works on touch).
        const reorder = document.createElement('div');
        reorder.className = 'routing-rule-reorder';
        const grip = _mkDragHandle();
        grip.addEventListener('pointerdown', (ev) => _startDragSort(ev, container, row, '.routing-rule-row', {
            onDrop: dropRoutingRule,
            onCancel: renderRoutingRules
        }));
        reorder.appendChild(grip);
        row.appendChild(reorder);

        const info = document.createElement('div');
        info.className = 'routing-rule-info';
        info.onclick = () => editRoutingRule(index);

        const name = document.createElement('div');
        name.className = 'routing-rule-name';
        name.textContent = (rule.remarks && rule.remarks.trim()) || t('rule_untitled');
        info.appendChild(name);

        const meta = document.createElement('div');
        meta.className = 'routing-rule-meta';
        meta.textContent = _summarizeRoutingRule(rule);
        info.appendChild(meta);

        if (_ruleMayNotWork(rule)) {
            const warn = document.createElement('div');
            warn.className = 'routing-rule-warn';
            warn.textContent = t('rule_may_not_work');
            warn.title = t('rule_may_not_work_hint');
            info.appendChild(warn);
        }

        const badge = document.createElement('span');
        const tag = rule.outboundTag || 'proxy';
        let badgeText = tag;
        const type = _ruleOutboundType(rule);
        if (type === 'builtin') {
            badge.className = `routing-rule-outbound-badge tag-${tag}`;
        } else if (type === 'group') {
            const g = _findPolicyGroup(tag.slice(POLICY_GROUP_PREFIX.length));
            badge.className = `routing-rule-outbound-badge tag-group${g ? '' : ' tag-missing'}`;
            badgeText = g ? g.name : t('opt_outbound_group_missing');
        } else {
            // Saved-node remark: free text, so never put it into the class name.
            const target = _resolveRouteNode(rule);
            badge.className = `routing-rule-outbound-badge tag-node${target ? '' : ' tag-missing'}`;
            if (!target) badge.title = t('opt_outbound_node_missing', { name: tag });
            else if (rule.subscriptionId) {
                const { category, node } = target;
                if (!labels.has(category)) labels.set(category, _routeNodeLabels(category));
                badgeText = `[${category}] ${labels.get(category).get(node)}`;
            }
        }
        badge.textContent = badgeText;
        info.appendChild(badge);

        row.appendChild(info);

        const actions = document.createElement('div');
        actions.className = 'routing-rule-actions';

        const editBtn = document.createElement('button');
        editBtn.className = 'routing-rule-icon-btn';
        editBtn.title = t('menu_edit');
        editBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>';
        editBtn.onclick = (e) => { e.stopPropagation(); editRoutingRule(index); };
        actions.appendChild(editBtn);

        const delBtn = document.createElement('button');
        delBtn.className = 'routing-rule-icon-btn btn-delete-item';
        delBtn.title = t('btn_delete');
        delBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';
        delBtn.onclick = (e) => { e.stopPropagation(); deleteRoutingRule(index); };
        actions.appendChild(delBtn);

        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.checked = rule.enabled !== false;
        toggle.onchange = () => toggleRoutingRuleEnabled(index);
        actions.appendChild(toggle);

        row.appendChild(actions);
        container.appendChild(row);
    });
}

// Swaps a rule with its neighbour. The list re-renders immediately, but the
// save (which regenerates config.json and reloads xray) is debounced so a
// run of clicks moving one rule several places costs a single reload.
function moveRoutingRule(index, delta) {
    const rules = advSettings.routingRules;
    const target = index + delta;
    if (!Array.isArray(rules) || !rules[index] || target < 0 || target >= rules.length) return;
    [rules[index], rules[target]] = [rules[target], rules[index]];
    renderRoutingRules();

    const rows = document.querySelectorAll('#routing-rules-container .routing-rule-row');
    if (rows[target]) rows[target].scrollIntoView({ block: 'nearest', behavior: 'smooth' });

    clearTimeout(_routingPersistTimer);
    _routingPersistTimer = setTimeout(persistRoutingRules, 800);
}

// Keep a legacy selection name-only until the user explicitly picks a node.
let _ruleOutbound = null;

function _populateRuleOutboundSelect(rule = {}) {
    const picker = document.getElementById('rule-outbound');
    const summary = picker.querySelector('summary');
    const list = picker.querySelector('.outbound-options');
    picker.open = false;
    list.replaceChildren();
    _ruleOutbound = _ruleOutboundFields(rule);
    const selected = _ruleOutbound.outboundTag;
    const type = _ruleOutboundType(_ruleOutbound);
    const groups = _allPolicyGroups();
    const group = type === 'group' && groups.find(g => POLICY_GROUP_PREFIX + g.id === selected);
    const target = type === 'node' && _resolveRouteNode(_ruleOutbound);
    summary.textContent = type === 'group' ? t('opt_outbound_group_missing')
        : t('opt_outbound_node_missing', { name: selected });

    function addOption(parent, label, value, active, prefix = '') {
        if (active) summary.textContent = prefix + label;
        const btn = _mkButton(label, 'btn-menu-trigger', () => {
            _ruleOutbound = value;
            summary.textContent = prefix + label;
            list.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
            btn.setAttribute('aria-pressed', 'true');
            picker.open = false;
            summary.focus();
        });
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(!!active));
        parent.appendChild(btn);
    }

    function addGroup(label, expanded, fill) {
        const section = document.createElement('details');
        const header = document.createElement('summary');
        header.textContent = label;
        section.appendChild(header);
        section.ontoggle = () => {
            if (section.open && section.childElementCount === 1) fill(section);
        };
        section.open = expanded;
        if (expanded) fill(section);
        list.appendChild(section);
    }

    const builtin = type === 'builtin' && selected;
    addOption(list, t('opt_outbound_proxy'), { outboundTag: 'proxy' }, builtin === 'proxy');
    addOption(list, t('opt_outbound_direct'), { outboundTag: 'direct' }, builtin === 'direct');
    addOption(list, t('opt_outbound_block'), { outboundTag: 'block' }, builtin === 'block');
    addOption(list, t('opt_outbound_drop'), { outboundTag: 'drop' }, builtin === 'drop');
    for (const [name, cat] of Object.entries(profiles)) {
        const count = cat?.nodes?.filter(n => !_isGroupNode(n)).length;
        if (!count) continue;
        addGroup(`${name} (${count})`, name === target?.category, section => {
            for (const [n, label] of _routeNodeLabels(name)) {
                addOption(section, label, { outboundTag: _nodeRemark(n), subscriptionId: cat.id, nodeId: n.id },
                    n === target?.node, `[${name}] `);
            }
        });
    }
    if (groups.length) addGroup(t('opt_outbound_group_label'), !!group, section => {
        groups.forEach(g => addOption(section, g.name, { outboundTag: POLICY_GROUP_PREFIX + g.id }, g === group));
    });
    picker.ontoggle = () => {
        if (!picker.open) return;
        picker.scrollIntoView({ block: 'nearest' });
        list.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
    };
}

function openAddRoutingRuleModal() {
    currentEditingRuleIndex = null;
    document.getElementById('routing-rule-modal-title').setAttribute('data-i18n', 'modal_add_rule_title');
    document.getElementById('routing-rule-modal-title').innerHTML = t('modal_add_rule_title');
    document.getElementById('rule-remarks').value = '';
    document.getElementById('rule-locked').checked = false;
    document.getElementById('rule-domain').value = '';
    document.getElementById('rule-ip').value = '';
    document.getElementById('rule-port').value = '';
    document.getElementById('rule-source-ip').value = '';
    document.getElementById('rule-source-port').value = '';
    document.getElementById('rule-process').value = '';
    document.getElementById('rule-protocol').value = '';
    document.getElementById('rule-network').value = '';
    _populateRuleOutboundSelect();
    document.getElementById('routing-rule-modal').style.display = 'block';
}

function editRoutingRule(index) {
    const rule = advSettings.routingRules[index];
    if (!rule) return;
    currentEditingRuleIndex = index;
    document.getElementById('routing-rule-modal-title').setAttribute('data-i18n', 'modal_edit_rule_title');
    document.getElementById('routing-rule-modal-title').innerHTML = t('modal_edit_rule_title');
    document.getElementById('rule-remarks').value = rule.remarks || '';
    document.getElementById('rule-locked').checked = !!rule.locked;
    document.getElementById('rule-domain').value = rule.domain || '';
    document.getElementById('rule-ip').value = rule.ip || '';
    document.getElementById('rule-port').value = rule.port || '';
    document.getElementById('rule-source-ip').value = rule.sourceIP || '';
    document.getElementById('rule-source-port').value = rule.sourcePort || '';
    document.getElementById('rule-process').value = rule.process || '';
    document.getElementById('rule-protocol').value = rule.protocol || '';
    document.getElementById('rule-network').value = rule.network || '';
    _populateRuleOutboundSelect(rule);
    document.getElementById('routing-rule-modal').style.display = 'block';
}

function closeRoutingRuleModal() {
    document.getElementById('routing-rule-modal').style.display = 'none';
    currentEditingRuleIndex = null;
}

function saveRoutingRule() {
    const domain = document.getElementById('rule-domain').value.trim();
    const ip = document.getElementById('rule-ip').value.trim();
    const port = document.getElementById('rule-port').value.trim();
    const sourceIP = document.getElementById('rule-source-ip').value.trim();
    const sourcePort = document.getElementById('rule-source-port').value.trim();
    const protocol = document.getElementById('rule-protocol').value.trim();
    const proc = _normalizeProcessInput(document.getElementById('rule-process').value);
    if (proc.invalid.length) {
        showToast(t('toast_rule_process_invalid', { name: proc.invalid[0] }), 'error');
        return;
    }
    const process = proc.tokens.join(',');

    if (!domain && !ip && !port && !sourceIP && !sourcePort && !protocol && !process) {
        showToast(t('toast_rule_needs_condition'), 'error');
        return;
    }

    const rule = {
        remarks: document.getElementById('rule-remarks').value.trim(),
        locked: document.getElementById('rule-locked').checked,
        domain,
        ip,
        port,
        sourceIP,
        sourcePort,
        process,
        protocol,
        network: document.getElementById('rule-network').value,
        ..._ruleOutbound,
        enabled: currentEditingRuleIndex !== null ? (advSettings.routingRules[currentEditingRuleIndex].enabled !== false) : true
    };

    if (!Array.isArray(advSettings.routingRules)) advSettings.routingRules = [];

    if (currentEditingRuleIndex === null) {
        advSettings.routingRules.push(rule);
    } else {
        advSettings.routingRules[currentEditingRuleIndex] = rule;
    }

    closeRoutingRuleModal();
    renderRoutingRules();
    persistRoutingRules();
    showToast(t('toast_rule_saved'), 'success');
}

// ===== Routing rule: "process" field + app picker =====
//
// rule.process is stored as a comma-separated string of package names plus
// (optionally) the token __unknown_apps__. helper.js turns it into
// "process": ["10001", ..., "-1"] when config.json is generated.

const RULE_PROCESS_UNKNOWN = '__unknown_apps__';
// "<pkg>" = the app of the owner, "<pkg>@<user>" = its instance in another Android user (resolved to user*100000+appId).
const RULE_PROCESS_TOKEN_RE = /^[A-Za-z0-9_.]+(@[0-9]+)?$/;

// Splits on commas / whitespace, maps -1 and __unknown_app__ to the canonical
// token, drops duplicates. `invalid` lists entries that are not package names.
function _normalizeProcessInput(raw) {
    const tokens = [];
    const invalid = [];
    String(raw || '').split(/[\s,]+/).map(x => x.trim()).filter(Boolean).forEach(x => {
        if (x === '-1' || x === '__unknown_app__') x = RULE_PROCESS_UNKNOWN;
        if (!RULE_PROCESS_TOKEN_RE.test(x)) { invalid.push(x); return; }
        if (!tokens.includes(x)) tokens.push(x);
    });
    return { tokens, invalid };
}

function addUnknownAppsToProcess() {
    const input = document.getElementById('rule-process');
    const cur = _normalizeProcessInput(input.value).tokens;
    if (!cur.includes(RULE_PROCESS_UNKNOWN)) cur.push(RULE_PROCESS_UNKNOWN);
    input.value = cur.join(', ');
}

const _procPick = {
    apps: [], loaded: false, loading: false,
    set: new Set(), filter: 'user', query: '', searchTimer: null,
    filtered: [], loadedCount: 0, endReached: false
};

function openProcessPicker() {
    _procPick.set = new Set(_normalizeProcessInput(document.getElementById('rule-process').value).tokens
        .filter(x => x !== RULE_PROCESS_UNKNOWN));
    _procPick.query = '';
    document.getElementById('process-picker-search').value = '';
    document.getElementById('process-picker-modal').style.display = 'block';
    if (_procPick.loaded) { renderProcessPicker(); return; }
    if (_procPick.loading) return;
    if (typeof _loadInstalledApps !== 'function') { showToast(t('toast_process_apps_unavailable'), 'error'); return; }
    _procPick.loading = true;
    document.getElementById('process-picker-loading').style.display = 'block';
    setTimeout(() => {
        _loadInstalledApps((apps) => {
            _procPick.apps = apps.sort((a, b) => a.appLabel.localeCompare(b.appLabel, undefined, { sensitivity: 'base' }));
            _procPick.loaded = true;
            _procPick.loading = false;
            document.getElementById('process-picker-loading').style.display = 'none';
            renderProcessPicker();
        });
    }, 50);
}

function closeProcessPicker() {
    document.getElementById('process-picker-modal').style.display = 'none';
}

// Keeps what is already typed (unknown token, apps not installed right now),
// drops the apps that were unticked, appends the newly ticked ones.
function confirmProcessPicker() {
    const input = document.getElementById('rule-process');
    const installed = new Set();
    _procPick.apps.forEach(a => _instances(a).forEach(i => installed.add(i.key)));
    const out = [];
    _normalizeProcessInput(input.value).tokens.forEach(x => {
        if (x === RULE_PROCESS_UNKNOWN || !installed.has(x) || _procPick.set.has(x)) out.push(x);
    });
    _procPick.set.forEach(x => { if (!out.includes(x)) out.push(x); });
    input.value = out.join(', ');
    closeProcessPicker();
}

function setProcessPickerFilter(f) {
    _procPick.filter = f;
    document.querySelectorAll('#process-picker-filter .log-filter-chip').forEach(el =>
        el.classList.toggle('active', el.dataset.filter === f));
    renderProcessPicker();
}

function onProcessPickerSearch() {
    clearTimeout(_procPick.searchTimer);
    _procPick.searchTimer = setTimeout(() => {
        _procPick.query = document.getElementById('process-picker-search').value.trim()
            .replace(/[<>"'&]/g, '').slice(0, 100);
        renderProcessPicker();
    }, 250);
}

function renderProcessPicker() {
    const q = _procPick.query.toLowerCase();
    // one row per instance: the owner's app and each other Android user's copy are listed separately
    const rows = [];
    _procPick.apps.forEach(a => {
        if (_procPick.filter === 'user' && a.isSystem) return;
        if (_procPick.filter === 'system' && !a.isSystem) return;
        if (q && !(a.appLabel.toLowerCase().includes(q) || a.packageName.toLowerCase().includes(q))) return;
        _instances(a).forEach(inst => {
            if (_procPick.filter === 'picked' && !_procPick.set.has(inst.key)) return;
            rows.push({ app: a, inst });
        });
    });
    _procPick.filtered = rows;
    _procPick.loadedCount = 0;
    _procPick.endReached = false;
    const box = document.getElementById('process-picker-list');
    box.innerHTML = '';
    box.scrollTop = 0;
    document.getElementById('process-picker-empty').style.display =
        (!_procPick.loading && !_procPick.filtered.length) ? 'block' : 'none';
    loadProcessPickerPage();
}

function loadProcessPickerPage() {
    if (_procPick.endReached) return;
    const page = _procPick.filtered.slice(_procPick.loadedCount, _procPick.loadedCount + EXCLUDE_PAGE_SIZE);
    if (!page.length) { _procPick.endReached = true; return; }
    const box = document.getElementById('process-picker-list');
    page.forEach(r => box.appendChild(_buildProcessPickerRow(r.app, r.inst)));
    _procPick.loadedCount += page.length;
    if (_procPick.loadedCount >= _procPick.filtered.length) _procPick.endReached = true;
}

function onProcessPickerScroll() {
    const c = document.getElementById('process-picker-list');
    if (c.scrollTop + c.clientHeight >= c.scrollHeight - 160) loadProcessPickerPage();
}

function _buildProcessPickerRow(app, inst) {
    const row = document.createElement('div');
    row.className = 'setting-item-row toggle-row exclude-row';

    const suffix = typeof _instSuffix === 'function' ? _instSuffix(inst) : '';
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
    name.textContent = app.appLabel + suffix;
    const pkg = document.createElement('small');
    pkg.textContent = app.packageName + suffix;
    text.append(name, pkg);
    label.append(icon, text);

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = _procPick.set.has(inst.key);
    cb.setAttribute('aria-label', app.appLabel + suffix);
    cb.addEventListener('change', () => {
        if (cb.checked) _procPick.set.add(inst.key);
        else _procPick.set.delete(inst.key);
    });
    label.addEventListener('click', (e) => { e.preventDefault(); cb.click(); });

    row.append(label, cb);
    return row;
}

function toggleRoutingRuleEnabled(index) {
    const rule = advSettings.routingRules[index];
    if (!rule) return;
    rule.enabled = rule.enabled === false; // flip: was disabled -> enable, else disable
    renderRoutingRules();
    persistRoutingRules();
}

async function deleteRoutingRule(index) {
    if (!advSettings.routingRules[index]) return;
    const ok = await showConfirm(t('confirm_delete_rule'));
    if (!ok) return;
    advSettings.routingRules.splice(index, 1);
    renderRoutingRules();
    persistRoutingRules();
    showToast(t('toast_rule_deleted'), 'success');
}

// ===== Routing domainStrategy =====
// Same save-on-change behavior as the rule list below: the setting goes to
// disk and the active config is regenerated (soft reload, no iptables
// rebuild — routing.domainStrategy is Xray-internal).
const DOMAIN_STRATEGY_VALUES = ['AsIs', 'IPIfNonMatch', 'IPOnDemand'];
const DOMAIN_STRATEGY_HINT_KEYS = {
    AsIs: 'hint_ds_asis',
    IPIfNonMatch: 'hint_ds_ifnonmatch',
    IPOnDemand: 'hint_ds_ondemand'
};

function _currentDomainStrategy() {
    return DOMAIN_STRATEGY_VALUES.includes(advSettings.domainStrategy) ? advSettings.domainStrategy : 'AsIs';
}

function syncDomainStrategyForm() {
    const select = document.getElementById('set-domain-strategy');
    const value = _currentDomainStrategy();
    if (select) select.value = value;
    const hint = document.getElementById('domain-strategy-hint');
    if (hint) {
        const key = DOMAIN_STRATEGY_HINT_KEYS[value];
        hint.setAttribute('data-i18n', key); // so a language switch re-translates it
        hint.innerHTML = t(key);
    }
}

function onDomainStrategyChange(select) {
    const value = DOMAIN_STRATEGY_VALUES.includes(select.value) ? select.value : 'AsIs';
    advSettings.domainStrategy = value;
    syncDomainStrategyForm();
    persistRoutingRules();
}

// Persists advSettings (including routingRules) to disk and, if a proxy is
// currently active, regenerates its Xray config and restarts if running.
function persistRoutingRules() {
    // Any pending debounced save from moveRoutingRule() is covered by this one.
    clearTimeout(_routingPersistTimer);
    writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)), () => {
        applyActiveConfig();
    });
}

// Restores the built-in routing rule list. Replaces every rule, locked ones
// included (a deliberate reset, unlike a preset import which keeps locked
// rules). domainStrategy is a separate setting and is left alone.
async function resetRoutingRulesToDefault() {
    // The preset picker lives in the confirm dialog only for this question.
    const select = document.createElement('select');
    select.id = 'reset-rules-preset';
    select.style.cssText = 'width:100%; margin-top:14px; padding:10px 14px; font:inherit; font-size:14px;'
        + 'color:var(--md-on-surface); background:var(--md-surface-3); border:1px solid var(--md-outline); border-radius:var(--md-shape-md);';
    [['auto', t('dns_preset_auto')], ['global', t('dns_preset_global')], ['china', t('dns_preset_chinese')],
     ['russia', t('dns_preset_russian')], ['iran', t('dns_preset_iranian')]]
        .forEach(([value, label]) => select.add(new Option(label, value)));
    const answer = showConfirm(t('confirm_reset_rules'));
    document.getElementById('confirm-modal-message').after(select);
    const ok = await answer;
    select.remove();
    if (!ok) return;
    advSettings.routingRules = buildRoutingPreset(select.value);
    renderRoutingRules();
    persistRoutingRules();
    showToast(t('toast_rules_reset'), 'success');
}

// ===== Import / Export Routing Presets (JSON) =====

function _rtSplitCsv(v) {
    return (typeof v === 'string' ? v : '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
}

function _rtToCsv(v) {
    if (Array.isArray(v)) return v.map(s => String(s).trim()).filter(Boolean).join(',');
    return typeof v === 'string' ? v : '';
}

function openImportRoutingModal() {
    document.getElementById('import-routing-textarea').value = '';
    const urlInput = document.getElementById('import-routing-url');
    if (urlInput) urlInput.value = '';
    document.getElementById('import-routing-modal').style.display = 'block';
}

function closeImportRoutingModal() {
    document.getElementById('import-routing-modal').style.display = 'none';
}

// Fetches a routing preset JSON array from a URL (same HTTP bridge used for
// subscriptions, including the local SOCKS5 hop when the proxy is running so
// the fetch itself doesn't leak outside the tunnel) and drops the raw result
// into the textarea for review before the user confirms the import.
async function fetchRoutingPresetFromUrl() {
    const urlInput = document.getElementById('import-routing-url');
    const url = (urlInput?.value || '').trim();
    if (!url) return showToast(t('toast_empty_import'), 'error');

    if (!url.startsWith('http://') && !url.startsWith('https://')) {
        return showToast(t('toast_invalid_sub'), 'error');
    }

    const socks = await _socksIfRunning();

    // Certificate validation is always ON here, matching fetchSubscription(). The request is made
    // by the app, so the URL never reaches a shell.
    await asyncShowLoading('toast_fetch_sub');
    const r = await httpRequest({
        url,
        socks,
        schemes: 'http,https',
        maxRedirects: 3,
        timeoutMs: 15000,
        maxBytes: 8 * 1024 * 1024
    });
    {
        const res = r.ok ? r.body : '';
        hideLoading();
        if (!res || res.trim() === "") {
            return showToast(t('toast_fetch_failed') + (r.error ? ' — ' + r.error : ''), 'error');
        }

        try {
            const parsed = JSON.parse(res.trim());
            if (!Array.isArray(parsed)) throw new Error('not an array');
            document.getElementById('import-routing-textarea').value = JSON.stringify(parsed, null, 2);
            showToast(t('toast_rules_fetch_ok'), 'success');
        } catch (e) {
            showToast(t('toast_rules_import_invalid'), 'error');
        }
    }
}

function importRoutingRulesFromJson() {
    const raw = document.getElementById('import-routing-textarea').value.trim();
    if (!raw) return;

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        showToast(t('toast_rules_import_invalid'), 'error');
        return;
    }

    if (!Array.isArray(parsed)) {
        showToast(t('toast_rules_import_invalid'), 'error');
        return;
    }

    const imported = parsed.map(raw => ({
        remarks: raw.remarks || '',
        locked: !!raw.locked,
        domain: _rtToCsv(raw.domain),
        ip: _rtToCsv(raw.ip),
        port: raw.port !== undefined && raw.port !== null ? String(raw.port) : '',
        // Xray calls the source address list "source"; "sourceIP" is accepted too
        sourceIP: _rtToCsv(raw.sourceIP !== undefined ? raw.sourceIP : raw.source),
        sourcePort: raw.sourcePort !== undefined && raw.sourcePort !== null ? String(raw.sourcePort) : '',
        process: _normalizeProcessInput(_rtToCsv(raw.process)).tokens.join(','),
        protocol: _rtToCsv(raw.protocol),
        network: raw.network || '',
        ..._ruleOutboundFields(raw),
        enabled: raw.enabled !== false
    }));

    if (!Array.isArray(advSettings.routingRules)) advSettings.routingRules = [];
    // Presets replace unlocked rules; locked rules are preserved as-is.
    const keptLocked = advSettings.routingRules.filter(r => r.locked);
    advSettings.routingRules = keptLocked.concat(imported);

    closeImportRoutingModal();
    renderRoutingRules();
    persistRoutingRules();
    showToast(t('toast_rules_imported'), 'success');
}

function exportRoutingRulesToClipboard() {
    const rules = Array.isArray(advSettings.routingRules) ? advSettings.routingRules : [];
    const exportArr = rules.map(rule => {
        const obj = {};
        if (rule.remarks) obj.remarks = rule.remarks;
        obj.enabled = rule.enabled !== false;
        obj.locked = !!rule.locked;

        const domain = _rtSplitCsv(rule.domain);
        if (domain.length) obj.domain = domain;
        const ip = _rtSplitCsv(rule.ip);
        if (ip.length) obj.ip = ip;
        if (rule.port && String(rule.port).trim()) obj.port = String(rule.port).trim();
        const sourceIP = _rtSplitCsv(rule.sourceIP);
        if (sourceIP.length) obj.sourceIP = sourceIP;
        if (rule.sourcePort && String(rule.sourcePort).trim()) obj.sourcePort = String(rule.sourcePort).trim();
        const proc = _rtSplitCsv(rule.process);
        if (proc.length) obj.process = proc;
        const protocol = _rtSplitCsv(rule.protocol);
        if (protocol.length) obj.protocol = protocol;
        if (rule.network && String(rule.network).trim()) obj.network = rule.network.trim();

        return Object.assign(obj, _ruleOutboundFields(rule));
    });

    const jsonStr = JSON.stringify(exportArr);
    navigator.clipboard.writeText(jsonStr).then(() => {
        showToast(t('toast_rules_exported'), 'success');
    }).catch(() => {
        showToast(t('toast_rules_export_fail'), 'error');
    });
}

// Promise-based confirm dialog backed by a DOM modal — KSU webui does not
// support window.confirm()/window.alert(). Usage: if (await showConfirm(msg)) { ... }
function showConfirm(message, options = {}) {
    return new Promise(resolve => {
        const overlay = document.getElementById('confirm-modal-overlay');
        const okBtn = document.getElementById('confirm-modal-ok');
        const cancelBtn = document.getElementById('confirm-modal-cancel');
        if (!overlay || !okBtn || !cancelBtn) {
            // Fallback should the modal markup ever be missing.
            resolve(true);
            return;
        }

        document.getElementById('confirm-modal-message').textContent = message;
        okBtn.textContent = options.okText || t('confirm_ok');
        cancelBtn.textContent = options.cancelText || t('confirm_cancel');
        overlay.style.display = 'flex';

        const cleanup = (result) => {
            overlay.style.display = 'none';
            okBtn.onclick = null;
            cancelBtn.onclick = null;
            resolve(result);
        };
        okBtn.onclick = () => cleanup(true);
        cancelBtn.onclick = () => cleanup(false);
    });
}

// Three-way variant of showConfirm: resolves to 'ok', 'neutral' or 'cancel'.
function showChoice(message, { okText, neutralText, cancelText }) {
    return new Promise(resolve => {
        const overlay = document.getElementById('confirm-modal-overlay');
        const okBtn = document.getElementById('confirm-modal-ok');
        const neutralBtn = document.getElementById('confirm-modal-neutral');
        const cancelBtn = document.getElementById('confirm-modal-cancel');
        if (!overlay || !okBtn || !neutralBtn || !cancelBtn) {
            resolve('ok');
            return;
        }
        document.getElementById('confirm-modal-message').textContent = message;
        okBtn.textContent = okText;
        neutralBtn.textContent = neutralText;
        cancelBtn.textContent = cancelText;
        neutralBtn.style.display = '';
        const actions = okBtn.parentElement;
        if (actions) actions.classList.add('choice');
        overlay.style.display = 'flex';
        const cleanup = (result) => {
            overlay.style.display = 'none';
            neutralBtn.style.display = 'none';
            if (actions) actions.classList.remove('choice');
            okBtn.onclick = neutralBtn.onclick = cancelBtn.onclick = null;
            resolve(result);
        };
        okBtn.onclick = () => cleanup('ok');
        neutralBtn.onclick = () => cleanup('neutral');
        cancelBtn.onclick = () => cleanup('cancel');
    });
}

function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast-item toast-${type}`;
    toast.innerText = message;

    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.add('show');
    }, 10);

    let timer;
    const dismiss = () => {
        clearTimeout(timer);
        toast.classList.remove('show');
        setTimeout(() => {
            toast.remove();
        }, 300);
    };
    const arm = () => { timer = setTimeout(dismiss, 3000); };
    arm();
    _attachToastSwipe(toast, dismiss, () => clearTimeout(timer), arm);
}

// Swipe left or right to dismiss. The auto-hide timer waits while a finger is on the toast.
function _attachToastSwipe(toast, dismiss, hold, release) {
    let startX = null, dx = 0;
    toast.addEventListener('pointerdown', e => {
        if (startX !== null) return;
        startX = e.clientX;
        dx = 0;
        hold();
        toast.setPointerCapture(e.pointerId);
        toast.style.transition = 'none';
    });
    toast.addEventListener('pointermove', e => {
        if (startX === null) return;
        dx = e.clientX - startX;
        toast.style.transform = `translateX(${dx}px)`;
        toast.style.opacity = String(Math.max(0.2, 1 - Math.abs(dx) / toast.offsetWidth));
    });
    const end = e => {
        if (startX === null) return;
        startX = null;
        toast.style.transition = '';
        if (e.type === 'pointerup' && Math.abs(dx) > Math.min(80, toast.offsetWidth / 3)) {
            toast.style.pointerEvents = 'none';
            toast.style.transform = `translateX(${Math.sign(dx) * window.innerWidth}px)`;
            toast.style.opacity = '0';
            dismiss();
        } else {
            toast.style.transform = '';
            toast.style.opacity = '';
            release();
        }
    };
    toast.addEventListener('pointerup', end);
    toast.addEventListener('pointercancel', end);
}

// Probe slots. Only NODE_TEST_CONCURRENCY probes of one category run at once, so a small pool
// of listen address/port pairs is enough and — unlike the old `index % 250` scheme — cannot
// collide once a category exceeds 250 nodes. The tests no longer put an overlay over the page,
// so runs can overlap (a category HTTP check and a single-node IP check, say): a probe that
// finds every slot busy waits for one to be freed instead of failing.
const NODE_TEST_CONCURRENCY = 10;
const NODE_TEST_SLOTS = 16;

// "TCPing" — v2rayNG's RealPingWorkerService.startTcping / SpeedtestManager.socketConnectTime:
// one plain TCP handshake to the node's server, 1 s timeout, and (being cheap) twice the
// concurrency of the real-delay test.
const TCPING_TIMEOUT_MS = 1000;
const TCPING_CONCURRENCY = NODE_TEST_CONCURRENCY * 2;

// "Check HTTP" = real delay, modelled on v2rayNG's RealPingWorkerService.startRealPing:
//   1. No TCP pre-check: the HTTP probe alone decides. A server that does not answer a quick
//      TCPing (slow handshake, CDN, resolver differences) can still carry traffic.
//   2. An isolated xray with no inbound. Its `observatory` dials the test URL through the node's
//      outbound by itself (routing bypassed) and `xhuskydg_helper obsprobe` reads the result over
//      xray's gRPC API (`api.listen`, only ObservatoryService enabled). Observatory selectors
//      match by tag PREFIX, so "proxy" also observes a chain's "proxy-hop1"; the result is picked
//      by exact tag. The observatory (Xray fork commit "observatory: probe twice on one
//      keep-alive connection", see docs/DEVELOPMENT.md §6.4) sends the probe request TWICE on one
//      connection and reports the faster one, like v2rayNG's measureInstDelay, so the TCP / proxy /
//      TLS handshakes are not counted.
//      Each request has a 5 s timeout, so OBS_WAIT_MS leaves room for both plus xray start-up.
//   3. The test URLs are v2rayNG's defaults (AppConfig.DELAY_TEST_URL / DELAY_TEST_URL2): an
//      HTTPS generate_204, timed on the second request (no handshake). A single-node
//      check retries with the second URL when the first fails (measureV2rayDelay's fallback); a
//      category check uses the first URL only, as v2rayNG's batch test does.
const OBS_SUBJECT = 'proxy';
const DELAY_TEST_URL = 'https://www.gstatic.com/generate_204';
const DELAY_TEST_URL2 = 'https://www.google.com/generate_204';
const OBS_WAIT_MS = 12000;
const _nodeTestSlotBusy = new Array(NODE_TEST_SLOTS).fill(false);
const _nodeTestSlotWaiters = [];

function _acquireTestSlot() {
    for (let i = 0; i < NODE_TEST_SLOTS; i++) {
        if (!_nodeTestSlotBusy[i]) { _nodeTestSlotBusy[i] = true; return Promise.resolve(i); }
    }
    return new Promise(resolve => _nodeTestSlotWaiters.push(resolve));
}

function _releaseTestSlot(slot) {
    if (slot < 0 || slot >= NODE_TEST_SLOTS) return;
    const next = _nodeTestSlotWaiters.shift();
    if (next) next(slot);                       // hand the slot straight to the next waiter
    else _nodeTestSlotBusy[slot] = false;
}

// config.v3.json has no fwmark: xray bypasses the tun by its uid. Removes every sockopt.mark === 255 (what config.v3.json
// required on each outbound) from an object, returns how many.
function _stripMark255(o) {
    if (Array.isArray(o)) return o.reduce((n, x) => n + _stripMark255(x), 0);
    if (!o || typeof o !== 'object') return 0;
    let n = 0;
    if (o.sockopt && typeof o.sockopt === 'object' && o.sockopt.mark === 255) { delete o.sockopt.mark; n++; }
    Object.keys(o).forEach(k => { n += _stripMark255(o[k]); });
    return n;
}
// Same on a JSON text; the text is returned untouched when there is nothing to remove or it is not JSON.
function _dropMark255Text(text) {
    try {
        const o = JSON.parse(text);
        return _stripMark255(o) ? JSON.stringify(o, null, 2) : text;
    } catch (e) { return text; }
}

// Non-root: a process without CAP_NET_ADMIN cannot set SO_MARK (EPERM on every dial), and the
// marks are meaningless there anyway (the app is outside the VPN), so probes drop them.
function _stripSockoptMarks(o) {
    if (Array.isArray(o)) { o.forEach(_stripSockoptMarks); return; }
    if (!o || typeof o !== 'object') return;
    if (o.sockopt && typeof o.sockopt === 'object') delete o.sockopt.mark;
    Object.keys(o).forEach(k => _stripSockoptMarks(o[k]));
}

// The node's generated xray config as text. Throws when the node cannot be converted.
function _resolveNodeConfigStr(node) {
    const s = _resolveXrayConfig(node.rawUri);
    const o = JSON.parse(s);
    if (o.error) throw new Error(o.error);
    return s;
}

// Where the node's traffic first leaves the device: { host, port, udp } or null.
// A chain's first hop is the one dialed directly, so that is the one tested.
// udp = the transport is not TCP (TCPing does not apply).
const _UDP_PROTOCOLS = ['wireguard', 'hysteria', 'masque'];
const _UDP_NETWORKS = ['kcp', 'mkcp', 'quic', 'hysteria', 'masque'];
function _nodeProbeTarget(cfg) {
    const outs = Array.isArray(cfg && cfg.outbounds) ? cfg.outbounds : [];
    const o = outs.find(x => x && x.tag === 'proxy-hop1') || outs.find(x => x && x.tag === OBS_SUBJECT) || outs[0];
    if (!o || !o.settings || typeof o.settings !== 'object') return null;
    const s = o.settings;
    let host, port, udp = false;
    if (Array.isArray(s.vnext) && s.vnext[0]) {
        host = s.vnext[0].address; port = s.vnext[0].port;
    } else if (Array.isArray(s.servers) && s.servers[0]) {
        host = s.servers[0].address; port = s.servers[0].port;
    } else if (Array.isArray(s.peers) && s.peers[0] && s.peers[0].endpoint) {
        const m = String(s.peers[0].endpoint).match(/^(.*):(\d+)$/);
        if (m) { host = m[1]; port = m[2]; }
        udp = true;
    } else if (s.address && s.port) {
        host = s.address; port = s.port;
    }
    host = unwrapIPv6(String(host || ''));
    port = parseInt(port, 10);
    if (!host || !(port > 0 && port < 65536)) return null;
    const ss = o.streamSettings || {};
    if (_UDP_PROTOCOLS.includes(o.protocol) || _UDP_NETWORKS.includes(ss.network)) udp = true;
    const alpn = ss.tlsSettings && ss.tlsSettings.alpn;
    if (Array.isArray(alpn) && alpn.length && alpn.every(a => String(a).trim().startsWith('h3'))) udp = true;
    return { host, port, udp };
}

// The IP address(es) to time, comma-separated, or '' when nothing could be resolved. tcping takes
// IPs only, so the lookup always happens here: IP literal, then dns.hosts, then `dnsjson` against
// explicit servers (whatever "Use system DNS resolver to resolve outbound domain" says).
async function _resolveDialHosts(baseCfgStr, target) {
    // Reserved local names (localdns, gateway.local, ...) are never looked up by a resolver:
    // map them to their known addresses, or to loopback.
    if (_isReservedLocalName(target.host)) {
        const name = String(target.host).toLowerCase();
        let ips = [];
        try {
            const cfg = JSON.parse(baseCfgStr);
            const h = (cfg.dns && cfg.dns.hosts && cfg.dns.hosts[name]) || DEFAULT_DNS_HOSTS[name];
            ips = (Array.isArray(h) ? h : [h]).filter(x => typeof x === 'string' && /^[0-9a-fA-F:.]+$/.test(x));
        } catch (e) { /* use the fallbacks below */ }
        if (!ips.length && (name === 'localdns' || name === 'dns-gateway.local')) ips = _getSystemDnsServers();
        if (!ips.length && typeof _localAddrCache !== 'undefined' && Array.isArray(_localAddrCache)) {
            ips = _localAddrCache.map(a => a.addr);
        }
        return (ips.length ? ips : ['127.0.0.1']).join(',');
    }
    if (isIpAddr(target.host)) return target.host;
    let name = target.host;
    try {
        const hosts = { ...DEFAULT_DNS_HOSTS, ...(JSON.parse(baseCfgStr).dns?.hosts || {}) };
        const h = [].concat(hosts[name] || hosts[name.toLowerCase()] || []);
        const ips = h.filter(x => typeof x === 'string' && isIpAddr(x));
        if (ips.length) return ips.join(',');
        if (typeof h[0] === 'string' && h[0].includes('.')) name = h[0];   // hosts alias to another domain
    } catch (e) { /* resolve the name below */ }
    // Remote WebUI: the browser has no dnsjson and no system DNS list. /api/tcping resolves names on
    // the device (root: DnsRefresh.resolveForTcping, non-root: InetAddress), so hand it the name.
    if (window.MV_REMOTE) return name;
    let servers = _getOutboundResolverServers();
    if (!servers.length) servers = _getSystemDnsServers();
    const timeout = new Promise(r => setTimeout(() => r([]), SYSDNS_PROBE_TIMEOUT_MS));
    const ips = await Promise.race([_resolveDomainCached(name, servers), timeout]);
    return ips.slice(0, 8).join(',');                          // the remote API caps the list at 8
}

// One TCP handshake timed by `xhuskydg_helper tcping`. Returns ms (>= 1), or -1 on failure.
async function _tcpPing(host, port, timeoutMs = TCPING_TIMEOUT_MS) {
    const out = await execShellAsync(
        `timeout ${Math.ceil(timeoutMs / 1000) + 4} ${shQuote(MODDIR + '/bin/xhuskydg_helper')} ` +
        `tcping ${shQuote(host)} ${port} ${timeoutMs} 2>/dev/null`
    );
    const ms = parseInt(out.split('\n').pop(), 10);
    return isNaN(ms) ? -1 : ms;
}

// Probe config for one isolated xray.
// mode 'socks' (Check IP): a throwaway socks-test-in inbound the app's HTTP bridge goes through.
// mode 'obs'   (Check HTTP): no inbound at all; xray's gRPC API listens on the same
//                            testIp:testPort and the observatory probes the node itself.
function _buildXrayTestInbound(baseCfgStr, slot, mode = 'socks', probeUrl = DELAY_TEST_URL) {
    const testIp = `127.17.1.${10 + slot}`;
    const testPort = 21000 + slot;
    // Probe configs contain the node's full credentials. They used to be
    // written to /dev at the default umask (0644, world-traversable dir);
    // they now live in the module's private tmpfs, 0600.
    const tmpFile = `${STUB_DIR}/run/nodetest/${slot}.json`;
    const xrayConfigObj = JSON.parse(baseCfgStr);
    if (xrayConfigObj.error) throw new Error(xrayConfigObj.error);
    if (mode === 'obs') {
        xrayConfigObj.inbounds = [];
        // Only ObservatoryService: HandlerService/StatsService would let any local process
        // that can reach the loopback port reconfigure or inspect the probe instance.
        xrayConfigObj.api = { tag: "api", listen: `${testIp}:${testPort}`, services: ["ObservatoryService"] };
        xrayConfigObj.observatory = {
            subjectSelector: [OBS_SUBJECT],
            probeUrl: probeUrl,
            probeInterval: "60s",
            enableConcurrency: true
        };
        delete xrayConfigObj.burstObservatory;   // a leastLoad policy group may have added one
    } else {
        xrayConfigObj.inbounds = [{
            tag: "socks-test-in",
            port: testPort,
            listen: testIp,
            protocol: "socks",
            settings: { auth: "noauth", udp: true }
        }];
    }
    // The probe only needs to reach the node: the user's (possibly huge) custom hosts list is
    // dropped and only the built-in resolver pins stay. The probe script passes the whole config
    // to `sh -c` as ONE argument, which fails outright beyond ~128 KB.
    if (xrayConfigObj.dns && typeof xrayConfigObj.dns === 'object') {
        xrayConfigObj.dns.hosts = { ...DEFAULT_DNS_HOSTS };
    }
    if (MV_NONROOT) _stripSockoptMarks(xrayConfigObj);
    return { testIp, testPort, tmpFile, configStr: JSON.stringify(xrayConfigObj) };
}

// Same DNS pins a real connect gets: the node's server domain, and `localdns` (the default
// outbound-resolve server, which the probe xray cannot resolve without this entry).
async function _pinProbeDns(configStr) {
    const pinned = await resolveOutboundViaSystemDns(configStr, {
        cache: true,
        timeoutMs: SYSDNS_PROBE_TIMEOUT_MS
    });
    return injectLocalDnsHost(pinned);
}

// Builds the probe script. The spawned xray is bounded three ways: an explicit
// kill, a `trap` covering the abnormal-exit paths, and an outer `timeout` in
// case the shell itself is torn down. Previously an interrupted probe left a
// root xray running with the node's credentials in memory.
// settleSec: how long to wait after spawning xray before innerCmd runs (obsprobe retries the
// connection itself, so the observatory path passes 0).
function _buildProbeScript(tmpFile, configB64, innerCmd, settleSec = 1) {
    return `
        umask 077
        mkdir -p ${shQuote(STUB_DIR + '/run/nodetest')} 2>/dev/null
        chmod 700 ${shQuote(STUB_DIR + '/run/nodetest')} 2>/dev/null
        XPID=""
        cleanup() { [ -n "$XPID" ] && kill -9 "$XPID" 2>/dev/null; rm -f ${shQuote(tmpFile)}; }
        trap cleanup EXIT HUP INT TERM
        printf '%s' ${shQuote(configB64)} | base64 -d > ${shQuote(tmpFile)}
        if [ -s ${shQuote(GEO_ASSETS_DIR + '/geoip.dat')} ] && [ -s ${shQuote(GEO_ASSETS_DIR + '/geosite.dat')} ]; then
            export XRAY_LOCATION_ASSET=${shQuote(GEO_ASSETS_DIR)}
        else
            export XRAY_LOCATION_ASSET=${shQuote(MODDIR + '/bin')}
        fi
        ${MV_NONROOT ? '' : MODDIR + '/bin/xhuskydg_helper runas '}${MODDIR}/bin/xray run -c ${shQuote(tmpFile)} >/dev/null 2>&1 &
        XPID=$!
        ${settleSec > 0 ? `sleep ${settleSec}` : ''}
        ${innerCmd}
        cleanup
        trap - EXIT
        printf '%s' "$RES"
    `;
}
// Probes whose request is made by the app (httpRequest through the probe's SOCKS inbound) only need
// the throwaway xray running: _startProbeXray() starts it and returns a handle for _stopProbeXray(),
// or '' when it could not be started. A watchdog kills it and deletes the config after
// PROBE_XRAY_TTL_S even if the WebUI never gets to _stopProbeXray(), so an interrupted probe cannot
// leave a root xray running with the node's credentials. The pid is checked against the config
// path before every kill, so a recycled pid is never hit.
const PROBE_XRAY_TTL_S = 40;
async function _startProbeXray(tmpFile, configB64) {
    const out = await execShellAsync(`
        umask 077
        mkdir -p ${shQuote(STUB_DIR + '/run/nodetest')} 2>/dev/null
        chmod 700 ${shQuote(STUB_DIR + '/run/nodetest')} 2>/dev/null
        printf '%s' ${shQuote(configB64)} | base64 -d > ${shQuote(tmpFile)}
        if [ -s ${shQuote(GEO_ASSETS_DIR + '/geoip.dat')} ] && [ -s ${shQuote(GEO_ASSETS_DIR + '/geosite.dat')} ]; then
            export XRAY_LOCATION_ASSET=${shQuote(GEO_ASSETS_DIR)}
        else
            export XRAY_LOCATION_ASSET=${shQuote(MODDIR + '/bin')}
        fi
        ${MV_NONROOT ? '' : MODDIR + '/bin/xhuskydg_helper runas '}${MODDIR}/bin/xray run -c ${shQuote(tmpFile)} >/dev/null 2>&1 &
        XPID=$!
        ( sleep ${PROBE_XRAY_TTL_S}
          grep -qa ${shQuote(tmpFile)} /proc/$XPID/cmdline 2>/dev/null && kill -9 $XPID 2>/dev/null
          rm -f ${shQuote(tmpFile)} ) >/dev/null 2>&1 &
        printf '%s %s' "$XPID" "$!"
    `);
    return /^\d+ \d+$/.test(out) ? out : '';
}

async function _stopProbeXray(handle, tmpFile) {
    const h = /^(\d+) (\d+)$/.exec(handle || '');
    if (!h) return;
    await execShellAsync(
        `grep -qa ${shQuote(tmpFile)} /proc/${h[1]}/cmdline 2>/dev/null && kill -9 ${h[1]} 2>/dev/null; ` +
        `kill -9 ${h[2]} 2>/dev/null; rm -f ${shQuote(tmpFile)}`
    );
}

// ---------------------------------------------------------------------------
// Per-node results. The tests no longer block the page, so the list can be re-rendered
// (expand/collapse, edit, reload...) while probes are still running. Results are therefore kept
// here and looked up by id when written, instead of holding on to a <span> that may already
// have been replaced; renderProfiles() restores them into the fresh spans.
// ---------------------------------------------------------------------------
const PING_MUTED = "var(--text-muted)";
const PING_GREEN = "var(--green, #00e676)";
const PING_RED = "var(--red, #ff1744)";

const _probeResults = new Map();   // "<category>\0<nodeId>" -> { text, color }
const _probeRun = new Map();       // same key -> id of the newest run (an older run's result is dropped)
let _probeRunCounter = 0;
const _runningCategoryTests = new Set();   // "<mode>\0<category>"

function _pingKey(category, nodeId) { return category + '\u0000' + nodeId; }

function _setPingResult(category, nodeId, text, color) {
    const r = { text, color };
    _probeResults.set(_pingKey(category, nodeId), r);
    const span = document.getElementById(`ping-${category}-${nodeId}`);
    if (span) { span.innerText = r.text; span.style.color = r.color; }
}

function _restorePingResult(span, category, nodeId) {
    const r = _probeResults.get(_pingKey(category, nodeId));
    if (r) { span.innerText = r.text; span.style.color = r.color; }
}

// TCPing: one handshake to the node's server. UDP-based nodes have no TCP port to time -> N/A.
async function _runTcping(node, show, log) {
    let baseCfgStr, target;
    try {
        baseCfgStr = _resolveNodeConfigStr(node);
        target = _nodeProbeTarget(JSON.parse(baseCfgStr));
    } catch (e) { show("?", PING_RED); return; }
    if (!target || target.udp) { show("N/A", PING_MUTED); return; }
    const host = await _resolveDialHosts(baseCfgStr, target);
    _logDial(log, target, host);
    if (!host) { show("?", PING_RED); return; }
    const ms = await _tcpPing(host, target.port, TCPING_TIMEOUT_MS);
    log(`tcping: ${ms >= 0 ? ms + 'ms' : 'failed'}`);
    if (ms >= 0) show(`${ms}ms`, PING_GREEN); else show("?", PING_RED);
}

// One real-delay attempt against one URL. Returns ms, or -1.
async function _runObsProbe(baseCfgStr, probeUrl) {
    const slot = await _acquireTestSlot();
    try {
        let built;
        try {
            built = _buildXrayTestInbound(baseCfgStr, slot, 'obs', probeUrl);
        } catch (e) { return -1; }
        const { testIp, testPort, tmpFile, configStr } = built;

        // If "system DNS resolver for outbound" is enabled, resolve the node's server
        // domain with the device DNS first and pin it in dns.hosts of the probe config
        // (same as before a normal connect). Best effort: on any failure the probe config
        // is used as-is.
        const finalConfig = await _pinProbeDns(configStr);
        const configB64 = utoa(finalConfig);

        // obsprobe prints lines of "<tag>\t<alive 0|1>\t<delay ms>" from the observatory.
        const innerCmd = `RES=$(${shQuote(MODDIR + '/bin/xhuskydg_helper')} obsprobe ${testIp}:${testPort} ` +
            `${OBS_WAIT_MS} ${OBS_SUBJECT} 2>/dev/null)`;

        // Hard ceiling on the whole probe so a wedged xray cannot hold the slot — or a root
        // process — indefinitely.
        const output = await execShellAsync(
            `timeout 15 sh -c ${shQuote(_buildProbeScript(tmpFile, configB64, innerCmd, 0))}`
        );
        const row = output.split('\n').map(l => l.trim().split('\t')).find(f => f[0] === OBS_SUBJECT);
        const ms = row ? parseInt(row[2], 10) : NaN;
        return (row && row[1] === '1' && !isNaN(ms) && ms >= 0) ? Math.max(ms, 1) : -1;
    } finally {
        _releaseTestSlot(slot);
    }
}

// Check HTTP (real delay): the observatory probe only, no TCPing (see the block comment above).
async function _runRealDelay(node, show, fallback, log) {
    let baseCfgStr, target;
    try {
        baseCfgStr = _resolveNodeConfigStr(node);
        target = _nodeProbeTarget(JSON.parse(baseCfgStr));
    } catch (e) { show("?", PING_RED); return; }

    if (target) log(`server: ${target.host}:${target.port}`);

    const urls = fallback ? [DELAY_TEST_URL, DELAY_TEST_URL2] : [DELAY_TEST_URL];
    let ms = -1;
    for (const url of urls) {
        ms = await _runObsProbe(baseCfgStr, url);
        log(`http ${url}: ${ms >= 0 ? ms + 'ms' : 'failed'}`);
        if (ms >= 0) break;
    }
    if (ms >= 0) show(`${ms}ms`, PING_GREEN); else show("?", PING_RED);
}

// Check IP: the egress address, fetched by the HTTP bridge through a throwaway socks inbound
// (the observatory cannot return a body).
async function _runIpCheck(node, show, log) {
    let baseCfgStr;
    try { baseCfgStr = _resolveNodeConfigStr(node); } catch (e) { show("?", PING_RED); return; }

    const slot = await _acquireTestSlot();
    try {
        let built;
        try {
            built = _buildXrayTestInbound(baseCfgStr, slot, 'socks');
        } catch (e) { show("?", PING_RED); return; }
        const { testIp, testPort, tmpFile, configStr } = built;

        const finalConfig = await _pinProbeDns(configStr);
        const configB64 = utoa(finalConfig);
        const probe = await _startProbeXray(tmpFile, configB64);
        if (!probe) { log('xray: could not start'); show("?", PING_RED); return; }
        let ip = '';
        try {
            // xray needs a moment to open its inbound, so a refused connection is retried.
            for (let i = 0; i < 4 && !ip; i++) {
                const r = await httpRequest({
                    url: 'https://icanhazip.com',
                    socks: `${testIp}:${testPort}`,
                    timeoutMs: 3000
                });
                ip = r.ok ? r.body.trim() : '';
                if (!ip) log(`ip request #${i + 1}: ${r.error || 'HTTP ' + r.status}`);
                if (!ip && i < 3) await _sleep(500);
            }
        } finally {
            await _stopProbeXray(probe, tmpFile);
        }
        if (/^[0-9a-fA-F:.]{3,45}$/.test(ip)) show(ip, PING_GREEN); else show("?", PING_RED);
    } finally {
        _releaseTestSlot(slot);
    }
}

// Runs one test against a node. mode: 'tcp' (TCPing) | 'http' (real delay) | 'ip' (egress IP).
// opts.fallback: real delay also tries the second URL.
// Starting a test on a node that is still being tested replaces the older run's result.
async function _execNodeProbe(node, category, mode, opts = {}) {
    const key = _pingKey(category, node.id);
    const run = ++_probeRunCounter;
    _probeRun.set(key, run);
    const log = opts.log ? (line) => opts.log.push('  ' + line) : () => {};
    const show = (text, color) => {
        if (text !== "...") log(`=> ${text}`);
        if (_probeRun.get(key) === run) _setPingResult(category, node.id, text, color);
    };
    show("...", PING_MUTED);
    try {
        if (mode === 'tcp') await _runTcping(node, show, log);
        else if (mode === 'http') await _runRealDelay(node, show, !!opts.fallback, log);
        else await _runIpCheck(node, show, log);
    } catch (e) {
        console.warn('[probe] failed', mode, e);
        log(`error: ${e && e.message || e}`);
        show("?", PING_RED);
    }
}

const _TEST_TOAST_KEY = { tcp: 'toast_tcping', http: 'toast_check_http', ip: 'toast_check_ip' };

const _TEST_LOG_MODE_KEY = { tcp: 'menu_tcping', http: 'menu_check_http', ip: 'menu_check_ip' };

// What is about to be dialed.
function _logDial(log, target, host) {
    log(`server: ${target.host}:${target.port}`);
    log(host ? `resolve: ${host}` : 'resolve: failed');
}

function showTestLog(title, text) {
    document.getElementById('test-log-title').textContent = title;
    document.getElementById('test-log-body').textContent = text;
    document.getElementById('test-log-overlay').style.display = 'flex';
}

function closeTestLog() {
    document.getElementById('test-log-overlay').style.display = 'none';
}

function copyTestLog() {
    navigator.clipboard.writeText(document.getElementById('test-log-body').textContent).then(
        () => showToast(t('testlog_copied'), 'success'),
        () => showToast(t('toast_log_copy_fail'), 'error')
    );
}

// Whole category. A category already running the same test is left alone.
async function _pingCategory(category, mode) {
    const catData = profiles[category];
    if (!catData || !catData.nodes || catData.nodes.length === 0) return;
    const guard = mode + '\u0000' + category;
    if (_runningCategoryTests.has(guard)) return;
    _runningCategoryTests.add(guard);
    try {
        const limit = mode === 'tcp' ? TCPING_CONCURRENCY : NODE_TEST_CONCURRENCY;
        // One buffer per node, so concurrent tests do not interleave their lines.
        const nodes = catData.nodes.filter(n => !_isGroupNode(n));
        const logs = nodes.map(n => [`[${n.remark || n.name || n.id}]`]);
        await parallelWithLimit(nodes.map((node, i) => ({ node, log: logs[i] })), limit,
            ({ node, log }) => _execNodeProbe(node, category, mode, { fallback: false, log }));
        return logs.map(l => l.join('\n')).join('\n\n');
    } finally {
        _runningCategoryTests.delete(guard);
    }
}

// Menu entry points. No overlay: the page stays usable, each node shows "..." until its
// result arrives, and a category run announces itself with a toast.
async function runCategoryTest(event, category, mode) {
    closeAllMenus();
    if (_runningCategoryTests.has(mode + '\u0000' + category)) return;
    showToast(`${t(_TEST_TOAST_KEY[mode])}${category}...`, 'info');
    const log = await _pingCategory(category, mode);
    if (log && window.MVTheme?.get().testLog) showTestLog(`${t(_TEST_LOG_MODE_KEY[mode])} - ${category}`, log);
}

async function runNodeTest(event, category, nodeId, mode) {
    closeAllMenus();
    const node = profiles[category]?.nodes?.find(n => n.id === nodeId);
    if (!node || _isGroupNode(node)) return;
    await _execNodeProbe(node, category, mode, { fallback: true });
}

// ---------------------------------------------------------------------------
// Country flags. The exit country of a node comes from Cloudflare's trace
// (https://cloudflare.com/cdn-cgi/trace, field "loc") fetched THROUGH the node with the HTTP bridge, the
// same way "Check IP" does. The flag is stored on the node (node.loc = lowercase ISO code) and
// drawn to the left of its name on a canvas; "?" stands for a failed lookup.
// - "Auto get flags" (App settings, on by default) fetches the missing ones after an import.
// - The category / node menu entry "Get flag" works whatever that switch says.
// ---------------------------------------------------------------------------
const FLAG_TRACE_URL = 'https://cloudflare.com/cdn-cgi/trace';
const FLAG_RETRY_AFTER_MS = 6 * 60 * 60 * 1000;    // auto mode: a node whose lookup failed waits this long
const FLAG_AUTO_KEY = 'mv_auto_flag';
const _flagRunning = new Set();                      // "<category>\0<nodeId>" currently being looked up

function isAutoFlagEnabled() {
    try { return localStorage.getItem(FLAG_AUTO_KEY) !== '0'; } catch (e) { return true; }
}

function _flagCode(loc) {
    const c = String(loc || '').trim().toLowerCase();
    return /^[a-z]{2}$/.test(c) ? c : '';
}

// Flags are the system's flag emoji drawn on a canvas, so no image files are shipped. A system
// without that emoji (e.g. desktop Windows on the remote WebUI) gets the country code instead.
const FLAG_W = 24, FLAG_H = 18;

function _drawFlag(canvas, loc) {
    const code = _flagCode(loc);
    if (canvas.dataset.code === code) return;
    canvas.dataset.code = code;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(FLAG_W * dpr);
    canvas.height = Math.round(FLAG_H * dpr);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (code && _drawFlagEmoji(ctx, canvas, code)) return;

    ctx.clearRect(0, 0, FLAG_W, FLAG_H);
    ctx.fillStyle = 'rgba(128,128,128,0.25)';
    ctx.fillRect(0, 0, FLAG_W, FLAG_H);
    ctx.fillStyle = '#888';
    ctx.font = 'bold 11px sans-serif';
    ctx.fillText(code ? code.toUpperCase() : '?', FLAG_W / 2, FLAG_H / 2 + 0.5);
}

function _drawFlagEmoji(ctx, canvas, code) {
    // "vn" -> the two regional indicator symbols V + N
    const chars = Array.from(code, c => String.fromCodePoint(0x1F1E6 + c.charCodeAt(0) - 97));
    ctx.font = '20px "Apple Color Emoji","Noto Color Emoji",sans-serif';
    ctx.fillStyle = '#000';
    // Unsupported pairs show as two separate letters, about twice as wide as one.
    const width = ctx.measureText(chars.join('')).width;
    if (width > ctx.measureText(chars[0]).width * 1.8) return false;
    ctx.fillText(chars.join(''), FLAG_W / 2, FLAG_H / 2 + 1, FLAG_W);
    // A real flag has colour; plain black glyphs mean there is no colour emoji for it.
    const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] > 200 && Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) > 40) return true;
    }
    return false;
}

// The <canvas> shown left of a node name.
function _mkFlagImg(node) {
    const canvas = document.createElement('canvas');
    canvas.className = 'node-flag';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.dataset.nodeId = node.id;
    _drawFlag(canvas, node.loc);
    return canvas;
}

// Redraws the flag of one node in place (the list may have been re-rendered meanwhile).
function _refreshFlagImg(category, node) {
    const group = Array.from(document.querySelectorAll('.category-group'))
        .find(g => g.dataset.category === category);
    const canvas = group && Array.from(group.querySelectorAll('canvas.node-flag'))
        .find(i => i.dataset.nodeId === node.id);
    if (canvas) _drawFlag(canvas, node.loc);
}

// Pulls the country out of the trace text ("loc=VN"). Returns '' when absent / not a country.
function _parseTraceLoc(text) {
    const m = /^loc=([A-Za-z]{2})\s*$/m.exec(String(text || ''));
    if (!m) return '';
    const c = m[1].toLowerCase();
    return (c === 'xx' || c === 't1') ? '' : c;      // XX = unknown, T1 = Tor
}

// Fetches the exit country of a node. Returns the lowercase code, or '' on any failure.
async function _fetchNodeLoc(node) {
    let baseCfgStr, target;
    try {
        baseCfgStr = _resolveNodeConfigStr(node);
        target = _nodeProbeTarget(JSON.parse(baseCfgStr));
    } catch (e) { return ''; }

    // A dead server fails fast instead of starting xray and waiting out the request.
    if (target && !target.udp) {
        const host = await _resolveDialHosts(baseCfgStr, target);
        // unresolved here -> no pre-check, xray may still resolve it with its own DNS
        if (host && await _tcpPing(host, target.port, TCPING_TIMEOUT_MS * 2) < 0) return '';
    }

    const slot = await _acquireTestSlot();
    try {
        let built;
        try { built = _buildXrayTestInbound(baseCfgStr, slot, 'socks'); } catch (e) { return ''; }
        const { testIp, testPort, tmpFile, configStr } = built;
        const finalConfig = await _pinProbeDns(configStr);
        const configB64 = utoa(finalConfig);
        const probe = await _startProbeXray(tmpFile, configB64);
        if (!probe) return '';
        let text = '';
        try {
            // xray needs a moment to open its inbound, so the request is retried a few times.
            for (let i = 0; i < 4; i++) {
                const r = await httpRequest({
                    url: FLAG_TRACE_URL,
                    socks: `${testIp}:${testPort}`,
                    maxRedirects: 2,
                    timeoutMs: 4000
                });
                if (r.ok && /loc=/.test(r.body)) { text = r.body; break; }
                if (i < 3) await _sleep(1000);
            }
        } finally {
            await _stopProbeXray(probe, tmpFile);
        }
        return _parseTraceLoc(text);
    } catch (e) {
        console.warn('[flag] lookup failed', e);
        return '';
    } finally {
        _releaseTestSlot(slot);
    }
}

// Looks up one node and stores the result. manual = from the menu (always runs).
async function _runFlagLookup(category, node) {
    if (!node || _isGroupNode(node)) return;
    const key = _pingKey(category, node.id);
    if (_flagRunning.has(key)) return;
    _flagRunning.add(key);
    try {
        const loc = await _fetchNodeLoc(node);
        // The node may have been deleted / replaced while the probe ran.
        const live = profiles[category]?.nodes?.find(n => n.id === node.id);
        if (!live) return;
        if (loc) { live.loc = loc; delete live.locFail; }
        else { delete live.loc; live.locFail = Date.now(); }
        saveProfiles();
        _refreshFlagImg(category, live);
    } finally {
        _flagRunning.delete(key);
    }
}

function _needsFlag(node, force) {
    if (!node || _isGroupNode(node)) return false;
    if (force) return true;
    if (_flagCode(node.loc)) return false;
    return !(node.locFail && Date.now() - node.locFail < FLAG_RETRY_AFTER_MS);
}

// Fetches the flags of a whole category. force = from the menu (redo all, ignore the switch).
async function fetchCategoryFlags(category, force) {
    if (!force && !isAutoFlagEnabled()) return;
    const nodes = (profiles[category]?.nodes || []).filter(n => _needsFlag(n, force));
    if (nodes.length === 0) return;
    await parallelWithLimit(nodes, NODE_TEST_CONCURRENCY, (n) => _runFlagLookup(category, n));
}

// Called after nodes were added / replaced. Does nothing when auto flags are switched off.
function autoFetchFlags(categories) {
    if (!isAutoFlagEnabled()) return;
    (Array.isArray(categories) ? categories : [categories]).forEach(c => {
        if (c && profiles[c]) fetchCategoryFlags(c, false).catch(e => console.warn('[flag]', e));
    });
}

async function runCategoryFlags(event, category) {
    closeAllMenus();
    if (!profiles[category]) return;
    showToast(`${t('toast_get_flag')}${category}...`, 'info');
    await fetchCategoryFlags(category, true);
}

async function runNodeFlag(event, category, nodeId) {
    closeAllMenus();
    const node = profiles[category]?.nodes?.find(n => n.id === nodeId);
    if (!node || _isGroupNode(node)) return;
    await _runFlagLookup(category, node);
}

async function parallelWithLimit(items, limit, fn) {
    const promises = [];
    const executing = new Set();
    
    for (const item of items) {
        const p = Promise.resolve().then(() => fn(item));
        promises.push(p);
        executing.add(p);
        
        const clean = () => executing.delete(p);
        p.then(clean, clean);
        
        if (executing.size >= limit) {
            await Promise.race(executing);
        }
    }
    return Promise.all(promises);
}

function _logClassifyLine(text) {
    const t = text.toLowerCase();
    if (/\berror\b/.test(t))   return 'error';
    if (/\bwarning\b/.test(t)) return 'warning';
    if (/\bdebug\b/.test(t))   return 'debug';
    // Xray access log: looks like "2024/01/01 00:00:00 accepted tcp:..."
    if (/accepted|rejected/.test(t)) return 'access';
    return 'info';
}

function _logRenderLines() {
    const output = document.getElementById('log-output');
    const emptyState = document.getElementById('log-empty-state');
    if (!output) return;

    if (_logAllLines.length === 0) {
        emptyState && (emptyState.style.display = '');
        // clear existing line nodes
        output.querySelectorAll('.log-line').forEach(el => el.remove());
        document.getElementById('log-line-count').textContent = '— lines';
        _logLineBase = 0;
        return;
    }

    emptyState && (emptyState.style.display = 'none');

    // Diff: only append new lines (avoid full re-render flicker)
    const existingCount = output.querySelectorAll('.log-line').length;
    const newLines = _logAllLines.slice(existingCount);

    newLines.forEach((text, i) => {
        const lineNum = _logLineBase + existingCount + i + 1;
        const level = _logClassifyLine(text);
        const div = document.createElement('div');
        div.className = `log-line log-line--${level}${level === 'access' ? ' log-line--access' : ''}`;
        div.dataset.level = level;

        // apply current filter
        if (_logCurrentFilter !== 'all' && _logCurrentFilter !== level) {
            div.classList.add('log-hidden');
        }

        const numSpan = document.createElement('span');
        numSpan.className = 'log-line-num';
        numSpan.textContent = lineNum;

        const txtSpan = document.createElement('span');
        txtSpan.className = 'log-line-text';
        txtSpan.textContent = text;

        div.appendChild(numSpan);
        div.appendChild(txtSpan);
        output.appendChild(div);
    });

    // Update line count
    const visibleCount = output.querySelectorAll('.log-line:not(.log-hidden)').length;
    document.getElementById('log-line-count').textContent =
        `${_logAllLines.length} lines${_logCurrentFilter !== 'all' ? ` (${visibleCount} shown)` : ''}`;

    // Auto-scroll to bottom if tail mode is on
    if (_logTailEnabled) {
        output.scrollTop = output.scrollHeight;
    }
}

// `proxy_control log_read N` always returns the LAST N lines, so once the log is
// longer than N the window slides: old lines fall off the front while new ones
// appear at the back. Returns how many lines to drop from the front of `oldL`
// so that what remains is a prefix of `newL`, or -1 if they don't line up
// (log flushed / xray restarted / window grew past what we have).
function _logSlideOffset(oldL, newL) {
    const n = oldL.length;
    for (let k = 0; k < n; k++) {
        const m = n - k;
        if (m > newL.length || oldL[k] !== newL[0]) continue;
        let ok = true;
        for (let j = 1; j < m; j++) {
            if (oldL[k + j] !== newL[j]) { ok = false; break; }
        }
        if (ok) return k;
    }
    return -1;
}

function refreshLog() {
    const tailLines = document.getElementById('log-tail-lines')?.value || 200;
    const btn = document.getElementById('btn-log-refresh');
    btn && btn.querySelector('svg') && btn.classList.add('spinning');

    const dot = document.getElementById('log-status-dot');

    const nLines = Math.max(1, Math.min(5000, parseInt(tailLines, 10) || 200));
    // Root: the service's in-RAM ring buffer. Non-root: tail the log file the VpnService writes
    // inside the app's own directory.
    const readCmd = MV_NONROOT
        ? `tail -n ${nLines} ${shQuote(LOG_FILE)} 2>/dev/null`
        : `${MODDIR}/bin/xhuskydg_helper proxy_control log_read ${nLines}`;
    execShell(
        readCmd,
        (output) => {
            btn && btn.classList.remove('spinning');

            if (!output || !output.trim()) {
                _logAllLines = [];
                _logRenderLines();
                dot && dot.classList.remove('live');
                return;
            }

            const newLines = output.split('\n').filter(l => l.length > 0);

            // Reconcile with what's already on screen. The old code only
            // appended lines past the current count, so with a full N-line
            // window nothing new was ever rendered.
            const logOut = document.getElementById('log-output');
            const drop = _logSlideOffset(_logAllLines, newLines);
            if (drop < 0) {
                // No overlap: log flushed, xray restarted, or the window grew.
                logOut?.querySelectorAll('.log-line').forEach(el => el.remove());
                _logAllLines = [];
                _logLineBase = 0;
            } else if (drop > 0) {
                // Window slid: drop the oldest `drop` lines from the top.
                const nodes = logOut ? logOut.querySelectorAll('.log-line') : [];
                for (let i = 0; i < drop && i < nodes.length; i++) nodes[i].remove();
                _logAllLines = _logAllLines.slice(drop);
                _logLineBase += drop;
            }

            _logAllLines = newLines;
            _logRenderLines();
            dot && dot.classList.add('live');
        }
    );
}

function startLogAutoRefresh() {
    stopLogAutoRefresh();
    refreshLog();
    const isEnabled = document.getElementById('log-autorefresh-toggle')?.checked ?? false;
    if (!isEnabled) return;
    const interval = parseInt(document.getElementById('log-autorefresh-interval')?.value || 5000);
    _logAutoRefreshTimer = setInterval(refreshLog, interval);
}

function stopLogAutoRefresh() {
    if (_logAutoRefreshTimer) {
        clearInterval(_logAutoRefreshTimer);
        _logAutoRefreshTimer = null;
    }
    const dot = document.getElementById('log-status-dot');
    dot && dot.classList.remove('live');
}

function toggleLogAutoRefresh() {
    const isEnabled = document.getElementById('log-autorefresh-toggle')?.checked;
    if (isEnabled) {
        startLogAutoRefresh();
    } else {
        stopLogAutoRefresh();
    }
}

function updateLogRefreshInterval() {
    const isEnabled = document.getElementById('log-autorefresh-toggle')?.checked;
    if (isEnabled) startLogAutoRefresh();
}

function toggleLogTail() {
    _logTailEnabled = !_logTailEnabled;
    const btn = document.getElementById('btn-log-tail');
    if (btn) {
        btn.dataset.active = _logTailEnabled ? 'true' : 'false';
        btn.title = _logTailEnabled ? 'Auto-scroll ON' : 'Auto-scroll OFF';
    }
    if (_logTailEnabled) {
        const output = document.getElementById('log-output');
        output && (output.scrollTop = output.scrollHeight);
    }
}

function changeLogFontSize(delta) {
    _logFontSize = Math.min(24, Math.max(8, _logFontSize + delta));
    const output = document.getElementById('log-output');
    if (output) output.style.setProperty('--log-font-size', _logFontSize + 'px');
    const label = document.getElementById('log-fontsize-value');
    if (label) label.textContent = _logFontSize;
}

function toggleLogWrap() {
    _logWrapEnabled = !_logWrapEnabled;
    const output = document.getElementById('log-output');
    if (output) output.classList.toggle('log-wrap', _logWrapEnabled);
    const btn = document.getElementById('btn-log-wrap');
    if (btn) {
        btn.dataset.active = _logWrapEnabled ? 'true' : 'false';
        btn.title = _logWrapEnabled ? 'Word wrap ON' : 'Word wrap OFF';
    }
}

function setLogFilter(level) {
    _logCurrentFilter = level;

    // Update chip active state
    document.querySelectorAll('.log-filter-chip').forEach(chip => {
        chip.classList.toggle('active', chip.dataset.level === level);
    });

    // Show/hide lines
    document.querySelectorAll('#log-output .log-line').forEach(line => {
        const lineLevel = line.dataset.level;
        if (level === 'all' || lineLevel === level) {
            line.classList.remove('log-hidden');
        } else {
            line.classList.add('log-hidden');
        }
    });

    // Update count
    const total = _logAllLines.length;
    const visible = document.querySelectorAll('#log-output .log-line:not(.log-hidden)').length;
    const countEl = document.getElementById('log-line-count');
    if (countEl) {
        countEl.textContent = `${total} lines${level !== 'all' ? ` (${visible} shown)` : ''}`;
    }
}

function clearLogView() {
    const flushCmd = MV_NONROOT
        ? `: > ${shQuote(LOG_FILE)}`
        : `${MODDIR}/bin/xhuskydg_helper proxy_control log_flush`;
    execShell(flushCmd, () => {
        _logAllLines = [];
        _logLineBase = 0;
        document.getElementById('log-output')?.querySelectorAll('.log-line')
            .forEach(el => el.remove());
        const emptyState = document.getElementById('log-empty-state');
        emptyState && (emptyState.style.display = '');
        document.getElementById('log-line-count').textContent = '— lines';
        showToast(t('toast_log_cleared'), 'info');
    });
}

function copyLogToClipboard() {
    const text = _logAllLines.join('\n');
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
        showToast(t('toast_log_copied'), 'success');
    }).catch(() => {
        showToast(t('toast_log_copy_fail'), 'error');
    });
}

/* ===== Traffic monitor =====
 *
 * One tab with two sub-tabs and one poller (the timer reads only what the visible sub-tab needs):
 *
 *   "Tunnel" (tun)  Everything that crosses xraytun0, once per second: speed chart and totals.
 *     root          /sys/class/net/xraytun0/statistics/{tx,rx}_bytes through a plain `cat`. No
 *                   iptables involved, so a 1 s cadence stays cheap.
 *     non-root      the host (KsuBridge.trafficStats) reads the VPN interface counters through
 *                   Android's TrafficStats API. There is no per-IP data without root.
 *   "Devices" (ip) Root only. Independent of xraytun0 and of the proxy: the service
 *                   (native/jni/service/traffic.c) counts every hotspot / LAN client at the phone's
 *                   own door. Upload = packets that arrive on the hotspot interface (mangle
 *                   PREROUTING, chain MV2R_HS_UP, `-i <ap-if> -s <ip>`); download = packets that
 *                   leave through it (mangle POSTROUTING, chain MV2R_HS_DN, `-o <ap-if> -d <ip>`).
 *                   Clients come from the neighbour table. The kernel counts per IP, so the WebUI
 *                   folds the IPs that share a MAC address into one device. The on / off switch
 *                   lives in the service (`traffic_start` / `traffic_stop`, persistent): the
 *                   snapshot's `O` line says which it is, and while off no rule is in the kernel.
 *
 * Polling runs only while the Traffic tab is visible (see switchTab / _suspendBackgroundWork).
 * In root mode the rules stay in the kernel until "Stop counting" or uninstall.sh removes them.
 */
const TMON_POLL_MS = 1000;       // Tunnel sub-tab: xraytun0 totals, once per second
const TMON_IP_POLL_MS = 2000;    // Devices sub-tab: iptables snapshot, heavier than a sysfs read
const TMON_MAX_SAMPLES = 120;    // chart window: 2 minutes at 1 s
const TMON_MAX_ROWS = 100;
const TMON_IFACE = 'xraytun0';
let _tmonTimer = null;
let _tmonBusy = false;
let _tmonCounting = true;       // root: false = rules removed, the per-device list is empty
let _tmonPrev = null;           // Tunnel: { t, haveTun, tx, rx } of the previous sample
let _tmonIpPrev = null;         // Devices: { t, ips } of the previous snapshot
let _tmonHist = [];             // [{ up, down }] in bytes/s, newest last
// ip -> MAC, last seen. The neighbour table forgets idle clients, but the kernel counter of their
// IP does not, so a device would fall apart into bare IPs once its entry expired.
let _tmonMacMemo = {};

// Which sub-tab is showing ('tun' | 'ip'); remembered while the user is on other tabs.
let _tmonSub = 'tun';

// The visible sub-tab, or null while the Traffic tab itself is not the active one.
function _activeTrafficTab() {
    return document.querySelector('.tab-content.active')?.id === 'tab-traffic' ? _tmonSub : null;
}

function _isTrafficTabActive() {
    return _activeTrafficTab() !== null;
}

function _tmonSyncSubtabs() {
    for (const name of ['tun', 'ip']) {
        const on = name === _tmonSub;
        const btn = document.getElementById('traffic-subtab-' + name);
        if (btn) {
            btn.classList.toggle('active', on);
            btn.setAttribute('aria-selected', on ? 'true' : 'false');
        }
        document.getElementById('traffic-pane-' + name)?.classList.toggle('active', on);
    }
}

function switchTrafficSub(name) {
    if ((name !== 'tun' && name !== 'ip') || name === _tmonSub) return;
    _tmonSub = name;
    _tmonSyncSubtabs();
    // each sub-tab reads a different source, at a different cadence
    if (_isTrafficTabActive()) startTrafficMonitor();
}

function fmtTrafficBytes(n) {
    if (!Number.isFinite(n) || n < 0) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = n, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    const txt = i === 0 ? String(Math.round(v)) : v.toFixed(v >= 100 ? 0 : (v >= 10 ? 1 : 2));
    return txt + ' ' + units[i];
}

function fmtTrafficRate(n) {
    return Number.isFinite(n) ? fmtTrafficBytes(n) + '/s' : '—';
}

// Snapshot written by the service's `traffic_poll` / `traffic_readonly` verbs (traffic.c):
//   T <tx> <rx>               tun byte counters, -1 when the interface is absent
//   O <0|1>                   per-device counting is on / off (the service keeps the switch)
//   E <4|6>                   the iptables table of that family could not be loaded / edited
//   R <src> <pkts> <bytes>    one line per client rule: packets that came in on the hotspot interface
//   D <dst> <pkts> <bytes>    the same for download (packets that left through the hotspot interface)
//   H <if> <rx> <tx>          byte counters of a hotspot interface itself
//   M <ip> <mac>              neighbour with a link-layer address
//   B <mac>                   blocked device
//   L <mac|*> <bytes>         traffic limit ("*" = every device without its own)
//   Q <4|6> <mac> <bytes>     quota the kernel has left for that device and family
const _TMON_MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
let _tmonCtl = { blocked: new Set(), limit: {}, quota: {} };   // latest B / L / Q lines
const TMON_FILE = `${STUB_DIR}/run/traffic`;

function _tmonVerb(verb) {
    return `${MODDIR}/bin/xhuskydg_helper proxy_control ${verb}`;
}

function _tmonParse(out) {
    const r = { tx: NaN, rx: NaN, on: null, err: false, all: 0, ips: {}, self: new Set(), mac: {},
        blocked: new Set(), limit: {}, quota: {}, dips: {}, dall: 0 };
    for (const raw of String(out || '').split('\n')) {
        const p = raw.trim().split(/\s+/);
        switch (p[0]) {
            case 'T': r.tx = parseInt(p[1], 10); r.rx = parseInt(p[2], 10); break;
            case 'O': r.on = p[1] === '1'; break;
            case 'E': r.err = true; break;
            case 'R': {
                const bytes = parseInt(p[3], 10);
                if (!p[1] || !Number.isFinite(bytes)) break;
                if (p[1] === '*') r.all += bytes;
                else r.ips[p[1]] = (r.ips[p[1]] || 0) + bytes;
                break;
            }
            case 'D': {                                    // the way back (download), same shape as R
                const bytes = parseInt(p[3], 10);
                if (!p[1] || !Number.isFinite(bytes)) break;
                if (p[1] === '*') r.dall += bytes;
                else r.dips[p[1]] = (r.dips[p[1]] || 0) + bytes;
                break;
            }
            case 'S': if (p[1]) r.self.add(p[1]); break;
            case 'M': if (p[1] && p[2]) r.mac[p[1]] = p[2]; break;
            case 'B': if (_TMON_MAC_RE.test(p[1] || '')) r.blocked.add(p[1]); break;
            case 'L': {
                const v = Number(p[2]);
                if ((p[1] === '*' || _TMON_MAC_RE.test(p[1] || '')) && Number.isFinite(v) && v > 0) r.limit[p[1]] = v;
                break;
            }
            case 'Q': {                                    // Q <4|6> <mac> <bytes the kernel still allows>
                const left = Number(p[3]);
                if ((p[1] === '4' || p[1] === '6') && _TMON_MAC_RE.test(p[2] || '') && Number.isFinite(left)) {
                    (r.quota[p[2]] = r.quota[p[2]] || {})[p[1]] = left;
                }
                break;
            }
        }
    }
    return r;
}

// Called when the Traffic tab is opened and whenever its sub-tab changes.
function startTrafficMonitor() {
    _tmonHist = [];
    _tmonSyncSubtabs();
    const acts = document.getElementById('traffic-root-actions');
    if (acts) acts.style.display = MV_NONROOT ? 'none' : '';
    renderTrafficChart();
    startTrafficPolling();
}

function startTrafficPolling() {
    stopTrafficPolling();
    // A sample taken before a pause would turn the pause into one long, flat "second".
    _tmonPrev = null;
    _tmonIpPrev = null;
    pollTraffic();
    const ms = _activeTrafficTab() === 'ip' ? TMON_IP_POLL_MS : TMON_POLL_MS;
    _tmonTimer = setInterval(pollTraffic, ms);
}

function stopTrafficPolling() {
    if (_tmonTimer) {
        clearInterval(_tmonTimer);
        _tmonTimer = null;
    }
    for (const id of ['traffic-status-dot', 'traffic-ip-dot']) {
        const dot = document.getElementById(id);
        dot && dot.classList.remove('live');
    }
}

function pollTraffic() {
    if (_tmonBusy) return;
    const tab = _activeTrafficTab();
    if (!tab) return;
    if (tab === 'ip') {
        pollTrafficIps();
        return;
    }
    if (MV_NONROOT) {
        pollTrafficNonRoot();
        return;
    }
    _tmonBusy = true;
    const base = `/sys/class/net/${TMON_IFACE}/statistics`;
    // Missing interface: cat prints nothing, both counters come back NaN.
    execShell(`cat ${base}/tx_bytes ${base}/rx_bytes 2>/dev/null`, (out) => {
        _tmonBusy = false;
        if (_activeTrafficTab() !== 'tun' || document.hidden) return;
        const [tx, rx] = String(out || '').split(/\s+/).map(v => parseInt(v, 10));
        _tmonApplyTun({ tx: Number.isFinite(tx) ? tx : NaN, rx: Number.isFinite(rx) ? rx : NaN },
            { iface: TMON_IFACE });
    });
}

// Non-root: the host answers synchronously from Android's own counters.
function pollTrafficNonRoot() {
    let j = null;
    try {
        if (window.ksu && typeof ksu.trafficStats === 'function') j = JSON.parse(ksu.trafficStats());
    } catch (e) { j = null; }
    if (!j) {
        _tmonApplyTun({ tx: NaN, rx: NaN }, { iface: '', unsupported: true });
        return;
    }
    _tmonApplyTun({ tx: j.tx, rx: j.rx }, {
        iface: j.iface || '', src: j.src || '', uidTx: j.uidTx, uidRx: j.uidRx
    });
}

// Per-device snapshot (root only): one `traffic_poll`, then the file it wrote.
function pollTrafficIps() {
    if (MV_NONROOT) {
        _tmonApplyIps(null);
        return;
    }
    _tmonBusy = true;
    // `&&`: when the service is not running the verb fails and a stale file must not be shown.
    // The service owns the on / off switch: a poll while it is off installs nothing.
    execShell(`${_tmonVerb('traffic_poll')} >/dev/null 2>&1 && cat '${TMON_FILE}'`, (out) => {
        _tmonBusy = false;
        if (_activeTrafficTab() !== 'ip' || document.hidden) return;
        _tmonApplyIps(_tmonParse(out));
    });
}

// ---- Tunnel sub-tab: totals of the tunnel interface, per second

function _tmonApplyTun(sample, meta) {
    const now = Date.now();
    const haveTun = Number.isFinite(sample.tx) && Number.isFinite(sample.rx) && sample.tx >= 0 && sample.rx >= 0;
    const prev = _tmonPrev;
    const dt = prev ? (now - prev.t) / 1000 : 0;

    let up = NaN, down = NaN;
    if (haveTun && prev && prev.haveTun && dt > 0) {
        // a counter that went backwards (interface recreated / counters reset) counts as 0
        up = Math.max(0, (sample.tx - prev.tx) / dt);
        down = Math.max(0, (sample.rx - prev.rx) / dt);
    }
    _tmonPrev = { t: now, haveTun, tx: sample.tx, rx: sample.rx };

    if (Number.isFinite(up)) {
        _tmonHist.push({ up, down });
        if (_tmonHist.length > TMON_MAX_SAMPLES) _tmonHist.shift();
    }

    const $ = (id) => document.getElementById(id);
    const set = (id, v) => { const e = $(id); if (e) e.textContent = v; };
    const ifaceName = meta.iface || (MV_NONROOT ? '—' : TMON_IFACE);
    set('traffic-iface', ifaceName);
    const dot = $('traffic-status-dot');
    dot && dot.classList.toggle('live', haveTun);
    set('traffic-up-rate', fmtTrafficRate(up));
    set('traffic-down-rate', fmtTrafficRate(down));
    set('traffic-up-total', haveTun ? fmtTrafficBytes(sample.tx) : '—');
    set('traffic-down-total', haveTun ? fmtTrafficBytes(sample.rx) : '—');

    let note;
    if (MV_NONROOT) {
        if (meta.unsupported || !meta.iface) note = t('traffic_vpn_off');
        else if (!haveTun) note = t('traffic_unsupported', { iface: meta.iface });
        else note = t('traffic_note_nonroot', { iface: meta.iface });
    } else if (!haveTun) {
        note = t('traffic_iface_missing', { iface: ifaceName });
    } else {
        note = t('traffic_note_tun', { iface: ifaceName });
    }
    set('traffic-note', note);

    const extra = $('traffic-extra');
    if (extra) {
        extra.textContent = (MV_NONROOT && Number.isFinite(meta.uidTx) && meta.uidTx >= 0)
            ? t('traffic_extra_app', { up: fmtTrafficBytes(meta.uidTx), down: fmtTrafficBytes(meta.uidRx) })
            : '';
    }

    renderTrafficChart();
}

function renderTrafficChart() {
    const svg = document.getElementById('traffic-chart-svg');
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const peakEl = document.getElementById('traffic-peak');
    const n = _tmonHist.length;
    if (n < 2) {
        if (peakEl) peakEl.textContent = '';
        return;
    }
    const W = 600, H = 200, PAD = 8;
    let max = 1;
    for (const s of _tmonHist) max = Math.max(max, s.up, s.down);
    const step = W / (TMON_MAX_SAMPLES - 1);
    const line = (key, cls) => {
        const pts = _tmonHist.map((s, i) => {
            const x = W - (n - 1 - i) * step;
            const y = H - PAD - (s[key] / max) * (H - 2 * PAD);
            return x.toFixed(1) + ',' + y.toFixed(1);
        }).join(' ');
        const el = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        el.setAttribute('class', 'traffic-line ' + cls);
        el.setAttribute('points', pts);
        svg.appendChild(el);
    };
    line('down', 'traffic-line--down');
    line('up', 'traffic-line--up');
    if (peakEl) peakEl.textContent = t('traffic_peak', { v: fmtTrafficRate(max) });
}

// ---- Devices sub-tab: per device (IPs that share a MAC are one device)

// Folds the per-IP counters into devices. Key order: this device (xraytun0's own addresses) first,
// then the MAC the IP was last seen with, then the bare IP. A device's rate is the sum of its
// IPs' rates, each computed from that IP's own delta: an IP that only now got its MAC attached
// would otherwise add its whole history to the device as one false spike.
function _tmonGroups(sample, ipRate, ipDRate) {
    const groups = new Map();
    let known = 0, knownDown = 0;
    const allIps = new Set([...Object.keys(sample.ips), ...Object.keys(sample.dips)]);
    for (const ip of allIps) {
        const bytes = sample.ips[ip] || 0;
        const down = sample.dips[ip] || 0;
        known += bytes;
        knownDown += down;
        // Idle sources (gateways, clients that are connected but silent) would only be noise: show
        // the ones that actually sent something into the tunnel.
        if (!(bytes > 0 || down > 0)) continue;
        let key, mac = '';
        if (sample.self.has(ip)) {
            key = 'self';
        } else {
            mac = String(_tmonMacMemo[ip] || '').toLowerCase();
            key = mac ? 'mac:' + mac : 'ip:' + ip;
        }
        let g = groups.get(key);
        if (!g) {
            g = { self: key === 'self', mac, ips: [], bytes: 0, rate: 0, down: 0, drate: 0 };
            groups.set(key, g);
        }
        g.ips.push(ip);
        g.bytes += bytes;
        g.down += down;
        g.rate += ipRate[ip] || 0;
        g.drate += ipDRate[ip] || 0;
    }
    // Blocked / limited devices stay in the list even when they sent nothing, or they could never be unblocked.
    const ctlMacs = new Set([...(sample.blocked || []), ...Object.keys(sample.limit || {}).filter(k => k !== '*')]);
    for (const mac of ctlMacs) {
        if (groups.has('mac:' + mac)) continue;
        groups.set('mac:' + mac, { self: false, mac, ips: [], bytes: 0, rate: 0, down: 0, drate: 0 });
    }
    const rows = Array.from(groups.values());
    const v4 = (ip) => ip.indexOf(':') < 0;
    for (const g of rows) {
        g.ips.sort((a, b) => (v4(b) - v4(a)) || (a < b ? -1 : (a > b ? 1 : 0)));
    }
    rows.sort((a, b) => (b.bytes + b.down) - (a.bytes + a.down));
    return { rows, known, knownDown };
}

function _tmonApplyIps(sample) {
    const $ = (id) => document.getElementById(id);
    const set = (id, v) => { const e = $(id); if (e) e.textContent = v; };
    const dot = $('traffic-ip-dot');

    if (MV_NONROOT || !sample) {
        dot && dot.classList.remove('live');
        set('traffic-ip-note', t('traffic_ip_needs_root'));
        set('traffic-ip-count', '—');
        set('traffic-ip-total', '—');
        set('traffic-ip-rate', '—');
        set('traffic-ip-down-total', '—');
        set('traffic-ip-down-rate', '—');
        const l = $('traffic-ip-list');
        l && l.replaceChildren();
        return;
    }

    const now = Date.now();
    const prev = _tmonIpPrev;
    const dt = prev ? (now - prev.t) / 1000 : 0;
    const ipRate = {}, ipDRate = {};
    if (prev && dt > 0) {
        for (const ip of Object.keys(sample.ips)) {
            const before = prev.ips[ip];
            ipRate[ip] = before === undefined ? 0 : Math.max(0, (sample.ips[ip] - before) / dt);
        }
        for (const ip of Object.keys(sample.dips)) {
            const before = (prev.dips || {})[ip];
            ipDRate[ip] = before === undefined ? 0 : Math.max(0, (sample.dips[ip] - before) / dt);
        }
    }
    _tmonIpPrev = { t: now, ips: sample.ips, dips: sample.dips };
    _tmonCtl = { blocked: sample.blocked, limit: sample.limit, quota: sample.quota };
    _tmonSyncLimitAll();
    for (const ip of Object.keys(sample.mac)) _tmonMacMemo[ip] = sample.mac[ip];

    if (sample.on !== null) _tmonCounting = sample.on;      // the service is the source of truth
    dot && dot.classList.toggle('live', _tmonCounting && !sample.err);
    let note;
    if (!_tmonCounting) note = t('traffic_ip_stopped');
    else if (sample.err) note = t('traffic_no_iptables');
    else note = t('traffic_ip_note');
    set('traffic-ip-note', note);

    const tog = $('btn-traffic-toggle');
    if (tog) tog.textContent = t(_tmonCounting ? 'traffic_stop' : 'traffic_start');

    const { rows, known, knownDown } = _tmonGroups(sample, ipRate, ipDRate);
    const other = Math.max(0, sample.all - known);
    const otherDown = Math.max(0, sample.dall - knownDown);
    const total = Math.max(sample.all, known);
    const totalDown = Math.max(sample.dall, knownDown);
    let rate = 0, drate = 0;
    for (const g of rows) { rate += g.rate; drate += g.drate; }
    const live = _tmonCounting && !sample.err;
    set('traffic-ip-count', live ? String(rows.length) : '—');
    set('traffic-ip-total', live ? fmtTrafficBytes(total) : '—');
    set('traffic-ip-rate', live && prev && dt > 0 ? fmtTrafficRate(rate) : '—');
    set('traffic-ip-down-total', live ? fmtTrafficBytes(totalDown) : '—');
    set('traffic-ip-down-rate', live && prev && dt > 0 ? fmtTrafficRate(drate) : '—');
    renderTrafficIpList(rows, other, otherDown, Math.max(total + totalDown, 1));
}

function renderTrafficIpList(rows, other, otherDown, total) {
    const list = document.getElementById('traffic-ip-list');
    if (!list) return;
    list.replaceChildren();
    if (!_tmonCounting) return;
    const shown = rows.slice(0, TMON_MAX_ROWS);
    if (other > 0 || otherDown > 0) shown.push({ other: true, bytes: other, down: otherDown, rate: 0, drate: 0, ips: [] });
    if (!shown.length) {
        const d = document.createElement('div');
        d.className = 'traffic-empty';
        d.textContent = t('traffic_ip_empty');
        list.appendChild(d);
        return;
    }
    for (const r of shown) {
        const row = document.createElement('div');
        row.className = 'traffic-ip-row';
        const head = document.createElement('div');
        head.className = 'traffic-ip-head';
        const left = document.createElement('div');
        const addr = document.createElement('div');
        addr.className = 'traffic-ip-addr';
        if (r.other) addr.textContent = t('traffic_other');
        else if (r.self) addr.textContent = t('traffic_this_device');
        else addr.textContent = r.mac || r.ips[0];
        left.appendChild(addr);

        // Under a device: its addresses, IPv4 first. A bare IP is already the title.
        let subTxt = '';
        if (!r.other && (r.mac || r.self)) {
            const MAX_IPS = 3;
            const parts = r.ips.slice(0, MAX_IPS);
            if (r.ips.length > MAX_IPS) parts.push(t('traffic_ip_more', { n: r.ips.length - MAX_IPS }));
            subTxt = parts.join(' · ');
        }
        if (subTxt) {
            const sub = document.createElement('div');
            sub.className = 'traffic-ip-sub';
            sub.textContent = subTxt;
            left.appendChild(sub);
        }
        const st = (!r.other && !r.self && r.mac) ? _tmonDevState(r.mac) : null;
        if (st && st.blocked) {
            const tag = document.createElement('span');
            tag.className = 'traffic-tag traffic-tag--block';
            tag.textContent = t('traffic_blocked');
            addr.appendChild(tag);
        } else if (st && st.limit && st.left <= 0) {
            const tag = document.createElement('span');
            tag.className = 'traffic-tag traffic-tag--block';
            tag.textContent = t('traffic_limit_reached');
            addr.appendChild(tag);
        }
        const val = document.createElement('div');
        val.className = 'traffic-ip-val';
        // two lines: what the device sent into the tunnel, and what came back for it
        const line = (arrow, bytes, rate) => {
            const d = document.createElement('div');
            d.textContent = arrow + ' ' + fmtTrafficBytes(bytes) + (r.other ? '' : ' · ' + fmtTrafficRate(rate));
            val.appendChild(d);
        };
        line('↑', r.bytes, r.rate);
        line('↓', r.down, r.drate);
        head.appendChild(left);
        head.appendChild(val);
        const bar = document.createElement('div');
        bar.className = 'traffic-ip-bar';
        const fill = document.createElement('i');
        fill.style.width = Math.min(100, ((r.bytes + r.down) / total) * 100).toFixed(1) + '%';
        bar.appendChild(fill);
        row.appendChild(head);
        row.appendChild(bar);
        if (st) {
            if (st.limit) {
                const lim = document.createElement('div');
                lim.className = 'traffic-ip-sub';
                lim.textContent = t('traffic_limit_used', {
                    used: fmtTrafficBytes(st.limit - Math.max(0, st.left)), limit: fmtTrafficBytes(st.limit)
                }) + (st.byDefault ? ' · ' + t('traffic_limit_default') : '');
                row.appendChild(lim);
            }
            row.appendChild(_tmonDevActions(r.mac, st));
        }
        list.appendChild(row);
    }
}

// Block / limit state of one device from the latest snapshot. `left` is what its quota still allows:
// IPv4 and IPv6 are metered separately, so what has been used is the sum over the families that exist.
function _tmonDevState(mac) {
    const c = _tmonCtl;
    const own = c.limit[mac];
    const limit = own || c.limit['*'] || 0;
    let used = 0;
    const q = c.quota[mac];
    if (limit && q) for (const f of Object.keys(q)) used += Math.max(0, limit - q[f]);
    return { blocked: c.blocked.has(mac), limit, byDefault: !own && !!limit, left: limit - used };
}

function _tmonDevActions(mac, st) {
    const box = document.createElement('div');
    box.className = 'traffic-dev-actions';
    const add = (key, fn) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'traffic-btn';
        b.textContent = t(key);
        b.onclick = fn;
        box.appendChild(b);
    };
    add(st.blocked ? 'traffic_unblock' : 'traffic_block', () => trafficBlockToggle(mac, st.blocked));
    add('traffic_limit', () => trafficSetLimit(mac));
    add('traffic_reset_one', () => trafficResetDevice(mac));
    return box;
}

// One control verb; the service re-validates the MAC and the number. Refreshes the list when done.
function _tmonCtlRun(verbWithArgs, okKey) {
    if (MV_NONROOT || _tmonBusy) return;
    if (!/^[a-z_]+( [0-9a-f:]+){1,2}$/.test(verbWithArgs)) return;
    _tmonBusy = true;
    execShell(`${_tmonVerb(verbWithArgs)} >/dev/null 2>&1; echo $?`, (out) => {
        _tmonBusy = false;
        if (String(out || '').trim() === '0') {
            showToast(t(okKey), 'success');
            _tmonIpPrev = null;
        } else {
            showToast(t('traffic_ctl_failed'), 'error');
        }
        if (_activeTrafficTab() === 'ip') pollTraffic();
    });
}

async function trafficBlockToggle(mac, blocked) {
    if (!_TMON_MAC_RE.test(mac)) return;
    if (!blocked) {
        const ok = await showConfirm(t('confirm_traffic_block', { mac }));
        if (!ok) return;
    }
    _tmonCtlRun((blocked ? 'traffic_unblock ' : 'traffic_block ') + mac,
        blocked ? 'toast_traffic_unblocked' : 'toast_traffic_blocked');
}

async function trafficSetLimit(mac) {
    if (!_TMON_MAC_RE.test(mac)) return;
    const bytes = await promptTrafficLimit(t('traffic_limit_title_dev', { mac }), _tmonCtl.limit[mac] || 0);
    if (bytes === null) return;
    _tmonCtlRun(`traffic_limit ${mac} ${bytes}`, bytes ? 'toast_traffic_limit_set' : 'toast_traffic_limit_cleared');
}

async function trafficSetLimitAll() {
    const bytes = await promptTrafficLimit(t('traffic_limit_title_all'), _tmonCtl.limit['*'] || 0);
    if (bytes === null) return;
    _tmonCtlRun(`traffic_limit_all ${bytes}`, bytes ? 'toast_traffic_limit_set' : 'toast_traffic_limit_cleared');
}

function trafficResetDevice(mac) {
    if (!_TMON_MAC_RE.test(mac)) return;
    _tmonCtlRun('traffic_reset_mac ' + mac, 'toast_traffic_dev_reset');
}

// Shows what "Limit all" is currently set to on its button.
function _tmonSyncLimitAll() {
    const b = document.getElementById('btn-traffic-limit-all');
    if (!b) return;
    const v = _tmonCtl.limit['*'];
    b.textContent = v ? t('traffic_limit_all_on', { limit: fmtTrafficBytes(v) }) : t('traffic_limit_all');
}

// Asks for a data limit. Resolves with bytes (0 = remove the limit) or null when cancelled.
// The KSU webui has no window.prompt(), so this is a small modal like showConfirm's.
function promptTrafficLimit(title, currentBytes) {
    return new Promise(resolve => {
        const overlay = document.getElementById('traffic-limit-overlay');
        const num = document.getElementById('traffic-limit-value');
        const unit = document.getElementById('traffic-limit-unit');
        const ok = document.getElementById('traffic-limit-ok');
        const cancel = document.getElementById('traffic-limit-cancel');
        const err = document.getElementById('traffic-limit-error');
        if (!overlay || !num || !unit || !ok || !cancel) { resolve(null); return; }
        document.getElementById('traffic-limit-title').textContent = title;
        const GB = 1024 * 1024 * 1024, MB = 1024 * 1024;
        if (currentBytes >= GB && currentBytes % (GB / 10) === 0) { unit.value = String(GB); num.value = String(currentBytes / GB); }
        else if (currentBytes > 0) { unit.value = String(MB); num.value = String(Math.max(1, Math.round(currentBytes / MB))); }
        else { unit.value = String(GB); num.value = ''; }
        err.textContent = '';
        overlay.style.display = 'flex';
        const done = (v) => { overlay.style.display = 'none'; ok.onclick = cancel.onclick = null; resolve(v); };
        cancel.onclick = () => done(null);
        ok.onclick = () => {
            const raw = num.value.trim().replace(',', '.');
            if (raw === '') { done(0); return; }
            const n = Number(raw);
            const bytes = Math.round(n * Number(unit.value));
            if (!Number.isFinite(n) || n < 0 || bytes > 1e15) { err.textContent = t('traffic_limit_invalid'); return; }
            done(bytes);
        };
        num.focus();
    });
}

function resetTrafficCounters() {
    if (MV_NONROOT) return;
    execShell(_tmonVerb('traffic_reset'), () => {
        _tmonIpPrev = null;
        showToast(t('toast_traffic_reset'), 'success');
        pollTraffic();
    });
}

function toggleTrafficCounting() {
    if (MV_NONROOT || _tmonBusy) return;
    if (_tmonCounting) {
        stopTrafficPolling();
        execShell(_tmonVerb('traffic_stop'), () => {
            _tmonCounting = false;
            showToast(t('toast_traffic_stopped'), 'success');
            if (_isTrafficTabActive() && !document.hidden) startTrafficPolling();
        });
    } else {
        execShell(_tmonVerb('traffic_start'), () => {
            _tmonCounting = true;
            showToast(t('toast_traffic_started'), 'success');
            startTrafficPolling();
        });
    }
}

/* ===== Network Latency Monitor ===== */

function _isLatencyTabActive() {
    return document.getElementById('tab-latency')?.classList.contains('active') === true;
}

// There is no on/off switch: the backend probe runs while the Latency tab is
// visible and nowhere else (see switchTab, _resumeBackgroundWork and the
// pagehide handler). Starting always restarts the backend loop from a clean
// state, so a leftover probe from a previous visit can never be mistaken for
// a live one.
function startLatencyMonitor() {
    execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control start_monitor_latency`, () => {
        // The user may have left the tab (or backgrounded the WebUI) while
        // the exec was in flight. Don't poll then; with no heartbeat the
        // backend loop ends by itself after LATENCY_HB_TIMEOUT.
        if (!_isLatencyTabActive() || document.hidden) return;
        _latencySamples = [];
        renderLatencyChart();
        updateLatencyStats();
        startLatencyPolling();
    });
}

function stopLatencyMonitor() {
    stopLatencyPolling();
    const dot = document.getElementById('latency-status-dot');
    dot && dot.classList.remove('live');
    renderNetworkInterfaceInfo('');
    try { if (MV_NONROOT && window.ksu && typeof ksu.latencyProbeReset === 'function') ksu.latencyProbeReset(); } catch (e) { /* older APK */ }
    execShell(`${MODDIR}/bin/xhuskydg_helper proxy_control stop_monitor_latency`, () => {});
}

// Used when the WebUI comes back to the foreground while the Latency tab is
// open: keep the running probe (and its chart) if the backend is still alive,
// restart it if it timed out on the stale heartbeat while we were away.
function syncLatencyMonitorState() {
    if (MV_NONROOT) {           // no backend probe to keep alive: just resume polling
        if (!_isLatencyTabActive() || document.hidden) return;
        renderLatencyChart();
        startLatencyPolling();
        return;
    }
    execShell(`[ -f '${TIME_RES_FILE}' ] && echo 1 || echo 0`, (output) => {
        if (!_isLatencyTabActive() || document.hidden) return;
        if (output.trim() === '1') {
            renderLatencyChart();
            startLatencyPolling();
        } else {
            startLatencyMonitor();
        }
    });
}

function startLatencyPolling() {
    stopLatencyPolling();
    pollLatency();
    _latencyPollTimer = setInterval(pollLatency, LATENCY_POLL_MS);
}

function stopLatencyPolling() {
    if (_latencyPollTimer) {
        clearInterval(_latencyPollTimer);
        _latencyPollTimer = null;
    }
}

const _LATENCY_ADDR_SPLIT_MARKER = '___ADDR_INFO_SPLIT___';

// Non-root has no backend probe loop (no service.sh / latency.c), so the UI probes xray's SOCKS
// inbound itself on every tick. Like latency.c (and v2rayNG's measureDelay), ksu.latencyProbe keeps
// one connection through the proxy open and times only the request on it, so the proxy handshake
// to the node is not counted. A probe can take longer than the tick, hence the in-flight guard.
// Remote mode / an older APK without the bridge call falls back to a fresh request per tick.
let _latencyBusy = false;

function _latencyProbeKeepAlive() {
    return new Promise((resolve) => {
        const cbId = `cb_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
        window[cbId] = (ms) => { delete window[cbId]; resolve(typeof ms === 'number' && ms > 0 ? ms : null); };
        try { ksu.latencyProbe(SOCKS_TEST_ADDR, SOCKS_TEST_PORT, cbId); }
        catch (e) { delete window[cbId]; resolve(null); }
    });
}

function _latencyProbeFresh() {
    return httpRequest({
        url: 'http://gstatic.com/generate_204',
        socks: `${SOCKS_TEST_ADDR}:${SOCKS_TEST_PORT}`,
        schemes: 'http',
        maxRedirects: 0,
        timeoutMs: 3000,
        failOnError: false
    }).then((res) => (res.ok && res.ttfbMs > 0) ? res.ttfbMs : null);   // time to first byte
}

function pollLatencyNonRoot() {
    if (_latencyBusy) return;
    _latencyBusy = true;
    const keepAlive = !!(window.ksu && typeof ksu.latencyProbe === 'function');
    (keepAlive ? _latencyProbeKeepAlive() : _latencyProbeFresh()).then((ms) => {
            _latencyBusy = false;
            if (!_isLatencyTabActive() || document.hidden) return;   // left the tab meanwhile
            _latencySamples.push({ ms });
            if (_latencySamples.length > LATENCY_MAX_SAMPLES) _latencySamples.shift();
            const dot = document.getElementById('latency-status-dot');
            dot && dot.classList.add('live');
            updateLatencyStats();
            renderLatencyChart();
            let addr = '';              // underlying network from ConnectivityManager (no netlink without root)
            try { addr = String(ksu.networkInfo() || ''); } catch (e) { /* older bridge */ }
            renderNetworkInterfaceInfo(addr);
    });
}

function pollLatency() {
    if (MV_NONROOT) { pollLatencyNonRoot(); return; }
    // One exec does all three jobs: refresh the liveness heartbeat, read the
    // latest probe result, and read the interface address dump. Sending the
    // heartbeat separately would have doubled the wakeup cost of polling.
    execShell(
        `[ -f ${shQuote(LATENCY_HB_FILE)} ] && date +%s > ${shQuote(LATENCY_HB_FILE)}; ` +
        `cat ${shQuote(TIME_RES_FILE)} 2>/dev/null; ` +
        `echo '${_LATENCY_ADDR_SPLIT_MARKER}'; ` +
        `cat ${shQuote(ADDR_INFO_FILE)} 2>/dev/null`,
        (output) => {
            const dot = document.getElementById('latency-status-dot');
            const parts = (output || '').split(_LATENCY_ADDR_SPLIT_MARKER);
            const raw = (parts[0] || '').trim();
            const addrRaw = parts[1] || '';
            const num = parseFloat(raw);
            // service.sh writes seconds to the first byte; empty/0/NaN means the probe timed out
            // or never completed within its time window.
            const ms = (raw !== '' && !isNaN(num) && num > 0) ? Math.round(num * 1000) : null;

            _latencySamples.push({ ms });
            if (_latencySamples.length > LATENCY_MAX_SAMPLES) {
                _latencySamples.shift();
            }

            dot && dot.classList.add('live');
            updateLatencyStats();
            renderLatencyChart();
            renderNetworkInterfaceInfo(addrRaw);
        }
    );
}

// Parses the `ip addr show <iface>` style dump written to ADDR_INFO_FILE.
// Picks the interface name from the "N: name: <FLAGS> ..." header line,
// the first global-scope IPv4 (`inet`), and the first global-scope IPv6
// (`inet6 ... scope global`, skipping link-local `scope link` addresses).
function parseAddrInfo(raw) {
    const lines = (raw || '').split('\n');
    let iface = null;
    let ipv4 = null;
    let ipv6 = null;

    for (const line of lines) {
        const headerMatch = line.match(/^\d+:\s+([^:@]+)[:@]/);
        if (headerMatch && !iface) {
            iface = headerMatch[1].trim();
            continue;
        }
        const t = line.trim();
        if (!ipv4) {
            const m4 = t.match(/^inet\s+([\d.]+)\/\d+/);
            if (m4) ipv4 = m4[1];
        }
        if (!ipv6) {
            const m6 = t.match(/^inet6\s+([0-9a-fA-F:]+)\/\d+\s+scope\s+global/);
            if (m6) ipv6 = m6[1];
        }
    }

    return { iface, ipv4, ipv6 };
}

function renderNetworkInterfaceInfo(raw) {
    const ifaceEl = document.getElementById('latency-iface-value');
    const ipv4El = document.getElementById('latency-ipv4-value');
    const ipv6El = document.getElementById('latency-ipv6-value');
    if (!ifaceEl && !ipv4El && !ipv6El) return;

    const { iface, ipv4, ipv6 } = parseAddrInfo(raw);
    const none = t('latency_net_none');

    ifaceEl && (ifaceEl.textContent = iface || none);
    ipv4El && (ipv4El.textContent = ipv4 || none);
    ipv6El && (ipv6El.textContent = ipv6 || none);
}

/* ===== Mobile IP Hunter ===== */

// Keeps only well-formed IPv4 prefix octets (1-4 dot-separated groups),
// dropping anything else typed into the field, then rejoins with ';'
// to match the format the hunter script expects (e.g. "10.120;10.121").
function sanitizeIpHunterPrefixes(raw) {
    return (raw || '')
        .split(/[;,\s]+/)
        .map(p => p.trim())
        .filter(p => /^\d{1,3}(\.\d{1,3}){0,3}$/.test(p))
        .join(';');
}

// Reflects real backend state by checking for the existence of IP_HUNT_FILE,
// same approach as syncLatencyMonitorState, so the toggle and field stay
// correct across tab switches / page reloads.
function syncIpHunterState() {
    if (MV_NONROOT) return;     // IP hunter drives the root engine only
    execShell(
        `if [ -f '${IP_HUNT_FILE}' ]; then echo 1; cat '${IP_HUNT_FILE}'; else echo 0; fi`,
        (output) => {
            const toggle = document.getElementById('ip-hunter-toggle');
            const input = document.getElementById('ip-hunter-prefixes');
            const lines = (output || '').split('\n');
            const enabled = lines[0].trim() === '1';
            const content = lines.slice(1).join('\n').trim();

            if (toggle) toggle.checked = enabled;
            if (input) {
                input.value = content;
            }
        }
    );
}

function toggleIpHunter() {
    const toggle = document.getElementById('ip-hunter-toggle');
    const enabled = !!toggle?.checked;

    if (enabled) {
        saveIpHunterPrefixes();
        toggleService('reset_mobile_network');
    } else {
        execShell(`rm -f '${IP_HUNT_FILE}'`, () => {
            showToast(t('toast_ip_hunter_disabled'), 'info');
        });
    }
}

function onIpHunterInputChange() {
    const toggle = document.getElementById('ip-hunter-toggle');
    if (!toggle?.checked) return;

    if (_ipHunterSaveTimer) clearTimeout(_ipHunterSaveTimer);
    _ipHunterSaveTimer = setTimeout(saveIpHunterPrefixes, 600);
}

function saveIpHunterPrefixes() {
    const input = document.getElementById('ip-hunter-prefixes');
    const sanitized = sanitizeIpHunterPrefixes(input?.value || '');
    if (input) input.value = sanitized;

    if (!sanitized) {
        showToast(t('toast_ip_hunter_invalid'), 'error');
        return;
    }

    execShell(`mkdir -p ${shQuote(DATADIR)} && chmod 700 ${shQuote(DATADIR)}`, () => {
        writeFileB64(IP_HUNT_FILE, sanitized, () => {
            showToast(t('toast_ip_hunter_saved'), 'success');
        });
    });
}

function updateLatencyStats() {
    const last = _latencySamples[_latencySamples.length - 1];
    const valueEl = document.getElementById('latency-current-value');
    if (valueEl) {
        const hasLast = last && last.ms !== null;
        valueEl.textContent = hasLast ? `${last.ms} ms` : (last ? t('latency_timeout_label') : '— ms');
        valueEl.classList.toggle('latency-current-value--timeout', !!last && !hasLast);
    }

    const valid = _latencySamples.filter(s => s.ms !== null).map(s => s.ms);
    const lossPct = _latencySamples.length
        ? Math.round(((_latencySamples.length - valid.length) / _latencySamples.length) * 100)
        : 0;

    const avgEl = document.getElementById('latency-stat-avg');
    const minEl = document.getElementById('latency-stat-min');
    const maxEl = document.getElementById('latency-stat-max');
    const lossEl = document.getElementById('latency-stat-loss');

    avgEl && (avgEl.textContent = valid.length ? `${Math.round(valid.reduce((a, b) => a + b, 0) / valid.length)} ms` : '—');
    minEl && (minEl.textContent = valid.length ? `${Math.min(...valid)} ms` : '—');
    maxEl && (maxEl.textContent = valid.length ? `${Math.max(...valid)} ms` : '—');
    lossEl && (lossEl.textContent = _latencySamples.length ? `${lossPct}%` : '—');
}

function renderLatencyChart() {
    const svg = document.getElementById('latency-chart-svg');
    const emptyState = document.getElementById('latency-empty-state');
    if (!svg) return;

    if (_latencySamples.length === 0) {
        svg.innerHTML = '';
        emptyState && (emptyState.style.display = '');
        return;
    }
    emptyState && (emptyState.style.display = 'none');

    const wrap = document.getElementById('latency-chart-wrap');
    const width = Math.max(wrap ? wrap.clientWidth : 600, 100);
    const height = 200;
    const pad = 10;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);

    const n = LATENCY_MAX_SAMPLES;
    const slotW = (width - pad * 2) / Math.max(n - 1, 1);
    const validValues = _latencySamples.filter(s => s.ms !== null).map(s => s.ms);
    const dataMax = validValues.length ? Math.max(...validValues) : 300;
    const chartMax = Math.max(3000, Math.ceil((dataMax * 1.25) / 100) * 100);
    const top = pad;
    const bottom = height - pad;
    const usableH = bottom - top;
    const yFor = (ms) => bottom - (Math.min(ms, chartMax) / chartMax) * usableH;

    const parts = [];

    // Gridlines + scale labels
    [0, 0.5, 1].forEach((f) => {
        const y = bottom - f * usableH;
        parts.push(`<line x1="${pad}" y1="${y}" x2="${width - pad}" y2="${y}" stroke="var(--md-outline-variant)" stroke-width="1" stroke-dasharray="3,4"/>`);
        parts.push(`<text x="${pad + 4}" y="${Math.max(y - 4, 10)}" font-size="10" fill="var(--md-on-surface-variant)" font-family="var(--md-font-mono)">${Math.round(f * chartMax)}ms</text>`);
    });

    // Green line segments for successful samples, red bands for timeouts
    let linePoints = [];
    const flushLine = () => {
        if (linePoints.length > 1) {
            parts.push(`<polyline points="${linePoints.join(' ')}" fill="none" stroke="var(--md-success)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
        } else if (linePoints.length === 1) {
            const [x, y] = linePoints[0].split(',');
            parts.push(`<circle cx="${x}" cy="${y}" r="2.5" fill="var(--md-success)"/>`);
        }
        linePoints = [];
    };

    _latencySamples.forEach((s, i) => {
        const x = pad + i * slotW;
        if (s.ms === null) {
            flushLine();
            const bandW = Math.max(slotW, 3);
            parts.push(`<rect x="${x - bandW / 2}" y="${top}" width="${bandW}" height="${usableH}" fill="var(--md-error)" opacity="0.28"/>`);
        } else {
            linePoints.push(`${x},${yFor(s.ms)}`);
        }
    });
    flushLine();

    // Highlight the most recent successful sample
    for (let i = _latencySamples.length - 1; i >= 0; i--) {
        if (_latencySamples[i].ms !== null) {
            const x = pad + i * slotW;
            const y = yFor(_latencySamples[i].ms);
            parts.push(`<circle cx="${x}" cy="${y}" r="3.5" fill="var(--md-success)" stroke="var(--md-surface)" stroke-width="1.5"/>`);
            break;
        }
    }

    svg.innerHTML = parts.join('');
}

// ===============================================================
// Custom Hosts tab
// ===============================================================
// HOSTS_FILE is read once (a plain `cat`, done in loadState) and parsed
// into `hostsEntries` entirely in JavaScript (parseHostsEntries, in
// helper.js) — no awk/sed/grep/sort on the shell side for reading OR
// writing. Every add/edit/delete updates `hostsEntries` in memory, then
// writes the re-serialized text back with one writeFileB64() call.
//
// The list itself still only ever renders the current page's ~40 rows to
// the DOM as the user scrolls — that's the part that actually mattered for
// not freezing the WebView on a large file; holding the parsed array in
// JS memory costs nothing by comparison.

// Ensures HOSTS_FILE exists and is in the standard format, migrating
// whatever was there before. Sets the global `hostsEntries` /
// `hostsFileText` and hands the final text to `callback`.
function initHostsFileIfNeeded(rawFromDisk, callback) {
    const text = rawFromDisk || '';
    const alreadyStandard = text.split('\n')[0] === HOSTS_HEADER_TEXT.split('\n')[0];

    // Real "ip host..." lines parse straight away, regardless of format.
    const entries = parseHostsEntries(text);

    if (!alreadyStandard) {
        // Anything left over is either the earlier app-only format
        // ("domain ip1,ip2,ip3") or a hand-written file predating the
        // header — pick up whatever comma/space-separated IP lists follow
        // a non-IP first token.
        text.split(/\r?\n/).forEach(rawLine => {
            const line = rawLine.replace(/#.*/, '').trim();
            if (!line) return;
            const parts = line.split(/\s+/).filter(Boolean);
            if (parts.length < 2 || isIpAddr(parts[0])) return; // real lines already parsed above
            const domain = normalizeHostKey(parts[0]);
            if (!domain) return;
            const ips = parts.slice(1).join(' ').split(/[\s,]+/).filter(isIpAddr);
            if (!ips.length) return;
            const existing = entries.find(e => e.domain === domain);
            if (existing) ips.forEach(ip => { if (!existing.ips.includes(ip)) existing.ips.push(ip); });
            else entries.push({ domain, ips });
        });

        // A legacy settings.customHosts value (pre-tab, stored in
        // settings.base64) only matters when nothing else was found.
        if (!entries.length && advSettings && advSettings.customHosts) {
            const { hosts } = parseCustomHosts(advSettings.customHosts);
            Object.entries(hosts).forEach(([domain, value]) => {
                if (Array.isArray(value)) entries.push({ domain, ips: value.filter(isIpAddr) });
            });
        }
    }

    if (advSettings && advSettings.customHosts) {
        delete advSettings.customHosts;
        writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)), () => {});
    }

    entries.sort((a, b) => a.domain.localeCompare(b.domain));
    const finalText = serializeHostsFile(entries);
    hostsEntries = entries;

    if (finalText === text) {
        callback(finalText);
        return;
    }
    writeFileB64(HOSTS_FILE, finalText, () => callback(finalText));
}

// Re-serializes `hostsEntries` and writes it — the single write path used
// by every add/edit/delete below.
function persistHostsEntries(callback) {
    const text = serializeHostsFile(hostsEntries);
    hostsFileText = text;
    writeFileB64(HOSTS_FILE, text, (out, err, errno) => {
        // A failed write used to pass silently, and the next reload then showed an empty file.
        if (errno) showToast(t('toast_hosts_write_failed'), 'error');
        if (callback) callback(out, err, errno);
    });
}

// Re-reads HOSTS_FILE from disk and pushes it into config.json — for when
// the file was replaced or edited outside the app (file explorer, adb, ...).
// Everything else in this tab works off the in-memory copy, so without this
// the app would keep showing (and later overwrite with) the stale entries.
function reloadHostsFile() {
    const btn = document.getElementById('btn-hosts-reload');
    if (btn) btn.disabled = true;
    const done = () => { if (btn) btn.disabled = false; };

    execShell(`cat ${shQuote(HOSTS_FILE)} 2>/dev/null || echo ''`, (raw) => {
        // Same parse/normalize path as at startup: real "ip host..." lines
        // are picked up, and the file is rewritten under the standard header.
        initHostsFileIfNeeded(raw || '', (finalText) => {
            hostsFileText = finalText;
            loadHostsDomainList();

            const count = hostsEntries.length;
            // Professional mode uses config.json verbatim, so dns.hosts is
            // not generated and there is nothing to regenerate.
            if (advSettings.proMode) {
                done();
                showToast(t('toast_hosts_reloaded_pro', { count }), 'success');
                return;
            }
            applyActiveConfig({
                onDone: (ok) => {
                    done();
                    if (ok) showToast(t('toast_hosts_reloaded', { count }), 'success');
                }
            });
        });
    });
}

function resetHostsList() {
    _hostsLoadedCount = 0;
    _hostsListEndReached = false;
    const container = document.getElementById('hosts-list-container');
    if (container) container.innerHTML = '';
    updateHostsEmptyState();
}

function onHostsTabOpened() {
    document.getElementById('hosts-search-input').value = '';
    _hostsSearchQuery = '';
    loadHostsDomainList();
}

function onHostsSearchInput() {
    const input = document.getElementById('hosts-search-input');
    if (_hostsSearchTimer) clearTimeout(_hostsSearchTimer);
    _hostsSearchTimer = setTimeout(() => {
        _hostsSearchQuery = (input ? input.value : '').trim();
        loadHostsDomainList();
    }, 300);
}

// Filters the in-memory `hostsEntries` for the current search query and
// renders the first page. Pure JS and synchronous — no disk/shell
// round-trip needed to browse or search the list.
function loadHostsDomainList() {
    resetHostsList();
    const q = _hostsSearchQuery.toLowerCase();
    _hostsFilteredEntries = q
        ? hostsEntries.filter(e => e.domain.toLowerCase().includes(q) || e.ips.some(ip => ip.includes(q)))
        : hostsEntries;
    loadHostsPage();
}

function onHostsListScroll() {
    const container = document.getElementById('hosts-list-container');
    if (!container) return;
    if (container.scrollTop + container.clientHeight >= container.scrollHeight - 120) {
        loadHostsPage();
    }
}

function updateHostsEmptyState() {
    const empty = document.getElementById('hosts-empty-state');
    if (!empty) return;
    empty.style.display = (_hostsFilteredEntries.length === 0) ? 'block' : 'none';
}

// Appends the next page of already-filtered entries to the DOM. This is
// the only part that stays "lazy": the data is all in memory, but the DOM
// only ever holds the rows the user has scrolled to.
function loadHostsPage() {
    if (_hostsListEndReached) return;
    const pageEntries = _hostsFilteredEntries.slice(_hostsLoadedCount, _hostsLoadedCount + HOSTS_PAGE_SIZE);
    updateHostsEmptyState();
    if (!pageEntries.length) {
        _hostsListEndReached = true;
        return;
    }
    renderHostsPage(pageEntries);
    _hostsLoadedCount += pageEntries.length;
    if (_hostsLoadedCount >= _hostsFilteredEntries.length) _hostsListEndReached = true;
}

function renderHostsPage(entries) {
    const container = document.getElementById('hosts-list-container');
    if (!container) return;
    entries.forEach(e => container.appendChild(buildHostRowEl(e.domain, e.ips)));
}

function buildHostRowEl(domain, ips) {
    const row = document.createElement('div');
    row.className = 'hosts-row';
    row.dataset.domain = domain;

    const info = document.createElement('div');
    info.className = 'hosts-row-info';
    info.onclick = () => openEditHostModal(domain, ips);

    const domainEl = document.createElement('div');
    domainEl.className = 'hosts-row-domain';
    domainEl.textContent = domain;
    info.appendChild(domainEl);

    const valuesEl = document.createElement('div');
    valuesEl.className = 'hosts-row-values';
    ips.forEach(ip => {
        const chip = document.createElement('span');
        chip.className = 'hosts-ip-chip';
        chip.textContent = ip;
        valuesEl.appendChild(chip);
    });
    info.appendChild(valuesEl);
    row.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'hosts-row-actions';

    const editBtn = document.createElement('button');
    editBtn.className = 'hosts-row-icon-btn';
    editBtn.title = t('menu_edit');
    editBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>';
    editBtn.onclick = (e) => { e.stopPropagation(); openEditHostModal(domain, ips); };
    actions.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.className = 'hosts-row-icon-btn btn-delete-item';
    delBtn.title = t('btn_delete');
    delBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';
    delBtn.onclick = (e) => { e.stopPropagation(); deleteHostEntry(domain); };
    actions.appendChild(delBtn);

    row.appendChild(actions);
    return row;
}

function openAddHostModal() {
    currentEditingHostDomain = null;
    document.getElementById('hosts-modal-title').innerHTML = t('modal_add_host_title');
    const domainInput = document.getElementById('host-domain-input');
    domainInput.value = '';
    domainInput.disabled = false;
    document.getElementById('host-ips-input').value = '';
    document.getElementById('hosts-modal').style.display = 'block';
}

// The row already carries this domain's IPs (they came from `hostsEntries`
// in memory), so editing needs no disk/shell round-trip.
function openEditHostModal(domain, ips) {
    currentEditingHostDomain = domain;
    document.getElementById('hosts-modal-title').innerHTML = t('modal_edit_host_title');
    const domainInput = document.getElementById('host-domain-input');
    domainInput.value = domain;
    domainInput.disabled = true;
    document.getElementById('host-ips-input').value = (ips || []).join(', ');
    document.getElementById('hosts-modal').style.display = 'block';
}

function closeHostModal() {
    document.getElementById('hosts-modal').style.display = 'none';
    currentEditingHostDomain = null;
}

function saveHostEntry() {
    const domainRaw = document.getElementById('host-domain-input').value.trim();
    const ipsRaw = document.getElementById('host-ips-input').value.trim();
    const domain = normalizeHostKey(domainRaw);
    const ips = [...new Set(ipsRaw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];

    if (!domain || !ips.length || ips.some(ip => !isIpAddr(ip))) {
        showToast(t('toast_host_needs_fields'), 'error');
        return;
    }

    // Replace (or add) this domain's entry and re-sort — plain array work
    // in JS; the shell is only used to write the resulting text out.
    hostsEntries = hostsEntries.filter(e => e.domain !== domain);
    hostsEntries.push({ domain, ips });
    hostsEntries.sort((a, b) => a.domain.localeCompare(b.domain));

    persistHostsEntries(() => {
        closeHostModal();
        loadHostsDomainList();
        applyActiveConfig();
        showToast(t('toast_host_saved'), 'success');
    });
}

async function deleteHostEntry(domain) {
    const ok = await showConfirm(t('confirm_delete_host', { domain }));
    if (!ok) return;
    hostsEntries = hostsEntries.filter(e => e.domain !== domain);
    persistHostsEntries(() => {
        loadHostsDomainList();
        applyActiveConfig();
        showToast(t('toast_host_deleted'), 'success');
    });
}


// ===== Categories: create empty ones, move nodes between them =====
//
// A category is just profiles[name]. Subscriptions create one with a url;
// "Add category" creates one with no url and custom:true, which keeps it
// visible while it is empty. Names may not contain ':' because activeConfig
// is stored as "category:id" and split on it.

function _validCategoryName(name) {
    return !!name && name.indexOf(':') === -1;
}

function openAddCategoryModal() {
    document.getElementById('add-category-name').value = '';
    document.getElementById('add-category-modal').style.display = 'block';
    setTimeout(() => document.getElementById('add-category-name').focus(), 50);
}

function closeAddCategoryModal() {
    document.getElementById('add-category-modal').style.display = 'none';
}

function saveNewCategory() {
    const name = document.getElementById('add-category-name').value.trim();
    if (!_validCategoryName(name)) return showToast(t('toast_category_bad_name'), 'error');
    if (profiles[name]) return showToast(t('toast_category_exists'), 'error');
    profiles[name] = { url: null, nodes: [], custom: true };
    categoryExpandedState[name] = true;
    saveProfiles();
    closeAddCategoryModal();
    renderProfiles();
    showToast(t('toast_category_created', { name }), 'success');
}

// ===== Provider websites =====
// A "provider" category is a normal category that also remembers the seller's website
// (profiles[cat].website). The site opens in a mini browser (ProviderBrowserActivity) that has
// no access to the root bridge; its Sync button (v2rayng://install-config?url=...) is caught by
// the app, which comes back here and imports the subscription into this category.
function _normalizeProviderUrl(raw) {
    let v = String(raw || '').trim();
    if (!v) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'https://' + v;
    try {
        const u = new URL(v);
        if (u.protocol !== 'https:' || !u.hostname || !u.hostname.includes('.')) return null;
        u.username = ''; u.password = '';
        return u.toString();
    } catch (e) { return null; }
}

function openAddProviderModal() {
    document.getElementById('add-provider-url').value = '';
    document.getElementById('add-provider-name').value = '';
    document.getElementById('add-provider-modal').style.display = 'block';
    setTimeout(() => document.getElementById('add-provider-url').focus(), 50);
}

function closeAddProviderModal() {
    document.getElementById('add-provider-modal').style.display = 'none';
}

function saveNewProvider() {
    const url = _normalizeProviderUrl(document.getElementById('add-provider-url').value);
    if (!url) return showToast(t('toast_provider_bad_url'), 'error');
    const name = _createProvider(url, document.getElementById('add-provider-name').value);
    if (!name) return;
    closeAddProviderModal();
    openProviderSite(name);
}

// Creates the category (unique name) and starts fetching the site's <title> and icon. Returns the name.
function _createProvider(url, wantedName) {
    let name = String(wantedName || '').trim() || new URL(url).hostname;
    if (!_validCategoryName(name)) { showToast(t('toast_category_bad_name'), 'error'); return null; }
    if (profiles[name]) {
        const base = name;
        let i = 2;
        while (profiles[`${base} (${i})`]) i++;
        name = `${base} (${i})`;
    }
    profiles[name] = { url: null, nodes: [], custom: true, website: url };
    categoryExpandedState[name] = true;
    saveProfiles();
    renderProfiles();
    showToast(t('toast_provider_created', { name }), 'success');
    refreshProviderInfo(name);
    return name;
}

// Fetches the site's <title> and favicon (through the shell, like subscriptions: the WebUI itself
// has no network) and stores them on the category: siteTitle + icon (a data: URI).
const _PROVIDER_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
const _providerInfoBusy = new Set();

function _iconMime(b64) {
    if (b64.startsWith('iVBORw0KGgo')) return 'image/png';
    if (b64.startsWith('/9j/')) return 'image/jpeg';
    if (b64.startsWith('R0lGOD')) return 'image/gif';
    if (b64.startsWith('UklGR')) return 'image/webp';
    if (b64.startsWith('AAABAA')) return 'image/x-icon';
    return null;
}

async function refreshProviderInfo(category) {
    const cat = profiles[category];
    if (!cat || !cat.website || _providerInfoBusy.has(category)) return;
    _providerInfoBusy.add(category);
    try {
        const site = cat.website;
        const socks = await _socksIfRunning();
        const fetchPage = (u, extra) => httpRequest(Object.assign({
            url: u,
            socks,
            schemes: 'https',
            maxRedirects: 3,
            timeoutMs: 15000,
            headers: { 'User-Agent': _PROVIDER_UA }
        }, extra));
        const page = await fetchPage(site, { maxBytes: 3000000 });
        const html = page.ok ? page.body.slice(0, 400000) : '';

        let title = '';
        const cands = [];
        if (html && html.trim()) {
            const doc = new DOMParser().parseFromString(html, 'text/html');   // inert: loads nothing
            title = (doc.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
            const links = [...doc.querySelectorAll('link[rel]')].filter(l =>
                /(^|\s)(icon|apple-touch-icon(-precomposed)?)(\s|$)/i.test(l.getAttribute('rel')) && l.getAttribute('href'));
            const rank = l => /apple-touch-icon/i.test(l.getAttribute('rel')) ? 0 : (/\.svg(\?|$)/i.test(l.getAttribute('href')) ? 9 : 1);
            links.sort((a, b) => rank(a) - rank(b));
            links.forEach(l => {
                const h = l.getAttribute('href').trim();
                if (/^data:image\/(png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon);base64,/i.test(h)) {
                    if (h.length < 420000) cands.push(h);
                    return;
                }
                try {
                    const u = new URL(h, site);
                    if (u.protocol === 'https:' && !/\.svg(\?|$)/i.test(u.pathname)) cands.push(u.toString());
                } catch (e) { /* ignore */ }
            });
        }
        try { cands.push(new URL('/favicon.ico', site).toString()); } catch (e) { /* ignore */ }

        let icon = '';
        for (const c of cands.slice(0, 4)) {
            if (c.startsWith('data:')) { icon = c; break; }
            const ico = await fetchPage(c, { maxBytes: 300000, encoding: 'base64' });
            const b64 = ico.ok ? ico.body.trim() : '';
            const mime = /^[A-Za-z0-9+/=]+$/.test(b64) && b64.length < 420000 ? _iconMime(b64) : null;
            if (mime) { icon = `data:${mime};base64,${b64}`; break; }
        }

        if (!profiles[category]) return;           // deleted meanwhile
        if (title) profiles[category].siteTitle = title;
        if (icon) profiles[category].icon = icon;
        if (title || icon) { saveProfiles(); renderProfiles(); }
    } finally {
        _providerInfoBusy.delete(category);
    }
}

// A node was tapped in the mini browser's "imported nodes" list: select it (same confirmation and
// plain-protocol warnings as tapping it here) and start the engine if it is not running.
async function checkProviderConnect() {
    const k = window.ksu;
    if (!k || typeof k.takeProviderConnect !== 'function') return;
    let job;
    try { job = JSON.parse(String(k.takeProviderConnect() || '')); } catch (e) { return; }
    if (!job || !profiles[job.category]) return;
    if (!await selectNode(job.category, job.id)) return;
    const status = await execShellAsync(`${MODDIR}/bin/xhuskydg_helper proxy_control status`);
    if (status !== 'running') toggleService('start');
}
window.checkProviderConnect = checkProviderConnect;

// Fallback icon: the favicon the mini browser's WebView got from the real page.
function checkProviderInfo() {
    const k = window.ksu;
    if (!k || typeof k.takeProviderInfo !== 'function') return;
    let job;
    try { job = JSON.parse(String(k.takeProviderInfo() || '')); } catch (e) { return; }
    const cat = job && profiles[job.category];
    if (!cat || !cat.website || cat.icon) return;
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(job.icon || '') || job.icon.length > 200000) return;
    cat.icon = job.icon;
    saveProfiles();
    renderProfiles();
}
window.checkProviderInfo = checkProviderInfo;

// magicv2ray://add-provider?url=<site>&remark=<name> (typo "add-privider" is accepted too).
async function checkProviderAdd() {
    const k = window.ksu;
    if (!k || typeof k.takeProviderAdd !== 'function') return;
    let job;
    try { job = JSON.parse(String(k.takeProviderAdd() || '')); } catch (e) { return; }
    if (!job || !job.url) return;
    const url = _normalizeProviderUrl(job.url);
    if (!url) return showToast(t('toast_provider_bad_url'), 'error');
    const name = String(job.remark || '').trim().slice(0, 60);
    // Any page or app can fire this link, so the user always confirms.
    if (!await showConfirm(t('confirm_add_provider', { name: name || new URL(url).hostname, url }))) return;
    const created = _createProvider(url, name);
    if (created) openProviderSite(created);
}
window.checkProviderAdd = checkProviderAdd;

function openProviderSite(category) {
    const cat = profiles[category];
    const k = window.ksu;
    if (!cat || !cat.website || !k || typeof k.openProvider !== 'function') return;
    const nodes = _providerNodeList(cat);
    if (!cat.icon || !cat.siteTitle) refreshProviderInfo(category);
    k.openProvider(cat.website, category, JSON.stringify(nodes));
}

function pinProviderShortcut(category) {
    const cat = profiles[category];
    const k = window.ksu;
    if (!cat || !cat.website || !k || typeof k.pinProviderShortcut !== 'function') return;
    if (typeof k.storeProviderNodes === 'function') k.storeProviderNodes(category, JSON.stringify(_providerNodeList(cat)));
    if (!k.pinProviderShortcut(cat.website, category, cat.icon || '')) showToast(t('toast_provider_pin_unsupported'), 'error');
}

// The mini browser caught a v2rayng:// link: it closed itself and left {category, url} behind.
async function checkProviderSync() {
    const k = window.ksu;
    if (!k || typeof k.takeProviderSync !== 'function') return;
    let job;
    try { job = JSON.parse(String(k.takeProviderSync() || '')); } catch (e) { return; }
    if (!job || !job.url || !profiles[job.category]) return;
    if (!/^https?:\/\/\S+$/i.test(job.url)) return;
    showToast(t('toast_provider_sync', { name: job.category }), 'info');
    categoryExpandedState[job.category] = true;
    fetchSubscription(job.category, job.url, true);
}
window.checkProviderSync = checkProviderSync;

let _movingNode = null; // { category, id }

function openMoveNodeModal(event, category, id) {
    event.stopPropagation();
    closeAllMenus();
    if (!profiles[category]?.nodes?.some(n => n.id === id)) return;
    _movingNode = { category, id };

    const sel = document.getElementById('move-node-target');
    sel.innerHTML = '';
    Object.keys(profiles).forEach(c => {
        if (c === category) return;
        const o = document.createElement('option');
        o.value = c;
        o.textContent = c;
        sel.appendChild(o);
    });
    document.getElementById('move-node-newcat').value = '';
    document.getElementById('move-node-modal').style.display = 'block';
}

function closeMoveNodeModal() {
    document.getElementById('move-node-modal').style.display = 'none';
    _movingNode = null;
}

function confirmMoveNode() {
    if (!_movingNode) return;
    const { category, id } = _movingNode;
    const src = profiles[category];
    const idx = src ? src.nodes.findIndex(n => n.id === id) : -1;
    if (idx === -1) return closeMoveNodeModal();

    const newCat = document.getElementById('move-node-newcat').value.trim();
    const dest = newCat || document.getElementById('move-node-target').value;
    if (!dest || dest === category) return closeMoveNodeModal();
    if (newCat && !_validCategoryName(newCat)) return showToast(t('toast_category_bad_name'), 'error');

    if (!profiles[dest]) profiles[dest] = { url: null, nodes: [], custom: true };
    const node = src.nodes[idx];
    const wasActive = activeConfig === `${category}:${id}`;
    // Node ids are only unique within a category.
    if (profiles[dest].nodes.some(n => n.id === node.id)) {
        node.id = _uniqueNodeId(profiles[dest].nodes, node.id);
        if (_isGroupNode(node)) node.rawUri = 'pgroup://' + node.id;
    }
    src.nodes.splice(idx, 1);
    profiles[dest].nodes.push(node);
    categoryExpandedState[dest] = true;

    if (wasActive) {
        activeConfig = `${dest}:${node.id}`;
        saveActiveConfig();
    }
    saveProfiles();
    closeMoveNodeModal();
    renderProfiles();
    showToast(t('toast_node_moved', { cat: dest }), 'success');
    _refreshIfPolicyGroupsUsed();
}

// ===== Policy groups (routing.balancers) =====
//
// A policy group is an ordinary node that lives inside a category:
//   { id, name, protocol: 'policygroup', rawUri: 'pgroup://<id>',
//     pg: { type, source, filter } }
//   pg.type    random | roundRobin | leastPing | leastLoad (Xray strategy)
//   pg.source  '' = nodes from every category, otherwise one category name
//   pg.filter  case-insensitive regex tested against each node's remark
// It is selected, moved, renamed and deleted like any node. Membership is
// evaluated every time the config is generated, so new subscription nodes that
// match the filter join automatically. The id doubles as the group id used in
// xray tags and in routing rules ("group:<id>").

const POLICY_GROUP_TYPE_KEYS = {
    random: 'pg_type_random',
    roundRobin: 'pg_type_roundRobin',
    leastPing: 'pg_type_leastPing',
    leastLoad: 'pg_type_leastLoad',
    failover: 'pg_type_failover'
};
let currentEditingGroupId = null;

function _isGroupNode(n) {
    return !!n && typeof n.rawUri === 'string' && n.rawUri.indexOf('pgroup://') === 0 && !!n.pg;
}

function _toGroup(cat, n) {
    return {
        id: n.id, name: n.name, container: cat,
        type: n.pg.type, category: n.pg.source || '', filter: n.pg.filter || ''
    };
}

function _allPolicyGroups() {
    const out = [];
    Object.keys(profiles).forEach(c => {
        (profiles[c]?.nodes || []).forEach(n => { if (_isGroupNode(n)) out.push(_toGroup(c, n)); });
    });
    return out;
}

function _findPolicyGroup(id) {
    return _allPolicyGroups().find(g => g.id === id) || null;
}

function _policyGroupMeta(g) {
    const parts = [t(POLICY_GROUP_TYPE_KEYS[g.type] || 'pg_type_random'), g.category || t('opt_pg_all')];
    if ((g.filter || '').trim()) parts.push(`/${g.filter.trim()}/i`);
    parts.push(t('pg_nodes_count', { count: _policyGroupNodes(g).length }));
    return '⚖ ' + parts.join(' | ');
}

// Groups created by the earlier version were kept in advSettings.policyGroups;
// move them into the Manual category as normal nodes.
function _migrateLegacyPolicyGroups() {
    const legacy = advSettings.policyGroups;
    if (!Array.isArray(legacy) || legacy.length === 0) return;
    if (!profiles['Manual']) profiles['Manual'] = { url: null, nodes: [] };
    legacy.forEach(g => {
        if (!g || !g.id) return;
        profiles['Manual'].nodes.push({
            id: g.id, name: g.name, protocol: 'policygroup', address: '', port: '',
            rawUri: 'pgroup://' + g.id,
            pg: { type: g.type, source: g.category || '', filter: g.filter || '' }
        });
    });
    advSettings.policyGroups = [];
    saveProfiles();
    persistRoutingRules();
}

// Saved nodes that belong to `group` right now (de-duplicated by rawUri,
// because a node can sit in two categories after a subscription reload).
function _policyGroupNodes(group) {
    let re = null;
    const f = (group.filter || '').trim();
    if (f) {
        try { re = new RegExp(f, 'i'); } catch (e) { return []; }
    }
    const cats = group.category
        ? (profiles[group.category] ? [group.category] : [])
        : Object.keys(profiles);
    const seen = new Set();
    const out = [];
    cats.forEach(c => {
        (profiles[c]?.nodes || []).forEach(n => {
            if (!n || !n.rawUri || _isGroupNode(n) || seen.has(n.rawUri)) return;
            if (re && !re.test(_nodeRemark(n))) return;
            seen.add(n.rawUri);
            out.push(n);
        });
    });
    return out;
}

function _enabledGroupRuleIds() {
    const ids = new Set();
    (advSettings.routingRules || []).forEach(r => {
        if (!r || r.enabled === false) return;
        if (_ruleOutboundType(r) === 'group') ids.add(r.outboundTag.slice(POLICY_GROUP_PREFIX.length));
    });
    return ids;
}

// Only groups that an enabled rule (or the active node) uses are sent to
// helper.js, so unused groups cost nothing in config.json.
function _collectPolicyGroupsResolved(alsoId) {
    const wanted = _enabledGroupRuleIds();
    if (alsoId) wanted.add(alsoId);
    if (wanted.size === 0) return [];
    return _allPolicyGroups()
        .filter(g => wanted.has(g.id))
        .map(g => ({ id: g.id, type: g.type, uris: _policyGroupNodes(g).map(n => n.rawUri) }));
}

function _activeIsGroup() {
    if (!activeConfig) return false;
    const i = activeConfig.indexOf(':');
    const n = profiles[activeConfig.slice(0, i)]?.nodes?.find(x => x.id === activeConfig.slice(i + 1));
    return _isGroupNode(n);
}

// Node membership changed (delete / move / category removed / reload): if the
// active node or a rule depends on a group, regenerate the config.
function _refreshIfPolicyGroupsUsed() {
    if (_allPolicyGroups().length === 0) return;
    if (_activeIsGroup() || _enabledGroupRuleIds().size > 0) applyActiveConfig();
}

function openPolicyGroupModal(id) {
    const g = id ? _findPolicyGroup(id) : null;
    currentEditingGroupId = g ? g.id : null;

    const title = document.getElementById('pg-modal-title');
    const key = g ? 'modal_edit_pg_title' : 'modal_add_pg_title';
    title.setAttribute('data-i18n', key);
    title.textContent = t(key);

    document.getElementById('pg-name').value = g ? g.name : '';
    document.getElementById('pg-type').value = g && POLICY_GROUP_TYPE_KEYS[g.type] ? g.type : 'leastPing';
    document.getElementById('pg-filter').value = g ? (g.filter || '') : '';

    // Which category the group itself is saved in (new groups only; an
    // existing one is relocated with "Move to category").
    const cont = document.getElementById('pg-container');
    cont.innerHTML = '';
    const cats = Object.keys(profiles);
    if (!cats.includes('Manual')) cats.unshift('Manual');
    cats.forEach(c => {
        const o = document.createElement('option');
        o.value = c;
        o.textContent = c;
        cont.appendChild(o);
    });
    cont.value = g ? g.container : (cats.includes('Manual') ? 'Manual' : cats[0]);
    document.getElementById('pg-container-field').style.display = g ? 'none' : '';

    const sel = document.getElementById('pg-category');
    sel.innerHTML = '';
    const all = document.createElement('option');
    all.value = '';
    all.textContent = t('opt_pg_all');
    sel.appendChild(all);
    Object.keys(profiles).forEach(c => {
        const o = document.createElement('option');
        o.value = c;
        o.textContent = c;
        sel.appendChild(o);
    });
    // Keep a deleted source category visible instead of silently turning the
    // group into "all categories".
    if (g && g.category && !profiles[g.category]) {
        const o = document.createElement('option');
        o.value = g.category;
        o.textContent = g.category;
        sel.appendChild(o);
    }
    sel.value = g ? (g.category || '') : '';

    document.getElementById('policy-group-modal').style.display = 'block';
}

function closePolicyGroupModal() {
    document.getElementById('policy-group-modal').style.display = 'none';
    currentEditingGroupId = null;
}

function savePolicyGroup() {
    const name = document.getElementById('pg-name').value.trim();
    const type = document.getElementById('pg-type').value;
    const source = document.getElementById('pg-category').value;
    const filter = document.getElementById('pg-filter').value.trim();

    if (!name) return showToast(t('toast_pg_name_required'), 'error');
    if (!POLICY_GROUP_TYPE_KEYS[type]) return;
    if (filter) {
        try { new RegExp(filter, 'i'); } catch (e) {
            return showToast(t('toast_pg_bad_regex'), 'error');
        }
    }
    if (_allPolicyGroups().some(g => g.name === name && g.id !== currentEditingGroupId)) {
        return showToast(t('toast_pg_name_exists'), 'error');
    }

    let activeAffected = false;
    if (currentEditingGroupId) {
        const g = _findPolicyGroup(currentEditingGroupId);
        const node = g && profiles[g.container].nodes.find(n => n.id === g.id);
        if (!node) return;
        node.name = name;
        node.pg = { type, source, filter };
        activeAffected = activeConfig === `${g.container}:${g.id}`;
    } else {
        const dest = document.getElementById('pg-container').value || 'Manual';
        if (!profiles[dest]) profiles[dest] = { url: null, nodes: [] };
        // The id goes into xray tags/selectors, so keep it [a-z0-9] only and
        // unique within the destination category.
        let id;
        do { id = 'g' + Math.random().toString(36).slice(2, 8); }
        while (profiles[dest].nodes.some(n => n.id === id));
        profiles[dest].nodes.push({
            id, name, protocol: 'policygroup', address: '', port: '',
            rawUri: 'pgroup://' + id, pg: { type, source, filter }
        });
        categoryExpandedState[dest] = true;
    }

    saveProfiles();
    closePolicyGroupModal();
    renderProfiles();
    showToast(t('toast_pg_saved'), 'success');
    if (activeAffected || _enabledGroupRuleIds().size > 0) applyActiveConfig();
}


// ===== Stable node ids + subscription auto-update =====
//
// Node ids are "h_<hash>" where the hash covers the node's identity (buildNodeKey: protocol,
// address, port, credentials, transport... but NOT the remark). The same node therefore gets
// the same "<category>:<id>" every time a subscription is reloaded, which keeps a pinned node
// pinned. Hashing is plain JS (cyrb53, 53 bit) - no external command.
// "h_" cannot occur in the old random ids (base36), so migration is idempotent and a node whose
// fields were later edited keeps the id it has.

const HASH_ID_RE = /^h_[0-9a-z]+(-\d+)?$/;

function _cyrb53(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 2654435761);
        h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

// Ids only have to be unique inside one category. Two identical nodes (dedup off) get -2, -3...
function _uniqueNodeId(nodes, base) {
    const taken = new Set(nodes.map(n => n.id));
    let id = base, i = 2;
    while (taken.has(id)) id = `${base}-${i++}`;
    return id;
}

function _hashNodeId(node, takenIds) {
    const base = 'h_' + _cyrb53(buildNodeKey(node)).toString(36);
    let id = base, i = 2;
    while (takenIds.has(id)) id = `${base}-${i++}`;
    return id;
}

// One-time conversion of old random ids. Updates the pinned node (activeConfig) as well.
function _migrateNodeIds() {
    let changed = _ensureSubscriptionIds(), activeChanged = false;
    Object.keys(profiles).forEach(cat => {
        const nodes = profiles[cat]?.nodes || [];
        const taken = new Set(nodes.filter(n => HASH_ID_RE.test(n.id)).map(n => n.id));
        nodes.forEach(n => {
            if (!n || _isGroupNode(n) || HASH_ID_RE.test(n.id)) return;
            const oldId = n.id;
            n.id = _hashNodeId(n, taken);
            taken.add(n.id);
            if (activeConfig === `${cat}:${oldId}`) { activeConfig = `${cat}:${n.id}`; activeChanged = true; }
            changed = true;
        });
    });
    if (changed) saveProfiles();
    if (activeChanged) saveActiveConfig();
}

const AUTOCHECK_FILE = `${DATADIR}/autocheck_sublist.txt`;
const PENDING_FILE = `${DATADIR}/pending_sublist.txt`;

// Tells service.sh which subscriptions to refresh in the background: "<url>#<category>" per line
// (the category is whatever follows the LAST '#', so '#' inside a url is fine).
function syncAutocheckList() {
    const lines = [];
    Object.keys(profiles).forEach(cat => {
        const p = profiles[cat];
        if (!p || !p.url || p.autoupdate !== true) return;
        if (cat.indexOf('#') !== -1 || cat.indexOf('\n') !== -1) return;   // would break the line format
        if (!/^https?:\/\//i.test(p.url) || /[\r\n]/.test(p.url)) return;
        lines.push(`${p.url}#${cat}`);
    });
    if (lines.length === 0) {
        execShell(`rm -f ${shQuote(AUTOCHECK_FILE)}`, () => {});
    } else {
        writeFileB64(AUTOCHECK_FILE, lines.join('\n') + '\n');
    }
}

// Applies what service.sh downloaded in the background. The file is renamed first (atomic), so
// a write by the service while we parse can never be deleted by mistake. On any failure the
// service's cache is dropped, which makes it push everything again at its next round.
function importPendingSublist() {
    const f = shQuote(PENDING_FILE), w = shQuote(PENDING_FILE + '.processing');
    execShell(`[ -f ${f} ] && mv -f ${f} ${w} && cat ${w}`, (out, _err, errno) => {
        if (errno !== 0 || !out) return;
        let updated = [], routesChanged = false;
        try {
            const perCat = {};
            out.split('\n').forEach(line => {
                line = line.trim();
                const sep = line.indexOf(':');
                if (sep <= 0) return;
                const cat = line.slice(0, sep);
                const text = decodeBase64(line.slice(sep + 1));
                (perCat[cat] = perCat[cat] || []).push(...extractUrisFromText(text));
            });
            Object.keys(perCat).forEach(cat => {
                if (!profiles[cat] || !profiles[cat].url) return;          // category was deleted meanwhile
                const previous = profiles[cat].nodes;
                const ok = parseAndAppendNodes(cat, perCat[cat], null, true, true);
                if (ok && _syncRouteNodes(profiles[cat], previous).changed) routesChanged = true;
                if (ok) updated.push(cat);
            });
            if (updated.length) {
                saveProfiles();
                if (routesChanged) writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)));
                renderProfiles();
                _refreshIfPolicyGroupsUsed();
                showToast(t('toast_sublist_updated', { cats: updated.join(', ') }), 'success');
                autoFetchFlags(updated);
            }
            execShell(`rm -f ${w}`, () => {});
        } catch (e) {
            console.error('[importPendingSublist]', e);
            execShell(`rm -rf ${shQuote(DATADIR + '/sublist_cache')} ${w}`, () => {});
        }
    });
}

// IP hunter needs the root engine (netlink / ip rules): hide its panel in non-root mode.
(function () {
    if (!MV_NONROOT) return;
    const hide = () => {
        const p = document.getElementById('ip-hunter-panel');
        if (p) p.style.display = 'none';
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hide);
    else hide();
})();


// ===== Share proxy via Shizuku (non-root mode) =====
// Hotspot / USB-tethering clients use the proxy without root. The app does the work
// (ShizukuHotspot.java); this card only shows its state (ksu.hotspotInfo) and starts / stops it.
// Failures come back as "<code>|<detail>"; the code picks the localised hint.
let _shizukuTimer = null;
let _shizukuInfo = null;

function initShizukuShare() {
    const k = window.ksu;
    const box = document.getElementById('shizuku-share-box');
    if (!box || !k || typeof k.hotspotInfo !== 'function') return;
    box.style.display = '';
    if (!MV_NONROOT) {          // root mode: the helper starts from the root shell, no Shizuku / adb pairing
        const d = document.getElementById('shizuku-desc-root');
        const d0 = box.querySelector('[data-i18n="desc_shizuku_share"]');
        if (d) d.style.display = '';
        if (d0) d0.style.display = 'none';
        const ar = document.getElementById('shizuku-auto-row');
        if (ar) ar.style.display = 'none';
    }
    document.getElementById('set-shizuku-wifi').checked = true;      // Wi-Fi hotspot is always shared (toggle hidden)
    document.getElementById('set-shizuku-usb').checked = advSettings.shizukuShareUsb === true;
    document.getElementById('set-shizuku-auto').checked = advSettings.shizukuShareAuto === true;
    refreshShizukuShare();
    if (!_shizukuTimer) _shizukuTimer = setInterval(() => { if (!document.hidden) refreshShizukuShare(); }, 3000);
}

function saveShizukuShareSettings() {
    advSettings.shizukuShareWifi = true;
    advSettings.shizukuShareUsb = document.getElementById('set-shizuku-usb').checked;
    advSettings.shizukuShareAuto = document.getElementById('set-shizuku-auto').checked;
    writeFileB64(SETTINGS_FILE, utoa(JSON.stringify(advSettings)), () => {});
}

function _shizukuFmtBytes(n) {
    n = Number(n) || 0;
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return n.toFixed(i ? 1 : 0) + ' ' + u[i];
}

function refreshShizukuShare() {
    const k = window.ksu;
    const txt = document.getElementById('shizuku-status-text');
    const btn = document.getElementById('shizuku-action-btn');
    if (!txt || !btn || !k || typeof k.hotspotInfo !== 'function') return;
    let info;
    try { info = JSON.parse(k.hotspotInfo()); } catch (e) { return; }
    _shizukuInfo = info;
    let msg, label, enabled = true;
    if (!info.supported) {
        msg = t('shizuku_state_unsupported'); label = t('btn_shizuku_start'); enabled = false;
    } else if (info.state === 'STARTING') {
        msg = t('shizuku_state_starting'); label = t('btn_shizuku_stop');
    } else if (info.state === 'ACTIVE') {
        msg = t('shizuku_state_active', {
            n: info.clientCount || 0,
            up: _shizukuFmtBytes(info.bytesUp), down: _shizukuFmtBytes(info.bytesDown)
        });
        label = t('btn_shizuku_stop');
    } else if (info.shizuku === 'not_installed' && !info.adbPaired && !info.root) {
        msg = t('shizuku_state_not_installed'); label = t('btn_shizuku_install');
    } else if (info.shizuku === 'not_running' && !info.adbPaired && !info.root) {
        msg = t('shizuku_state_not_running'); label = t('btn_shizuku_open');
    } else if (info.shizuku === 'permission' && !info.adbPaired && !info.root) {
        msg = t('shizuku_state_permission'); label = t('btn_shizuku_grant');
    } else if (info.state === 'ERROR') {
        msg = _shizukuErrorText(info.code, info.detail); label = t('btn_shizuku_start');
    } else if (!info.engineRunning) {
        msg = t('shizuku_state_engine_off'); label = t('btn_shizuku_start'); enabled = false;
    } else {
        msg = t('shizuku_state_ready'); label = t('btn_shizuku_start');
    }
    txt.textContent = msg;
    btn.textContent = label;
    btn.disabled = !enabled;

    // adb pairing row: the way to share without Shizuku (needs ksu.hotspotOpenAdbPairing)
    const adbRow = document.getElementById('adb-pair-row');
    if (adbRow) {
        const has = !info.root && typeof k.hotspotOpenAdbPairing === 'function';
        adbRow.style.display = has ? '' : 'none';
        if (has) {
            document.getElementById('adb-status-text').textContent =
                t(info.adbPaired ? (info.adbTcp ? 'adb_state_paired_tcp' : 'adb_state_paired') : 'adb_state_unpaired');
            document.getElementById('adb-pair-btn').textContent =
                t(info.adbPaired ? 'btn_adb_repair' : 'btn_adb_pair');
        }
    }
}

function adbPairAction() {
    const k = window.ksu;
    if (k && typeof k.hotspotOpenAdbPairing === 'function') k.hotspotOpenAdbPairing();
}

function _shizukuErrorText(code, detail) {
    const key = 'shizuku_err_' + String(code || 'failed').replace(/[^a-z_]/g, '');
    const base = (typeof i18n !== 'undefined' && ((i18n[currentLang] && key in i18n[currentLang]) || (i18n.en && key in i18n.en))) ? t(key) : t('shizuku_err_failed');
    return detail ? base + ' (' + detail + ')' : base;
}

function shizukuShareAction() {
    const k = window.ksu;
    const info = _shizukuInfo;
    if (!k || !info) return;
    if (info.state === 'STARTING' || info.state === 'ACTIVE') {
        window.__shizukuStopCb = () => { showToast(t('toast_shizuku_stopped'), 'success'); refreshShizukuShare(); };
        k.hotspotStop('__shizukuStopCb');
        return;
    }
    if (!info.root && !info.adbPaired && (info.shizuku === 'not_installed' || info.shizuku === 'not_running')) { k.hotspotOpenShizuku(); return; }
    if (!info.root && !info.adbPaired && info.shizuku === 'permission') {
        if (k.hotspotRequestPermission() === 'denied_forever') {
            showToast(t('shizuku_err_denied_forever'), 'error');
            k.hotspotOpenShizuku();
        }
        return;
    }
    const opts = JSON.stringify({
        wifi: true,
        usb: document.getElementById('set-shizuku-usb').checked
    });
    window.__shizukuStartCb = (errno, out, err) => {
        if (errno === 0) {
            showToast(t('toast_shizuku_started'), 'success');
        } else {
            const i = String(err).indexOf('|');
            showToast(_shizukuErrorText(i < 0 ? 'failed' : err.slice(0, i), i < 0 ? err : err.slice(i + 1)), 'error');
        }
        refreshShizukuShare();
    };
    k.hotspotStart(opts, '__shizukuStartCb');
    refreshShizukuShare();
}

(function () {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(initShizukuShare, 0));
    else setTimeout(initShizukuShare, 0);
})();


// ===== Custom Hosts: import / export / delete all =====
// Import MERGES into the current list (same domain -> IPs are added); "Delete all" first gives a replace.
function _mergeHostsText(text) {
    const incoming = parseHostsEntries(text);
    if (!incoming.length) return 0;
    const byDomain = new Map(hostsEntries.map(e => [e.domain, e]));
    incoming.forEach(e => {
        const cur = byDomain.get(e.domain);
        if (cur) e.ips.forEach(ip => { if (!cur.ips.includes(ip)) cur.ips.push(ip); });
        else { const n = { domain: e.domain, ips: e.ips.slice() }; hostsEntries.push(n); byDomain.set(e.domain, n); }
    });
    hostsEntries.sort((a, b) => a.domain.localeCompare(b.domain));
    persistHostsEntries(() => {
        loadHostsDomainList();
        applyActiveConfig();
        showToast(t('toast_hosts_imported', { count: incoming.length }), 'success');
    });
    return incoming.length;
}

function importHostsFromFile() {
    document.getElementById('hosts-import-input').click();
}

function handleHostsFileImport(event) {
    const file = event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => { if (!_mergeHostsText(String(e.target.result || ''))) showToast(t('toast_hosts_import_empty'), 'error'); };
    reader.readAsText(file);
    event.target.value = '';
}

async function importHostsFromClipboard() {
    try {
        const text = await navigator.clipboard.readText();
        if (!_mergeHostsText(text || '')) showToast(t('toast_hosts_import_empty'), 'error');
    } catch (e) {
        showToast(t('toast_clipboard_empty'), 'error');
    }
}

function exportHostsFile() {
    if (!hostsEntries.length) { showToast(t('toast_hosts_export_empty'), 'error'); return; }
    const text = serializeHostsFile(hostsEntries);
    const k = window.ksu;
    if (k && typeof k.saveTextFile === 'function') {
        window.__hostsSaveCb = (code) => { if (code === 0) showToast(t('toast_hosts_exported'), 'success'); };
        k.saveTextFile('hosts.txt', text, '__hostsSaveCb');
        return;
    }
    navigator.clipboard.writeText(text).then(
        () => showToast(t('toast_hosts_exported_clip'), 'success'),
        () => showToast(t('toast_rules_export_fail'), 'error'));
}

async function clearAllHosts() {
    if (!hostsEntries.length) return;
    if (!await showConfirm(t('confirm_clear_hosts', { count: hostsEntries.length }))) return;
    hostsEntries = [];
    persistHostsEntries(() => {
        loadHostsDomainList();
        applyActiveConfig();
        showToast(t('toast_hosts_cleared'), 'success');
    });
}


// ===== Deep links: v2rayng:// and magicv2ray:// install-config?url=<urlencoded> =====
// The app only lets an http(s) URL through (MainActivity.linkUrl). Any web page or app can fire these
// links, so the user is always asked before the subscription is fetched and added.
async function checkDeepLink() {
    const k = window.ksu;
    if (!k || typeof k.takePendingLink !== 'function') return;
    const url = String(k.takePendingLink() || '').trim();
    if (!url) return;
    if (!await showConfirm(t('confirm_deeplink_sub', { url }))) return;
    importFromText(url);
}
window.checkDeepLink = checkDeepLink;

// The app header's height depends on language and font size; section title bars stick right below it.
(() => {
    const header = document.querySelector('.container > header');
    if (!header || !window.ResizeObserver) return;
    // Round down: a fraction of a pixel under the header is hidden, a fraction of a pixel below it is a gap.
    new ResizeObserver(() => document.documentElement.style.setProperty('--app-header-h', `${Math.floor(header.getBoundingClientRect().height)}px`))
        .observe(header, { box: 'border-box' });
})();
