# Magic V2Ray v6.0.1 Release Notes

Hot fixes for Infinite Xray restart loop on network changes in root mode: Exclude changing address lifetime timers and deprecated status from network fingerprints to prevent spurious refreshes.

# Magic V2Ray v6.0 Release Notes

## Security

- **Xray binary verification.** The SHA-256 of each architecture's `xray` binary is now embedded in the helper. The service, `openxtun` and `vpnrun` refuse to start a binary that does not match, and the APK contents are verified at build time. A tampered or replaced core now fails closed instead of running.

## New

- **Per-user app exclusions.** The Exclude apps tab now finds apps in every Android user: work profiles, Samsung Secure Folder, Xiaomi / Redmi Dual apps and other cloned users. Each app instance is its own row (for example `com.termux` and `com.termux - Island (10)`), so you can search, filter and exclude it independently of its copies. A filter bar lets you show the owner or a single user. Exclusion rules are applied and monitored per instance, each with its own UID, and follow installs and removals as they happen.
- **Per-user process routing rules.** The `process` field of a routing rule accepts `package@user` (for example `com.termux@10`), and the process picker lists each app instance by Android user. An instance resolves to its own UID (`user × 100000 + appId`). UIDs of clone-only apps found by the exclusion picker are remembered for later.
- **Configurable DNS for outbound domains.** A new DNS setting controls how the domain of an outbound server (a node, a chain hop) is resolved, defaulting to the device's local resolver. It is used when generating configs and for system-DNS lookups, and the DNS modal is translated. The upstream queries are routed directly, by inbound tag, so they never loop through the tunnel.
- **Automatic DNS refresh on network change.** Pinned DNS and gateway addresses are re-resolved when connectivity changes, in both root and VPN modes. They are also refreshed before Xray starts (boot, tile and control-app starts). Existing pins are kept when no system resolver is available.
- **Xray restarts after network handovers**, for example Wi-Fi to mobile data, even when the DNS pins and addresses did not change. Periodic signature checks catch changes that were missed.
- **External API level 4.**
  - **Custom outbounds.** `overrides.routing.outbounds` lets an external session define its own outbounds (node URIs, `freedom://localhost` or a `chain://` of nodes) for its routing rules. They live in their own namespace, are never saved and disappear when the session ends. Server addresses and credentials stay out of the session log, and the confirmation dialog repeats the plaintext warning for each one.
  - **DNS override.** `overrides.traffic.dnsOutboundDomain` sets the DNS servers for outbound domains for the session only.
  - `getInfo` advertises the new `custom_outbounds` and `dns_outbound_domain` features.

## Improvements

- **Compatible with netd.** The proxy now uses a dedicated mark bit with masked updates and rules, so the mark bits Android's netd already sets are left intact.
- The default DNS-over-HTTPS endpoints use Cloudflare and Google hostnames instead of IP-based URLs, and both are included in the default outbound DNS domain setting.
- `dnsParallelQuery` is now disabled by default.
- DNS refresh and Xray restart events (network change, config refresh, standby, restart, failures) are written to the app log, so they can be followed from the Log tab.

---

[Click here for older release notes](https://github.com/vincentng295/Magic_V2Ray/releases)
