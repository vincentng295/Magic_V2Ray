/* Exclude Apps (service.sh section 6): one `-m owner --uid-owner <uid> -j ACCEPT`
 * rule per excluded uid in mangle/XRAY_EXCLUDE_APP, kept current by inotify. */
#include "service.h"
#include "ipt.h"
#include <dirent.h>
#include <errno.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <unistd.h>

#define CHAIN "XRAY_EXCLUDE_APP"
/* filter/XRAY_EXCLUDE_TUN, hooked from filter/OUTPUT with `-o xraytun0`: one `-m owner --uid-owner <uid> -j DROP`
 * per excluded uid. The mangle ACCEPT above only keeps an excluded app from being *marked* into the tun; a socket
 * it binds to the tun itself (SO_BINDTODEVICE / `curl --interface xraytun0`, no CAP_NET_RAW needed on kernel >= 5.7)
 * never consults the fwmark rule: the kernel treats the destination as on-link and sends straight into xraytun0,
 * i.e. into the proxy, leaking the server exit IP to an app the user excluded. Nothing legitimate leaves xraytun0
 * from an excluded uid, so refuse it. */
#define TUN_CHAIN "XRAY_EXCLUDE_TUN"
typedef struct { ipt_tx *m4, *m6, *f4, *f6; } xtx;   /* mangle + filter transactions, v4 and v6 */
static worker_t g_mon;
static pthread_mutex_t g_ex = PTHREAD_MUTEX_INITIALIZER;

static bool valid_pkg(const char *s)
{
    if (!*s || s[0] == '.' || strstr(s, "..")) return false;
    for (; *s; s++)
        if (!((*s >= 'a' && *s <= 'z') || (*s >= 'A' && *s <= 'Z') || (*s >= '0' && *s <= '9') || *s == '_' || *s == '.'))
            return false;
    return true;
}

/* One line of the exclude list: "<pkg>" = the app of the owner (user 0), "<pkg>@<user>" = its instance in another
 * Android user (Dual apps 999, work profile 10, Secure Folder 150 ...). Each instance is listed on its own, so an
 * app can be excluded in one user and not in another. */
static bool parse_entry(const char *e, char *pkg, size_t cap, int *user)
{
    const char *at = strchr(e, '@');
    size_t n = at ? (size_t)(at - e) : strlen(e);
    if (!n || n >= cap) return false;
    memcpy(pkg, e, n); pkg[n] = 0;
    if (!valid_pkg(pkg)) return false;
    *user = 0;
    if (at) {
        char *end; long id = strtol(at + 1, &end, 10);
        if (at[1] < '0' || at[1] > '9' || *end || id <= 0 || id > 99999) return false;
        *user = (int)id;
    }
    return true;
}

/* The Magic V2Ray app itself is always bypassed while Exclude apps is on, whether
 * or not the user listed it: its own traffic (UI, update checks, helper calls)
 * must never be looped through the tunnel it controls. */
#define SELF_PKG "com.huskydg.magicv2ray"

/* Appends the entries of one list file: comments, CRs and blank lines removed. */
static void read_file(const char *path, char ***v, int *n, bool *self)
{
    char *raw = malloc(1 << 20);
    if (raw && u_read(path, raw, 1 << 20) >= 0) {
        char *save = NULL;
        for (char *l = strtok_r(raw, "\n", &save); l; l = strtok_r(NULL, "\n", &save)) {
            char *h = strchr(l, '#'); if (h) *h = 0;
            u_trim(l);
            if (!*l) continue;
            if (!strcmp(l, SELF_PKG)) *self = true;
            *v = realloc(*v, (*n + 1) * sizeof **v);
            (*v)[(*n)++] = strdup(l);
        }
    }
    free(raw);
}

/* Whitelist mode: the chains let listed uids and system uids through and bypass every other app uid. */
bool exclude_whitelist(void)
{
    char m[16] = "";
    if (!settings_is_true("excludeApps")) return false;
    settings_query("excludeMode", m, sizeof m);
    return !strcmp(m, "whitelist");
}

/* The user's list (only while the switch is on, see sync_exclude_apps) plus the session list; SELF_PKG
 * always present. Caller frees. */
