/* xray lifecycle (service.sh section 8). `openxtun` is done natively: open
 * /dev/net/tun, TUNSETIFF, hand the fd to xray via XRAY_TUN_FD, exec. */
#include "service.h"
#include "privdrop.h"
#include "xray_verify.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/if_tun.h>
#include <net/if.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static pid_t g_xray;
enum { ENG_TUN = 0, ENG_BPF = 1, ENG_TPROXY = 2 };
static int g_active_eng = ENG_TUN;
static int g_active_tp_port;

static void bin(char *out, size_t n, const char *name) { snprintf(out, n, "%s/bin/%s", g_moddir, name); }

/* Tell the app that xray started / stopped, so it can announce it to other apps (README "State events").
 * Fire and forget on a helper thread: `am` takes a second to start and must never hold up the control loop.
 * Bursts (hard_restart = stop + reaper + start) are merged. The app does not trust anything in this broadcast,
 * it only re-reads the real status. */
static volatile int g_notify_busy, g_notify_again;

static void *notify_thread(void *arg)
{
    (void)arg;
    for (;;) {
        g_notify_again = 0;
        char *argv[] = { "/system/bin/am", "broadcast", "--user", "0",
                         "-a", "com.huskydg.magicv2ray.action.ENGINE_CHANGED",
                         "-p", "com.huskydg.magicv2ray", NULL };
        u_run(argv);
        if (!g_notify_again) {
            g_notify_busy = 0;
            __sync_synchronize();
            if (!g_notify_again || __sync_lock_test_and_set(&g_notify_busy, 1)) break;
        }
    }
    return NULL;
}

void notify_app_state(void)
{
    if (__sync_lock_test_and_set(&g_notify_busy, 1)) { g_notify_again = 1; return; }
    pthread_t th;
    if (pthread_create(&th, NULL, notify_thread, NULL) == 0) pthread_detach(th);
    else g_notify_busy = 0;
}

/* Called by proc_track's reaper thread once xray has been waitpid()ed (no zombie is left behind). */
static void xray_exited(pid_t pid, int st)
{
    if (st < 0) log_msg("xray pid %d exited (status unknown)", (int)pid);
    else log_msg("xray pid %d exited (%s %d)", (int)pid, WIFSIGNALED(st) ? "signal" : "status",
                 WIFSIGNALED(st) ? WTERMSIG(st) : WEXITSTATUS(st));
    notify_app_state();                            /* covers a crash; our own kills are merged / ignored by the app */
}

/* SIGKILL is asynchronous: kill() returns before the process is gone, and a non-persistent
 * tun device is only released when the LAST holder of its fd exits. Starting the next xray
 * right after the kill therefore raced the old one and failed with
 * "TUNSETIFF xraytun0 failed: Device or resource busy". Block until the pid is really gone
 * (for our own child that means: its reaper thread has waitpid()ed it). */
static void kill_and_wait(pid_t pid)
{
    if (pid <= 1) return;
    kill(pid, SIGKILL);
    if (!proc_wait_gone(pid, 3000)) log_msg("xray pid %d still alive 3s after SIGKILL", (int)pid);
}

/* Opens /dev/net/tun and attaches it to TUN_NAME. EBUSY (old holder not released yet) is
 * retried, as the old openxtun did. O_CLOEXEC: no concurrent fork()/exec elsewhere in the
 * service can inherit the fd and keep the device busy; the xray child clears the flag. */
static int open_tun_retry(void)
{
    for (int attempt = 0; attempt < 25; attempt++) {
        int tun = open("/dev/net/tun", O_RDWR | O_CLOEXEC);
        if (tun < 0) { log_msg("cannot open /dev/net/tun: %s", strerror(errno)); return -1; }
        struct ifreq ifr; memset(&ifr, 0, sizeof ifr);
        snprintf(ifr.ifr_name, IFNAMSIZ, "%s", TUN_NAME);
        ifr.ifr_flags = IFF_TUN | IFF_NO_PI;
        if (ioctl(tun, TUNSETIFF, &ifr) == 0) return tun;
        int e = errno;
        close(tun);
        if (e != EBUSY) { log_msg("TUNSETIFF %s failed: %s", TUN_NAME, strerror(e)); return -1; }
        if (attempt == 0) log_msg("TUNSETIFF %s busy, waiting for the previous owner to release it", TUN_NAME);
        u_msleep(200);
    }
    log_msg("TUNSETIFF %s failed: %s (still busy after retries)", TUN_NAME, strerror(EBUSY));
    return -1;
}

