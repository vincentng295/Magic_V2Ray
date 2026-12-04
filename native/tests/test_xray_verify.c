/* Host test for xray_verify.c. Built twice by run_host_tests.sh: with -DMV_XRAY_SHA256="<digest of $XRAY_OK>" and
 * (-DNO_DIGEST) without it. Usage: test_xray_verify <good-xray-file>  (a second, different file is made next to it) */
#include "../jni/service/xray_verify.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

__attribute__((unused)) static void write_file(const char *p, const char *s, size_t n) { FILE *f = fopen(p, "wb"); assert(f); fwrite(s, 1, n, f); fclose(f); chmod(p, 0755); }

int main(int argc, char **argv)
{
    assert(argc == 2);
    char __attribute__((unused)) hex[65], res[512], msg[512], other[600];
    snprintf(other, sizeof other, "%s.other", argv[1]);

#ifdef NO_DIGEST
    /* built without a digest: fail closed, even for a perfectly fine binary */
    assert(mv_xray_verify(argv[1], res, sizeof res, msg, sizeof msg) == -1);
    assert(strstr(msg, "without an xray-core checksum"));
    puts("no-digest helper refuses: ok");
    return 0;
#else
    /* FIPS 180-4 vectors */
    write_file(other, "abc", 3);
    assert(mv_sha256_file(other, hex) == 0);
    assert(!strcmp(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
    write_file(other, "", 0);
    assert(mv_sha256_file(other, hex) == 0);
    assert(!strcmp(hex, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));

    /* the binary this "helper" was built with runs; the resolved path is what gets exec'd */
    assert(mv_xray_verify(argv[1], res, sizeof res, msg, sizeof msg) == 0);
    assert(!strcmp(res, argv[1]));

    /* any other content is rejected, and the message names both digests */
    write_file(other, "not the xray you built", 22);
    assert(mv_xray_verify(other, res, sizeof res, msg, sizeof msg) == -1);
    assert(strstr(msg, "refusing to run") && strstr(msg, mv_xray_expected_sha256()));

    /* one flipped byte at the very end of a large file */
    {
        size_t n = 3 * 64 * 1024 + 17; char *big = malloc(n); memset(big, 'x', n);
        write_file(other, big, n); assert(mv_sha256_file(other, hex) == 0);
        big[n - 1] ^= 1; write_file(other, big, n);
        char hex2[65]; assert(mv_sha256_file(other, hex2) == 0); assert(strcmp(hex, hex2) != 0);
        free(big);
    }

    /* missing file, directory, empty command */
    assert(mv_xray_verify("/nonexistent/xray", res, sizeof res, msg, sizeof msg) == -1);
    assert(mv_xray_verify("/tmp", res, sizeof res, msg, sizeof msg) == -1);
    assert(mv_xray_verify("", res, sizeof res, msg, sizeof msg) == -1 && msg[0]);

    /* a bare name is looked up in $PATH, like execvp() does */
    {
        char dir[600], base[300]; strcpy(dir, argv[1]); char *sl = strrchr(dir, '/'); assert(sl); strcpy(base, sl + 1); *sl = 0;
        setenv("PATH", dir, 1);
        assert(mv_xray_verify(base, res, sizeof res, msg, sizeof msg) == 0);
        assert(!strcmp(res, argv[1]));
    }
    unlink(other);
    puts("xray_verify: ok");
    return 0;
#endif
}
