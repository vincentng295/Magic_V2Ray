// get_randport: print a loopback endpoint "A:B" that nothing has bound, e.g. 127.17.33.252:12345
//
//   A  random address in 127.16.0.0/12 (127.16.0.0 - 127.31.255.255; the last octet is never 0 or 255)
//   B  random port in 1024-65535
//
// Usage: get_randport
//
// Prints a single line on stdout and exits 0. Exits 1 (nothing printed) when no free endpoint turned up
// after kMaxTries attempts, 2 on a usage error.
//
// "Free" is decided by really bind()ing A:B, once as TCP and once as UDP, and closing the sockets again.
// That is what the kernel itself will decide when the caller binds later, so it covers listeners,
// connected sockets, wildcard binds (0.0.0.0 / [::]) and dual-stack sockets without parsing /proc/net.
// SO_REUSEADDR is deliberately NOT set on the probe: a port that is only usable thanks to REUSEADDR
// (e.g. one in TIME_WAIT) is reported as taken, which is the safe answer.
//
// This is a probe, not a reservation: another process can still grab the endpoint between this applet
// exiting and the caller binding it, so the caller should be ready to retry on EADDRINUSE.

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstring>

namespace {

const int kMaxTries = 64;

bool random_bytes(void* buf, size_t len) {
    unsigned char* p = static_cast<unsigned char*>(buf);
    size_t got = 0;
    while (got < len) {
        ssize_t n = getrandom(p + got, len - got, 0);
        if (n > 0) { got += static_cast<size_t>(n); continue; }
        if (n < 0 && errno == EINTR) continue;
        break;
    }
    if (got == len) return true;
    // getrandom() unavailable (very old kernel / seccomp): fall back to /dev/urandom
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    while (got < len) {
        ssize_t n = read(fd, p + got, len - got);
        if (n > 0) { got += static_cast<size_t>(n); continue; }
        if (n < 0 && errno == EINTR) continue;
        break;
    }
    close(fd);
    return got == len;
}

// True when A:B can be bound as both a TCP and a UDP socket right now.
bool endpoint_free(uint32_t addr_host_order, uint16_t port, int sock_type) {
    int fd = socket(AF_INET, sock_type | SOCK_CLOEXEC, 0);
    if (fd < 0) return false;
    sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(addr_host_order);
    sa.sin_port = htons(port);
    bool ok = bind(fd, reinterpret_cast<sockaddr*>(&sa), sizeof(sa)) == 0;
    close(fd);
    return ok;
}

}  // namespace

int run_get_randport(int argc, char* argv[]) {
    if (argc > 1) {
        fprintf(stderr, "usage: %s\n", argc > 0 ? argv[0] : "get_randport");
        return 2;
    }

    for (int i = 0; i < kMaxTries; ++i) {
        unsigned char r[5];
        if (!random_bytes(r, sizeof(r))) {
            fprintf(stderr, "get_randport: no random source\n");
            return 1;
        }
        unsigned o2 = 16u + (r[0] % 16u);       // 16..31  -> 127.16.0.0/12
        unsigned o3 = r[1];                     // 0..255
        unsigned o4 = 1u + (r[2] % 254u);       // 1..254
        unsigned port = 1024u + ((static_cast<unsigned>(r[3]) << 8 | r[4]) % 64512u);   // 1024..65535

        uint32_t addr = (127u << 24) | (o2 << 16) | (o3 << 8) | o4;
        if (!endpoint_free(addr, static_cast<uint16_t>(port), SOCK_STREAM)) continue;
        if (!endpoint_free(addr, static_cast<uint16_t>(port), SOCK_DGRAM)) continue;

        printf("127.%u.%u.%u:%u\n", o2, o3, o4, port);
        return 0;
    }

    fprintf(stderr, "get_randport: no free endpoint after %d tries\n", kMaxTries);
    return 1;
}
