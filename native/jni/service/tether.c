/* Hotspot support of the "bpf2socks" root engine: the supervisor side.
 *
 * bpf2socks pins its two tc programs (tc_ingress, tc_egress) in BPF_PIN_DIR but does not attach them: "hotspot TC
 * filters are attached by the supervisor". This file is that supervisor, for the hotspot interfaces of the phone:
 *
 *   - clsact + a cls_bpf filter on ingress (client -> phone: the destination is rewritten to a token address and the
 *     bridge port) and on egress (bridge -> client: the source is put back), in our own fixed slot;
 *   - route_localnet / loose rp_filter on the interface, because the token addresses live in 127.128.0.0/9;
 *   - a local route for the IPv6 token prefix, and a policy rule + connected routes so the bridge's replies (source:
 *     the token address) leave through the hotspot interface instead of following Android's default network;
 *   - the FORWARD guard: forwarded traffic is rejected except through interfaces that carry our filters, so a
 *     hotspot that is not covered (name not recognised, attach failed, restart in progress) fails closed.
 *
 * A monitor thread re-checks everything on link / address changes and every 10 s. The filters hold references to the
 * programs of one bridge run: after a bridge restart everything is detached (tether_stop) and attached again
 * (tether_start). Token prefixes and the bridge port are the defaults of bpf2socks (bpf.c does not override them). */
#include "service.h"
#include "ipt.h"
#include "netlink.h"
#include <arpa/inet.h>
#include <errno.h>
#include <linux/bpf.h>
#include <linux/if_ether.h>
#include <linux/pkt_cls.h>
#include <linux/pkt_sched.h>
#include <linux/rtnetlink.h>
#include <net/if.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <unistd.h>

#define TC_PRIO        31990U          /* our slot on the hotspot interfaces: never replaces a foreign filter */
#define TC_HANDLE      0xb2a0U
#define TC_PARENT_IN   TC_H_MAKE(TC_H_CLSACT, TC_H_MIN_INGRESS)
#define TC_PARENT_OUT  TC_H_MAKE(TC_H_CLSACT, TC_H_MIN_EGRESS)
#define PROG_IN        "b2s_tc_in"     /* kernel program names, from bpf2socks' object loader */
#define PROG_OUT       "b2s_tc_out"
#define REPLY_TABLE    105             /* connected routes of the attached interfaces, for the bridge's replies */
#define REPLY_PREF     5027
#define FWD_CHAIN      "MV_BPF_FWD"
#define MARKER         RUN_DIR "/tether.active"
#define MAX_IF         16
#define MAX_RT         64
#define TOKEN4         "127.128.0.0"   /* tokenIpv4Prefix 127.128.0.0/9 (loopback space: needs route_localnet) */
#define TOKEN4_LEN     9
#define TOKEN6         "fd7a:7374:6572:6973::"
#define TOKEN6_LEN     64
#define ANDROID_TABLE_BASE 1000        /* netd: a network's routes live in table 1000 + ifindex */

/* What counts as a hotspot interface. Same selector form as bpf2socks' hotspotInterfaces: an exact name, or a
 * prefix ending in '+'. Interfaces that hold a default route (an upstream network) are never taken, which is what
 * lets the ambiguous wlanN names stay in the list. */
static const char *const SELECTORS[] = {
    "ap+", "swlan+", "softap+", "ap_br_wlan+", "wlan1", "wlan2", "wlan3",
    "rndis+", "ncm+", "usb+", "bt-pan", "eth1", "eth2", "p2p-+",
};
#define N_SELECTORS ((int)(sizeof SELECTORS / sizeof *SELECTORS))

const char *const *tether_selectors(int *n) { *n = N_SELECTORS; return SELECTORS; }

static bool sel_match(const char *sel, const char *name)
{
    size_t n = strlen(sel);
    if (n && sel[n - 1] == '+') return !strncmp(sel, name, n - 1);
    return !strcmp(sel, name);
}

static bool is_tether_name(const char *name)
{
    for (int i = 0; i < N_SELECTORS; i++) if (sel_match(SELECTORS[i], name)) return true;
    return false;
}

/* ================================================================ state === */

