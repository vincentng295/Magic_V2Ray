/* Dynamic system DNS bridge for xray's `localdns` (root mode).
 *
 * xray receives one end of a Unix stream socketpair via MV_DNS_SYSTEM_FD. Every time xray
 * needs the current system DNS servers for `localdns`, it writes a request line ("get <id>\n")
 * to MV_DNS_SYSTEM_FD. This module reads the request, queries a persistent app_process helper
 * (com.huskydg.magicv2ray.SystemDnsMain) over pipes, and writes the reply ("<id> <ip1,ip2>\n")
 * back to xray. */
#include "common.h"
#include "service.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#define SYSDNS_MAIN            "com.huskydg.magicv2ray.SystemDnsMain"
#define SYSDNS_QUERY_TIMEOUT   3000
#define SYSDNS_SPAWN_TIMEOUT   6000
#define SYSDNS_RESPAWN_GUARD   2000

extern char **environ;

static pthread_t g_th;
static bool g_started;
static int g_xray_fd = -1;
static int g_stop_fd = -1;

static pid_t g_app_pid = -1;
static int g_app_in = -1;
static int g_app_out = -1;
static int64_t g_last_spawn_ms = 0;

static void close_fd(int *fd)
{
    if (*fd >= 0) {
        close(*fd);
        *fd = -1;
    }
}

static bool write_all(int fd, const char *buf, size_t len, int stop_fd, int timeout_ms)
{
    size_t off = 0;
    int64_t end = u_mono_ms() + timeout_ms;
    while (off < len) {
        ssize_t w = write(fd, buf + off, len - off);
        if (w > 0) {
            off += (size_t)w;
            continue;
        }
        if (w < 0 && errno == EINTR) continue;
        if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            int64_t left = end - u_mono_ms();
            if (left <= 0) return false;
            struct pollfd p[2] = { { fd, POLLOUT, 0 }, { stop_fd, POLLIN, 0 } };
            int nfds = stop_fd >= 0 ? 2 : 1;
            int r = poll(p, nfds, (int)left);
            if (r < 0 && errno == EINTR) continue;
            if (r <= 0 || (stop_fd >= 0 && (p[1].revents & POLLIN))) return false;
            continue;
        }
        return false;
    }
    return true;
}

static void stop_app_process(void)
{
    if (g_app_in >= 0) {
        const char *q = "quit\n";
        (void)!write(g_app_in, q, strlen(q));
    }
    close_fd(&g_app_in);
    close_fd(&g_app_out);
    if (g_app_pid > 1) {
        int st;
        bool reaped = false;
        for (int i = 0; i < 10; i++) {
            pid_t r = waitpid(g_app_pid, &st, WNOHANG);
            if (r == g_app_pid || (r < 0 && errno == ECHILD)) { reaped = true; break; }
            u_msleep(50);
        }
        if (!reaped) {
            kill(-g_app_pid, SIGKILL);
            kill(g_app_pid, SIGKILL);
            while (waitpid(g_app_pid, &st, 0) < 0 && errno == EINTR) {}
        }
        g_app_pid = -1;
    }
}

static bool ensure_app_process(bool *fresh_spawn)
{
    if (fresh_spawn) *fresh_spawn = false;
    if (g_app_pid > 1) {
        int st;
        pid_t r = waitpid(g_app_pid, &st, WNOHANG);
        if (r == 0) return true;
        close_fd(&g_app_in);
        close_fd(&g_app_out);
        g_app_pid = -1;
    }
    int64_t now = u_mono_ms();
    if (g_last_spawn_ms > 0 && now - g_last_spawn_ms < SYSDNS_RESPAWN_GUARD) return false;
    g_last_spawn_ms = now;

    char apk[512];
    if (!find_apk(apk, sizeof apk)) {
        log_msg("sysdns: cannot find the app's APK");
        return false;
    }

    int p_in[2], p_out[2];
    if (pipe2(p_in, O_CLOEXEC) < 0) return false;
    if (pipe2(p_out, O_CLOEXEC) < 0) { close(p_in[0]); close(p_in[1]); return false; }

    char cp[600];
    snprintf(cp, sizeof cp, "CLASSPATH=%s", apk);
    char *envp[64];
    int e = 0;
    envp[e++] = cp;
    for (char **x = environ; *x && e < 62; x++) {
        if (strncmp(*x, "CLASSPATH=", 10)) envp[e++] = *x;
    }
    envp[e] = NULL;
    char *argv[] = { "app_process", "/system/bin", "--nice-name=mv2r_sysdns", SYSDNS_MAIN, NULL };

    pid_t pid = fork();
    if (pid < 0) {
        close(p_in[0]); close(p_in[1]); close(p_out[0]); close(p_out[1]);
        log_msg("sysdns: fork failed: %s", strerror(errno));
        return false;
    }
    if (pid == 0) {
        setsid();
        dup2(p_in[0], 0);
        dup2(p_out[1], 1);
        int nul = open("/dev/null", O_WRONLY);
        if (nul >= 0) {
            dup2(nul, 2);
            if (nul > 2) close(nul);
        }
        execve("/system/bin/app_process", argv, envp);
        _exit(127);
    }
    close(p_in[0]);
    close(p_out[1]);
    g_app_pid = pid;
    g_app_in = p_in[1];
    g_app_out = p_out[0];
    if (fresh_spawn) *fresh_spawn = true;
    LOGD("sysdns: started app_process helper pid %d", (int)pid);
    return true;
}

