/* Root engine "tproxy": kernel Netfilter xt_TPROXY + policy routing to loopback.
 *
 * Written natively on Magic V2Ray's atomic xtables + rtnetlink stack for universal
 * compatibility across Android 8..17+ kernels (3.10/3.18/4.x/5.x/6.x), SoCs and ROMs:
 *
 *   - No TUN device (xraytun0), no CONNMARK (immune to OEM/SLA connmark writers),
 *     no xt_addrtype (often disabled on Qualcomm kernels), and no ip6tables nat
 *     or DNS DNAT (avoids conntrack vs FakeUDP source-binding collisions).
 *   - Local traffic is filtered in mangle/OUTPUT (XRAY_TP_OUT): Xray's own uid+gid,
 *     Exclude Apps (XRAY_EXCLUDE_APP), bypass interfaces, networkMode, radio (1001),
 *     464xlat clatd (1029), IPSec/VoWiFi (:500/:4500) and the device's own interface
 *     addresses (XRAY_TP_LOCAL) return unmarked. Non-local DNS (:53) is marked ahead
 *     of private LAN CIDRs so router/CGNAT resolvers (192.168.x.1, 10.x, 100.64.x)
 *     reach Xray's dns-out with their original destination preserved.
 *   - Marked packets hit `ip rule pref 990 fwmark PROXY_MARK/PROXY_MARK lookup 100`
 *     (`local default dev lo`) and enter mangle/PREROUTING (XRAY_TP_PRE) on `lo`,
 *     where a 3-rule O(1) fast path hands them to Xray's IP_TRANSPARENT listener.
 *   - WAN ingress packets on wlan0 / rmnet / ccmni fail `-i lo` and active hotspot
 *     interface checks in a handful of instructions: Strict RPF, incoming LAN tools
 *     and carrier IMS/VoLTE traffic are never touched.
 *   - Hotspot clients (when allowTether is on) are intercepted only on detected AP /
 *     USB / BT-PAN interfaces, with a dedicated connected-subnet reply table (106 at
 *     pref 995, ahead of Xray's pinned-upstream uid rule at pref 1000) so FakeUDP and
 *     transparent TCP replies always return to tethered clients.
 *   - A netlink address/link monitor keeps XRAY_TP_LOCAL, hotspot hooks and reply
 *     routes synchronised on network handovers and hotspot toggles. */
#include "service.h"
#include "ipt.h"
#include "netlink.h"
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <linux/if_addr.h>
#include <linux/netlink.h>
#include <linux/rtnetlink.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#define SPEC IPT_SPEC
#define NOP(x) ((void)(x))

#define TP_OUT_CHAIN    "XRAY_TP_OUT"
#define TP_PRE_CHAIN    "XRAY_TP_PRE"
#define TP_HS_CHAIN     "XRAY_TP_HS"
#define TP_LOCAL_CHAIN  "XRAY_TP_LOCAL"
#define TP_NET_CHAIN    "XRAY_TP_NET"
#define TP_IN_CHAIN     "XRAY_TP_IN"
#define TP_V6BLK_CHAIN  "XRAY_TP_V6BLK"
#define TP_FWD_CHAIN    "XRAY_TP_FWD"

#define TP_TABLE        100
#define TP_PREF         990
#define TP_REPLY_TABLE  106
#define TP_REPLY_PREF   995
#define ANDROID_TBL_BASE 1000

#define MAX_LOCAL_IPS   64
#define MAX_HS_IFS      16
#define MAX_HS_ROUTES   64

#define AID_RADIO_UID   1001u
#define AID_CLAT_UID    1029u
#define AID_TETHER_DNS  1052u

typedef struct {
    int fam;
    uint8_t net[16];
    int plen;
    char dev[IF_NAMESIZE];
} hs_rt_t;

typedef struct {
    char v4[MAX_LOCAL_IPS][INET_ADDRSTRLEN];
    int n4;
    char v6[MAX_LOCAL_IPS][INET6_ADDRSTRLEN];
    int n6;
    char hs[MAX_HS_IFS][IF_NAMESIZE];
    int nhs;
    hs_rt_t rt[MAX_HS_ROUTES];
    int nrt;
} tp_dyn_t;

/* Lock order: g_lock (caller) -> g_tp_mu -> ipt.c glock.
 * The monitor thread NEVER acquires g_lock, so worker_stop(&g_tp_wk) called
 * outside g_tp_mu cannot deadlock with stop_xray()/clear_routing_rules(). */
static pthread_mutex_t g_tp_mu = PTHREAD_MUTEX_INITIALIZER;
static worker_t g_tp_wk;
static bool g_tp_active;
static bool g_tp_have6;
static bool g_tp_ipv6;
static bool g_tp_tether;
static bool g_tp_root_direct;
static bool g_tp_icmp;               /* fake ICMP chains exist: keep their hotspot rules in step */
static int  g_tp_port;
static int  g_tp_web_port;
static char g_tp_bypass[8][IF_NAMESIZE];
static int  g_tp_nbypass;
static tp_dyn_t g_dyn;

/* ===================================================== config detection === */

static const char *skip_ws(const char *p, const char *end)
{
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    return p;
}

static const char *skip_str(const char *p, const char *end)
{
    /* p points past the opening '"' */
    while (p < end) {
        if (*p == '\\') { p += (p + 1 < end) ? 2 : 1; continue; }
        if (*p == '"') return p + 1;
        p++;
    }
    return end;
}

/* Matches `"key" : "val"` inside [s, end), ignoring string literals that only
 * mention the text inside remarks or paths. */
static bool obj_has_kv_str(const char *s, const char *end, const char *key, const char *val)
{
    size_t kl = strlen(key), vl = strlen(val);
    const char *p = s;
    while (p < end) {
        if (*p != '"') { p++; continue; }
        const char *ks = p + 1, *ke = skip_str(ks, end);
        if (ke > end) break;
        size_t len = (size_t)(ke - 1 - ks);
        p = skip_ws(ke, end);
        if (len == kl && !memcmp(ks, key, kl) && p < end && *p == ':') {
            p = skip_ws(p + 1, end);
            if (p < end && *p == '"') {
                const char *vs = p + 1, *ve = skip_str(vs, end);
                if ((size_t)(ve - 1 - vs) == vl && !memcmp(vs, val, vl)) return true;
                p = ve;
                continue;
            }
        }
    }
    return false;
}

/* Extracts top-level (depth == 1) `"port": <1..65535>` from one inbound `{...}` object. */
static int obj_top_port(const char *s, const char *end)
{
    int depth = 0;
    const char *p = s;
    while (p < end) {
        char c = *p;
        if (c == '"') {
            const char *ks = p + 1, *ke = skip_str(ks, end);
            if (depth == 1 && (size_t)(ke - 1 - ks) == 4 && !memcmp(ks, "port", 4)) {
                const char *q = skip_ws(ke, end);
                if (q < end && *q == ':') {
                    q = skip_ws(q + 1, end);
                    if (q < end && *q == '"') q++;
                    if (q < end && *q >= '1' && *q <= '9') {
                        long v = strtol(q, NULL, 10);
                        if (v >= 1 && v <= 65535) return (int)v;
                    }
                }
            }
            p = ke;
            continue;
        }
        if (c == '{' || c == '[') depth++;
        else if (c == '}' || c == ']') depth--;
        p++;
    }
    return 0;
}