typedef struct {
    char name[IF_NAMESIZE];
    unsigned idx;
    bool qdisc_ours;                   /* we created the clsact qdisc, so we remove it again */
    char localnet_prev[8], rpf_prev[8];
} att_t;

typedef struct { int fam; uint8_t addr[16]; int plen; char dev[IF_NAMESIZE]; } rt_t;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;     /* never held together with g_lock: the worker does not take that one */
static worker_t g_wk;
static att_t g_att[MAX_IF];
static int g_natt;
static rt_t g_rt[MAX_RT];
static int g_nrt;
static bool g_guard_on, g_started, g_env_up;
static bool g_guard_valid, g_guard_built_on;                 /* the chain in the kernel matches g_guard_sig / the on-off state */
static char g_guard_sig[MAX_IF * (IF_NAMESIZE + 1) + 1];     /* the interfaces the guard chain was last built for */
static unsigned g_failed[MAX_IF];                            /* ifindexes whose attach failed (reported once) */
static bool g_pin_warned;

/* ================================================================ tc over netlink === */

typedef struct { struct nlmsghdr h; struct tcmsg m; unsigned char a[512]; } tcreq;

static void req_init(tcreq *r, unsigned type, unsigned flags, unsigned ifindex, unsigned parent)
{
    memset(r, 0, sizeof *r);
    r->h.nlmsg_len = NLMSG_LENGTH(sizeof(struct tcmsg));
    r->h.nlmsg_type = type;
    r->h.nlmsg_flags = NLM_F_REQUEST | flags;
    r->h.nlmsg_seq = 1;
    r->m.tcm_family = AF_UNSPEC;
    r->m.tcm_ifindex = (int)ifindex;
    r->m.tcm_parent = parent;
}

static struct rtattr *req_attr(tcreq *r, unsigned type, const void *data, size_t len)
{
    size_t off = NLMSG_ALIGN(r->h.nlmsg_len), end = off + RTA_ALIGN(RTA_LENGTH(len));
    if (end > sizeof *r) return NULL;
    struct rtattr *a = (void *)((unsigned char *)r + off);
    a->rta_type = type; a->rta_len = RTA_LENGTH(len);
    if (len) memcpy(RTA_DATA(a), data, len);
    r->h.nlmsg_len = end;
    return a;
}

static int nl_sock(void)
{
    int fd = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_ROUTE);
    if (fd < 0) return -1;
    struct timeval tv = { .tv_sec = 2 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    return fd;
}

static int nl_send(int fd, const tcreq *r)
{
    struct sockaddr_nl k = { .nl_family = AF_NETLINK };
    return sendto(fd, r, r->h.nlmsg_len, 0, (const struct sockaddr *)&k, sizeof k) < 0 ? -1 : 0;
}

/* 0 or -errno */
static int tc_txn(const tcreq *r)
{
    int fd = nl_sock();
    if (fd < 0) return -errno;
    int rc = nl_send(fd, r) < 0 ? -errno : 1;
    unsigned char buf[4096];
    while (rc == 1) {
        ssize_t n = recv(fd, buf, sizeof buf, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) { rc = -(errno ? errno : EIO); break; }
        int left = (int)n;
        for (struct nlmsghdr *h = (void *)buf; NLMSG_OK(h, (unsigned)left); h = NLMSG_NEXT(h, left)) {
            if (h->nlmsg_type != NLMSG_ERROR || h->nlmsg_len < NLMSG_LENGTH(sizeof(struct nlmsgerr))) continue;
            rc = ((struct nlmsgerr *)NLMSG_DATA(h))->error;     /* 0 = ack, else -errno */
            break;
        }
    }
    close(fd);
    return rc;
}

static long bpf_sys(enum bpf_cmd cmd, union bpf_attr *a, unsigned size) { return syscall(__NR_bpf, cmd, a, size); }

static int prog_open_pin(const char *path)
{
    union bpf_attr a; memset(&a, 0, sizeof a);
    a.pathname = (uint64_t)(uintptr_t)path;
    return (int)bpf_sys(BPF_OBJ_GET, &a, sizeof a);
}

