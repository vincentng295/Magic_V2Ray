// Run mode, answered by the APK host (KsuBridge): "root" = the iptables engine, "nonroot" = the
// VpnService engine, whose files live in the app's private storage instead of /data/adb.
const MV_NONROOT = !!(window.ksu && typeof ksu.mode === 'function' && ksu.mode() === 'nonroot');
// Proxy-only is a flavour of non-root (same paths and engine host), without the VPN.
const MV_PROXYONLY = MV_NONROOT && typeof ksu.proxyOnly === 'function' && ksu.proxyOnly();
const MODDIR = MV_NONROOT ? ksu.moddir() : "/data/adb/modules/magic_v2ray";
const DATADIR = MV_NONROOT ? ksu.datadir() : "/data/adb/magic_v2ray";
const PROFILES_FILE = `${DATADIR}/profiles.base64`;
const SETTINGS_FILE = `${DATADIR}/settings.base64`;
const ACTIVE_FILE = `${DATADIR}/active_config.txt`;
const CONFIG_JSON = `${DATADIR}/config.v3.json`;
const LEGACY_CONFIG_JSON = `${DATADIR}/config.v2.json`;   // before v3: carried over once, minus sockopt.mark 255
const IP_HUNT_FILE = `${DATADIR}/ip_hunt.list`;
// User-managed geo databases (geoip.dat, geosite.dat, extra *.dat for "ext:"). The engine reads this directory
// through XRAY_LOCATION_ASSET; anything xray is run for by hand (node probes) must point at it too.
const GEO_ASSETS_DIR = `${DATADIR}/location_assets`;
// Custom Hosts tab — a genuine /etc/hosts-syntax file, not an app-invented
// format: "IP  hostname [hostname2 ...]  [# comment]", one mapping per
// line, so it looks and edits like a real hosts file (and stays usable if
// someone opens it outside the app). File starts with HOSTS_HEADER_TEXT
// (the classic Windows sample header/comment block); everything the app
// itself writes lives after that.
//
// The whole file is read once (a plain `cat`) and parsed/serialized
// entirely in JavaScript (see parseHostsEntries/serializeHostsFile in
// helper.js) — no awk/sed/grep/sort on the shell side. Writing is a single
// writeFileB64() with the freshly-serialized text. Doing the text work in
// JS instead of chained shell utilities avoids the whole class of
// quoting/field-separator bugs those brought, and costs nothing extra:
// what used to freeze the WebView was rendering a huge blob of text into
// one DOM textarea, not holding a parsed array in memory.
const HOSTS_FILE = `${DATADIR}/hosts`;
const HOSTS_HEADER_TEXT = `# Copyright (c) 1993-2009 Microsoft Corp.
#
# This is a sample HOSTS file used by Microsoft TCP/IP for Windows.
#
# This file contains the mappings of IP addresses to host names. Each
# entry should be kept on an individual line. The IP address should
# be placed in the first column followed by the corresponding host name.
# The IP address and the host name should be separated by at least one
# space.
#
# Additionally, comments (such as these) may be inserted on individual
# lines or following the machine name denoted by a '#' symbol.
#
# For example:
#
#      102.54.94.97     rhino.acme.com          # source server
#       38.25.63.10     x.acme.com              # x client host

# localhost name resolution is handled within DNS itself.
#\t127.0.0.1       localhost
#\t::1             localhost

# ==== Managed by Magic V2ray below this line — edit from the Custom Hosts tab ====`;


