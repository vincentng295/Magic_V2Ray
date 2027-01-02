// Normalize outbound settings (vless/vmess/trojan/shadowsocks/socks/http): Xray-core 26.x uses flat
// settings; older saved configs still carry settings.vnext[0] / settings.servers[0].
function _flatOutboundSettings(outbound) {
    const s = (outbound && outbound.settings) || {};
    if (Array.isArray(s.vnext) && s.vnext[0]) {
        const v = s.vnext[0], u = (v.users && v.users[0]) || {};
        return Object.assign({ address: v.address, port: v.port }, u);
    }
    if (Array.isArray(s.servers) && s.servers[0]) {
        const v = s.servers[0], u = (v.users && v.users[0]) || {};
        const flat = Object.assign({}, v, u);
        delete flat.users;
        return flat;
    }
    return s;
}

// Happy Eyeballs (RFC 8305) for freedom outbounds ("proxy" in no-proxy mode
// and "direct"). When a domain resolves to several IPs (UseIP), Xray races
// IPv4/IPv6 connection attempts instead of waiting for each one to time out.
//   interleave       - alternate address families every N addresses
//   maxConcurrentTry - max simultaneous connection attempts
//   tryDelayMs       - delay before starting the next attempt
const FREEDOM_HAPPY_EYEBALLS = {
    interleave: 2,
    maxConcurrentTry: 4,
    tryDelayMs: 250
};

// The sockopt of the `direct` freedom outbound. Every proxy outbound that dials the
// network itself (no chain hop in front of it) uses the very same one, so it resolves
// and connects exactly like `direct` does, without `dialerProxy: "direct"` (which would
// route each connection through the freedom outbound: an extra in-memory pipe and one
// more copy of every byte). Returns a fresh object each call.
function directSockopt() {
    return {
        "domainStrategy": "UseIP",
        "happyEyeballs": { ...FREEDOM_HAPPY_EYEBALLS }
    };
}

// Preset DNS "hosts" overrides for well-known DoH/DoT resolver hostnames and
// the googleapis.cn mainland mirror. Xray resolves these itself before
// querying upstream, so pinning them here avoids resolver loops (a DoH
// hostname that needs DNS to resolve, resolved via that same DoH server)
// and keeps the mainland googleapis mirror pointed at the real service.
// Merged into dns.hosts for every generated config in convert_uri_to_xray_json().
const DEFAULT_DNS_HOSTS = {
    "localhost": ["127.0.0.1", "::1"], // Localhost
    "ip6-localhost": ["::1"], // Localhost IPv6
    "domain:gateway-magic.huskydg.dpdns.org" : ["198.18.0.1", "fdfe:dcba:9876::1", "2001:db8:7872:6179::1"], // Magic gateway IP
    "domain:googleapis.cn": "googleapis.com",
    "gateway.local": "gateway.magicv2ray.huskydg.internal", // alias of the Xray fork's built-in host: the device's own addresses, read at query time
    "hakumaworld.dpdns.org": ["198.18.0.1", "2001:db8:7872:6179::1"], // Alternative Magic gateway IP
    "dns.alidns.com": ["223.5.5.5", "223.6.6.6", "2400:3200::1", "2400:3200:baba::1"],
    "dns.sse.cisco.com": ["208.67.220.220", "208.67.222.222", "2620:119:35::35", "2620:119:53::53"],
    "dns.umbrella.com": ["208.67.220.220", "208.67.222.222", "2620:119:35::35", "2620:119:53::53"],
    "one.one.one.one": ["1.1.1.1", "1.0.0.1", "2606:4700:4700::1111", "2606:4700:4700::1001"],
    "1dot1dot1dot1.cloudflare-dns.com": ["1.1.1.1", "1.0.0.1", "2606:4700:4700::1111", "2606:4700:4700::1001"],
    "dns.cloudflare.com": ["162.159.61.8", "172.64.41.8", "2a06:98c1:52::8", "2803:f800:53::8"],
    "cloudflare-dns.com": ["104.16.248.249", "104.16.249.249", "2606:4700::6810:f8f9", "2606:4700::6810:f9f9"],
    "engage.cloudflareclient.com": ["162.159.192.1", "2606:4700:d0::a29f:c001"],
    "doh.pub": ["1.12.12.12", "120.53.53.53"],
    "dot.pub": ["1.12.12.12", "120.53.53.53"],
    "dns.google": ["8.8.8.8", "8.8.4.4", "2001:4860:4860::8888", "2001:4860:4860::8844"],
    "dns.quad9.net": ["9.9.9.9", "149.112.112.112", "2620:fe::fe", "2620:fe::9"],
    "dns.sb": ["45.11.45.11", "185.222.222.222", "2a09::", "2a11::"],
    "common.dot.dns.yandex.net": ["77.88.8.8", "77.88.8.1", "2a02:6b8::feed:0ff", "2a02:6b8:0:1::feed:0ff"],
};

// ===== Custom DNS hosts =====
// Two input formats are accepted:
//   1. JSON object:  { "example.com": ["1.2.3.4"], "domain:foo.cn": "foo.com" }
//   2. /etc/hosts-style text:  1.2.3.4 example.com www.example.com
//      (or "key value..." to create a domain alias, e.g.
//      "domain:googleapis.cn googleapis.com")
// An empty/null value, or a line prefixed with "!" or "-" in text format,
// means DELETE that key from DEFAULT_DNS_HOSTS — the only way to drop a
// built-in default without editing helper.js.
const HOSTS_KEY_PREFIX_RE = /^(domain|full|keyword|regexp|geosite|ext):/i;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function isIpv4Addr(s) { return IPV4_RE.test(s); }
function isIpv6Addr(s) {
    // Loose but good enough to distinguish an IP from a hostname — Xray
    // itself will reject a genuinely malformed address.
    return s.includes(":") && /^[0-9a-f:]+(\.[0-9.]+)?(%[\w.-]+)?$/i.test(s);
}
function isIpAddr(s) { return isIpv4Addr(s) || isIpv6Addr(s); }

function normalizeHostKey(key) {
    const k = String(key || "").trim();
    if (!k) return "";
    const m = k.match(HOSTS_KEY_PREFIX_RE);
    if (!m) return k.toLowerCase().replace(/\.$/, "");
    const prefix = m[0].toLowerCase();
    const rest = k.slice(m[0].length).trim();
    // regexp: keep case as-is — the pattern itself may be case-sensitive.
    return prefix === "regexp:" ? prefix + rest : prefix + rest.toLowerCase().replace(/\.$/, "");
}

// Returns: array of IPs | domain-alias string | null (= delete this key).
// Xray accepts either a string (an IP or a domain alias) or an array of IPs
// for a hosts value — a mixed/domain array is not valid config, so a domain
// found in the list always collapses to a single string.
function normalizeHostValue(value) {
    if (value === null || value === undefined) return null;
    const list = (Array.isArray(value) ? value : String(value).split(/[\s,]+/))
        .map(x => String(x).trim())
        .filter(Boolean);
    if (!list.length) return null;

    const ips = [];
    const domains = [];
    for (const item of list) (isIpAddr(item) ? ips : domains).push(item);

    if (ips.length) return [...new Set(ips)];
    return domains[0];
}

// input: object | JSON string | /etc/hosts-style text.
// Returns { hosts, errors } — errors are informational only and never block
// config generation: a broken line is skipped, the rest is still applied.
function parseCustomHosts(input) {
    const hosts = {};
    const errors = [];
    if (!input) return { hosts, errors };

    let raw = input;
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed) return { hosts, errors };
        if (trimmed.startsWith("{")) {
            try {
                raw = JSON.parse(trimmed);
            } catch (e) {
                return { hosts, errors: ["JSON: " + e.message] };
            }
        }
    }

    if (typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) {
            const key = normalizeHostKey(k);
            if (!key) continue;
            hosts[key] = normalizeHostValue(v);
        }
        return { hosts, errors };
    }

    // --- Text format ---
    String(raw).split(/\r?\n/).forEach((line, i) => {
        const text = line.replace(/(^|\s)#.*$/, "").trim();
        if (!text) return;

        // Delete a default: "!one.one.one.one" or "-doh.pub"
        if (/^[!-]/.test(text)) {
            const key = normalizeHostKey(text.slice(1));
            if (key) hosts[key] = null;
            return;
        }

        const parts = text.split(/[\s,]+/).filter(Boolean);
        if (parts.length < 2) {
            errors.push(`L${i + 1}: "${text}"`);
            return;
        }

        if (isIpAddr(parts[0])) {
            // /etc/hosts order: IP first, so invert into hostname -> [IP...]
            const ip = parts[0];
            for (const name of parts.slice(1)) {
                const key = normalizeHostKey(name);
                if (!key) continue;
                const prev = Array.isArray(hosts[key]) ? hosts[key] : [];
                hosts[key] = [...new Set([...prev, ip])];
            }
        } else {
            const key = normalizeHostKey(parts[0]);
            if (!key) { errors.push(`L${i + 1}: "${text}"`); return; }
            hosts[key] = normalizeHostValue(parts.slice(1));
        }
    });

    return { hosts, errors };
}

// Custom entries override the defaults key-by-key; any key not mentioned is
// left untouched, so googleapis.cn and every built-in DoH resolver survive
// unless the user deliberately removes one with "!key".
function mergeDnsHosts(base, custom) {
    const out = { ...(base || {}) };
    for (const [k, v] of Object.entries(custom || {})) {
        if (v === null) delete out[k];
        else out[k] = v;
    }
    return out;
}

// Single entry point used by convert_uri_to_xray_json(). Wrapped in
// try/catch so a malformed hosts file can never break config generation.
// Source moved from settings.customHosts (settings.base64) to the Custom
// Hosts tab's own file (HOSTS_FILE, real /etc/hosts syntax) — main.js
// keeps the small in-memory `hostsFileText` cache in sync with disk on
// every write, so generation here can stay synchronous.
// Parsing + merging a large hosts file is expensive and this runs for every generated
// config (connect, reload, every node probe), so the result is memoised on the exact hosts
// text. Callers get a shallow copy: they add/delete keys (system-DNS pinning), never the
// cached object.
let _dnsHostsMemo = { text: null, legacy: null, merged: null };
function buildDnsHosts(settings) {
    try {
        const hasFile = (typeof hostsFileText !== 'undefined' && hostsFileText);
        const legacy = hasFile ? null : (settings && settings.customHosts);
        if (_dnsHostsMemo.merged && _dnsHostsMemo.text === (hasFile ? hostsFileText : null)
            && _dnsHostsMemo.legacy === (legacy || null)) {
            return { ..._dnsHostsMemo.merged };
        }
        const hosts = hasFile
            ? parseStandardHostsFile(hostsFileText)
            : parseCustomHosts(legacy).hosts; // pre-migration fallback
        const merged = mergeDnsHosts(DEFAULT_DNS_HOSTS, hosts);
        _dnsHostsMemo = { text: hasFile ? hostsFileText : null, legacy: legacy || null, merged };
        return { ...merged };
    } catch (e) {
        return { ...DEFAULT_DNS_HOSTS };
    }
}

// ===== Custom Hosts tab helpers =====
// HOSTS_FILE is a genuine /etc/hosts file: "IP hostname [hostname2 ...]
// [# comment]", one mapping per line. A hostname that needs several IPs
// gets several lines (exactly how real hosts files, and DNS A records,
// already work) rather than one comma-packed line — so the file stays
// something a person could open and recognize outside this app too.
// There is no domain-to-domain aliasing here (unlike the old
// settings.customHosts format): that was a Xray-only extension with no
// equivalent in real hosts syntax, so the tab that edits a real hosts file
// doesn't offer it.

// A big imported hosts list (ad-block lists, other tools' exports) nearly always contains
// junk: IPv6 zone ids ("fe80::1%lo0"), IP literals used as a "hostname" ("0.0.0.0 0.0.0.0"),
// labels with illegal characters, over-long names. Xray refuses the WHOLE config when one
// dns.hosts entry is malformed, so the core would not start at all. Such lines are skipped
// here instead (parse side) and again when dns.hosts is built.
const HOSTS_NAME_RE = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/;

function isUsableHostsKey(key) {
    const k = String(key || '');
    if (!k) return false;
    const m = k.match(HOSTS_KEY_PREFIX_RE);
    if (m) {
        const prefix = m[0].toLowerCase();
        const rest = k.slice(m[0].length);
        if (!rest) return false;
        if (prefix === 'regexp:') {
            try { new RegExp(rest); return true; } catch (e) { return false; }
        }
        if (prefix === 'geosite:' || prefix === 'ext:') return true;
        return HOSTS_NAME_RE.test(rest);
    }
    return HOSTS_NAME_RE.test(k) && !isIpAddr(k);
}

// IP usable as a dns.hosts value: plain v4/v6, no "%zone" suffix.
function isUsableHostsIp(ip) {
    return typeof ip === 'string' && ip.indexOf('%') === -1 && isIpAddr(ip);
}

// Parses a whole hosts-file text into { hostname: [ip, ip, ...] } for
// dns.hosts generation. Comment-only and blank lines are skipped; a
// trailing "# ..." on a data line is stripped first. A line whose first
// token isn't a real IP is ignored rather than erroring, so a hand-edited
// file with typos never breaks config generation — it just drops that line.
function parseStandardHostsFile(text) {
    const hosts = {};
    String(text || '').split(/\r?\n/).forEach(rawLine => {
        const line = rawLine.replace(/#.*/, '').trim();
        if (!line) return;
        const parts = line.split(/\s+/).filter(Boolean);
        if (parts.length < 2) return;
        const ip = parts[0];
        if (!isUsableHostsIp(ip)) return;
        for (const name of parts.slice(1)) {
            const key = normalizeHostKey(name);
            if (!key || !isUsableHostsKey(key)) continue;
            const prev = hosts[key];
            if (!Array.isArray(prev)) hosts[key] = [ip];
            else if (!prev.includes(ip)) prev.push(ip);
        }
    });
    return hosts;
}

// Parses one data line (never a comment/header line) for the list UI.
// Returns null if the line isn't a valid "IP host..." mapping.
function parseStandardHostsDataLine(line) {
    const clean = String(line || '').replace(/#.*/, '').trim();
    if (!clean) return null;
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length < 2) return null;
    const ip = parts[0];
    if (!isUsableHostsIp(ip)) return null;
    const hostnames = parts.slice(1).map(normalizeHostKey).filter(k => k && isUsableHostsKey(k));
    if (!hostnames.length) return null;
    return { ip, hostnames };
}

// Parses a whole hosts-file text into an array of { domain, ips: [...] }
// entries, sorted by domain. Lines for the same hostname — whether spread
// across several lines or repeated within one multi-hostname line — are
// merged into a single entry. Pure JS: no awk/sed/grep/sort involved, so
// there's exactly one place that defines how a line is read.
function parseHostsEntries(text) {
    const map = new Map(); // domain -> Set(ip)
    String(text || '').split(/\r?\n/).forEach(rawLine => {
        const parsed = parseStandardHostsDataLine(rawLine);
        if (!parsed) return;
        parsed.hostnames.forEach(domain => {
            if (!map.has(domain)) map.set(domain, new Set());
            map.get(domain).add(parsed.ip);
        });
    });
    return Array.from(map.entries())
        .map(([domain, ipSet]) => ({ domain, ips: Array.from(ipSet) }))
        .sort((a, b) => a.domain.localeCompare(b.domain));
}

// Serializes entries back into the full file text, under the standard
// header — one "ip<TAB>domain" line per IP, exactly the shape
// parseHostsEntries() reads back.
function serializeHostsFile(entries) {
    const lines = [];
    (entries || []).forEach(e => (e.ips || []).forEach(ip => lines.push(`${ip}\t${e.domain}`)));
    return HOSTS_HEADER_TEXT + '\n' + (lines.length ? lines.join('\n') + '\n' : '');
}

const LEGACY_DNS = [
    "https://one.one.one.one/dns-query", // DoH DNS for Cloudflare
    "https://dns.google/dns-query", // DoH DNS for Google
]

// Direct and Proxy DNS servers answer apps' queries (hijack) and routing lookups; resolving what an outbound dials
// is left to the "outbound" servers. A server with a purpose and no domain rules is picked ahead of every domain
// rule (FakeDNS and Direct DNS included), so the Proxy DNS servers carry a match-all rule to keep their place.
const APP_DNS_PURPOSE = ["hijack", "routing"];
function _proxyDnsServer(address, extra) {
    return { address: address, ...extra, domains: ["regexp:.+"], purpose: APP_DNS_PURPOSE };
}

// FakeDNS address pools. The IPv6 pool is only added when IPv6 is enabled
// (see buildFakeDnsPools). Both are IETF "benchmarking" ranges (RFC2544 /
// RFC5180) rather than RFC1918/ULA space on purpose: Chromium's Private/
// Local Network Access only flags RFC1918 and fc00::/7 (ULA) as
// private/local, so a benchmarking pool never triggers Chrome's "wants to
// access devices on your local network" prompt the way an fc00::/7-based
// pool did. Neither range needs (or gets) a LAN-bypass carve-out in
// service.sh, since neither is in LAN_BYPASS_V4/V6 to begin with.
const FAKEDNS_POOL_V4 = "198.19.0.0/16";
const FAKEDNS_POOL_V6 = "2001:2::/48";

// dns.fakedns entries for the current settings.
function buildFakeDnsPools(settings) {
    return [
        { ipPool: FAKEDNS_POOL_V4, poolSize: 65535 },
        { ipPool: FAKEDNS_POOL_V6, poolSize: 65535 },
    ];
}

// Foreign DNS field default: every LEGACY_DNS entry, comma-separated.
const DEFAULT_FOREIGN_DNS = LEGACY_DNS.join(", ");

// Domains answered by the Direct DNS servers (comma-separated, editable in the
// DNS servers modal). Same pair the domestic server was hardcoded to before.
const DEFAULT_DIRECT_DNS_DOMAINS = "geosite:cn, geosite:private";

// Built-in DNS server sets (settings.dnsPreset). A set replaces the four DNS lists only while the config is
// generated: the user's own lists stay saved and are used again with "custom" (or any unknown value).
const DNS_PRESETS = Object.freeze({
    global: Object.freeze({
        directDns: "",
        directDnsDomains: "",
        foreignDns: DEFAULT_FOREIGN_DNS,
        dnsOutboundDomain: "localdns"
    }),
    chinese: Object.freeze({
        directDns: "quic+local://223.5.5.5",
        directDnsDomains: DEFAULT_DIRECT_DNS_DOMAINS,
        foreignDns: DEFAULT_FOREIGN_DNS,
        dnsOutboundDomain: "localdns"
    }),
    russian: Object.freeze({
        // Yandex DNS (basic). Sent "direct" by _buildDnsUpstreamRoutingRules().
        directDns: "https://common.dot.dns.yandex.net/dns-query",
        directDnsDomains: "geosite:category-ru, geosite:private",
        foreignDns: DEFAULT_FOREIGN_DNS,
        dnsOutboundDomain: "localdns"
    }),
    iranian: Object.freeze({
        // The network's own resolver: answers Iranian names without depending on a third-party server.
        directDns: "localdns",
        directDnsDomains: "geosite:category-ir, geosite:private",
        foreignDns: DEFAULT_FOREIGN_DNS,
        dnsOutboundDomain: "localdns"
    })
});

// "auto" follows the device time zone: offline, needs no permission, and is not changed by the proxy exit IP.
const COUNTRY_TIME_ZONES = Object.freeze({
    cn: /^Asia\/(Shanghai|Urumqi|Chongqing|Chungking|Harbin|Kashgar)$/,
    ru: /^(Europe\/(Moscow|Kaliningrad|Samara|Volgograd|Astrakhan|Kirov|Saratov|Ulyanovsk)|Asia\/(Yekaterinburg|Omsk|Novosibirsk|Barnaul|Tomsk|Novokuznetsk|Krasnoyarsk|Irkutsk|Chita|Yakutsk|Khandyga|Vladivostok|Ust-Nera|Magadan|Sakhalin|Srednekolymsk|Kamchatka|Anadyr))$/,
    ir: /^(Asia\/Tehran|Iran)$/
});

// "cn" | "ru" | "ir" | "" (anywhere else).
function detectCountry(timeZone) {
    let tz = timeZone;
    if (tz === undefined) {
        try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { tz = ""; }
    }
    return Object.keys(COUNTRY_TIME_ZONES).find(c => COUNTRY_TIME_ZONES[c].test(tz || "")) || "";
}

// The built-in DNS set "auto" stands for.
function resolveDnsPresetName(name, timeZone) {
    if (name !== "auto") return name;
    return { cn: "chinese", ru: "russian", ir: "iranian" }[detectCountry(timeZone)] || "global";
}

// The settings with the selected set's lists filled in, as a copy.
function applyDnsPreset(settings) {
    const name = settings && resolveDnsPresetName(settings.dnsPreset);
    const preset = name && Object.prototype.hasOwnProperty.call(DNS_PRESETS, name) ? DNS_PRESETS[name] : null;
    return preset ? Object.assign({}, settings, preset) : settings;
}

// Direct DNS domain lists whose answers must also be in the matching geoip.
const DNS_DOMAIN_EXPECT_IPS = Object.freeze({
    "geosite:cn": "geoip:cn",
    "geosite:category-ru": "geoip:ru",
    "geosite:category-ir": "geoip:ir",
    "geosite:private": "geoip:private"
});

// Splits a comma-separated DNS list (as typed in a text field) into a clean
// array: trims each entry and drops empty ones.
function splitDnsList(str) {
    return String(str || "").split(",").map(s => s.trim()).filter(Boolean);
}

// Helper to decode Base64 safely for both Browser and Node.js environments.
// Accepts both the standard and the URL-safe alphabet and tolerates missing
// padding, because subscription providers emit all three variants.
function decodeBase64(str) {
    str = str.trim().replace(/-/g, '+').replace(/_/g, '/');
    while (str.length % 4) str += '=';
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(str, 'base64').toString('utf-8');
    }
    return decodeURIComponent(atob(str).split('').map(c => {
        return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
    }).join(''));
}