static bool prog_id_is(unsigned id, const char *name)
{
    union bpf_attr a; memset(&a, 0, sizeof a);
    a.prog_id = id;
    int fd = (int)bpf_sys(BPF_PROG_GET_FD_BY_ID, &a, sizeof a);
    if (fd < 0) return false;
    struct bpf_prog_info info; memset(&info, 0, sizeof info);
    memset(&a, 0, sizeof a);
    a.info.bpf_fd = fd; a.info.info_len = sizeof info; a.info.info = (uint64_t)(uintptr_t)&info;
    int rc = (int)bpf_sys(BPF_OBJ_GET_INFO_BY_FD, &a, sizeof a);
    close(fd);
    return rc == 0 && strncmp((const char *)info.name, name, sizeof info.name) == 0;
}

/* State of our slot under `parent`: 0 absent, 1 ours (our program in it), 2 foreign; -errno on error.
 * *total counts every filter under the parent (a clsact we created is only removed when it is empty). */
static int slot_state(unsigned ifindex, unsigned parent, const char *prog, unsigned *total)
{
    tcreq r;
    req_init(&r, RTM_GETTFILTER, NLM_F_DUMP, ifindex, parent);
    int fd = nl_sock();
    if (fd < 0) return -errno;
    if (nl_send(fd, &r) < 0) { int e = errno; close(fd); return -e; }
    int found = 0;
    static __thread unsigned char buf[16384];
    for (;;) {
        ssize_t n = recv(fd, buf, sizeof buf, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) { int e = errno ? errno : EIO; close(fd); return -e; }
        int left = (int)n;
        for (struct nlmsghdr *h = (void *)buf; NLMSG_OK(h, (unsigned)left); h = NLMSG_NEXT(h, left)) {
            if (h->nlmsg_type == NLMSG_DONE) { close(fd); return found; }
            if (h->nlmsg_type == NLMSG_ERROR) {
                int e = h->nlmsg_len >= NLMSG_LENGTH(sizeof(struct nlmsgerr)) ? ((struct nlmsgerr *)NLMSG_DATA(h))->error : -EPROTO;
                close(fd);
                if (e == -EINVAL || e == -ENOENT || e == -ENODEV) return found;     /* no clsact here */
                return e < 0 ? e : -EPROTO;
            }
            if (h->nlmsg_type != RTM_NEWTFILTER || h->nlmsg_len < NLMSG_LENGTH(sizeof(struct tcmsg))) continue;
            struct tcmsg *m = NLMSG_DATA(h);
            if (total) ++*total;
            if (m->tcm_handle != TC_HANDLE || (m->tcm_info >> 16) != TC_PRIO) continue;
            unsigned id = 0, chain = 0; bool bpf_kind = false;
            int al = (int)h->nlmsg_len - (int)NLMSG_LENGTH(sizeof *m);
            for (struct rtattr *a = TCA_RTA(m); RTA_OK(a, al); a = RTA_NEXT(a, al)) {
                if (a->rta_type == TCA_CHAIN && RTA_PAYLOAD(a) == sizeof chain) memcpy(&chain, RTA_DATA(a), sizeof chain);
                if (a->rta_type == TCA_KIND && RTA_PAYLOAD(a) >= 3 && !memcmp(RTA_DATA(a), "bpf", 3)) bpf_kind = true;
                if (a->rta_type != TCA_OPTIONS) continue;
                int ol = RTA_PAYLOAD(a);
                for (struct rtattr *o = RTA_DATA(a); RTA_OK(o, ol); o = RTA_NEXT(o, ol))
                    if (o->rta_type == TCA_BPF_ID && RTA_PAYLOAD(o) == sizeof id) memcpy(&id, RTA_DATA(o), sizeof id);
            }
            if (chain) continue;
            found = 2;
            if (bpf_kind && id && prog_id_is(id, prog)) found = 1;
        }
    }
}