static bool read_line_poll(int fd, int stop_fd, int timeout_ms, char *out, size_t cap)
{
    size_t len = 0;
    int64_t end = u_mono_ms() + timeout_ms;
    while (len + 1 < cap) {
        int64_t left = end - u_mono_ms();
        if (left <= 0) return false;
        struct pollfd p[2] = { { fd, POLLIN, 0 }, { stop_fd, POLLIN, 0 } };
        int nfds = stop_fd >= 0 ? 2 : 1;
        int r = poll(p, nfds, (int)left);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0 || (stop_fd >= 0 && (p[1].revents & POLLIN))) return false;
        if (!(p[0].revents & (POLLIN | POLLHUP | POLLERR))) continue;
        char ch;
        ssize_t n = read(fd, &ch, 1);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        if (ch == '\r') continue;
        if (ch == '\n') {
            out[len] = 0;
            return true;
        }
        out[len++] = ch;
    }
    out[len] = 0;
    return true;
}

static bool query_app_process(int stop_fd, const char *req, char *reply, size_t cap)
{
    char line[300];
    int req_len = snprintf(line, sizeof line, "%s\n", req);
    if (req_len <= 1 || req_len >= (int)sizeof line) return false;

    for (int attempt = 0; attempt < 2; attempt++) {
        bool fresh = false;
        if (!ensure_app_process(&fresh)) return false;
        int timeout = fresh ? SYSDNS_SPAWN_TIMEOUT : SYSDNS_QUERY_TIMEOUT;
        if (write_all(g_app_in, line, (size_t)req_len, stop_fd, 1000) &&
            read_line_poll(g_app_out, stop_fd, timeout, reply, cap)) {
            return true;
        }
        if (stop_fd >= 0) {
            struct pollfd sp = { stop_fd, POLLIN, 0 };
            if (poll(&sp, 1, 0) > 0) return false;
        }
        log_msg("sysdns: app_process helper did not answer, restarting");
        stop_app_process();
        if (attempt == 0) g_last_spawn_ms = 0;  /* allow one immediate respawn */
    }
    return false;
}

static void extract_seq(const char *req, char *seq, size_t cap)
{
    const char *p = req;
    if (!strncasecmp(p, "get", 3) && (p[3] == ' ' || p[3] == '\t' || p[3] == 0)) {
        p += 3;
        while (*p == ' ' || *p == '\t') p++;
    }
    size_t i = 0;
    while (*p && *p != ' ' && *p != '\t' && i + 1 < cap) seq[i++] = *p++;
    if (i == 0 && cap > 1) { seq[0] = '0'; i = 1; }
    seq[i] = 0;
}

static void *sysdns_loop(void *arg)
{
    (void)arg;
    /* Warm up app_process in parallel with xray startup so the first query is fast. */
    (void)ensure_app_process(NULL);

    char req[256];
    size_t rlen = 0;
    for (;;) {
        struct pollfd p[2] = { { g_xray_fd, POLLIN, 0 }, { g_stop_fd, POLLIN, 0 } };
        int r = poll(p, 2, -1);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0 || (p[1].revents & POLLIN)) break;
        if (!(p[0].revents & (POLLIN | POLLHUP | POLLERR))) continue;

        char buf[256];
        ssize_t n = read(g_xray_fd, buf, sizeof buf);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;

        for (ssize_t i = 0; i < n; i++) {
            char ch = buf[i];
            if (ch == '\r') continue;
            if (ch == '\n') {
                req[rlen] = 0;
                rlen = 0;
                u_trim(req);
                if (!req[0]) continue;
                char reply[1024], msg[1040];
                if (!query_app_process(g_stop_fd, req, reply, sizeof reply)) {
                    char seq[32];
                    extract_seq(req, seq, sizeof seq);
                    snprintf(reply, sizeof reply, "%s err sysdns unavailable", seq);
                }
                int mlen = snprintf(msg, sizeof msg, "%s\n", reply);
                if (mlen > 0 && !write_all(g_xray_fd, msg, (size_t)mlen, g_stop_fd, 2000)) {
                    goto out;
                }
            } else if (rlen + 1 < sizeof req) {
                req[rlen++] = ch;
            }
        }
    }
out:
    return NULL;
}

void sysdns_attach(int xray_fd)
{
    sysdns_detach(false);
    if (xray_fd < 0) return;
    g_stop_fd = eventfd(0, EFD_CLOEXEC);
    if (g_stop_fd < 0) {
        log_msg("sysdns: eventfd failed: %s", strerror(errno));
        close(xray_fd);
        return;
    }
    g_xray_fd = xray_fd;
    if (pthread_create(&g_th, NULL, sysdns_loop, NULL) != 0) {
        log_msg("sysdns: pthread_create failed: %s", strerror(errno));
        close_fd(&g_stop_fd);
        close_fd(&g_xray_fd);
        return;
    }
    g_started = true;
}

void sysdns_detach(bool stop_app)
{
    if (g_started) {
        uint64_t one = 1;
        (void)!write(g_stop_fd, &one, sizeof one);
        if (g_xray_fd >= 0) shutdown(g_xray_fd, SHUT_RDWR);
        pthread_join(g_th, NULL);
        g_started = false;
    }
    close_fd(&g_stop_fd);
    close_fd(&g_xray_fd);
    if (stop_app) {
        g_last_spawn_ms = 0;
        stop_app_process();
    }
}
