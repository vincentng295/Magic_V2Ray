# Magic V2Ray v5.1 Release Notes

### Highlights

- **Hysteria2 editor overhaul**: obfs type (salamander / gecko), packet-size window, ECH and certificate pinning are now editable, and generated configs follow Xray's `finalmask` layout.
- **Subscription usage**: quota and expiry from the `Subscription-Userinfo` header are shown under each subscription.

### Added

- **Hysteria2 node editor fields**
  - **Obfs type** selector: none, `salamander` or `gecko`. The obfs password appears only when obfs is enabled.
  - **Min / max packet size** for `gecko` (defaults 512 / 1200).
  - **echConfigList**, **certificate fingerprint (SHA-256)** and **Allow insecure** are available directly in the Hysteria2 editor. They used to live in the Security section, which is hidden for Hysteria2.
  - Localized labels (English, Chinese, Traditional Chinese, Vietnamese, Russian).
- **Subscription usage display**
  - The HTTP bridge now returns the `Subscription-Userinfo` response header (`upload`, `download`, `total`, `expire`).
  - Each subscription shows a usage bar (`used/total`, MB/GB/TB) and a "Valid until" line. The bar turns red at 90% or more used, and the expiry line turns red once expired.
  - Without a `total`, only the used amount is shown. Reloading a subscription whose provider no longer sends the header clears the old value.

### Changed

- **Hysteria2 share links**
  - `obfs=salamander|gecko`, `obfs-password`, `minPacketSize`, `maxPacketSize`, `pinSHA256` (also `pcs`), `ech`, `insecure` and `mport` are parsed and generated. Colon-separated hex fingerprints are normalized.
  - Round-tripping a node back to a link reads obfs, brutal bandwidth and port hopping from `finalmask`, so they are no longer dropped. Legacy `hysteriaSettings` values from older saves are still honoured.
- **Hysteria2 outbound config** now matches current Xray-core:
  - `hysteriaSettings` carries only `auth` and `version`.
  - Bandwidth (`down` / `up`) is written as `finalmask.quicParams` with `congestion: "brutal"`, `brutalDown` and `brutalUp`.
  - Port hopping is written as a `udphop` mask in `finalmask.udp` (`mode: intervallocal,intervalremote`, string `interval`, `remotePorts`).
  - `gecko` is written as a `salamander` mask with `packetSize: "<min>-<max>"`.
  - `tlsSettings` always includes `allowInsecure` and `alpn` (`h3` by default), plus `pinnedPeerCertSha256` and `echConfigList` when set.
  - `udpIdleTimeout` is only written when the link specifies it, instead of always forcing 60.

### Notes

- Subscription usage is refreshed when a subscription is reloaded in the app. Background auto-update does not read the header yet.
- Links imported through the External API still use the previous Hysteria2 parsing path.

---

[Click here for older release notes](https://github.com/vincentng295/Magic_V2Ray/releases)
