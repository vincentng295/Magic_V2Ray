#!/system/bin/sh
# Standalone hotspot check: fake a hotspot client (veth + network namespace) and compare the public IP the client
# sees with the public IP of the phone itself. Needs nothing from Magic V2Ray or any other app: it only tests what
# is running on the phone (a transparent proxy, a VPN, plain tethering, ...).
#
#   su -c 'sh hotspot-ip-check.sh'          PASS when client IP == phone IP
#   su -c 'sh hotspot-ip-check.sh diff'     PASS when client IP != phone IP (e.g. root is not proxied but the
#                                           hotspot is, or the other way round)
#
# Something must carry the client's traffic: a proxy engine that handles hotspot clients, or Android tethering.
# Otherwise the client has no route and the check reports "no answer".
#
# Needs: root, ip, unshare, nsenter and one of curl (best) / busybox wget. Environment overrides:
#   AP=ap0 (hotspot-side interface name: pick one your engine treats as a hotspot), CLI=cli0, NET=192.168.77

AP=${AP:-ap0}
CLI=${CLI:-cli0}
NET=${NET:-192.168.77}
EXPECT=same
[ "$1" = diff ] && EXPECT=diff
NS=
FAIL=0

# IP literals first: a client namespace has no resolv.conf, a static busybox cannot resolve names there.
URLS="https://1.1.1.1/cdn-cgi/trace http://1.1.1.1/cdn-cgi/trace http://checkip.amazonaws.com http://ipv4.icanhazip.com http://api.ipify.org"

ok()   { echo "[PASS] $1"; }
bad()  { echo "[FAIL] $1"; FAIL=$((FAIL + 1)); }
warn() { echo "[WARN] $1"; }
die()  { echo "[STOP] $1"; exit 1; }
inns() { nsenter -t "$NS" -n -- "$@"; }

cleanup() {
    ip link del "$AP" 2>/dev/null
    [ -n "$NS" ] && kill "$NS" 2>/dev/null
    NS=
}

setup() {
    unshare -n sleep 600 &
    NS=$!
    sleep 1
    ip link add "$AP" type veth peer name "$CLI" || die "cannot create veth"
    ip link set "$CLI" netns "$NS" || die "cannot move $CLI"
    ip addr add $NET.1/24 dev "$AP"
    ip link set "$AP" up
    inns ip link set lo up
    inns ip addr add $NET.2/24 dev "$CLI"
    inns ip link set "$CLI" up
    inns ip route add default via $NET.1 || die "client has no default route"
}

# ---- tools -------------------------------------------------------------------------------------------------------
CURLBIN=$(command -v curl 2>/dev/null)
[ -n "$CURLBIN" ] || for c in /data/data/com.termux/files/usr/bin/curl; do [ -x "$c" ] && CURLBIN=$c; done
BB=$(command -v busybox 2>/dev/null)
[ -n "$BB" ] || for b in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox \
        /data/data/com.termux/files/usr/bin/busybox; do
    [ -x "$b" ] && { BB=$b; break; }
done
if [ -n "$CURLBIN" ]; then FETCH="$CURLBIN -s -m 8 --connect-timeout 5"; TOOL="curl ($CURLBIN)"
elif [ -n "$BB" ] && "$BB" wget --help >/dev/null 2>&1; then FETCH="$BB wget -q -T 8 -O -"; TOOL="busybox wget ($BB): plain http only"
else die "need curl or busybox with wget (Termux: pkg install curl)"
fi

# get_ip [ns]: public IPv4 seen from the phone, or from the client namespace. Prints "<ip> <url that answered>".
get_ip() {
    for u in $URLS; do
        if [ "$1" = ns ]; then body=$(nsenter -t "$NS" -n -- $FETCH "$u" 2>/dev/null)
        else body=$($FETCH "$u" 2>/dev/null); fi
        # the Cloudflare trace has an "ip=" line, the other services answer with the bare address
        ip=$(printf '%s\n' "$body" | tr -d '\r' | sed -n 's/^ip=\(.*\)$/\1/p; /^[0-9]\{1,3\}\(\.[0-9]\{1,3\}\)\{3\}$/p' | head -n 1)
        [ -n "$ip" ] && { echo "$ip $u"; return 0; }
    done
    return 1
}

compare() {
    host=$(get_ip); client=$(get_ip ns)
    hip=${host%% *}; cip=${client%% *}
    echo "phone IP  : ${hip:-none}${host:+  (${host#* })}"
    echo "client IP : ${cip:-none}${client:+  (${client#* })}"
    if [ -z "$cip" ]; then bad "client: no answer (nothing carries the hotspot traffic, or it is blocked)"
    elif [ -z "$hip" ]; then bad "phone: no answer, cannot compare"
    elif [ "$EXPECT" = same ]; then
        if [ "$cip" = "$hip" ]; then ok "client exits at the same IP as the phone"
        else bad "client exits at $cip, the phone at $hip: the client does not take the same route"; fi
    else
        if [ "$cip" != "$hip" ]; then ok "client ($cip) and phone ($hip) exit at different IPs, as expected"
        else bad "client and phone exit at the same IP $cip, but a different one was expected"; fi
    fi
}

[ "$(id -u)" = 0 ] || die "run as root"
for t in ip unshare nsenter; do command -v $t >/dev/null 2>&1 || die "$t not found"; done
ip link show "$AP" >/dev/null 2>&1 && die "$AP already exists (ip link del $AP if it is a leftover)"
trap cleanup EXIT
trap 'exit 1' INT TERM

echo "fetch tool: $TOOL"
echo "expecting : client IP $( [ "$EXPECT" = same ] && echo '==' || echo '!=' ) phone IP"

echo "== 1. client vs phone"
setup
compare

echo "== 2. UDP/DNS from the client"
if [ -z "$BB" ]; then echo "[SKIP] no busybox"
elif inns "$BB" timeout 10 "$BB" nslookup example.com 8.8.8.8 >/dev/null 2>&1; then ok "DNS over UDP"
else bad "DNS over UDP"
fi

echo "== 3. recreate the interface"
cleanup; sleep 2; setup
compare

echo "failures: $FAIL"
[ "$FAIL" = 0 ]
