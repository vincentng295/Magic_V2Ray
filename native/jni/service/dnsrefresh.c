/* Refresh of the DNS pins in the config before xray starts.
 *
 * The WebUI pins `localdns`, `gateway.local` and the IPs of the outbound domains in dns.hosts when it writes the
 * config (see "_mv2r_dyn" in DnsRefresh.java). Those depend on the network the config was written on, so before
 * xray starts (dns_refresh_prepare) this file starts a one-shot Java process through app_process, from the app's APK:
 *
 *     CLASSPATH=<base.apk> app_process /system/bin --nice-name=mv2r_dnsrefresh \
 *         com.huskydg.magicv2ray.DnsRefreshMain <config> <xhuskydg_helper>
 *
 * It rewrites the config and prints "changed" / "unchanged" / "skipped: ...". A running xray is NOT restarted when
 * the network changes: dynamic names (`localdns`) are asked live through MV_DNS_SYSTEM_FD. */
#include "common.h"
#include "service.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <poll.h>
#include <errno.h>
#include <signal.h>
#include <sys/wait.h>
#include <sys/stat.h>

#define APP_PACKAGE   "com.huskydg.magicv2ray"
#define REFRESH_TIMEOUT_MS 20000

extern char **environ;

static char g_apk_copy[300];                    /* <moddir>/app.apk: own read-only copy, independent of /data/app */
static pthread_mutex_t g_apk_mu = PTHREAD_MUTEX_INITIALIZER;

static bool apk_ok(const char *p) { return p[0] == '/' && access(p, R_OK) == 0; }

/* Copies src to dst (tmp + rename, mode 0444: ART refuses writable dex files). */
static bool copy_apk(const char *src, const char *dst)
{
    char tmp[300]; snprintf(tmp, sizeof tmp, "%s.new", dst);
    int in = open(src, O_RDONLY | O_CLOEXEC), out = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0444);
    bool ok = in >= 0 && out >= 0;
    char buf[65536]; ssize_t n;
    while (ok && (n = read(in, buf, sizeof buf)) > 0) { if (write(out, buf, (size_t)n) != n) ok = false; }
    if (ok && n < 0) ok = false;
    if (in >= 0) close(in);
    if (out >= 0) { if (ok) fsync(out); close(out); }
    if (ok) { chmod(tmp, 0444); ok = rename(tmp, dst) == 0; }
    if (!ok) unlink(tmp);
    return ok;
}

/* <moddir>/app.apk (put there by the installer); when it is missing (module from an older build) copy the
 * installed APK once, found with `pm path`. The daemon never runs the app's /data/app path directly. */
bool find_apk(char *out, size_t cap)
{
    pthread_mutex_lock(&g_apk_mu);
    snprintf(g_apk_copy, sizeof g_apk_copy, "%s/app.apk", g_moddir);
    if (apk_ok(g_apk_copy)) { snprintf(out, cap, "%s", g_apk_copy); pthread_mutex_unlock(&g_apk_mu); return true; }
    FILE *f = popen("/system/bin/pm path " APP_PACKAGE " 2>/dev/null", "r");
    if (!f) { pthread_mutex_unlock(&g_apk_mu); return false; }
    char line[512];
    bool ok = false;
    while (fgets(line, sizeof line, f)) {
        u_trim(line);
        size_t n = strlen(line);
        if (strncmp(line, "package:", 8) || n < 8 + 8 || strcmp(line + n - 8, "base.apk") || !apk_ok(line + 8)) continue;
        ok = copy_apk(line + 8, g_apk_copy);
        if (ok) log_msg("dns refresh: copied the app's APK to %s", g_apk_copy);
        break;
    }
    pclose(f);
    if (ok) snprintf(out, cap, "%s", g_apk_copy);
    pthread_mutex_unlock(&g_apk_mu);
    return ok;
}

/* runs the Java helper, collects stdout (first line) with a hard timeout; returns false on spawn / timeout */
bool run_app_main(const char *apk, const char *cls, const char *arg1, const char *arg2, int timeout_ms, char *res, size_t cap)
{
    int pfd[2];
    res[0] = 0;
    if (pipe2(pfd, O_CLOEXEC) < 0) return false;
    pid_t pid = fork();
    if (pid < 0) { close(pfd[0]); close(pfd[1]); return false; }
    if (pid == 0) {
        setsid();
        dup2(pfd[1], 1);
        int nul = open("/dev/null", O_RDWR); if (nul >= 0) { dup2(nul, 0); dup2(nul, 2); }
        char cp[600]; snprintf(cp, sizeof cp, "CLASSPATH=%s", apk);
        char *envp[64]; int e = 0;
        envp[e++] = cp;
        for (char **x = environ; *x && e < 62; x++) if (strncmp(*x, "CLASSPATH=", 10)) envp[e++] = *x;
        envp[e] = NULL;
        char *argv[] = { "app_process", "/system/bin", "--nice-name=mv2r_helper",
                         (char *)cls, (char *)arg1, (char *)arg2, NULL };   /* NULL args end the list */
        execve("/system/bin/app_process", argv, envp);
        _exit(127);
    }
    close(pfd[1]);
    size_t len = 0;
    int64_t end = u_mono_ms() + timeout_ms;
    bool timed_out = false;
    for (;;) {
        int64_t left = end - u_mono_ms();
        if (left <= 0) { timed_out = true; break; }
        struct pollfd p = { pfd[0], POLLIN, 0 };
        int r = poll(&p, 1, (int)left);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) { timed_out = r == 0; break; }
        ssize_t n = read(pfd[0], res + len, cap - 1 - len);
        if (n <= 0) break;
        len += (size_t)n;
        if (len >= cap - 1) break;
    }
    close(pfd[0]);
    res[len] = 0;
    if (timed_out) kill(-pid, SIGKILL);
    int st; waitpid(pid, &st, 0);
    char *nl = strchr(res, '\n'); if (nl) *nl = 0;
    return !timed_out;
}

static bool run_java(const char *apk, const char *cfg, const char *helper, char *res, size_t cap)
{
    return run_app_main(apk, "com.huskydg.magicv2ray.DnsRefreshMain", cfg, helper, REFRESH_TIMEOUT_MS, res, cap);
}

/* Before xray is started (boot restore, quick settings tile, `proxy_control start`): the config on disk was written
 * for the network of the last session. Refresh its pins for the network we are on now. Nothing is running, so uid 0
 * already has the real network and no restart or lock is needed. Best effort. */
void dns_refresh_prepare(void)
{
    char cfg[300], apk[512], helper[300], res[256];
    u_ov_path(cfg, sizeof cfg, CONFIG_NAME, DATADIR "/" CONFIG_NAME);
    snprintf(helper, sizeof helper, "%s/bin/xhuskydg_helper", g_moddir);
    if (!find_apk(apk, sizeof apk)) { log_msg("dns refresh before start: cannot find the app's APK"); return; }
    if (!run_java(apk, cfg, helper, res, sizeof res)) { log_msg("dns refresh before start: helper failed or timed out"); return; }
    log_msg("dns refresh before start: %s", res[0] ? res : "no output");
}
