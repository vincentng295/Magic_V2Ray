// Host test for the get_randport applet (native/jni/randport.cpp).
//   g++ -std=c++17 -Wall -o /tmp/test_randport native/tests/test_randport.cpp && /tmp/test_randport
// randport.cpp is #included so its file-local endpoint_free() can be called directly.
#include "../jni/randport.cpp"

#include <cstdlib>

static int fails;
#define CHECK(c) do { if (!(c)) { fprintf(stderr, "FAIL %s:%d  %s\n", __FILE__, __LINE__, #c); fails++; } } while (0)

static uint32_t ip4(unsigned a, unsigned b, unsigned c, unsigned d) { return (a << 24) | (b << 16) | (c << 8) | d; }

static int bind_to(int type, uint32_t addr, uint16_t port) {
    int fd = socket(AF_INET, type | SOCK_CLOEXEC, 0);
    sockaddr_in sa; memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET; sa.sin_addr.s_addr = htonl(addr); sa.sin_port = htons(port);
    if (bind(fd, (sockaddr*)&sa, sizeof sa) != 0) { close(fd); return -1; }
    return fd;
}

// pick a port that is currently free on every address we use
static uint16_t scratch_port() {
    int fd = bind_to(SOCK_STREAM, INADDR_ANY, 0);
    sockaddr_in sa; socklen_t l = sizeof sa;
    getsockname(fd, (sockaddr*)&sa, &l);
    uint16_t p = ntohs(sa.sin_port);
    close(fd);
    return p;
}

int main() {
    const uint32_t A = ip4(127, 17, 33, 252);
    uint16_t p = scratch_port();

    CHECK(endpoint_free(A, p, SOCK_STREAM));
    CHECK(endpoint_free(A, p, SOCK_DGRAM));

    int t = bind_to(SOCK_STREAM, A, p);                 // exact TCP bind
    CHECK(t >= 0);
    CHECK(!endpoint_free(A, p, SOCK_STREAM));
    CHECK(endpoint_free(A, p, SOCK_DGRAM));             // UDP is a separate namespace
    CHECK(endpoint_free(ip4(127, 17, 33, 253), p, SOCK_STREAM));   // other address, same port
    close(t);

    int u = bind_to(SOCK_DGRAM, A, p);                  // exact UDP bind
    CHECK(u >= 0);
    CHECK(!endpoint_free(A, p, SOCK_DGRAM));
    close(u);

    int w = bind_to(SOCK_STREAM, INADDR_ANY, p);        // wildcard TCP bind blocks every 127.x on that port
    CHECK(w >= 0);
    CHECK(!endpoint_free(A, p, SOCK_STREAM));
    close(w);

    CHECK(endpoint_free(A, p, SOCK_STREAM));            // free again once closed

    // run the applet many times with stdout captured; check format and ranges
    char name[] = "get_randport", junk[] = "x";
    char* argv_ok[] = {name, nullptr};
    char* argv_bad[] = {name, junk, nullptr};
    fflush(stdout);
    int saved = dup(1);
    int out = open("/tmp/test_randport.out", O_WRONLY | O_CREAT | O_TRUNC, 0600);
    CHECK(out >= 0);
    dup2(out, 1);
    close(out);
    for (int i = 0; i < 300; ++i) CHECK(run_get_randport(1, argv_ok) == 0);
    fflush(stdout);
    dup2(saved, 1);
    close(saved);
    FILE* f = fopen("/tmp/test_randport.out", "r");
    unsigned a, b, c, d, port; int n = 0; char tail;
    while (f && fscanf(f, "%u.%u.%u.%u:%u%c", &a, &b, &c, &d, &port, &tail) == 6) {
        n++;
        if (!(a == 127 && b >= 16 && b <= 31 && d >= 1 && d <= 254 && c <= 255 && port >= 1024 && port <= 65535) || tail != '\n') {
            fprintf(stderr, "FAIL bad line %u.%u.%u.%u:%u\n", a, b, c, d, port); fails++;
        }
    }
    if (f) fclose(f);
    CHECK(n == 300);

    CHECK(run_get_randport(2, argv_bad) == 2);   // usage error

    fprintf(stderr, fails ? "test_randport: %d FAILED\n" : "test_randport: all ok\n", fails);
    return fails ? 1 : 0;
}