static int filter_add(unsigned ifindex, unsigned parent, int prog_fd, const char *prog_name)
{
    tcreq r;
    req_init(&r, RTM_NEWTFILTER, NLM_F_ACK | NLM_F_CREATE | NLM_F_REPLACE, ifindex, parent);
    r.m.tcm_handle = TC_HANDLE;
    r.m.tcm_info = (TC_PRIO << 16) | htons(ETH_P_ALL);
    req_attr(&r, TCA_KIND, "bpf", 4);
    struct rtattr *opt = req_attr(&r, TCA_OPTIONS, NULL, 0);
    unsigned flags = TCA_BPF_FLAG_ACT_DIRECT;
    if (!opt || !req_attr(&r, TCA_BPF_FD, &prog_fd, sizeof prog_fd) ||
        !req_attr(&r, TCA_BPF_NAME, prog_name, strlen(prog_name) + 1) ||
        !req_attr(&r, TCA_BPF_FLAGS, &flags, sizeof flags)) return -E2BIG;
    opt->rta_len = (unsigned char *)&r + r.h.nlmsg_len - (unsigned char *)opt;
    return tc_txn(&r);
}

static int filter_del(unsigned ifindex, unsigned parent)
{
    tcreq r;
    req_init(&r, RTM_DELTFILTER, NLM_F_ACK, ifindex, parent);
    r.m.tcm_handle = TC_HANDLE;
    r.m.tcm_info = (TC_PRIO << 16) | htons(ETH_P_ALL);
    return tc_txn(&r);
}

/* 0 = clsact present (*created tells whether this call made it), -errno otherwise */
static int clsact_ensure(unsigned ifindex, bool *created)
{
    tcreq r;
    req_init(&r, RTM_NEWQDISC, NLM_F_ACK | NLM_F_CREATE | NLM_F_EXCL, ifindex, TC_H_CLSACT);
    r.m.tcm_handle = TC_H_MAKE(TC_H_CLSACT, 0);
    req_attr(&r, TCA_KIND, "clsact", 7);
    int rc = tc_txn(&r);
    *created = rc == 0;
    return rc == -EEXIST ? 0 : rc;
}

static void clsact_drop_if_empty(unsigned ifindex)
{
    unsigned total = 0;
    if (slot_state(ifindex, TC_PARENT_IN, PROG_IN, &total) < 0 || slot_state(ifindex, TC_PARENT_OUT, PROG_OUT, &total) < 0 || total) return;
    tcreq r;
    req_init(&r, RTM_DELQDISC, NLM_F_ACK, ifindex, TC_H_CLSACT);
    r.m.tcm_handle = TC_H_MAKE(TC_H_CLSACT, 0);
    (void)tc_txn(&r);
}

/* Remove our two filters of an interface (only if they are ours). */
static void detach_idx(unsigned ifindex, bool drop_qdisc)
{
    if (slot_state(ifindex, TC_PARENT_IN, PROG_IN, NULL) == 1) (void)filter_del(ifindex, TC_PARENT_IN);
    if (slot_state(ifindex, TC_PARENT_OUT, PROG_OUT, NULL) == 1) (void)filter_del(ifindex, TC_PARENT_OUT);
    if (drop_qdisc) clsact_drop_if_empty(ifindex);
}

/* ================================================================ interface preparation === */

static void sys_get(const char *path, char *out, size_t cap)
{
    int n = u_read(path, out, cap - 1);
    if (n < 0) n = 0;
    out[n] = 0;
    while (n > 0 && (out[n - 1] == '\n' || out[n - 1] == ' ')) out[--n] = 0;
}

static void prep_iface(att_t *a)
{
    char p[96];
    snprintf(p, sizeof p, "/proc/sys/net/ipv4/conf/%s/route_localnet", a->name);
    sys_get(p, a->localnet_prev, sizeof a->localnet_prev);
    u_write(p, "1");
    snprintf(p, sizeof p, "/proc/sys/net/ipv4/conf/%s/rp_filter", a->name);
    sys_get(p, a->rpf_prev, sizeof a->rpf_prev);
    u_write(p, "2");                    /* loose: the clients' sources are checked against any interface */
}