#ifndef __NR_memfd_create
# if defined(__aarch64__)
#  define __NR_memfd_create 279
# elif defined(__x86_64__)
#  define __NR_memfd_create 319
# elif defined(__arm__)
#  define __NR_memfd_create 385
# elif defined(__i386__)
#  define __NR_memfd_create 356
# endif
#endif

/* An anonymous file holding a copy of the config, positioned at offset 0, ready to be xray's stdin
 * (`-c stdin:`). The config can sit in the root-only runtime dir (/mnt/runtime, 0700 root) or in DATADIR, and
 * xray no longer runs as root: it gets the content through an inherited fd instead of a path, and
 * nothing secret (UUIDs, keys) is ever copied to a world-readable place.
 * memfd_create first (kernel >= 3.17); else a file in /dev that is unlinked right after it is opened. */
static int config_to_fd(const char *path)
{
    int in = open(path, O_RDONLY | O_CLOEXEC);
    if (in < 0) { log_msg("cannot open config %s: %s", path, strerror(errno)); return -1; }
    int out = -1;
#ifdef __NR_memfd_create
    out = (int)syscall(__NR_memfd_create, "xray-config", 1u /* MFD_CLOEXEC */);
#endif
    if (out < 0) {
        char tmp[64];
        snprintf(tmp, sizeof tmp, "/dev/.mv_cfg.%d", (int)getpid());
        out = open(tmp, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
        if (out >= 0) unlink(tmp);                   /* the open fd is all that is needed */
    }
    if (out < 0) { log_msg("cannot create a config copy: %s", strerror(errno)); close(in); return -1; }
    char buf[65536];
    for (;;) {
        ssize_t n = read(in, buf, sizeof buf);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        for (ssize_t off = 0; off < n; ) {
            ssize_t w = write(out, buf + off, (size_t)(n - off));
            if (w < 0 && errno == EINTR) continue;
            if (w <= 0) { log_msg("config copy failed: %s", strerror(errno)); close(in); close(out); return -1; }
            off += w;
        }
    }
    close(in);
    if (lseek(out, 0, SEEK_SET) < 0) { close(out); return -1; }
    return out;
}

/* fakeip <-> domain map of xray's FakeDNS. The service creates the anonymous file once and never closes it, so every
 * xray it (re)starts inherits the same content and fake IPs that apps still cache keep resolving. */
static int fakedns_maps_fd(void)
{
    static int fd = -1;                              /* callers hold the start/stop lock */
    if (fd >= 0) return fd;
#ifdef __NR_memfd_create
    fd = (int)syscall(__NR_memfd_create, "fakedns-maps", 1u /* MFD_CLOEXEC */);
#endif
    if (fd < 0) {
        char tmp[64];
        snprintf(tmp, sizeof tmp, "/dev/.mv_fakedns.%d", (int)getpid());
        fd = open(tmp, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
        if (fd >= 0) unlink(tmp);
    }
    if (fd < 0) { log_msg("cannot create the fakedns map file: %s", strerror(errno)); return -1; }
    int hi = fcntl(fd, F_DUPFD_CLOEXEC, 10);         /* above the fds the child dup2()s over */
    if (hi >= 0) { close(fd); fd = hi; }
    return fd;
}

/* The child sets oom_score_adj = -1000 itself right before the drop; this confirms it from the root side
 * (and retries once if the write did not take), so the log tells whether the kernel / lmkd can still kill xray. */
static void oom_check(pid_t pid)
{
    char path[64], b[16] = "";
    snprintf(path, sizeof path, "/proc/%d/oom_score_adj", (int)pid);
    if (u_read(path, b, sizeof b) > 0 && atoi(b) == -1000) { log_msg("xray oom_score_adj = -1000 (protected from the OOM killer)"); return; }
    if (mv_oom_protect(pid) == 0 && u_read(path, b, sizeof b) > 0 && atoi(b) == -1000)
        log_msg("xray oom_score_adj set to -1000 from the service");
    else
        log_msg("cannot protect xray from the OOM killer (oom_score_adj=%d): %s", atoi(b), strerror(errno));
}

/* User-managed geo databases (geoip.dat, geosite.dat, any extra *.dat used through "ext:").
 * They live in DATADIR/location_assets, outside the module dir: the app hash-checks everything in
 * the module dir against its APK and would overwrite a replaced file at the next start.
 * The directory is opened HERE, as root, and handed to xray as XRAY_LOCATION_ASSET=/proc/self/fd/<n>:
 * DATADIR is 0700 root, and xray runs as another uid, so a path inside it cannot be resolved by xray,
 * while a path through an already-open directory fd can (the lookup starts at the fd's inode).
 * The bundled databases are COPIED in only when the user has no file of that name, so deleting a
 * user file (from the app) brings a bundled copy back at the next start. */
#define LOCATION_ASSETS_DIR DATADIR "/location_assets"

/* Copies src to dst through dst.new + rename (never leaves a half-written database). 0 or -1. */
static int copy_file_atomic(const char *src, const char *dst)
{
    char tmp[320];
    snprintf(tmp, sizeof tmp, "%s.new", dst);
    int in = open(src, O_RDONLY | O_CLOEXEC);
    if (in < 0) return -1;
    int out = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (out < 0) { close(in); return -1; }
    char buf[65536];
    int rc = 0;
    for (;;) {
        ssize_t n = read(in, buf, sizeof buf);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) { rc = -1; break; }
        if (n == 0) break;
        for (ssize_t off = 0; off < n; ) {
            ssize_t w = write(out, buf + off, (size_t)(n - off));
            if (w < 0 && errno == EINTR) continue;
            if (w <= 0) { rc = -1; break; }
            off += w;
        }
        if (rc) break;
    }
    if (rc == 0 && fchmod(out, 0644) != 0) rc = -1;
    if (close(out) != 0) rc = -1;
    close(in);
    if (rc == 0 && rename(tmp, dst) != 0) rc = -1;
    if (rc) unlink(tmp);
    return rc;
}

static void location_assets_seed(void)
{
    static const char *const names[] = { "geoip.dat", "geosite.dat" };
    u_mkdir_p(LOCATION_ASSETS_DIR, 0755);
    chmod(LOCATION_ASSETS_DIR, 0755);
    for (size_t i = 0; i < sizeof names / sizeof *names; i++) {
        char dst[300], src[300];
        struct stat st;
        snprintf(dst, sizeof dst, "%s/%s", LOCATION_ASSETS_DIR, names[i]);
        bin(src, sizeof src, names[i]);
        if (lstat(dst, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0) continue;   /* the user's file, or an earlier copy */
        unlink(dst);                                              /* empty file, dangling link from an older build */
        if (copy_file_atomic(src, dst) != 0) log_msg("cannot copy %s -> %s: %s", src, dst, strerror(errno));
    }
}

/* An external API session (level 3) can bring its own .dat databases: the app puts them in OVERRIDE_DIR/assets
 * (tmpfs, never in DATADIR). Every other *.dat of the user's location_assets that the session does not replace is
 * COPIED in beside them, so geoip.dat / geosite.dat / "ext:" files that the session leaves alone keep working: xray is
 * given one directory only. Gone with the session directory. */
#define SESSION_ASSETS_DIR OVERRIDE_DIR "/assets"

static bool has_dat_suffix(const char *n)
{
    size_t l = strlen(n);
    return l > 4 && !strcmp(n + l - 4, ".dat");
}

/* Returns true when the session brought a directory of its own (and it is now complete). */
static bool session_assets_seed(void)
{
    struct stat st;
    if (!u_ov_active() || stat(SESSION_ASSETS_DIR, &st) != 0 || !S_ISDIR(st.st_mode)) return false;
    chmod(SESSION_ASSETS_DIR, 0755);       /* xray's uid walks it through the fd: it needs x on the directory itself */
    DIR *d = opendir(LOCATION_ASSETS_DIR);
    if (!d) { log_msg("cannot read %s: %s", LOCATION_ASSETS_DIR, strerror(errno)); return true; }
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        char src[600], dst[600];
        if (!has_dat_suffix(e->d_name) || strchr(e->d_name, '/')) continue;
        snprintf(src, sizeof src, "%s/%s", LOCATION_ASSETS_DIR, e->d_name);
        snprintf(dst, sizeof dst, "%s/%s", SESSION_ASSETS_DIR, e->d_name);
        if (strlen(src) >= 300 || strlen(dst) >= 300) continue;                /* copy_file_atomic's buffers */
        if (lstat(dst, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0) continue;     /* the session's own file */
        if (stat(src, &st) != 0 || !S_ISREG(st.st_mode)) continue;
        if (copy_file_atomic(src, dst) != 0) log_msg("cannot copy %s -> %s: %s", src, dst, strerror(errno));
    }
    closedir(d);
    log_msg("session brings its own geo databases (%s)", SESSION_ASSETS_DIR);
    return true;
}

/* O_CLOEXEC directory fd, moved above the low fds that the child dup2()s over (0, 1, 2 can be free in a daemon). */
static int location_assets_open(void)
{
    location_assets_seed();
    const char *dir = session_assets_seed() ? SESSION_ASSETS_DIR : LOCATION_ASSETS_DIR;
    int fd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) { log_msg("cannot open %s: %s (xray uses the bundled databases)", dir, strerror(errno)); return -1; }
    int hi = fcntl(fd, F_DUPFD_CLOEXEC, 10);
    if (hi >= 0) { close(fd); fd = hi; }
    return fd;
}

/* Everything async-unsafe happens BEFORE fork; the child only dup2()s, drops privileges (system calls
 * only) and execs. If the drop (or the exec) fails, the child tells the parent through a CLOEXEC pipe:
 * a successful exec closes it, so EOF there means "xray is running". */
static pid_t spawn_xray(int *dns_fd_out)
{
    char xray[300], cfg[300], envfd[32], envasset[64], envdns[32], envfake[40];
    *dns_fd_out = -1;
    bin(xray, sizeof xray, "xray");
    {   /* only the xray-core this helper was built with may run */
        char resolved[300], why[512];
        if (mv_xray_verify(xray, resolved, sizeof resolved, why, sizeof why) != 0) { log_msg("%s", why); return -1; }
    }
    u_ov_path(cfg, sizeof cfg, CONFIG_NAME, DATADIR "/" CONFIG_NAME);   /* override session first */
    char token[33];
    bool use_bpf = bpf_config_token(token);
    bool use_tproxy = !use_bpf && tproxy_config_port(NULL);
    bool use_tun = !use_bpf && !use_tproxy;
    int tun = use_tun ? open_tun_retry() : -1;
    if (use_tun && tun < 0) return -1;
    int cfgfd = config_to_fd(cfg);
    if (cfgfd < 0) { close(tun); return -1; }
    int assetfd = location_assets_open();            /* -1: xray falls back to the bundled databases next to its binary */
    int dns_sv[2] = { -1, -1 };
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, dns_sv) < 0) {
        log_msg("socketpair for system dns failed: %s", strerror(errno));
        dns_sv[0] = dns_sv[1] = -1;
    } else {
        int hi = fcntl(dns_sv[1], F_DUPFD_CLOEXEC, 10);
        if (hi >= 0) { close(dns_sv[1]); dns_sv[1] = hi; }
    }
    snprintf(envfd, sizeof envfd, "XRAY_TUN_FD=%d", tun);
    snprintf(envasset, sizeof envasset, "XRAY_LOCATION_ASSET=/proc/self/fd/%d", assetfd);
    if (dns_sv[1] >= 0) snprintf(envdns, sizeof envdns, "MV_DNS_SYSTEM_FD=%d", dns_sv[1]);
    int fakefd = fakedns_maps_fd();                  /* stays open here: never close it */
    if (fakefd >= 0) snprintf(envfake, sizeof envfake, "MV_FAKEDNS_MAPS_FD=%d", fakefd);
    int n = 0; while (environ[n]) n++;
    char **env = malloc((n + 5) * sizeof *env);
    int m = 0;
    for (int i = 0; i < n; i++) {
        if (!strncmp(environ[i], "XRAY_LOCATION_ASSET=", 20) || !strncmp(environ[i], "XRAY_TUN_FD=", 12) ||
            !strncmp(environ[i], "MV_DNS_SYSTEM_FD=", 17) ||
            !strncmp(environ[i], "MV_FAKEDNS_MAPS_FD=", 19)) continue;
        env[m++] = environ[i];
    }
    if (tun >= 0) env[m++] = envfd;
    if (assetfd >= 0) env[m++] = envasset;
    if (dns_sv[1] >= 0) env[m++] = envdns;
    if (fakefd >= 0) env[m++] = envfake;
    env[m] = NULL;
    char *argv[] = { xray, "run", "-c", "stdin:", "-format", "json", NULL };
    int out = log_fd();

    mv_priv pv;
    /* bpf2socks forces every UDP :53 packet into the bridge BEFORE its uid bypass, so xray's own lookups (localdns)
     * would loop back into xray. Only its gid bypass runs earlier: share the bridge's gid in that engine. */
    gid_t xgid = use_bpf ? MV_XRAY_BPF_GID : MV_XRAY_GID;
    bool drop = mv_priv_prepare(&pv, MV_XRAY_UID, xgid) == 0;
    if (!drop) log_msg("no ambient capabilities on this kernel (%s): xray keeps running as root (gid %d)", strerror(errno), (int)MV_XRAY_BPF_GID);

    int ep[2];
    if (pipe2(ep, O_CLOEXEC) < 0) {
        log_msg("pipe2 failed: %s", strerror(errno));
        close(tun); close(cfgfd); if (assetfd >= 0) close(assetfd);
        if (dns_sv[0] >= 0) close(dns_sv[0]);
        if (dns_sv[1] >= 0) close(dns_sv[1]);
        free(env);
        return -1;
    }

    pid_t pid = fork();
    if (pid == 0) {
        int rec[2];
        setsid();
        if (tun >= 0) fcntl(tun, F_SETFD, 0);        /* the fds xray must inherit: the tun ... */
        if (assetfd >= 0) fcntl(assetfd, F_SETFD, 0);/* ... the geo database directory ... */
        if (dns_sv[1] >= 0) fcntl(dns_sv[1], F_SETFD, 0); /* ... and the system DNS socket */
        if (fakefd >= 0) fcntl(fakefd, F_SETFD, 0); /* ... and the FakeDNS map */
        dup2(cfgfd, 0);                              /* config; dup2 clears CLOEXEC on the copy */
        if (out >= 0) { dup2(out, 1); dup2(out, 2); }
        (void)mv_oom_protect(0);                     /* oom_score_adj -1000, needs root: before the drop; verified below */
        if (drop) {
            int step = mv_priv_drop(&pv);
            if (step != MV_PRIV_OK) {
                rec[0] = step; rec[1] = errno;
                (void)!write(ep[1], rec, sizeof rec);
                _exit(126);
            }
        } else {
            /* Changing gid while staying uid 0 keeps all root capabilities across execve(). The unique gid is what
             * XRAY_SELF_GID / tproxy's gid guard recognise when xray cannot drop to MV_XRAY_UID (kernel < 4.3). */
            (void)setresgid(MV_XRAY_BPF_GID, MV_XRAY_BPF_GID, MV_XRAY_BPF_GID);
        }
        execve(xray, argv, env);
        rec[0] = -1; rec[1] = errno;
        (void)!write(ep[1], rec, sizeof rec);
        _exit(127);
    }
    close(ep[1]); close(tun); close(cfgfd); if (assetfd >= 0) close(assetfd);
    if (dns_sv[1] >= 0) close(dns_sv[1]);
    free(env);   /* only xray keeps the tun / dns child end alive */
    if (pid < 0) {
        log_msg("fork failed: %s", strerror(errno));
        close(ep[0]);
        if (dns_sv[0] >= 0) close(dns_sv[0]);
        return -1;
    }

    int rec[2] = { 0, 0 };
    ssize_t r;
    do r = read(ep[0], rec, sizeof rec); while (r < 0 && errno == EINTR);
    close(ep[0]);
    if (r == (ssize_t)sizeof rec) {
        int st; waitpid(pid, &st, 0);
        if (dns_sv[0] >= 0) close(dns_sv[0]);
        if (rec[0] < 0) log_msg("cannot execute %s: %s", xray, strerror(rec[1]));
        else log_msg("cannot drop xray to uid %d gid %d: %s failed: %s", (int)MV_XRAY_UID, (int)xgid,
                     mv_priv_step_name(rec[0]), strerror(rec[1]));
        return -1;
    }
    oom_check(pid);
    if (drop) log_msg("xray runs as uid %d gid %d with all capabilities kept (ambient)", (int)MV_XRAY_UID, (int)xgid);
    if (proc_track_pid(pid, "xray", xray_exited) != 0) {
        /* without a tracked pid + reaper we could neither tell its state nor clear its zombie */
        log_msg("cannot track xray pid %d (no reaper thread): killing it", (int)pid);
        if (dns_sv[0] >= 0) close(dns_sv[0]);
        int st; kill(pid, SIGKILL); waitpid(pid, &st, 0);
        return -1;
    }
    *dns_fd_out = dns_sv[0];
    return pid;
}

