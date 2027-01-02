/* Cross-module interfaces of the service. */
#ifndef MV_SERVICE_H
#define MV_SERVICE_H
#include "common.h"
#include <stddef.h>

/* worker.c - a monitor thread with a stop eventfd (the name only labels the thread) */
typedef struct { pthread_t th; bool started; int stop_fd; const char *name; void (*fn)(int stop_fd); } worker_t;
int  worker_start(worker_t *w, const char *track_name, void (*fn)(int stop_fd));
void worker_stop(worker_t *w);
/* waits up to ms; returns true when asked to stop */
bool worker_wait(int stop_fd, unsigned ms);

/* iface.c */
int  get_active_interface(char *out, size_t cap);     /* 0 ok, -1 none */
int  get_upstream_interface(char *out, size_t cap);
int  read_table_index(const char *iface);             /* -1 if absent */
int  apply_uid_rule(const char *iface);               /* uidrange MV_XRAY_UID lookup <iface table>; ""/NULL = unreachable (no network) */
int  refresh_uid_rule(void);
int  get_routed_interface(char *out, size_t cap);
void real_iface_refresh(void);                          /* "auto": ask Java (GetRealInterface); call WITHOUT g_lock */
void remove_uid_rule(void);                            /* v4 + v6 (and the legacy fwmark 255 rule) */
void remove_backup_rule(void);                         /* pref RULE_BACKUP_PRIORITY, v4 + v6 */
void print_netinfo(void);
void iface_monitor_start(void);
void iface_monitor_stop(void);

/* iface.c: routing table netd uses for an interface, -1 if none */
int table_for_iface(const char *iface);

/* radvd.c - RAs giving hotspot clients the IPv6 decoy while the upstream has no IPv6 */
void radvd_start(const char *const *bypass, int n);
void radvd_stop(void);

/* ula.c */
void ula_apply(const char *iface);
void ula_remove(void);

/* iphunt.c */
void ip_hunt_reset(void);
int  check_ip_hunter(const char *iface);
void network_reset(void);

/* exclude.c */
void ensure_exclude_app_chain(void);
void sync_exclude_apps(void);
void apps_monitor_start(void);
void apps_monitor_stop(void);
long self_app_uid(int tries);          /* uid of the Magic V2Ray app, -1 if unknown */

/* bpf.c - the "bpf2socks" root engine */
#define BPF_SOCKS_PORT 809          /* xray's flow-metadata inbound on TUN_ADDR (helper.js) */
#define BPF_PIN_DIR    "/sys/fs/bpf/magicv2ray"   /* bpf2socks' pinned objects (the tc programs for tether.c too) */
typedef struct {
    const char *const *ifaces; int n_ifaces;           /* outgoing interfaces left alone */
    const char *const *skip4; int n4;
    const char *const *skip6; int n6;
    const char *const *hotspot; int n_hotspot;         /* hotspotInterfaces: the bridge probes tc support when non-empty */
    bool ipv6;                                         /* "Enable IPv6"; off = IPv6 connects fail at once (see bpf.c) */
} bpf_policy;
bool bpf_config_token(char out[33]);                   /* true: the active config wants bpf2socks */
bool bpf_running_with(const char *token);
int  bpf_start(const char *token, const bpf_policy *p);
void bpf_stop(void);
bool exclude_whitelist(void);                           /* exclude.c: only listed apps + uid < 10000 are captured */
int  exclude_uids(uint32_t *out, int max);             /* exclude.c */

/* tether.c - hotspot clients under the bpf2socks engine: tc filters, reply routes, forward guard */
const char *const *tether_selectors(int *n);   /* interface names/prefixes ("ap+") treated as hotspot interfaces */
void tether_guard(bool on);                    /* reject forwarded traffic except through attached hotspot interfaces */
int  tether_start(void);                       /* after the bridge is up; 0, or -1 when its tc programs are missing */
void tether_stop(void);                        /* detach everything; the guard stays until tether_guard(false) */

/* tproxy.c - the "tproxy" root engine (kernel xt_TPROXY + policy routing to lo) */
#define TPROXY_PORT    810          /* default dokodemo-door TPROXY inbound port (helper.js) */
typedef struct {
    bool ipv6, tether;
    int mode;                                          /* networkMode: 0 all, 1 Wi-Fi/Eth, 2 Mobile */
    const char *const *bypass; int n_bypass;           /* outgoing interfaces left alone */
    const char *const *mobile; int n_mobile;           /* cellular / 464xlat CLAT interface prefixes */
    const char *const *skip4;  int n4;                 /* bypassed IPv4 LAN CIDRs */
    const char *const *skip6;  int n6;                 /* bypassed IPv6 LAN CIDRs */
} tp_policy;
bool tproxy_config_port(int *port_out);                /* true: the active config wants TPROXY */
int  tproxy_apply(int port, const tp_policy *p);
void tproxy_clear(void);
void tproxy_webui_sync(int port);
void tproxy_root_direct(bool on);
void tproxy_fake_icmp_attach(void);
void fake_icmp_hs_iface(const char *ifn, bool ipv6, bool add);   /* routing.c */