static char **read_list(int *n, bool with_user_list)
{
    char **v = NULL; *n = 0;
    bool self = false;
    if (exclude_whitelist()) {                 /* the captured apps: never ourselves or a session's apps */
        char path[300], **sv = NULL; int sn = 0, k = 0; bool x = false;
        read_file(u_ov_path(path, sizeof path, "excludelist.txt", EXCLUDE_LIST_FILE), &v, n, &x);
        read_file(EXCLUDE_SESSION_FILE, &sv, &sn, &x);
        for (int i = 0; i < *n; i++) {
            bool drop = !strcmp(v[i], SELF_PKG);
            for (int j = 0; j < sn; j++) drop |= !strcmp(v[i], sv[j]);
            if (drop) free(v[i]); else v[k++] = v[i];
        }
        for (int j = 0; j < sn; j++) free(sv[j]);
        free(sv); *n = k;
        return v;
    }
    if (with_user_list) {
        char path[300];
        read_file(u_ov_path(path, sizeof path, "excludelist.txt", EXCLUDE_LIST_FILE), &v, n, &self);
    }
    read_file(EXCLUDE_SESSION_FILE, &v, n, &self);
    if (!self) {
        v = realloc(v, (*n + 1) * sizeof *v);
        v[(*n)++] = strdup(SELF_PKG);
    }
    return v;
}
static void free_list(char **v, int n) { for (int i = 0; i < n; i++) free(v[i]); free(v); }

