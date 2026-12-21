/* rtnetlink client: replaces every `ip ...` call in service.sh. */
#ifndef MV_NETLINK_H
#define MV_NETLINK_H
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>

typedef struct {
    int family;                 /* AF_INET / AF_INET6 */
    uint8_t action;             /* FR_ACT_* ; 0 = unspecified (delete by other keys) */
    uint32_t pref;              /* 0 = unspecified */
    int table;                  /* -1 = none */
    bool has_mark; uint32_t mark;
    bool has_uid; uint32_t uid_lo, uid_hi;   /* FRA_UID_RANGE */
    uint32_t mask;              /* 0 = exact match (kernel default 0xffffffff), else FRA_FWMASK */
    const char *iif;
    const void *src, *dst; uint8_t src_len, dst_len;
    int suppress_plen;          /* -1 = none */
    uint32_t goto_pref;
} nl_rule;
#define NL_RULE(fam) { .family = (fam), .table = -1, .suppress_plen = -1 }

int  nl_rule_add(const nl_rule *r);        /* 0 / -errno (EEXIST is returned, caller may ignore) */
int  nl_rule_del(const nl_rule *r);        /* removes ONE matching rule */
int  nl_rule_del_all(const nl_rule *r);    /* removes all, returns how many */
/* true when the kernel really holds a rule with this pref (+ fwmark and/or table when given) */
bool nl_rule_exists(int family, uint32_t pref, bool has_mark, uint32_t mark, int table);
/* same, for a rule that matches the uid range [uid, uid] */
#define NL_TABLE_UNREACH (-2)       /* nl_uid_rule_exists(): match an `unreachable` rule instead of a table */
bool nl_uid_rule_exists(int family, uint32_t pref, uint32_t uid, int table);
/* table of the uid rule with this pref, or -1 when no such rule */
int  nl_uid_rule_table(int family, uint32_t pref, uint32_t uid);
/* table of the rule with this pref (+fwmark), or -1 when no such rule */
int  nl_rule_table(int family, uint32_t pref, bool has_mark, uint32_t mark);
/* Appends the non-link-local IPv6 addresses of `dev` to out, space separated; returns how many. */
int  nl_addr_list_v6(const char *dev, char *out, size_t cap);

/* Neighbour table (`ip neigh show`). state = NUD_* bits. Fills up to `max` entries and returns how many,
 * or -errno. */
typedef struct { char addr[64]; uint8_t mac[6]; bool has_mac; uint16_t state; unsigned ifindex; } nl_neigh;
int  nl_neigh_list(int family, nl_neigh *out, int max);

int  nl_route_replace_dev(int family, uint32_t table, const char *dev,
                          const void *prefsrc, uint32_t metric);
int  nl_route_blackhole(int family, uint32_t table, uint32_t metric);
int  nl_route_del_dev(int family, const void *dst, int plen, const char *dev); /* main table */
int  nl_route_flush_table(int family, uint32_t table);
int  nl_route_add_net(int family, uint32_t table, const char *dev, const void *dst, int plen);
int  nl_route_add_local(int family, const void *dst, int plen);   /* local <dst>/<plen> dev lo, local table */
int  nl_route_del_local(int family, const void *dst, int plen);
int  nl_route_add_unreach(int family, const void *dst, int plen);   /* unreachable <dst>/<plen>, local table */
int  nl_route_del_unreach(int family, const void *dst, int plen);
/* `local default dev lo` in `table`: whatever a rule sends there is delivered to this host */
int  nl_route_add_local_default(int family, uint32_t table);
/* default route through `dev` with a preferred source; -EEXIST if one with this metric is already there.
 * The delete removes only the route matching dev + metric, never the rest of the table. */
int  nl_route_add_default(int family, uint32_t table, const char *dev, const void *prefsrc, uint32_t metric);
int  nl_route_del_default(int family, uint32_t table, const char *dev, uint32_t metric);
/* true when the table has a unicast default route through a device (v4 or v6 per family) */
bool nl_table_has_default(int family, uint32_t table);

enum { NL_ADDR_NODAD = 1, NL_ADDR_NOPREFIXROUTE = 2 };
int  nl_addr_add(int family, const char *dev, const void *addr, int plen, int flags, bool replace);
int  nl_addr_del(int family, const char *dev, const void *addr, int plen);
bool nl_addr_has(int family, const char *dev, const void *addr, int plen);
bool nl_addr_first_v4(const char *dev, char *out, size_t cap);
/* Text laid out like `ip addr show <dev>`; malloc'd, NULL on failure. */
char *nl_addr_show(const char *dev);
/* Like nl_addr_show() but without time-varying fields (lease/lifetime timers); use it to fingerprint a network. */
char *nl_addr_show_stable(const char *dev);

/* Default-network lookup (replaces `ip rule show | grep | sed`). Returns the
 * table id of netd's "fwmark 0x0/0xffff iif lo lookup <tbl>" rule, or -1. */
int  nl_default_table(void);

/* Route/rule change notifications (replaces `ip monitor route rule`). */
int  nl_monitor_open(void);

int  link_set_mtu(const char *dev, int mtu);
int  link_set_up(const char *dev, bool up);
#endif
