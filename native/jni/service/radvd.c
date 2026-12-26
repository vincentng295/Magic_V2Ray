/* Router Advertisements for hotspot clients, for the IPv6 decoy on an upstream without IPv6.
 *
 * Android's tethering only shares IPv6 it learned from the upstream network, so the decoy address of ula.c never
 * reaches the clients. While the decoy is on (with tethering) and the upstream has no IPv6 of its own, every hotspot
 * interface gets <RA_BASE + ifindex>::1/64 and RAs for that /64 with this phone as the router. The engines capture
 * the clients' traffic exactly as they do IPv4; replies find the clients through rule RA_PREF -> table RA_TABLE.
 * As soon as the upstream or Android provides IPv6, the prefix is withdrawn (lifetimes 0). */
#include "service.h"
#include "netlink.h"
#include <arpa/inet.h>
#include <errno.h>
#include <net/if.h>
#include <netinet/icmp6.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define RA_BASE          "2001:db8:6875:7400::"   /* /56; the low byte of the /64 = ifindex */
#define RA_DECOY         "2001:db8:"              /* text prefix of every address that is ours */
#define RA_DNS           "2606:4700:4700::1111"   /* never reached directly: port 53 of clients is captured */
#define RA_TABLE         107
#define RA_PREF          985                      /* before the tproxy mark rule (990) */
#define ANDROID_TABLE_BASE 1000
#define MAX_IF           8
#define INTERVAL_S       60
#define ROUTER_LIFE_S    600
#define VALID_S          3600
#define PREFERRED_S      1800

typedef struct { char name[IF_NAMESIZE]; unsigned idx; } ra_if;

static worker_t g_wk;
static ra_if g_if[MAX_IF];             /* only touched by the worker, or while it is stopped */
static int g_nif;
static char g_bypass[8][IF_NAMESIZE];
static int g_nbypass;

static void prefix_of(unsigned idx, struct in6_addr *a)
{
    inet_pton(AF_INET6, RA_BASE, a);
    a->s6_addr[7] = (uint8_t)idx;
}

/* true when `dev` holds a global IPv6 address that is not one of our decoys */
static bool has_real_v6(const char *dev)
{
    char list[512] = "";
    if (nl_addr_list_v6(dev, list, sizeof list) <= 0) return false;
    for (char *save, *a = strtok_r(list, " ", &save); a; a = strtok_r(NULL, " ", &save))
        if ((a[0] == '2' || a[0] == '3') && a[4] == ':' && strncmp(a, RA_DECOY, strlen(RA_DECOY))) return true;
    return false;
}

/* A hotspot has a private IPv4 address of its own; a Wi-Fi Direct group owner is always 192.168.49.1. */
static bool serves_ipv4(const char *dev)
{
    char ip[64] = "";
    if (!nl_addr_first_v4(dev, ip, sizeof ip)) return false;
    if (!strncmp(dev, "p2p", 3)) return !strncmp(ip, "192.168.49.1", 12) && (ip[12] == 0 || ip[12] == '/');
    return true;
}

static bool is_candidate(const char *name, unsigned idx)
{
    int n = 0;
    const char *const *sel = tether_selectors(&n);
    bool match = false;
    for (int i = 0; i < n && !match; i++) {
        size_t len = strlen(sel[i]);
        match = len && sel[i][len - 1] == '+' ? !strncmp(sel[i], name, len - 1) : !strcmp(sel[i], name);
    }
    if (!match || !strcmp(name, TUN_NAME)) return false;
    for (int i = 0; i < g_nbypass; i++) if (!strcmp(g_bypass[i], name)) return false;
    /* a network with a default route is an upstream: RAs there would be rogue ones */
    if (nl_table_has_default(AF_INET, ANDROID_TABLE_BASE + idx) || nl_table_has_default(AF_INET6, ANDROID_TABLE_BASE + idx))
        return false;
    return serves_ipv4(name) && !has_real_v6(name);
}

static int detect(ra_if *out)
{
    char up[IF_NAMESIZE] = "";
    if (get_upstream_interface(up, sizeof up) == 0 && has_real_v6(up)) return 0;
    struct if_nameindex *all = if_nameindex();
    if (!all) return 0;
    int n = 0;
    for (struct if_nameindex *i = all; i->if_index && n < MAX_IF; i++) {
        if (!strcmp(i->if_name, up) || !is_candidate(i->if_name, i->if_index)) continue;
        snprintf(out[n].name, sizeof out[n].name, "%s", i->if_name);
        out[n++].idx = i->if_index;
    }
    if_freenameindex(all);
    return n;
}