static void unprep_iface(const att_t *a)
{
    char p[96];
    if (!if_nametoindex(a->name)) return;
    snprintf(p, sizeof p, "/proc/sys/net/ipv4/conf/%s/route_localnet", a->name);
    u_write(p, a->localnet_prev[0] ? a->localnet_prev : "0");
    snprintf(p, sizeof p, "/proc/sys/net/ipv4/conf/%s/rp_filter", a->name);
    if (a->rpf_prev[0]) u_write(p, a->rpf_prev);
}

/* A network with a default route (table 1000 + ifindex in netd) is an upstream, not a hotspot. */
static bool is_upstream(unsigned idx)
{
    return nl_table_has_default(AF_INET, ANDROID_TABLE_BASE + idx) || nl_table_has_default(AF_INET6, ANDROID_TABLE_BASE + idx);
}

static int detect(char names[][IF_NAMESIZE], unsigned *idxs, int max)
{
    struct if_nameindex *all = if_nameindex();
    int n = 0;
    if (!all) return 0;
    for (struct if_nameindex *i = all; i->if_index && n < max; i++) {
        if (!is_tether_name(i->if_name) || !strcmp(i->if_name, TUN_NAME)) continue;
        if (is_upstream(i->if_index)) continue;
        snprintf(names[n], IF_NAMESIZE, "%s", i->if_name);
        idxs[n++] = i->if_index;
    }
    if_freenameindex(all);
    return n;
}

/* ================================================================ reply routing === */

static void net_of(int fam, const uint8_t *addr, int plen, uint8_t *out)
{
    int len = fam == AF_INET ? 4 : 16;
    memset(out, 0, 16);
    for (int i = 0; i < len; i++) {
        int bits = plen - i * 8;
        uint8_t mask = bits >= 8 ? 0xff : bits <= 0 ? 0 : (uint8_t)(0xff << (8 - bits));
        out[i] = addr[i] & mask;
    }
}

static int collect_routes(rt_t *out, int max)
{
    int n = 0;
    for (int i = 0; i < g_natt && n < max; i++) {
        char *t = nl_addr_show(g_att[i].name);
        if (!t) continue;
        for (char *save, *line = strtok_r(t, "\n", &save); line && n < max; line = strtok_r(NULL, "\n", &save)) {
            char ip[64]; int plen, fam;
            const char *p = line;
            while (*p == ' ') p++;
            if (!strncmp(p, "inet6 ", 6)) {
                fam = AF_INET6;
                if (strstr(p, " scope link") || strstr(p, " scope host") || strstr(p, " tentative")) continue;
                if (sscanf(p, "inet6 %63[^/]/%d", ip, &plen) != 2 || plen <= 0 || plen > 120) continue;
            } else if (!strncmp(p, "inet ", 5)) {
                fam = AF_INET;
                if (sscanf(p, "inet %63[^/]/%d", ip, &plen) != 2 || plen <= 0 || plen > 30) continue;
            } else continue;
            uint8_t a[16];
            if (inet_pton(fam, ip, a) != 1) continue;
            rt_t *r = &out[n];
            memset(r, 0, sizeof *r);
            r->fam = fam; r->plen = plen;
            net_of(fam, a, plen, r->addr);
            snprintf(r->dev, sizeof r->dev, "%s", g_att[i].name);
            bool dup = false;
            for (int k = 0; k < n; k++) if (!memcmp(&out[k], r, sizeof *r)) dup = true;
            if (!dup) n++;
        }
        free(t);
    }
    return n;
}

static void reply_rule(int fam, bool on)
{
    nl_rule r = NL_RULE(fam);
    uint8_t pfx[16];
    r.pref = REPLY_PREF; r.table = REPLY_TABLE;
    if (on) {
        if (inet_pton(fam, fam == AF_INET ? TOKEN4 : TOKEN6, pfx) != 1) return;
        r.src = pfx; r.src_len = fam == AF_INET ? TOKEN4_LEN : TOKEN6_LEN;
        int rc = nl_rule_add(&r);
        if (rc < 0 && rc != -EEXIST) log_msg("tether: ip rule (family %d) failed: %s", fam, strerror(-rc));
    } else {
        nl_rule d = NL_RULE(fam); d.pref = REPLY_PREF;
        nl_rule_del_all(&d);
    }
}