/* Deliberate stop of our own xray. It is untracked FIRST, so that its exit is never reported as a crash
 * (status would flicker "crashed" between the kill and the untrack). A child that already died is not
 * signalled: its pid is free and may belong to somebody else by now. */
static void kill_tracked_xray(void)
{
    bool alive = proc_running("xray");
    pid_t p = g_xray;
    proc_untrack("xray");
    if (alive) kill_and_wait(p);
}

/* A pid left in the pidfile by a previous service. Pids get reused, so it is only killed when it still is
 * this module's xray binary. (Our own child never goes through here: it is tracked.) */
static void kill_stale_pidfile(void)
{
    char b[32];
    if (u_read(PIDFILE, b, sizeof b) > 0) {
        pid_t p = atoi(b);
        if (p > 1 && p != g_xray) {
            char link[64], want[300], got[300];
            snprintf(link, sizeof link, "/proc/%d/exe", (int)p);
            bin(want, sizeof want, "xray");
            ssize_t n = readlink(link, got, sizeof got - 1);
            if (n > 0) {
                got[n] = 0;
                if (!strcmp(got, want)) { log_msg("killing untracked xray pid %d from pidfile", (int)p); kill_and_wait(p); }
                else log_msg("pidfile pid %d is %s, not xray: left alone", (int)p, got);
            }
        }
    }
}

