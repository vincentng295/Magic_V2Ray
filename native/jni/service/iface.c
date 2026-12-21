/* Interface + policy-routing helpers and the route-event monitor
 * (service.sh sections 4 and 6: monitor_net_interfaces). */
#include "service.h"
#include "netlink.h"
#include <arpa/inet.h>
#include <errno.h>
#include <linux/fib_rules.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

static worker_t g_mon;

int read_table_index(const char *iface)
{
    FILE *f = fopen(RT_TABLES_PATH, "r");
    char name[128]; int idx, found = -1;
    if (!f || !iface || !*iface) { if (f) fclose(f); return -1; }
    while (fscanf(f, "%d %127s", &idx, name) == 2)
        if (!strcmp(name, iface)) { found = idx; break; }
    fclose(f);
    return found;
}

static bool table_name(int id, char *out, size_t cap)
{
    FILE *f = fopen(RT_TABLES_PATH, "r");
    char name[128]; int idx;
    if (f) {
        while (fscanf(f, "%d %127s", &idx, name) == 2)
            if (idx == id) { fclose(f); snprintf(out, cap, "%s", name); return true; }
        fclose(f);
    }
    const char *d = id == 254 ? "main" : id == 255 ? "local" : id == 253 ? "default" : NULL;
    if (!d) return false;
    snprintf(out, cap, "%s", d);
    return true;
}

/* log a failure reason only when it changes (called from timers and every network event) */
static char g_why[128];
static void why(const char *fmt, ...)
{
    char b[128]; va_list ap;
    va_start(ap, fmt); vsnprintf(b, sizeof b, fmt, ap); va_end(ap);
    if (strcmp(b, g_why)) { snprintf(g_why, sizeof g_why, "%s", b); log_msg("%s", b); }
}

/* netd names each network's routing table after its interface (rt_tables) and numbers it
 * 1000 + ifindex. rt_tables can be missing or mid-rewrite while netd reconfigures, so fall
 * back to the numbering instead of giving up. */
static bool iface_for_table(int tbl, char *out, size_t cap)
{
    if (table_name(tbl, out, cap)) return true;
    char n[IF_NAMESIZE];
    if (tbl > 1000 && if_indextoname((unsigned)(tbl - 1000), n)) { snprintf(out, cap, "%s", n); return true; }
    return false;
}

/* routing table netd uses for an interface */
int table_for_iface(const char *iface)
{
    int idx = read_table_index(iface);
    if (idx >= 0) return idx;
    unsigned ix = iface ? if_nametoindex(iface) : 0;
    return ix ? (int)(1000 + ix) : -1;
}

int get_active_interface(char *out, size_t cap)
{
    int tbl = nl_default_table();
    if (tbl < 0) { why("active interface: no default-network rule found"); return -1; }
    if (!iface_for_table(tbl, out, cap)) { why("active interface: routing table %d has no interface name", tbl); return -1; }
    g_why[0] = 0;
    return 0;
}

/* ---- xray's egress: `ip rule pref RULE_PRIORITY uidrange MV_XRAY_UID lookup <table of the upstream>` ----
 * xray has no fwmark any more: it runs as MV_XRAY_UID and is RETURNed first in XRAY_MARK. A VPN's uidrange rule
 * covers that uid too, so the rule below is ALWAYS installed (settings "upstreamIface": auto = the physical network
 * Android reports, or a pinned interface name); at pref 1000 it comes before every VPN rule. */

/* rules of builds that ran xray as MV_XRAY_LEGACY_UID: drop them on upgrade without a reboot */
static void remove_legacy_uid_rules(void)
{
    static const uint32_t prefs[] = { RULE_PRIORITY, RULE_BACKUP_PRIORITY };
    for (int i = 0; i < 2; i++) {
        nl_rule r4 = NL_RULE(AF_INET), r6 = NL_RULE(AF_INET6);
        r4.has_uid = r6.has_uid = true;
        r4.uid_lo = r4.uid_hi = r6.uid_lo = r6.uid_hi = MV_XRAY_LEGACY_UID;
        r4.pref = r6.pref = prefs[i];
        nl_rule_del_all(&r4); nl_rule_del_all(&r6);
    }
}

