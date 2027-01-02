/* Root engine "bpf2socks": cgroup eBPF hooks redirect app sockets to the bpf2socks bridge, which forwards them to an
 * xray SOCKS inbound with PROXY v2 flow metadata. No tun, no mark, no table 100.
 * The active config decides the engine: it is in use when it holds the inbound account "__asterisk_flow_v1" (written
 * by the WebUI), so a Professional-mode or external-session config without it keeps running on the tun. */
#include "service.h"
#include "netlink.h"
#include "privdrop.h"
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define BPF_CONFIG   RUN_DIR "/bpf2socks.json"
#define BPF_PIDFILE  RUN_DIR "/bpf2socks.pid"
#define BPF_PORT     65532
#define BPF_GID      MV_XRAY_BPF_GID   /* the bridge bypasses its own gid: it must not be 0 (or 9999), or every gid 0 / nobody process would */
#define BPF_MAX_UIDS 1024
#define BPF_TOKEN6   "fd7a:7374:6572:6973::"   /* bpf2socks default tokenIpv6Prefix, /64 */

static char g_token[33];           /* token of the running bridge */
static volatile int g_stopping;

/* 32 lowercase hex digits of the flow account's password, from the config xray is about to run. */
bool bpf_config_token(char out[33])
{
    char path[300];
    u_ov_path(path, sizeof path, CONFIG_NAME, DATADIR "/" CONFIG_NAME);
    size_t cap = 4 << 20;
    char *s = malloc(cap);
    if (!s) return false;
    int n = u_read(path, s, cap - 1);
    bool ok = false;
    if (n > 0) {
        s[n] = 0;
        char *p = strstr(s, "\"__asterisk_flow_v1\"");
        if (p && (p = strstr(p, "\"pass\"")) && (p = strchr(p + 6, ':')) && (p = strchr(p, '"')) &&
            strspn(p + 1, "0123456789abcdef") == 32 && p[33] == '"') {
            memcpy(out, p + 1, 32); out[32] = 0;
            ok = true;
        }
    }
    free(s);
    return ok;
}

/* The connect6 hook rewrites destinations to addresses in the token prefix. Unlike 127.0.0.0/8 for IPv4, nothing
 * makes that prefix local by itself: without `local <prefix>/64 dev lo` the packets leave through the default route. */
static void token6_route(bool on, bool ipv6)
{
    struct in6_addr a;
    if (inet_pton(AF_INET6, BPF_TOKEN6, &a) != 1) return;
    /* Both variants are removed on "off", whichever one is installed. */
    if (!on) { nl_route_del_local(AF_INET6, &a, 64); nl_route_del_unreach(AF_INET6, &a, 64); return; }
    if (!ipv6) {
        /* "Enable IPv6" off: xray only blackholes IPv6 AFTER connect() succeeded locally, so browsers (happy eyeballs
         * picks the AAAA, no fallback once connected) hang while IPv4-only apps like Telegram work. An unreachable
         * token prefix makes the rewritten connect fail instantly and the app retries over IPv4. */
        nl_route_del_local(AF_INET6, &a, 64);
        int r = nl_route_add_unreach(AF_INET6, &a, 64);
        if (r < 0) log_msg("bpf2socks: unreachable route for the IPv6 token prefix failed: %s", strerror(-r));
        return;
    }
    nl_route_del_unreach(AF_INET6, &a, 64);
    int rc = on ? nl_route_add_local(AF_INET6, &a, 64) : nl_route_del_local(AF_INET6, &a, 64);
    if (on && rc < 0) log_msg("bpf2socks: local route for the IPv6 token prefix failed: %s", strerror(-rc));
}

static void json_list(FILE *f, const char *key, const char *const *v, int n)
{
    fprintf(f, "  \"%s\": [", key);
    for (int i = 0; i < n; i++) {
        if (strpbrk(v[i], "\"\\")) continue;
        fprintf(f, "%s\"%s\"", i ? "," : "", v[i]);
    }
    fprintf(f, "],\n");
}