bool tproxy_config_port(int *port_out)
{
    char path[300];
    u_ov_path(path, sizeof path, CONFIG_NAME, DATADIR "/" CONFIG_NAME);
    size_t cap = 4 << 20;
    char *buf = malloc(cap);
    if (!buf) return false;
    int n = u_read(path, buf, cap - 1);
    bool found = false;
    int port = TPROXY_PORT;
    if (n > 0) {
        buf[n] = 0;
        const char *end = buf + n, *p = buf;
        while (p < end && !found) {
            if (*p != '"') { p++; continue; }
            const char *ks = p + 1, *ke = skip_str(ks, end);
            p = skip_ws(ke, end);
            if ((size_t)(ke - 1 - ks) == 8 && !memcmp(ks, "inbounds", 8) && p < end && *p == ':') {
                p = skip_ws(p + 1, end);
                if (p < end && *p == '[') {
                    p++;
                    int arr_depth = 1;
                    while (p < end && arr_depth > 0) {
                        if (*p == '"') { p = skip_str(p + 1, end); continue; }
                        if (*p == '[' && arr_depth > 0) { arr_depth++; p++; continue; }
                        if (*p == ']') { arr_depth--; p++; continue; }
                        if (*p == '{' && arr_depth == 1) {
                            const char *os = p++;
                            int od = 1;
                            while (p < end && od > 0) {
                                if (*p == '"') { p = skip_str(p + 1, end); continue; }
                                if (*p == '{') od++;
                                else if (*p == '}') od--;
                                p++;
                            }
                            if (obj_has_kv_str(os, p, "tproxy", "tproxy")) {
                                int op = obj_top_port(os, p);
                                if (op > 0) port = op;
                                found = true;
                                break;
                            }
                            continue;
                        }
                        p++;
                    }
                }
            }
        }
    }
    free(buf);
    if (found && port_out) *port_out = port;
    return found;
}

/* ============================================= local IPs & hotspot scan === */

static bool sel_match(const char *sel, const char *name)
{
    size_t n = strlen(sel);
    if (n && sel[n - 1] == '+') return !strncmp(sel, name, n - 1);
    return !strcmp(sel, name);
}

static bool is_bypass_iface(const char *name)
{
    for (int i = 0; i < g_tp_nbypass; i++)
        if (sel_match(g_tp_bypass[i], name)) return true;
    return false;
}

static bool is_tether_candidate(const char *name, const char *act_if)
{
    int n = 0;
    const char *const *sels = tether_selectors(&n);
    for (int i = 0; i < n; i++)
        if (sel_match(sels[i], name)) return true;
    /* Older Android devices run Wi-Fi AP on wlan0 itself while mobile data is the active upstream. */
    if (!strcmp(name, "wlan0") && act_if[0] && strcmp(act_if, "wlan0") != 0) return true;
    return false;
}

static bool iface_up(const char *name)
{
    int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (s < 0) return false;
    struct ifreq ifr;
    memset(&ifr, 0, sizeof ifr);
    snprintf(ifr.ifr_name, sizeof ifr.ifr_name, "%.*s", (int)sizeof ifr.ifr_name - 1, name);
    bool up = ioctl(s, SIOCGIFFLAGS, &ifr) == 0 && (ifr.ifr_flags & IFF_UP) != 0;
    close(s);
    return up;
}

static bool is_upstream_idx(unsigned idx)
{
    return nl_table_has_default(AF_INET, ANDROID_TBL_BASE + idx) ||
           nl_table_has_default(AF_INET6, ANDROID_TBL_BASE + idx);
}

static void mask_prefix(int fam, const uint8_t *addr, int plen, uint8_t *out)
{
    int len = fam == AF_INET ? 4 : 16;
    memset(out, 0, 16);
    for (int i = 0; i < len; i++) {
        int bits = plen - i * 8;
        uint8_t m = bits >= 8 ? 0xff : bits <= 0 ? 0 : (uint8_t)(0xff << (8 - bits));
        out[i] = addr[i] & m;
    }
}

static int cmp_str_v4(const void *a, const void *b) { return strcmp((const char *)a, (const char *)b); }
static int cmp_str_v6(const void *a, const void *b) { return strcmp((const char *)a, (const char *)b); }
static int cmp_str_if(const void *a, const void *b) { return strcmp((const char *)a, (const char *)b); }