void remove_uid_rule(void)
{
    remove_legacy_uid_rules();
    nl_rule r4 = NL_RULE(AF_INET), r6 = NL_RULE(AF_INET6);
    r4.has_uid = r6.has_uid = true; r4.uid_lo = r4.uid_hi = r6.uid_lo = r6.uid_hi = MV_XRAY_UID;
    r4.pref = r6.pref = RULE_PRIORITY;
    nl_rule_del_all(&r4); nl_rule_del_all(&r6);
    /* upgrade without reboot: the old fwmark 255 rule of previous builds (same pref) */
    nl_rule o4 = NL_RULE(AF_INET), o6 = NL_RULE(AF_INET6);
    o4.has_mark = o6.has_mark = true; o4.mark = o6.mark = 255; o4.pref = o6.pref = RULE_PRIORITY;
    nl_rule_del_all(&o4); nl_rule_del_all(&o6);
}

static bool uid_rule_present(int fam, int table)
{
    return nl_uid_rule_exists(fam, RULE_PRIORITY, MV_XRAY_UID, table);
}

/* No physical network: `uidrange MV_XRAY_UID unreachable` at the same pref, so xray's sockets fail at once with
 * ENETUNREACH instead of leaking into a VPN's table or a stale one. Replaced as soon as a network is found. */
static int apply_uid_unreachable(void)
{
    if (uid_rule_present(AF_INET, NL_TABLE_UNREACH) && uid_rule_present(AF_INET6, NL_TABLE_UNREACH)) return 0;
    remove_uid_rule();
    nl_rule r4 = NL_RULE(AF_INET), r6 = NL_RULE(AF_INET6);
    r4.has_uid = r6.has_uid = true; r4.uid_lo = r4.uid_hi = r6.uid_lo = r6.uid_hi = MV_XRAY_UID;
    r4.pref = r6.pref = RULE_PRIORITY; r4.action = r6.action = FR_ACT_UNREACHABLE;
    int a4 = nl_rule_add(&r4), a6 = nl_rule_add(&r6);
    if (a4 < 0 && a4 != -EEXIST) log_msg("uid rule v4 (unreachable) add failed: %s", strerror(-a4));
    if (a6 < 0 && a6 != -EEXIST) log_msg("uid rule v6 (unreachable) add failed: %s", strerror(-a6));
    if (!uid_rule_present(AF_INET, NL_TABLE_UNREACH)) { log_msg("uid %u unreachable rule NOT present in kernel after add", (unsigned)MV_XRAY_UID); return -1; }
    log_msg("no network: uid %u -> unreachable", (unsigned)MV_XRAY_UID);
    return 0;
}

/* iface == NULL / "" : no physical network at all -> unreachable rule. Returns 0 when the wanted state holds. */
int apply_uid_rule(const char *iface)
{
    if (!iface || !*iface) return apply_uid_unreachable();
    /* Never point the rule at our own TUN: that would loop xray's egress. */
    if (!strcmp(iface, TUN_NAME)) { log_msg("ignoring %s as upstream interface", TUN_NAME); return -1; }
    int idx = table_for_iface(iface);
    if (idx < 0) { log_msg("no routing table for interface %s; uid rule not applied", iface); return -1; }
    remove_uid_rule();
    nl_rule r4 = NL_RULE(AF_INET), r6 = NL_RULE(AF_INET6);
    r4.has_uid = r6.has_uid = true; r4.uid_lo = r4.uid_hi = r6.uid_lo = r6.uid_hi = MV_XRAY_UID;
    r4.table = r6.table = idx; r4.pref = r6.pref = RULE_PRIORITY;
    int a4 = nl_rule_add(&r4), a6 = nl_rule_add(&r6);
    if (a4 < 0 && a4 != -EEXIST) log_msg("uid rule v4 (pref %d uid %u -> table %d) add failed: %s", RULE_PRIORITY, (unsigned)MV_XRAY_UID, idx, strerror(-a4));
    if (a6 < 0 && a6 != -EEXIST) log_msg("uid rule v6 (pref %d uid %u -> table %d) add failed: %s", RULE_PRIORITY, (unsigned)MV_XRAY_UID, idx, strerror(-a6));
    /* Trust the kernel, not the return code: only claim success when the rule is really there. */
    if (!uid_rule_present(AF_INET, idx)) {
        log_msg("uid %u -> table %d (%s): rule NOT present in kernel after add", (unsigned)MV_XRAY_UID, idx, iface);
        return -1;
    }
    log_msg("applied uid %u -> table %d (%s)", (unsigned)MV_XRAY_UID, idx, iface);
    return 0;
}

