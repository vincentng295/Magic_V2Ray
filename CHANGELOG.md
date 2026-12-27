# Magic V2Ray v8.1.3 Release Notes

Patches for Magic V2Ray v8.1.1:

- **SOCKS, HTTP and Shadowsocks nodes start again with the new Xray-core format.** Their settings are now flat (no `settings.servers`), and the hotspot proxy bridge uses the same format. Reselect your node after updating. Hand-written JSON configs that still use `settings.servers` need to be updated.
- **Hysteria2 `user:pass` links.** The password is no longer dropped.
- **MUX works again with the new Xray-core format.** It is now set with `settings.multiplex`, for VLESS and VMess only. With XTLS Vision, only UDP is multiplexed. Hand-written JSON configs that still use `"mux"` need to be updated.
- **Apply proxy on (non-root mode).** Xray now keeps running on the unselected network, so its local inbounds stay usable there. The device's traffic still goes out directly. Xray restarts when you switch networks.

# Magic V2Ray v8.1.1 Release Notes

## New

- **Linux server version (amd64 / arm64).** Run Magic V2Ray as a systemd service and manage it from a browser.
  - `install.sh` installs, updates and uninstalls it; the `mv2` command shows the status and panel addresses and sets a custom user name and password (`mv2 help` lists everything).
  - Password-protected panel, with optional HTTPS (`--tls`) or local-only access (`--local`). The default is plain HTTP on all interfaces, so use one of these options or a VPN on untrusted networks.
  - Connections to the server stay outside the tunnel.
- **Remember me** on the remote WebUI login page. It saves the user name and password in that browser, so use it only on your own device.
- **IPv6 for hotspot clients (root mode).** With **Advertise IPv6 to apps** and **Allow tether from proxy** on, devices connected to the hotspot also get a decoy IPv6 address while the upstream network has no IPv6. It is withdrawn once real IPv6 is available or routing stops.
- **Server test popup setting.** A new option in App settings opens the detailed log after testing a category (TCPing, Check HTTP, Check IP). It is off by default, so results now appear only next to each node.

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