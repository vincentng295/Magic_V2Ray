# Magic V2Ray for PC (experimental)

    git submodule update --init core/xray-core
    desktop/build.sh windows     # or linux

Run `magicv2ray-pc` as Administrator / root. On Windows put `wintun.dll` next to `xray.exe`.
On Windows the WebUI runs in its own WebView2 window and opens no UI port; closing the window stops the proxy.
On Linux it is still served on 127.0.0.1 with a one-time token.
After changing `app.ico` or `app.manifest`: `x86_64-w64-mingw32-windres --preprocessor=cat -O coff -i app.rc -o rsrc_windows_amd64.syso`.

Works: nodes, settings, start/stop, Xray log, TCPing, Check IP, subscription download,
process rules and Exclude Apps (by executable name).

Not yet: Check HTTP (observatory), latency monitor, traffic monitor, geo database management,
automatic subscription update, tray/service.

## Windows installer

With NSIS installed and `wintun.dll` (also inside the official Xray-windows-64.zip) in `desktop/dist/windows-amd64/`, `build.sh windows` also writes
`desktop/dist/MagicV2Ray-Setup.exe`. Uninstall from Settings > Apps; saved data is kept unless you say otherwise.