/* ---- upstream detection when netd has no default network (yet) -------------------------
 * Wi-Fi off -> mobile: netd drops the "fwmark 0x0/0xffff iif lo lookup <wlan>" default rule
 * at once, but the mobile network only becomes the default a while later (it is often still
 * unvalidated, and the validation probes themselves go through our tun -> xray -> mark 0xff).
 * With the default rule missing the mark rule used to stay on the dead Wi-Fi table, xray had
 * no route out, the system saw a data stall and reset the radio (data + calls gone until
 * airplane mode). So when there is no default rule, pick the best network netd has already
 * set up: one with an "implicit select" rule (pref 23000, i.e. a normal unrestricted network;
 * IMS/MMS networks have none) whose table really holds a default route. */
#define NETD_IMPLICIT_PREF 23000

static bool is_mobile_name(const char *n)
{
    if (!strncmp(n, "v4-", 3)) n += 3;
    return !strncmp(n, "rmnet", 5) || !strncmp(n, "r_rmnet", 7) ||
           !strncmp(n, "ccmni", 5) || !strncmp(n, "ccemni", 6) || !strncmp(n, "cc2mni", 6) ||
           !strncmp(n, "pdp", 3)   || !strncmp(n, "wwan", 4)   || !strncmp(n, "seth", 4) ||
           !strncmp(n, "usb_rmnet", 9);
}

static bool is_iface_up(const char *n)
{
    int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (s < 0) return true;
    struct ifreq ifr;
    memset(&ifr, 0, sizeof ifr);
    snprintf(ifr.ifr_name, sizeof ifr.ifr_name, "%.*s", (int)sizeof ifr.ifr_name - 1, n);
    bool up = ioctl(s, SIOCGIFFLAGS, &ifr) == 0 && (ifr.ifr_flags & IFF_UP) != 0;
    close(s);
    return up;
}

static bool table_usable(int tbl)
{
    return tbl > 0 && (nl_table_has_default(AF_INET, (uint32_t)tbl) || nl_table_has_default(AF_INET6, (uint32_t)tbl));
}

static int fallback_upstream(char *out, size_t cap)
{
    struct if_nameindex *ni = if_nameindex();
    char mobile[IF_NAMESIZE] = "", other[IF_NAMESIZE] = "";
    if (!ni) return -1;
    for (struct if_nameindex *i = ni; i->if_index && i->if_name; i++) {
        const char *n = i->if_name;
        if (!strcmp(n, "lo") || !strcmp(n, TUN_NAME) || !strncmp(n, "dummy", 5) || !strncmp(n, "tun", 3)) continue;
        if (!is_iface_up(n)) continue;
        int tbl = table_for_iface(n);
        if (tbl < 0 || !nl_rule_exists(AF_INET, NETD_IMPLICIT_PREF, false, 0, tbl)) continue;
        if (!table_usable(tbl)) continue;
        if (is_mobile_name(n)) { if (!mobile[0]) snprintf(mobile, sizeof mobile, "%s", n); }
        else if (!other[0]) snprintf(other, sizeof other, "%s", n);
    }
    if_freenameindex(ni);
    const char *pick = other[0] ? other : mobile;
    if (!pick[0]) return -1;
    snprintf(out, cap, "%s", pick);
    return 0;
}

/* ---- "auto": always pin xray to the physical network Android itself reports ----
 * (this is what the former "Auto (Workaround)" did; it is now the only auto mode). Covers ROMs / VPN setups where
 * netd's default rule is missing or misleading, and keeps xray off every VPN's uidrange. app_process takes about a
 * second, so it runs outside g_lock and the answer is cached. */
static pthread_mutex_t g_real_mu = PTHREAD_MUTEX_INITIALIZER;
static char g_real[IF_NAMESIZE];
static int64_t g_real_at;

/* "auto_workaround" is the value of the removed option: it means auto now */
static bool want_is_auto(const char *want)
{
    return !want[0] || !strcmp(want, "auto") || !strcmp(want, "auto_workaround");
}

static bool is_auto_mode(void)
{
    char want[64];
    settings_query("upstreamIface", want, sizeof want);
    return want_is_auto(want);
}