static bool config_ok(void)
{
    struct stat st;
    char p[300];
    u_ov_path(p, sizeof p, CONFIG_NAME, DATADIR "/" CONFIG_NAME);
    return stat(p, &st) == 0 && st.st_size > 0;
}

/* The ENABLED_FLAG decides what is resumed at boot. A temporary override session must never change it:
 * after a reboot the session is gone and only what the user had set up may come back. */
static void enabled_set(bool on)
{
    if (u_ov_active()) return;
    if (on) u_write(ENABLED_FLAG, ""); else unlink(ENABLED_FLAG);
}

int start_xray(void)
{
    if (proc_running("xray")) { log_msg("xray already running (pid %d)", (int)g_xray); return 0; }
    if (!config_ok()) { log_msg("refusing to start: %s missing or empty", CONFIG_NAME); return -1; }
    xlog_flush();
    int dns_fd = -1;
    g_xray = spawn_xray(&dns_fd);
    if (g_xray <= 0) { g_xray = 0; sysdns_detach(true); return -1; }
    sysdns_attach(dns_fd);
    u_writef(PIDFILE, "%d\n", (int)g_xray);
    char token[33];
    int tp_port = 0;
    int eng = bpf_config_token(token) ? ENG_BPF : (tproxy_config_port(&tp_port) ? ENG_TPROXY : ENG_TUN);
    if (eng == ENG_TPROXY) log_msg("xray (tproxy=:%d) started with pid %d", tp_port, (int)g_xray);
    else if (eng == ENG_BPF) log_msg("xray (bpf2socks) started with pid %d", (int)g_xray);
    else log_msg("xray (tun=%s) started with pid %d", TUN_NAME, (int)g_xray);
    if (apply_routing_rules() != 0 && eng != ENG_TUN) {
        /* nothing would capture traffic: do not report "running" */
        stop_xray();
        return -1;
    }
    g_active_eng = eng;
    g_active_tp_port = tp_port;
    /* upstream setting is saved with settings that force a full restart and
     * the monitor only reacts to route events: re-pin the uid rule here */
    refresh_uid_rule();
    apps_monitor_start();
    enabled_set(true);
    notify_app_state();
    return 0;
}

