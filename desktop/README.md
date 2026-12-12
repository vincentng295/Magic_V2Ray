# Magic V2Ray for PC (experimental)

    git submodule update --init core/xray-core
    desktop/build.sh windows     # or linux

Run `magicv2ray-pc` as Administrator / root. On Windows put `wintun.dll` next to `xray.exe`.
The WebUI opens at the printed URL (127.0.0.1 only, one-time token per run).

Works: nodes, settings, start/stop, Xray log, TCPing, Check IP, subscription download,
process rules and Exclude Apps (by executable name).

Not yet: Check HTTP (observatory), latency monitor, traffic monitor, geo database management,
automatic subscription update, tray/service.
