# Magic V2Ray v8.0.1 Release Notes

Patches for Magic V2Ray v8.0:

- **Better block IPv6 when VpnService disables IPv6**, don't add route for IPv6 addresses.
- **New `drop` outbound and routing target.** A `freedom` outbound whose firewall blocks everything silently (`delay: 0`, no reply, no log), available in the routing rule editor next to proxy / direct / block.

# Magic V2Ray v8.0 Release Notes

Built on Xray-core v26.12.22

## New

- **TPROXY root engine (experimental).** Root mode can now use the kernel's `xt_TPROXY` instead of a TUN device or eBPF. Xray receives the traffic on a `dokodemo-door` inbound, so every routing and DNS rule works unchanged. Select it with **Root engine = TPROXY**; `tun` remains the default.
  - Hotspot clients are intercepted only on detected AP / USB / Bluetooth-PAN interfaces, and the rules follow handovers between networks.
  - ICMP echo is answered on the device, also for hotspot clients, on whatever interface the hotspot is running on (including `wlan0`).
  - Bypassed subnets of the upstream interface (all of its addresses, IPv4 and IPv6) go out directly.
- **SNI spoofing.** Send a fake SNI before the real TLS handshake, with settings for the spoof domain, method, packet count and TTL.
  - Methods: `low-ttl` and the new **`decoy222`** (by pattNG). The TTL can be left empty and is measured automatically.
  - **Auto Spoof SNI:** a TLS node that connects to a domain other than its SNI sends that domain as the decoy SNI.
  - An empty spoof domain is pre-filled with the server's hostname (never an IP address).
  - Fragmentation moved from the deprecated sockopt to a TCP final mask, with a configurable maximum split count. Fragment stays on together with spoofing, except with `decoy222`.
- **DNS-over-TLS** support.
- **Built-in DNS presets:** Auto (from the device time zone), Global, China, Russia and Iran. A preset replaces the foreign / direct DNS settings only when the config is generated, so your own values are kept. **Country-aware routing presets** are available the same way, also from the routing reset dialog.
- **TCP Fast Open** option for proxy outbounds.
- **Failover strategy for policy groups:** members are tried in the order you set.
- **Drag to reorder nodes** (long-press a node). The order is kept when subscriptions reload.
- **Hourly subscription updates in non-root mode.**
- **FakeDNS maps survive Xray restarts.** The fake IP to domain mappings are kept across restarts of Xray, so a fake IP that an app still has cached keeps resolving to the same domain. The mappings are cleared when the service itself restarts.

## Improvements

- **No internet means no route for Xray.** When no physical network exists, Xray's sockets fail at once instead of leaking into a VPN or a stale routing table.
- **Subscriptions with the same hostname are kept separate**, and routing targets are identified by subscription and node IDs instead of by name.
- **`process` rules no longer depend on `routeOnly`.**
- **Blackhole outbounds replaced** by `freedom` outbounds with a firewall block, since `blackhole` is deprecated in Xray.
- **DNS:** results are preserved when a lookup times out, and the probe config pins the DNS results of outbound domains.
- Sniffing used by FakeDNS stays enabled even when sniffing is turned off.
- Restoring a backup is now synchronous.
- The WebUI behaves like an installed app.

---

[Click here for older release notes](https://github.com/vincentng295/Magic_V2Ray/releases)