static void dump_family_addrs(int fd, int fam, unsigned seq, const char *act_if,
                              bool *hs_ok, bool *hs_checked, tp_dyn_t *d)
{
    struct { struct nlmsghdr n; struct ifaddrmsg a; } req;
    memset(&req, 0, sizeof req);
    req.n.nlmsg_len = NLMSG_LENGTH(sizeof req.a);
    req.n.nlmsg_type = RTM_GETADDR;
    req.n.nlmsg_flags = NLM_F_REQUEST | NLM_F_DUMP;
    req.n.nlmsg_seq = seq;
    req.a.ifa_family = (uint8_t)fam;
    struct sockaddr_nl dst = { .nl_family = AF_NETLINK };
    if (sendto(fd, &req, req.n.nlmsg_len, 0, (struct sockaddr *)&dst, sizeof dst) < 0) return;

    char *buf = malloc(32768);
    if (!buf) return;
    for (;;) {
        ssize_t r = recv(fd, buf, 32768, 0);
        if (r < 0) { if (errno == EINTR) continue; break; }
        if (r == 0) break;
        size_t rem_sz = (size_t)r;
        (void)rem_sz;
        int left = (int)r;
        for (struct nlmsghdr *h = (struct nlmsghdr *)buf; NLMSG_OK(h, (unsigned)left); h = NLMSG_NEXT(h, left)) {
            if (h->nlmsg_type == NLMSG_DONE || h->nlmsg_type == NLMSG_ERROR) { free(buf); return; }
            if (h->nlmsg_type != RTM_NEWADDR) continue;
            struct ifaddrmsg *ifa = NLMSG_DATA(h);
            if (ifa->ifa_family != fam) continue;
            char ifn[IF_NAMESIZE] = "";
            if (!if_indextoname(ifa->ifa_index, ifn)) continue;
            if (!strcmp(ifn, "lo") || !strcmp(ifn, TUN_NAME)) continue;

            struct rtattr *tb[IFA_MAX + 1];
            memset(tb, 0, sizeof tb);
            int alen = (int)IFA_PAYLOAD(h);
            for (struct rtattr *a = IFA_RTA(ifa); RTA_OK(a, alen); a = RTA_NEXT(a, alen))
                if (a->rta_type <= IFA_MAX) tb[a->rta_type] = a;

            uint32_t fl = tb[IFA_FLAGS] ? *(uint32_t *)RTA_DATA(tb[IFA_FLAGS]) : ifa->ifa_flags;
            if (fam == AF_INET6 && (fl & IFA_F_TENTATIVE)) continue;

            struct rtattr *pa = tb[IFA_LOCAL] ? tb[IFA_LOCAL] : tb[IFA_ADDRESS];
            if (!pa) continue;
            const uint8_t *b = RTA_DATA(pa);
            char txt[INET6_ADDRSTRLEN] = "";

            if (fam == AF_INET) {
                if ((size_t)RTA_PAYLOAD(pa) < 4u) continue;
                if (b[0] == 0 || b[0] == 127 || (b[0] & 0xf0) >= 0xe0) continue;
                if (!inet_ntop(AF_INET, b, txt, sizeof txt)) continue;
                bool dup = false;
                for (int i = 0; i < d->n4; i++) if (!strcmp(d->v4[i], txt)) { dup = true; break; }
                if (!dup && d->n4 < MAX_LOCAL_IPS) snprintf(d->v4[d->n4++], INET_ADDRSTRLEN, "%s", txt);
            } else {
                if ((size_t)RTA_PAYLOAD(pa) < 16u) continue;
                bool zero = true;
                for (int i = 0; i < 16; i++) if (b[i]) { zero = false; break; }
                if (zero) continue;
                if (b[0] == 0xff) continue;                                /* multicast */
                if (b[0] == 0xfe && (b[1] & 0xc0) == 0x80) continue;       /* link-local: covered by fe80::/10 */
                bool v6_lo = true;
                for (int i = 0; i < 15; i++) if (b[i]) { v6_lo = false; break; }
                if (v6_lo && b[15] == 1) continue;                         /* ::1 */
                if (!inet_ntop(AF_INET6, b, txt, sizeof txt)) continue;
                bool dup = false;
                for (int i = 0; i < d->n6; i++) if (!strcmp(d->v6[i], txt)) { dup = true; break; }
                if (!dup && d->n6 < MAX_LOCAL_IPS) snprintf(d->v6[d->n6++], INET6_ADDRSTRLEN, "%s", txt);
            }

            /* Hotspot interface + connected reply subnet discovery */
            if (!g_tp_tether || ifa->ifa_index >= 1024u) continue;
            if (!hs_checked[ifa->ifa_index]) {
                hs_checked[ifa->ifa_index] = true;
                hs_ok[ifa->ifa_index] = (!act_if[0] || strcmp(ifn, act_if) != 0) &&
                                        !is_bypass_iface(ifn) &&
                                        is_tether_candidate(ifn, act_if) &&
                                        iface_up(ifn) &&
                                        !is_upstream_idx(ifa->ifa_index);
            }
            if (!hs_ok[ifa->ifa_index]) continue;
            int plen = (int)ifa->ifa_prefixlen;
            if (fam == AF_INET && (plen <= 0 || plen > 30)) continue;
            if (fam == AF_INET6 && (plen <= 0 || plen > 120)) continue;

            bool have_if = false;
            for (int i = 0; i < d->nhs; i++) if (!strcmp(d->hs[i], ifn)) { have_if = true; break; }
            if (!have_if && d->nhs < MAX_HS_IFS) snprintf(d->hs[d->nhs++], IF_NAMESIZE, "%s", ifn);

            if (d->nrt < MAX_HS_ROUTES) {
                hs_rt_t rt;
                memset(&rt, 0, sizeof rt);
                rt.fam = fam;
                rt.plen = plen;
                mask_prefix(fam, b, plen, rt.net);
                snprintf(rt.dev, sizeof rt.dev, "%s", ifn);
                bool rdup = false;
                for (int i = 0; i < d->nrt; i++) if (!memcmp(&d->rt[i], &rt, sizeof rt)) { rdup = true; break; }
                if (!rdup) d->rt[d->nrt++] = rt;
            }
        }
    }
    free(buf);
}

static void collect_dyn(tp_dyn_t *d)
{
    memset(d, 0, sizeof *d);
    int fd = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_ROUTE);
    if (fd < 0) return;
    struct timeval tv = { .tv_sec = 2 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    struct sockaddr_nl sa = { .nl_family = AF_NETLINK };
    if (bind(fd, (struct sockaddr *)&sa, sizeof sa) == 0) {
        char act_if[IF_NAMESIZE] = "";
        if (get_active_interface(act_if, sizeof act_if) < 0) act_if[0] = 0;
        bool *hs_ok = calloc(1024, sizeof *hs_ok);
        bool *hs_checked = calloc(1024, sizeof *hs_checked);
        if (hs_ok && hs_checked) {
            dump_family_addrs(fd, AF_INET, 1, act_if, hs_ok, hs_checked, d);
            dump_family_addrs(fd, AF_INET6, 2, act_if, hs_ok, hs_checked, d);
        }
        free(hs_ok);
        free(hs_checked);
    }
    close(fd);
    if (d->n4 > 1) qsort(d->v4, (size_t)d->n4, sizeof d->v4[0], cmp_str_v4);
    if (d->n6 > 1) qsort(d->v6, (size_t)d->n6, sizeof d->v6[0], cmp_str_v6);
    if (d->nhs > 1) qsort(d->hs, (size_t)d->nhs, sizeof d->hs[0], cmp_str_if);
}

/* ================================================= policy routing rules === */

static void tp_mark_rule(int fam, bool on)
{
    nl_rule r = NL_RULE(fam);
    r.pref = TP_PREF;
    if (on) {
        r.table = TP_TABLE;
        r.has_mark = true;
        r.mark = PROXY_MARK;
        r.mask = PROXY_MARK;
        nl_rule d = NL_RULE(fam); d.pref = TP_PREF;
        nl_rule_del_all(&d);
        int rc = nl_rule_add(&r);
        if (rc < 0 && rc != -EEXIST) log_msg("tproxy: ip%s rule pref %d failed: %s", fam == AF_INET6 ? " -6" : "", TP_PREF, strerror(-rc));
    } else {
        nl_rule_del_all(&r);
    }
}

