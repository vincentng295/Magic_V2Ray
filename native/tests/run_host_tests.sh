#!/bin/sh
# Host-side tests for the iptables engine (fake kernel). From the repo root:
#   sh native/tests/run_host_tests.sh
set -e
cd "$(dirname "$0")/../.."
S=native/jni/service
gcc -Wno-override-init -fsanitize=address,undefined -o /tmp/test_ipt native/tests/test_ipt.c $S/ipt.c -lpthread
/tmp/test_ipt
# live test (real kernel, needs root):  gcc -Wno-override-init -o /tmp/live_ipt native/tests/live_ipt.c $S/ipt.c -lpthread && unshare -n /tmp/live_ipt
gcc -Wno-override-init -D_GNU_SOURCE -fsanitize=address,undefined -o /tmp/test_fallthrough native/tests/test_fallthrough.c $S/ipt.c -lpthread
/tmp/test_fallthrough
gcc -Wno-override-init -D_GNU_SOURCE -fsanitize=address,undefined -o /tmp/test_counters native/tests/test_counters.c $S/ipt.c -lpthread
/tmp/test_counters
gcc -std=gnu11 -Wno-override-init -D_GNU_SOURCE -DMV_STUB_DIR='"/tmp/mv_traffic_test"' -DMV_DATADIR='"/tmp/mv_traffic_test/data"' -fsanitize=address,undefined -o /tmp/test_traffic native/tests/test_traffic.c $S/traffic.c $S/ipt.c -lpthread
/tmp/test_traffic
g++ -std=c++17 -Wall -o /tmp/test_randport native/tests/test_randport.cpp
/tmp/test_randport
# xray checksum gate: the helper only runs the xray whose SHA-256 was compiled in
XV=/tmp/mv_xray_verify_test; rm -rf $XV; mkdir -p $XV; printf 'pretend xray-core binary\n' > $XV/xray; chmod 0755 $XV/xray
XSHA=$(sha256sum $XV/xray | cut -d' ' -f1)
gcc -std=gnu11 -Wall -Wextra -fsanitize=address,undefined -DMV_XRAY_SHA256="\"$XSHA\"" -o /tmp/test_xray_verify native/tests/test_xray_verify.c $S/xray_verify.c
/tmp/test_xray_verify $XV/xray
gcc -std=gnu11 -Wall -Wextra -fsanitize=address,undefined -DNO_DIGEST -o /tmp/test_xray_verify_nodigest native/tests/test_xray_verify.c $S/xray_verify.c
/tmp/test_xray_verify_nodigest $XV/xray
