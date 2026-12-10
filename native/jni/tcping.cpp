// tcping: time a bare TCP handshake to host:port. Port of v2rayNG's
// SpeedtestManager.socketConnectTime() (Socket.connect with a timeout) for the
// "TCPing" node test and for the pre-check of the "Check HTTP" (real delay) test.
//
// Usage: tcping <ip[,ip...]> <port> [timeout_ms]
//
// IP literals only: this applet never resolves names (no getaddrinfo). The app resolves the
// server domain first and passes the addresses, which are tried in order within the one timeout.
// Anything that is not an IP literal is ignored.
//
// Prints a single line: the connect time in milliseconds (>= 1), or -1 when the
// port is closed / the timeout hit / no usable IP was given.
// Exit: 0 = connected, 1 = failed (-1 printed), 2 = usage error.
//
// Differences from the Java original:
//  * no DNS at all, so the number is the TCP handshake alone;
//  * a root process connects as xray's own uid (MV_XRAY_UID in service/paths.h), the uid the
//    tun rules always bypass, so in root mode the probe leaves through the real interface
//    instead of being looped into the proxy and measuring the tunnel. When not root (non-root
//    mode, where the app is already outside the VPN) the switch is skipped.

#include <arpa/inet.h>
#include "service/paths.h"
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace {

const int kDefaultTimeoutMs = 1000;   // v2rayNG: socketConnectTime(url, port, 1000)

int64_t now_us() {
    timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000LL + ts.tv_nsec / 1000;
}

struct Addr {
    sockaddr_storage ss;
    socklen_t len;
};

// "1.2.3.4", "2001:db8::1" or "fe80::1%wlan0" -> sockaddr. False for anything else (names).
bool parse_ip(std::string host, uint16_t port, Addr* out) {
    memset(out, 0, sizeof(*out));
    auto* v4 = reinterpret_cast<sockaddr_in*>(&out->ss);
    if (inet_pton(AF_INET, host.c_str(), &v4->sin_addr) == 1) {
        v4->sin_family = AF_INET;
        v4->sin_port = htons(port);
        out->len = sizeof(*v4);
        return true;
    }
    auto* v6 = reinterpret_cast<sockaddr_in6*>(&out->ss);
    size_t pct = host.find('%');
    if (pct != std::string::npos) {
        v6->sin6_scope_id = if_nametoindex(host.c_str() + pct + 1);
        host.resize(pct);
    }
    if (inet_pton(AF_INET6, host.c_str(), &v6->sin6_addr) != 1) return false;
    v6->sin6_family = AF_INET6;
    v6->sin6_port = htons(port);
    out->len = sizeof(*v6);
    return true;
}

// One non-blocking connect with an absolute deadline (CLOCK_MONOTONIC, microseconds).
// Returns elapsed microseconds, or -1.
int64_t connect_once(const Addr& a, int64_t deadline_us) {
    int fd = socket(a.ss.ss_family, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) { close(fd); return -1; }

    int64_t start = now_us();
    int r = connect(fd, reinterpret_cast<const sockaddr*>(&a.ss), a.len);
    if (r < 0 && errno != EINPROGRESS && errno != EINTR) { close(fd); return -1; }
    if (r < 0) {
        for (;;) {
            int64_t left_ms = (deadline_us - now_us() + 999) / 1000;
            if (left_ms <= 0) { close(fd); return -1; }
            pollfd pf = { fd, POLLOUT, 0 };
            int pr = poll(&pf, 1, (int)left_ms);
            if (pr < 0 && errno == EINTR) continue;
            if (pr <= 0) { close(fd); return -1; }
            break;
        }
        int err = 0;
        socklen_t len = sizeof(err);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) < 0 || err != 0) { close(fd); return -1; }
    }
    int64_t elapsed = now_us() - start;
    close(fd);
    return elapsed;
}

}  // namespace

int run_tcping(int argc, char* argv[]) {
    if (argc < 3) {
        fprintf(stderr, "Usage: %s <ip[,ip...]> <port> [timeout_ms]\n", argc > 0 ? argv[0] : "tcping");
        return 2;
    }
    std::string hostArg = argv[1];
    char* end = nullptr;
    long port = strtol(argv[2], &end, 10);
    if (!end || *end || port < 1 || port > 65535) { fprintf(stderr, "bad port\n"); return 2; }
    long timeout_ms = kDefaultTimeoutMs;
    if (argc > 3) {
        timeout_ms = strtol(argv[3], &end, 10);
        if (!end || *end || timeout_ms < 1) timeout_ms = kDefaultTimeoutMs;
        if (timeout_ms > 60000) timeout_ms = 60000;
    }

    std::vector<Addr> addrs;
    for (size_t pos = 0; pos <= hostArg.size();) {
        size_t comma = hostArg.find(',', pos);
        if (comma == std::string::npos) comma = hostArg.size();
        std::string host = hostArg.substr(pos, comma - pos);
        pos = comma + 1;
        if (host.size() > 2 && host.front() == '[' && host.back() == ']') host = host.substr(1, host.size() - 2);
        if (host.empty()) continue;
        Addr a;
        if (parse_ip(host, (uint16_t)port, &a)) addrs.push_back(a);
    }

    // Root mode: give up root for good before connecting; xray's uid is bypassed by the tun rules.
    if (geteuid() == 0) {
        const gid_t inet = 3003;   // AID_INET
        (void)!setgroups(1, &inet);
        (void)!setresuid(MV_XRAY_UID, MV_XRAY_UID, MV_XRAY_UID);
    }

    int64_t deadline = now_us() + (int64_t)timeout_ms * 1000;
    int64_t best = -1;
    for (const Addr& a : addrs) {
        if (best >= 0 || now_us() >= deadline) break;
        best = connect_once(a, deadline);
    }

    if (best < 0) {
        puts("-1");
        return 1;
    }
    long long ms = (best + 999) / 1000;     // round up: a loopback connect must not read "0ms"
    if (ms < 1) ms = 1;
    printf("%lld\n", ms);
    return 0;
}