static void tp_reply_sync(const tp_dyn_t *d)
{
    nl_route_flush_table(AF_INET, TP_REPLY_TABLE);
    nl_route_flush_table(AF_INET6, TP_REPLY_TABLE);
    bool have4 = false, have6 = false;
    for (int i = 0; i < d->nrt; i++) {
        if (d->rt[i].fam == AF_INET6 && !g_tp_have6) continue;   /* v6 DNS is intercepted even with IPv6 off */
        if (nl_route_add_net(d->rt[i].fam, TP_REPLY_TABLE, d->rt[i].dev, d->rt[i].net, d->rt[i].plen) == 0) {
            if (d->rt[i].fam == AF_INET) have4 = true;
            else have6 = true;
        }
    }
    for (int f = 0; f < 2; f++) {
        int fam = f ? AF_INET6 : AF_INET;
        bool want = f ? have6 : have4;
        nl_rule del = NL_RULE(fam); del.pref = TP_REPLY_PREF;
        nl_rule_del_all(&del);
        if (want) {
            nl_rule r = NL_RULE(fam);
            r.pref = TP_REPLY_PREF;
            r.table = TP_REPLY_TABLE;
            int rc = nl_rule_add(&r);
            if (rc < 0 && rc != -EEXIST) log_msg("tproxy: reply rule (v%d) failed: %s", f ? 6 : 4, strerror(-rc));
        }
    }
}

/* =================================================== firewall builders === */

static void loosen_rpf_for_tproxy(void)
{
    DIR *d = opendir("/proc/sys/net/ipv4/conf");
    u_write("/proc/sys/net/ipv4/conf/all/rp_filter", "2");
    u_write("/proc/sys/net/ipv4/conf/default/rp_filter", "2");
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (e->d_name[0] == '.' || !strcmp(e->d_name, "lo")) continue;
        char p[300];
        snprintf(p, sizeof p, "/proc/sys/net/ipv4/conf/%s/rp_filter", e->d_name);
        u_write(p, "2");
    }
    closedir(d);
}

static void ensure_clean_chain(ipt_tx *t, const char *chain)
{
    NOP(ipt_new_chain(t, chain));
    NOP(ipt_flush_chain(t, chain));
}

static void drop_hook_chain(ipt_tx *t, const char *hook, const char *chain)
{
    ipt_spec j = SPEC(.target = MVT_JUMP, .jump_chain = chain);
    while (ipt_delete(t, hook, &j) == 0) {}
    NOP(ipt_flush_chain(t, chain));
    NOP(ipt_delete_chain(t, chain));
}

static void fill_local_chain(ipt_tx *t, bool v6, const tp_dyn_t *d)
{
    ensure_clean_chain(t, TP_LOCAL_CHAIN);
    int n = v6 ? d->n6 : d->n4;
    for (int i = 0; i < n; i++) {
        char cidr[80];
        snprintf(cidr, sizeof cidr, "%s/%d", v6 ? d->v6[i] : d->v4[i], v6 ? 128 : 32);
        NOP(ipt_append(t, TP_LOCAL_CHAIN, &SPEC(.dst = cidr, .target = MVT_RETURN)));
    }
}

/* Rebuilds the dynamic head of XRAY_TP_OUT (WebUI sport bypass + soft-restart root direct window)
 * and XRAY_TP_PRE (lo fast-path + active hotspot jumps). */
