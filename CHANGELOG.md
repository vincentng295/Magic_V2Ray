# Magic V2Ray v5.2 Release Notes

## Security

- **Random loopback endpoint for non-root SOCKS5.** The SOCKS5 inbound no longer listens on a fixed, predictable address and port. Magic V2Ray now picks a random loopback address (in `127.16.0.0/12`) and port (1024-65535), saves it, and uses it every time the engine starts. Other apps on the device can no longer find the proxy by scanning well-known local ports, which closes off local port scanning as a way to detect or reach the SOCKS5 inbound.
- The hotspot bridge and the Provider browser use the randomized endpoint automatically.
- **New Traffic Settings controls** let you view the current endpoint or rotate it to a new random one whenever you want.

## New

- **Always-on VPN support.** Magic V2Ray is now registered with Android as an always-on VPN provider. When Android starts the service (for example after a reboot), it automatically starts the saved VpnService configuration.
- Settings now show the always-on VPN status and link to Android's VPN settings. Labels are localized.

## Improvements

- The `hosts` configuration now accepts Xray matcher keys (`domain`, `full`, `keyword`, `geosite` and `ext`). These entries are no longer silently dropped during validation.

---

[Click here for older release notes](https://github.com/vincentng295/Magic_V2Ray/releases)
