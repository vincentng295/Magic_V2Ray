/* Latency monitor (service.sh section 6). Probes through xray's SOCKS5 inbound
 * with a built-in client; the UI heartbeat bounds how long it keeps running.
 *
 * Measured like v2rayNG's measureDelay (AndroidLibXrayLite measureInstDelay): one
 * keep-alive connection through the proxy is reused, and each sample is the time from
 * sending `GET /generate_204` to the first response byte on that already-open connection.
 * The TCP + proxy (VLESS/REALITY/TLS...) handshakes to the node are therefore not counted,
 * only the round trip through the tunnel. When the connection has to be (re)opened, a
 * warm-up request is sent first and its time discarded.
 * Plain HTTP (no TLS stack here), so the number also excludes the TLS handshake to gstatic. */
#include "service.h"
#include "netlink.h"
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define HOST "gstatic.com"
#define IO_TIMEOUT_S 3
static worker_t g_mon;
static int g_fd = -1;              /* the kept-alive connection, owned by the monitor thread */

static bool xfer(int fd, const void *out, size_t on, void *in, size_t inn)
{
    if (on && send(fd, out, on, MSG_NOSIGNAL) != (ssize_t)on) return false;
    size_t got = 0;
    while (got < inn) {
        ssize_t r = recv(fd, (char *)in + got, inn - got, 0);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return false;
        got += r;
    }
    return true;
}

static void conn_close(void)
{
    if (g_fd >= 0) close(g_fd);
    g_fd = -1;
}

/* SOCKS5 CONNECT gstatic.com:80 through xray's inbound. */
static bool conn_open(void)
{
    conn_close();
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return false;
    struct timeval tv = { IO_TIMEOUT_S, 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(TUN_PORT) };
    inet_pton(AF_INET, TUN_ADDR, &a.sin_addr);
    uint8_t buf[300], rep[4];
    if (connect(fd, (struct sockaddr *)&a, sizeof a) < 0) goto fail;
    if (!xfer(fd, "\x05\x01\x00", 3, buf, 2) || buf[1] != 0) goto fail;
    size_t n = 0; buf[n++] = 5; buf[n++] = 1; buf[n++] = 0; buf[n++] = 3;
    buf[n++] = strlen(HOST); memcpy(buf + n, HOST, strlen(HOST)); n += strlen(HOST);
    buf[n++] = 0; buf[n++] = 80;
    if (!xfer(fd, buf, n, rep, 4) || rep[1] != 0) goto fail;
    size_t rest = rep[3] == 1 ? 6 : rep[3] == 4 ? 18 : 0;           /* addr + port */
    if (rep[3] == 3) { uint8_t l; if (!xfer(fd, NULL, 0, &l, 1)) goto fail; rest = l + 2; }
    if (rest && !xfer(fd, NULL, 0, buf, rest)) goto fail;
    g_fd = fd;
    return true;
fail:
    close(fd);
    return false;
}

/* Reads one whole HTTP response (headers + Content-Length body) so the next request can
 * reuse the connection. *ttfb gets the seconds from t0 to the first byte. False when the
 * response is unusable or the server will close the connection. */
