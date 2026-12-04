/* Build-time checksum of the xray-core binary this helper belongs to.
 *
 * build.sh hashes module/bin/<arch>/xray and compiles the digest into xhuskydg_helper (-DMV_XRAY_SHA256).
 * Everything in the helper that runs xray (the service daemon, `openxtun`, `vpnrun`) first calls
 * mv_xray_verify() and refuses to exec a binary whose SHA-256 differs. A helper built without the digest
 * refuses too (fail closed). Plain C, usable from C++. */
#ifndef MV_XRAY_VERIFY_H
#define MV_XRAY_VERIFY_H
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Lowercase hex SHA-256 compiled in at build time, or "" for a helper built without one. */
const char *mv_xray_expected_sha256(void);

/* SHA-256 of a regular file as 64 lowercase hex chars + NUL. 0 on success, -1 on error (errno set). */
int mv_sha256_file(const char *path, char hex[65]);

/* Resolves `cmd` (searched in $PATH when it has no '/'), hashes it and compares with the build-time digest.
 * 0: it matches, `resolved` holds the path to exec. -1: do NOT run it, `msg` says why (never empty). */
int mv_xray_verify(const char *cmd, char *resolved, size_t resolved_n, char *msg, size_t msg_n);

#ifdef __cplusplus
}
#endif
#endif