static void env_up(void)
{
    if (g_env_up) return;
    uint8_t t6[16];
    if (inet_pton(AF_INET6, TOKEN6, t6) == 1) {
        int rc = nl_route_add_local(AF_INET6, t6, TOKEN6_LEN);
        if (rc < 0) log_msg("tether: local route for the IPv6 token prefix failed: %s", strerror(-rc));
    }
    reply_rule(AF_INET, true);
    reply_rule(AF_INET6, true);
    g_env_up = true;
}

static void env_down(void)
{
    uint8_t t6[16];
    nl_route_flush_table(AF_INET, REPLY_TABLE);
    nl_route_flush_table(AF_INET6, REPLY_TABLE);
    reply_rule(AF_INET, false);
    reply_rule(AF_INET6, false);
    if (inet_pton(AF_INET6, TOKEN6, t6) == 1) (void)nl_route_del_local(AF_INET6, t6, TOKEN6_LEN);
    g_nrt = 0;
    memset(g_rt, 0, sizeof g_rt);
    g_env_up = false;
}

static void routes_sync(void)
{
    rt_t cur[MAX_RT];
    int n = collect_routes(cur, MAX_RT);
    if (n == g_nrt && !memcmp(cur, g_rt, (size_t)n * sizeof *cur)) return;
    nl_route_flush_table(AF_INET, REPLY_TABLE);
    nl_route_flush_table(AF_INET6, REPLY_TABLE);
    for (int i = 0; i < n; i++) {
        int rc = nl_route_add_net(cur[i].fam, REPLY_TABLE, cur[i].dev, cur[i].addr, cur[i].plen);
        if (rc < 0) log_msg("tether: reply route on %s failed: %s", cur[i].dev, strerror(-rc));
    }
    memset(g_rt, 0, sizeof g_rt);
    memcpy(g_rt, cur, (size_t)n * sizeof *cur);
    g_nrt = n;
}

/* ================================================================ forward guard === */

static void guard_build(void)
{
    char sig[sizeof g_guard_sig] = "";
    for (int i = 0; i < g_natt; i++) { strcat(sig, g_att[i].name); strcat(sig, ","); }
    if (g_guard_valid && g_guard_built_on == g_guard_on && (!g_guard_on || !strcmp(sig, g_guard_sig))) return;
    for (int f = 0; f < 2; f++) {
        ipt_tx *t = ipt_tx_begin(f ? AF_INET6 : AF_INET, "filter");
        if (!t) continue;
        ipt_spec j = IPT_SPEC(.target = MVT_JUMP, .jump_chain = FWD_CHAIN);
        while (ipt_delete(t, "FORWARD", &j) == 0) {}
        if (g_guard_on) {
            (void)ipt_new_chain(t, FWD_CHAIN); (void)ipt_flush_chain(t, FWD_CHAIN);
            for (int i = 0; i < g_natt; i++) {
                (void)ipt_append(t, FWD_CHAIN, &IPT_SPEC(.in_if = g_att[i].name, .target = MVT_RETURN));
                (void)ipt_append(t, FWD_CHAIN, &IPT_SPEC(.out_if = g_att[i].name, .target = MVT_RETURN));
            }
            (void)ipt_append(t, FWD_CHAIN, &IPT_SPEC(.target = MVT_REJECT));
            (void)ipt_insert(t, "FORWARD", 1, &j);
        } else {
            (void)ipt_flush_chain(t, FWD_CHAIN); (void)ipt_delete_chain(t, FWD_CHAIN);
        }
        int rc = ipt_tx_commit(t);
        if (rc < 0) log_msg("tether: forward guard failed: %s", strerror(-rc));
    }
    snprintf(g_guard_sig, sizeof g_guard_sig, "%s", sig);
    g_guard_built_on = g_guard_on;
    g_guard_valid = true;
}

/* Called by routing.c: on = reject forwarded traffic except through attached hotspot interfaces. */
void tether_guard(bool on)
{
    pthread_mutex_lock(&g_mu);
    g_guard_on = on;
    g_guard_valid = false;             /* force a rebuild */
    guard_build();
    pthread_mutex_unlock(&g_mu);
}

/* ================================================================ sync === */

