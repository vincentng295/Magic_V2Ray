# Magic V2Ray v7.0.5 Release Notes

Patches for Magic V2Ray v7.0:

- Resolve localdns through live system DNS
- Fix bugs that frequently SIGKILLs and restarts xray every ~2 min on cellular even when DNS pins are unchanged
- Fix bugs that cannot test TCP/HTTP and check IP after introducing Remote WebUI

# Magic V2Ray v7.0 Release Notes

## Security

- **Terms of use.** The app now shows the Terms of Use & Disclaimer (`TERM.md`) on first launch and whenever the terms version changes. Nothing runs (root check, module install, engine) until they are accepted; Decline closes the app.
- **No more fwmark 255.** Xray now runs under a dedicated UID (`999909999`, a user that never exists), so no other VPN (tun0, Tailscale, ...) can ever capture its sockets. Tun redirect rules bypass that UID directly, the "hide proxy ports" REJECT rules exempt it, and `tcping` and node probes run under it as well.
- **Remote WebUI is locked down by design.** It never starts without a user name and password (stored only as a PBKDF2-HMAC-SHA256 hash), uses HttpOnly / SameSite=Strict session cookies with idle and absolute expiry, a per-session CSRF token, same-origin checks, per-address brute-force lockout, connection limits and a strict CSP. There is no remote shell: every operation is a typed API endpoint with whitelisted verbs, file names and arguments.
- Remote HTTP requests made on behalf of a browser refuse loopback, link-local and multicast targets (new `blockLocal` option), including every redirect.

## New

- **Expose WebUI.** Serve the control board over HTTP so a browser on another device can open it (App settings → Expose WebUI). Configure listen address (IPv4 / IPv6, default `0.0.0.0,::`), port (default 8080), user name and password. Works in root mode (daemon next to the service) and non-root mode (foreground service). The traffic is not encrypted: use it on a trusted network or behind a VPN / tunnel.
  - Remote pages support node latency / IP checks, geo database management (list, download, upload, rename, delete), installed-app pickers with icons, Xray log reading and clearing, the latency monitor, the Traffic Monitor (root), and clipboard fallbacks for plain-HTTP pages.
  - A login page with favicon, a logout link, and password change from the remote page.
  - Firewall bypass rules keep the panel reachable (IPv4 and IPv6) while the engine runs, including during restarts and hotspot use.
- **Android 17 support.** `targetSdk` / `compileSdk` 37, the `ACCESS_LOCAL_NETWORK` permission is requested in non-root mode, system-bar insets are handled for edge-to-edge, and Back uses the predictive back callback.
- **16 KB page size support.** Xray, the helper and BusyBox are linked with 16 KB alignment.
- App favicons (SVG / PNG) for the control board.

## Improvements

- **Custom config.json (professional mode).** `sockopt.mark = 255` is no longer required. A leftover mark is reported as a warning and removed when saving.
- When upgrading from `config.v2.json`, the config is migrated once to `config.v3.json` with `sockopt.mark = 255` stripped. External sessions, exports and the DNS refresh helper use `config.v3.json` too.
- A pinned upstream interface is now enforced with a UID routing rule instead of an fwmark rule. With "auto", Xray simply follows the default network. Old fwmark rules are removed on upgrade without a reboot.
- BusyBox is now built from source (`native/busybox`) instead of downloaded, with a separate CI cache.
- The remote panel no longer hangs during core restarts: requests have timeouts, restarts are followed by status polling, and subprocess output is drained asynchronously.

## Build

- Gradle 9.4.1+, Android Gradle Plugin 9.2.1, Android SDK platform `android-37.0`, NDK r27+ (for BusyBox). Docs updated.

---

[Click here for older release notes](https://github.com/vincentng295/Magic_V2Ray/releases)