/* alive = false withdraws: router and prefix lifetimes 0 */
static void send_ra(int fd, const ra_if *ifc, bool alive)
{
    struct {
        struct nd_router_advert h;
        struct { uint8_t type, len, plen, flags; uint32_t valid, preferred, reserved; struct in6_addr prefix; } pi;
        struct { uint8_t type, len; uint16_t reserved; uint32_t life; struct in6_addr dns; } rdnss;
        struct { uint8_t type, len, mac[6]; } slla;
    } __attribute__((packed)) p;
    memset(&p, 0, sizeof p);
    p.h.nd_ra_type = ND_ROUTER_ADVERT;
    p.h.nd_ra_curhoplimit = 64;
    p.h.nd_ra_router_lifetime = htons(alive ? ROUTER_LIFE_S : 0);
    p.pi.type = ND_OPT_PREFIX_INFORMATION; p.pi.len = 4; p.pi.plen = 64;
    p.pi.flags = ND_OPT_PI_FLAG_ONLINK | ND_OPT_PI_FLAG_AUTO;
    p.pi.valid = htonl(alive ? VALID_S : 0);
    p.pi.preferred = htonl(alive ? PREFERRED_S : 0);
    struct in6_addr pfx;                       /* the packet is packed: build aligned, then copy */
    prefix_of(ifc->idx, &pfx);
    memcpy(&p.pi.prefix, &pfx, sizeof pfx);
    p.rdnss.type = 25; p.rdnss.len = 3;
    p.rdnss.life = htonl(alive ? ROUTER_LIFE_S : 0);
    struct in6_addr dns;
    inet_pton(AF_INET6, RA_DNS, &dns);
    memcpy(&p.rdnss.dns, &dns, sizeof dns);

    size_t len = sizeof p - sizeof p.slla;
    struct ifreq ifr; memset(&ifr, 0, sizeof ifr);
    snprintf(ifr.ifr_name, sizeof ifr.ifr_name, "%.*s", IFNAMSIZ - 1, ifc->name);
    if (ioctl(fd, SIOCGIFHWADDR, &ifr) == 0 && ifr.ifr_hwaddr.sa_family == 1 /* ARPHRD_ETHER */) {
        p.slla.type = ND_OPT_SOURCE_LINKADDR; p.slla.len = 1;
        memcpy(p.slla.mac, ifr.ifr_hwaddr.sa_data, 6);
        len = sizeof p;
    }
    struct sockaddr_in6 to = { .sin6_family = AF_INET6, .sin6_scope_id = ifc->idx };
    inet_pton(AF_INET6, "ff02::1", &to.sin6_addr);
    if (setsockopt(fd, IPPROTO_IPV6, IPV6_MULTICAST_IF, &ifc->idx, sizeof ifc->idx) < 0 ||
        sendto(fd, &p, len, 0, (struct sockaddr *)&to, sizeof to) < 0)
        LOGD("radvd: %s: %s", ifc->name, strerror(errno));
}

static void if_setup(int fd, const ra_if *ifc)
{
    struct in6_addr pfx, self;
    prefix_of(ifc->idx, &pfx);
    self = pfx; self.s6_addr[15] = 1;
    if (!nl_addr_has(AF_INET6, ifc->name, &self, 64)) {
        int rc = nl_addr_add(AF_INET6, ifc->name, &self, 64, NL_ADDR_NODAD, true);
        if (rc < 0) log_msg("radvd: %s: address failed: %s", ifc->name, strerror(-rc));
    }
    int rc = nl_route_add_net(AF_INET6, RA_TABLE, ifc->name, &pfx, 64);
    if (rc < 0) log_msg("radvd: %s: route failed: %s", ifc->name, strerror(-rc));
    struct ipv6_mreq m = { .ipv6mr_interface = ifc->idx };           /* Router Solicitations */
    inet_pton(AF_INET6, "ff02::2", &m.ipv6mr_multiaddr);
    (void)setsockopt(fd, IPPROTO_IPV6, IPV6_JOIN_GROUP, &m, sizeof m);
}

static void if_teardown(int fd, const ra_if *ifc)
{
    if (if_nametoindex(ifc->name) != ifc->idx) return;       /* gone, its address and route with it */
    if (fd >= 0) {
        send_ra(fd, ifc, false);
        struct ipv6_mreq m = { .ipv6mr_interface = ifc->idx };
        inet_pton(AF_INET6, "ff02::2", &m.ipv6mr_multiaddr);
        (void)setsockopt(fd, IPPROTO_IPV6, IPV6_LEAVE_GROUP, &m, sizeof m);
    }
    struct in6_addr self;
    prefix_of(ifc->idx, &self); self.s6_addr[15] = 1;
    nl_addr_del(AF_INET6, ifc->name, &self, 64);
}