static bool write_config(const char *token, const bpf_policy *p)
{
    FILE *f = fopen(BPF_CONFIG, "we");
    if (!f) return false;
    fchmod(fileno(f), 0600);
    fprintf(f, "{\n  \"version\": 1,\n  \"socksHost\": \"" TUN_ADDR "\",\n  \"socksPort\": %d,\n", BPF_SOCKS_PORT);
    fprintf(f, "  \"flowMetadataToken\": \"%s\",\n", token);
    fprintf(f, "  \"bridgeListenAddress\": \"0.0.0.0\",\n  \"bridgePort\": %d,\n", BPF_PORT);
    fprintf(f, "  \"pinnedObjectDir\": \"" BPF_PIN_DIR "\",\n  \"cgroupPath\": \"/sys/fs/cgroup\",\n");
    /* always capture IPv6: with "Enable IPv6" off the xray config blocks it, leaving it unhooked would leak */
    fprintf(f, "  \"enableIpv6\": true,\n  \"enableDnsHijack\": true,\n");
    json_list(f, "ignoredInterfaces", p->ifaces, p->n_ifaces);
    json_list(f, "bypassPrivateCidrsV4", p->skip4, p->n4);
    json_list(f, "bypassPrivateCidrsV6", p->skip6, p->n6);
    if (p->n_hotspot > 0) json_list(f, "hotspotInterfaces", p->hotspot, p->n_hotspot);
    /* xray (the loop guard) and radio, then Exclude apps. NOT uid 0: netd runs there, and it sends the system DNS (:53)
     * and Android Private DNS (DoT :853) of every app; bypassing root let both leave outside xray. The root helpers
     * that must reach the real network (dnsjson, tcping, probe xray) already switch to MV_XRAY_UID first. */
    bool wl = exclude_whitelist();
    fprintf(f, "  \"policy\": { \"mode\": %d, \"bypassUids\": [%u,1001", wl ? 1 : 2, (unsigned)MV_XRAY_UID);
    static uint32_t uids[BPF_MAX_UIDS];
    int n = exclude_uids(uids, BPF_MAX_UIDS);
    if (wl) {                  /* selected uids: root, system AIDs (the bridge takes no ranges, 8192 max) and the list */
        fprintf(f, "], \"uids\": [0");
        for (unsigned u = 1000; u < 8000; u++) fprintf(f, ",%u", u);
    }
    for (int i = 0; i < n; i++) fprintf(f, ",%u", (unsigned)uids[i]);
    fprintf(f, "] }\n}\n");
    log_msg("bpf2socks: %d %s uids", n, wl ? "whitelisted" : "excluded");
    return fclose(f) == 0;
}

static void bpf_exited(pid_t pid, int st)
{
    if (!g_stopping) log_msg("bpf2socks pid %d exited unexpectedly (status %d): restart the engine", (int)pid, st);
    notify_app_state();
}

static void bin_path(char *out, size_t n) { snprintf(out, n, "%s/bin/bpf2socks", g_moddir); }

static void cleanup_run(void)
{
    char bin[300]; bin_path(bin, sizeof bin);
    if (!u_exists(BPF_CONFIG)) return;
    char *argv[] = { bin, "--stop", "--config", BPF_CONFIG, "--pid", BPF_PIDFILE, NULL };
    u_run(argv);
}

void bpf_stop(void)
{
    tether_stop();                                /* the hotspot filters go first; the forward guard keeps clients rejected */
    pid_t pid = proc_pid("bpf2socks");
    g_stopping = 1;
    if (pid > 1 && proc_running("bpf2socks")) {
        kill(pid, SIGTERM);                       /* it detaches its own programs */
        if (!proc_wait_gone(pid, 10000)) { kill(pid, SIGKILL); proc_wait_gone(pid, 1000); }
    }
    proc_untrack("bpf2socks");
    cleanup_run();                                /* also what a crashed bridge left attached */
    token6_route(false, false);                          /* after the hooks are gone: nothing is redirected any more */
    unlink(BPF_CONFIG);
    g_token[0] = 0;
}

bool bpf_running_with(const char *token) { return proc_running("bpf2socks") && !strcmp(token, g_token); }

int bpf_start(const char *token, const bpf_policy *p)
{
    char bin[300]; bin_path(bin, sizeof bin);
    bpf_stop();
    u_mkdir_p(BPF_PIN_DIR, 0700);
    if (!write_config(token, p)) { log_msg("bpf2socks: cannot write %s", BPF_CONFIG); return -1; }
    char *probe[] = { bin, "--probe", "--config", BPF_CONFIG, NULL };
    if (u_run(probe) != 0) { log_msg("bpf2socks: this kernel cannot run it (probe output above), use the TUN engine"); return -1; }
    cleanup_run();
    token6_route(true, p->ipv6);                           /* before the hooks attach */

    pid_t pid = fork();
    if (pid < 0) { token6_route(false, false); return -1; }
    if (pid == 0) {
        setsid();
        (void)mv_oom_protect(0);
        if (setgid(BPF_GID) != 0) _exit(126);
        if (log_fd() >= 0) { dup2(log_fd(), 1); dup2(log_fd(), 2); }
        char *argv[] = { bin, "--start", "--config", BPF_CONFIG, "--pid", BPF_PIDFILE, NULL };
        execv(bin, argv);
        _exit(127);
    }
    g_stopping = 0;
    if (proc_track_pid(pid, "bpf2socks", bpf_exited) != 0) { kill(pid, SIGKILL); token6_route(false, false); return -1; }
    /* no readiness signal: a bridge that cannot attach exits at once */
    u_msleep(1500);
    if (!proc_running("bpf2socks")) { log_msg("bpf2socks did not start"); bpf_stop(); return -1; }
    snprintf(g_token, sizeof g_token, "%s", token);
    log_msg("bpf2socks started with pid %d", (int)pid);
    return 0;
}
