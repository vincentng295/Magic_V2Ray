/* Supervisor of the remote WebUI ("Expose WebUI", root mode).
 *
 * While $DATADIR/webui_remote.json says "enabled":true and holds a user name and a password hash, this worker keeps
 * one Java process running through app_process, from the module's copy of the APK:
 *
 *     CLASSPATH=<moddir>/app.apk app_process /system/bin --nice-name=mv2r_webui \
 *         com.huskydg.magicv2ray.RemoteWebMain <moddir> <DATADIR> <RUN_DIR>
 *
 * It runs as root like this service. The Java side refuses to start without credentials as well; this file only
 * decides whether to try. The process polls the config file and exits when it changed, so a new port, address or
 * password needs nothing from here but the restart below. Output goes to $DATADIR/webui.log (capped, 0600).
 *
 * Restarts back off (5 s, doubling to 60 s) when the process dies quickly, e.g. because the port is taken. */
#include "common.h"
#include "service.h"
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define WEBUI_CONFIG   DATADIR "/webui_remote.json"
#define WEBUI_LOG      DATADIR "/webui.log"
#define WEBUI_LOG_MAX  (256 * 1024)
#define WEBUI_POLL_MS  3000
#define WEBUI_MAIN     "com.huskydg.magicv2ray.RemoteWebMain"

extern char **environ;

static worker_t g_web;
static pid_t g_child;

/* Pointer after `"key"` + ':' + spaces, or NULL. The file is written by our own Java code, so this is not a JSON parser. */
static const char *json_value(const char *s, const char *key)
{
    char needle[48];
    snprintf(needle, sizeof needle, "\"%s\"", key);
    const char *p = strstr(s, needle);
    if (!p) return NULL;
    p += strlen(needle);
    while (*p == ' ' || *p == '\t') p++;
    if (*p != ':') return NULL;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    return p;
}

static bool non_empty_string(const char *s, const char *key)
{
    const char *v = json_value(s, key);
    return v && v[0] == '"' && v[1] && v[1] != '"';
}

/* Switched on AND credentials present: the same conditions RemoteConfig.isUsable() checks. */
static bool webui_wanted(void)
{
    struct stat st;
    int fd = open(WEBUI_CONFIG, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return false;
    if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode) || st.st_size <= 0 || st.st_size > 16384) { close(fd); return false; }
    char buf[16385];
    ssize_t n = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (n <= 0) return false;
    buf[n] = 0;
    const char *en = json_value(buf, "enabled");
    return en && strncmp(en, "true", 4) == 0 && non_empty_string(buf, "user") && non_empty_string(buf, "hash")
           && non_empty_string(buf, "salt");
}

/* TCP port of the switched-on WebUI, 0 when it is off (also used by routing.c for the firewall bypass). */
int webui_port(void)
{
    if (!webui_wanted()) return 0;
    char buf[16385];
    int fd = open(WEBUI_CONFIG, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return 0;
    ssize_t n = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (n <= 0) return 0;
    buf[n] = 0;
    const char *v = json_value(buf, "port");
    int p = v ? atoi(v) : 0;
    return p >= 1 && p <= 65535 ? p : 0;
}

static pid_t spawn_webui(void)
{
    char apk[512];
    if (!find_apk(apk, sizeof apk)) { log_msg("webui: cannot find the app's APK"); return -1; }
    pid_t pid = fork();
    if (pid < 0) { log_msg("webui: fork: %s", strerror(errno)); return -1; }
    if (pid == 0) {
        setsid();
        struct stat st;
        int flags = O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC;
        if (stat(WEBUI_LOG, &st) == 0 && st.st_size > WEBUI_LOG_MAX) flags |= O_TRUNC;
        int lg = open(WEBUI_LOG, flags, 0600);
        int nul = open("/dev/null", O_RDONLY);
        if (nul >= 0) dup2(nul, 0);
        if (lg >= 0) { dup2(lg, 1); dup2(lg, 2); }
        char cp[600]; snprintf(cp, sizeof cp, "CLASSPATH=%s", apk);
        char *envp[64]; int e = 0;
        envp[e++] = cp;
        for (char **x = environ; *x && e < 62; x++) if (strncmp(*x, "CLASSPATH=", 10)) envp[e++] = *x;
        envp[e] = NULL;
        char *argv[] = { "app_process", "/system/bin", "--nice-name=mv2r_webui", WEBUI_MAIN,
                         g_moddir, DATADIR, RUN_DIR, NULL };
        execve("/system/bin/app_process", argv, envp);
        _exit(127);
    }
    return pid;
}

static void kill_child(void)
{
    if (g_child <= 0) return;
    kill(-g_child, SIGTERM);
    kill(g_child, SIGTERM);
    for (int i = 0; i < 20; i++) {
        int st;
        if (waitpid(g_child, &st, WNOHANG) == g_child) { g_child = 0; return; }
        usleep(100 * 1000);
    }
    kill(-g_child, SIGKILL);
    kill(g_child, SIGKILL);
    int st;
    while (waitpid(g_child, &st, 0) < 0 && errno == EINTR) {}
    g_child = 0;
}

static void webui_loop(int stop_fd)
{
    int64_t next_spawn = 0, backoff = 5000, started = 0;
    int synced_port = -1;                    /* port the firewall bypass was last asked for */
    for (;;) {
        if (worker_wait(stop_fd, WEBUI_POLL_MS)) break;
        int64_t now = u_mono_ms();
        if (g_child > 0) {
            int st;
            if (waitpid(g_child, &st, WNOHANG) == g_child) {
                int code = WIFEXITED(st) ? WEXITSTATUS(st) : 128 + (WIFSIGNALED(st) ? WTERMSIG(st) : 0);
                log_msg("webui: process %d ended (%d)", (int)g_child, code);
                g_child = 0;
                if (code == 0) { backoff = 5000; next_spawn = now; }           /* config changed: start again at once */
                else { backoff = now - started < 10000 && backoff < 60000 ? backoff * 2 : 5000; next_spawn = now + backoff; }
            }
        }
        bool want = webui_wanted();
        int port = want ? webui_port() : 0;
        if (port != synced_port) {               /* switched on / off or port changed: move the firewall bypass (no-op without xray) */
            synced_port = port;
            control_submit("webui_rules");
        }
        if (!want && g_child > 0) { log_msg("webui: switched off, stopping"); kill_child(); }
        if (want && g_child <= 0 && now >= next_spawn) {
            g_child = spawn_webui();
            started = now;
            if (g_child > 0) log_msg("webui: started process %d", (int)g_child);
            else { g_child = 0; next_spawn = now + backoff; }
        }
    }
    kill_child();
}

void webui_start(void) { worker_start(&g_web, "webui", webui_loop); }
void webui_stop(void)  { worker_stop(&g_web); }