static bool failed_has(unsigned idx) { for (int i = 0; i < MAX_IF; i++) if (g_failed[i] == idx) return true; return false; }
static void failed_add(unsigned idx) { for (int i = 0; i < MAX_IF; i++) if (!g_failed[i]) { g_failed[i] = idx; return; } }

static int att_find(const char *name) { for (int i = 0; i < g_natt; i++) if (!strcmp(g_att[i].name, name)) return i; return -1; }

static void att_drop(int i, bool detach)
{
    if (detach && if_nametoindex(g_att[i].name) == g_att[i].idx) detach_idx(g_att[i].idx, g_att[i].qdisc_ours);
    unprep_iface(&g_att[i]);
    log_msg("tether: %s detached", g_att[i].name);
    memmove(&g_att[i], &g_att[i + 1], (size_t)(g_natt - i - 1) * sizeof *g_att);
    g_natt--;
}

static bool attached_ok(const att_t *a)
{
    return slot_state(a->idx, TC_PARENT_IN, PROG_IN, NULL) == 1 && slot_state(a->idx, TC_PARENT_OUT, PROG_OUT, NULL) == 1;
}

static int attach_new(const char *name, unsigned idx, int in_fd, int out_fd, bool quiet)
{
    att_t a; memset(&a, 0, sizeof a);
    snprintf(a.name, sizeof a.name, "%.*s", IF_NAMESIZE - 1, name); a.idx = idx;
    int s_in = slot_state(idx, TC_PARENT_IN, PROG_IN, NULL), s_out = slot_state(idx, TC_PARENT_OUT, PROG_OUT, NULL);
    if (s_in == 2 || s_out == 2) { if (!quiet) log_msg("tether: %s: our tc slot (prio %u) is held by another filter, not touching it", name, TC_PRIO); return -EBUSY; }
    int rc = clsact_ensure(idx, &a.qdisc_ours);
    if (rc < 0) { if (!quiet) log_msg("tether: %s: clsact failed: %s", name, strerror(-rc)); return rc; }
    prep_iface(&a);
    if ((rc = filter_add(idx, TC_PARENT_IN, in_fd, PROG_IN)) < 0 || (rc = filter_add(idx, TC_PARENT_OUT, out_fd, PROG_OUT)) < 0) {
        if (!quiet) log_msg("tether: %s: attaching the tc filters failed: %s", name, strerror(-rc));
        detach_idx(idx, a.qdisc_ours);
        unprep_iface(&a);
        return rc;
    }
    g_att[g_natt++] = a;
    log_msg("tether: %s (ifindex %u) attached", name, idx);
    return 0;
}

/* One pass: detach what vanished or lost its filters, attach what appeared. Returns -errno when the bridge's pins
 * cannot be opened (the engine is not running). */
static int sync_all(void)
{
    char names[MAX_IF][IF_NAMESIZE]; unsigned idxs[MAX_IF];
    int n = detect(names, idxs, MAX_IF);

    for (int i = g_natt - 1; i >= 0; i--) {
        int k = -1;
        for (int j = 0; j < n; j++) if (!strcmp(names[j], g_att[i].name) && idxs[j] == g_att[i].idx) k = j;
        if (k < 0) att_drop(i, true);
        else if (!attached_ok(&g_att[i])) { log_msg("tether: %s lost its filters", g_att[i].name); att_drop(i, true); }
    }
    int in_fd = -1, out_fd = -1, rc = 0;
    for (int i = 0; i < MAX_IF; i++) {            /* forget failures of interfaces that are gone */
        bool seen = false;
        for (int j = 0; j < n; j++) if (idxs[j] == g_failed[i]) seen = true;
        if (!seen) g_failed[i] = 0;
    }
    for (int j = 0; j < n; j++) {
        if (att_find(names[j]) >= 0 || g_natt >= MAX_IF) continue;
        if (in_fd < 0) {
            in_fd = prog_open_pin(BPF_PIN_DIR "/tc_ingress");
            out_fd = prog_open_pin(BPF_PIN_DIR "/tc_egress");
            if (in_fd < 0 || out_fd < 0) {
                rc = -errno;
                if (!g_pin_warned) log_msg("tether: the bridge's tc programs are not pinned (%s): hotspot clients stay rejected", strerror(-rc));
                g_pin_warned = true;
                break;
            }
        }
        bool known_bad = failed_has(idxs[j]);
        if (attach_new(names[j], idxs[j], in_fd, out_fd, known_bad) < 0 && !known_bad) failed_add(idxs[j]);
    }
    if (in_fd >= 0) close(in_fd);
    if (out_fd >= 0) close(out_fd);

    if (g_natt > 0) { env_up(); routes_sync(); }
    else if (g_env_up) env_down();
    guard_build();
    return rc;
}

