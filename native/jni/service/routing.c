/* Routing rules (service.sh section 7): policy routing via netlink, firewall
 * via the native xtables engine. Semantics mirror the shell script rule for
 * rule; the only structural change is that every table's edits are committed
 * in ONE kernel call instead of one fork+exec per rule. */
#include <ifaddrs.h>
#include <pthread.h>
#include "service.h"
#include "ipt.h"
#include "netlink.h"
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <linux/fib_rules.h>
#include <net/if.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define SPEC IPT_SPEC
#define NOP(x) ((void)(x))

/* The Magic V2Ray app itself may reach the proxy inbound (TUN_ADDR:TUN_PORT) that every other app is
 * rejected from (its mini browser goes through socks5h://TUN_ADDR:TUN_PORT). The ACCEPT is inserted
 * above the REJECT in filter/OUTPUT; the uid it was installed for is remembered so the rule can always
 * be removed, even if the app came back under another uid meanwhile. */
static void commit(ipt_tx *t, const char *what);
static long g_allowed_uid = -1;
static pthread_mutex_t g_allow_mu = PTHREAD_MUTEX_INITIALIZER;
#define PROXY_ALLOW_SPEC(uid) SPEC(.proto = IPPROTO_TCP, .dport_lo = TUN_PORT, .dst = TUN_ADDR, .owner = true, \
    .uid_lo = (uint32_t)(uid), .uid_hi = (uint32_t)(uid), .target = MVT_ACCEPT)

/* t: the open filter/OUTPUT transaction, or NULL to run our own. Caller holds g_allow_mu. */
static void proxy_allow_locked(ipt_tx *t, long uid)
{
    if (uid == g_allowed_uid) return;
    bool own = !t;
    if (own && !(t = ipt_tx_begin(AF_INET, "filter"))) return;
    if (g_allowed_uid >= 0) NOP(ipt_delete(t, "OUTPUT", &PROXY_ALLOW_SPEC(g_allowed_uid)));
    if (uid >= 0) NOP(ipt_insert(t, "OUTPUT", 1, &PROXY_ALLOW_SPEC(uid)));
    if (own) commit(t, "v4 filter proxy allow");
    g_allowed_uid = uid;
}

/* Re-reads the app's uid and re-pins its access rule (called by the apps monitor). remove=true drops it. */
void proxy_allow_self(bool remove)
{
    long uid = remove ? -1 : self_app_uid(15);
    if (!remove && uid < 0) { log_msg("proxy access: could not read uid of the app"); return; }
    pthread_mutex_lock(&g_allow_mu);
    if (uid != g_allowed_uid) log_msg("proxy access: app uid %ld %s", remove ? g_allowed_uid : uid, remove ? "removed" : "allowed");
    proxy_allow_locked(NULL, uid);
    pthread_mutex_unlock(&g_allow_mu);
}

/* ------------------------------------------------------------------ data */

/* Single source of truth for "LAN bypass" (see the long comment in service.sh). */
static const char *LAN_V4[] = { "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
    "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
    "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", "255.255.255.255/32", NULL };
static const char *LAN_V6[] = { "::1/128", "::ffff:0:0/96", "64:ff9b::/96", "100::/64", "2001::/32",
    "2001:10::/28", "2001:20::/28", "2001:db8::/32", "2002::/16", "fc00::/7", "fe80::/10", "ff00::/8", NULL };
#define ALWAYS_V4 "127.0.0.0/8"      /* xray's own inbounds live here: never removable */
#define ALWAYS_V6 "::1/128"

static const struct { uint32_t lo, hi; } UID_LIST[] = { { 0, 2147483647u } };
/* never sent into the tun: 1001 (radio). xray itself (MV_XRAY_UID) is RETURNed at the very head of XRAY_MARK
 * (XRAY_SELF), before the DNS capture, because it is what makes xray bypass the tun (there is no fwmark). */
static const uint32_t UID_EXCLUDE[] = { 1001 };
#define XRAY_SELF SPEC(.owner = true, .uid_lo = MV_XRAY_UID, .uid_hi = MV_XRAY_UID, .target = MVT_RETURN)
/* fallback for kernels < 4.3 without ambient capabilities: xray then keeps uid 0 and only its (unique) gid tells it apart */
#define XRAY_SELF_GID SPEC(.gid_owner = true, .gid_lo = MV_XRAY_BPF_GID, .gid_hi = MV_XRAY_BPF_GID, .target = MVT_RETURN)
/* apps start at 10000 (AID_APP_START). MV_XRAY_UID (9999) is just below that range, so the REJECT of hide_rules()
 * never matches xray (it must reach its own local ports) and needs no carve-out */
#define HIDE_UID_LO 10000u
_Static_assert(MV_XRAY_UID < HIDE_UID_LO, "xray's uid must stay outside the hidden range");
/* what the oldest builds used (>= 9999): removed too, so an upgrade without reboot leaves no stale REJECT */
#define LEGACY_HIDE_UID_LO 9999u
/* filter/OUTPUT -> XRAY_EXCLUDE_TUN (filled by exclude.c): excluded apps may not bind a socket to the tun */
#define TUN_BLOCK_CHAIN "XRAY_EXCLUDE_TUN"
#define TUN_BLOCK_HOOK  SPEC(.out_if = TUN_NAME, .target = MVT_JUMP, .jump_chain = TUN_BLOCK_CHAIN)
/* Universal cellular + 464xlat CLAT prefixes across Qualcomm, MediaTek, Exynos, Tensor, UNISOC, Kirin. */
static const char *MOBILE_IF[] = {
    "rmnet+", "r_rmnet+", "ccmni+", "ccemni+", "cc2mni+", "pdp+", "wwan+", "seth+", "usb_rmnet+",
    "v4-rmnet+", "v4-r_rmnet+", "v4-ccmni+", "v4-pdp+", "v4-wwan+", "v4-seth+"
};
#define N_MOBILE_IF ((int)(sizeof MOBILE_IF / sizeof *MOBILE_IF))

typedef struct {
    bool ipv6, tether;
    int mode;                               /* networkMode 0/1/2 */
    const char *skip4[32], *skip6[32];      /* LAN entries that stay bypassed */
    int n4, n6;
    char bypass[8][IFNAMSIZ]; int nb;
} cfg_t;

static bool in_words(const char *words, const char *w)
{
    size_t l = strlen(w);
    for (const char *p = words; (p = strstr(p, w)); p += l)
        if ((p == words || p[-1] == ' ') && (p[l] == 0 || p[l] == ' ')) return true;
    return false;
}

/* lan_skip_filter: everything except the UNticked entries; <always> stays. */
static int lan_skip(const char **all, const char *unticked, const char *always, const char **out)
{
    int n = 0;
    for (; *all; all++)
        if (!in_words(unticked, *all) || !strcmp(*all, always)) out[n++] = *all;
    return n;
}

static void load_cfg(cfg_t *c)
{
    char v[1024];
    memset(c, 0, sizeof *c);
    c->ipv6 = settings_is_true("enableIPv6");
    log_msg("IPv6 enabled: %s", c->ipv6 ? "true" : "false");
    settings_query("networkMode", v, sizeof v);
    c->mode = v[0] ? atoi(v) : 0;
    log_msg("Network mode: %d", c->mode);
    c->tether = settings_is_true("allowTether");
    log_msg("Allow tether from proxy: %s", c->tether ? "true" : "false");

    /* lanProxyCidrs = the UNticked CIDRs. Legacy: includeLan=true meant "only loopback skipped". */
    char unticked[1024] = "";
    if (settings_present("lanProxyCidrs")) settings_query("lanProxyCidrs", unticked, sizeof unticked);
    else if (settings_is_true("includeLan")) {
        for (const char **p = LAN_V4; *p; p++) { strncat(unticked, *p, sizeof unticked - strlen(unticked) - 2); strcat(unticked, " "); }
        for (const char **p = LAN_V6; *p; p++) { strncat(unticked, *p, sizeof unticked - strlen(unticked) - 2); strcat(unticked, " "); }
    }
    c->n4 = lan_skip(LAN_V4, unticked, ALWAYS_V4, c->skip4);
    c->n6 = lan_skip(LAN_V6, unticked, ALWAYS_V6, c->skip6);
    log_msg("Bypass LAN IPv4: %d entries, IPv6: %d entries", c->n4, c->n6);

    /* bypassIface: file exists => enabled; content = comma-separated names.
     * An override session's file wins; its content "-" means "no bypass interface" (the user's file
     * cannot be hidden any other way, and it must not be touched). */
    char bpath[300];
    const char *bfile = u_ov_path(bpath, sizeof bpath, "bypassIface.txt", BYPASS_IFACE_FILE);
    if (u_exists(bfile)) {
        char raw[256]; u_read(bfile, raw, sizeof raw); u_trim(raw);
        if (!strcmp(raw, "-")) raw[0] = 0;
        else if (!raw[0]) snprintf(raw, sizeof raw, "tailscale0,wt0");
        char *save = NULL;
        for (char *t = strtok_r(raw, ", \t\r\n", &save); t && c->nb < 8; t = strtok_r(NULL, ", \t\r\n", &save))
            if (strlen(t) < IFNAMSIZ) snprintf(c->bypass[c->nb++], IFNAMSIZ, "%s", t);
    }
    log_msg("Bypass interfaces: %d", c->nb);
}