void real_iface_refresh(void)
{
    char apk[512], res[64] = "";
    char act[64];
    /* a pinned interface only needs Java for the backup rule, once netd offers nothing */
    if (!is_auto_mode() && (get_active_interface(act, sizeof act) == 0 || fallback_upstream(act, sizeof act) == 0)) return;
    bool ok = find_apk(apk, sizeof apk) &&
              run_app_main(apk, "com.huskydg.magicv2ray.GetRealInterface", NULL, NULL, 8000, res, sizeof res);
    u_trim(res);
    if (!ok) log_msg("auto: GetRealInterface failed");
    if (strlen(res) >= IF_NAMESIZE || !strncmp(res, "tun", 3) || !strcmp(res, TUN_NAME) || !if_nametoindex(res)) res[0] = 0;
    pthread_mutex_lock(&g_real_mu);
    snprintf(g_real, sizeof g_real, "%.*s", (int)sizeof g_real - 1, res);
    g_real_at = u_mono_ms();
    pthread_mutex_unlock(&g_real_mu);
}

/* cached answer if it still has a default route, else the best network netd has set up */
static int auto_upstream(char *out, size_t cap)
{
    pthread_mutex_lock(&g_real_mu);
    snprintf(out, cap, "%s", g_real);
    pthread_mutex_unlock(&g_real_mu);
    if (out[0] && table_usable(table_for_iface(out))) { g_why[0] = 0; return 0; }
    out[0] = 0;
    if (fallback_upstream(out, cap) < 0) return -1;
    char m[96]; snprintf(m, sizeof m, "no usable interface from Android, using %s from netd's tables", out);
    why("%s", m);
    return 0;
}

/* refresh on network events; on idle ticks only when empty (5 s) or old (60 s) */
static void real_iface_poll(bool event)
{
    pthread_mutex_lock(&g_real_mu);
    int64_t age = u_mono_ms() - g_real_at;
    bool stale = event || !g_real_at || age > (g_real[0] ? 60000 : 5000);
    pthread_mutex_unlock(&g_real_mu);
    if (stale) real_iface_refresh();
}

/* ---- backup rule: only reached when nothing before it routed xray (netd's default rule missing) ---- */
static nl_rule backup_rule(int fam)
{
    nl_rule r = NL_RULE(fam);
    r.has_uid = true; r.uid_lo = r.uid_hi = MV_XRAY_UID;
    r.pref = RULE_BACKUP_PRIORITY;
    return r;
}

void remove_backup_rule(void)
{
    remove_legacy_uid_rules();
    nl_rule r4 = backup_rule(AF_INET), r6 = backup_rule(AF_INET6);
    nl_rule_del_all(&r4); nl_rule_del_all(&r6);
}

/* default network, else what netd or Java still knows. With no answer the old rule is kept. */
static void apply_backup_rule(void)
{
    char ifn[64] = "";
    if (get_active_interface(ifn, sizeof ifn) < 0 && auto_upstream(ifn, sizeof ifn) < 0) return;
    int idx = !strcmp(ifn, TUN_NAME) ? -1 : table_for_iface(ifn);
    if (idx < 0) return;
    int fams[] = { AF_INET, AF_INET6 };
    for (int i = 0; i < 2; i++) {
        if (nl_uid_rule_exists(fams[i], RULE_BACKUP_PRIORITY, MV_XRAY_UID, idx)) continue;
        nl_rule r = backup_rule(fams[i]);
        nl_rule_del_all(&r);
        r.table = idx;
        int rc = nl_rule_add(&r);
        if (rc < 0 && rc != -EEXIST) log_msg("backup uid rule (table %d) add failed: %s", idx, strerror(-rc));
        else log_msg("backup rule: pref %d uid %u -> %s", RULE_BACKUP_PRIORITY, (unsigned)MV_XRAY_UID, ifn);
    }
}

int get_upstream_interface(char *out, size_t cap);

/* Interface xray's sockets leave through: the pinned one when the uid rule is installed (read from the kernel,
 * so it is what traffic really does), else the default network. */
int get_routed_interface(char *out, size_t cap)
{
    int tbl = nl_uid_rule_table(AF_INET, RULE_PRIORITY, MV_XRAY_UID);
    if (tbl >= 0 && iface_for_table(tbl, out, cap) && if_nametoindex(out)) return 0;
    if (get_upstream_interface(out, cap) == 0 && if_nametoindex(out)) return 0;
    out[0] = 0;
    return -1;
}

