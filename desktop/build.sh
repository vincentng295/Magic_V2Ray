#!/bin/sh
# Usage: desktop/build.sh [windows|linux] [amd64|arm64] -> desktop/dist/<os>-<arch>/
set -e
cd "$(dirname "$0")"
os=${1:-windows}
arch=${2:-amd64}
out=$PWD/dist/$os-$arch
ext=; [ "$os" = windows ] && ext=.exe
mkdir -p "$out"
# Shown on the About tab and by the Windows installer. CI passes MV_VERSION; a local build takes module.prop's.
ver=${MV_VERSION:-$(sed -n 's/^version=//p' ../module/module.prop | head -n 1 | tr -d '\r')}
gui=; [ "$os" = windows ] && gui="-H windowsgui"
go mod download golang.org/x/sys github.com/wailsapp/go-webview2
GOOS=$os GOARCH=$arch CGO_ENABLED=0 go build -mod=mod -trimpath -ldflags="$gui -X 'main.version=$ver'" -o "$out/magicv2ray-pc$ext" .
(cd ../core/xray-core && GOOS=$os GOARCH=$arch CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$out/xray$ext" ./main)
cp -r ../app/src/main/assets/webroot "$out/"
cp ../module/bin/geoip.dat ../module/bin/geosite.dat "$out/"
echo "Done: $out"
if [ "$os" = windows ]; then
    if [ ! -f "$out/wintun.dll" ]; then
        echo "Put wintun.dll (amd64, https://www.wintun.net) in $out, then run this again for the installer."
    elif command -v makensis >/dev/null; then
        makensis -V2 -DVERSION="$ver" -DSRC="$out" -DOUT="$PWD/dist/MagicV2Ray-Setup.exe" installer.nsi
    else
        echo "Install NSIS (makensis) to build the installer."
    fi
fi
