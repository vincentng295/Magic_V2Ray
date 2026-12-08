#include "../jni/service/netlink.h"
#include <linux/fib_rules.h>
#include <sys/socket.h>
#include <stdio.h>
#include <assert.h>
/* live test (needs root): gcc -D_GNU_SOURCE -o /tmp/live_rules native/tests/live_rules.c native/jni/service/netlink.c && unshare -n /tmp/live_rules */
#define U 999909999u
int main(void){
  nl_rule r = NL_RULE(AF_INET); r.has_uid = true; r.uid_lo = r.uid_hi = U; r.table = 1002; r.pref = 1000;
  assert(!nl_uid_rule_exists(AF_INET,1000,U,1002));
  assert(nl_rule_add(&r)==0);
  assert(nl_uid_rule_exists(AF_INET,1000,U,1002));
  assert(nl_uid_rule_table(AF_INET,1000,U)==1002);
  assert(!nl_uid_rule_exists(AF_INET,1000,U,999));      /* wrong table */
  assert(!nl_uid_rule_exists(AF_INET,1000,U+1,1002));   /* wrong uid */
  assert(!nl_uid_rule_exists(AF_INET6,1000,U,1002));    /* other family */
  nl_rule d = NL_RULE(AF_INET); d.has_uid=true; d.uid_lo=d.uid_hi=U; d.pref=1000;
  assert(nl_rule_del_all(&d)==1);
  assert(!nl_uid_rule_exists(AF_INET,1000,U,1002));
  puts("PASS"); return 0; }