static void fill_pre_chain(ipt_tx *t, bool v6, int port, const tp_dyn_t *d)
{
    const char *on_ip = v6 ? "::1" : "127.0.0.1";
    ensure_clean_chain(t, TP_PRE_CHAIN);
    /* No `dport <WebUI port>` bypass: it only ever affected hotspot clients (other ingress falls through anyway) and
     * sent their traffic for that port around TPROXY. Requests to the device itself return in XRAY_TP_HS. */

    /* Local traffic marked in XRAY_TP_OUT arrives on `lo` with PROXY_MARK: O(1) fast path. */
    static const int protos[2] = { IPPROTO_TCP, IPPROTO_UDP };
    for (int i = 0; i < 2; i++)
        NOP(ipt_append(t, TP_PRE_CHAIN, &SPEC(.in_if = "lo", .proto = protos[i],
                                              .mark_match = true, .mark_val = PROXY_MARK, .mark_mask = PROXY_MARK,
                                              .target = MVT_TPROXY, .tproxy_ip = on_ip, .tproxy_port = (uint16_t)port,
                                              .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
    NOP(ipt_append(t, TP_PRE_CHAIN, &SPEC(.in_if = "lo", .target = MVT_RETURN)));

    /* Hotspot ingress jumps: WAN interfaces never enter TP_HS_CHAIN. */
    if (g_tp_tether) {
        for (int i = 0; i < d->nhs; i++)
            NOP(ipt_append(t, TP_PRE_CHAIN, &SPEC(.in_if = d->hs[i], .target = MVT_JUMP, .jump_chain = TP_HS_CHAIN)));
    }
}

/* The WebUI reply bypass sits above the Xray self rules, so it must not match `lo`: Xray's transparent replies to
 * apps carry the server's port as source port and need those rules to clear PROXY_MARK. */
static void sync_out_head(ipt_tx *t, int old_web, int new_web, bool root_direct)
{
    ipt_spec rt = SPEC(.owner = true, .uid_lo = 0, .uid_hi = 0, .target = MVT_RETURN);
    if (old_web > 0) {
        ipt_spec old_rep = SPEC(.out_if = "lo", .out_inv = true, .proto = IPPROTO_TCP, .sport_lo = old_web, .target = MVT_RETURN);
        while (ipt_delete(t, TP_OUT_CHAIN, &old_rep) == 0) {}
    }
    while (ipt_delete(t, TP_OUT_CHAIN, &rt) == 0) {}
    if (new_web > 0) {
        ipt_spec rep = SPEC(.out_if = "lo", .out_inv = true, .proto = IPPROTO_TCP, .sport_lo = new_web, .target = MVT_RETURN);
        while (ipt_delete(t, TP_OUT_CHAIN, &rep) == 0) {}
    }
    /* Insert root_direct first, then WebUI reply ahead of it at pos 1. */
    if (root_direct) NOP(ipt_insert(t, TP_OUT_CHAIN, 1, &rt));
    if (new_web > 0) {
        ipt_spec rep = SPEC(.out_if = "lo", .out_inv = true, .proto = IPPROTO_TCP, .sport_lo = new_web, .target = MVT_RETURN);
        NOP(ipt_insert(t, TP_OUT_CHAIN, 1, &rep));
    }
}

static void build_tproxy_mangle(ipt_tx *t, bool v6, int port, const tp_policy *p, const tp_dyn_t *d)
{
    const char *on_ip = v6 ? "::1" : "127.0.0.1";
    const char *const *skip = v6 ? p->skip6 : p->skip4;
    int ns = v6 ? p->n6 : p->n4;

    NOP(ipt_new_chain(t, "XRAY_EXCLUDE_APP"));
    fill_local_chain(t, v6, d);

    /* Hotspot target chain (only jumped to from active hotspot interfaces in TP_PRE_CHAIN). */
    ensure_clean_chain(t, TP_HS_CHAIN);
    if (p->tether) {
        if (v6) {
            NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.dst = "::1/128", .target = MVT_RETURN)));
            NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.dst = "fe80::/10", .target = MVT_RETURN)));
            NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.dst = "ff00::/8", .target = MVT_RETURN)));
        } else {
            NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.dst = "127.0.0.0/8", .target = MVT_RETURN)));
            NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.dst = "224.0.0.0/4", .target = MVT_RETURN)));
            NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.dst = "255.255.255.255/32", .target = MVT_RETURN)));
        }
        NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.target = MVT_JUMP, .jump_chain = TP_LOCAL_CHAIN)));
        NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.proto = IPPROTO_UDP, .dport_lo = 500, .target = MVT_RETURN)));
        NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.proto = IPPROTO_UDP, .dport_lo = 4500, .target = MVT_RETURN)));
        static const int protos[2] = { IPPROTO_UDP, IPPROTO_TCP };
        for (int i = 0; i < 2; i++)
            NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.proto = protos[i], .dport_lo = 53,
                                                 .target = MVT_TPROXY, .tproxy_ip = on_ip, .tproxy_port = (uint16_t)port,
                                                 .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
        if (!v6 || p->ipv6) {
            NOP(ipt_new_chain(t, UPSTREAM_CHAIN)); NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.target = MVT_JUMP, .jump_chain = UPSTREAM_CHAIN)));
            for (int i = 0; i < ns; i++) {
                if (v6 && !strcmp(skip[i], "::ffff:0:0/96")) continue;
                NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.dst = skip[i], .target = MVT_RETURN)));
            }
            for (int i = 0; i < 2; i++)
                NOP(ipt_append(t, TP_HS_CHAIN, &SPEC(.proto = protos[i],
                                                     .target = MVT_TPROXY, .tproxy_ip = on_ip, .tproxy_port = (uint16_t)port,
                                                     .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
        }
    }

    fill_pre_chain(t, v6, port, d);

    /* Outgoing local traffic chain (mangle/OUTPUT). */
    ensure_clean_chain(t, TP_OUT_CHAIN);
    /* 1. Xray self bypass (both uid and gid: protects kernels < 4.3 without ambient caps too). */
    /* Android sets tcp_fwmark_accept=1, so the SYN-ACK / replies of Xray's transparent sockets inherit PROXY_MARK from
     * the intercepted SYN. Back on `lo` they would match XRAY_TP_PRE and xt_TPROXY drops them (the app's socket is not
     * IP_TRANSPARENT). Clear the bit on everything Xray sends, then return. */
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.owner = true, .uid_lo = MV_XRAY_UID, .uid_hi = MV_XRAY_UID,
                                          .target = MVT_MARK, .set_mark = 0, .set_mask = PROXY_MARK)));
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.owner = true, .uid_lo = MV_XRAY_UID, .uid_hi = MV_XRAY_UID, .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.gid_owner = true, .gid_lo = MV_XRAY_BPF_GID, .gid_hi = MV_XRAY_BPF_GID,
                                          .target = MVT_MARK, .set_mark = 0, .set_mask = PROXY_MARK)));
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.gid_owner = true, .gid_lo = MV_XRAY_BPF_GID, .gid_hi = MV_XRAY_BPF_GID, .target = MVT_RETURN)));
    /* 2. Per-app exclusions (exclude.c). */
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_EXCLUDE_APP")));
    /* 3. Interface exclusions & networkMode BEFORE DNS capture so non-proxied networks keep native DNS. */
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.out_if = "lo", .target = MVT_RETURN)));
    for (int i = 0; i < p->n_bypass; i++)
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.out_if = p->bypass[i], .target = MVT_RETURN)));
    if (p->mode == 1) {
        for (int i = 0; i < p->n_mobile; i++)
            NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.out_if = p->mobile[i], .target = MVT_RETURN)));
    } else if (p->mode == 2) {
        ensure_clean_chain(t, TP_NET_CHAIN);
        for (int i = 0; i < p->n_mobile; i++)
            NOP(ipt_append(t, TP_NET_CHAIN, &SPEC(.out_if = p->mobile[i], .target = MVT_RETURN)));
        NOP(ipt_append(t, TP_NET_CHAIN, &SPEC(.target = MVT_ACCEPT)));
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.target = MVT_JUMP, .jump_chain = TP_NET_CHAIN)));
    }
    /* 4. Radio/IMS, 464xlat clatd, tethering dnsmasq (when allowTether is off), and IPSec/VoWiFi. */
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.owner = true, .uid_lo = AID_RADIO_UID, .uid_hi = AID_RADIO_UID, .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.owner = true, .uid_lo = AID_CLAT_UID, .uid_hi = AID_CLAT_UID, .target = MVT_RETURN)));
    if (!p->tether)
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.owner = true, .uid_lo = AID_TETHER_DNS, .uid_hi = AID_TETHER_DNS, .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.proto = IPPROTO_UDP, .dport_lo = 500, .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.proto = IPPROTO_UDP, .dport_lo = 4500, .target = MVT_RETURN)));
    /* 5. Loopback, link-local, multicast and own-device IPs BEFORE :53 capture. */
    if (v6) {
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.dst = "::1/128", .target = MVT_RETURN)));
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.dst = "fe80::/10", .target = MVT_RETURN)));
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.dst = "ff00::/8", .target = MVT_RETURN)));
    } else {
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.dst = "127.0.0.0/8", .target = MVT_RETURN)));
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.dst = "224.0.0.0/4", .target = MVT_RETURN)));
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.dst = "255.255.255.255/32", .target = MVT_RETURN)));
    }
    NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.target = MVT_JUMP, .jump_chain = TP_LOCAL_CHAIN)));
    /* 6. DNS :53 capture (both v4 and v6, ahead of private LAN CIDR bypass). */
    static const int dprotos[2] = { IPPROTO_UDP, IPPROTO_TCP };
    for (int i = 0; i < 2; i++) {
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.proto = dprotos[i], .dport_lo = 53,
                                              .target = MVT_MARK, .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.proto = dprotos[i], .dport_lo = 53, .target = MVT_RETURN)));
    }
    /* 7. General TCP/UDP marking (for IPv6, only when enableIPv6 is on; otherwise filter/OUTPUT rejects non-DNS IPv6). */
    if (!v6 || p->ipv6) {
        NOP(ipt_new_chain(t, UPSTREAM_CHAIN)); NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.target = MVT_JUMP, .jump_chain = UPSTREAM_CHAIN)));
        for (int i = 0; i < ns; i++) {
            if (v6 && !strcmp(skip[i], "::ffff:0:0/96")) continue;
            NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.dst = skip[i], .target = MVT_RETURN)));
        }
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.proto = IPPROTO_TCP, .target = MVT_MARK, .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
        NOP(ipt_append(t, TP_OUT_CHAIN, &SPEC(.proto = IPPROTO_UDP, .target = MVT_MARK, .set_mark = PROXY_MARK, .set_mask = PROXY_MARK)));
    }

    sync_out_head(t, 0, g_tp_web_port, g_tp_root_direct);

    ipt_spec jpre = SPEC(.target = MVT_JUMP, .jump_chain = TP_PRE_CHAIN);
    ipt_spec jout = SPEC(.target = MVT_JUMP, .jump_chain = TP_OUT_CHAIN);
    while (ipt_delete(t, "PREROUTING", &jpre) == 0) {}
    while (ipt_delete(t, "OUTPUT", &jout) == 0) {}
    NOP(ipt_insert(t, "PREROUTING", 1, &jpre));
    NOP(ipt_append(t, "OUTPUT", &jout));
}