/* Exclusion is on when the user switched it on, or while an external session has apps to keep out of the tunnel. */
static bool session_has_apps(void)
{
    char buf[4096];
    ssize_t r = u_read(EXCLUDE_SESSION_FILE, buf, sizeof buf - 1);
    if (r <= 0) return false;
    buf[r] = 0;
    for (char *p = buf; *p; p++)
        if (*p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') return true;
    return false;
}
static bool exclude_on(void) { return settings_is_true("excludeApps") || session_has_apps(); }

static bool list_has(const char *pkg, int user)
{
    int n; char **v = read_list(&n, settings_is_true("excludeApps")); bool r = false;
    for (int i = 0; i < n; i++) {
        char p[300]; int u;
        if (parse_entry(v[i], p, sizeof p, &u) && u == user && !strcmp(p, pkg)) { r = true; break; }
    }
    free_list(v, n);
    return r;
}

/* ---- Android users -------------------------------------------------------------------------------------------
 * An app can be installed more than once: for the owner (user 0, /data/data) and for every other user - work
 * profile (10+), Samsung Secure Folder (150), Xiaomi / Redmi "Dual apps" (999), ... Each instance is another uid
 * (user * 100000 + appId) and needs its own rule. An entry of the exclude list names one instance (see
 * parse_entry). Map file name: "<pkg>" for user 0 (as before), "<pkg>@<user>" for the others. */
#define USER_DIR    "/data/user"
#define USER_DE_DIR "/data/user_de"
#define PKG_LIST    "/data/system/packages.list"
#define MAX_USERS   32

static int list_users(int *ids)
{
    int n = 0;
    ids[n++] = 0;
    DIR *d = opendir(USER_DIR); struct dirent *e;
    if (!d) return n;
    while ((e = readdir(d)) && n < MAX_USERS) {
        char *end; long id = strtol(e->d_name, &end, 10);
        if (e->d_name[0] < '0' || e->d_name[0] > '9' || *end || id <= 0 || id > 99999) continue;
        ids[n++] = (int)id;
    }
    closedir(d);
    return n;
}

static void inst_dir(char *out, size_t cap, const char *pkg, int user)
{
    if (user == 0) snprintf(out, cap, APP_DATA_DIR "/%s", pkg);
    else snprintf(out, cap, USER_DIR "/%d/%s", user, pkg);
}
static void inst_de_dir(char *out, size_t cap, const char *pkg, int user)
{
    snprintf(out, cap, USER_DE_DIR "/%d/%s", user, pkg);
}
static void inst_key(char *out, size_t cap, const char *pkg, int user)
{
    if (user == 0) snprintf(out, cap, "%s", pkg);
    else snprintf(out, cap, "%s@%d", pkg, user);
}

/* Fallback for Direct Boot / unmounted CE storage: read base appId from packages.list. */
static long pkg_list_uid(const char *pkg, int user)
{
    FILE *f = fopen(PKG_LIST, "re");
    if (!f) return -1;
    char line[512], name[256];
    unsigned long base = 0;
    long found = -1;
    while (fgets(line, sizeof line, f)) {
        if (sscanf(line, "%255s %lu", name, &base) == 2 && !strcmp(name, pkg) && base >= 1000 && base < 100000) {
            found = (long)user * 100000L + (long)base;
            break;
        }
    }
    fclose(f);
    return found;
}

static long inst_uid(const char *pkg, int user, int tries)
{
    char p_ce[300], p_de[300]; struct stat st;
    inst_dir(p_ce, sizeof p_ce, pkg, user);
    inst_de_dir(p_de, sizeof p_de, pkg, user);
    for (int n = 0;;) {
        /* DE storage is mounted before first screen unlock (Direct Boot); CE follows after unlock. */
        if (stat(p_de, &st) == 0 && st.st_uid >= 1000u) return (long)st.st_uid;
        if (stat(p_ce, &st) == 0 && st.st_uid >= 1000u) return (long)st.st_uid;
        if (user == 0 || stat(p_de, &st) == 0 || stat(p_ce, &st) == 0) {
            long u = pkg_list_uid(pkg, user);
            if (u >= 1000) return u;
        }
        if (++n >= tries) return -1;
        u_msleep(200);
    }
}

long self_app_uid(int tries) { return inst_uid(SELF_PKG, 0, tries); }

/* The uids Exclude apps names right now, for an engine that takes them as a list. */
int exclude_uids(uint32_t *out, int max)
{
    if (!exclude_on()) return 0;
    int n, m = 0; char **v = read_list(&n, settings_is_true("excludeApps"));
    for (int i = 0; i < n && m < max; i++) {
        char pkg[300]; int user;
        if (!parse_entry(v[i], pkg, sizeof pkg, &user)) continue;
        long uid = inst_uid(pkg, user, 1);
        if (uid >= 0) out[m++] = (uint32_t)uid;
    }
    free_list(v, n);
    return m;
}

static long record_get(const char *key)
{
    char p[340], b[32];
    snprintf(p, sizeof p, EXCLUDE_MAP_DIR "/%s", key);
    if (u_read(p, b, sizeof b) <= 0) return -1;
    return atol(b);
}
static void record_set(const char *key, long uid)
{
    char p[340]; snprintf(p, sizeof p, EXCLUDE_MAP_DIR "/%s", key);
    if (uid < 0) unlink(p); else u_writef(p, "%ld\n", uid);
}
static bool held_by_other(const char *key, long uid)
{
    DIR *d = opendir(EXCLUDE_MAP_DIR); struct dirent *e; bool r = false;
    if (!d) return false;
    while ((e = readdir(d)))
        if (e->d_name[0] != '.' && strcmp(e->d_name, key) && record_get(e->d_name) == uid) { r = true; break; }
    closedir(d);
    return r;
}

/* x NULL => open, edit and commit our own transactions. */
static void uid_rule(long uid, bool add, xtx *x)
{
    bool wl = exclude_whitelist();   /* listed uid: RETURN (captured), inserted ahead of the catch-all */
    ipt_spec acc = IPT_SPEC(.owner = true, .uid_lo = uid, .uid_hi = uid, .target = wl ? MVT_RETURN : MVT_ACCEPT);
    ipt_spec blk = IPT_SPEC(.owner = true, .uid_lo = uid, .uid_hi = uid, .target = wl ? MVT_RETURN : MVT_DROP);
    for (int i = 0; i < 2; i++) {
        int fam = i ? AF_INET6 : AF_INET;
        ipt_tx *m = x ? (i ? x->m6 : x->m4) : ipt_tx_begin(fam, "mangle");
        ipt_tx *f = x ? (i ? x->f6 : x->f4) : ipt_tx_begin(fam, "filter");
        if (m) { if (add && wl) ipt_insert(m, CHAIN, 1, &acc); else if (add) ipt_append(m, CHAIN, &acc); else ipt_delete(m, CHAIN, &acc); }
        if (f) { if (add && wl) ipt_insert(f, TUN_CHAIN, 1, &blk); else if (add) ipt_append(f, TUN_CHAIN, &blk); else ipt_delete(f, TUN_CHAIN, &blk); }
        if (!x) { if (m) ipt_tx_commit(m); if (f) ipt_tx_commit(f); }
    }
}

/* one instance of pkg (in `user`) */
static int inst_add(const char *pkg, int user, int tries, xtx *x)
{
    long uid = inst_uid(pkg, user, tries);
    if (!valid_pkg(pkg) || uid < 0) return -1;
    char key[340]; inst_key(key, sizeof key, pkg, user);
    long old = record_get(key);
    if (old == uid) return 0;
    if (old >= 0) {                    /* came back under a different uid unnoticed */
        record_set(key, -1);
        if (!held_by_other(key, old)) uid_rule(old, false, x);
    }
    record_set(key, uid);
    if (!held_by_other(key, uid)) uid_rule(uid, true, x);   /* shared uid already has its rule */
    log_msg("exclude apps: %s (user %d, uid %ld) excluded", pkg, user, uid);
    return 0;
}

static int inst_remove(const char *pkg, int user, xtx *x)
{
    if (!valid_pkg(pkg)) return -1;
    char key[340]; inst_key(key, sizeof key, pkg, user);
    long uid = record_get(key);
    if (uid < 0) return 0;
    record_set(key, -1);
    if (!held_by_other(key, uid)) uid_rule(uid, false, x);
    log_msg("exclude apps: %s (user %d, uid %ld) no longer excluded", pkg, user, uid);
    return 0;
}

static void reconcile(xtx *x)
{
    int n; char **v = read_list(&n, settings_is_true("excludeApps"));
    for (int i = 0; i < n; i++) {
        char pkg[300], p_ce[340], p_de[340]; int user; struct stat st;
        if (!parse_entry(v[i], pkg, sizeof pkg, &user)) continue;
        inst_dir(p_ce, sizeof p_ce, pkg, user);
        inst_de_dir(p_de, sizeof p_de, pkg, user);
        bool present = (stat(p_de, &st) == 0 && S_ISDIR(st.st_mode)) ||
                       (stat(p_ce, &st) == 0 && S_ISDIR(st.st_mode)) ||
                       (user == 0 && pkg_list_uid(pkg, 0) >= 1000);
        if (present) inst_add(pkg, user, 1, x);
        else inst_remove(pkg, user, x);
    }
    free_list(v, n);
}

void ensure_exclude_app_chain(void)
{
    for (int i = 0; i < 2; i++) {
        ipt_tx *t = ipt_tx_begin(i ? AF_INET6 : AF_INET, "mangle");
        if (t) { ipt_new_chain(t, CHAIN); ipt_tx_commit(t); }
        t = ipt_tx_begin(i ? AF_INET6 : AF_INET, "filter");
        if (t) { ipt_new_chain(t, TUN_CHAIN); ipt_tx_commit(t); }
    }
}

/* Full reset + rebuild, called BEFORE XRAY_MARK is attached to OUTPUT so
 * excluded apps are never briefly proxied. */
void sync_exclude_apps(void)
{
    bool on = exclude_on();
    pthread_mutex_lock(&g_ex);
    xtx x = { ipt_tx_begin(AF_INET, "mangle"), ipt_tx_begin(AF_INET6, "mangle"),
              ipt_tx_begin(AF_INET, "filter"),  ipt_tx_begin(AF_INET6, "filter") };
    ipt_tx *ts[4] = { x.m4, x.m6, x.f4, x.f6 };
    const char *cn[4] = { CHAIN, CHAIN, TUN_CHAIN, TUN_CHAIN };
    for (int i = 0; i < 4; i++) if (ts[i]) { ipt_new_chain(ts[i], cn[i]); ipt_flush_chain(ts[i], cn[i]); }
    u_clear_dir(EXCLUDE_MAP_DIR);
    u_mkdir_p(EXCLUDE_MAP_DIR, 0700);
    if (!on) log_msg("exclude apps: disabled");
    else {
        if (exclude_whitelist()) {             /* tail rule: every app uid that is not listed bypasses */
            ipt_spec acc = IPT_SPEC(.owner = true, .uid_lo = 10000, .uid_hi = 0xFFFFFFFEu, .target = MVT_ACCEPT);
            ipt_spec blk = IPT_SPEC(.owner = true, .uid_lo = 10000, .uid_hi = 0xFFFFFFFEu, .target = MVT_DROP);
            for (int i = 0; i < 4; i++) if (ts[i]) ipt_append(ts[i], cn[i], i < 2 ? &acc : &blk);
        }
        reconcile(&x);
    }            /* a missing family (e.g. no ip6tables) is simply skipped */
    for (int i = 0; i < 4; i++) if (ts[i]) ipt_tx_commit(ts[i]);
    if (on) {
        int cnt = 0; DIR *d = opendir(EXCLUDE_MAP_DIR); struct dirent *e;
        if (d) { while ((e = readdir(d))) if (e->d_name[0] != '.') cnt++; closedir(d); }
        log_msg("exclude apps: %d app(s) in " CHAIN, cnt);
    }
    pthread_mutex_unlock(&g_ex);
}

/* inotify watch descriptor -> Android user. wd 0 slot unused; the "/data/user" directory itself maps to -1. */
typedef struct { int wd, user; } uwatch;

static int watch_user(int in, uwatch *w, int *nw, int user)
{
    char dir[64];
    if (user == 0) snprintf(dir, sizeof dir, "%s", APP_DATA_DIR);
    else snprintf(dir, sizeof dir, USER_DIR "/%d", user);
    for (int i = 0; i < *nw; i++) if (w[i].user == user) return 0;
    if (*nw >= MAX_USERS + 1) return -1;
    int wd = inotify_add_watch(in, dir, IN_CREATE | IN_DELETE);
    if (wd < 0) return -1;
    w[*nw].wd = wd; w[*nw].user = user; (*nw)++;
    return 0;
}

static void monitor_main(int stop_fd)
{
    int in = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
    uwatch w[MAX_USERS + 2]; int nw = 0;
    if (in < 0 || inotify_add_watch(in, APP_DATA_DIR, IN_CREATE | IN_DELETE) < 0) {
        log_msg("apps monitor: cannot watch %s (%s)", APP_DATA_DIR, strerror(errno));
        if (in >= 0) close(in);
        return;
    }
    nw = 0;
    watch_user(in, w, &nw, 0);
    int users[MAX_USERS], nu = list_users(users);
    for (int i = 1; i < nu; i++) watch_user(in, w, &nw, users[i]);
    int udir_wd = inotify_add_watch(in, USER_DIR, IN_CREATE | IN_DELETE);   /* a user (dual apps, work profile) appears */
    if (worker_wait(stop_fd, 300)) { close(in); return; }
    if (exclude_on()) { pthread_mutex_lock(&g_ex); reconcile(NULL); pthread_mutex_unlock(&g_ex); }  /* anything missed meanwhile */
    proxy_allow_self(false);           /* the app's own uid may have changed (reinstall) while we were not watching */
    log_msg("apps monitor: watching %s and %d other user(s)", APP_DATA_DIR, nw - 1);
    for (;;) {
        struct pollfd p[2] = { { in, POLLIN, 0 }, { stop_fd, POLLIN, 0 } };
        if (poll(p, 2, -1) < 0 && errno != EINTR) break;
        if (p[1].revents) break;
        char buf[4096] __attribute__((aligned(8)));
        ssize_t n = read(in, buf, sizeof buf);
        for (char *q = buf; n > 0 && q < buf + n;) {
            struct inotify_event *ev = (struct inotify_event *)q;
            q += sizeof *ev + ev->len;
            if (!ev->len) continue;
            if (ev->wd == udir_wd) {                 /* /data/user/<id> created or removed */
                char *end; long id = strtol(ev->name, &end, 10);
                if (*end || id <= 0 || id > 99999) continue;
                if (ev->mask & IN_CREATE) {
                    u_msleep(500);                   /* its contents are created right after the directory */
                    watch_user(in, w, &nw, (int)id);
                    log_msg("apps monitor: user %ld appeared", id);
                    if (exclude_on()) { pthread_mutex_lock(&g_ex); reconcile(NULL); pthread_mutex_unlock(&g_ex); }
                }
                continue;
            }
            int user = -1;
            for (int i = 0; i < nw; i++) if (w[i].wd == ev->wd) { user = w[i].user; break; }
            if (user < 0 || !valid_pkg(ev->name)) continue;
            /* always: the app's own uid decides who may reach the proxy, exclusion or not */
            if (user == 0 && !strcmp(ev->name, SELF_PKG)) proxy_allow_self((ev->mask & IN_DELETE) != 0);
            pthread_mutex_lock(&g_ex);
            if (ev->mask & IN_CREATE) {
                /* the exclusion rules only exist while Exclude apps is on (read_list always adds SELF_PKG) */
                if (exclude_on() && list_has(ev->name, user) && inst_add(ev->name, user, 15, NULL) < 0)
                    log_msg("apps monitor: could not read uid of %s (user %d)", ev->name, user);
            } else if (ev->mask & IN_DELETE) inst_remove(ev->name, user, NULL);
            pthread_mutex_unlock(&g_ex);
        }
    }
    close(in);
    log_msg("apps monitor exiting");
}

void apps_monitor_stop(void) { worker_stop(&g_mon); }

/* Always runs while the engine does: besides keeping the Exclude apps rules current (only when that is on) it
 * has to notice the Magic V2Ray app's uid, which gets access to the proxy inbound. */
void apps_monitor_start(void)
{
    apps_monitor_stop();
    if (worker_start(&g_mon, "monitor_apps", monitor_main) == 0) log_msg("apps monitor running");
}