static void rule_set(bool on)
{
    nl_rule d = NL_RULE(AF_INET6); d.pref = RA_PREF;
    nl_rule_del_all(&d);
    if (!on) return;
    struct in6_addr base;
    inet_pton(AF_INET6, RA_BASE, &base);
    nl_rule r = NL_RULE(AF_INET6);
    r.pref = RA_PREF; r.table = RA_TABLE; r.dst = &base; r.dst_len = 56;
    int rc = nl_rule_add(&r);
    if (rc < 0 && rc != -EEXIST) log_msg("radvd: ip rule failed: %s", strerror(-rc));
}

/* true when the set of served interfaces changed */
static bool sync_ifaces(int fd)
{
    ra_if cur[MAX_IF];
    int n = detect(cur);
    bool changed = false;
    for (int i = 0; i < g_nif; i++) {
        bool keep = false;
        for (int j = 0; j < n; j++) if (cur[j].idx == g_if[i].idx && !strcmp(cur[j].name, g_if[i].name)) keep = true;
        if (!keep) { if_teardown(fd, &g_if[i]); log_msg("radvd: %s: IPv6 decoy withdrawn", g_if[i].name); changed = true; }
    }
    for (int j = 0; j < n; j++) {
        bool had = false;
        for (int i = 0; i < g_nif; i++) if (cur[j].idx == g_if[i].idx && !strcmp(cur[j].name, g_if[i].name)) had = true;
        if (!had) { log_msg("radvd: %s: advertising the IPv6 decoy", cur[j].name); changed = true; }
        if_setup(fd, &cur[j]);             /* every pass: netd may have flushed the address */
    }
    memcpy(g_if, cur, (size_t)n * sizeof *cur);
    g_nif = n;
    if (changed) rule_set(n > 0);
    return changed;
}

static int64_t now_s(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec;
}

static void radvd_main(int stop_fd)
{
    int fd = socket(AF_INET6, SOCK_RAW | SOCK_CLOEXEC | SOCK_NONBLOCK, IPPROTO_ICMPV6);
    if (fd < 0) { log_msg("radvd: raw socket failed: %s", strerror(errno)); return; }
    int hops = 255, off = 0;                          /* receivers drop RAs with any other hop limit */
    setsockopt(fd, IPPROTO_IPV6, IPV6_MULTICAST_HOPS, &hops, sizeof hops);
    setsockopt(fd, IPPROTO_IPV6, IPV6_MULTICAST_LOOP, &off, sizeof off);
    struct icmp6_filter f;
    ICMP6_FILTER_SETBLOCKALL(&f);
    ICMP6_FILTER_SETPASS(ND_ROUTER_SOLICIT, &f);
    setsockopt(fd, IPPROTO_ICMPV6, ICMP6_FILTER, &f, sizeof f);

    int64_t next_ra = 0;
    for (;;) {
        if (sync_ifaces(fd)) next_ra = 0;
        if (now_s() >= next_ra) {
            for (int i = 0; i < g_nif; i++) send_ra(fd, &g_if[i], true);
            next_ra = now_s() + INTERVAL_S;
        }
        struct pollfd p[2] = { { stop_fd, POLLIN, 0 }, { fd, POLLIN, 0 } };
        if (poll(p, 2, 5000) < 0 && errno != EINTR) break;
        if (p[0].revents) break;
        if (p[1].revents) {                            /* a solicitation: answer all interfaces at once */
            uint8_t buf[512];
            while (recv(fd, buf, sizeof buf, 0) > 0) {}
            next_ra = 0;
            if (worker_wait(stop_fd, 500)) break;      /* rate limit */
        }
    }
    for (int i = 0; i < g_nif; i++) if_teardown(fd, &g_if[i]);
    g_nif = 0;
    rule_set(false);
    nl_route_flush_table(AF_INET6, RA_TABLE);
    close(fd);
}

void radvd_stop(void)
{
    worker_stop(&g_wk);
    rule_set(false);                                    /* also sweeps what a crashed run left behind */
    nl_route_flush_table(AF_INET6, RA_TABLE);
}

void radvd_start(const char *const *bypass, int n)
{
    worker_stop(&g_wk);
    g_nbypass = 0;
    for (int i = 0; i < n && g_nbypass < 8; i++) snprintf(g_bypass[g_nbypass++], IF_NAMESIZE, "%.*s", IF_NAMESIZE - 1, bypass[i]);
    if (worker_start(&g_wk, "radvd", radvd_main) != 0) log_msg("radvd: thread did not start");
}