// Comma-separated interface names whose outbound traffic skips Xray
// entirely — stored as a plain file rather than inside settings.base64,
// same pattern as IP_HUNT_FILE: existence of the file means the feature is
// enabled, and its content (re-read live by service.sh) is the list.
// iptables interface wildcard matching tun0, tun1, ... (VpnService tunnels).
// Does not match our own xraytun0, since '+' only wildcards the suffix.
const VPN_IFACE_PATTERN = "tun+";
const BYPASS_IFACE_FILE = `${DATADIR}/bypassIface.txt`;
// Exclude Apps tab: one Android package name per line. Apps listed here skip
// Xray when advSettings.excludeApps is true (enforced by service.sh). The list
// is kept even while the feature is switched off, so it survives a toggle.
const EXCLUDE_LIST_FILE = `${DATADIR}/excludelist.txt`;
// External control (magicv2ray://connect, see external.js). PRIVACY: a session never writes into DATADIR. Its config,
// settings, exclude list, bypass interfaces and hosts live in OVERRIDE_DIR (root: tmpfs under /dev, gone at reboot;
// non-root: the cache dir), which the engine reads INSTEAD of the user's file of the same name while the session runs.
// The user's own files are only read, so ending the session just deletes OVERRIDE_DIR.
const OVERRIDE_DIR = MV_NONROOT ? (typeof ksu.overrideDir === 'function' ? ksu.overrideDir() : DATADIR + "/../override") : "/mnt/runtime/magicv2ray/run/override";
// Default User-Agent sent when fetching subscription links, so hosts that
// gate content on the client (e.g. v2rayNG-only subs) still respond.
// Per-subscription override lives in profiles[category].useragent.
const DEFAULT_SUB_USERAGENT = "v2rayNG/2.2.3";
// Xray's local SOCKS inbound (latency / IP tests, subscription fetch through the proxy).
// Root mode: fixed 127.17.1.3:808 (iptables keeps app UIDs away from it). Non-root mode: nothing stops an app
// from probing loopback, so the APK picks a random free endpoint on the first start (xhuskydg_helper
// get_randport), keeps it, and hands it over through ksu.socksLoopback(); Traffic Settings can roll a new one.
// `let`, because rerollSocksLoopback() swaps it while the page is open.
let SOCKS_TEST_ADDR = "127.17.1.3";
let SOCKS_TEST_PORT = 808 + (MV_NONROOT ? NONROOT_PORT_OFFSET : 0);   // legacy fixed endpoint, used if the APK cannot say
// Takes "127.x.y.z:port" and makes it the endpoint. False (nothing changed) when it is not one.
function setSocksTestEndpoint(spec) {
    const m = /^(127(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(String(spec || '').trim());
    if (!m || +m[2] < 1024 || +m[2] > 65535) return false;
    SOCKS_TEST_ADDR = m[1];
    SOCKS_TEST_PORT = +m[2];
    return true;
}
if (MV_NONROOT && typeof ksu.socksLoopback === 'function') {
    try { setSocksTestEndpoint(ksu.socksLoopback()); } catch (e) { /* keep the legacy endpoint */ }
}
// Host name for every local address of this device (e.g. 192.168.43.1 on a hotspot). Shown under
// "Expose SOCKS5 port to LAN" next to the raw addresses. DEFAULT_DNS_HOSTS (helper.js) aliases it to
// the Xray fork's built-in dynamic host gateway.magicv2ray.huskydg.internal; injectGatewayLocalHosts()
// in main.js only pins the addresses when that default was removed from the hosts.
const GATEWAY_LOCAL_HOST = "gateway.local";
// Host name injected into dns.hosts (see injectLocalDnsHost() in main.js) pointing at the DNS
// servers of the device's own network: "localdns": [ ...local DNS servers... ].
const LOCAL_DNS_HOST = "localdns";
// Same list under a name with a dot, for clients that reject single-label host names.
const LOCAL_DNS_HOST_DOTTED = "dns-gateway.local";
// What dns.hosts["localdns"] holds when the device reports no resolver at all: "#3" is Xray's "fail this name
// at once" entry (the rcode follows the hash; 3 = NXDOMAIN), so a DNS server that is written as the name localdns
// fails immediately instead of being dialled at an address that is never reachable, and nothing leaks to an upstream DNS.
const LOCAL_DNS_NO_RESOLVER_HOSTS = ["#3"];
const EXPOSE_SOCKS_PORT_MIN = 1024;
const EXPOSE_SOCKS_PORT_MAX = 65535;
const STUB_DIR = MV_NONROOT ? ksu.stubdir() : "/mnt/runtime/magicv2ray";
// Must match TUN_NAME in service.sh; only used to hide it from the
// upstream-interface list.
const TUN_NAME_UI = "xraytun0";
const TIME_RES_FILE = `${STUB_DIR}/run/time_res`;
const ADDR_INFO_FILE = `${STUB_DIR}/run/addr_info`;
const LOG_DIR = `${STUB_DIR}/logs`;
// Refreshed by the UI while the Latency tab is visible. The backend probe
// loop exits on its own once this stops being updated, so closing the WebUI
// can no longer leave a per-second probe running until reboot.
const LATENCY_HB_FILE = `${STUB_DIR}/run/latency.hb`;
// Root mode keeps xray's output in the service (ring buffer in RAM, read with `proxy_control log_read`).
// Non-root mode has no service: the VpnService appends xray's output to this plain
// file in the app's own directory and the Log tab tails it directly.
const LOG_FILE = `${LOG_DIR}/xray.log`;
 
let profiles = {};
// Raw text of CONFIG_JSON, kept in memory while professional mode is on so
// the textarea has something to show without a re-read on every keystroke.
let customConfigText = "";
let activeConfig = null;
// Base list every routing preset is derived from (buildRoutingPreset).
const BASE_ROUTING_RULES = [
        {
            "remarks": "block exclude apps",
            "locked": false,
            "domain": "",
            "ip": "",
            "port": "",
            "sourceIP": "198.18.0.1,fdfe:dcba:9876::1,2001:db8:7872:6179::1,fe80::/10",
            "sourcePort": "",
            "process" : "__unknown_apps__", // come from the Exclude Apps tab
            "protocol": "",
            "outboundTag": "block",
            "enabled": false
        },
        {
            "remarks": "代理Google",
            "locked": false,
            "domain": "geosite:google",
            "ip": "",
            "port": "",
            "protocol": "",
            "network": "",
            "outboundTag": "proxy",
            "enabled": true
        },
        {
            "remarks": "Gateway Magic domain",
            "locked": false,
            "domain": "domain:gateway-magic.huskydg.dpdns.org",
            "ip": "",
            "port": "",
            "protocol": "",
            "network": "",
            "outboundTag": "direct",
            "enabled": true
        },
        {
            "remarks": "Gateway Magic IP",
            "locked": false,
            "domain": "",
            "ip": "198.18.0.1,fdfe:dcba:9876::1,2001:db8:7872:6179::1",
            "port": "",
            "protocol": "",
            "network": "",
            "outboundTag": "direct",
            "enabled": true
        },
        {
            "remarks": "绕过局域网IP",
            "locked": false,
            "domain": "",
            "ip": "geoip:private",
            "port": "",
            "protocol": "",
            "network": "",
            "outboundTag": "direct",
            "enabled": true
        },
        {
            "remarks": "绕过局域网域名",
            "locked": false,
            "domain": "geosite:private",
            "ip": "",
            "port": "",
            "protocol": "",
            "network": "",
            "outboundTag": "direct",
            "enabled": true
        },
        {
            // After the private/LAN bypasses but before the country bypasses: QUIC to those sites is blocked
            // too, so apps fall back to TCP, where Xray sniffs the domain more reliably.
            "remarks": "阻断udp443",
            "locked": false,
            "domain": "",
            "ip": "",
            "port": "443",
            "protocol": "",
            "network": "udp",
            "outboundTag": "block",
            "enabled": true
        },
        {
            "remarks": "绕过中国公共DNSIP",
            "locked": false,
            "domain": "",
            "ip": "223.5.5.5,223.6.6.6,2400:3200::1,2400:3200:baba::1,119.29.29.29,1.12.12.12,120.53.53.53,2402:4e00::,2402:4e00:1::,180.76.76.76,2400:da00::6666,114.114.114.114,114.114.115.115,114.114.114.119,114.114.115.119,114.114.114.110,114.114.115.110,180.184.1.1,180.184.2.2,101.226.4.6,218.30.118.6,123.125.81.6,140.207.198.6,1.2.4.8,210.2.4.8,52.80.66.66,117.50.22.22,2400:7fc0:849e:200::4,2404:c2c0:85d8:901::4,117.50.10.10,52.80.52.52,2400:7fc0:849e:200::8,2404:c2c0:85d8:901::8,117.50.60.30,52.80.60.30",
            "port": "",
            "protocol": "",
            "network": "",
            "outboundTag": "direct",
            "enabled": false
        },
        {
            "remarks": "绕过中国公共DNS域名",
            "locked": false,
            "domain": "domain:alidns.com,domain:doh.pub,domain:dot.pub,domain:360.cn,domain:onedns.net",
            "ip": "",
            "port": "",
            "protocol": "",
            "network": "",
            "outboundTag": "direct",
            "enabled": false
        },
        {
            "remarks": "绕过中国IP",
            "locked": false,
            "domain": "",
            "ip": "geoip:cn",
            "port": "",
            "protocol": "",
            "network": "",
            "outboundTag": "direct",
            "enabled": false
        },
        {
            "remarks": "绕过中国域名",
            "locked": false,
            "domain": "geosite:cn",
            "ip": "",
            "port": "",
            "protocol": "",
            "network": "",
            "outboundTag": "direct",
            "enabled": false
        }
];
let advSettings = {
    loglevel: "info",
    sniffing: true,
    routeOnly: false,
    // Xray routing.domainStrategy: "AsIs" | "IPIfNonMatch" | "IPOnDemand".
    // Any other value (missing, corrupted, or the removed "auto" saved by
    // older versions) is treated as "AsIs". Resolved in
    // convert_uri_to_xray_json().
    domainStrategy: "AsIs",
    enableIPv6: false,
    // Network tab, sub-option of enableIPv6. true: service.sh adds a
    // fc00:7872:6179::xxxx:xxxx/128 address to the active interface so apps think IPv6
    // works even when the physical network is IPv4-only. Read by service.sh
    // (setting_is_true enableIPv6ULA); ignored while enableIPv6 is off.
    enableIPv6ULA: false,
    // Xray dns.queryStrategy: UseIP | UseIPv4 | UseIPv6 | UseSystem, and
    // UseIP/UseIPv4/UseIPv6 "+DNS64" (AAAA synthesized in 64:ff9b:1::/96, Xray fork).
    // Replaces the old boolean `preferIpv6` (true -> UseIPv6, false -> UseIPv4);
    // see resolveDnsQueryStrategy() in helper.js for the migration.
    queryStrategy: "UseIPv4",
    networkMode: 0,
    allowTether: true,
    rootEngine: "tun",
    bpfToken: "",
    // Network tab, "Share proxy via Shizuku" (non-root only). Read by the app (NonRootEnv.settings).
    shizukuShareWifi: true,
    shizukuShareUsb: false,
    shizukuShareAuto: false,
    // Network tab, "Bypass VpnService". true (default): traffic headed to other
    // apps' VPN tunnels (tun0, tun1, ... = VPN_IFACE_PATTERN) skips Xray, so
    // VpnService handles the packet first and only its own outgoing traffic
    // reaches Xray. Implemented by adding VPN_IFACE_PATTERN to the bypass
    // interface list (see applyBypassIfaceForm in main.js).
    bypassVpnService: true,
    // Network tab, "Upstream network interface". The interface Xray's own
    // egress is pinned to (uid 9999 -> that interface's table, see iface.c apply_uid_rule).
    // "auto" (default) = always pinned to the physical network Android reports
    // and re-pinned on every handover; anything else is an interface name such
    // as wlan0 or rmnet_data0. If the named interface is not up, the service
    // falls back to auto. Read by the native service (settings upstreamIface).
    upstreamIface: "auto",
    // Network tab, "Bypass LAN". Space-separated CIDRs the user UNticked, i.e.
    // the LAN/private/special-use ranges that are sent into Xray instead of
    // skipping it. "" (default) = every range in LAN_BYPASS_CIDRS is bypassed.
    // Loopback can never be listed. Read by service.sh (query_settings
    // lanProxyCidrs). Replaces the old boolean `includeLan`; see
    // migrateLanBypassSetting() in main.js.
    lanProxyCidrs: "",
    // Exclude Apps tab. excludeApps: master switch (apps in EXCLUDE_LIST_FILE
    // bypass Xray; read by service.sh via setting_is_true excludeApps).
    // excludeAutoApply: UI-only - restart the engine automatically after each
    // change to the list instead of waiting for the Apply button.
    excludeApps: false,
    excludeMode: "blacklist",   // "whitelist": only the listed apps (and uid < 10000) are proxied
    excludeAutoApply: false,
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
    // Traffic Settings > "Expose SOCKS5 port to LAN". When on, Xray gets one
    // extra `socks` inbound (tag socks-in) listening on 0.0.0.0 and :: at
    // exposeSocksPort (1024-65535), so other devices on the LAN / hotspot can
    // use this phone as a SOCKS5 proxy. exposeSocksAuth adds username/password
    // authentication (exposeSocksUser / exposeSocksPass). Built into the
    // config by buildExposedSocksInbounds() in helper.js.
    exposeSocks: false,
    exposeSocksPort: 10808,
    exposeSocksAuth: false,
    exposeSocksUser: "",
    exposeSocksPass: "",
    dnsViaProxy: true,
    // Hijack DNS (Traffic Settings). When true, port-53 traffic from tun-in /
    // socks-test-in is routed to a `dns` outbound (tag dns-out) so Xray's own
    // DNS module answers it, instead of forwarding the raw packets to
    // proxy/direct. Xray's upstream DNS queries then follow dnsViaProxy.
    // Default ON (prevents DNS leaks); settings saved without a value are treated as on.
    hijackDns: true,
    // Xray dns.* engine options (Traffic Settings > DNS Engine Options).
    // Built into the config by buildDnsEngineOptions() in helper.js.
    dnsDisableCache: false,
    dnsServeStale: false,
    dnsServeExpiredTTL: 0,
    dnsDisableFallback: false,
    dnsDisableFallbackIfMatch: false,
    dnsParallelQuery: false,
    dnsUseSystemHosts: false,
    // Resolve the outbound server's domain with the device's DNS only: the outbound DNS servers become just
    // `localdns` (see _buildOutboundDnsServers() in helper.js), nothing is pinned in dns.hosts. Default ON.
    dnsSystemResolveOutbound: true,
    // DNS used for that lookup: comma-separated IPs; the word "localdns" stands for the device's own
    // resolver (ksu.getSystemDnsServers). Default: localdns.
    dnsOutboundDomain: "localdns, https://one.one.one.one/dns-query, https://dns.google/dns-query",
    localDns: false,
    fakeDnsLocal: false,
    // Professional mode: when true, config.json is taken verbatim from
    // CONFIG_JSON instead of being generated from the selected node.
    proMode: false,
    // Built-in DNS server set: "auto" (by country) | "global" | "chinese" | "russian" | "iranian" | "custom" (DNS_PRESETS in helper.js).
    // The four DNS lists below are only used with "custom".
    dnsPreset: "auto",
    // Comma-separated list; defaults to every LEGACY_DNS entry (helper.js).
    foreignDns: DEFAULT_FOREIGN_DNS,
    directDns: "quic+local://223.5.5.5",
    directDnsDomains: DEFAULT_DIRECT_DNS_DOMAINS,
    // Custom DNS hosts. Stored verbatim as the user typed it (JSON object or
    // /etc/hosts-style text) so the textarea round-trips exactly; parsing
    // and merging with DEFAULT_DNS_HOSTS happens at config-generation time
    // in buildDnsHosts() (helper.js).
    customHosts: "",
    // Policy groups -> routing.balancers (see main.js). Not part of the
    // routing-rule defaults, so "reset rules" leaves them alone.
    policyGroups: [],
    // null = no rules yet: built from the country preset on load. [] = the user has no rules; keep it empty.
    routingRules: null
};
// Ranges listed in the Network tab's "Bypass LAN" section. Must mirror
// LAN_BYPASS_V4 / LAN_BYPASS_V6 in service.sh (that file is what actually
// builds the rules; a CIDR missing here simply cannot be unticked in the UI).
// Loopback (127.0.0.0/8, ::1/128) is deliberately NOT listed: it is always
// bypassed (LAN_ALWAYS_SKIP_* in service.sh) and cannot be switched off.
// All ULA space is the single range fc00::/7.
const LAN_BYPASS_CIDRS = [
    { cidr: "10.0.0.0/8",          v: 4, name: "Private (RFC 1918)" },
    { cidr: "100.64.0.0/10",       v: 4, name: "Carrier-grade NAT (RFC 6598)" },
    { cidr: "169.254.0.0/16",      v: 4, name: "Link-local" },
    { cidr: "172.16.0.0/12",       v: 4, name: "Private (RFC 1918)" },
    { cidr: "192.0.0.0/24",        v: 4, name: "IETF protocol assignments" },
    { cidr: "192.0.2.0/24",        v: 4, name: "Documentation (TEST-NET-1)" },
    { cidr: "192.88.99.0/24",      v: 4, name: "6to4 relay anycast (deprecated)" },
    { cidr: "192.168.0.0/16",      v: 4, name: "Private (RFC 1918)" },
    { cidr: "198.51.100.0/24",     v: 4, name: "Documentation (TEST-NET-2)" },
    { cidr: "203.0.113.0/24",      v: 4, name: "Documentation (TEST-NET-3)" },
    { cidr: "224.0.0.0/4",         v: 4, name: "Multicast" },
    { cidr: "240.0.0.0/4",         v: 4, name: "Reserved (Class E)" },
    { cidr: "255.255.255.255/32",  v: 4, name: "Limited broadcast" },
    { cidr: "::ffff:0:0/96",       v: 6, name: "IPv4-mapped" },
    { cidr: "64:ff9b::/96",        v: 6, name: "NAT64 well-known prefix" },
    { cidr: "100::/64",            v: 6, name: "Discard-only" },
    { cidr: "2001::/32",           v: 6, name: "Teredo" },
    { cidr: "2001:10::/28",        v: 6, name: "ORCHID (deprecated)" },
    { cidr: "2001:20::/28",        v: 6, name: "ORCHIDv2" },
    { cidr: "2001:db8::/32",       v: 6, name: "Documentation" },
    { cidr: "2002::/16",           v: 6, name: "6to4" },
    { cidr: "fc00::/7",            v: 6, name: "Unique local (ULA)" },
    { cidr: "fe80::/10",           v: 6, name: "Link-local" },
    { cidr: "ff00::/8",            v: 6, name: "Multicast" }
];

// Settings owned by the Traffic Settings tab — what its "Reset to defaults"
// button restores. Network-tab switches (apply-on mode, IPv6, tether, LAN,
// bypass interfaces), Exclude Apps, routing rules / domainStrategy, custom hosts,
// professional mode and the UI language are deliberately not listed.
const TRAFFIC_SETTING_KEYS = [
    "loglevel", "sniffing", "routeOnly", "queryStrategy",
    "dnsViaProxy", "hijackDns",
    "mux", "mux_connections",
    "fragment", "fragment_packets", "fragment_length", "fragment_interval", "fragment_maxsplit", "auto_spoof_sni",
    "tcpFastOpen",
    "mtu",
    "exposeSocks", "exposeSocksPort", "exposeSocksAuth", "exposeSocksUser", "exposeSocksPass",
    "localDns", "fakeDnsLocal", "dnsPreset", "foreignDns", "directDns", "directDnsDomains",
    "dnsDisableCache", "dnsServeStale", "dnsServeExpiredTTL",
    "dnsDisableFallback", "dnsDisableFallbackIfMatch",
    "dnsParallelQuery", "dnsUseSystemHosts"
];
// Everything the "DNS Configuration" group (Traffic tab) owns. While that group's switch (localDns) is off,
// these keys are not read from advSettings: dnsSetting() / dnsSettingsFor() give the defaults instead, and the
// saved values stay untouched for when the switch is turned on again.
const DNS_SETTING_KEYS = [
    "localDns", "dnsViaProxy", "hijackDns", "fakeDnsLocal",
    "dnsPreset", "foreignDns", "directDns", "directDnsDomains",
    "dnsOutboundDomain", "dnsSystemResolveOutbound",
    "dnsDisableCache", "dnsServeStale", "dnsServeExpiredTTL",
    "dnsDisableFallback", "dnsDisableFallbackIfMatch",
    "dnsParallelQuery", "dnsUseSystemHosts"
];
// Snapshot taken here, before any saved settings are loaded over advSettings,
// so the defaults live in one place (the advSettings literal above).
const DNS_SETTINGS_DEFAULTS = Object.freeze(
    Object.fromEntries(DNS_SETTING_KEYS.map(k => [k, advSettings[k]]))
);
// Routing presets: "auto" | "global" | "china" | "russia" | "iran", all derived from the built-in list.
function buildRoutingPreset(name, timeZone) {
    if (name === "auto") name = { cn: "china", ru: "russia", ir: "iran" }[detectCountry(timeZone)] || "global";
    const rules = JSON.parse(JSON.stringify(BASE_ROUTING_RULES));
    const isChina = r => r.remarks.startsWith("绕过中国");
    if (name === "china") {
        rules.forEach(r => { if (isChina(r)) r.enabled = true; });
        return rules;
    }
    const base = rules.filter(r => !isChina(r));
    const udp443 = base.findIndex(r => r.port === "443" && r.network === "udp");
    const local = {
        russia: ["Russia", "geosite:category-ru", "geoip:ru"],
        iran: ["Iran", "geosite:category-ir", "geoip:ir"]
    }[name];
    if (!local) {   // global: bypass private addresses only, and leave UDP 443 open
        base[udp443].enabled = false;
        return base;
    }
    const rule = (remarks, domain, ip) =>
        ({ remarks, locked: false, domain, ip, port: "", protocol: "", network: "", outboundTag: "direct", enabled: true });
    base.splice(udp443 + 1, 0,
        rule("Bypass " + local[0] + " domains", local[1], ""),
        rule("Bypass " + local[0] + " IP", "", local[2]));
    return base;
}
const TRAFFIC_SETTINGS_DEFAULTS = Object.freeze(
    Object.fromEntries(TRAFFIC_SETTING_KEYS.map(k => [k, advSettings[k]]))
);

// Starting point offered by the "Load template" button in professional mode.
// Mirrors the skeleton convert_uri_to_xray_json() produces, so a user can
// edit rather than invent: the tun-in
// inbound bound to xraytun0, and the socks-test-in inbound the latency/IP
// test buttons dial into.
const customConfigTemplate = () => `{
  "log": {
    "loglevel": "warning"
  },
  "dns": {
    "servers": ["1.1.1.1", "8.8.8.8"],
    "queryStrategy": "UseIPv4"
  },
  "inbounds": [
    {
      "tag": "socks-test-in",
      "port": ${SOCKS_TEST_PORT},
      "listen": "${SOCKS_TEST_ADDR}",
      "protocol": "socks",
      "settings": { "auth": "noauth", "udp": true },
      "sniffing": { "enabled": true, "destOverride": ["http", "tls", "quic"], "routeOnly": false }
    },
    {
      "tag": "tun-in",
      "protocol": "tun",
      "settings": { "name": "xraytun0", "mtu": 1350 },
      "sniffing": { "enabled": true, "destOverride": ["http", "tls", "quic"], "routeOnly": false }
    }
  ],
  "outbounds": [
    {
      "tag": "proxy",
      "protocol": "vless",
      "settings": {
        "vnext": [
          {
            "address": "example.com",
            "port": 443,
            "users": [
              { "id": "00000000-0000-0000-0000-000000000000", "encryption": "none", "flow": "" }
            ]
          }
        ]
      },
      "streamSettings": {
        "network": "tcp",
        "security": "tls",
        "tlsSettings": { "serverName": "example.com" },
        "sockopt": { "domainStrategy": "UseIP", "happyEyeballs": { "interleave": 2, "maxConcurrentTry": 4, "tryDelayMs": 250 } }
      }
    },
    {
      "tag": "direct",
      "protocol": "freedom",
      "streamSettings": {
        "sockopt": { "domainStrategy": "UseIP", "happyEyeballs": { "interleave": 2, "maxConcurrentTry": 4, "tryDelayMs": 250 } }
      }
    },
    {
      "tag": "block",
      "protocol": "freedom",
      "settings": { "firewall": [{ "action": "block", "delay": 0, "logLevel": "none", "reply": { "type": "http" } }] }
    },
    {
      "tag": "drop",
      "protocol": "freedom",
      "settings": { "firewall": [{ "action": "block", "delay": 0, "logLevel": "none" }] }
    }
  ],
  "routing": {
    "domainStrategy": "IPIfNonMatch",
    "rules": [
      { "type": "field", "port": 53, "outboundTag": "direct" },
      { "type": "field", "ip": ["geoip:private"], "domain": ["geosite:private"], "outboundTag": "direct" },
      { "type": "field", "inboundTag": ["socks-test-in", "tun-in"], "network": "tcp,udp", "outboundTag": "proxy" }
    ]
  }
}`;

// Built-in pseudo-node pinned at the top of the node list. Selecting it means
// "run xray-core as a pure router": the `proxy` outbound is a freedom outbound
// just like `direct`, so every routing rule still applies but nothing is
// tunnelled — traffic leaves on the underlying network either way.
// It is represented by activeConfig === null, i.e. the absence of a selected
// node, so nothing new is written to ACTIVE_FILE and service.sh keeps seeing
// the file layout it already knows.
const DIRECT_NODE_URI = "freedom://direct";

const DNS_QUERY_STRATEGIES = ["UseIP", "UseIPv4", "UseIPv6", "UseSystem", "UseIP+DNS64", "UseIPv4+DNS64", "UseIPv6+DNS64"];
const DNS_QUERY_STRATEGY_HINT_KEYS = {
    UseIP: 'hint_qs_useip',
    UseIPv4: 'hint_qs_useipv4',
    UseIPv6: 'hint_qs_useipv6',
    UseSystem: 'hint_qs_usesystem',
    'UseIP+DNS64': 'hint_qs_useip_dns64',
    'UseIPv4+DNS64': 'hint_qs_useipv4_dns64',
    'UseIPv6+DNS64': 'hint_qs_useipv6_dns64'
};

let currentLang = 'en';
let currentEditingCategory = null;
let currentEditingNodeId = null;
let currentEditingProtocol = null;
let categoryExpandedState = {};

// Routing Settings tab
let currentEditingRuleIndex = null;
// Debounce timer for saving after rules are reordered (moveRoutingRule).
let _routingPersistTimer = null;

// Logging
let _logAutoRefreshTimer = null;
let _logTailEnabled = true;
let _logWrapEnabled = false;
let _logFontSize = 12;
let _logCurrentFilter = 'all';
let _logLastLineCount = 0;
let _logAllLines = [];
let _logLineBase = 0; // lines already scrolled off the top of the window (keeps line numbers absolute)

// Network latency monitor.
// Poll cadence matches the backend probe interval (service.sh
// LATENCY_INTERVAL) — there is nothing new to read between probes, so a
// faster poll was pure wakeup cost.
const LATENCY_MAX_SAMPLES = 60;
const LATENCY_POLL_MS = 2000;
let _latencyPollTimer = null;
let _latencySamples = [];

// Mobile IP Hunter
let _ipHunterSaveTimer = null;

// Custom Hosts tab.
// `hostsEntries` is the whole file, parsed once into
// [{ domain, ips: [...] }, ...] (see parseHostsEntries in helper.js) and
// kept in memory — re-derived from `hostsFileText` on load and rewritten
// in place on every add/edit/delete, never re-read from disk mid-session.
// `_hostsFilteredEntries` is that array filtered by the current search
// query; the visible list pages through it entirely in JS (instant, no
// shell round-trip), only ever appending the current page's ~40 rows to
// the DOM as the user scrolls.
const HOSTS_PAGE_SIZE = 40;
// Raw text cache, used only by buildDnsHosts() (helper.js) to generate
// dns.hosts synchronously at config-build time.
let hostsFileText = "";
let hostsEntries = [];
let _hostsFilteredEntries = [];
let _hostsSearchQuery = "";
let _hostsSearchTimer = null;
let _hostsLoadedCount = 0;
let _hostsListEndReached = false;
// null = "add" mode; otherwise the normalized domain currently being edited.
let currentEditingHostDomain = null;

// About tab (see initAboutTab in main.js).
// A link whose URL is empty is hidden, so SUPPORT_TELEGRAM_URL can stay ""
// until the support group link is filled in (e.g. "https://t.me/yourgroup").
const ABOUT_AUTHOR_GITHUB = "vincentng295";
const ABOUT_REPO_URL = "https://github.com/vincentng295/Magic_V2Ray";
const ABOUT_WEBSITE_URL = "https://magicv2ray.duckdns.org/";
const SUPPORT_TELEGRAM_URL = "";
// Donations (About tab). The donor list is a JSON object maintained in the website repository:
// { "name": "amount" } or { "name": { "donated": "amount", "link": "https://…" } }.
const DONATE_PAYPAL_URL = "https://paypal.me/huskydg";
const DONATE_BANK = { bank: "BIDV", account: "6110710542", holder: "NGUYEN HOANG THE VI" };
const DONATION_LIST_URL = "https://github.com/vincentng295/magic-v2ray-site/raw/refs/heads/main/donation.json";
const ABOUT_LINKS = {
    author: `https://github.com/${ABOUT_AUTHOR_GITHUB}`,
    telegram: SUPPORT_TELEGRAM_URL,
    repo: ABOUT_REPO_URL,
    releases: `${ABOUT_REPO_URL}/releases/latest`,
    issues: `${ABOUT_REPO_URL}/issues`,
    website: ABOUT_WEBSITE_URL,
    paypal: DONATE_PAYPAL_URL,
    xray: "https://github.com/XTLS/Xray-core",
    openxtun: "https://github.com/vincentng295/openxtun",
    curl: "https://github.com/vvb2060/curl-android",
    bpf2socks: "https://github.com/Asterisk4Magisk/bpf2socks"
};