/* Stealth + anti-spoofing + loop guard in filter/INPUT: reject any non-TPROXY packet
 * (i.e. lacking PROXY_MARK) addressed directly to the TPROXY listener port. */
static void add_input_guard(ipt_tx *t, int port)
{
    ensure_clean_chain(t, TP_IN_CHAIN);
    NOP(ipt_append(t, TP_IN_CHAIN, &SPEC(.proto = IPPROTO_TCP, .dport_lo = port,
                                         .mark_match = true, .mark_inv = true, .mark_val = PROXY_MARK, .mark_mask = PROXY_MARK,
                                         .target = MVT_REJECT, .reject_with = MVR_TCP_RESET)));
    NOP(ipt_append(t, TP_IN_CHAIN, &SPEC(.proto = IPPROTO_UDP, .dport_lo = port,
                                         .mark_match = true, .mark_inv = true, .mark_val = PROXY_MARK, .mark_mask = PROXY_MARK,
                                         .target = MVT_REJECT)));
    ipt_spec jin = SPEC(.target = MVT_JUMP, .jump_chain = TP_IN_CHAIN);
    while (ipt_delete(t, "INPUT", &jin) == 0) {}
    NOP(ipt_insert(t, "INPUT", 1, &jin));
}

/* When enableIPv6 is off: reject non-DNS IPv6 TCP/UDP with ICMPv6 No Route so Happy Eyeballs
 * falls back to IPv4 in < 1 ms, while preserving ICMPv6 NDP/RS/RA/NS/NA and Xray's own IPv6 egress. */
static void add_v6_block_filter(ipt_tx *t, const tp_policy *p, bool dns6_tproxied)
{
    NOP(ipt_new_chain(t, "XRAY_EXCLUDE_APP"));
    ensure_clean_chain(t, TP_V6BLK_CHAIN);
    NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.owner = true, .uid_lo = MV_XRAY_UID, .uid_hi = MV_XRAY_UID, .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.gid_owner = true, .gid_lo = MV_XRAY_BPF_GID, .gid_hi = MV_XRAY_BPF_GID, .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.target = MVT_JUMP, .jump_chain = "XRAY_EXCLUDE_APP")));
    NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.out_if = "lo", .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.dst = "::1/128", .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.dst = "fe80::/10", .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.dst = "ff00::/8", .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.owner = true, .uid_lo = AID_RADIO_UID, .uid_hi = AID_RADIO_UID, .target = MVT_RETURN)));
    NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.owner = true, .uid_lo = AID_CLAT_UID, .uid_hi = AID_CLAT_UID, .target = MVT_RETURN)));
    for (int i = 0; i < p->n_bypass; i++)
        NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.out_if = p->bypass[i], .target = MVT_RETURN)));
    /* Let kernel ICMPv6 Neighbor Discovery / SLAAC through; fake_icmp handles Echo Request (128). */
    NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.proto = IPPROTO_ICMPV6, .target = MVT_RETURN)));
    /* Marked IPv6 DNS queries (:53) are routed to lo -> Xray dns-out: let them reach loopback. */
    if (dns6_tproxied) {
        NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.mark_match = true, .mark_val = PROXY_MARK, .mark_mask = PROXY_MARK, .target = MVT_RETURN)));
    }
    if (p->mode == 1) {
        for (int i = 0; i < p->n_mobile; i++)
            NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.out_if = p->mobile[i], .target = MVT_RETURN)));
        NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.target = MVT_REJECT, .reject_with = MVR_6_NO_ROUTE)));
    } else if (p->mode == 2) {
        for (int i = 0; i < p->n_mobile; i++)
            NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.out_if = p->mobile[i], .target = MVT_REJECT, .reject_with = MVR_6_NO_ROUTE)));
    } else {
        NOP(ipt_append(t, TP_V6BLK_CHAIN, &SPEC(.target = MVT_REJECT, .reject_with = MVR_6_NO_ROUTE)));
    }
    ipt_spec jblk = SPEC(.target = MVT_JUMP, .jump_chain = TP_V6BLK_CHAIN);
    while (ipt_delete(t, "OUTPUT", &jblk) == 0) {}
    NOP(ipt_append(t, "OUTPUT", &jblk));

    /* Also block forwarded IPv6 from hotspot clients when IPv6 is disabled. */
    ensure_clean_chain(t, TP_FWD_CHAIN);
    NOP(ipt_append(t, TP_FWD_CHAIN, &SPEC(.target = MVT_REJECT, .reject_with = MVR_6_NO_ROUTE)));
    ipt_spec jfwd = SPEC(.target = MVT_JUMP, .jump_chain = TP_FWD_CHAIN);
    while (ipt_delete(t, "FORWARD", &jfwd) == 0) {}
    NOP(ipt_insert(t, "FORWARD", 1, &jfwd));
}

/* NLM_F_REPLACE: idempotent, restores missing routes without flushing the table (no gap for live flows). */
static void tp_reply_ensure(const tp_dyn_t *d)
{
    for (int i = 0; i < d->nrt; i++) {
        if (d->rt[i].fam == AF_INET6 && !g_tp_have6) continue;   /* v6 DNS is intercepted even with IPv6 off */
        NOP(nl_route_add_net(d->rt[i].fam, TP_REPLY_TABLE, d->rt[i].dev, d->rt[i].net, d->rt[i].plen));
    }
}

/* ====================================== live address / hotspot monitor === */

