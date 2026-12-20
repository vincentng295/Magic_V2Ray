/* Filesystem layout shared by the service (C) and the proxy_control applet (C++). */
#ifndef MV_PATHS_H
#define MV_PATHS_H

#ifndef MV_DATADIR
#define MV_DATADIR "/data/adb/magic_v2ray"
#endif
/* Runtime state (control pipe, log pipes, time_res, ...). A plain directory on Android's /mnt tmpfs:
 * no extra mount, gone at reboot. Recreated empty by every service start. */
#ifndef MV_STUB_DIR
#define MV_STUB_DIR "/mnt/runtime/magicv2ray"
#endif
/* Where older builds kept it (a private tmpfs mounted there). Only used to stop / clean up a service
 * that was started by an older module version. */
#ifndef MV_LEGACY_STUB_DIR
#define MV_LEGACY_STUB_DIR "/dev/sysctl_stubs"
#endif

/* xray is started as this uid (after the tun is opened, keeping every Linux capability as ambient caps, see
 * privdrop.h). 9999 = AID_NOBODY, below the app range (>= 10000), and inside the system-uid range 0-9999 that
 * Android's Doze / Battery Saver / App Standby firewall chains exempt. It is the ONLY thing that makes xray bypass
 * xraytun0 (there is no fwmark any more): it is RETURNed first in XRAY_MARK.
 * A VPN's `uidrange` rule covers 9999 (it spans the whole user), so xray's egress is ALWAYS pinned with
 * `ip rule pref 1000 uidrange 9999-9999 lookup <physical iface table>` (iface.c); that pref is lower than any VPN
 * rule, so xray's sockets can never be looped into another VPN. gid 0 keeps access to the group-0 files of DATADIR. */
#ifndef MV_XRAY_UID
#define MV_XRAY_UID 9999
#endif
#ifndef MV_XRAY_GID
#define MV_XRAY_GID 0
#endif
/* gid of xray and of the bpf2socks bridge in the bpf2socks engine (bpf.c: the bridge bypasses its own gid). Kept
 * unique, it must not be a gid that other processes share (nobody 9999, root 0). */
#ifndef MV_XRAY_BPF_GID
#define MV_XRAY_BPF_GID 999909999
#endif
/* uid of builds before this change: their rules are removed on upgrade without a reboot (iface.c, routing.c) */
#define MV_XRAY_LEGACY_UID 999909999

#define MV_RUN_SUBDIR  "/run"
#define MV_LOG_SUBDIR  "/logs"

#endif
