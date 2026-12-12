#!/bin/sh
# Usage: desktop/build.sh [windows|linux] -> desktop/dist/<os>-amd64/
set -e
cd "$(dirname "$0")"
os=${1:-windows}
out=$PWD/dist/$os-amd64
ext=; [ "$os" = windows ] && ext=.exe
mkdir -p "$out"
GOOS=$os GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -o "$out/magicv2ray-pc$ext" .
(cd ../core/xray-core && GOOS=$os GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$out/xray$ext" ./main)
cp -r ../app/src/main/assets/webroot "$out/"
cp ../module/bin/geoip.dat ../module/bin/geosite.dat "$out/"
[ "$os" = windows ] && echo "Put wintun.dll (amd64, https://www.wintun.net) next to xray.exe in $out"
echo "Done: $out"