static void refresh_dynamic_locked(void)
{
    if (!g_tp_active) return;
    tp_dyn_t cur;
    collect_dyn(&cur);

    bool v4_changed = cur.n4 != g_dyn.n4 || memcmp(cur.v4, g_dyn.v4, (size_t)cur.n4 * sizeof cur.v4[0]) != 0;
    bool v6_changed = cur.n6 != g_dyn.n6 || memcmp(cur.v6, g_dyn.v6, (size_t)cur.n6 * sizeof cur.v6[0]) != 0;
    bool hs_changed = cur.nhs != g_dyn.nhs || memcmp(cur.hs, g_dyn.hs, (size_t)cur.nhs * sizeof cur.hs[0]) != 0;
    bool rt_changed = cur.nrt != g_dyn.nrt || memcmp(cur.rt, g_dyn.rt, (size_t)cur.nrt * sizeof cur.rt[0]) != 0;

    if (v4_changed || hs_changed) {
        ipt_tx *t = ipt_tx_begin(AF_INET, "mangle");
        if (t) {
            if (v4_changed) fill_local_chain(t, false, &cur);
            if (hs_changed) fill_pre_chain(t, false, g_tp_port, &cur);
            int rc = ipt_tx_commit(t);
            if (rc < 0) log_msg("tproxy: v4 dynamic sync failed: %s", strerror(-rc));
        }
    }
    if (g_tp_have6 && (v6_changed || hs_changed)) {
        ipt_tx *t = ipt_tx_begin(AF_INET6, "mangle");
        if (t) {
            if (v6_changed) fill_local_chain(t, true, &cur);
            if (hs_changed) fill_pre_chain(t, true, g_tp_port, &cur);
            int rc = ipt_tx_commit(t);
            if (rc < 0) log_msg("tproxy: v6 dynamic sync failed: %s", strerror(-rc));
        }
    }
    /* The kernel drops a device's routes in every table when the link goes down or loses its address, but keeps
     * the rule. A hotspot restart that ends with the same subnet looks unchanged here, so re-assert them. */
    if (g_tp_tether) {
        if (rt_changed) tp_reply_sync(&cur);
        else tp_reply_ensure(&cur);
    }
    if (hs_changed && g_tp_icmp) {
        for (int i = 0; i < g_dyn.nhs; i++) fake_icmp_hs_iface(g_dyn.hs[i], g_tp_ipv6, false);
        for (int i = 0; i < cur.nhs; i++) fake_icmp_hs_iface(cur.hs[i], g_tp_ipv6, true);
    }
    if (hs_changed && g_tp_tether) log_msg("tproxy: hotspot interfaces attached: %d", cur.nhs);
    g_dyn = cur;
}

static void tp_monitor_main(int stop_fd)
{
    int nl = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC | SOCK_NONBLOCK, NETLINK_ROUTE);
    if (nl >= 0) {
        struct sockaddr_nl sa = {
            .nl_family = AF_NETLINK,
            .nl_groups = RTMGRP_LINK | RTMGRP_IPV4_IFADDR | RTMGRP_IPV6_IFADDR,
        };
        if (bind(nl, (struct sockaddr *)&sa, sizeof sa) < 0) { close(nl); nl = -1; }
    }
    for (;;) {
        struct pollfd p[2] = { { stop_fd, POLLIN, 0 }, { nl, POLLIN, 0 } };
        int pr = poll(p, nl >= 0 ? 2 : 1, 10000);
        if (pr < 0 && errno != EINTR) break;
        if (p[0].revents) break;
        if (pr > 0 && nl >= 0 && (p[1].revents & POLLIN)) {
            char b[8192];
            while (recv(nl, b, sizeof b, MSG_DONTWAIT) > 0) {}
            for (int i = 0; i < 15; i++) {
                if (worker_wait(stop_fd, 250)) goto out;
                struct pollfd q = { nl, POLLIN, 0 };
                if (poll(&q, 1, 0) <= 0) break;
                while (recv(nl, b, sizeof b, MSG_DONTWAIT) > 0) {}
            }
        }
        pthread_mutex_lock(&g_tp_mu);
        refresh_dynamic_locked();
        pthread_mutex_unlock(&g_tp_mu);
    }
out:
    if (nl >= 0) close(nl);
}

/* ==================================================== public lifecycle === */

int tproxy_apply(int port, const tp_policy *p)
{
    if (port <= 0 || port > 65535 || !p) return 1;
    int rev4 = ipt_probe_target(AF_INET, "TPROXY", 0, 1);
    if (rev4 < 0) {
        log_msg("tproxy: kernel lacks IPv4 xt_TPROXY (%s), switch Root engine to TUN", strerror(-rev4));
        return 1;
    }
    int rev6 = ipt_probe_target(AF_INET6, "TPROXY", 1, 1);
    bool have6 = rev6 >= 0;
    if (p->ipv6 && !have6)
        log_msg("tproxy: kernel lacks IPv6 xt_TPROXY (%s), IPv6 traffic will be blocked", strerror(-rev6));

    tproxy_clear();
    sync_exclude_apps();
    loosen_rpf_for_tproxy();

    pthread_mutex_lock(&g_tp_mu);
    g_tp_port = port;
    g_tp_ipv6 = p->ipv6;
    g_tp_tether = p->tether;
    g_tp_have6 = have6;
    g_tp_root_direct = false;
    g_tp_web_port = webui_port();
    g_tp_nbypass = 0;
    for (int i = 0; i < p->n_bypass && g_tp_nbypass < 8; i++)
        snprintf(g_tp_bypass[g_tp_nbypass++], IF_NAMESIZE, "%.*s", IF_NAMESIZE - 1, p->bypass[i]);

    collect_dyn(&g_dyn);

    /* Policy routing: table 100 -> `local default dev lo` */
    int r4 = nl_route_add_local_default(AF_INET, TP_TABLE);
    if (r4 < 0) {
        pthread_mutex_unlock(&g_tp_mu);
        log_msg("tproxy: cannot add IPv4 local route in table %d: %s", TP_TABLE, strerror(-r4));
        return 1;
    }
    tp_mark_rule(AF_INET, true);

    ipt_tx *t = ipt_tx_begin(AF_INET, "mangle");
    if (!t) {
        NOP(nl_route_flush_table(AF_INET, TP_TABLE));
        pthread_mutex_unlock(&g_tp_mu);
        tproxy_clear();
        log_msg("tproxy: iptables mangle table unavailable");
        return 1;
    }
    build_tproxy_mangle(t, false, port, p, &g_dyn);
    int rc = ipt_tx_commit(t);
    if (rc < 0) {
        NOP(nl_route_flush_table(AF_INET, TP_TABLE));
        pthread_mutex_unlock(&g_tp_mu);
        tproxy_clear();
        log_msg("tproxy: v4 mangle commit failed: %s", strerror(-rc));
        return 1;
    }

    if ((t = ipt_tx_begin(AF_INET, "filter"))) {
        add_input_guard(t, port);
        /* Prevent unproxied TCP/UDP forwarding for hotspot clients when tethering is proxied. */
        if (p->tether) {
            ensure_clean_chain(t, TP_FWD_CHAIN);
            for (int i = 0; i < p->n4; i++)
                NOP(ipt_append(t, TP_FWD_CHAIN, &SPEC(.dst = p->skip4[i], .target = MVT_RETURN)));
            NOP(ipt_append(t, TP_FWD_CHAIN, &SPEC(.proto = IPPROTO_TCP, .target = MVT_REJECT, .reject_with = MVR_TCP_RESET)));
            NOP(ipt_append(t, TP_FWD_CHAIN, &SPEC(.proto = IPPROTO_UDP, .target = MVT_REJECT)));
            ipt_spec jfwd = SPEC(.target = MVT_JUMP, .jump_chain = TP_FWD_CHAIN);
            while (ipt_delete(t, "FORWARD", &jfwd) == 0) {}
            NOP(ipt_insert(t, "FORWARD", 1, &jfwd));
        }
        rc = ipt_tx_commit(t);
        if (rc < 0) log_msg("tproxy: v4 filter commit failed: %s", strerror(-rc));
    }

    /* IPv6: when xt_TPROXY v6 exists, mangle always intercepts :53 DNS (even with enableIPv6 off,
     * so IPv6-DNS-only networks still resolve A records via Xray dns-out). */
    bool dns6_ok = false;
    if (have6 && nl_route_add_local_default(AF_INET6, TP_TABLE) == 0) {
        tp_mark_rule(AF_INET6, true);
        if ((t = ipt_tx_begin(AF_INET6, "mangle"))) {
            build_tproxy_mangle(t, true, port, p, &g_dyn);
            rc = ipt_tx_commit(t);
            if (rc == 0) dns6_ok = true;
            else log_msg("tproxy: v6 mangle commit failed: %s", strerror(-rc));
        }
    }
    g_tp_have6 = dns6_ok;

    if ((t = ipt_tx_begin(AF_INET6, "filter"))) {
        if (dns6_ok) add_input_guard(t, port);
        if (!p->ipv6) add_v6_block_filter(t, p, dns6_ok);
        else if (p->tether) {
            ensure_clean_chain(t, TP_FWD_CHAIN);
            for (int i = 0; i < p->n6; i++)
                NOP(ipt_append(t, TP_FWD_CHAIN, &SPEC(.dst = p->skip6[i], .target = MVT_RETURN)));
            NOP(ipt_append(t, TP_FWD_CHAIN, &SPEC(.proto = IPPROTO_TCP, .target = MVT_REJECT, .reject_with = MVR_TCP_RESET)));
            NOP(ipt_append(t, TP_FWD_CHAIN, &SPEC(.proto = IPPROTO_UDP, .target = MVT_REJECT, .reject_with = MVR_6_NO_ROUTE)));
            ipt_spec jfwd = SPEC(.target = MVT_JUMP, .jump_chain = TP_FWD_CHAIN);
            while (ipt_delete(t, "FORWARD", &jfwd) == 0) {}
            NOP(ipt_insert(t, "FORWARD", 1, &jfwd));
        }
        rc = ipt_tx_commit(t);
        if (rc < 0) log_msg("tproxy: v6 filter commit failed: %s", strerror(-rc));
    }

    if (p->tether) tp_reply_sync(&g_dyn);
    g_tp_active = true;
    log_msg("tproxy: applied on port %d (v4 rev%d, v6 %s, local v4=%d v6=%d, hotspot=%d)",
            port, rev4, dns6_ok ? (p->ipv6 ? "enabled" : "dns-only") : "off",
            g_dyn.n4, g_dyn.n6, g_dyn.nhs);
    pthread_mutex_unlock(&g_tp_mu);

    if (worker_start(&g_tp_wk, "tproxy_monitor", tp_monitor_main) != 0)
        log_msg("tproxy: address monitor thread did not start");
    return 0;
}