/* `xhuskydg_helper service --netinfo` */
void print_netinfo(void)
{
    char ifn[64] = "", v4[INET_ADDRSTRLEN] = "", v6[1024] = "";
    if (get_routed_interface(ifn, sizeof ifn) < 0) {
        printf("interface=none\nipv4=0.0.0.0\nipv6=::\n");
        return;
    }
    if (!nl_addr_first_v4(ifn, v4, sizeof v4)) snprintf(v4, sizeof v4, "0.0.0.0");
    if (nl_addr_list_v6(ifn, v6, sizeof v6) == 0) snprintf(v6, sizeof v6, "::");
    printf("interface=%s\nipv4=%s\nipv6=%s\n", ifn, v4, v6);
}

/* "upstreamIface": auto/absent = the physical network Android reports; a name pins it, falling back to auto when
 * that interface has no table right now. */
static char g_upstream_warned[64];
int get_upstream_interface(char *out, size_t cap)
{
    char want[64];
    settings_query("upstreamIface", want, sizeof want);
    if (want_is_auto(want)) { g_upstream_warned[0] = 0; return auto_upstream(out, cap); }
    for (const char *p = want; *p; p++)
        if (!((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9') ||
              *p == '_' || *p == '.' || *p == '-')) {
            if (strcmp(g_upstream_warned, want)) log_msg("upstream interface: invalid name, using auto");
            snprintf(g_upstream_warned, sizeof g_upstream_warned, "%s", want);
            return auto_upstream(out, cap);
        }
    char p[160]; snprintf(p, sizeof p, "/sys/class/net/%s", want);
    if (strcmp(want, TUN_NAME) && access(p, F_OK) == 0 && is_iface_up(want) && table_for_iface(want) >= 0) {
        g_upstream_warned[0] = 0;
        snprintf(out, cap, "%s", want);
        return 0;
    }
    if (strcmp(g_upstream_warned, want)) log_msg("upstream interface %s unavailable, falling back to auto", want);
    snprintf(g_upstream_warned, sizeof g_upstream_warned, "%s", want);
    return auto_upstream(out, cap);
}

/* Interface the uid rule must point at: the pinned one, otherwise (auto, or a pinned name that is not usable) the
 * physical network Android reports, else the best network netd already set up (Wi-Fi -> mobile handover, see
 * fallback_upstream). The rule is always installed; -1 only when there is no network at all. */
static int rule_target(char *out, size_t cap)
{
    char want[64];
    out[0] = 0;
    settings_query("upstreamIface", want, sizeof want);
    if (!want_is_auto(want)) {                       /* pinned */
        int r = get_upstream_interface(out, cap);
        if (r == 0 && !strcmp(out, want)) return 0;  /* pinned and usable */
        out[0] = 0;                                  /* invalid / unavailable: auto below */
    }
    return auto_upstream(out, cap);
}

int refresh_uid_rule(void)
{
    apply_backup_rule();
    char up[64];
    if (rule_target(up, sizeof up) < 0) up[0] = 0;   /* no network: unreachable */
    return apply_uid_rule(up);
}

/* ---------------------------------------------------------------- monitor */

static void write_addr_info(const char *iface)
{
    char *t = nl_addr_show(iface);
    if (t) { u_write(ADDR_INFO_FILE, t); free(t); }
}

/* set while the uid rule could not be applied: re-check quickly */
static bool g_retry_fast;

static void on_event_inner(char *cur_act, char *cur_up, size_t cap)
{
    g_retry_fast = false;
    char new_act[64] = "", new_up[64] = "";
    if (get_active_interface(new_act, sizeof new_act) < 0) new_act[0] = 0;
    if (rule_target(new_up, sizeof new_up) < 0) new_up[0] = 0;   /* "" = no uid rule needed / no network */
    if (is_auto_mode() && new_up[0]) snprintf(new_act, sizeof new_act, "%s", new_up);

    if (!strcmp(new_act, cur_act) && !strcmp(new_up, cur_up)) {
        /* netd/IpClient may have flushed addresses during a reconnect */
        ula_apply(cur_act);
        /* the monitor also wakes on rule events: if something removed our uid rule, put it back */
        int idx = cur_up[0] ? table_for_iface(cur_up) : NL_TABLE_UNREACH;
        if (idx != -1 && !uid_rule_present(AF_INET, idx)) {
            log_msg("uid %u rule vanished, re-applying for %s", (unsigned)MV_XRAY_UID, cur_up[0] ? cur_up : "unreachable");
            apply_uid_rule(cur_up);
        }
        return;
    }
    if (!new_act[0] && !new_up[0]) {
        log_msg("network interface disconnected");
        cur_act[0] = cur_up[0] = 0;
        g_retry_fast = true;
        unlink(ADDR_INFO_FILE);
        apply_uid_rule("");
        return;
    }
    if (strcmp(new_up, cur_up)) {
        log_msg("upstream interface changed: %s -> %s", cur_up[0] ? cur_up : "none", new_up[0] ? new_up : "none");
        if (apply_uid_rule(new_up) == 0) snprintf(cur_up, cap, "%s", new_up);
        else g_retry_fast = true;                    /* table not published yet: try again in 2 s */
    }
    if (strcmp(new_act, cur_act)) {
        log_msg("network interface changed: %s -> %s", cur_act[0] ? cur_act : "none", new_act[0] ? new_act : "none");
        snprintf(cur_act, cap, "%s", new_act);
        ip_hunt_reset();
        if (new_act[0]) { ula_apply(new_act); write_addr_info(new_act); check_ip_hunter(new_act); }
        else unlink(ADDR_INFO_FILE);
    } else ula_apply(cur_act);
}

static void on_event(char *cur_act, char *cur_up, size_t cap)
{
    on_event_inner(cur_act, cur_up, cap);
    upstream_bypass_sync(cur_up);
    apply_backup_rule();
}

static int drain(int fd)
{
    char buf[8192]; int n = 0;
    while (recv(fd, buf, sizeof buf, MSG_DONTWAIT) > 0) n++;
    return n;
}

static void monitor_main(int stop_fd)
{
    int nl = nl_monitor_open();
    char cur_act[64] = "", cur_up[64] = "";
    if (nl < 0) { log_msg("interface monitor: netlink open failed (%s)", strerror(-nl)); return; }

    real_iface_refresh();
    pthread_mutex_lock(&g_lock);
    remove_legacy_uid_rules();
    apply_backup_rule();
    if (get_active_interface(cur_act, sizeof cur_act) < 0) cur_act[0] = 0;
    if (rule_target(cur_up, sizeof cur_up) < 0) cur_up[0] = 0;
    if (is_auto_mode() && cur_up[0]) snprintf(cur_act, sizeof cur_act, "%s", cur_up);
    if (cur_act[0] || cur_up[0]) {
        log_msg("initial active interface: %s, upstream: %s", cur_act[0] ? cur_act : "none", cur_up[0] ? cur_up : "none");
        if (apply_uid_rule(cur_up) != 0) cur_up[0] = 0;
        ula_apply(cur_act);
    } else {
        log_msg("no active interface at startup");
        apply_uid_rule("");                           /* unreachable until a network shows up */
    }
    pthread_mutex_unlock(&g_lock);

    for (;;) {
        struct pollfd p[2] = { { nl, POLLIN, 0 }, { stop_fd, POLLIN, 0 } };
        /* no network yet / rule not applied: re-check every 2 s; otherwise every 10 s as a safety net for missed events */
        int pr = poll(p, 2, (cur_act[0] && !g_retry_fast) ? 10000 : 2000);
        if (pr < 0 && errno != EINTR) break;
        if (p[1].revents) break;
        if (pr == 0) {
            real_iface_poll(false);
            pthread_mutex_lock(&g_lock);
            on_event(cur_act, cur_up, sizeof cur_act);
            pthread_mutex_unlock(&g_lock);
            continue;
        }
        if (!(p[0].revents & POLLIN)) continue;
        drain(nl);
        /* Debounce: a handover emits dozens of messages; act once it goes quiet. */
        for (int absorbed = 0; absorbed < 200; absorbed++) {
            struct pollfd q[2] = { { nl, POLLIN, 0 }, { stop_fd, POLLIN, 0 } };
            int r = poll(q, 2, 1000);
            if (r <= 0 || q[1].revents) break;
            drain(nl);
        }
        if (worker_wait(stop_fd, 0)) break;
        real_iface_poll(true);
        pthread_mutex_lock(&g_lock);
        on_event(cur_act, cur_up, sizeof cur_act);
        pthread_mutex_unlock(&g_lock);
    }
    close(nl);
    log_msg("interface monitor exiting");
}

void iface_monitor_start(void)
{
    worker_stop(&g_mon);
    if (worker_start(&g_mon, "monitor_net_interfaces", monitor_main) == 0)
        log_msg("interface monitor running");
}
void iface_monitor_stop(void) { worker_stop(&g_mon); log_msg("interface monitor stopped"); }