int stop_xray(void)
{
    apps_monitor_stop();
    clear_routing_rules();
    kill_tracked_xray();
    kill_stale_pidfile();
    sysdns_detach(true);
    unlink(PIDFILE);
    g_xray = 0;
    g_active_eng = ENG_TUN;
    g_active_tp_port = 0;
    enabled_set(false);
    log_msg("xray stopped");
    notify_app_state();
    xlog_save(XRAY_LOG_FILE);   /* keep last run's output for the UI */
    xlog_flush();
    return 0;
}

/* Swap the process for a fresh one on the new config WITHOUT touching
 * firewall/policy routing (only the tun device is recreated). */
int restart_xray(void)
{
    if (!config_ok()) { log_msg("refusing to reload: %s missing or empty", CONFIG_NAME); return -1; }
    char token[33];
    int tp_port = 0;
    int eng = bpf_config_token(token) ? ENG_BPF : (tproxy_config_port(&tp_port) ? ENG_TPROXY : ENG_TUN);
    int was_eng = proc_pid("bpf2socks") != 0 ? ENG_BPF : g_active_eng;
    if (eng != was_eng || (eng == ENG_TPROXY && tp_port != g_active_tp_port)) {
        /* the engine (or TPROXY listener port) changed: rebuild the firewall cleanly */
        hold_traffic();
        stop_xray();
        int r = start_xray();
        release_traffic();
        return r;
    }
    if (eng == ENG_TUN) {
        root_direct_window(true);               /* uid 0 (dnsjson) keeps the real network while the tun is down */
        install_tun_blackhole();                /* fail closed for everyone else while the tun is gone */
    } else if (eng == ENG_TPROXY) {
        root_direct_window(true);               /* xt_TPROXY already drops when listener is closed; keep uid 0 direct */
    }
    kill_tracked_xray();
    kill_stale_pidfile();
    sysdns_detach(false);
    xlog_save(XRAY_LOG_FILE);
    xlog_flush();
    int dns_fd = -1;
    g_xray = spawn_xray(&dns_fd);
    if (g_xray <= 0) {
        g_xray = 0; sysdns_detach(true);
        if (eng != ENG_BPF) root_direct_window(false);
        return -1;
    }
    sysdns_attach(dns_fd);
    u_writef(PIDFILE, "%d\n", (int)g_xray);
    log_msg("xray reloaded with pid %d (engine=%s, firewall/ip-rule left untouched)",
            (int)g_xray, eng == ENG_TPROXY ? "tproxy" : (eng == ENG_BPF ? "bpf2socks" : TUN_NAME));
    int rc = 0;
    if (eng == ENG_TUN) {
        rc = configure_tun_iface();
        root_direct_window(false);              /* tun is back: uid 0 returns to normal routing */
    } else if (eng == ENG_TPROXY) {
        root_direct_window(false);
    } else if (!bpf_running_with(token)) rc = apply_routing_rules() ? -1 : 0;
    if (rc < 0) return -1;
    enabled_set(true);
    return 0;
}