/* ================================================================ monitor === */

static void monitor_main(int stop_fd)
{
    int nl = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC | SOCK_NONBLOCK, NETLINK_ROUTE);
    if (nl >= 0) {
        struct sockaddr_nl sa = { .nl_family = AF_NETLINK, .nl_groups = RTMGRP_LINK | RTMGRP_IPV4_IFADDR | RTMGRP_IPV6_IFADDR };
        if (bind(nl, (struct sockaddr *)&sa, sizeof sa) < 0) { close(nl); nl = -1; }
    }
    if (nl < 0) log_msg("tether: no link notifications (%s), checking every 10 s", strerror(errno));
    for (;;) {
        struct pollfd p[2] = { { stop_fd, POLLIN, 0 }, { nl, POLLIN, 0 } };
        int pr = poll(p, nl >= 0 ? 2 : 1, 10000);
        if (pr < 0 && errno != EINTR) break;
        if (p[0].revents) break;
        if (pr > 0 && nl >= 0 && (p[1].revents & POLLIN)) {
            char b[8192];
            while (recv(nl, b, sizeof b, MSG_DONTWAIT) > 0) {}
            /* debounce: bringing a hotspot up emits a burst of link / address messages */
            for (int i = 0; i < 20; i++) {
                if (worker_wait(stop_fd, 300)) goto out;
                struct pollfd q = { nl, POLLIN, 0 };
                if (poll(&q, 1, 0) <= 0) break;
                while (recv(nl, b, sizeof b, MSG_DONTWAIT) > 0) {}
            }
        }
        pthread_mutex_lock(&g_mu);
        if (g_started) (void)sync_all();
        pthread_mutex_unlock(&g_mu);
    }
out:
    if (nl >= 0) close(nl);
}

/* ================================================================ lifecycle === */

/* After the bridge is up: attach the filters to the hotspot interfaces that exist now and keep watching. A hotspot
 * switched on later is picked up by the monitor. Returns 0, or -1 when the bridge's tc programs are missing. */
int tether_start(void)
{
    worker_stop(&g_wk);
    pthread_mutex_lock(&g_mu);
    g_pin_warned = false;
    memset(g_failed, 0, sizeof g_failed);
    u_mkdir_p(RUN_DIR, 0700);
    u_write(MARKER, "1");
    g_started = true;
    int rc = sync_all();
    pthread_mutex_unlock(&g_mu);
    if (worker_start(&g_wk, "tether_monitor", monitor_main) != 0) log_msg("tether: monitor thread did not start");
    return rc < 0 ? -1 : 0;
}

/* Detach everything we attached (also what a crashed service left: the marker file says there may be something).
 * The forward guard stays as it is, now without any exception, until tether_guard(false). */
void tether_stop(void)
{
    worker_stop(&g_wk);                          /* never with g_lock held; takes g_mu itself */
    pthread_mutex_lock(&g_mu);
    bool stale = g_started || u_exists(MARKER);
    g_started = false;
    if (stale) {
        for (int i = g_natt - 1; i >= 0; i--) att_drop(i, true);
        /* tracking is lost after a crash: sweep every interface for a filter in our slot */
        struct if_nameindex *all = if_nameindex();
        if (all) {
            for (struct if_nameindex *i = all; i->if_index; i++)
                if (strcmp(i->if_name, "lo")) detach_idx(i->if_index, false);
            if_freenameindex(all);
        }
        env_down();
        unlink(MARKER);
    }
    guard_build();
    pthread_mutex_unlock(&g_mu);
}
