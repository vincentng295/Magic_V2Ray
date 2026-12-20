# Magic V2Ray v7.1.6 Release Notes

Patches for Magic V2Ray v7.1:

## Improvements

- **Outbound server domains now follow the device's current DNS.** With "Use system DNS resolver to resolve outbound domain" on (the default), Xray asks the system resolver at connect time instead of pinning the IPs in `dns.hosts`. The DNS domain outbound list is ignored while this option is on.
- **DNS to private addresses** (router or carrier resolvers) in a bypassed LAN range is now redirected to `1.1.1.1`, in both root engines. Excluded apps and bypass interfaces are not affected.
- **DNS Configuration** turned off now really uses the default DNS settings. Your saved values are kept for when you turn it back on.
- **Outbounds dial the network directly.** Proxy outbounds now use the same socket options as the `direct` outbound (system-resolved addresses, Happy Eyeballs) instead of `dialerProxy: "direct"`. Connections no longer pass through an extra in-memory pipe, which saves one copy of every byte. In a proxy chain only the first hop dials directly; the other hops still dial through the hop before them.
- **IPv6 disabled:** the radio uid (1001) is now exempt from the IPv6 drop, as it already is for IPv4. Carrier IMS (VoLTE / SMS) is often IPv6-only, and dropping it could stop the phone from re-registering IMS after its data connection was rebuilt.
- Since `localdns` and `gateway.local` are now dynamic, there is no longer any need to perform a soft restart of `xray-core`- an action that previously caused issues on certain ROMs.
- Fetch update information and download new version now will goes through proxy as well.
- **Auto upstream interface always pins Xray.** The physical interface is queried from Android and Xray is pinned to it, which also fixes custom ROMs that set up Android's default-network rules incorrectly. The separate "Auto (Workaround)" option is gone; a saved value of it is treated as Auto.
- **Xray runs as uid 9999 again** (nobody, below the app range), so Doze / Battery Saver rules that exempt system uids treat it like a system process. Rules left by the previous uid are removed on upgrade.

## Fixes

- **bpf2socks:** fixed DNS lookups timing out because Xray's own queries looped back into Xray, and fixed netd DNS leakage.
- **bpf2socks with IPv6 disabled:** IPv6 connections now fail immediately, so apps and browsers fall back to IPv4 instead of hanging.
- Fix [data network often shows "No Service" #37](https://github.com/vincentng295/Magic_V2Ray/issues/37).


# Magic V2Ray v7.1 Release Notes

## New

- **Root engine selection (experimental `bpf2socks`).** Root mode can now redirect app traffic with eBPF through the [bpf2socks](https://github.com/Asterisk4Magisk/bpf2socks) bridge instead of a TUN device. `tun` remains the default.
  - Needs kernel eBPF support. If the bridge cannot start, the engine is stopped; switch back to `tun`.
  - Hotspot / tethering is supported through tc filters and has not been tested on most devices. Forwarded traffic on an interface without the filters is rejected, not leaked.
  - ICMP is not proxied. Ping requests are answered on the device itself, so a reply does **not** prove the destination is reachable. Root shells are not affected.
  - Changes to Exclude Apps take effect after restarting the engine.
- ~~**Auto (Workaround) upstream interface.** For custom ROMs that set up Android's default-network rules incorrectly, leaving Xray with no route or on the wrong interface. The physical interface is queried from Android and Xray is pinned to it.~~ (replaced by v7.1.6)
- **Experimental desktop client for Windows.** The same control board in a native WebView2 window, with TUN mode, an installer, tray controls, startup scheduling, subscription updates, geo database management, latency and traffic tabs.

## Improvements

- Xray now has a backup route through the active or last known network when Android's default route is unavailable.
- **IPv6 ULA decoy** now works with both root engines and uses the network interface's own routing table. Xray sees the decoy route too: on a network without native IPv6, its IPv6 connections fail.
- **WireGuard** outbounds now use Xray's in-process TCP/IP stack by default (`noKernelTun`).

---

[Click here for older release notes](https://github.com/vincentng295/Magic_V2Ray/releases)