/* routing.c */
int  apply_routing_rules(void);
void webui_rules_sync(void);          /* routing.c: move the WebUI bypass rules to the port in webui_remote.json */
int  webui_port(void);                /* webui.c: TCP port of the switched-on remote WebUI, 0 = off */
void clear_routing_rules(void);
int  configure_tun_iface(void);
void install_tun_blackhole(void);
void hold_traffic(void);
void release_traffic(void);
void proxy_allow_self(bool remove); /* let the app itself reach the proxy inbound (see routing.c) */
void root_direct_window(bool on);   /* soft restart: let uid 0 bypass the tun blackhole */

/* dnsrefresh.c - re-pin localdns / gateway.local / outbound domain IPs after a network change (app_process) */
void dns_refresh_prepare(void);   /* before xray starts: refresh only, no restart */

bool run_app_main(const char *apk, const char *cls, const char *arg1, const char *arg2, int timeout_ms, char *res, size_t cap);

/* sysdns.c - dynamic localdns bridge (MV_DNS_SYSTEM_FD <-> SystemDnsMain app_process) */
void sysdns_attach(int xray_fd);
void sysdns_detach(bool stop_app);

/* latency.c */
void latency_monitor_start(void);
void latency_monitor_stop(void);

/* traffic.c - Traffic Monitor tab: per-client counters at the hotspot interface (mangle PREROUTING / POSTROUTING),
 * independent of xraytun0 */
int  traffic_poll(bool counting);   /* writes TRAFFIC_FILE; counting=false only reads (nothing is touched). 0 / -errno */
int  traffic_set(bool on);          /* per-device counting on / off (persistent); off removes the rules */
void traffic_autostart(void);       /* service start: reinstall the rules when counting is on */
int  traffic_reset(void);           /* zero the counters */
void traffic_remove(void);          /* remove hook, chain and rules (v4 + v6) */
/* device control (block / limit by MAC), see traffic.c */
int  traffic_ctl_cmd(const char *cmd);   /* "block <mac>" | "unblock <mac>" | "limit <mac> <bytes>" | "limit_all <bytes>" | "reset_mac <mac>" */
void traffic_ctl_apply(void);            /* re-install what the user set (service start) */
void traffic_ctl_remove(void);           /* remove hook + chain (service shutdown); the saved settings stay */

/* xray.c */
int  start_xray(void);
int  stop_xray(void);
void notify_app_state(void);                /* "xray started / stopped": wakes the app, see xray.c */
int  restart_xray(void);

/* xraylog.c - xray's output: anonymous pipe + reader thread + ring buffer in RAM (replaces the logservice daemon) */
int  xlog_init(void);                       /* creates the pipe, starts the thread; returns the write end */
void xlog_flush(void);
int  xlog_set_max(size_t n);                /* lines kept (default 1000) */
int  xlog_dump(const char *path, size_t n); /* newest n lines (0 = all) into path; 0 or -errno */
void xlog_save(const char *path);           /* xlog_dump(path, 0), errors ignored */

/* subupdate.c - subscription auto-update worker (hourly; writes pending_sublist.txt for the WebUI) */
void sub_update_start(void);
void sub_update_stop(void);

/* dnsrefresh.c / webui.c - the app's APK copy for app_process helpers, and the remote WebUI supervisor (root mode) */
bool find_apk(char *out, size_t cap);   /* <moddir>/app.apk, copied from `pm path` when missing */
void webui_start(void);
void webui_stop(void);

/* control.c */
int  control_run_prepare(void);        /* create + open the FIFO */
int  control_run(void);                /* blocks: FIFO command loop */
int  control_submit(const char *cmd);  /* write a command into the FIFO */

/* service_main.c */
void service_shutdown(void);           /* `stop_svc`: tear everything down; the caller then exits */
int  service_stop_request(void);       /* `service --stop`: ask the running service to stop */
/* routing.c - the upstream's own subnets are always bypassed */
#define UPSTREAM_CHAIN "XRAY_UPSTREAM"
void upstream_bypass_sync(const char *ifn);

#endif
