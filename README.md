# Magic V2Ray Alpha (3d473d46)

- Alpha APK: [universal](magic_v2ray-alpha-universal.apk) | [arm64-v8a](magic_v2ray-alpha-arm64-v8a.apk) | [armeabi-v7a](magic_v2ray-alpha-armeabi-v7a.apk) | [x86_64](magic_v2ray-alpha-x86_64.apk) | [x86](magic_v2ray-alpha-x86.apk)
- Windows: [installer](magic_v2ray-alpha-windows-x64-setup.exe)
- Stable release: [GitHub Releases](https://github.com/vincentng295/Magic_V2Ray/releases)

This version is same as release one!

---

# Magic V2Ray v8.1 Release Notes

## New

- **Linux server version (amd64 / arm64).** Run Magic V2Ray as a systemd service and manage it from a browser.
  - `install.sh` installs, updates and uninstalls it; the `mv2` command shows the status and panel addresses and sets a custom user name and password (`mv2 help` lists everything).
  - Password-protected panel, with optional HTTPS (`--tls`) or local-only access (`--local`). The default is plain HTTP on all interfaces, so use one of these options or a VPN on untrusted networks.
  - Connections to the server stay outside the tunnel.
- **Remember me** on the remote WebUI login page. It saves the user name and password in that browser, so use it only on your own device.

## Windows & Linux

- System DNS servers are discovered automatically.
- **Upstream network interface** can be selected. On Linux, tethering through the proxy can also be turned off.
- With IPv6 disabled, IPv6 traffic is now dropped by the TUN.
- Android-only settings are hidden.
- The app version is shown correctly.

## Improvements

- Direct routing connects to the original IP when the domain was only sniffed from it.
- Direct and Proxy DNS servers are now used for app queries and routing lookups only; outbound server names are left to the outbound DNS servers.
- Node and category menus open in a centered, scrollable overlay.
- Section headers stay visible while scrolling, with Save / Apply buttons moved into them. Exclude Apps controls moved there too.

## Fixes

- With the remote WebUI enabled, hotspot clients' traffic to the same port on other servers no longer bypasses the proxy.
- TPROXY engine: the remote WebUI bypass no longer catches Xray's replies to apps when a server uses the same port.

---

[Click here for older release notes](https://github.com/vincentng295/Magic_V2Ray/releases)