static bool read_response(const struct timespec *t0, double *ttfb)
{
    char hdr[4096];
    size_t got = 0;
    bool first = true;
    char *end = NULL;
    while (!end) {
        if (got >= sizeof hdr - 1) return false;
        ssize_t r = recv(g_fd, hdr + got, sizeof hdr - 1 - got, 0);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return false;
        if (first) {
            struct timespec e; clock_gettime(CLOCK_MONOTONIC, &e);
            *ttfb = (e.tv_sec - t0->tv_sec) + (e.tv_nsec - t0->tv_nsec) / 1e9;
            first = false;
        }
        got += r;
        hdr[got] = 0;
        end = strstr(hdr, "\r\n\r\n");
    }
    if (strncmp(hdr, "HTTP/1.", 7) != 0) return false;
    int status = atoi(hdr + 9);
    if (status != 204 && status != 200) return false;
    long clen = 0;
    bool closing = false;
    for (char *l = strstr(hdr, "\r\n"); l && l < end; l = strstr(l + 2, "\r\n")) {
        char *h = l + 2, *eol = strstr(h, "\r\n");
        if (!eol) break;
        char line[256];
        size_t ln = (size_t)(eol - h) < sizeof line - 1 ? (size_t)(eol - h) : sizeof line - 1;
        memcpy(line, h, ln); line[ln] = 0;
        if (!strncasecmp(line, "Content-Length:", 15)) clen = atol(line + 15);
        else if (!strncasecmp(line, "Connection:", 11) && strcasestr(line + 11, "close")) closing = true;
        else if (!strncasecmp(line, "Transfer-Encoding:", 18)) closing = true;   /* chunked: reconnect instead of parsing */
    }
    if (clen < 0 || clen > 65536) return false;
    long have = (long)(got - (end + 4 - hdr));
    char sink[1024];
    while (have < clen) {
        size_t want = clen - have < (long)sizeof sink ? (size_t)(clen - have) : sizeof sink;
        ssize_t r = recv(g_fd, sink, want, 0);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return false;
        have += r;
    }
    return !closing;
}

/* One request on the open connection: seconds to the first response byte, <0 on failure.
 * The connection is dropped when it cannot be reused. */
static double request_once(void)
{
    static const char req[] = "GET /generate_204 HTTP/1.1\r\nHost: " HOST "\r\nConnection: keep-alive\r\n\r\n";
    struct timespec t0; clock_gettime(CLOCK_MONOTONIC, &t0);
    if (send(g_fd, req, sizeof req - 1, MSG_NOSIGNAL) != (ssize_t)(sizeof req - 1)) { conn_close(); return -1; }
    double ttfb = -1;
    if (!read_response(&t0, &ttfb)) {
        conn_close();
        return ttfb;          /* the time is still valid if the answer arrived but the server closed */
    }
    return ttfb;
}

/* seconds to the first response byte on a warm connection, or <0 on failure */
static double probe(void)
{
    if (g_fd >= 0) {
        double r = request_once();
        if (r >= 0) return r;
        /* the kept connection went stale (idle timeout, node switch...): reopen below */
    }
    if (!conn_open()) return -1;
    if (request_once() < 0 || g_fd < 0) {       /* warm-up: includes the handshakes, discarded */
        conn_close();
        return -1;
    }
    double r = request_once();
    return r;
}

static void monitor_main(int stop_fd)
{
    char ifn[64];
    u_write(TIME_RES_FILE, "");
    u_writef(LATENCY_HB_FILE, "%ld\n", u_now_s());
    if (get_active_interface(ifn, sizeof ifn) == 0) { char *t = nl_addr_show(ifn); if (t) { u_write(ADDR_INFO_FILE, t); free(t); } }
    while (u_exists(TIME_RES_FILE)) {
        char hb[32] = "0"; u_read(LATENCY_HB_FILE, hb, sizeof hb);
        long age = u_now_s() - atol(hb);
        if (age > LATENCY_HB_TIMEOUT) { log_msg("latency monitor: no UI heartbeat for %lds, stopping", age); break; }
        double r = probe();
        u_writef(TIME_RES_FILE, "%.6f", r < 0 ? 0.0 : r);
        if (worker_wait(stop_fd, LATENCY_INTERVAL * 1000)) break;
    }
    conn_close();
    unlink(TIME_RES_FILE); unlink(LATENCY_HB_FILE);
    log_msg("latency monitor exiting");
}

void latency_monitor_stop(void)
{
    worker_stop(&g_mon);
    unlink(TIME_RES_FILE); unlink(LATENCY_HB_FILE);
}
void latency_monitor_start(void)
{
    latency_monitor_stop();
    if (worker_start(&g_mon, "monitor_network_latency", monitor_main) == 0) log_msg("latency monitor running");
}
