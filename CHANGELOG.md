# Magic V2Ray v8.1.5 Release Notes

- **Xray-core on Android 9 and older.** Xray is now built for Android API 26, so it no longer links against system symbols that are missing on these versions (`CANNOT LINK EXECUTABLE`).
- **TLS 1.3-only servers on Android 9 and older.** When the system TLS handshake fails, in-app requests such as subscription updates now retry with the bundled curl.
- **Unsaved changes in the node editor.** Pressing Back now asks whether to save, discard or keep editing.
- **Back navigation.** Going Back right after one window closes and another opens (for example menu → Edit) no longer leaves the WebUI unexpectedly.
- **Decoy.** TLS ClientHello splitting is improved, with configurable TLS record cuts. Hop measurement and TTL caching adapt better, silent connection failures are detected, and resend and WinDivert recovery are improved on Windows.
- Fix TPROXY & bpf2socks reply path when the link goes down or loses its address, but keeps it's rule
- Update APKs are now downloaded into Internal storage

---

[Click here for older release notes](https://github.com/vincentng295/Magic_V2Ray/releases)