/* ---------------------------------------------------------- small helpers */

static void sysctl_w(const char *path, const char *v) { u_write(path, v); }

static void enable_forward(bool ipv6)
{
    sysctl_w("/proc/sys/net/ipv4/ip_forward", "1");
    sysctl_w("/proc/sys/net/ipv6/conf/all/forwarding", ipv6 ? "1" : "0");
    sysctl_w("/proc/sys/net/ipv6/conf/default/forwarding", ipv6 ? "1" : "0");
}

/* "loose" rp_filter everywhere except lo/tun: fixes Samsung hotspot breakage. */
static void loosen_rp_filter(void)
{
    DIR *d = opendir("/proc/sys/net/ipv4/conf"); struct dirent *e; char p[300];
    sysctl_w("/proc/sys/net/ipv4/conf/all/rp_filter", "2");
    sysctl_w("/proc/sys/net/ipv4/conf/default/rp_filter", "2");
    if (!d) return;
    while ((e = readdir(d))) {
        if (e->d_name[0] == '.' || !strcmp(e->d_name, "lo") || !strcmp(e->d_name, TUN_NAME)) continue;
        snprintf(p, sizeof p, "/proc/sys/net/ipv4/conf/%s/rp_filter", e->d_name);
        sysctl_w(p, "2");
    }
    closedir(d);
}

/* Keeps table 100 non-empty so marked packets are dropped, not leaked, while
 * the tun is gone (reload, crash). */
void install_tun_blackhole(void)
{
    NOP(nl_route_blackhole(AF_INET, 100, 4000));
    NOP(nl_route_blackhole(AF_INET6, 100, 4000));
}

int configure_tun_iface(void)
{
    int retry;
    for (retry = 0; retry < 20; retry++) {
        if (if_nametoindex(TUN_NAME)) break;
        u_msleep(500);
    }
    if (retry == 20) { log_msg("error: %s did not appear after 20 retries, abort", TUN_NAME); return -1; }
    bool v6 = settings_is_true("enableIPv6");

    if (access("/proc/sys/net/ipv4/conf/" TUN_NAME "/rp_filter", F_OK) == 0)
        sysctl_w("/proc/sys/net/ipv4/conf/" TUN_NAME "/rp_filter", "0");
    /* openxtun only does TUNSETIFF: the MTU must be set here */
    {
        char mv[16]; int mtu = 1350;
        if (settings_query("mtu", mv, sizeof mv) && mv[0]) mtu = atoi(mv);
        if (mtu < 1280 || mtu > 9000) mtu = 1350;
        NOP(link_set_mtu(TUN_NAME, mtu));
    }
    struct in_addr a4; inet_pton(AF_INET, "198.18.0.1", &a4);
    NOP(nl_addr_add(AF_INET, TUN_NAME, &a4, 16, 0, false)); // 198.18.0.1/16
    NOP(link_set_up(TUN_NAME, true));
    NOP(nl_route_replace_dev(AF_INET, 100, TUN_NAME, NULL, 0));
    if (v6) {
        struct in6_addr a, b;
        inet_pton(AF_INET6, "fdfe:dcba:9876::1", &a);
        inet_pton(AF_INET6, "2001:db8:7872:6179::1", &b);        /* VirtualAP IPv6 routed mode */
        NOP(nl_addr_add(AF_INET6, TUN_NAME, &a, 64, 0, false)); // fdfe:dcba:9876::1/64
        NOP(nl_addr_add(AF_INET6, TUN_NAME, &b, 64, 0, false)); // 2001:db8:7872:6179::1/64
        NOP(nl_route_replace_dev(AF_INET6, 100, TUN_NAME, NULL, 0));
    }
    return 0;
}

/* "hide the proxy ports from ordinary apps": REJECT for uid >= HIDE_UID_LO. The uid ranges of older builds
 * ([9999, max] and [10000, max] minus the old xray uid 999909999) are deleted too, so an upgrade without reboot
 * leaves no stale REJECT. */
static const struct { uint32_t lo, hi; bool cur; } HIDE_RANGES[] = {
    { HIDE_UID_LO, 2147483647u, true },
    { HIDE_UID_LO, MV_XRAY_LEGACY_UID - 1u, false }, { MV_XRAY_LEGACY_UID + 1u, 2147483647u, false },
    { LEGACY_HIDE_UID_LO, 2147483647u, false } };
static void hide_rules(ipt_tx *t, bool add)
{
    for (size_t i = 0; i < sizeof HIDE_RANGES / sizeof *HIDE_RANGES; i++) {
        if (add && !HIDE_RANGES[i].cur) continue;
        for (int k = 0; k < 2; k++) {
            ipt_spec sp = SPEC(.proto = IPPROTO_TCP, .dport_lo = k ? PLAIN_POOL_PORT : TUN_PORT, .dst = k ? PLAIN_POOL_NET : TUN_ADDR,
                               .owner = true, .uid_lo = HIDE_RANGES[i].lo, .uid_hi = HIDE_RANGES[i].hi,
                               .target = MVT_REJECT, .reject_with = MVR_TCP_RESET);
            if (add) NOP(ipt_insert(t, "OUTPUT", 1, &sp)); else NOP(ipt_delete(t, "OUTPUT", &sp));
        }
    }
}

static void ip_rule(int fam, uint8_t action, uint32_t pref, int table, const char *iif,
                    const char *src, const char *dst, int suppress, uint32_t gt, bool mark, uint32_t markv)
{
    nl_rule r = NL_RULE(fam);
    uint8_t sb[16], db[16];
    r.action = action; r.pref = pref; r.table = table; r.iif = iif; r.suppress_plen = suppress;
    r.goto_pref = gt; r.has_mark = mark; r.mark = markv;
    if (mark && markv == PROXY_MARK) r.mask = PROXY_MARK;   /* match that bit only, keep netd's bits irrelevant */
    char tmp[64];
    for (int i = 0; i < 2; i++) {
        const char *s = i ? dst : src;
        if (!s) continue;
        snprintf(tmp, sizeof tmp, "%s", s);
        char *sl = strchr(tmp, '/'); int len = fam == AF_INET ? 32 : 128;
        if (sl) { *sl = 0; len = atoi(sl + 1); }
        if (inet_pton(fam, tmp, i ? db : sb) != 1) return;
        if (i) { r.dst = db; r.dst_len = len; } else { r.src = sb; r.src_len = len; }
    }
    int rc = nl_rule_add(&r);
    if (rc < 0 && rc != -EEXIST) LOGD("ip rule add pref %u failed: %s", pref, strerror(-rc));
}
#define RULE_TABLE(f, pref, tbl, ...) ip_rule(f, 0, pref, tbl, __VA_ARGS__)

static void rule_del(int fam, uint32_t pref, bool all)
{
    nl_rule r = NL_RULE(fam); r.pref = pref;
    if (all) nl_rule_del_all(&r); else NOP(nl_rule_del(&r));
}

/* mirrors forward(): ACCEPT anything entering/leaving the tun */
static void forward_rules(ipt_tx *t, bool add)
{
    ipt_spec in = SPEC(.in_if = TUN_NAME, .target = MVT_ACCEPT), out = SPEC(.out_if = TUN_NAME, .target = MVT_ACCEPT);
    if (add) { NOP(ipt_insert(t, "FORWARD", 1, &in)); NOP(ipt_insert(t, "FORWARD", 1, &out)); }
    else { NOP(ipt_delete(t, "FORWARD", &in)); NOP(ipt_delete(t, "FORWARD", &out)); }
}

/* ------------------------------------------------- remote WebUI (webui.c) bypass
 * The remote WebUI daemon runs as uid 0 and listens on a TCP port. Without this rule its replies are marked into
 * the tun by XRAY_MARK (uid 0 is proxied like any app), so the panel hangs as soon as the engine runs:
 *   XRAY_MARK          tcp sport <port> RETURN        (replies leave directly)
 * Requests need no rule: the local routing table wins over the fwmark rules for the device's own addresses, and a
 * `dport <port>` bypass would also send hotspot clients' traffic to remote servers on that port around the proxy. */
static ipt_tx *begin(int fam, const char *table);
static void commit(ipt_tx *t, const char *what);
static int g_web_port;                       /* port the IPv4 rules in the chains are for, 0 = none */
static int g_web_port6;                      /* same for the IPv6 chains (only built when IPv6 is enabled) */
static bool g_v6_rules;                      /* the IPv6 mangle chains exist */

static void web_rules(ipt_tx *t, int port, bool add)
{
    ipt_spec rep = SPEC(.proto = IPPROTO_TCP, .sport_lo = port, .target = MVT_RETURN);
    if (add) {
        if (ipt_check(t, "XRAY_MARK", &rep) != 0) NOP(ipt_insert(t, "XRAY_MARK", 1, &rep));
    } else {
        while (ipt_delete(t, "XRAY_MARK", &rep) == 0) {}
    }
}