void tproxy_fake_icmp_attach(void)
{
    pthread_mutex_lock(&g_tp_mu);
    if (g_tp_active && g_tp_tether) {
        g_tp_icmp = true;
        for (int i = 0; i < g_dyn.nhs; i++) fake_icmp_hs_iface(g_dyn.hs[i], g_tp_ipv6, true);
    }
    pthread_mutex_unlock(&g_tp_mu);
}

void tproxy_webui_sync(int port)
{
    pthread_mutex_lock(&g_tp_mu);
    if (!g_tp_active || port == g_tp_web_port) {
        pthread_mutex_unlock(&g_tp_mu);
        return;
    }
    int old = g_tp_web_port;
    g_tp_web_port = port;
    for (int f = 0; f < 2; f++) {
        if (f && !g_tp_have6) continue;
        ipt_tx *t = ipt_tx_begin(f ? AF_INET6 : AF_INET, "mangle");
        if (!t) continue;
        sync_out_head(t, old, port, g_tp_root_direct);
        (void)ipt_tx_commit(t);
    }
    pthread_mutex_unlock(&g_tp_mu);
}

void tproxy_root_direct(bool on)
{
    pthread_mutex_lock(&g_tp_mu);
    if (!g_tp_active || g_tp_root_direct == on) {
        pthread_mutex_unlock(&g_tp_mu);
        return;
    }
    g_tp_root_direct = on;
    for (int f = 0; f < 2; f++) {
        if (f && !g_tp_have6) continue;
        ipt_tx *t = ipt_tx_begin(f ? AF_INET6 : AF_INET, "mangle");
        if (!t) continue;
        sync_out_head(t, g_tp_web_port, g_tp_web_port, on);
        (void)ipt_tx_commit(t);
    }
    pthread_mutex_unlock(&g_tp_mu);
}

void tproxy_clear(void)
{
    worker_stop(&g_tp_wk);   /* outside g_tp_mu: monitor thread takes g_tp_mu */
    pthread_mutex_lock(&g_tp_mu);
    bool was_active = g_tp_active;
    g_tp_active = false;
    g_tp_have6 = false;
    g_tp_root_direct = false;
    g_tp_icmp = false;
    g_tp_web_port = 0;
    memset(&g_dyn, 0, sizeof g_dyn);

    for (int f = 0; f < 2; f++) {
        int fam = f ? AF_INET6 : AF_INET;
        ipt_tx *t = ipt_tx_begin(fam, "mangle");
        if (t) {
            drop_hook_chain(t, "PREROUTING", TP_PRE_CHAIN);
            drop_hook_chain(t, "OUTPUT", TP_OUT_CHAIN);
            NOP(ipt_flush_chain(t, TP_HS_CHAIN));    NOP(ipt_delete_chain(t, TP_HS_CHAIN));
            NOP(ipt_flush_chain(t, TP_NET_CHAIN));   NOP(ipt_delete_chain(t, TP_NET_CHAIN));
            NOP(ipt_flush_chain(t, TP_LOCAL_CHAIN)); NOP(ipt_delete_chain(t, TP_LOCAL_CHAIN));
            (void)ipt_tx_commit(t);
        }
        if ((t = ipt_tx_begin(fam, "filter"))) {
            drop_hook_chain(t, "INPUT", TP_IN_CHAIN);
            drop_hook_chain(t, "OUTPUT", TP_V6BLK_CHAIN);
            drop_hook_chain(t, "FORWARD", TP_FWD_CHAIN);
            (void)ipt_tx_commit(t);
        }
        tp_mark_rule(fam, false);
        nl_rule rrep = NL_RULE(fam); rrep.pref = TP_REPLY_PREF;
        nl_rule_del_all(&rrep);
    }
    NOP(nl_route_flush_table(AF_INET, TP_REPLY_TABLE));
    NOP(nl_route_flush_table(AF_INET6, TP_REPLY_TABLE));
    if (was_active) {
        NOP(nl_route_flush_table(AF_INET, TP_TABLE));
        NOP(nl_route_flush_table(AF_INET6, TP_TABLE));
    }
    pthread_mutex_unlock(&g_tp_mu);
}