// Same as decodeBase64 but yields null instead of throwing, for callers that
// treat "not base64" as a normal branch rather than an error.
function tryDecodeBase64(str) {
    try {
        const out = decodeBase64(str);
        return out || null;
    } catch (e) {
        return null;
    }
}

function utoa(str) {
    const bytes = new TextEncoder().encode(str);
    // Spreading every byte into one fromCodePoint() call throws RangeError (too many
    // arguments) beyond ~100 KB: a large hosts import then failed to be written and
    // vanished on reload. Convert in chunks instead.
    let binString = '';
    for (let i = 0; i < bytes.length; i += 8192) {
        binString += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return btoa(binString);
}

// ---------------------------------------------------------------------------
// IPv6 host helpers.
//
// `new URL(...)`'s `.hostname` (and any manual host:port split on a URI)
// always keeps an IPv6 literal wrapped in brackets, e.g. "[2001:db8::1]",
// because that's the only unambiguous way to embed it in a combined
// "host:port" string. Xray-core's *standalone* address fields (vless/trojan
// vnext/servers address, shadowsocks server address, hysteria "settings"
// address, socks/http server address) are NOT combined with a port in the
// same string, so they want the bare address instead — passing the
// brackets through verbatim makes Xray treat "[2001:db8::1]" as a literal
// (unresolvable) domain name rather than an IPv6 address. WireGuard's
// "endpoint" field is the one exception: it IS a combined host:port string,
// so it must keep the brackets and is left untouched by this helper.
// ---------------------------------------------------------------------------
function unwrapIPv6(host) {
    if (typeof host === 'string' && host.length > 2 && host.charAt(0) === '[' && host.charAt(host.length - 1) === ']') {
        return host.slice(1, -1);
    }
    return host;
}

// Inverse of unwrapIPv6: re-wrap a bare IPv6 literal in brackets before it
// is interpolated back into a "host:port" position inside a URI (the
// convert_outbound_to_uri direction). Without this, "2001:db8::1:8388"
// would be ambiguous / wrongly split by any later host:port parser.
function bracketIPv6(address) {
    if (typeof address === 'string' && address.indexOf(':') !== -1 && address.charAt(0) !== '[') {
        return `[${address}]`;
    }
    return address;
}

// Some subscription generators / third-party tools emit wg://, hysteria2://
// (and occasionally vless/trojan/socks/http) URIs with a bare IPv6 host —
// no brackets — e.g. "wg://key@2606:4700::1:51820". The WHATWG URL parser
// cannot make sense of that (ambiguous colons) and throws immediately, so
// the node is rejected outright. Detect that shape and add brackets before
// handing the URI to `new URL()`, so these still parse instead of failing.
// A correctly-formed URI (already bracketed, or a plain domain/IPv4 host
// with at most one colon for the port) is returned unchanged.
function normalizeUriIPv6Host(uri) {
    const m = uri.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^@/?#]*@)?)([^/?#]+)([/?#].*)?$/);
    if (!m) return uri;
    const prefix = m[1];
    const authority = m[2];
    const rest = m[3] || '';
    if (authority.charAt(0) === '[' || (authority.match(/:/g) || []).length < 2) return uri;
    // Split off a trailing :port (1-5 digits) if present; the remainder is the host.
    const portMatch = authority.match(/^(.*):(\d{1,5})$/);
    const host = portMatch ? portMatch[1] : authority;
    const port = portMatch ? `:${portMatch[2]}` : '';
    return `${prefix}[${host}]${port}${rest}`;
}


// ===========================================================================
// Plaintext (no TLS / no encryption) node detection
//
// Xray-core (this project's fork) no longer rejects a plaintext VLESS / Trojan
// outbound, so the node is dialed directly. The UI only warns the user before
// connecting (see selectNode in main.js).
// ===========================================================================
// Non-root mode cannot bind ports below 1024, so every local listener moves up by this offset
// (plain-VLESS pool 80 -> 50080). socks-test-in no longer uses it in non-root mode: it listens on the random
// loopback endpoint the APK keeps (SOCKS_TEST_ADDR / SOCKS_TEST_PORT in vars.js, from ksu.socksLoopback()).
// The offset is also the legacy fixed port (808 -> 50808) used when the APK cannot supply one.
const NONROOT_PORT_OFFSET = 50000;

// ===========================================================================
// Proxy chain URI
//
//   chain://localhost/?hopList=<urlencode(JSON array of node URIs)>
//   e.g. hopList = ["vless://...", "vmess://...", "socks://...", ...]
//
// hopList[0] is the entry hop (dialed directly from this device), the last item
// is the exit hop; every hop is tunneled through the previous one. Any number of
// hops >= 2 is allowed. The old 2-hop form (?hop1=...&hop2=...) is still read.
// ===========================================================================
const CHAIN_MIN_HOPS = 2;
const CHAIN_MAX_HOPS = 16;

// Returns the hop URIs of a chain:// URI as an array of trimmed strings
// ([] when the string is not a chain URI or cannot be parsed).
function parseChainHops(uri) {
    uri = String(uri || '').trim();
    if (!/^chain:\/\//i.test(uri)) return [];
    try {
        const q = new URL(uri.replace(/^chain:\/\//i, 'https://')).searchParams;
        const raw = q.get('hopList');
        if (raw !== null) {
            const arr = JSON.parse(raw);
            return Array.isArray(arr) ? arr.map(x => String(x == null ? '' : x).trim()) : [];
        }
        // Legacy 2-hop form.
        return [(q.get('hop1') || '').trim(), (q.get('hop2') || '').trim()];
    } catch (e) {
        return [];
    }
}

function buildChainUri(hops) {
    return 'chain://localhost/?hopList=' + encodeURIComponent(JSON.stringify(hops));
}

// True for a vless:// URI (or a chain:// with a vless hop) that has neither
// TLS/REALITY nor VLESS Encryption — i.e. the data crosses the network in
// plaintext. Same defaults as convert_uri_to_xray_json(): a missing
// security / encryption param means "none". Used by the UI to warn before
// connecting; independent of the transport, so kcp etc. count too.
function isPlainVlessUri(uri) {
    uri = String(uri || '').trim();
    try {
        if (/^chain:\/\//i.test(uri)) {
            return parseChainHops(uri).some(hop => isPlainVlessUri(hop));
        }
        if (!/^vless:\/\//i.test(uri)) return false;
        const q = new URL(normalizeUriIPv6Host(uri).replace(/^vless:\/\//i, 'https://')).searchParams;
        return (q.get('security') || 'none') === 'none' && (q.get('encryption') || 'none') === 'none';
    } catch (e) {
        return false;
    }
}

// Same idea for trojan:// (or a chain:// with a trojan hop): Trojan has no
// encryption of its own, so a missing / "none" security param means plaintext.
function isPlainTrojanUri(uri) {
    uri = String(uri || '').trim();
    try {
        if (/^chain:\/\//i.test(uri)) {
            return parseChainHops(uri).some(hop => isPlainTrojanUri(hop));
        }
        if (!/^trojan:\/\//i.test(uri)) return false;
        const q = new URL(normalizeUriIPv6Host(uri).replace(/^trojan:\/\//i, 'https://')).searchParams;
        return (q.get('security') || 'none') === 'none';
    } catch (e) {
        return false;
    }
}

// Points a chain hop at the hop in front of it (`prevTag`), or, for the outermost hop
// (prevTag null), makes it dial the network itself with the `direct` sockopt. A hop that
// dials through another outbound neither resolves nor races addresses on its own, so it
// keeps only the dialerProxy (and options such as fragment).
function _setChainDialer(o, prevTag) {
    const so = o.streamSettings.sockopt;
    if (prevTag === null) {
        delete so.dialerProxy;
        Object.assign(so, directSockopt());
    } else {
        delete so.domainStrategy;
        delete so.happyEyeballs;
        so.dialerProxy = prevTag;
        // acts on the TCP connection a hop dials itself
        delete so.dialMode;
        // a hop dialed through another one has no TCP socket for decoy222
        const tls = o.streamSettings.tlsSettings;
        if (tls && _autoSpoofed.has(tls)) {
            delete tls.spoof;
            delete tls.spoofMethod;
        }
    }
}

/**
 * Build an Xray config for an N-hop proxy chain (N >= 2).
 *
 * Data flow:
 *   Client → [proxy-hop1] → Hop1 server → [proxy-hop2] → Hop2 server → … → [proxy] → HopN server → Internet
 *
 * Xray mechanism: dialerProxy
 *   - hop 1 (outermost) has no dialerProxy: it dials the network itself, with the
 *     same sockopt as the `direct` outbound (directSockopt())
 *   - hop k has  sockopt.dialerProxy = <tag of hop k-1> → its TCP/UDP connection is made
 *     *through* the previous hop's outbound
 *
 * Tags: hop 1..N-1 are "proxy-hop1" .. "proxy-hop<N-1>", the last (exit) hop is "proxy".
 * The resulting outbounds array is:
 *   [ proxy (hop N), proxy-hop<N-1>, ..., proxy-hop1, freedom "direct", ... ]
 *
 * The routing rule sends all traffic to "proxy" (the exit hop), which in turn
 * dials through the earlier hops automatically.
 */
function convert_chain_hops_to_xray_json(hops, optional_settings, is_nonroot = false) {
    if (!Array.isArray(hops) || hops.length < CHAIN_MIN_HOPS) {
        return JSON.stringify({ error: "A proxy chain needs at least " + CHAIN_MIN_HOPS + " hops" }, null, 2);
    }
    if (hops.length > CHAIN_MAX_HOPS) {
        return JSON.stringify({ error: "A proxy chain supports at most " + CHAIN_MAX_HOPS + " hops" }, null, 2);
    }

    // Parse each hop individually — reuse existing single-URI logic
    const configs = [];
    for (let i = 0; i < hops.length; i++) {
        const uri = String(hops[i] || '').trim();
        if (!uri) return JSON.stringify({ error: "Hop " + (i + 1) + " is empty" }, null, 2);
        if (/^chain:\/\//i.test(uri)) {
            return JSON.stringify({ error: "Hop " + (i + 1) + ": a proxy chain cannot be used as a hop" }, null, 2);
        }
        const str = convert_uri_to_xray_json(uri, optional_settings, is_nonroot);
        let cfg;
        try { cfg = JSON.parse(str); } catch (e) { return str; }
        if (cfg.error) return str;
        if (!Array.isArray(cfg.outbounds) || !cfg.outbounds[0]) {
            return JSON.stringify({ error: "Hop " + (i + 1) + " has no outbound" }, null, 2);
        }
        configs.push(cfg);
    }

    // Extract the outbound objects parsed by convert_uri_to_xray_json
    // (first element is always the proxy outbound)
    const outs = configs.map(c => c.outbounds[0]);
    const last = outs.length - 1;
    outs.forEach((o, i) => {
        o.tag = (i === last) ? "proxy" : "proxy-hop" + (i + 1);
        o.streamSettings = o.streamSettings || {};
        o.streamSettings.sockopt = o.streamSettings.sockopt || {};
        _setChainDialer(o, i === 0 ? null : outs[i - 1].tag);
    });

    // Base the final config on the exit hop's full config (log/dns/inbounds/routing
    // are identical between the single-hop conversions since all were built from
    // the same optional_settings) and swap in the multi-hop outbound chain ahead of
    // its own direct/block outbounds.
    const finalConfig = configs[last];
    finalConfig.outbounds = [...outs.slice().reverse(), ...finalConfig.outbounds.slice(1)];

    return JSON.stringify(finalConfig, null, 2);
}

// Kept for older callers: the 2-hop form.
function convert_chain_uris_to_xray_json(hop1Uri, hop2Uri, optional_settings, is_nonroot = false) {
    return convert_chain_hops_to_xray_json([hop1Uri, hop2Uri], optional_settings, is_nonroot);
}

// Converts a chain:// URI into its outbounds, exit hop first, with the exit hop
// tagged `tag` and the earlier hops tagged hopTagFn(k) (k = 0 for the entry hop).
// Every dialerProxy is re-pointed at the new tags so several chains (or the active
// chain) never collide. Returns null when the chain cannot be converted.
function _chainTaggedOutbounds(rawUri, tag, hopTagFn, inner) {
    const hops = parseChainHops(rawUri);
    const cfg = JSON.parse(convert_chain_hops_to_xray_json(hops, inner));
    if (cfg.error) return null;
    const n = hops.length;
    const chainOuts = cfg.outbounds.slice(0, n).reverse(); // entry ... exit
    chainOuts.forEach((o, i) => {
        o.tag = (i === n - 1) ? tag : hopTagFn(i);
        _setChainDialer(o, i === 0 ? null : chainOuts[i - 1].tag);
    });
    return chainOuts.slice().reverse();
}

// Converts the user-editable Routing Settings list (advSettings.routingRules)
// into Xray "field" routing rule objects: domain / ip / port / source (sourceIP) /
// sourcePort / protocol / network / process. Disabled rules are skipped entirely.
//
// process: package names are resolved to UIDs here ("10001", ...); the token
// __unknown_apps__ becomes "-1". A rule whose process list resolves to nothing
// (apps not installed) is dropped - it must not widen into a rule without
// the process condition.
//
// outboundTag is either a built-in (proxy / direct / block / drop) or the remark
// (display name) of a saved node. Node remarks are resolved through
// `nodeTagByRemark` (built by _buildRuleNodeOutbounds); a rule pointing at a
// node that no longer exists is dropped rather than left dangling - traffic it
// would have matched then simply follows the remaining rules / default proxy.
const ROUTING_BUILTIN_TAGS = ["proxy", "direct", "block", "drop"];

// Package names -> UID strings for the "process" field. Resolution goes through
// the ksu bridge (getPackagesInfo returns {packageName, uid, ...}).
const ROUTING_PROCESS_UNKNOWN = "__unknown_apps__";

// "<pkg>@<user>" = the instance of an app in another Android user (work profile 10, Secure Folder 150, Dual apps
// 999 ...). Its uid is user * 100000 + appId, and the appId is the same in every user, so it is derived from the
// owner's uid (getPackagesInfo -> e.g. 10234 -> 1010234 for user 10). An app that exists only in the clone has no
// owner uid: its real uid, read by UsersMain, comes from the cache the Exclude / process pickers fill.
const USER_UID_CACHE_KEY = 'mv_user_uid_cache';
const ANDROID_PER_USER_RANGE = 100000;

function _userUidCacheLoad() {
    try {
        if (window.__mvUserUids) return window.__mvUserUids;
        let o = {};
        try { o = JSON.parse(localStorage.getItem(USER_UID_CACHE_KEY) || '{}') || {}; } catch (e) { o = {}; }
        window.__mvUserUids = o;
        return o;
    } catch (e) { return {}; }
}

// token "pkg@user" -> uid (number), remembered across sessions.
function rememberUserUid(token, uid) {
    if (!/^[A-Za-z0-9_.]+@[0-9]+$/.test(token) || !Number.isInteger(uid) || uid < 0) return;
    const c = _userUidCacheLoad();
    if (c[token] === uid) return;
    c[token] = uid;
    try { localStorage.setItem(USER_UID_CACHE_KEY, JSON.stringify(c)); } catch (e) { /* in-memory only */ }
}

function _resolveProcessUids(tokens) {
    // PC: Xray matches processes by executable name, there are no UIDs to resolve.
    if (window.MV_REMOTE && window.MV_REMOTE.info.platform === 'pc') return Array.from(new Set(tokens));
    const out = [];
    const plain = [];         // "<pkg>": the owner's app
    const inst = [];          // "<pkg>@<user>": [{ tk, pkg, user }]
    let unknown = false;
    tokens.forEach(tk => {
        if (tk === ROUTING_PROCESS_UNKNOWN || tk === "__unknown_app__" || tk === "-1") { unknown = true; return; }
        if (/^\d+$/.test(tk)) { out.push(tk); return; }
        const m = /^([A-Za-z0-9_.]+)@([0-9]+)$/.exec(tk);
        if (m) inst.push({ tk, pkg: m[1], user: parseInt(m[2], 10) });
        else plain.push(tk);
    });
    const wanted = Array.from(new Set(plain.concat(inst.map(i => i.pkg))));
    if (wanted.length) {
        const uidByPkg = {};
        try {
            const api = (typeof window !== 'undefined') ? window.ksu : null;
            if (api && typeof api.getPackagesInfo === 'function') {
                let infos = api.getPackagesInfo(JSON.stringify(wanted));
                if (typeof infos === 'string') infos = JSON.parse(infos);
                if (Array.isArray(infos)) infos.forEach(x => {
                    if (x && x.packageName && Number.isInteger(x.uid)) uidByPkg[x.packageName] = x.uid;
                });
            }
        } catch (e) { /* unresolved packages are skipped below */ }
        const has = p => Object.prototype.hasOwnProperty.call(uidByPkg, p);
        plain.forEach(p => { if (has(p)) out.push(String(uidByPkg[p])); });
        const cache = _userUidCacheLoad();
        inst.forEach(i => {
            if (has(i.pkg)) {
                // same appId in every user: uid = user * 100000 + appId ("@0" = the owner's own uid)
                out.push(String(i.user * ANDROID_PER_USER_RANGE + (uidByPkg[i.pkg] % ANDROID_PER_USER_RANGE)));
            } else if (i.user !== 0 && Number.isInteger(cache[i.tk])) {
                out.push(String(cache[i.tk]));                    // clone-only app: uid read by UsersMain
            }
        });
    }
    if (unknown) out.push("-1");          // always last
    return Array.from(new Set(out));
}

function _buildCustomRoutingRules(routingRules, nodeTagByRemark, balancerTagById, extTagByName) {
    if (!Array.isArray(routingRules)) return [];
    nodeTagByRemark = nodeTagByRemark || {};
    balancerTagById = balancerTagById || {};
    extTagByName = extTagByName || {};

    const splitCsv = v => (typeof v === 'string' ? v : '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

    return routingRules
        .filter(r => r && r.enabled !== false)
        .map(r => {
            const wanted = r.outboundTag || "proxy";
            let outTag;
            let balancerTag = null;
            if (r.ext === true) {
                // A custom outbound of an external session (API level 4): its own namespace, never a user node / group.
                const name = wanted.indexOf(EXT_OUTBOUND_PREFIX) === 0 ? wanted.slice(EXT_OUTBOUND_PREFIX.length) : '';
                if (!Object.prototype.hasOwnProperty.call(extTagByName, name)) return null;
                outTag = extTagByName[name];
            } else if (ROUTING_BUILTIN_TAGS.includes(wanted)) {
                outTag = wanted;
            } else if (wanted.indexOf(POLICY_GROUP_PREFIX) === 0) {
                // Policy group -> routing.balancers. A group that is empty or
                // was deleted has no balancer, so its rule is dropped.
                const id = wanted.slice(POLICY_GROUP_PREFIX.length);
                if (!Object.prototype.hasOwnProperty.call(balancerTagById, id)) return null;
                balancerTag = balancerTagById[id];
            } else if (Object.prototype.hasOwnProperty.call(nodeTagByRemark, wanted)) {
                outTag = nodeTagByRemark[wanted];
            } else {
                return null; // unknown node remark
            }

            const processTokens = splitCsv(r.process);
            let processUids = null;
            if (processTokens.length) {
                processUids = _resolveProcessUids(processTokens);
                if (!processUids.length) return null;
            }

            const rule = { "type": "field" };
            const domain = splitCsv(r.domain);
            const ip = splitCsv(r.ip);
            const protocol = splitCsv(r.protocol);
            const sourceIP = splitCsv(r.sourceIP);

            if (domain.length) rule.domain = domain;
            if (ip.length) rule.ip = ip;
            if (r.port && String(r.port).trim()) rule.port = String(r.port).trim();
            // Where the connection comes from (Xray: "source" = IPs / CIDRs, "sourcePort" = port or range).
            if (sourceIP.length) rule.source = sourceIP;
            if (r.sourcePort && String(r.sourcePort).trim()) rule.sourcePort = String(r.sourcePort).trim();
            if (r.network && String(r.network).trim()) rule.network = String(r.network).trim();
            if (protocol.length) rule.protocol = protocol;
            if (processUids) rule.process = processUids;
            if (balancerTag) rule.balancerTag = balancerTag;
            else rule.outboundTag = outTag;

            return rule;
        })
        .filter(Boolean)
        // A rule with no matching conditions at all would be a no-op (or worse,
        // an accidental catch-all) — drop it defensively.
        .filter(rule => rule.domain || rule.ip || rule.port || rule.protocol || rule.process || rule.source || rule.sourcePort);
}

// Builds the extra outbounds needed by routing rules whose outboundTag is a
// saved node's remark. `settings.routeNodeUris` is a { remark: rawUri } map the
// UI fills in (helper.js has no access to the saved profiles); only remarks
// actually used by an enabled rule are converted. Each node is converted with
// the same settings as the main proxy (mux/fragment/...), minus the custom
// routing rules - that also prevents recursion. Chain nodes contribute all
// their hops. Returns { outbounds, tagByRemark }.
function _buildRuleNodeOutbounds(settings) {
    const result = { outbounds: [], tagByRemark: {} };
    const uris = settings && settings.routeNodeUris;
    if (!uris || typeof uris !== 'object' || !Array.isArray(settings.routingRules)) return result;

    const inner = Object.assign({}, settings, { routingRules: [], routeNodeUris: null, policyGroupsResolved: null });

    settings.routingRules.forEach(r => {
        if (!r || r.enabled === false) return;
        const remark = r.outboundTag;
        if (!remark || ROUTING_BUILTIN_TAGS.includes(remark)) return;
        if (Object.prototype.hasOwnProperty.call(result.tagByRemark, remark)) return;
        if (!Object.prototype.hasOwnProperty.call(uris, remark)) return;

        const tag = "node:" + remark;
        const rawUri = String(uris[remark] || '').trim();
        if (!rawUri) return;

        try {
            let cfg, outs;
            if (/^chain:\/\//i.test(rawUri)) {
                // Exit hop -> `tag`, earlier hops -> `tag-hop1`, `tag-hop2`, ... so
                // several chain nodes (or the active chain) never collide.
                outs = _chainTaggedOutbounds(rawUri, tag, k => tag + "-hop" + (k + 1), inner);
                if (!outs) return;
            } else {
                cfg = JSON.parse(convert_uri_to_xray_json(rawUri, inner));
                if (cfg.error || !Array.isArray(cfg.outbounds) || !cfg.outbounds[0]) return;
                cfg.outbounds[0].tag = tag;
                outs = [cfg.outbounds[0]];
            }
            result.outbounds.push(...outs);
            result.tagByRemark[remark] = tag;
        } catch (e) {
            // Unparseable node: leave it unresolved (its rules get dropped).
        }
    });

    return result;
}

// ===== Custom outbounds of an external session (API level 4) =====
//
// `settings.extOutbounds` is a { name: rawUri } map that only an external session sets (overrides.routing.outbounds,
// see external.js). The nodes are the request's own: they have nothing to do with the user's saved nodes, which they can
// neither reference nor clash with. A rule targets one with `ext: true` and outboundTag "ext:<name>". Only outbounds that
// an enabled rule uses are built (an unused one costs nothing in the config). Tags: `ext:<name>` (exit hop) and
// `ext:<name>-hop<k>` (earlier hops of a chain). Returns { outbounds, tagByName }.
const EXT_OUTBOUND_PREFIX = "ext:";

function _buildExtRuleOutbounds(settings) {
    const result = { outbounds: [], tagByName: {} };
    const uris = settings && settings.extOutbounds;
    if (!uris || typeof uris !== 'object' || !Array.isArray(settings.routingRules)) return result;

    const inner = Object.assign({}, settings, { routingRules: [], routeNodeUris: null, policyGroupsResolved: null, extOutbounds: null, activeGroupId: null });

    settings.routingRules.forEach(r => {
        if (!r || r.enabled === false || r.ext !== true) return;
        const wanted = String(r.outboundTag || '');
        if (wanted.indexOf(EXT_OUTBOUND_PREFIX) !== 0) return;
        const name = wanted.slice(EXT_OUTBOUND_PREFIX.length);
        if (Object.prototype.hasOwnProperty.call(result.tagByName, name)) return;
        if (!Object.prototype.hasOwnProperty.call(uris, name)) return;

        const tag = EXT_OUTBOUND_PREFIX + name;
        const rawUri = String(uris[name] || '').trim();
        if (!rawUri) return;

        try {
            let outs;
            if (/^chain:\/\//i.test(rawUri)) {
                outs = _chainTaggedOutbounds(rawUri, tag, k => tag + "-hop" + (k + 1), inner);
                if (!outs) return;
            } else {
                const cfg = JSON.parse(convert_uri_to_xray_json(rawUri, inner));
                if (cfg.error || !Array.isArray(cfg.outbounds) || !cfg.outbounds[0]) return;
                cfg.outbounds[0].tag = tag;
                outs = [cfg.outbounds[0]];
            }
            result.outbounds.push(...outs);
            result.tagByName[name] = tag;
        } catch (e) {
            // Unparseable outbound: unresolved, so the rules that use it are dropped.
        }
    });

    return result;
}

// ===== Policy groups (routing.balancers) =====
//
// A policy group is a set of saved nodes (picked by category + a regex on the
// node remark) that Xray load-balances through a `routing.balancers` entry.
// A routing rule targets it with outboundTag "group:<id>"; that becomes
// `balancerTag` on the generated rule.
//
// helper.js has no access to the saved profiles, so the UI resolves each group
// that an enabled rule uses and passes it in as
//   settings.policyGroupsResolved = [{ id, type, uris: [rawUri, ...] }]
//
// Member outbounds are tagged `pg-<id>-<n>` and the balancer selector is the
// prefix `pg-<id>-`. Xray matches selectors by PREFIX, so the trailing dash
// matters (group "1" must not swallow "11"), and a chain's earlier hops are tagged
// `pghop-...` so it never joins the balancer by accident.
const POLICY_GROUP_PREFIX = "group:";
const POLICY_GROUP_TYPES = ["random", "roundRobin", "leastPing", "leastLoad", "failover"];
const POLICY_PROBE_URL = "https://www.google.com/generate_204";

// Converts one saved node into 1 outbound (N for an N-hop chain), tagged `tag`.
// Returns null when the node cannot be converted.
function _nodeUriToTaggedOutbounds(rawUri, tag, hopTag, inner) {
    rawUri = String(rawUri || '').trim();
    if (!rawUri) return null;
    try {
        if (/^chain:\/\//i.test(rawUri)) {
            // Entry hop keeps `hopTag` (as before); further hops get `hopTag-2`, `hopTag-3`, ...
            return _chainTaggedOutbounds(rawUri, tag, k => k === 0 ? hopTag : `${hopTag}-${k + 1}`, inner);
        }
        const cfg = JSON.parse(convert_uri_to_xray_json(rawUri, inner));
        if (cfg.error || !Array.isArray(cfg.outbounds) || !cfg.outbounds[0]) return null;
        cfg.outbounds[0].tag = tag;
        return [cfg.outbounds[0]];
    } catch (e) {
        return null;
    }
}

// Returns { outbounds, balancers, balancerTagById, observatory, burstObservatory }.
function _buildPolicyGroupOutbounds(settings) {
    const result = {
        outbounds: [], balancers: [], balancerTagById: {}, rules: [],
        observatory: null, burstObservatory: null
    };
    const groups = settings && settings.policyGroupsResolved;
    if (!Array.isArray(groups) || groups.length === 0) return result;

    const inner = Object.assign({}, settings, { routingRules: [], routeNodeUris: null, policyGroupsResolved: null });
    // Xray has a single observer feature: every group shares one.
    const subjects = [];
    let hasLoad = false;
    let hasFailover = false;

    groups.forEach(g => {
        if (!g || !/^[A-Za-z0-9_-]+$/.test(String(g.id || '')) || !Array.isArray(g.uris)) return;
        const prefix = `pg-${g.id}-`;
        const failover = g.type === "failover";
        const memberTags = [];
        let count = 0;
        g.uris.forEach(uri => {
            // failover selects one member per balancer; the trailing dash stops "-1" matching "-10"
            const memberTag = `${prefix}${count}` + (failover ? "-" : "");
            const outs = _nodeUriToTaggedOutbounds(uri, memberTag, `pghop-${g.id}-${count}`, inner);
            if (!outs) return;
            memberTags.push(memberTag);
            result.outbounds.push(...outs);
            count++;
        });
        if (count === 0) return; // nothing usable: the rule pointing here is dropped

        const type = POLICY_GROUP_TYPES.includes(g.type) ? g.type : "random";
        const tag = `pgb-${g.id}`;
        result.balancerTagById[g.id] = tag;
        subjects.push(prefix);
        if (type === "leastLoad") hasLoad = true;

        if (!failover) {
            result.balancers.push({
                tag: tag,
                selector: [prefix],
                // If every member is observed dead, fall back to the main node
                // rather than dropping traffic.
                fallbackTag: "proxy",
                strategy: { type: type }
            });
            return;
        }

        // failover: one balancer per member. A dead member falls back to a
        // loopback outbound that re-enters routing and hits the next balancer.
        hasFailover = true;
        memberTags.forEach((memberTag, i) => {
            const last = i === memberTags.length - 1;
            const hop = `pgl-${g.id}-${i + 1}`;
            result.balancers.push({
                tag: i === 0 ? tag : `${tag}-f${i}`,
                selector: [memberTag],
                fallbackTag: last ? "proxy" : hop,
                strategy: { type: "random" }
            });
            if (last) return;
            result.outbounds.push({ protocol: "loopback", tag: hop, settings: { inboundTag: `${hop}-in` } });
            result.rules.push({ type: "field", inboundTag: [`${hop}-in`], balancerTag: `${tag}-f${i + 1}` });
        });
    });

    if (!subjects.length) return result;
    // random / roundRobin also need an observer because they have a fallbackTag.
    if (hasLoad) {
        result.burstObservatory = {
            subjectSelector: subjects,
            pingConfig: {
                destination: POLICY_PROBE_URL,
                connectivity: "",
                interval: hasFailover ? "10s" : "5m",
                sampling: hasFailover ? 3 : 10,
                timeout: "5s"
            }
        };
    } else {
        result.observatory = {
            subjectSelector: subjects,
            probeUrl: POLICY_PROBE_URL,
            probeInterval: hasFailover ? "10s" : "1m",
            enableConcurrency: true
        };
    }
    return result;
}

// XDRIVE (Xray-core v26.11.8+): streamSettings.xdriveSettings. Share-link
// params: service, folder (=remoteFolder), secrets (comma-separated; Google
// Drive: ClientID,ClientSecret,RefreshToken), extra (raw XDriveObject JSON,
// merged on top: s3 / template / xmux / eagerWindowMs ...).
function _buildXdriveSettings(p) {
    const xs = {
        service: p.get('service') || 'google-drive',
        remoteFolder: p.get('folder') || '',
        secrets: (p.get('secrets') || '').split(',').map(s => s.trim()).filter(Boolean)
    };
    const extra = p.get('extra');
    if (extra) { try { Object.assign(xs, JSON.parse(extra)); } catch (e) {} }
    return xs;
}

// FinalMask (streamSettings.finalmask) is network-agnostic — it sits next to
// tcpSettings/tlsSettings, not inside them — so it is carried in links as one
// JSON blob rather than per-transport params: the `finalmask` query param for
// vless/trojan/ss/hysteria2, and the `finalmask` key inside the vmess JSON.
// Pulled out here once instead of in every protocol branch below.
function _extractFinalMaskFromUri(uri) {
    try {
        if (/^vmess:\/\//i.test(uri)) {
            const payload = uri.substring(8).split('#')[0];
            const json = tryDecodeBase64(payload);
            if (!json) return null;
            const c = JSON.parse(json);
            const fmv = c && (c.fm || c.finalmask);
            if (!fmv) return null;
            return typeof fmv === 'string' ? JSON.parse(fmv) : fmv;
        }
        const qIdx = uri.indexOf('?');
        if (qIdx === -1) return null;
        const hashIdx = uri.indexOf('#');
        const qEnd = (hashIdx !== -1 && hashIdx > qIdx) ? hashIdx : uri.length;
        const sp = new URLSearchParams(uri.substring(qIdx + 1, qEnd));
        // v2rayNG uses "fm"; "finalmask" kept as fallback.
        const raw = sp.get('fm') || sp.get('finalmask');
        if (!raw) return null;
        return JSON.parse(raw);
    } catch (e) {
        // Malformed finalmask must never take the whole node down — the node
        // still works, just without the extra masking layer.
        return null;
    }
}

// Call mode: sockopt.dialMode ("oob.0", "oob.0,0", "Decoy222.auto.chatgpt.com"...),
// carried as the `dialMode` link param, or the key of that name in the vmess JSON.
function _dialModeFromUri(uri) {
    try {
        if (/^vmess:\/\//i.test(uri)) {
            const json = tryDecodeBase64(uri.substring(8).split('#')[0]);
            return String((json && JSON.parse(json).dialMode) || '').trim();
        }
        const noHash = uri.split('#')[0];
        const q = noHash.indexOf('?');
        return q === -1 ? '' : String(new URLSearchParams(noHash.substring(q + 1)).get('dialMode') || '').trim();
    } catch (e) {
        return '';
    }
}

function _withDialMode(uri, dialMode) {
    if (!dialMode || typeof uri !== 'string') return uri;
    if (/^vmess:\/\//i.test(uri)) {
        const [payload, ...name] = uri.substring(8).split('#');
        const json = tryDecodeBase64(payload);
        if (!json) return uri;
        const obj = { ...JSON.parse(json), dialMode };
        const b64 = utoa(JSON.stringify(obj));
        return 'vmess://' + [b64, ...name].join('#');
    }
    const hash = uri.indexOf('#');
    const head = hash === -1 ? uri : uri.substring(0, hash);
    const tail = hash === -1 ? '' : uri.substring(hash);
    return head + (head.includes('?') ? '&' : '?') + 'dialMode=' + encodeURIComponent(dialMode) + tail;
}

// A Decoy222 call mode does the spoofing itself, on the bare TCP connection.
function _isDecoyDialMode(sockopt) {
    return !!sockopt && /(^|;)Decoy222\./.test(sockopt.dialMode || '');
}

// Merge a user-supplied FinalMaskObject onto whatever a protocol branch already
// produced (Hysteria2's obfs builds finalmask.udp = [salamander] on its own).
// The user's tcp/udp layers are appended after the built-in ones so the
// innermost-first ordering of the array is preserved, and quicParams is a
// shallow field-wise merge with the user's values winning.
function _mergeFinalMask(streamSettings, userMask) {
    if (!userMask || typeof userMask !== 'object' || Array.isArray(userMask)) return;
    const current = streamSettings.finalmask || {};
    const merged = { ...current };

    ['tcp', 'udp'].forEach(k => {
        const add = userMask[k];
        if (!Array.isArray(add) || add.length === 0) return;
        merged[k] = Array.isArray(current[k]) ? current[k].concat(add) : add.slice();
    });

    if (userMask.quicParams && typeof userMask.quicParams === 'object') {
        merged.quicParams = { ...(current.quicParams || {}), ...userMask.quicParams };
    }

    // Carry through any other top-level key verbatim for forward compatibility
    // with finalmask fields this UI doesn't model yet.
    Object.keys(userMask).forEach(k => {
        if (k !== 'tcp' && k !== 'udp' && k !== 'quicParams') merged[k] = userMask[k];
    });

    if (Object.keys(merged).length > 0) streamSettings.finalmask = merged;
}

// SNI spoofing (tlsSettings / realitySettings): spoof, spoofMethod, spoofCount,
// spoofTTL. spoofTTL only exists for "low-ttl" and "decoy222" (xray-core rejects
// it for the others), and is left out when empty so the core default applies
// (low-ttl: 3, decoy222: measured automatically).
// Returns {} when no spoof domain is set, so nothing is emitted.
function _spoofTtlValue(method, ttl) {
    if (method !== "low-ttl" && method !== "decoy222") return 0;
    const n = parseInt(ttl, 10);
    return n >= 1 && n <= 255 ? n : 0;
}

function _spoofFields(domain, method, count, ttl) {
    if (!domain) return {};
    const t = _spoofTtlValue(method, ttl);
    return {
        spoof: domain,
        spoofMethod: method || "wrong-sequence",
        spoofCount: parseInt(count, 10) > 0 ? parseInt(count, 10) : 1,
        ...(t ? { spoofTTL: t } : {})
    };
}

// The same values as link params / vmess JSON keys.
function _copySpoofToQuery(q, settings) {
    if (!settings.spoof) return;
    q.spoof = settings.spoof;
    if (settings.spoofMethod) q.spoofMethod = settings.spoofMethod;
    if (settings.spoofCount) q.spoofCount = String(settings.spoofCount);
    const t = _spoofTtlValue(settings.spoofMethod, settings.spoofTTL);
    if (t) q.spoofTTL = String(t);
}

// Auto Spoof SNI: when a TLS node connects to a domain that differs from its SNI
// (e.g. address www.speedtest.net, SNI your own host), that domain becomes the
// decoy222 SNI. Nodes with their own spoof, or that decoy222 can't run on, are left alone.
const _autoSpoofed = new WeakSet();
function _addAutoSpoof(outbound) {
    const ss = outbound.streamSettings;
    const tls = ss && ss.security === "tls" && ss.tlsSettings;
    if (!tls || tls.spoof || _isDecoyDialMode(ss.sockopt)) return;
    // decoy222 needs a plain TCP connection
    if (/^(kcp|mkcp|quic|hysteria)$/.test(ss.network || "") || outbound.protocol === "masque") return;
    if ([].concat(tls.alpn || []).join(",") === "h3") return;
    if (ss.finalmask && ss.finalmask.tcp && ss.finalmask.tcp.length) return;
    if (ss.sockopt && ss.sockopt.dialerProxy && ss.sockopt.dialerProxy !== "direct") return;

    const st = outbound.settings || {};
    const server = (st.vnext && st.vnext[0]) || (st.servers && st.servers[0]) || st;
    const name = String(server.address || "").trim().replace(/\.$/, "").toLowerCase();
    // a domain, not an IP address
    if (!/^([a-z0-9_-]+\.)+[a-z][a-z0-9-]*$/.test(name)) return;
    if (name === String(tls.serverName || "").toLowerCase() || !tls.serverName) return;

    tls.spoof = name;
    tls.spoofMethod = "decoy222";
    _autoSpoofed.add(tls);
}

// "50-100, 10" -> ["50-100", "10"]; entries that are not a number or a range are dropped.
function _fragmentRanges(value, fallback) {
    const list = String(value || "").split(",").map(v => v.trim()).filter(v => /^\d+(-\d+)?$/.test(v));
    return list.length ? list : [fallback];
}

// The global Fragment setting as a finalmask TCP layer (xray-core no longer reads
// sockopt.fragment). Appended last, so it is the outermost layer, next to the wire.
function _addFragmentMask(streamSettings, settings) {
    const tcp = (streamSettings.finalmask && streamSettings.finalmask.tcp) || [];
    // the node's own fragment mask wins
    if (tcp.some(m => m && m.type === "fragment")) return;
    // decoy222 writes on the bare TCP connection itself; the other spoof methods
    // send their fake apart from it, so only the real data gets fragmented
    const sec = streamSettings.tlsSettings || streamSettings.realitySettings || {};
    if ((sec.spoof && sec.spoofMethod === "decoy222") || _isDecoyDialMode(streamSettings.sockopt)) return;

    const lengths = _fragmentRanges(settings.fragment_length, "50-100");
    // xray-core refuses to start when the last length can be 0
    if (parseInt(lengths[lengths.length - 1], 10) === 0) lengths.push("50-100");
    const maxSplit = String(settings.fragment_maxsplit || "").trim();
    _mergeFinalMask(streamSettings, {
        tcp: [{
            type: "fragment",
            settings: {
                packets: settings.fragment_packets || "tlshello",
                lengths,
                delays: _fragmentRanges(settings.fragment_interval, "10-20"),
                ...(/^\d+(-\d+)?$/.test(maxSplit) ? { maxSplit } : {})
            }
        }]
    });
}

// dns.queryStrategy. Honors the explicit value; settings saved by older
// versions only have the boolean `preferIpv6`, so fall back to what that
// flag used to produce (UseIPv6 / UseIPv4) and keep behavior unchanged.
function resolveDnsQueryStrategy(settings) {
    if (settings && DNS_QUERY_STRATEGIES.includes(settings.queryStrategy)) return settings.queryStrategy;
    return (settings && settings.preferIpv6) ? "UseIPv6" : "UseIPv4";
}

// Xray dns.* engine options. Only keys that differ from Xray's own defaults
// are emitted (so older cores that don't know newer fields such as
// serveStale / enableParallelQuery / useSystemHosts never see them), except
// enableParallelQuery, whose default here is ON while Xray's is OFF.
function buildDnsEngineOptions(settings) {
    const s = settings || {};
    const o = {};
    const disableCache = s.dnsDisableCache === true;
    const disableFallback = s.dnsDisableFallback === true;
    if (disableCache) o.disableCache = true;
    // serveStale is constrained by disableCache, so it is meaningless then.
    if (!disableCache && s.dnsServeStale === true) {
        o.serveStale = true;
        const ttl = parseInt(s.dnsServeExpiredTTL, 10);
        if (ttl > 0) o.serveExpiredTTL = ttl;
    }
    if (disableFallback) o.disableFallback = true;
    // disableFallbackIfMatch is redundant once fallback is fully disabled.
    if (!disableFallback && s.dnsDisableFallbackIfMatch === true) o.disableFallbackIfMatch = true;
    if (s.dnsParallelQuery !== false) o.enableParallelQuery = true;
    if (s.dnsUseSystemHosts === true) o.useSystemHosts = true;
    return o;
}

// Tag applied to Xray's own internal DNS client (dns.tag in the DnsObject).
// Every network request the DNS module makes to an upstream server on its
// own behalf (as opposed to a client's port-53 packet arriving at
// socks-test-in/tun-in) is stamped with this inboundTag, which lets
// _buildDnsUpstreamRoutingRules() route each configured upstream
// individually instead of lumping them all into one proxy/direct choice.
// Note: an upstream configured with a "+local" scheme (https+local://,
// tcp+local://, quic+local://) bypasses Xray's dispatcher/routing entirely
// and dials out via the OS directly — it can never be matched by a routing
// rule, tagged or not, so it is intentionally skipped below.
const DNS_MODULE_TAG = "dns_out";

// Extracts a routable {ip} or {domain} target from one configured DNS
// server entry (a bare IP, a bare hostname, or a "scheme://host[:port]/..."
// URL such as a DoH endpoint). Returns null for anything that can't be
// matched by a routing rule (empty value, or a "+local" scheme).
function _dnsServerRouteTarget(addr) {
    let host = String(addr || '').trim();
    if (!host) return null;

    const schemeMatch = host.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
    if (schemeMatch) {
        if (schemeMatch[1].toLowerCase().includes('+local')) return null;
        try {
            host = new URL(host).hostname;
        } catch (e) {
            return null;
        }
    }

    host = unwrapIPv6(host);
    if (!host) return null;
    return isIpAddr(host) ? { ip: host } : { domain: host };
}

// "DNS domain outbound" (DNS modal, settings.dnsOutboundDomain, default "localdns"): dns.servers entries that
// carry purpose: ["outbound"], so Xray uses them ONLY to resolve the address an outbound is about to dial
// (the proxy server's own domain, dialerProxy targets, sockopt.domainStrategy) and never for apps' queries.
// Entries are used as typed ("localdns" stays "localdns": its addresses come from dns.hosts, the device's
// resolvers or 0.0.0.0 and :: when none was found). Each server gets tag "outbound-dns-N", which is the
// inboundTag of its own upstream queries, so _buildOutboundDnsRoutingRules() can send them all "direct".
// "fakedns" is dropped: a FakeIP cannot be dialed, and the core rejects it together with purpose outbound.
// An empty list means the default, localdns.
// "Use system DNS resolver to resolve outbound domain" (settings.dnsSystemResolveOutbound, default ON) forces the
// list to just "localdns": the device's own resolver answers, xray asks it live every time, and nothing about the
// outbound domain is pinned in dns.hosts any more. OFF: the list as typed.
function _buildOutboundDnsServers(settings) {
    let list = splitDnsList(settings && settings.dnsOutboundDomain);
    if (!list.length || !settings || settings.dnsSystemResolveOutbound !== false) list = ["localdns"];
    const seen = new Set();
    const servers = [];
    list.forEach(entry => {
        if (entry.toLowerCase() === "fakedns" || seen.has(entry)) return;
        seen.add(entry);
        const id = "outbound-dns-" + (servers.length + 1);
        servers.push({
            id: id,
            tag: id,
            address: entry,
            purpose: ["outbound"],
            timeoutMs: 3000,
            skipFallback: true
        });
    });
    return servers;
}

// "outbound-dns-N" -> "direct": the outbound-resolve servers must work before the tunnel is usable and must never
// loop back into it. Not tied to hijack or Local DNS mode: the servers exist in every mode.
function _buildOutboundDnsRoutingRules(settings) {
    return _buildOutboundDnsServers(settings).map(s => ({
        "type": "field",
        "inboundTag": [s.tag],
        "outboundTag": "direct"
    }));
}

// Builds one "field" routing rule per configured DNS upstream so that the
// DNS module's own upstream queries are split the same way the resolution
// itself already is: directDns always goes direct, foreignDns (Proxy DNS)
// goes via settings.dnsViaProxy — instead of every upstream sharing one blanket
// choice. Only meaningful in "Local DNS" (structured) mode, since legacy
// mode has no domestic/foreign distinction to preserve.
const DNS_DIRECT_LOCALDNS_TAG = "dns_direct_localdns";
const DNS_PROXY_LOCALDNS_TAG = "dns_proxy_localdns";

function _isLocalDnsEntry(addr) {
    const s = String(addr || '').trim().toLowerCase();
    return s === "localdns" || s === "dns-gateway.local";
}

function _buildDnsUpstreamRoutingRules(settings) {
    const rules = [];
    let hasDirectLocal = false;
    let hasProxyLocal = false;
    const pushRule = (addr, outboundTag, isDirect) => {
        if (_isLocalDnsEntry(addr)) {
            if (isDirect) {
                if (!hasDirectLocal) {
                    hasDirectLocal = true;
                    rules.push({ "type": "field", "inboundTag": [DNS_DIRECT_LOCALDNS_TAG], "outboundTag": outboundTag });
                }
            } else if (!hasProxyLocal) {
                hasProxyLocal = true;
                rules.push({ "type": "field", "inboundTag": [DNS_PROXY_LOCALDNS_TAG], "outboundTag": outboundTag });
            }
            return;
        }
        const target = _dnsServerRouteTarget(addr);
        if (!target) return;
        rules.push({
            "type": "field",
            "inboundTag": [DNS_MODULE_TAG],
            "outboundTag": outboundTag,
            ...(target.ip ? { "ip": [target.ip] } : { "domain": [target.domain] })
        });
    };

    if (!settings || !settings.localDns) return rules;

    splitDnsList(settings.directDns).forEach(addr => pushRule(addr, "direct", true));

    const foreignOutboundTag = settings.dnsViaProxy ? "proxy" : "direct";
    splitDnsList(settings.foreignDns).forEach(addr => pushRule(addr, foreignOutboundTag, false));

    return rules;
}

// "Expose SOCKS5 port to LAN" (Traffic Settings): the extra inbound that lets other
// devices on the LAN / hotspot use this phone as a SOCKS5 proxy. Returns [] while the
// option is off or its settings are unusable (bad port, auth on without credentials -
// fail closed rather than silently opening an unauthenticated port).
// A single inbound is enough for both families: Go listens on "::" dual-stack, so a
// second inbound on "0.0.0.0" with the same port would fail with "address in use" and
// take Xray down with it. "::" needs a working IPv6 stack, so it is only used while
// Enable IPv6 is on; otherwise the inbound binds 0.0.0.0 (IPv4 only).
const EXPOSE_SOCKS_TAG = "socks-in";
function buildExposedSocksInbounds(settings, sniffing) {
    if (!settings || settings.exposeSocks !== true) return [];
    const port = parseInt(settings.exposeSocksPort, 10);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return [];
    const user = String(settings.exposeSocksUser || "");
    const pass = String(settings.exposeSocksPass || "");
    const useAuth = settings.exposeSocksAuth === true;
    if (useAuth && (!user || !pass)) return [];
    return [{
        "tag": EXPOSE_SOCKS_TAG,
        "port": port,
        "listen": settings.enableIPv6 === true ? "::" : "0.0.0.0",
        "protocol": "socks",
        "settings": useAuth
            ? { "auth": "password", "accounts": [{ "user": user, "pass": pass }], "udp": true }
            : { "auth": "noauth", "udp": true },
        "sniffing": sniffing
    }];
}

// 32 hex digits shared by the bpf2socks bridge and its inbound; kept in the settings so reloads reuse it.
function _bpfFlowToken(settings) {
    if (!/^[0-9a-f]{32}$/.test(settings.bpfToken || "")) {
        settings.bpfToken = Array.from(crypto.getRandomValues(new Uint8Array(16)),
            b => b.toString(16).padStart(2, "0")).join("");
    }
    return settings.bpfToken;
}

// A Vision server drops Mux connections that carry TCP, so with Vision only UDP
// (XUDP) is multiplexed and TCP keeps one connection each.
function _buildMultiplex(flow, connections) {
    const n = parseInt(connections) > 0 ? parseInt(connections) : 8;
    if (String(flow || '').startsWith('xtls-rprx-vision')) {
        return { xudpMaxInnerConns: n, xudpProxyUDP443: flow.endsWith('-udp443') ? 'allow' : 'reject' };
    }
    return { maxInnerConns: n, xudpProxyUDP443: 'reject' };
}

// is_nonroot: the config is for the VpnService engine. An unprivileged process cannot bind ports
// below 1024, so the plain-VLESS pool (80) gets +50000, and socks-test-in moves to the random loopback endpoint
// of this install (vars.js) so that other apps cannot find it by probing a well-known port. The APK pins that
// inbound again when it starts xray (NonRootEnv.runtimeConfig), so a stale config can never leave it elsewhere.
function convert_uri_to_xray_json(uri, optional_settings, is_nonroot = false) {
    const settings = optional_settings || {
        loglevel: "none",
        sniffing: true,
        routeOnly: false,
        queryStrategy: "UseIPv4",
        mux: false,
        mux_connections: 8,
        fragment: false,
        fragment_packets: "tlshello",
        fragment_length: "50-100",
        fragment_interval: "10-20",
        fragment_maxsplit: "",
        auto_spoof_sni: false,
        tcpFastOpen: false,
        mtu: 1350,
        dnsViaProxy: true,
        hijackDns: true,
        dnsDisableCache: false,
        dnsServeStale: false,
        dnsServeExpiredTTL: 0,
        dnsDisableFallback: false,
        dnsDisableFallbackIfMatch: false,
        dnsParallelQuery: false,
        dnsUseSystemHosts: false,
        dnsOutboundDomain: "localdns, https://one.one.one.one/dns-query, https://dns.google/dns-query",
        localDns: false,
        fakeDnsLocal: false,
        domainStrategy: "AsIs",
        foreignDns: DEFAULT_FOREIGN_DNS,
        directDns: "quic+local://223.5.5.5",
        directDnsDomains: DEFAULT_DIRECT_DNS_DOMAINS,
        routingRules: []
    };

    let outbound = null;
    uri = uri.trim();
    uri = normalizeUriIPv6Host(uri);

    // Built-in "no proxy" node (freedom://…): xray-core is used purely as a
    // router. The `proxy` outbound is a freedom outbound, so both `proxy` and
    // `direct` egress on the underlying network; xray itself runs as the
    // bypassed uid (no sockopt.mark needed), exactly like the real `direct`
    // outbound built further down.
    const isDirectOnly = /^freedom:\/\//i.test(uri);

    try {
        if (isDirectOnly) {
            outbound = {
                tag: "proxy",
                protocol: "freedom",
                streamSettings: {
                    sockopt: directSockopt()
                }
            };
        } else if (uri.startsWith('vmess://')) {
            // Strip any #remark fragment before decoding — some providers append one.
            const vmessPayload = uri.substring(8).split('#')[0];
            const vmessJson = tryDecodeBase64(vmessPayload);
            if (!vmessJson) throw new Error("Cannot parse VMESS Base64");
            const c = JSON.parse(vmessJson);
            if (!c) throw new Error("Cannot parse VMESS Base64");
            
            outbound = {
                tag: "proxy",
                protocol: "vmess",
                // Flat settings (Xray-core 26.x removed "vnext"/"users").
                settings: {
                    address: c.add,
                    port: +c.port,
                    id: c.id,
                    alterId: +c.aid || 0
                },
                streamSettings: {
                    network: c.net || "tcp",
                    security: c.tls || "none",
                    sockopt: directSockopt()
                }
            };

            if (c.tls === 'tls') {
                outbound.streamSettings.tlsSettings = {
                    serverName: c.sni || "",
                    alpn: c.alpn ? c.alpn.split(',') : undefined,
                    // "allowInsecure" was removed by Xray-core; never emit it into config.json.
                    ..._spoofFields(c.spoof, c.spoofMethod, c.spoofCount, c.spoofTTL),
                    ...(c.ech ? { echConfigList: c.ech } : {}),
                    ...(c.vcn ? { verifyPeerCertByName: c.vcn } : {})
                };
                const nodePcs = c.pcs;
                if (nodePcs) {
                    outbound.streamSettings.tlsSettings.pinnedPeerCertSha256 = nodePcs;
                }
            }

            const vmessNet = c.net || "tcp";

            if (vmessNet === 'tcp') {
                if (c.type && c.type !== 'none') {
                    const tcpHeader = { type: c.type };
                    if (c.type === 'http') {
                        tcpHeader.request = {
                            path: c.path ? c.path.split(',') : ["/"],
                            headers: c.host ? { Host: c.host.split(',') } : {}
                        };
                    }
                    outbound.streamSettings.tcpSettings = { header: tcpHeader };
                }
            } else if (vmessNet === 'kcp' || vmessNet === 'mkcp') {
                outbound.streamSettings.kcpSettings = {
                    header: { type: c.type || "none" },
                    ...(c.seed ? { seed: c.seed } : {})
                };
            } else if (vmessNet === 'ws') {
                outbound.streamSettings.wsSettings = {
                    path: c.path || "/",
                    headers: { Host: c.host || "" },
                    heartbeatPeriod: 30
                };
            } else if (vmessNet === 'httpupgrade') {
                outbound.streamSettings.httpupgradeSettings = {
                    path: c.path || "/",
                    host: c.host || ""
                };
            } else if (vmessNet === 'xhttp' || vmessNet === 'splithttp') {
                const xhttpSettings = {
                    path: c.path || "/",
                    host: c.host || ""
                };
                if (c.mode && c.mode !== 'auto') xhttpSettings.mode = c.mode;
                if (c.extra) { try { Object.assign(xhttpSettings, typeof c.extra === 'string' ? JSON.parse(c.extra) : c.extra); } catch(e) {} }
                outbound.streamSettings.xhttpSettings = xhttpSettings;
            } else if (vmessNet === 'h2' || vmessNet === 'http') {
                outbound.streamSettings.httpSettings = {
                    path: c.path || "/",
                    host: c.host ? c.host.split(',').map(h => h.trim()) : []
                };
            } else if (vmessNet === 'grpc') {
                outbound.streamSettings.grpcSettings = {
                    serviceName: c.path || "",
                    multiMode: c.mode === 'multi',
                    ...(c.authority ? { authority: c.authority } : {})
                };
            } else if (vmessNet === 'quic') {
                outbound.streamSettings.quicSettings = {
                    header: { type: c.type || "none" }
                };
            }
        }
        else if (uri.startsWith('vless://') || uri.startsWith('trojan://')) {
            const proto = uri.startsWith('vless://') ? 'vless' : 'trojan';
            // Fix parser on old Chrome
            const fakeHttpUri = uri.replace(/^(vless|trojan):\/\//i, 'https://');
            const u = new URL(fakeHttpUri);
            const p = new URLSearchParams(u.search);
            const user = decodeURIComponent(u.username);
            const host = unwrapIPv6(u.hostname);
            const port = +u.port || 443;
            const net = p.get('type') || 'tcp';
            const sec = p.get('security') || 'none';

            outbound = {
                tag: "proxy",
                protocol: proto,
                // Flat settings (Xray-core 26.x removed "vnext"/"servers" for these).
                settings: proto === 'trojan'
                    ? { address: host, port, password: user }
                    // VLESS Encryption (post-quantum, XTLS/Xray-core#5067): the
                    // outbound-side counterpart of the inbound `decryption`
                    // field. Empty/absent means the feature is off — same as
                    // the previous hardcoded "none".
                    : { address: host, port, id: user, encryption: p.get('encryption') || "none", flow: p.get('flow') || undefined },
                streamSettings: { 
                    network: net, 
                    security: sec,
                    sockopt: directSockopt()
                }
            };

            if (sec === 'tls' || sec === 'reality') {
                if (sec === 'reality') {
                    outbound.streamSettings.realitySettings = {
                        serverName: p.get('sni') || "",
                        fingerprint: p.get('fp') || "chrome",
                        publicKey: p.get('pbk') || "",
                        shortId: p.get('sid') || "",
                        spiderX: p.get('spx') || "",
                        ..._spoofFields(p.get('spoof'), p.get('spoofMethod'), p.get('spoofCount'), p.get('spoofTTL')),
                        ...(p.get('pqv') ? { mldsa65Verify: p.get('pqv') } : {})
                    };
                } else {
                    outbound.streamSettings.tlsSettings = {
                        serverName: p.get('sni') || "",
                        alpn: p.get('alpn') ? p.get('alpn').split(',') : undefined,
                        fingerprint: p.get('fp') || undefined,
                        // "allowInsecure" was removed by Xray-core; never emit it into config.json.
                        ..._spoofFields(p.get('spoof'), p.get('spoofMethod'), p.get('spoofCount'), p.get('spoofTTL')),
                        ...(p.get('ech') ? { echConfigList: p.get('ech') } : {}),
                        ...(p.get('vcn') ? { verifyPeerCertByName: p.get('vcn') } : {})
                    };
                    const nodePcs = p.get('pcs');
                    if (nodePcs) {
                        outbound.streamSettings.tlsSettings.pinnedPeerCertSha256 = nodePcs;
                    }
                }
            }

            if (net === 'tcp') {
                const headerType = p.get('headerType') || 'none';
                if (headerType && headerType !== 'none') {
                    const tcpHeader = { type: headerType };
                    if (headerType === 'http') {
                        const httpPath = p.get('path') || '/';
                        const httpHost = p.get('host') || '';
                        tcpHeader.request = {
                            path: httpPath.split(','),
                            headers: httpHost ? { Host: httpHost.split(',') } : {}
                        };
                    }
                    outbound.streamSettings.tcpSettings = { header: tcpHeader };
                }
            } else if (net === 'kcp' || net === 'mkcp') {
                outbound.streamSettings.kcpSettings = {
                    header: { type: p.get('headerType') || 'none' },
                    ...(p.get('seed') ? { seed: p.get('seed') } : {})
                };
            } else if (net === 'ws') {
                outbound.streamSettings.wsSettings = {
                    path: p.get('path') || "/",
                    host: p.get('host') || "",
                    heartbeatPeriod: 30
                };
            } else if (net === 'httpupgrade') {
                outbound.streamSettings.httpupgradeSettings = {
                    path: p.get('path') || "/",
                    host: p.get('host') || ""
                };
            } else if (net === 'xhttp' || net === 'splithttp') {
                const xhttpSettings = {
                    path: p.get('path') || "/",
                    host: p.get('host') || ""
                };
                const mode = p.get('mode');
                if (mode && mode !== 'auto') xhttpSettings.mode = mode;
                const extra = p.get('extra');
                if (extra) { try { Object.assign(xhttpSettings, JSON.parse(extra)); } catch(e) {} }
                outbound.streamSettings.xhttpSettings = xhttpSettings;
            } else if (net === 'h2' || net === 'http') {
                outbound.streamSettings.httpSettings = {
                    path: p.get('path') || "/",
                    host: p.get('host') ? p.get('host').split(',').map(h => h.trim()) : []
                };
            } else if (net === 'grpc') {
                outbound.streamSettings.grpcSettings = {
                    serviceName: p.get('serviceName') || p.get('path') || "",
                    multiMode: p.get('mode') === 'multi',
                    ...(p.get('authority') ? { authority: p.get('authority') } : {})
                };
            } else if (net === 'xdrive') {
                // XDRIVE only works with VLESS (+ encryption) and mux; Xray
                // refuses to start otherwise (Xray-core PR #7182).
                if (proto !== 'vless') throw new Error('xdrive transport requires VLESS');
                outbound.streamSettings.xdriveSettings = _buildXdriveSettings(p);
            }
        }
        else if (uri.startsWith('ss://') || uri.startsWith('shadowsocks://')) {
            const schemeEnd = uri.indexOf('://') + 3;
            // Extract user info portion (before the @). Use the *last* @: a
            // plain-text (non-base64) userinfo whose password contains a
            // literal, un-percent-encoded '@' would otherwise get split at
            // the wrong position, corrupting both password and host.
            let atIdx = uri.lastIndexOf('@');
            // Legacy pre-SIP002 form: the ENTIRE "method:password@host:port"
            // is base64-encoded, so there's no literal '@' in the URI at
            // all (it's hidden inside the encoded blob). Decode the whole
            // payload first and locate the '@' inside that instead of
            // rejecting the URI outright.
            let decodedWhole = null;
            if (atIdx === -1) {
                const wholePayload = uri.substring(schemeEnd).replace(/#.*$/, '').replace(/\?.*$/, '');
                try { decodedWhole = decodeBase64(wholePayload); } catch {}
                if (!decodedWhole || decodedWhole.lastIndexOf('@') === -1) {
                    throw new Error("Invalid Shadowsocks URI: missing @");
                }
            }

            let method, password, ssHost, ssPort, ssQueryStr;
            if (decodedWhole !== null) {
                // decodedWhole = "method:password@host:port"
                const dAt = decodedWhole.lastIndexOf('@');
                const userPart = decodedWhole.substring(0, dAt);
                const hostPort = decodedWhole.substring(dAt + 1);
                const ci = userPart.indexOf(':');
                method = ci !== -1 ? userPart.substring(0, ci) : userPart;
                password = ci !== -1 ? userPart.substring(ci + 1) : "";
                const lastColon = hostPort.lastIndexOf(':');
                ssHost = unwrapIPv6(hostPort.substring(0, lastColon));
                ssPort = parseInt(hostPort.substring(lastColon + 1)) || 443;
                ssQueryStr = '';
            } else {
                const rawUserPart = uri.substring(schemeEnd, atIdx);
                // Try base64-decode first; fall back to plain text
                try {
                    const decoded = decodeBase64(rawUserPart);
                    if (decoded && decoded.includes(':')) {
                        const ci = decoded.indexOf(':');
                        method = decoded.substring(0, ci);
                        password = decoded.substring(ci + 1);
                    } else {
                        throw new Error("not base64 method:pass");
                    }
                } catch {
                    // Plain-text method:password (URL-encoded)
                    const plain = decodeURIComponent(rawUserPart);
                    const ci = plain.indexOf(':');
                    method = ci !== -1 ? plain.substring(0, ci) : plain;
                    password = ci !== -1 ? plain.substring(ci + 1) : "";
                }
                // Parse host:port from after-@ portion (strip fragment, keep query for plugin parsing)
                let afterAt = uri.substring(atIdx + 1).replace(/#.*$/, '');
                const qIdx = afterAt.indexOf('?');
                const hostPort = qIdx !== -1 ? afterAt.substring(0, qIdx) : afterAt;
                ssQueryStr = qIdx !== -1 ? afterAt.substring(qIdx + 1) : '';
                const lastColon = hostPort.lastIndexOf(':');
                ssHost = unwrapIPv6(hostPort.substring(0, lastColon));
                ssPort = parseInt(hostPort.substring(lastColon + 1)) || 443;
            }

            outbound = {
                tag: "proxy",
                protocol: "shadowsocks",
                settings: {
                    address: ssHost,
                    port: ssPort,
                    method: method,
                    password: password || ""
                },
                streamSettings: {
                    network: "tcp",
                    sockopt: directSockopt()
                }
            };

            if (ssQueryStr) {
                const ssParams = new URLSearchParams(ssQueryStr);
                const netType = ssParams.get('type');

                if (netType) {
                    // Extended format (this project's own convention, same shape as
                    // vless/trojan): ?type=...&security=...&... — supports the full
                    // range of Xray transports (tcp/kcp/ws/httpupgrade/xhttp/h2/grpc)
                    // and security layers (tls/reality) for Shadowsocks outbounds.
                    const net = netType || 'tcp';
                    const sec = ssParams.get('security') || 'none';
                    outbound.streamSettings.network = net;
                    outbound.streamSettings.security = sec;

                    if (sec === 'tls' || sec === 'reality') {
                        if (sec === 'reality') {
                            outbound.streamSettings.realitySettings = {
                                serverName: ssParams.get('sni') || "",
                                fingerprint: ssParams.get('fp') || "chrome",
                                publicKey: ssParams.get('pbk') || "",
                                shortId: ssParams.get('sid') || "",
                                spiderX: ssParams.get('spx') || "",
                                ..._spoofFields(ssParams.get('spoof'), ssParams.get('spoofMethod'), ssParams.get('spoofCount'), ssParams.get('spoofTTL')),
                                ...(ssParams.get('pqv') ? { mldsa65Verify: ssParams.get('pqv') } : {})
                            };
                        } else {
                            outbound.streamSettings.tlsSettings = {
                                serverName: ssParams.get('sni') || "",
                                alpn: ssParams.get('alpn') ? ssParams.get('alpn').split(',') : undefined,
                                fingerprint: ssParams.get('fp') || undefined,
                                // "allowInsecure" was removed by Xray-core; never emit it into config.json.
                                ..._spoofFields(ssParams.get('spoof'), ssParams.get('spoofMethod'), ssParams.get('spoofCount'), ssParams.get('spoofTTL')),
                                ...(ssParams.get('ech') ? { echConfigList: ssParams.get('ech') } : {}),
                                ...(ssParams.get('vcn') ? { verifyPeerCertByName: ssParams.get('vcn') } : {})
                            };
                            const nodePcs = ssParams.get('pcs');
                            if (nodePcs) {
                                outbound.streamSettings.tlsSettings.pinnedPeerCertSha256 = nodePcs;
                            }
                        }
                    }

                    if (net === 'tcp') {
                        const headerType = ssParams.get('headerType') || 'none';
                        if (headerType && headerType !== 'none') {
                            const tcpHeader = { type: headerType };
                            if (headerType === 'http') {
                                const httpPath = ssParams.get('path') || '/';
                                const httpHost = ssParams.get('host') || '';
                                tcpHeader.request = {
                                    path: httpPath.split(','),
                                    headers: httpHost ? { Host: httpHost.split(',') } : {}
                                };
                            }
                            outbound.streamSettings.tcpSettings = { header: tcpHeader };
                        }
                    } else if (net === 'kcp' || net === 'mkcp') {
                        outbound.streamSettings.kcpSettings = {
                            header: { type: ssParams.get('headerType') || 'none' },
                            ...(ssParams.get('seed') ? { seed: ssParams.get('seed') } : {})
                        };
                    } else if (net === 'ws') {
                        outbound.streamSettings.wsSettings = {
                            path: ssParams.get('path') || "/",
                            host: ssParams.get('host') || "",
                            heartbeatPeriod: 30
                        };
                    } else if (net === 'httpupgrade') {
                        outbound.streamSettings.httpupgradeSettings = {
                            path: ssParams.get('path') || "/",
                            host: ssParams.get('host') || ""
                        };
                    } else if (net === 'xhttp' || net === 'splithttp') {
                        const xhttpSettings = {
                            path: ssParams.get('path') || "/",
                            host: ssParams.get('host') || ""
                        };
                        const mode = ssParams.get('mode');
                        if (mode && mode !== 'auto') xhttpSettings.mode = mode;
                        const extra = ssParams.get('extra');
                        if (extra) { try { Object.assign(xhttpSettings, JSON.parse(extra)); } catch(e) {} }
                        outbound.streamSettings.xhttpSettings = xhttpSettings;
                    } else if (net === 'h2' || net === 'http') {
                        outbound.streamSettings.httpSettings = {
                            path: ssParams.get('path') || "/",
                            host: ssParams.get('host') ? ssParams.get('host').split(',').map(h => h.trim()) : []
                        };
                    } else if (net === 'grpc') {
                        outbound.streamSettings.grpcSettings = {
                            serviceName: ssParams.get('serviceName') || ssParams.get('path') || "",
                            multiMode: ssParams.get('mode') === 'multi',
                            ...(ssParams.get('authority') ? { authority: ssParams.get('authority') } : {})
                        };
                    }
                } else {
                    // Legacy SIP003 plugin= convention (e.g.
                    // plugin=v2ray-plugin;tls;host=...;path=...), still understood
                    // for backward compatibility with subscriptions from other
                    // panels. Xray-core doesn't spawn the plugin binary; instead the
                    // plugin's underlying transport (websocket, optionally over
                    // TLS) is expressed natively via streamSettings.
                    const pluginStr = ssParams.get('plugin');
                    if (pluginStr) {
                        const pluginParts = pluginStr.split(';');
                        const pluginName = pluginParts[0];
                        if (pluginName === 'v2ray-plugin') {
                            const pOpts = {};
                            for (let i = 1; i < pluginParts.length; i++) {
                                const seg = pluginParts[i];
                                if (!seg) continue;
                                const eqIdx = seg.indexOf('=');
                                if (eqIdx === -1) {
                                    pOpts[seg] = true;
                                } else {
                                    pOpts[seg.substring(0, eqIdx)] = seg.substring(eqIdx + 1);
                                }
                            }
                            const pluginNet = pOpts.mode === 'quic' ? 'quic' : 'ws';
                            outbound.streamSettings.network = pluginNet;
                            if (pOpts.tls) {
                                outbound.streamSettings.security = 'tls';
                                outbound.streamSettings.tlsSettings = {
                                    serverName: pOpts.host || ssHost
                                    // "allowInsecure" was removed by Xray-core; never emit it into config.json.
                                };
                            }
                            if (pluginNet === 'ws') {
                                outbound.streamSettings.wsSettings = {
                                    path: pOpts.path || '/',
                                    headers: pOpts.host ? { Host: pOpts.host } : {},
                                    heartbeatPeriod: 30
                                };
                            } else if (pluginNet === 'quic') {
                                outbound.streamSettings.quicSettings = {
                                    header: { type: 'none' }
                                };
                            }
                        }
                    }
                }
            }
        }
        else if (uri.startsWith('wg://') || uri.startsWith('wireguard://')) {
            // Fix parser on old Chrome
            const fakeHttpUri = uri.replace(/^(wg|wireguard):\/\//i, 'https://');
            const u = new URL(fakeHttpUri);
            const p = new URLSearchParams(u.search);
            
            outbound = {
                tag: "proxy",
                protocol: "wireguard",
                settings: {
                    secretKey: decodeURIComponent(u.username + (u.password ? ':' + u.password : '')),
                    peers: [{
                        endpoint: `${u.hostname}:${u.port || 443}`,
                        publicKey: p.get('publickey') || p.get('public_key') || p.get('pk') || "",
                        ...(p.get('presharedkey') || p.get('preshared_key') ? {
                            preSharedKey: p.get('presharedkey') || p.get('preshared_key')
                        } : {})
                    }],
                    mtu: parseInt(p.get('mtu')) || settings.mtu || 1420,
                    address: p.get('address') ? p.get('address').split(',') : ["10.0.0.2/32"]
                },
                streamSettings: {
                    sockopt: directSockopt()
                }
            };
            if (p.get('reserved')) {
                try {
                    outbound.settings.reserved = JSON.parse(p.get('reserved'));
                } catch {
                    outbound.settings.reserved = p.get('reserved').split(',').map(Number);
                }
            }
        }
        else if (uri.startsWith('hy2://') || uri.startsWith('hysteria2://')) {
            // Fix parser on old Chrome
            const fakeHttpUri = uri.replace(/^(hy2|hysteria2):\/\//i, 'https://');
            const u = new URL(fakeHttpUri);
            const p = new URLSearchParams(u.search);
            const hyHost = unwrapIPv6(u.hostname);

            // Xray-core's "settings" block for protocol "hysteria" only carries
            // the connection target — auth lives under streamSettings.hysteriaSettings,
            // and everything packet-level (brutal congestion, salamander/gecko
            // obfs, UDP port hopping) lives under streamSettings.finalmask.
            const hy2Settings = {
                version: 2,
                address: hyHost,
                port: +u.port || 443
            };

            const hySettings = {
                version: 2,
                // "userpass" servers authenticate with the whole "user:pass"
                auth: decodeURIComponent(u.username) + (u.password ? ':' + decodeURIComponent(u.password) : '')
            };
            // udpIdleTimeout (2-600s) is only emitted when the link carries it;
            // otherwise Xray's own default (60) applies.
            if (p.get('udpIdleTimeout')) {
                const udpIdleTimeout = parseInt(p.get('udpIdleTimeout'));
                if (udpIdleTimeout) hySettings.udpIdleTimeout = Math.min(600, Math.max(2, udpIdleTimeout));
            }

            const insecure = p.get('insecure') === '1' || p.get('allowInsecure') === '1';
            const hyTlsSettings = {
                serverName: p.get('sni') || p.get('peer') || hyHost,
                alpn: ['h3']
            };
            const hyAlpn = p.get('alpn');
            if (hyAlpn) hyTlsSettings.alpn = hyAlpn.split(',').map(s => s.trim()).filter(Boolean);
            if (p.get('ech')) hyTlsSettings.echConfigList = p.get('ech');
            // Certificate pinning: Hysteria2 links call it pinSHA256 (hex, often
            // colon-separated); the rest of this project uses pcs.
            let hyPin = p.get('pinSHA256') || p.get('pcs') || '';
            if (/^([0-9a-f]{2}:)+[0-9a-f]{2}$/i.test(hyPin)) hyPin = hyPin.replace(/:/g, '').toLowerCase();
            if (hyPin) hyTlsSettings.pinnedPeerCertSha256 = hyPin;
            // Xray removed allowInsecure; without a pin the user needs to know why
            // a self-signed server cannot work.
            else if (insecure) throw new Error('Xray no longer supports insecure=1. Add pinSHA256 (certificate SHA-256) to the link.');

            outbound = {
                tag: "proxy",
                protocol: "hysteria",
                settings: hy2Settings,
                streamSettings: {
                    network: "hysteria",
                    security: "tls",
                    tlsSettings: hyTlsSettings,
                    hysteriaSettings: hySettings,
                    sockopt: directSockopt()
                }
            };

            const hyFm = {};

            // Brutal congestion control: any bandwidth hint switches QUIC to
            // brutal with the given up/down rates (k/m/g/t units).
            const bwDown = p.get('down') || p.get('bandwidth') || '';
            const bwUp = p.get('up') || '';
            if (bwDown || bwUp) {
                hyFm.quicParams = { congestion: 'brutal' };
                if (bwDown) hyFm.quicParams.brutalDown = bwDown;
                if (bwUp) hyFm.quicParams.brutalUp = bwUp;
            }

            const hyUdp = [];
            // Obfuscation: ?obfs=salamander|gecko&obfs-password=... (also the
            // camelCase ?obfsPassword= this project's own edit form emits).
            // "gecko" is salamander plus a random packet-size window, which
            // Xray expresses as settings.packetSize = "<min>-<max>".
            // Xray folded the old flat streamSettings.udpmasks into
            // finalmask.udp, so the mask must live there.
            const obfsType = (p.get('obfs') || '').toLowerCase();
            const obfsPassword = p.get('obfs-password') || p.get('obfsPassword') || '';
            if (obfsPassword && (obfsType === 'salamander' || obfsType === 'gecko' || !obfsType)) {
                const settings = {};
                if (obfsType === 'gecko') {
                    const minP = parseInt(p.get('minPacketSize')) || 512;
                    const maxP = parseInt(p.get('maxPacketSize')) || 1200;
                    settings.packetSize = `${Math.min(minP, maxP)}-${Math.max(minP, maxP)}`;
                }
                settings.password = obfsPassword;
                hyUdp.push({ type: 'salamander', settings });
            }

            // Port hopping (mport=20000-30000) → udphop mask. Both ends hop on
            // the interval; the interval is a string in Xray's schema.
            if (p.get('mport')) {
                hyUdp.push({
                    type: 'udphop',
                    settings: {
                        interval: String(parseInt(p.get('hopInterval')) || 30),
                        mode: 'intervallocal,intervalremote',
                        remotePorts: p.get('mport')
                    }
                });
            }
            if (hyUdp.length) hyFm.udp = hyUdp;
            if (Object.keys(hyFm).length) outbound.streamSettings.finalmask = hyFm;
        }
        else if (uri.startsWith('masque://')) {
            // MASQUE CONNECT-IP (RFC 9484): an IP tunnel over HTTP/3 (QUIC) or
            // HTTP/2 (TCP). URI shape:
            // v2rayNG-compatible shape:
            //   masque://<warp-private-key>@host:port?type=masque&security=tls
            //            &sni=&alpn=h3&host=&path=&headers=<json>&dns=&pcs=&vcn=
            //            &publickey=<warp-public-key>&address=&fm=<json>
            //            &insecure=0&allowInsecure=0#remark
            // With `publickey` (or legacy `wpk`) present the userinfo is the
            // WARP device private key; otherwise it is Basic auth user[:pass].
            const fakeHttpUri = uri.replace(/^masque:\/\//i, 'https://');
            const u = new URL(fakeHttpUri);
            const p = new URLSearchParams(u.search);
            const mqHost = unwrapIPv6(u.hostname);

            const mqSettings = { address: mqHost, port: +u.port || 443 };
            const mqDns = (p.get('dns') || '').split(',').map(s => s.trim()).filter(Boolean);
            if (mqDns.length) mqSettings.remoteDNS = mqDns;

            const masqueSettings = {};
            if (p.get('host')) masqueSettings.host = p.get('host');
            if (p.get('path')) masqueSettings.path = p.get('path');

            const wpub = p.get('publickey') || p.get('wpub') || '';
            const wpk = p.get('wpk') || (wpub && u.username ? decodeURIComponent(u.username) : '');
            if (wpk) {
                // WARP device: user/pass can no longer be set and the tunnel
                // addresses come from warp.address, not from the server.
                masqueSettings.warp = {
                    privateKey: wpk,
                    ...(wpub ? { publicKey: wpub } : {}),
                    address: (p.get('address') || '172.16.0.2/32').split(',').map(s => s.trim()).filter(Boolean)
                };
            } else {
                if (u.username) masqueSettings.user = decodeURIComponent(u.username);
                if (u.password) masqueSettings.pass = decodeURIComponent(u.password);
            }
            if (p.get('headers')) {
                try {
                    const hdr = JSON.parse(p.get('headers'));
                    if (hdr && typeof hdr === 'object' && !Array.isArray(hdr)) masqueSettings.headers = hdr;
                } catch (e) { /* ignore malformed headers */ }
            }

            // TLS is mandatory (REALITY unsupported). HTTP version follows
            // alpn: h2 without h3 -> HTTP/2, anything else -> HTTP/3.
            const mqTls = {
                serverName: p.get('sni') || (wpk ? 'consumer-masque.cloudflareclient.com' : (masqueSettings.host || mqHost))
            };
            if (p.get('alpn')) mqTls.alpn = p.get('alpn').split(',').map(s => s.trim()).filter(Boolean);
            if (p.get('fp')) mqTls.fingerprint = p.get('fp');
            if (p.get('vcn')) mqTls.verifyPeerCertByName = p.get('vcn');
            // Per-node pin only (there is no global pin).
            if (p.get('pcs')) mqTls.pinnedPeerCertSha256 = p.get('pcs');

            outbound = {
                tag: "proxy",
                protocol: "masque",
                settings: mqSettings,
                streamSettings: {
                    network: "masque",
                    security: "tls",
                    tlsSettings: mqTls,
                    masqueSettings,
                    sockopt: directSockopt()
                }
            };
        }
        else if (uri.startsWith('socks://') || uri.startsWith('socks5://')) {
            // Fix parser on old Chrome
            const fakeHttpUri = uri.replace(/^(socks5|socks):\/\//i, 'https://');
            const u = new URL(fakeHttpUri);
            
            outbound = {
                tag: "proxy",
                protocol: "socks",
                settings: {
                    address: unwrapIPv6(u.hostname),
                    port: +u.port || 443,
                    user: u.username ? decodeURIComponent(u.username) : undefined,
                    pass: u.username ? decodeURIComponent(u.password || "") : undefined
                },
                streamSettings: {
                    network: "tcp",
                    sockopt: directSockopt()
                }
            };
        }
        else if (uri.startsWith('http://') || uri.startsWith('https://')) {
            const u = new URL(uri);
            
            outbound = {
                tag: "proxy",
                protocol: "http",
                settings: {
                    address: unwrapIPv6(u.hostname),
                    port: +u.port || (u.protocol === 'https:' ? 443 : 80),
                    user: u.username ? decodeURIComponent(u.username) : undefined,
                    pass: u.username ? decodeURIComponent(u.password || "") : undefined
                },
                streamSettings: {
                    network: "tcp",
                    security: u.protocol === 'https:' ? "tls" : "none",
                    sockopt: directSockopt()
                }
            };
            if (u.protocol === 'https:') {
                outbound.streamSettings.tlsSettings = {
                    serverName: unwrapIPv6(u.hostname)
                };
            }
        }
    } catch (e) {
        return JSON.stringify({ error: "Unable to parse URI: " + e.message }, null, 2);
    }

    if (!outbound) {
        return JSON.stringify({ error: "Unsupported or malformed URI" }, null, 2);
    }

    // FinalMask — applied after every protocol branch so it works uniformly for
    // vmess/vless/trojan/ss/hysteria2, and merges with (rather than clobbers)
    // the salamander layer Hysteria2's obfs param may already have built.
    // None of the transport obfuscation layers below mean anything for a
    // freedom outbound, so the built-in no-proxy node skips them all.
    if (outbound.streamSettings && !isDirectOnly) {
        _mergeFinalMask(outbound.streamSettings, _extractFinalMaskFromUri(uri));
    }

    // Multiplex lives in "settings" and exists for VLESS and VMess only (Xray
    // ignores the old outbound-level "mux"). XDRIVE needs no entry here: Xray
    // turns multiplex on for it by itself.
    if (settings.mux && !isDirectOnly && (outbound.protocol === 'vless' || outbound.protocol === 'vmess')
            && outbound.streamSettings?.network !== 'xdrive') {
        outbound.settings.multiplex = _buildMultiplex(outbound.settings.flow, settings.mux_connections);
    }

    const dialMode = isDirectOnly ? '' : _dialModeFromUri(uri);
    if (dialMode && outbound.streamSettings) {
        const ss = outbound.streamSettings;
        ss.sockopt = ss.sockopt || {};
        ss.sockopt.dialMode = dialMode;
        // not spoofed twice
        const sec = ss.tlsSettings || ss.realitySettings;
        if (sec && _isDecoyDialMode(ss.sockopt)) {
            delete sec.spoof;
            delete sec.spoofMethod;
            delete sec.spoofCount;
            delete sec.spoofTTL;
        }
    }

    // before Fragment and TCP Fast Open, which step aside for decoy222
    if (settings.auto_spoof_sni && !isDirectOnly) {
        _addAutoSpoof(outbound);
    }

    if (settings.fragment && !isDirectOnly) {
        _addFragmentMask(outbound.streamSettings, settings);
    }

    // TCP Fast Open: streamSettings.sockopt.tcpFastOpen = true on every proxy outbound (not on `direct`)
    const tlsOpts = outbound.streamSettings.tlsSettings;
    if (settings.tcpFastOpen && !isDirectOnly && !(tlsOpts && tlsOpts.spoofMethod === "decoy222") && !_isDecoyDialMode(outbound.streamSettings.sockopt)) {
        outbound.streamSettings.sockopt.tcpFastOpen = true;
    }

    const dnsOutboundTag = settings.dnsViaProxy ? "proxy" : "direct";
    // Hijack DNS: client DNS (port 53 from tun-in / socks-test-in) goes to the
    // `dns` outbound so Xray's DNS module resolves it; the module's own
    // upstream queries (tagless, port 53) then leave via proxy/direct.
    const hijackDns = settings.hijackDns !== false;
    // Expose SOCKS5 port to LAN: true when the extra socks-in inbound will exist, so
    // its DNS / default-route rules below can reference it.
    const exposeSocksOn = buildExposedSocksInbounds(settings, null).length > 0;

    // Client DNS rule (port 53 from tun-in / socks-test-in). Defined once so it
    // can be placed either at the very top of routing.rules (hijack ON) or at
    // its original position (hijack OFF) without duplicating the object.
    const clientDnsRule = {
        "type": "field",
        "inboundTag": [
            "socks-test-in",
            "tun-in",
            ...(exposeSocksOn ? [EXPOSE_SOCKS_TAG] : []),
        ],
        "port": 53,
        // Hijack ON: hand the query to Xray's DNS module (dns-out).
        "outboundTag": hijackDns ? "dns-out" : dnsOutboundTag
    };

    // Resolve effective fakeip flag — new field (fakeDnsLocal) takes priority when
    // Local DNS is enabled; fall back to legacy fakeDns for backward compatibility.
    // The built-in direct node (freedom://) does not support FakeDNS: it is a
    // pure router, so the setting is ignored (the saved value is kept and
    // takes effect again as soon as a real node is selected).
    const useFakeIp = (settings.localDns && !isDirectOnly)
        ? settings.fakeDnsLocal
        : false;

    // Sniffing destOverride. With Fake DNS on, apps connect to 198.19.0.0/16
    // addresses; "fakedns" lets the sniffer map such an IP back to the domain
    // it was allocated for, so routing rules and the proxy see the real name.
    // Only added when the FakeDNS pool exists (Xray refuses it otherwise).
    // With sniffing switched off, Fake DNS still needs the sniffer: keep it on for "fakedns" only.
    const sniffEnabled = !!(settings.sniffing || useFakeIp);
    const sniffDestOverride = !useFakeIp ? ["http", "tls", "quic"]
        : settings.sniffing ? ["http", "tls", "quic", "fakedns"]
        : ["fakedns"];

    let dnsServers;

    if (settings.localDns) {
        // Build a structured DNS server list from the explicit fields.
        dnsServers = [];

        // 1. FakeDNS entry — sits first so it intercepts all domain queries.
        // Xray only recognises the literal address "fakedns" for this; any
        // other string (e.g. "fakeip", the sing-box spelling) is treated as
        // a hostname and turned into a UDP DNS client for "<name>:53".
        // No expectIPs here: FakeDNS answers come from 198.19.0.0/16, which
        // is inside geoip:private, so "geoip:!private" would discard every
        // fake answer and silently fall through to the real resolvers.
        if (useFakeIp) {
            dnsServers.push({
                address: "fakedns",
                domains: ["regexp:.+"]
            });
        }

        // 2. Direct DNS — resolves the "domains using direct DNS" list and is
        // routed direct. With an empty domain list there is nothing for it to
        // answer, so it is left out. expectIPs (reject answers outside the
        // matching geoip) only applies while every entry is in DNS_DOMAIN_EXPECT_IPS;
        // custom domains may legitimately resolve anywhere.
        const directDnsList = splitDnsList(settings.directDns);
        const directDomains = splitDnsList(settings.directDnsDomains);
        if (directDnsList.length && directDomains.length) {
            const expectIPs = directDomains.every(d => DNS_DOMAIN_EXPECT_IPS[d])
                ? directDomains.map(d => DNS_DOMAIN_EXPECT_IPS[d])
                : null;
            directDnsList.forEach(addr => dnsServers.push({
                address: addr,
                ...(_isLocalDnsEntry(addr) ? { tag: DNS_DIRECT_LOCALDNS_TAG } : {}),
                domains: directDomains,
                ...(expectIPs ? { expectIPs } : {}),
                skipFallback: true,
                purpose: APP_DNS_PURPOSE
            }));
        }

        // 3. Proxy DNS (settings.foreignDns) — fallback for everything else.
        // Accepts several servers separated by commas; each becomes its own
        // dns.servers entry.
        const proxyDnsList = splitDnsList(settings.foreignDns);
        proxyDnsList.forEach(addr => dnsServers.push(
            _proxyDnsServer(addr, _isLocalDnsEntry(addr) ? { tag: DNS_PROXY_LOCALDNS_TAG } : {})
        ));

        // Always keep one catch-all server (no domain filter) so domains that
        // match no list still resolve, and Xray never gets an empty list.
        if (proxyDnsList.length === 0) {
            dnsServers.push(_proxyDnsServer("1.1.1.1"));
        }
    } else {
        // Legacy / simple mode: two hardcoded servers, optional fakedns prepend.
        // Copy first — unshift() on the shared LEGACY_DNS array would stack
        // one more fakedns entry on it every time a config is generated.
        dnsServers = LEGACY_DNS.map(addr => _proxyDnsServer(addr));
        if (useFakeIp) {
            dnsServers.unshift({
                address: "fakedns",
                domains: ["regexp:.+"]
            });
        }
    }

    // Outbound-resolve servers (purpose: ["outbound"]) in both modes, right behind the FakeDNS entry. Scoped to
    // that purpose, they never answer apps' queries.
    const fakeLead = (dnsServers[0] && typeof dnsServers[0] === "object" && dnsServers[0].address === "fakedns") ? 1 : 0;
    dnsServers.splice(fakeLead, 0, ..._buildOutboundDnsServers(settings));

    // routing.domainStrategy: honor an explicit Xray strategy from the Routing
    // tab; any other value (missing, corrupted, or the removed "auto" saved by
    // older versions) falls back to "AsIs".
    const ROUTING_DOMAIN_STRATEGIES = ["AsIs", "IPIfNonMatch", "IPOnDemand"];
    const routingDomainStrategy = ROUTING_DOMAIN_STRATEGIES.includes(settings.domainStrategy)
        ? settings.domainStrategy
        : "AsIs";

    // Extra outbounds for rules that target a saved node by remark.
    const ruleNodes = _buildRuleNodeOutbounds(settings);
    // Custom outbounds an external session defined for its own rules (independent of the user's nodes).
    const extOuts = _buildExtRuleOutbounds(settings);
    // Policy groups (routing.balancers) used by rules.
    const policyGroups = _buildPolicyGroupOutbounds(settings);

    // Root engine selection: bpf2socks (recognised by flow account) or tproxy (recognised by
    // sockopt.tproxy === "tproxy"). Both keep tag "tun-in" so routing and DNS rules apply unchanged.
    const useBpf = !is_nonroot && settings.rootEngine === "bpf2socks";
    const useTproxy = !is_nonroot && settings.rootEngine === "tproxy";

    const fullConfig = {
        log: { 
            loglevel: settings.loglevel || "none" 
        }, 
        dns: {
            hosts: buildDnsHosts(settings),
            servers: dnsServers,
            queryStrategy: resolveDnsQueryStrategy(settings),
            ...buildDnsEngineOptions(settings),
            // Tags every upstream query the DNS module itself issues with
            // DNS_MODULE_TAG, so _buildDnsUpstreamRoutingRules() can route
            // each configured server individually below instead of every
            // upstream sharing one proxy/direct choice.
            tag: DNS_MODULE_TAG,
        },
        ...(useFakeIp ? { fakedns: buildFakeDnsPools(settings) } : {}),
        inbounds: [
            {
                "tag": "socks-test-in",
                "port": is_nonroot && typeof SOCKS_TEST_PORT === 'number' ? SOCKS_TEST_PORT : 808 + (is_nonroot ? NONROOT_PORT_OFFSET : 0),
                "listen": is_nonroot && typeof SOCKS_TEST_ADDR === 'string' ? SOCKS_TEST_ADDR : "127.17.1.3",
                "protocol": "socks",
                "settings": {
                    "auth": "noauth",
                    "udp": true
                },
                "sniffing": {
                    "enabled": sniffEnabled,
                    "destOverride": sniffDestOverride,
                    "routeOnly": settings.routeOnly
                }
            },
            useBpf ? {
                "tag": "tun-in",
                "port": 809,
                "listen": "127.17.1.3",
                "protocol": "socks",
                "settings": {
                    "auth": "password",
                    "udp": true,
                    "accounts": [{ "user": "__asterisk_flow_v1", "pass": _bpfFlowToken(settings) }]
                },
                "sniffing": {
                    "enabled": sniffEnabled,
                    "destOverride": sniffDestOverride,
                    "routeOnly": settings.routeOnly
                }
            } : useTproxy ? {
                "tag": "tun-in",
                "port": 810,
                "protocol": "dokodemo-door",
                "settings": {
                    "network": "tcp,udp",
                    "followRedirect": true
                },
                "sniffing": {
                    "enabled": sniffEnabled,
                    "destOverride": sniffDestOverride,
                    "routeOnly": settings.routeOnly
                },
                "streamSettings": {
                    "sockopt": {
                        "tproxy": "tproxy"
                    }
                }
            } : {
                // Real device-wide traffic path (replaces hev-socks5-tunnel).
                // openxtun opens xraytun0 and hands the fd to xray via
                // XRAY_TUN_FD; addr/mtu/up/default-route on that interface
                // are managed by service.sh (configure_tun_iface), so no
                // gateway/autoSystemRoutingTable/autoOutboundsInterface here.
                "tag": "tun-in",
                "protocol": "tun",
                "settings": {
                    "name": "xraytun0",
                    "mtu": (() => { const m = parseInt(settings.mtu, 10); return (m >= 1280 && m <= 9000) ? m : 1350; })()
                },
                "sniffing": {
                    "enabled": sniffEnabled,
                    "destOverride": sniffDestOverride,
                    "routeOnly": settings.routeOnly
                }
            },
            ...buildExposedSocksInbounds(settings, {
                "enabled": sniffEnabled,
                "destOverride": sniffDestOverride,
                "routeOnly": settings.routeOnly
            }),
        ],
        outbounds: [
            outbound, 
            { 
                "protocol": "freedom", 
                "tag": "direct",
                "streamSettings": {
                    "sockopt": directSockopt()
                }
            },
            {
                "protocol": "freedom",
                "tag": "block",
                "settings": {
                    // delay 0 + no log: same behavior as the old blackhole (firewall default delay is 30-90 s)
                    "firewall": [{ "action": "block", "delay": 0, "logLevel": "none", "reply": { "type": "http" } }]
                }
            },
            {
                "protocol": "freedom",
                "tag": "drop",
                "settings": {
                    // silent drop: delay 0, no log, no reply (block answers with HTTP 403; drop sends nothing back)
                    "firewall": [{ "action": "block", "delay": 0, "logLevel": "none" }]
                }
            },
            ...(hijackDns ? [{ "protocol": "dns", "tag": "dns-out" }] : []),
            ...ruleNodes.outbounds,
            ...extOuts.outbounds,
            ...policyGroups.outbounds
        ],
        routing: {
            "domainStrategy": routingDomainStrategy,
            ...(policyGroups.balancers.length ? { "balancers": policyGroups.balancers } : {}),
            "rules": [
                // Hijack ON: the client DNS rule must be FIRST so that no custom
                // rule (or the private-network bypass) can catch port-53 traffic
                // before it reaches dns-out. Hijack OFF: it stays further down.
                ...(hijackDns ? [clientDnsRule] : []),
                // User-defined routing rules (Routing Settings tab). Evaluated in the
                // order the user arranged them, above the private-network bypass so a
                // custom rule can override it if the user explicitly wants to.
                ..._buildCustomRoutingRules(settings.routingRules, ruleNodes.tagByRemark, policyGroups.balancerTagById, extOuts.tagByName),
                {
                    "type": "field",
                    "ip": [
                        "geoip:private"
                    ],
                    "domain": [
                        "geosite:private"
                    ],
                    "outboundTag": "direct"
                },
                
                // Narrow rule first (2 conditions): user DNS from socks-test-in
                // (manual test path) and tun-in (real device DNS, now that
                // traffic reaches xray via tun-in instead of hev bridging
                // into socks-test-in).
                // (Hijack ON: already emitted at the top of the list.)
                ...(hijackDns ? [] : [clientDnsRule]),
                // Outbound-resolve servers (DNS modal "DNS domain outbound"): "outbound-dns-N" -> direct.
                ..._buildOutboundDnsRoutingRules(settings),
                // Per-upstream rules (2b): route each configured domestic/
                // foreign DNS server's OWN outbound queries individually
                // (domestic -> direct, foreign -> dnsViaProxy) instead of
                // lumping every upstream into the single blanket rule below.
                // Only produced in "Local DNS" mode and only while hijack is
                // on — legacy mode has no domestic/foreign split to honor,
                // and with hijack off the DNS module never sees client
                // traffic in the first place.
                ...(hijackDns ? _buildDnsUpstreamRoutingRules(settings) : []),
                // Wider rule third (1 condition): tagless internal DNS from Xray
                // itself (app/dns, no inboundTag — tag is a synthetic
                // "xray.system.*"), or any DNS_MODULE_TAG query not matched by a
                // more specific rule above (e.g. a "+local" upstream, whose
                // traffic never reaches the dispatcher/routing engine anyway,
                // or a server address not covered by the per-upstream rules).
                // Must sit BELOW both rules above so those still win first.
                //
                // This traffic is generated whenever Xray needs to resolve a
                // domain internally and no inboundTag is attached — e.g.
                // WireGuard resolving its peer endpoint before the tunnel is
                // up, or (for ANY outbound protocol) the routing engine
                // resolving a destination domain to evaluate IP-based rules
                // under domainStrategy "IPIfNonMatch"/"AsIs". Without this
                // rule such queries fall through every other rule (none of
                // which match a tagless packet) and land on Xray's *default*
                // outbound — outbounds[0], i.e. "proxy" — which is wrong:
                // it's Xray's own housekeeping DNS, not a domain the user
                // wants proxied, and can pointlessly route it through the
                // tunnel (or worse, contribute to a self-referential dial if
                // the tunnel itself is mid-setup). Send it direct
                // unconditionally, for every protocol, not just WireGuard.
                {
                    "type": "field",
                    "port": 53,
                    // Hijack ON: Xray's upstream DNS queries follow "Resolve DNS via
                    // proxy" (proxy/direct); otherwise always direct.
                    "outboundTag": hijackDns ? dnsOutboundTag : "direct"
                },
                ...(useFakeIp ? [{
                    "type": "field",
                    "ip": buildFakeDnsPools(settings).map(p => p.ipPool),
                    "outboundTag": "proxy"
                }] : []),

                // Everything else will go through the proxy
                {
                    "type": "field",
                    "inboundTag": [
                        "socks-test-in",
                        "tun-in",
                        ...(exposeSocksOn ? [EXPOSE_SOCKS_TAG] : []),
                    ],
                    "network": "tcp,udp",
                    "outboundTag": "proxy"
                },
            ]
        }
    };

    // Failover hops go first so that no other rule (e.g. port 53) catches the re-dispatched traffic.
    fullConfig.routing.rules.unshift(...policyGroups.rules);

    // Active policy group: every rule that would send traffic to the main
    // `proxy` outbound goes through the group's balancer instead.
    const activeBal = settings.activeGroupId && policyGroups.balancerTagById[settings.activeGroupId];
    if (activeBal) {
        fullConfig.routing.rules.forEach(r => {
            if (r.outboundTag === "proxy") {
                delete r.outboundTag;
                r.balancerTag = activeBal;
            }
        });
    }

    // bpf2socks hooks IPv6 even when it is switched off; tproxy keeps IPv6 :53 open for dns-out
    // while blocking non-DNS IPv6 in both the firewall and Xray routing.
    if (useBpf && settings.enableIPv6 !== true) {
        fullConfig.routing.rules.unshift({ "type": "field", "inboundTag": ["tun-in"], "ip": ["::/0"], "outboundTag": "drop" });
    } else if (useTproxy && settings.enableIPv6 !== true) {
        const blk6 = { "type": "field", "inboundTag": ["tun-in"], "ip": ["::/0"], "outboundTag": "drop" };
        if (hijackDns && fullConfig.routing.rules.length > 0) fullConfig.routing.rules.splice(1, 0, blk6);
        else fullConfig.routing.rules.unshift(blk6);
    }

    if (policyGroups.observatory) fullConfig.observatory = policyGroups.observatory;
    if (policyGroups.burstObservatory) fullConfig.burstObservatory = policyGroups.burstObservatory;

    // Xray picks a kernel TUN for WireGuard whenever it has CAP_NET_ADMIN (root mode). On Android that adds a wg
    // interface, ip rules and sysctl writes next to the engine's own routing: use the in-process stack instead.
    fullConfig.outbounds.forEach(o => {
        if (o.protocol === "wireguard" && o.settings && o.settings.noKernelTun === undefined) {
            o.settings.noKernelTun = true;
        }
    });

    return JSON.stringify(fullConfig, null, 2);
}

// Inverse of _extractFinalMaskFromUri: render streamSettings.finalmask back
// into the compact JSON blob that rides in a link. Layers already expressed by
// a dedicated param (Hysteria2's obfs=salamander) are dropped so a round trip
// doesn't stack the same mask twice.
function _serializeFinalMaskForUri(ss, opts) {
    const fm = ss && ss.finalmask;
    if (!fm || typeof fm !== 'object' || Array.isArray(fm)) return null;
    const out = {};

    ['tcp', 'udp'].forEach(k => {
        if (!Array.isArray(fm[k])) return;
        let arr = fm[k];
        if (k === 'udp' && opts && opts.dropUdpSalamander) {
            let dropped = false;
            arr = arr.filter(m => {
                if (!dropped && m && m.type === 'salamander') { dropped = true; return false; }
                return true;
            });
        }
        if (k === 'udp' && opts && opts.dropUdpHop) {
            let droppedHop = false;
            arr = arr.filter(m => {
                if (!droppedHop && m && m.type === 'udphop') { droppedHop = true; return false; }
                return true;
            });
        }
        if (arr.length) out[k] = arr;
    });

    if (fm.quicParams && typeof fm.quicParams === 'object') {
        let qp = fm.quicParams;
        if (opts && opts.dropBrutal) {
            // brutal up/down/congestion already ride in the up/down params
            qp = { ...qp };
            delete qp.brutalUp; delete qp.brutalDown;
            if (qp.congestion === 'brutal') delete qp.congestion;
        }
        if (Object.keys(qp).length) out.quicParams = qp;
    }
    Object.keys(fm).forEach(k => {
        if (k !== 'tcp' && k !== 'udp' && k !== 'quicParams') out[k] = fm[k];
    });

    return Object.keys(out).length ? JSON.stringify(out) : null;
}

function convert_outbound_to_uri(outbound) {
    return _withDialMode(_convert_outbound_to_uri(outbound), outbound.streamSettings?.sockopt?.dialMode);
}

function _convert_outbound_to_uri(outbound) {
    const proto   = (outbound.protocol || '').toLowerCase();
    const ss      = outbound.streamSettings || {};
    const net     = ss.network || 'tcp';
    const sec     = ss.security || 'none';

    // Percent-encode everything except unreserved chars (RFC 3986)
    const pct = s => encodeURIComponent(String(s));

    // Build query string from a plain object (skips null/undefined values)
    function buildQuery(obj) {
        return Object.entries(obj)
            .filter(([, v]) => v !== null && v !== undefined && v !== '')
            .map(([k, v]) => `${k}=${pct(v)}`)
            .join('&');
    }

    try {
        if (proto === 'vmess') {
            const vnext = _flatOutboundSettings(outbound);
            const user  = vnext;
            const tls   = ss.tlsSettings || {};
            const netSettings = ss[`${net}Settings`] || ss.wsSettings || {};

            const obj = {
                v:    '2',
                ps:   '',
                add:  vnext.address,
                port: String(vnext.port),
                id:   user.id,
                aid:  String(user.alterId || 0),
                net,
                type: 'none',
                host: '',
                path: '',
                tls:  sec === 'tls' ? 'tls' : '',
                sni:  tls.serverName || '',
                vcn:  tls.verifyPeerCertByName || '',
                ech:  tls.echConfigList || '',
                alpn: tls.alpn ? tls.alpn.join(',') : ''
            };
            _copySpoofToQuery(obj, tls);

            if (net === 'ws') {
                obj.path = (ss.wsSettings || {}).path || '/';
                obj.host = (ss.wsSettings || {}).headers?.Host || (ss.wsSettings || {}).host || '';
            } else if (net === 'httpupgrade') {
                obj.path = (ss.httpupgradeSettings || {}).path || '/';
                obj.host = (ss.httpupgradeSettings || {}).host || '';
            } else if (net === 'xhttp' || net === 'splithttp') {
                const xs = ss.xhttpSettings || {};
                obj.path = xs.path || '/';
                obj.host = xs.host || '';
                if (xs.mode) obj.mode = xs.mode;
            } else if (net === 'h2' || net === 'http') {
                const hs = ss.httpSettings || {};
                obj.path = hs.path || '/';
                obj.host = Array.isArray(hs.host) ? hs.host.join(',') : (hs.host || '');
            } else if (net === 'grpc') {
                const gs = ss.grpcSettings || {};
                obj.path = gs.serviceName || '';
                obj.mode = gs.multiMode ? 'multi' : 'gun';
            } else if (net === 'kcp' || net === 'mkcp') {
                const ks = ss.kcpSettings || {};
                obj.type = (ks.header || {}).type || 'none';
                if (ks.seed) obj.seed = ks.seed;
            } else if (net === 'tcp') {
                const tcpH = (ss.tcpSettings || {}).header || {};
                obj.type = tcpH.type || 'none';
                if (tcpH.type === 'http') {
                    obj.path = (tcpH.request?.path || []).join(',') || '/';
                    const hHost = tcpH.request?.headers?.Host;
                    obj.host = Array.isArray(hHost) ? hHost.join(',') : (hHost || '');
                }
            }

            const fmStr = _serializeFinalMaskForUri(ss);
            if (fmStr) { try { obj.fm = JSON.parse(fmStr); } catch (e) {} }

            return 'vmess://' + btoa(JSON.stringify(obj));
        }

        if (proto === 'vless' || proto === 'trojan') {
            let user, host, port;
            const flat = _flatOutboundSettings(outbound);
            if (proto === 'vless') {
                user = flat.id;
            } else {
                user = flat.password;
            }
            host = flat.address;
            port = flat.port;

            const q = {};
            q.type = net;
            q.security = sec;

            if (sec === 'tls') {
                const tls = ss.tlsSettings || {};
                if (tls.serverName)  q.sni = tls.serverName;
                if (tls.fingerprint) q.fp  = tls.fingerprint;
                if (tls.verifyPeerCertByName) q.vcn = tls.verifyPeerCertByName;
                if (tls.echConfigList) q.ech = tls.echConfigList;
                if (tls.alpn?.length) q.alpn = tls.alpn.join(',');
                _copySpoofToQuery(q, tls);
            } else if (sec === 'reality') {
                const r = ss.realitySettings || {};
                if (r.serverName)  q.sni = r.serverName;
                if (r.fingerprint) q.fp  = r.fingerprint;
                if (r.publicKey)   q.pbk = r.publicKey;
                if (r.shortId)     q.sid = r.shortId;
                if (r.spiderX)     q.spx = r.spiderX;
                if (r.mldsa65Verify) q.pqv = r.mldsa65Verify;
                _copySpoofToQuery(q, r);
            }

            if (net === 'ws') {
                const ws = ss.wsSettings || {};
                q.path = ws.path || '/';
                q.host = ws.headers?.Host || ws.host || '';
            } else if (net === 'httpupgrade') {
                const hu = ss.httpupgradeSettings || {};
                q.path = hu.path || '/';
                q.host = hu.host || '';
            } else if (net === 'xhttp' || net === 'splithttp') {
                const xs = ss.xhttpSettings || {};
                q.path = xs.path || '/';
                q.host = xs.host || '';
                if (xs.mode && xs.mode !== 'auto') q.mode = xs.mode;
            } else if (net === 'xdrive') {
                const xd = ss.xdriveSettings || {};
                q.service = xd.service || 'google-drive';
                if (xd.remoteFolder) q.folder = xd.remoteFolder;
                if (Array.isArray(xd.secrets) && xd.secrets.length) q.secrets = xd.secrets.join(',');
                const xrest = Object.assign({}, xd);
                delete xrest.service; delete xrest.remoteFolder; delete xrest.secrets;
                if (Object.keys(xrest).length) q.extra = JSON.stringify(xrest);
            } else if (net === 'h2' || net === 'http') {
                const hs = ss.httpSettings || {};
                q.path = hs.path || '/';
                q.host = Array.isArray(hs.host) ? hs.host.join(',') : (hs.host || '');
            } else if (net === 'grpc') {
                const gs = ss.grpcSettings || {};
                q.serviceName = gs.serviceName || '';
                if (gs.multiMode) q.mode = 'multi';
                if (gs.authority) q.authority = gs.authority;
            } else if (net === 'kcp' || net === 'mkcp') {
                const ks = ss.kcpSettings || {};
                q.headerType = (ks.header || {}).type || 'none';
                if (ks.seed) q.seed = ks.seed;
            } else if (net === 'tcp') {
                const tcpH = (ss.tcpSettings || {}).header || {};
                if (tcpH.type && tcpH.type !== 'none') {
                    q.headerType = tcpH.type;
                    if (tcpH.type === 'http') {
                        q.path = (tcpH.request?.path || []).join(',') || '/';
                        const hHost = tcpH.request?.headers?.Host;
                        q.host = Array.isArray(hHost) ? hHost.join(',') : (hHost || '');
                    }
                }
            }

            if (proto === 'vless') {
                const flow = flat.flow;
                if (flow) q.flow = flow;
                const enc = flat.encryption;
                if (enc && enc !== 'none') q.encryption = enc;
            }

            const fmStr = _serializeFinalMaskForUri(ss);
            if (fmStr) q.fm = fmStr;

            const queryStr = buildQuery(q);
            const nodeTag = (proto === 'vless' ? 'VLESS Node' : 'Trojan Node');
            return `${proto}://${pct(user)}@${bracketIPv6(host)}:${port}?${queryStr}#${pct(nodeTag)}`;
        }

        if (proto === 'shadowsocks') {
            const srv = _flatOutboundSettings(outbound);
            // userinfo = base64(method:password)  — SIP002 style
            const userInfo = btoa(`${srv.method}:${srv.password}`);
            const nodeTag = 'SS Node';
            // srv.address is the bare IPv6 form (see unwrapIPv6 on the parse
            // side) — re-bracket it before it lands in a host:port position.
            const ssHost = bracketIPv6(srv.address);

            // quic is legacy-only (never produced by the edit UI); keep routing it
            // through the old SIP003 plugin= form since Xray's own quic outbound
            // transport is effectively deprecated.
            if (net === 'quic') {
                const pluginParts = ['v2ray-plugin', 'mode=quic'];
                if (sec === 'tls') pluginParts.push('tls');
                const tlsS = ss.tlsSettings || {};
                if (tlsS.serverName) pluginParts.push(`host=${tlsS.serverName}`);
                const pluginQuery = `?plugin=${pct(pluginParts.join(';'))}`;
                return `ss://${userInfo}@${ssHost}:${srv.port}${pluginQuery}#${pct(nodeTag)}`;
            }

            // Every other transport (tcp/kcp/ws/httpupgrade/xhttp/h2/grpc) plus
            // tls/reality security is expressed the same way as vless/trojan —
            // this project's own parser understands these params natively, and
            // it covers cases (grpc, h2, httpupgrade, xhttp, tcp+http header,
            // mKCP obfuscation) that the old SIP003 plugin= convention never could.
            const q = {};
            q.type = net;
            q.security = sec;

            if (sec === 'tls') {
                const tls = ss.tlsSettings || {};
                if (tls.serverName)  q.sni = tls.serverName;
                if (tls.fingerprint) q.fp  = tls.fingerprint;
                if (tls.verifyPeerCertByName) q.vcn = tls.verifyPeerCertByName;
                if (tls.echConfigList) q.ech = tls.echConfigList;
                if (tls.alpn?.length) q.alpn = tls.alpn.join(',');
                _copySpoofToQuery(q, tls);
            } else if (sec === 'reality') {
                const r = ss.realitySettings || {};
                if (r.serverName)  q.sni = r.serverName;
                if (r.fingerprint) q.fp  = r.fingerprint;
                if (r.publicKey)   q.pbk = r.publicKey;
                if (r.shortId)     q.sid = r.shortId;
                if (r.spiderX)     q.spx = r.spiderX;
                if (r.mldsa65Verify) q.pqv = r.mldsa65Verify;
                _copySpoofToQuery(q, r);
            }

            if (net === 'ws') {
                const ws = ss.wsSettings || {};
                q.path = ws.path || '/';
                q.host = ws.headers?.Host || ws.host || '';
            } else if (net === 'httpupgrade') {
                const hu = ss.httpupgradeSettings || {};
                q.path = hu.path || '/';
                q.host = hu.host || '';
            } else if (net === 'xhttp' || net === 'splithttp') {
                const xs = ss.xhttpSettings || {};
                q.path = xs.path || '/';
                q.host = xs.host || '';
                if (xs.mode && xs.mode !== 'auto') q.mode = xs.mode;
            } else if (net === 'h2' || net === 'http') {
                const hs = ss.httpSettings || {};
                q.path = hs.path || '/';
                q.host = Array.isArray(hs.host) ? hs.host.join(',') : (hs.host || '');
            } else if (net === 'grpc') {
                const gs = ss.grpcSettings || {};
                q.serviceName = gs.serviceName || '';
                if (gs.multiMode) q.mode = 'multi';
                if (gs.authority) q.authority = gs.authority;
            } else if (net === 'kcp' || net === 'mkcp') {
                const ks = ss.kcpSettings || {};
                q.headerType = (ks.header || {}).type || 'none';
                if (ks.seed) q.seed = ks.seed;
            } else if (net === 'tcp') {
                const tcpH = (ss.tcpSettings || {}).header || {};
                if (tcpH.type && tcpH.type !== 'none') {
                    q.headerType = tcpH.type;
                    if (tcpH.type === 'http') {
                        q.path = (tcpH.request?.path || []).join(',') || '/';
                        const hHost = tcpH.request?.headers?.Host;
                        q.host = Array.isArray(hHost) ? hHost.join(',') : (hHost || '');
                    }
                }
            }

            const fmStr = _serializeFinalMaskForUri(ss);
            if (fmStr) q.fm = fmStr;

            const queryStr = buildQuery(q);
            const suffix = queryStr ? `?${queryStr}` : '';
            return `ss://${userInfo}@${ssHost}:${srv.port}${suffix}#${pct(nodeTag)}`;
        }

        if (proto === 'wireguard') {
            const cfg  = outbound.settings;
            const peer = (cfg.peers || [])[0] || {};

            // endpoint → host:port. Already bracketed if it's IPv6 and came
            // from this project's own parser; bracketIPv6() is a no-op in
            // that case and only kicks in for a raw, unbracketed IPv6
            // endpoint from some other source.
            const endpoint = peer.endpoint || 'unknown:51820';
            const lastColon = endpoint.lastIndexOf(':');
            const wgHost = bracketIPv6(endpoint.substring(0, lastColon));
            const wgPort = endpoint.substring(lastColon + 1);

            // secretKey — encode +, /, = per the WireGuard URI convention
            const secretKey = (cfg.secretKey || '').replace(/\+/g, '%2B').replace(/\//g, '%2F').replace(/=/g, '%3D');

            const q = {};
            if (peer.publicKey) {
                q.publickey = peer.publicKey.replace(/\+/g, '%2B').replace(/\//g, '%2F').replace(/=/g, '%3D');
            }
            if (peer.preSharedKey) {
                q.presharedkey = peer.preSharedKey;
            }
            if (cfg.address?.length) {
                // Each address may contain / and : — percent-encode the whole joined string
                q.address = pct(cfg.address.join(','));
            }
            if (cfg.mtu) q.mtu = cfg.mtu;
            if (cfg.reserved?.length) {
                q.reserved = pct(cfg.reserved.join(','));
            }
            if (cfg.dns) {
                q.dns = Array.isArray(cfg.dns) ? cfg.dns.join(',') : cfg.dns;
            }

            // Build query manually (publickey and address are already pct-encoded above)
            const queryStr = Object.entries(q)
                .filter(([, v]) => v !== null && v !== undefined && v !== '')
                .map(([k, v]) => `${k}=${v}`)
                .join('&');

            const nodeTag = 'WireGuard Profile';
            return `wireguard://${secretKey}@${wgHost}:${wgPort}/?${queryStr}#${pct(nodeTag)}`;
        }

        if (proto === 'hysteria' || proto === 'hysteria2') {
            const cfg = outbound.settings || {};
            const tls = ss.tlsSettings || {};
            const hy  = ss.hysteriaSettings || {};
            // Obfuscation, brutal congestion and port hopping all live in
            // streamSettings.finalmask (udp masks + quicParams) — not inside
            // hysteriaSettings. Read them back so a round-tripped/shared URI
            // doesn't silently drop them. Legacy hysteriaSettings.up/down/udphop
            // and the flat udpmasks field are still honoured for older saves.
            const fmUdp = (ss.finalmask && ss.finalmask.udp) || ss.udpmasks || [];
            const salamander = fmUdp.find(m => m && m.type === 'salamander');
            const udphop = fmUdp.find(m => m && m.type === 'udphop');
            const qp = (ss.finalmask && ss.finalmask.quicParams) || {};

            const q = {};
            q.security = 'tls';
            if (tls.serverName) q.sni = tls.serverName;
            if (tls.alpn?.length) q.alpn = tls.alpn.join(',');
            q.insecure = tls.allowInsecure ? '1' : '0';
            if (tls.echConfigList) q.ech = tls.echConfigList;
            if (tls.pinnedPeerCertSha256) q.pinSHA256 = tls.pinnedPeerCertSha256;
            const bwDown = qp.brutalDown || hy.down;
            const bwUp   = qp.brutalUp   || hy.up;
            if (bwDown) q.down = bwDown;
            if (bwUp)   q.up   = bwUp;
            if (hy.udpIdleTimeout) q.udpIdleTimeout = hy.udpIdleTimeout;
            if (udphop && udphop.settings && udphop.settings.remotePorts) {
                q.mport = udphop.settings.remotePorts;
                if (udphop.settings.interval) q.hopInterval = String(udphop.settings.interval);
            } else if (hy.udphop) {
                q.mport = hy.udphop.port;
                if (hy.udphop.interval) q.hopInterval = hy.udphop.interval;
            }
            if (salamander && salamander.settings && salamander.settings.password) {
                const ps = String(salamander.settings.packetSize || '').match(/^(\d+)-(\d+)$/);
                q.obfs = ps ? 'gecko' : 'salamander';
                q['obfs-password'] = salamander.settings.password;
                if (ps) { q.minPacketSize = ps[1]; q.maxPacketSize = ps[2]; }
            }
            const fmStr = _serializeFinalMaskForUri(ss, {
                dropUdpSalamander: !!(salamander && salamander.settings && salamander.settings.password),
                dropUdpHop: !!(udphop && udphop.settings && udphop.settings.remotePorts),
                dropBrutal: !!(bwDown || bwUp)
            });
            if (fmStr) q.fm = fmStr;

            const queryStr = buildQuery(q);
            const nodeTag  = 'Hysteria2 Node';
            const auth     = pct(hy.auth || '');
            const hyHost   = bracketIPv6(cfg.address);
            return `hy2://${auth}@${hyHost}:${cfg.port}?${queryStr}#${pct(nodeTag)}`;
        }

        if (proto === 'masque') {
            const cfg = outbound.settings || {};
            const tls = ss.tlsSettings || {};
            const mq  = ss.masqueSettings || {};
            const q = {};
            q.type = 'masque';
            q.security = 'tls';
            if (mq.host) q.host = mq.host;
            if (mq.path) q.path = mq.path;
            if (mq.headers && Object.keys(mq.headers).length) q.headers = JSON.stringify(mq.headers);
            if (mq.warp) {
                if (mq.warp.publicKey)  q.publickey = mq.warp.publicKey;
                if (mq.warp.address?.length) q.address = mq.warp.address.join(',');
            }
            if (tls.serverName) q.sni = tls.serverName;
            q.alpn = tls.alpn?.length ? tls.alpn.join(',') : 'h3';
            q.insecure = tls.allowInsecure ? '1' : '0';
            q.allowInsecure = tls.allowInsecure ? '1' : '0';
            if (tls.fingerprint) q.fp = tls.fingerprint;
            if (tls.pinnedPeerCertSha256) q.pcs = tls.pinnedPeerCertSha256;
            if (tls.verifyPeerCertByName) q.vcn = tls.verifyPeerCertByName;
            if (cfg.remoteDNS?.length) q.dns = cfg.remoteDNS.join(',');
            const fmStr = _serializeFinalMaskForUri(ss);
            if (fmStr) q.fm = fmStr;

            let auth = '';
            if (mq.warp && mq.warp.privateKey) {
                auth = pct(mq.warp.privateKey) + '@';
            } else if (mq.user || mq.pass) {
                auth = pct(mq.user || '');
                if (mq.pass) auth += ':' + pct(mq.pass);
                auth += '@';
            }
            const queryStr = buildQuery(q);
            const nodeTag = 'MASQUE Node';
            return `masque://${auth}${bracketIPv6(cfg.address)}:${cfg.port}${queryStr ? '?' + queryStr : ''}#${pct(nodeTag)}`;
        }

        if (proto === 'socks') {
            const srv = _flatOutboundSettings(outbound);
            const nodeTag = 'SOCKS Node';
            const socksHost = bracketIPv6(srv.address);
            if (srv.user) {
                return `socks://${pct(srv.user)}:${pct(srv.pass || '')}@${socksHost}:${srv.port}#${pct(nodeTag)}`;
            }
            return `socks://${socksHost}:${srv.port}#${pct(nodeTag)}`;
        }
        if (proto === 'http') {
            const srv  = _flatOutboundSettings(outbound);
            const scheme = sec === 'tls' ? 'https' : 'http';
            const nodeTag = 'HTTP Node';
            const httpHost = bracketIPv6(srv.address);
            if (srv.user) {
                return `${scheme}://${pct(srv.user)}:${pct(srv.pass || '')}@${httpHost}:${srv.port}#${pct(nodeTag)}`;
            }
            return `${scheme}://${httpHost}:${srv.port}#${pct(nodeTag)}`;
        }

        return `Error: unsupported protocol "${proto}"`;

    } catch (e) {
        return 'Error: ' + e.message;
    }
}