/* Called under g_lock while the rules exist: moves the bypass to the port the WebUI listens on now. */
void webui_rules_sync(void)
{
    int port = webui_port();
    tproxy_webui_sync(port);
    ipt_tx *t;
    if (port != g_web_port) {
        t = begin(AF_INET, "mangle");
        if (!t) return;
        if (g_web_port) web_rules(t, g_web_port, false);
        if (port && ipt_check(t, "OUTPUT", &SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_MARK")) == 0) web_rules(t, port, true);
        commit(t, "webui bypass");
        g_web_port = port;
    }
    if (g_v6_rules && port != g_web_port6) {          /* the WebUI listens on :: too: same two rules in ip6tables */
        if ((t = begin(AF_INET6, "mangle"))) {
            if (g_web_port6) web_rules(t, g_web_port6, false);
            if (port && ipt_check(t, "OUTPUT", &SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_MARK")) == 0) web_rules(t, port, true);
            commit(t, "webui bypass v6");
            g_web_port6 = port;
        }
    }
}

/* ---------------------------------------------------------- XRAY_MARK build */

static void mark_uid(ipt_tx *t, const char *oif)
{
    for (size_t i = 0; i < sizeof UID_LIST / sizeof *UID_LIST; i++)
        NOP(ipt_append(t, "XRAY_MARK", &SPEC(.out_if = oif, .owner = true, .uid_lo = UID_LIST[i].lo,
                                             .uid_hi = UID_LIST[i].hi, .target = MVT_MARK, .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
}

/* Proxying chain, shared by IPv4 and IPv6-enabled (the shell duplicated it). */
static void build_xray_mark(ipt_tx *t, bool v6, const cfg_t *c)
{
    const char *always = v6 ? ALWAYS_V6 : ALWAYS_V4;
    const char *const *skip = v6 ? c->skip6 : c->skip4; int ns = v6 ? c->n6 : c->n4;
    NOP(ipt_new_chain(t, "XRAY_EXCLUDE_APP"));              /* make sure the jump target exists */
    NOP(ipt_new_chain(t, "XRAY_MARK"));
    NOP(ipt_append(t, "XRAY_MARK", &SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_EXCLUDE_APP")));
    NOP(ipt_append(t, "XRAY_MARK", &XRAY_SELF));      /* xray bypasses the tun by its uid: before the DNS capture */
    NOP(ipt_append(t, "XRAY_MARK", &XRAY_SELF_GID));  /* fallback for kernels < 4.3 without ambient capabilities */
    for (int i = 0; i < c->nb; i++) NOP(ipt_append(t, "XRAY_MARK", &SPEC(.out_if = c->bypass[i], .target = MVT_RETURN)));
    /* networkMode interface bypass BEFORE DNS capture so non-proxied networks keep their native DNS */
    if (c->mode == 1) {
        for (int i = 0; i < N_MOBILE_IF; i++) NOP(ipt_append(t, "XRAY_MARK", &SPEC(.out_if = MOBILE_IF[i], .target = MVT_RETURN)));
    }
    /* DNS capture: every local UDP/TCP 53 packet goes into the tun, except to loopback resolvers */
    static const int protos[2] = { IPPROTO_UDP, IPPROTO_TCP };
    for (int i = 0; i < 2; i++) {
        if (c->mode == 2) {
            for (int m = 0; m < N_MOBILE_IF; m++) {
                NOP(ipt_append(t, "XRAY_MARK", &SPEC(.out_if = MOBILE_IF[m], .proto = protos[i], .dport_lo = 53, .dst = always, .dst_inv = true, .target = MVT_MARK, .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
                NOP(ipt_append(t, "XRAY_MARK", &SPEC(.out_if = MOBILE_IF[m], .proto = protos[i], .dport_lo = 53, .dst = always, .dst_inv = true, .target = MVT_RETURN)));
            }
        } else {
            NOP(ipt_append(t, "XRAY_MARK", &SPEC(.proto = protos[i], .dport_lo = 53, .dst = always, .dst_inv = true, .target = MVT_MARK, .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
            NOP(ipt_append(t, "XRAY_MARK", &SPEC(.proto = protos[i], .dport_lo = 53, .dst = always, .dst_inv = true, .target = MVT_RETURN)));
        }
    }
    for (int i = 0; i < ns; i++) NOP(ipt_append(t, "XRAY_MARK", &SPEC(.dst = skip[i], .target = MVT_RETURN)));
    NOP(ipt_new_chain(t, UPSTREAM_CHAIN)); NOP(ipt_append(t, "XRAY_MARK", &SPEC(.target = MVT_JUMP, .jump_chain = UPSTREAM_CHAIN)));
    for (size_t i = 0; i < sizeof UID_EXCLUDE / sizeof *UID_EXCLUDE; i++)
        NOP(ipt_append(t, "XRAY_MARK", &SPEC(.owner = true, .uid_lo = UID_EXCLUDE[i], .uid_hi = UID_EXCLUDE[i], .target = MVT_RETURN)));
    if (c->mode == 1) {                  /* Wi-Fi/Ethernet only: mobile already returned above */
        mark_uid(t, NULL);
    } else if (c->mode == 2) {           /* mobile only: mark only there, everything else falls through */
        for (int i = 0; i < N_MOBILE_IF; i++) mark_uid(t, MOBILE_IF[i]);
        NOP(ipt_append(t, "XRAY_MARK", &SPEC(.target = MVT_RETURN)));
    } else mark_uid(t, NULL);
    NOP(ipt_append(t, "OUTPUT", &SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_MARK")));
}

/* IPv6 disabled: XRAY_MARK just drops local IPv6 (honouring networkMode), except uid 1001 (radio), as in IPv4. */
static void build_v6_block(ipt_tx *t, const cfg_t *c)
{
    NOP(ipt_new_chain(t, "XRAY_EXCLUDE_APP"));
    NOP(ipt_new_chain(t, "XRAY_MARK"));
    NOP(ipt_append(t, "XRAY_MARK", &SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_EXCLUDE_APP")));
    NOP(ipt_append(t, "XRAY_MARK", &XRAY_SELF));      /* xray bypasses the tun by its uid: before the DNS capture */
    NOP(ipt_append(t, "XRAY_MARK", &XRAY_SELF_GID));
    /* Same exemption as the IPv4 chain (build_xray_mark). The carrier's IMS bearer (VoLTE/SMS) is often IPv6-only, so
     * dropping the radio uid here can leave the phone unable to re-register IMS after its PDN is rebuilt. */
    for (size_t i = 0; i < sizeof UID_EXCLUDE / sizeof *UID_EXCLUDE; i++)
        NOP(ipt_append(t, "XRAY_MARK", &SPEC(.owner = true, .uid_lo = UID_EXCLUDE[i], .uid_hi = UID_EXCLUDE[i], .target = MVT_RETURN)));
    if (c->mode == 1) {
        for (int i = 0; i < N_MOBILE_IF; i++) NOP(ipt_append(t, "XRAY_MARK", &SPEC(.out_if = MOBILE_IF[i], .target = MVT_RETURN)));
        NOP(ipt_append(t, "XRAY_MARK", &SPEC(.target = MVT_DROP)));
    } else if (c->mode == 2) {
        for (int i = 0; i < N_MOBILE_IF; i++) NOP(ipt_append(t, "XRAY_MARK", &SPEC(.out_if = MOBILE_IF[i], .target = MVT_DROP)));
        NOP(ipt_append(t, "XRAY_MARK", &SPEC(.target = MVT_RETURN)));
    } else NOP(ipt_append(t, "XRAY_MARK", &SPEC(.target = MVT_DROP)));
    NOP(ipt_append(t, "OUTPUT", &SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_MARK")));
}

static ipt_tx *begin(int fam, const char *table)
{
    ipt_tx *t = ipt_tx_begin(fam, table);
    if (!t) {
        int e = errno; char d[2048] = "";
        log_msg("%s %s table unavailable (%s), skipping its rules", fam == AF_INET ? "iptables" : "ip6tables", table, strerror(e));
        if (e == EPROTO) { ipt_diagnose(fam, table, d, sizeof d); log_msg("  parse diagnosis: %s", d); }
    }
    return t;
}
static void commit(ipt_tx *t, const char *what)
{
    if (!t) return;
    int rc = ipt_tx_commit(t);
    if (rc < 0) log_msg("firewall: %s failed: %s", what, strerror(-rc));
    else LOGD("firewall: %s committed", what);
}

/* ============================================= upstream on-link prefixes === */
/* The upstream's own subnets (e.g. 10.108.17.96/27, 2001:ee0:294:157b::/64) are intranet: always bypassed, next to
 * the LAN list. They change with the network, so they live in their own mangle chain (XRAY_UPSTREAM, ACCEPT = leave
 * the table unmarked) and their own ip rules, refreshed by the interface monitor without rebuilding anything else. */
#define UP_MAX 8
static pthread_mutex_t g_up_mu = PTHREAD_MUTEX_INITIALIZER;
static bool g_up_on, g_up_tun, g_up_tether, g_up_v6;
static char g_up_cur[2][UP_MAX][INET6_ADDRSTRLEN + 5];
static int g_up_n[2];

static int upstream_prefixes(const char *ifn, int fam, char out[][INET6_ADDRSTRLEN + 5])
{
    struct ifaddrs *list, *a; int n = 0;
    if (!ifn || !*ifn || getifaddrs(&list)) return 0;
    for (a = list; a && n < UP_MAX; a = a->ifa_next) {
        if (!a->ifa_addr || !a->ifa_netmask || a->ifa_addr->sa_family != fam || strcmp(a->ifa_name, ifn)) continue;
        uint8_t ip[16], mask[16]; int len = fam == AF_INET ? 4 : 16, plen = 0;
        if (fam == AF_INET) {
            memcpy(ip, &((struct sockaddr_in *)a->ifa_addr)->sin_addr, 4);
            memcpy(mask, &((struct sockaddr_in *)a->ifa_netmask)->sin_addr, 4);
        } else {
            memcpy(ip, &((struct sockaddr_in6 *)a->ifa_addr)->sin6_addr, 16);
            memcpy(mask, &((struct sockaddr_in6 *)a->ifa_netmask)->sin6_addr, 16);
            if ((ip[0] & 0xe0) != 0x20) continue;          /* global unicast only: not fe80::, not the ULA decoy */
        }
        for (int i = 0; i < len; i++) { ip[i] &= mask[i]; plen += __builtin_popcount(mask[i]); }
        if (!plen) continue;
        char text[INET6_ADDRSTRLEN], p[INET6_ADDRSTRLEN + 5]; bool dup = false;
        if (!inet_ntop(fam, ip, text, sizeof text)) continue;
        snprintf(p, sizeof p, "%s/%d", text, plen);
        for (int i = 0; i < n; i++) if (!strcmp(out[i], p)) dup = true;
        if (!dup) strcpy(out[n++], p);
    }
    freeifaddrs(list);
    return n;
}

/* 5026: to <prefix> lookup main (own pref, apart from the LAN list at 5025); 5031: from <prefix> lookup 100.
 * Rules are added and deleted by their exact prefix. */
static void upstream_rule(int fam, const char *prefix, bool from, bool add)
{
    nl_rule r = NL_RULE(fam);
    uint8_t ip[16]; char tmp[INET6_ADDRSTRLEN + 5];
    snprintf(tmp, sizeof tmp, "%s", prefix);
    char *sl = strchr(tmp, '/');
    if (!sl) return;
    *sl = 0;
    if (inet_pton(fam, tmp, ip) != 1) return;
    r.pref = from ? 5031 : 5026;
    r.table = from ? 100 : RT_TABLE_MAIN;
    r.suppress_plen = -1;
    if (from) { r.src = ip; r.src_len = atoi(sl + 1); }
    else { r.dst = ip; r.dst_len = atoi(sl + 1); }
    int rc = add ? nl_rule_add(&r) : nl_rule_del(&r);
    if (add && rc < 0 && rc != -EEXIST) log_msg("upstream bypass: ip rule %u failed: %s", r.pref, strerror(-rc));
}

static void upstream_rules(int fam, int k, bool add)
{
    for (int i = 0; i < g_up_n[k]; i++) {
        upstream_rule(fam, g_up_cur[k][i], false, add);
        if (g_up_tether) upstream_rule(fam, g_up_cur[k][i], true, add);
    }
}

static void upstream_apply_locked(const char *ifn, bool force)
{
    for (int k = 0; k < 2; k++) {
        int fam = k ? AF_INET6 : AF_INET;
        if (k && !g_up_v6) continue;
        char now[UP_MAX][INET6_ADDRSTRLEN + 5];
        int n = upstream_prefixes(ifn, fam, now);
        bool same = n == g_up_n[k];
        for (int i = 0; same && i < n; i++) same = !strcmp(now[i], g_up_cur[k][i]);
        if (same && !force) continue;

        ipt_tx *t = begin(fam, "mangle");
        if (!t) continue;
        NOP(ipt_new_chain(t, UPSTREAM_CHAIN));
        NOP(ipt_flush_chain(t, UPSTREAM_CHAIN));
        for (int i = 0; i < n; i++) NOP(ipt_append(t, UPSTREAM_CHAIN, &SPEC(.dst = now[i], .target = MVT_ACCEPT)));
        commit(t, "upstream bypass");

        if (g_up_tun) upstream_rules(fam, k, false);      /* the previous prefixes */
        g_up_n[k] = n;
        for (int i = 0; i < n; i++) { strcpy(g_up_cur[k][i], now[i]); log_msg("upstream bypass: %s (%s)", now[i], ifn); }
        if (g_up_tun) upstream_rules(fam, k, true);
    }
}

void upstream_bypass_sync(const char *ifn)
{
    pthread_mutex_lock(&g_up_mu);
    if (g_up_on) upstream_apply_locked(ifn, false);
    pthread_mutex_unlock(&g_up_mu);
}

static void upstream_bypass_clear(void)
{
    pthread_mutex_lock(&g_up_mu);
    g_up_on = false;
    for (int k = 0; k < 2; k++) {
        int fam = k ? AF_INET6 : AF_INET;
        if (g_up_tun) upstream_rules(fam, k, false);
        ipt_tx *t = ipt_tx_begin(fam, "mangle");
        if (t) {
            NOP(ipt_flush_chain(t, UPSTREAM_CHAIN));
            NOP(ipt_delete_chain(t, UPSTREAM_CHAIN));
            commit(t, "upstream bypass clear");
        }
        g_up_n[k] = 0;
    }
    pthread_mutex_unlock(&g_up_mu);
}

/* ================================================================ apply === */

static void drop_chain(ipt_tx *t, const char *hook, const char *chain);

/* ===================================================== fake ICMP echo === */
/* bpf2socks carries TCP/UDP only, so echo requests are answered on the device itself.
 * IPv4: nat DNAT/REDIRECT (a local route in a private table does NOT work: icmp_reply()
 * refuses to send from an address that is not in the local table).
 * IPv6: no nat needed - mark the request and route it to `local default dev lo`. */
#define ICMP_CHAIN    "XRAY_FAKE_ICMP"
#define ICMP_HS_CHAIN "XRAY_FAKE_ICMP_HS"
#define ICMP_TABLE    909999
#define ICMP_PREF     900
#define ICMP_MARK     0x20000000u
#define ECHO_V4       8
#define ECHO_V6       128

static void icmp_hook(ipt_tx *t, const char *hook, const char *chain)
{
    ipt_spec j = SPEC(.target = MVT_JUMP, .jump_chain = chain);
    while (ipt_delete(t, hook, &j) == 0) {}
    NOP(ipt_insert(t, hook, 1, &j));
}

static void icmp_chain(ipt_tx *t, const char *chain)
{
    NOP(ipt_new_chain(t, chain));
    NOP(ipt_flush_chain(t, chain));
}

/* what must keep reaching the real network */
static void icmp_returns(ipt_tx *t, const char *const *ifaces, int n, const char *const *skip, int ns)
{
    const uint32_t uids[] = { MV_XRAY_UID, 0, 1001 };
    for (int i = 0; i < 3; i++)
        NOP(ipt_append(t, ICMP_CHAIN, &SPEC(.owner = true, .uid_lo = uids[i], .uid_hi = uids[i], .target = MVT_RETURN)));
    NOP(ipt_append(t, ICMP_CHAIN, &SPEC(.out_if = "lo", .target = MVT_RETURN)));
    for (int i = 0; i < n; i++) NOP(ipt_append(t, ICMP_CHAIN, &SPEC(.out_if = ifaces[i], .target = MVT_RETURN)));
    for (int i = 0; i < ns; i++) NOP(ipt_append(t, ICMP_CHAIN, &SPEC(.dst = skip[i], .target = MVT_RETURN)));
}

static void fake_icmp_apply(const cfg_t *c, const char *const *ifaces, int n, const char *const *skip6, int n6,
                            const char *const *hs, int n_hs)
{
    const char *skip4[32]; int n4 = 0;
    for (int i = 0; i < c->n4 && n4 < 32; i++) skip4[n4++] = c->skip4[i];

    ipt_tx *t = begin(AF_INET, "nat");
    if (t) {
        icmp_chain(t, ICMP_CHAIN);
        icmp_returns(t, ifaces, n, skip4, n4);
        NOP(ipt_append(t, ICMP_CHAIN, &SPEC(.proto = IPPROTO_ICMP, .icmp = true, .icmp_type = ECHO_V4, .target = MVT_DNAT, .dnat_to = "127.0.0.1")));
        icmp_hook(t, "OUTPUT", ICMP_CHAIN);
        /* hotspot: DNAT to loopback would be a martian here, REDIRECT uses the interface's own address */
        icmp_chain(t, ICMP_HS_CHAIN);
        for (int i = 0; i < n4; i++) NOP(ipt_append(t, ICMP_HS_CHAIN, &SPEC(.dst = skip4[i], .target = MVT_RETURN)));
        for (int i = 0; i < n_hs; i++)
            NOP(ipt_append(t, ICMP_HS_CHAIN, &SPEC(.in_if = hs[i], .proto = IPPROTO_ICMP, .icmp = true, .icmp_type = ECHO_V4, .target = MVT_REDIRECT)));
        icmp_hook(t, "PREROUTING", ICMP_HS_CHAIN);
        commit(t, "v4 nat (fake icmp)");
    }

    if (!c->ipv6) {                              /* IPv6 off: drop, so ping6 does not show the real address */
        if ((t = begin(AF_INET6, "filter"))) {
            icmp_chain(t, ICMP_CHAIN);
            icmp_returns(t, ifaces, n, skip6, n6);
            NOP(ipt_append(t, ICMP_CHAIN, &SPEC(.proto = IPPROTO_ICMPV6, .icmp = true, .icmp_type = ECHO_V6, .target = MVT_DROP)));
            icmp_hook(t, "OUTPUT", ICMP_CHAIN);
            commit(t, "v6 filter (icmp)");
        }
        return;
    }
    if (nl_route_add_local_default(AF_INET6, ICMP_TABLE) < 0) { log_msg("fake icmp: no IPv6 local route"); return; }
    nl_rule rule = NL_RULE(AF_INET6);
    rule.pref = ICMP_PREF; rule.table = ICMP_TABLE; rule.has_mark = true; rule.mark = ICMP_MARK; rule.mask = ICMP_MARK;
    int rc = nl_rule_add(&rule);
    if (rc < 0 && rc != -EEXIST) { log_msg("fake icmp: IPv6 rule failed: %s", strerror(-rc)); return; }
    if ((t = begin(AF_INET6, "mangle"))) {
        icmp_chain(t, ICMP_CHAIN);
        icmp_returns(t, ifaces, n, skip6, n6);
        NOP(ipt_append(t, ICMP_CHAIN, &SPEC(.proto = IPPROTO_ICMPV6, .icmp = true, .icmp_type = ECHO_V6, .target = MVT_MARK, .set_mark = ICMP_MARK, .set_mask = ICMP_MARK)));
        icmp_hook(t, "OUTPUT", ICMP_CHAIN);
        icmp_chain(t, ICMP_HS_CHAIN);
        for (int i = 0; i < n6; i++) NOP(ipt_append(t, ICMP_HS_CHAIN, &SPEC(.dst = skip6[i], .target = MVT_RETURN)));
        for (int i = 0; i < n_hs; i++)
            NOP(ipt_append(t, ICMP_HS_CHAIN, &SPEC(.in_if = hs[i], .proto = IPPROTO_ICMPV6, .icmp = true, .icmp_type = ECHO_V6, .target = MVT_MARK, .set_mark = ICMP_MARK, .set_mask = ICMP_MARK)));
        icmp_hook(t, "PREROUTING", ICMP_HS_CHAIN);
        commit(t, "v6 mangle (fake icmp)");
    }
}

/* tproxy engine: hotspot interfaces are only known at run time (the AP may even be wlan0), so its monitor adds and
 * removes the per-interface rules one by one, after the RETURNs that fake_icmp_apply() put in the chain. */
void fake_icmp_hs_iface(const char *ifn, bool ipv6, bool add)
{
    ipt_spec r4 = SPEC(.in_if = ifn, .proto = IPPROTO_ICMP, .icmp = true, .icmp_type = ECHO_V4, .target = MVT_REDIRECT);
    ipt_spec r6 = SPEC(.in_if = ifn, .proto = IPPROTO_ICMPV6, .icmp = true, .icmp_type = ECHO_V6, .target = MVT_MARK, .set_mark = ICMP_MARK, .set_mask = ICMP_MARK);
    for (int f = 0; f < (ipv6 ? 2 : 1); f++) {
        ipt_tx *t = ipt_tx_begin(f ? AF_INET6 : AF_INET, f ? "mangle" : "nat");
        if (!t) continue;
        const ipt_spec *r = f ? &r6 : &r4;
        while (ipt_delete(t, ICMP_HS_CHAIN, r) == 0) {}
        if (add) NOP(ipt_append(t, ICMP_HS_CHAIN, r));
        commit(t, "fake icmp hotspot");
    }
}

static void fake_icmp_clear(void)
{
    static const struct { int fam; const char *table; } T[] = {
        { AF_INET, "nat" }, { AF_INET6, "mangle" }, { AF_INET6, "filter" } };
    for (int i = 0; i < 3; i++) {
        ipt_tx *t = ipt_tx_begin(T[i].fam, T[i].table);
        if (!t) continue;
        drop_chain(t, "OUTPUT", ICMP_CHAIN);
        drop_chain(t, "PREROUTING", ICMP_HS_CHAIN);
        commit(t, "fake icmp clear");
    }
    rule_del(AF_INET6, ICMP_PREF, true);
    NOP(nl_route_flush_table(AF_INET6, ICMP_TABLE));
}

/* ===================================================== private DNS -> 1.1.1.1 === */
/* DNS to a private address (the router, the carrier's 10.x / 100.64.x resolver) can not be answered through the
 * proxy, and in the clear it leaks. nat/OUTPUT sends every UDP/TCP 53 packet to such an address to 1.1.1.1 instead,
 * in both engines. bpf2socks: the bridge leaves LAN destinations alone (bypassPrivateCidrsV4). tun: the DNS capture
 * of XRAY_MARK (mangle/OUTPUT, runs before nat) has already set PROXY_MARK on the packet, and the re-route that
 * follows the DNAT keeps the mark, so the rewritten packet goes into the tun. Only the LAN ranges that are still
 * bypassed are rewritten (a range un-ticked in the LAN bypass list is proxied anyway); loopback is never touched.
 * Not rewritten: xray (MV_XRAY_UID), radio (1001), the Magic V2Ray app, the Exclude apps, lo and the bypass
 * interfaces. Like the bridge's own exclude list, the uids are read when the rules are applied. */
#define DNS_NAT_CHAIN "XRAY_DNS_NAT"
#define DNS_NAT_TO    "1.1.1.1"
#define DNS_NAT_UIDS  1024
static const char *DNS_PRIVATE_V4[] = { "10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", NULL };

static void dns_nat_apply(const cfg_t *c, const char *const *ifaces, int n)
{
    ipt_tx *t = begin(AF_INET, "nat");
    if (!t) return;
    NOP(ipt_new_chain(t, DNS_NAT_CHAIN));
    NOP(ipt_flush_chain(t, DNS_NAT_CHAIN));
    static uint32_t uids[DNS_NAT_UIDS + 4];
    int nu = 0;
    uids[nu++] = MV_XRAY_UID; uids[nu++] = 1001;     /* not uid 0: netd (a hook on it is planned) is rewritten too */
    long self = self_app_uid(1);
    if (self >= 0) uids[nu++] = (uint32_t)self;
    static uint32_t app[DNS_NAT_UIDS];
    int na = exclude_uids(app, DNS_NAT_UIDS);
    if (!exclude_whitelist()) { memcpy(uids + nu, app, na * sizeof *app); nu += na; }
    else {                                     /* skip the gaps between the whitelisted app uids */
        uint32_t lo = 10000;
        for (;;) {
            uint32_t next = 0xFFFFFFFFu;
            for (int i = 0; i < na; i++) if (app[i] >= lo && app[i] < next) next = app[i];
            uint32_t hi = next == 0xFFFFFFFFu ? 0xFFFFFFFEu : next - 1;
            if (hi >= lo) NOP(ipt_append(t, DNS_NAT_CHAIN, &SPEC(.owner = true, .uid_lo = lo, .uid_hi = hi, .target = MVT_RETURN)));
            if (next == 0xFFFFFFFFu) break;
            lo = next + 1;
        }
    }
    for (int i = 0; i < nu; i++)
        NOP(ipt_append(t, DNS_NAT_CHAIN, &SPEC(.owner = true, .uid_lo = uids[i], .uid_hi = uids[i], .target = MVT_RETURN)));
    NOP(ipt_append(t, DNS_NAT_CHAIN, &SPEC(.out_if = "lo", .target = MVT_RETURN)));
    for (int i = 0; i < n; i++) NOP(ipt_append(t, DNS_NAT_CHAIN, &SPEC(.out_if = ifaces[i], .target = MVT_RETURN)));
    static const int protos[2] = { IPPROTO_UDP, IPPROTO_TCP };
    int rules = 0;
    for (const char **p = DNS_PRIVATE_V4; *p; p++) {
        bool bypassed = false;
        for (int i = 0; i < c->n4; i++) if (!strcmp(c->skip4[i], *p)) bypassed = true;
        if (!bypassed) continue;
        for (int i = 0; i < 2; i++) {
            NOP(ipt_append(t, DNS_NAT_CHAIN, &SPEC(.dst = *p, .proto = protos[i], .dport_lo = 53, .target = MVT_DNAT, .dnat_to = DNS_NAT_TO)));
            rules++;
        }
    }
    ipt_spec hook = SPEC(.target = MVT_JUMP, .jump_chain = DNS_NAT_CHAIN);
    while (ipt_delete(t, "OUTPUT", &hook) == 0) {}
    NOP(ipt_insert(t, "OUTPUT", 1, &hook));
    commit(t, "v4 nat (private dns)");
    log_msg("private DNS -> " DNS_NAT_TO ": %d rules, %d uids kept", rules, nu);
}

static void dns_nat_clear(void)
{
    ipt_tx *t = ipt_tx_begin(AF_INET, "nat");
    if (!t) return;
    drop_chain(t, "OUTPUT", DNS_NAT_CHAIN);
    commit(t, "private dns clear");
}

static void setup_ula(const cfg_t *c)
{
    if (c->ipv6 && settings_is_true("enableIPv6ULA")) {
        /* /64 lets Android advertise the prefix to hotspot clients: only with tethering allowed */
        int len = c->tether ? 64 : 128;
        char ifn[64];
        log_msg("IPv6 ULA decoy: on (/%d)", len);
        u_writef(ULA_FLAG, "%d\n", len);
        for (int i = 0; i < 5 && get_active_interface(ifn, sizeof ifn) < 0; i++) usleep(200 * 1000);
        if (get_active_interface(ifn, sizeof ifn) == 0) ula_apply(ifn);
        else log_msg("ULA: no active interface yet, will attach when one appears");
        if (c->tether) {
            const char *bypass[8];
            for (int i = 0; i < c->nb; i++) bypass[i] = c->bypass[i];
            radvd_start(bypass, c->nb);
        } else radvd_stop();
    } else {
        radvd_stop();
        ula_remove();
    }
}

static int apply_bpf_rules(const cfg_t *c, const char *token)
{
    const char *ifaces[32]; int n = 0;
    for (int i = 0; i < c->nb && n < 32; i++) ifaces[n++] = c->bypass[i];
    if (c->mode == 1) for (int i = 0; i < N_MOBILE_IF && n < 32; i++) ifaces[n++] = MOBILE_IF[i];
    if (c->mode == 2) { if (n < 32) ifaces[n++] = "wlan+"; if (n < 32) ifaces[n++] = "eth+"; }

    /* the loopback proxy inbounds stay closed to ordinary apps, as in tun mode */
    ipt_tx *t = begin(AF_INET, "filter");
    if (t) {
        hide_rules(t, true);
        pthread_mutex_lock(&g_allow_mu);
        g_allowed_uid = -1;
        proxy_allow_locked(t, self_app_uid(1));
        pthread_mutex_unlock(&g_allow_mu);
        commit(t, "v4 filter (bpf)");
    }
    /* Hotspot clients: forwarded traffic is rejected until tether.c has put the bridge's tc programs on the hotspot
     * interfaces (and again whenever one of them is not covered), so a client never reaches the network unproxied. */
    tether_guard(c->tether);

    /* IPv4-mapped destinations follow the IPv4 list; as an IPv6 CIDR it could bypass every dual-stack socket */
    const char *skip6[32]; int n6 = 0;
    for (int i = 0; i < c->n6; i++) if (strcmp(c->skip6[i], "::ffff:0:0/96")) skip6[n6++] = c->skip6[i];
    int n_hs = 0;
    const char *const *hs = c->tether ? tether_selectors(&n_hs) : NULL;
    bpf_policy p = { ifaces, n, c->skip4, c->n4, skip6, n6, hs, n_hs, c->ipv6 };
    if (bpf_start(token, &p) != 0) {
        if (c->tether) log_msg("bpf2socks: not running, hotspot clients stay rejected");
        return 1;
    }
    if (c->tether && tether_start() != 0) log_msg("bpf2socks: hotspot filters could not be attached, clients stay rejected");
    fake_icmp_apply(c, ifaces, n, skip6, n6, hs, n_hs);
    dns_nat_apply(c, ifaces, n);
    setup_ula(c);
    return 0;
}

static int apply_tproxy_rules(const cfg_t *c, int tp_port)
{
    const char *bifs[8]; int nbi = 0;
    for (int i = 0; i < c->nb && nbi < 8; i++) bifs[nbi++] = c->bypass[i];
    const char *ifaces[32]; int n = 0;
    for (int i = 0; i < c->nb && n < 32; i++) ifaces[n++] = c->bypass[i];
    if (c->mode == 1) for (int i = 0; i < N_MOBILE_IF && n < 32; i++) ifaces[n++] = MOBILE_IF[i];
    if (c->mode == 2) { if (n < 32) ifaces[n++] = "wlan+"; if (n < 32) ifaces[n++] = "eth+"; }

    const char *skip6[32]; int n6 = 0;
    for (int i = 0; i < c->n6; i++) if (strcmp(c->skip6[i], "::ffff:0:0/96")) skip6[n6++] = c->skip6[i];

    enable_forward(c->ipv6);
    tp_policy p = {
        .ipv6 = c->ipv6, .tether = c->tether, .mode = c->mode,
        .bypass = bifs, .n_bypass = nbi,
        .mobile = MOBILE_IF, .n_mobile = N_MOBILE_IF,
        .skip4 = c->skip4, .n4 = c->n4,
        .skip6 = skip6, .n6 = n6,
    };
    if (tproxy_apply(tp_port, &p) != 0) return 1;

    /* Hide socks-test-in / plain pool from ordinary apps, allowing Magic V2Ray's own uid. */
    ipt_tx *t = begin(AF_INET, "filter");
    if (t) {
        hide_rules(t, true);
        pthread_mutex_lock(&g_allow_mu);
        g_allowed_uid = -1;
        proxy_allow_locked(t, self_app_uid(1));
        pthread_mutex_unlock(&g_allow_mu);
        commit(t, "v4 filter (tproxy)");
    }

    fake_icmp_apply(c, ifaces, n, skip6, n6, NULL, 0);
    tproxy_fake_icmp_attach();          /* hotspot rules: the interfaces tproxy itself detected */
    setup_ula(c);
    return 0;
}

static int apply_engine_rules(void)
{
    cfg_t c; load_cfg(&c);
    char token[33];
    if (bpf_config_token(token)) return apply_bpf_rules(&c, token);
    int tp_port = 0;
    if (tproxy_config_port(&tp_port)) return apply_tproxy_rules(&c, tp_port);

    setup_ula(&c);

    enable_forward(c.ipv6);
    if (configure_tun_iface() < 0) return 1;
    sync_exclude_apps();              /* before XRAY_MARK is attached to OUTPUT */
    loosen_rp_filter();

    /* ---------------------------------------------------------------- IPv4 */
    install_tun_blackhole();
    ip_rule(AF_INET, 0, 1010, 100, NULL, NULL, NULL, -1, 0, true, PROXY_MARK);

    ipt_tx *t = begin(AF_INET, "mangle");
    if (t) {
        build_xray_mark(t, false, &c);
        NOP(ipt_new_chain(t, "HOTSPOT_PREROUTING"));
        for (int i = 0; i < c.n4; i++) NOP(ipt_append(t, "HOTSPOT_PREROUTING", &SPEC(.dst = c.skip4[i], .target = MVT_RETURN)));
        NOP(ipt_new_chain(t, UPSTREAM_CHAIN)); NOP(ipt_append(t, "HOTSPOT_PREROUTING", &SPEC(.target = MVT_JUMP, .jump_chain = UPSTREAM_CHAIN)));
        if (c.tether) {               /* ICMP too, so it reaches table 100 like tcp/udp */
            static const int hp[3] = { IPPROTO_TCP, IPPROTO_UDP, IPPROTO_ICMP };
            for (int i = 0; i < 3; i++)
                NOP(ipt_append(t, "HOTSPOT_PREROUTING", &SPEC(.in_if = TUN_NAME, .in_inv = true, .proto = hp[i], .target = MVT_MARK, .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
        }
        NOP(ipt_insert(t, "PREROUTING", 1, &SPEC(.target = MVT_JUMP, .jump_chain = "HOTSPOT_PREROUTING")));
        g_web_port = webui_port();
        if (g_web_port) web_rules(t, g_web_port, true);        /* remote WebUI stays reachable while the engine runs */
        /* clamp TCP MSS to avoid fragmentation over the tun */
        NOP(ipt_insert(t, "FORWARD", 1, &SPEC(.out_if = TUN_NAME, .proto = IPPROTO_TCP, .tcp_flags_mask = 6, .tcp_flags_cmp = 2, .target = MVT_TCPMSS, .mss = 1350)));
        commit(t, "v4 mangle");
    }
    if ((t = begin(AF_INET, "filter"))) {
        forward_rules(t, true);
        /* hide the proxy ports from ordinary apps (uid >= HIDE_UID_LO) */
        hide_rules(t, true);
        /* the app's own uid is let through to the proxy: must sit above the REJECT */
        pthread_mutex_lock(&g_allow_mu);
        g_allowed_uid = -1;                    /* the clear below / a fresh chain dropped any old rule */
        proxy_allow_locked(t, self_app_uid(1));
        pthread_mutex_unlock(&g_allow_mu);
        NOP(ipt_new_chain(t, TUN_BLOCK_CHAIN));
        while (ipt_delete(t, "OUTPUT", &TUN_BLOCK_HOOK) == 0) {}
        NOP(ipt_insert(t, "OUTPUT", 1, &TUN_BLOCK_HOOK));
        commit(t, "v4 filter");
    }
    {
        const char *bifs[8]; int nbi = 0;
        for (int i = 0; i < c.nb && nbi < 8; i++) bifs[nbi++] = c.bypass[i];
        dns_nat_apply(&c, bifs, nbi);          /* after XRAY_MARK: the DNS packet is marked before it is rewritten */
    }
    if (c.tether && (t = begin(AF_INET, "nat"))) {   /* force tethered DNS to 1.1.1.1 */
        for (const char **p = LAN_V4; *p; p++) {
            NOP(ipt_insert(t, "PREROUTING", 1, &SPEC(.in_if = TUN_NAME, .in_inv = true, .dst = *p, .proto = IPPROTO_UDP, .dport_lo = 53, .target = MVT_DNAT, .dnat_to = "1.1.1.1")));
            NOP(ipt_insert(t, "PREROUTING", 1, &SPEC(.in_if = TUN_NAME, .in_inv = true, .dst = *p, .proto = IPPROTO_TCP, .dport_lo = 53, .target = MVT_DNAT, .dnat_to = "1.1.1.1")));
        }
        commit(t, "v4 nat");
    }
    ip_rule(AF_INET, FR_ACT_GOTO, 5000, -1, "lo", NULL, NULL, -1, 6000, false, 0);
    ip_rule(AF_INET, 0, 5010, RT_TABLE_MAIN, TUN_NAME, NULL, NULL, 0, 0, false, 0);
    ip_rule(AF_INET, FR_ACT_GOTO, 5020, -1, TUN_NAME, NULL, NULL, -1, 6000, false, 0);
    for (int i = 0; i < c.n4; i++) RULE_TABLE(AF_INET, 5025, RT_TABLE_MAIN, NULL, NULL, c.skip4[i], -1, 0, false, 0);
    if (c.tether) for (const char **p = LAN_V4; *p; p++) RULE_TABLE(AF_INET, 5030, 100, NULL, *p, NULL, -1, 0, false, 0);
    ip_rule(AF_INET, FR_ACT_NOP, 6000, -1, NULL, NULL, NULL, -1, 0, false, 0);

    /* ---------------------------------------------------------------- IPv6 */
    if (c.ipv6) {
        install_tun_blackhole();
        ip_rule(AF_INET6, 0, 1010, 100, NULL, NULL, NULL, -1, 0, true, PROXY_MARK);
        if ((t = begin(AF_INET6, "mangle"))) {
            build_xray_mark(t, true, &c);
            NOP(ipt_new_chain(t, "HOTSPOT_PREROUTING"));
            for (int i = 0; i < c.n6; i++) NOP(ipt_append(t, "HOTSPOT_PREROUTING", &SPEC(.in_if = TUN_NAME, .in_inv = true, .dst = c.skip6[i], .target = MVT_RETURN)));
            NOP(ipt_new_chain(t, UPSTREAM_CHAIN)); NOP(ipt_append(t, "HOTSPOT_PREROUTING", &SPEC(.target = MVT_JUMP, .jump_chain = UPSTREAM_CHAIN)));
            if (c.tether) NOP(ipt_append(t, "HOTSPOT_PREROUTING", &SPEC(.in_if = TUN_NAME, .in_inv = true, .target = MVT_MARK, .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
            NOP(ipt_insert(t, "PREROUTING", 1, &SPEC(.target = MVT_JUMP, .jump_chain = "HOTSPOT_PREROUTING")));
            g_v6_rules = true;
            g_web_port6 = webui_port();
            if (g_web_port6) web_rules(t, g_web_port6, true);   /* the WebUI also listens on :: */
            NOP(ipt_new_chain(t, "HOTSPOT_FORWARD"));
            NOP(ipt_append(t, "HOTSPOT_FORWARD", &SPEC(.out_if = TUN_NAME, .proto = IPPROTO_TCP, .tcp_flags_mask = 6, .tcp_flags_cmp = 2, .target = MVT_TCPMSS, .mss = 1330)));
            NOP(ipt_insert(t, "FORWARD", 1, &SPEC(.target = MVT_JUMP, .jump_chain = "HOTSPOT_FORWARD")));
            commit(t, "v6 mangle");
        }
        if ((t = begin(AF_INET6, "filter"))) {
            forward_rules(t, true);
            NOP(ipt_new_chain(t, TUN_BLOCK_CHAIN));
            while (ipt_delete(t, "OUTPUT", &TUN_BLOCK_HOOK) == 0) {}
            NOP(ipt_insert(t, "OUTPUT", 1, &TUN_BLOCK_HOOK));
            commit(t, "v6 filter");
        }
        for (int i = 0; i < c.n6; i++) RULE_TABLE(AF_INET6, 5025, RT_TABLE_MAIN, NULL, NULL, c.skip6[i], -1, 0, false, 0);
        if (c.tether) for (const char **p = LAN_V6; *p; p++) RULE_TABLE(AF_INET6, 5030, 100, NULL, *p, NULL, -1, 0, false, 0);
    } else {
        /* Block IPv6 (modes 1/2 let the non-proxied interfaces keep their own) */
        if (c.mode != 1 && c.mode != 2) ip_rule(AF_INET6, FR_ACT_UNREACHABLE, 1010, -1, NULL, NULL, NULL, -1, 0, true, PROXY_MARK);
        if ((t = begin(AF_INET6, "mangle"))) {
            build_v6_block(t, &c);
            NOP(ipt_new_chain(t, "HOTSPOT_PREROUTING"));
            /* Only hotspot clients are dropped. Everything arriving from the cellular side (RA, NDP, the IPv6-only IMS/SIP
             * bearer, replies) must pass or the radio loses IMS ("no service") - see issue #37. */
            for (int i = 0; i < 4; i++) NOP(ipt_append(t, "HOTSPOT_PREROUTING", &SPEC(.in_if = MOBILE_IF[i], .target = MVT_RETURN)));
            NOP(ipt_append(t, "HOTSPOT_PREROUTING", &SPEC(.in_if = "lo", .target = MVT_RETURN)));
            NOP(ipt_append(t, "HOTSPOT_PREROUTING", &SPEC(.target = MVT_DROP)));
            NOP(ipt_insert(t, "PREROUTING", 1, &SPEC(.target = MVT_JUMP, .jump_chain = "HOTSPOT_PREROUTING")));
            commit(t, "v6 mangle");
        }
        if ((t = begin(AF_INET6, "filter"))) {
            forward_rules(t, true);
            NOP(ipt_new_chain(t, "HOTSPOT_FORWARD"));
            NOP(ipt_append(t, "HOTSPOT_FORWARD", &SPEC(.target = MVT_REJECT, .reject_with = MVR_6_NO_ROUTE)));
            NOP(ipt_insert(t, "FORWARD", 1, &SPEC(.target = MVT_JUMP, .jump_chain = "HOTSPOT_FORWARD")));
            commit(t, "v6 filter");
        }
    }
    return 0;
}

int apply_routing_rules(void)
{
    int rc = apply_engine_rules();
    if (rc) return rc;
    char token[33], ifn[64] = ""; int port = 0;
    bool bpf = bpf_config_token(token);
    if (bpf) return 0;                                /* bpf2socks takes its lists from its own config: not covered */
    pthread_mutex_lock(&g_up_mu);
    g_up_on = true;
    g_up_tun = !tproxy_config_port(&port);
    g_up_tether = settings_is_true("allowTether");
    g_up_v6 = settings_is_true("enableIPv6");
    if (get_upstream_interface(ifn, sizeof ifn) == 0) upstream_apply_locked(ifn, true);
    pthread_mutex_unlock(&g_up_mu);
    return 0;
}

/* ===================================================== root direct window === */

/* Soft restart (restart_xray) keeps the firewall but drops the tun, so every
 * packet marked PROXY_MARK falls into the table-100 blackhole. uid 0 must not be caught
 * by that: `xhuskydg_helper dnsjson` (system-DNS resolve of the outbound domain,
 * run by the UI as root) needs the real network right then. While the window is
 * open, uid 0 RETURNs from XRAY_MARK before the DNS capture / uid marking, so it stays
 * unmarked and follows normal routing (the default network). Inserted at the head of
 * XRAY_MARK, idempotent, and cleared by clear_routing_rules() with the chain. */
static void root_direct_rules(int fam, bool on)
{
    ipt_tx *t = ipt_tx_begin(fam, "mangle");
    if (!t) return;
    ipt_spec rt = SPEC(.owner = true, .uid_lo = 0, .uid_hi = 0, .target = MVT_RETURN);
    /* The remote WebUI daemon is uid 0 too. The window below RETURNs EVERY uid 0 packet unmarked, so its replies to hotspot clients
     * would follow the default route (mobile data / Wi-Fi) instead of the hotspot and the panel hangs. So the WebUI
     * reply bypass (sport <port> RETURN) must stay in front of the window rule, and is re-asserted when the window closes (idempotent: web_rules() only inserts what is missing). */
    int wport = (fam == AF_INET) ? g_web_port : g_web_port6;
    if (on) {
        if (ipt_check(t, "XRAY_MARK", &rt) != 0) NOP(ipt_insert(t, "XRAY_MARK", 1, &rt));
        if (wport) {
            ipt_spec rep = SPEC(.proto = IPPROTO_TCP, .sport_lo = wport, .target = MVT_RETURN);
            while (ipt_delete(t, "XRAY_MARK", &rep) == 0) {}
            NOP(ipt_insert(t, "XRAY_MARK", 1, &rep));          /* ahead of the uid 0 RETURN */
        }
    } else {
        while (ipt_delete(t, "XRAY_MARK", &rt) == 0) {}
        if (wport) web_rules(t, wport, true);                  /* soft restart finished: make sure the bypass is there */
    }
    commit(t, on ? "root direct on" : "root direct off");
}

void root_direct_window(bool on)
{
    tproxy_root_direct(on);
    root_direct_rules(AF_INET, on);
    root_direct_rules(AF_INET6, on);
    log_msg("soft restart: uid 0 %s", on ? "uses the network directly" : "back under normal routing");
}

/* ============================================================ fail-closed === */

void hold_traffic(void)
{
    for (int i = 0; i < 2; i++) {
        ipt_tx *t = ipt_tx_begin(i ? AF_INET6 : AF_INET, "filter");
        if (!t) continue;
        NOP(ipt_new_chain(t, "XRAY_HOLD")); NOP(ipt_flush_chain(t, "XRAY_HOLD"));
        NOP(ipt_append(t, "XRAY_HOLD", &SPEC(.out_if = "lo", .target = MVT_RETURN)));
        /* the remote WebUI answers the very request that triggered this restart: let its replies out */
        if (webui_port()) NOP(ipt_append(t, "XRAY_HOLD", &SPEC(.proto = IPPROTO_TCP, .sport_lo = webui_port(), .target = MVT_RETURN)));
        NOP(ipt_append(t, "XRAY_HOLD", &SPEC(.target = MVT_REJECT)));
        /* xray itself is let out in a chain of its own: the owner match is only valid from OUTPUT, and XRAY_HOLD is
         * also jumped to from FORWARD (the kernel refuses a chain that reaches `-m owner` from FORWARD) */
        NOP(ipt_new_chain(t, "XRAY_HOLD_OUT")); NOP(ipt_flush_chain(t, "XRAY_HOLD_OUT"));
        NOP(ipt_append(t, "XRAY_HOLD_OUT", &XRAY_SELF));
        NOP(ipt_append(t, "XRAY_HOLD_OUT", &XRAY_SELF_GID));
        NOP(ipt_append(t, "XRAY_HOLD_OUT", &SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_HOLD")));
        ipt_spec jo = SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_HOLD_OUT");
        ipt_spec j = SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_HOLD");
        if (ipt_check(t, "OUTPUT", &jo) != 0) NOP(ipt_insert(t, "OUTPUT", 1, &jo));
        if (ipt_check(t, "FORWARD", &j) != 0) NOP(ipt_insert(t, "FORWARD", 1, &j));
        commit(t, "hold");
    }
}

void release_traffic(void)
{
    for (int i = 0; i < 2; i++) {
        ipt_tx *t = ipt_tx_begin(i ? AF_INET6 : AF_INET, "filter");
        if (!t) continue;
        ipt_spec j = SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_HOLD");
        ipt_spec jo = SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_HOLD_OUT");
        while (ipt_delete(t, "OUTPUT", &jo) == 0) {}
        while (ipt_delete(t, "OUTPUT", &j) == 0) {}      /* a hold left by an older build */
        while (ipt_delete(t, "FORWARD", &j) == 0) {}
        NOP(ipt_flush_chain(t, "XRAY_HOLD_OUT")); NOP(ipt_delete_chain(t, "XRAY_HOLD_OUT"));
        NOP(ipt_flush_chain(t, "XRAY_HOLD")); NOP(ipt_delete_chain(t, "XRAY_HOLD"));
        commit(t, "release");
    }
}

/* ================================================================ clear === */

static void drop_chain(ipt_tx *t, const char *hook, const char *chain)
{
    NOP(ipt_delete(t, hook, &SPEC(.target = MVT_JUMP, .jump_chain = chain)));
    NOP(ipt_flush_chain(t, chain)); NOP(ipt_delete_chain(t, chain));
}

/* the jump carries `-o xraytun0`, so drop_chain()'s plain-jump spec would not find it */
static void drop_tun_block(ipt_tx *t)
{
    while (ipt_delete(t, "OUTPUT", &TUN_BLOCK_HOOK) == 0) {}
    NOP(ipt_flush_chain(t, TUN_BLOCK_CHAIN)); NOP(ipt_delete_chain(t, TUN_BLOCK_CHAIN));
}

void clear_routing_rules(void)
{
    ipt_tx *t;
    bpf_stop();
    tproxy_clear();
    tether_guard(false);
    fake_icmp_clear();
    dns_nat_clear();
    if ((t = ipt_tx_begin(AF_INET, "mangle"))) {
        drop_chain(t, "OUTPUT", "XRAY_MARK");
        drop_chain(t, "PREROUTING", "HOTSPOT_PREROUTING");
        g_web_port = 0;
        NOP(ipt_delete(t, "FORWARD", &SPEC(.out_if = TUN_NAME, .proto = IPPROTO_TCP, .tcp_flags_mask = 6, .tcp_flags_cmp = 2, .target = MVT_TCPMSS, .mss = 1350)));
        commit(t, "v4 mangle clear");
    }
    rule_del(AF_INET, 1010, true);          /* by pref: also removes the legacy "fwmark 1" rule of older builds */
    if ((t = ipt_tx_begin(AF_INET, "filter"))) {
        pthread_mutex_lock(&g_allow_mu);
        proxy_allow_locked(t, -1);             /* the app's ACCEPT, with the uid it was installed for */
        pthread_mutex_unlock(&g_allow_mu);
        hide_rules(t, false);
        forward_rules(t, false);
        drop_tun_block(t);
        commit(t, "v4 filter clear");
    }
    rule_del(AF_INET, 5000, false); rule_del(AF_INET, 5010, false); rule_del(AF_INET, 5020, false);
    rule_del(AF_INET, 5025, true); rule_del(AF_INET, 5026, true); rule_del(AF_INET, 5030, true); rule_del(AF_INET, 5031, true); rule_del(AF_INET, 6000, false);
    if ((t = ipt_tx_begin(AF_INET, "nat"))) {
        for (const char **p = LAN_V4; *p; p++) {
            NOP(ipt_delete(t, "PREROUTING", &SPEC(.in_if = TUN_NAME, .in_inv = true, .dst = *p, .proto = IPPROTO_UDP, .dport_lo = 53, .target = MVT_DNAT, .dnat_to = "1.1.1.1")));
            NOP(ipt_delete(t, "PREROUTING", &SPEC(.in_if = TUN_NAME, .in_inv = true, .dst = *p, .proto = IPPROTO_TCP, .dport_lo = 53, .target = MVT_DNAT, .dnat_to = "1.1.1.1")));
        }
        commit(t, "v4 nat clear");
    }

    if ((t = ipt_tx_begin(AF_INET6, "mangle"))) {
        drop_chain(t, "OUTPUT", "XRAY_MARK");
        drop_chain(t, "PREROUTING", "HOTSPOT_PREROUTING");
        drop_chain(t, "FORWARD", "HOTSPOT_FORWARD");
        g_web_port6 = 0;
        g_v6_rules = false;
        commit(t, "v6 mangle clear");
    }
    rule_del(AF_INET6, 1010, true); rule_del(AF_INET6, 5025, true); rule_del(AF_INET6, 5026, true); rule_del(AF_INET6, 5030, true); rule_del(AF_INET6, 5031, true);
    if ((t = ipt_tx_begin(AF_INET6, "filter"))) {
        forward_rules(t, false);
        drop_chain(t, "FORWARD", "HOTSPOT_FORWARD");
        drop_tun_block(t);
        commit(t, "v6 filter clear");
    }
    radvd_stop();
    ula_remove();
    /* nothing references table 100 any more: drop the fail-closed fallback */
    NOP(nl_route_flush_table(AF_INET, 100)); NOP(nl_route_flush_table(AF_INET6, 100));
    NOP(link_set_up(TUN_NAME, false));
    upstream_bypass_clear();             /* after every chain that jumps to it is gone */
    traffic_remove();                    /* Traffic Monitor counters hang off xraytun0 */
}
