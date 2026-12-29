#!/usr/bin/env bash
#
# Magic V2Ray — release builder.
#
# Builds the APKs only. There is no separate zip packaging step any more: each
# APK is also a flashable module zip (rename .apk -> .zip), because it carries
# the installer files (META-INF, customize.sh, ...) at its root next to the
# executables for its ABI(s). Flashing it installs the module, then the app.
#
#   ./build.sh                     -> APKs: arm64-v8a, armeabi-v7a, x86_64, x86 and universal
#   ./build.sh --update-xray       -> force rebuild of xray even if up to date
#   ./build.sh --update-helper     -> force rebuild of xhuskydg_helper even if up to date
#   ./build.sh --update-busybox    -> force rebuild of busybox even if up to date
#   ./build.sh --prepare           -> first-time setup only (no build): submodules, and whatever of
#                                     JDK 17 / Go / Android SDK + NDK / Gradle / BoringSSL is missing,
#                                     downloaded into ./.toolchain (no root, nothing installed system-wide)
#
# Needs JDK 17, Gradle 9.4.1+ (./gradlew fetches it), curl + unzip (BoringSSL download), Go (version from core/xray-core/go.mod) and an
# Android SDK (see check_apk_tools below).
#
# xray is built from source in core/xray-core (GOOS=android, cgo with the NDK clang). The result is cached per-arch in module/bin/<arch>/xray, stamped in
# module/bin/<arch>/xray.version with a hash of the sources, and rebuilt whenever
# they change or --update-xray was passed.
#
# xhuskydg_helper is built from source in native/ (C++ applets in native/jni,
# the C service daemon in native/jni/service) with the Android NDK. The result
# is cached per-arch in module/bin/<arch>/xhuskydg_helper, stamped in
# module/bin/<arch>/xhuskydg_helper.version with a hash of native/ + build settings, and
# rebuilt whenever the sources change or --update-helper is passed.
# The helper only runs the xray it was built with: build_helper hashes module/bin/<arch>/xray (SHA-256) and compiles
# the digest in (-DMV_XRAY_SHA256, native/jni/service/xray_verify.c). The service daemon, `openxtun` and `vpnrun`
# refuse to exec any xray binary with a different digest. The digest is part of the helper's cache stamp, so a
# changed xray always rebuilds the helper; verify_flashable also checks that each APK carries that exact xray.
# It also carries curl (`xhuskydg_helper curl ...`): native/curl is vendored curl-android (curl tool + libcurl +
# nghttp2/nghttp3/ngtcp2) compiled with the NDK and linked against BoringSSL, which build.sh downloads (Maven
# Central AAR, cached in native/curl/.deps; MV_BORINGSSL_DIR / MV_BORINGSSL_VERSION override it).
#
# APK: build_apk stages xray/helper/busybox as app/src/main/jniLibs/<abi>/lib*.so and runs
# `gradle assembleRelease` (or ./gradlew if present). Output: dist/<id>-<version>-<abi>.apk.
# Set MV_KEYSTORE, MV_KEYSTORE_PASSWORD, MV_KEY_ALIAS, MV_KEY_PASSWORD to sign with your
# own key, or put them (plus MV_KEYSTORE_BASE64) in MV2R_KEYSTORE.env (see
# MV2R_KEYSTORE_env.example); otherwise the debug key is used.
# NDK: $ANDROID_NDK_HOME (or ANDROID_NDK_LATEST_HOME / ANDROID_NDK_ROOT),
# else ./android-ndk-r23b. busybox and bpf2socks need NDK r27+; they pick the newest r27+ NDK found
# (also under <sdk>/ndk/*), whatever ANDROID_NDK_HOME says. Override the netd xtables lock with MV_XTABLES_LOCK.
#
set -euo pipefail

cd "$(dirname "$0")"

# ---------------------------------------------------------------------------
# Local toolchains from ./build.sh --prepare (.toolchain/). Used only for what the
# environment does not already provide, so a system JDK / SDK / NDK keeps priority
# when it was set explicitly.
# ---------------------------------------------------------------------------
TOOLCHAIN_DIR="$PWD/.toolchain"
load_toolchain_env() {
    local d
    if [[ -x "$TOOLCHAIN_DIR/jdk/bin/java" ]]; then
        export JAVA_HOME="${JAVA_HOME:-$TOOLCHAIN_DIR/jdk}"
        [[ "$JAVA_HOME" == "$TOOLCHAIN_DIR/jdk" ]] && export PATH="$TOOLCHAIN_DIR/jdk/bin:$PATH"
    fi
    [[ -x "$TOOLCHAIN_DIR/go/bin/go" ]] && export PATH="$TOOLCHAIN_DIR/go/bin:$PATH"
    if [[ -d "$TOOLCHAIN_DIR/android-sdk/platforms" ]]; then
        export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$TOOLCHAIN_DIR/android-sdk}}"
    fi
    if [[ -z "${ANDROID_NDK_HOME:-}" && -d "$TOOLCHAIN_DIR/android-sdk/ndk" ]]; then
        d=$(ls -1d "$TOOLCHAIN_DIR"/android-sdk/ndk/*/ 2>/dev/null | sort -V | tail -n 1)
        [[ -n "$d" ]] && export ANDROID_NDK_HOME="${d%/}"
    fi
    return 0
}
load_toolchain_env

OUT="dist"
mkdir -p "$OUT"

# ---------------------------------------------------------------------------
# Optional signing config: MV2R_KEYSTORE.env (see MV2R_KEYSTORE_env.example).
# Only the four MV_* signing variables are read (the file is NOT sourced, so it
# cannot run code). Variables already set in the environment win over the file.
# ---------------------------------------------------------------------------
KEYSTORE_ENV_FILE="${MV2R_KEYSTORE_ENV_FILE:-MV2R_KEYSTORE.env}"
TMP_KEYSTORE=""
trap '[[ -n "$TMP_KEYSTORE" ]] && rm -f "$TMP_KEYSTORE"; true' EXIT

load_keystore_env() {
    [[ -f "$KEYSTORE_ENV_FILE" ]] || return 0
    echo "==> loading signing config from $KEYSTORE_ENV_FILE"
    local line key val
    while IFS= read -r line || [[ -n "$line" ]]; do
        line=${line%$'\r'}
        if [[ -z "$line" || "$line" == \#* || "$line" != *=* ]]; then continue; fi
        line=${line#export }
        key=${line%%=*}
        val=${line#*=}
        if [[ ${#val} -ge 2 && ( "$val" == \"*\" || "$val" == \'*\' ) ]]; then
            val=${val:1:${#val}-2}
        fi
        case "$key" in
            MV_KEYSTORE_BASE64|MV_KEYSTORE_PASSWORD|MV_KEY_ALIAS|MV_KEY_PASSWORD)
                if [[ -n "$val" && -z "${!key:-}" ]]; then export "$key=$val"; fi ;;
        esac
    done < "$KEYSTORE_ENV_FILE"

    # Base64 keystore given but no path: decode it to a temp file.
    if [[ -z "${MV_KEYSTORE:-}" && -n "${MV_KEYSTORE_BASE64:-}" ]]; then
        TMP_KEYSTORE=$(mktemp)
        if ! printf '%s' "$MV_KEYSTORE_BASE64" | base64 -d > "$TMP_KEYSTORE" 2>/dev/null; then
            echo "MV_KEYSTORE_BASE64 in $KEYSTORE_ENV_FILE is not valid base64" >&2
            exit 1
        fi
        export MV_KEYSTORE="$TMP_KEYSTORE"
    fi
}
load_keystore_env

VERSION=$(sed -n 's/^version=//p' module/module.prop | head -n 1 | tr ' /&' '_' | tr -d '\r')
MODID=$(sed -n 's/^id=//p' module/module.prop | head -n 1 | tr -d '\r')

need() {
    for f in "$@"; do
        [[ -e $f ]] || { echo "missing required path: $f" >&2; exit 1; }
    done
}

# 16 KB page devices: align the LOAD segments of every executable built here (a no-op for 32-bit ABIs).
PAGE_LDFLAG="-Wl,-z,max-page-size=16384"

# xray is dynamically linked against the device's bionic, so its NDK target must not exceed the app's minSdk
# (app/build.gradle). With a newer target, cgo code binds to libc symbols that older Android does not export, e.g.
# android_get_device_api_level (API 29+, used by github.com/wlynxg/anet) -> "CANNOT LINK EXECUTABLE".
XRAY_ANDROID_API=26

xray_src_hash() {
    {
        find core/xray-core -type f \( -name '*.go' -o -name 'go.mod' -o -name 'go.sum' \) \
            -not -path '*/.git/*' -print0 | sort -z | xargs -0 sha256sum
        go version
        echo "ldflag=${PAGE_LDFLAG}"
        echo "android_api=${XRAY_ANDROID_API}"
    } | sha256sum | cut -d' ' -f1
}

# Builds module/bin/<arch>/xray from core/xray-core, skipping the build if the cached
# binary matches the hash of the current sources and Go toolchain.
build_xray() {
    local arch="$1"
    local root="$PWD"
    local dest="module/bin/${arch}"
    local vfile="${dest}/xray.version"
    local hash; hash=$(xray_src_hash)
    if [[ "$FORCE_UPDATE_XRAY" != "1" && -x "${dest}/xray" && -f "$vfile" && "$(cat "$vfile")" == "$hash" ]]; then
        echo "==> module/bin/${arch}/xray is up to date, skipping build"
        return
    fi
    local goarch triple
    case "$arch" in
        arm64-v8a)   goarch=arm64; triple="aarch64-linux-android${XRAY_ANDROID_API}" ;;
        armeabi-v7a) goarch=arm;   triple="armv7a-linux-androideabi${XRAY_ANDROID_API}" ;;
        x86_64)      goarch=amd64; triple="x86_64-linux-android${XRAY_ANDROID_API}" ;;
        x86)         goarch=386;   triple="i686-linux-android${XRAY_ANDROID_API}" ;;
        *) echo "unknown arch: $arch" >&2; exit 1 ;;
    esac
    # GOOS=android needs external (cgo) linking, so build with the NDK clang.
    local ndk tc cc; ndk=$(find_ndk)
    tc=$(echo "$ndk"/toolchains/llvm/prebuilt/*/bin | awk '{print $1}')
    cc="${tc}/${triple}-clang"
    [[ -x "$cc" ]] || { echo "missing ${cc}" >&2; exit 1; }
    echo "==> building xray for ${arch} from core/xray-core (NDK: ${ndk})"
    mkdir -p "$dest"
    ( cd core/xray-core && \
      CGO_ENABLED=1 CC="$cc" GOOS=android GOARCH="$goarch" GOARM=7 GO386=softfloat \
      go build -trimpath -buildvcs=false -ldflags "-s -w -buildid= -checklinkname=0 -extldflags=${PAGE_LDFLAG}" \
          -o "${root}/${dest}/xray" ./main )
    chmod 0755 "${dest}/xray"
    echo -n "$hash" > "$vfile"
    echo "    built ${dest}/xray ($(du -h "${dest}/xray" | cut -f1))"
}

# Builds module/bin/<arch>/xhuskydg_helper from native/. The service daemon is plain C
# (compiled with the C driver, clang) and the applets are C++ (clang++); both are
# linked statically by clang++. Skipped when the cached binary matches the hash
# of the current sources and build settings.
find_ndk() {
    local d
    for d in "${ANDROID_NDK_HOME:-}" "${ANDROID_NDK_LATEST_HOME:-}" "${ANDROID_NDK_ROOT:-}" "./android-ndk-r23b"; do
        [[ -n "$d" && -d "$d/toolchains/llvm/prebuilt" ]] && { echo "$d"; return; }
    done
    echo "Android NDK not found: set ANDROID_NDK_HOME (or unpack android-ndk-r23b next to build.sh)" >&2
    exit 1
}

# Major revision of an NDK directory (Pkg.Revision in source.properties), 0 if unknown.
ndk_major() {
    local r; r=$(sed -n 's/^Pkg.Revision *= *\([0-9]*\).*/\1/p' "$1/source.properties" 2>/dev/null | head -n 1)
    echo "${r:-0}"
}

# Like find_ndk, but for parts that need a newer NDK (busybox: 16 KB pages; bpf2socks: the BPF object only fits
# the 512-byte BPF stack with clang 18+, NDK r23's clang 12 overflows it). Scans every NDK we know about (the
# usual environment variables, ./android-ndk-r23b, and <sdk>/ndk/* of ANDROID_HOME / ANDROID_SDK_ROOT /
# local.properties / .toolchain) and prints the newest one whose major revision is >= $1.
find_ndk_min() {
    local min="$1" d sdk best="" bestrev=0 rev
    local sdks=("${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$TOOLCHAIN_DIR/android-sdk")
    sdk=$(sed -n 's/^sdk\.dir=//p' local.properties 2>/dev/null | head -n 1)
    [[ -n "$sdk" ]] && sdks+=("$sdk")
    local cands=("${ANDROID_NDK_HOME:-}" "${ANDROID_NDK_LATEST_HOME:-}" "${ANDROID_NDK_ROOT:-}" "./android-ndk-r23b")
    for sdk in "${sdks[@]}"; do
        [[ -n "$sdk" && -d "$sdk/ndk" ]] || continue
        for d in "$sdk"/ndk/*/; do cands+=("${d%/}"); done
    done
    for d in "${cands[@]}"; do
        [[ -n "$d" && -d "$d/toolchains/llvm/prebuilt" ]] || continue
        rev=$(ndk_major "$d")
        if (( rev >= min && rev > bestrev )); then best="$d"; bestrev=$rev; fi
    done
    if [[ -z "$best" ]]; then
        echo "an Android NDK r${min}+ is required here, but none was found (checked ANDROID_NDK_HOME, ANDROID_NDK_LATEST_HOME," >&2
        echo "ANDROID_NDK_ROOT, ./android-ndk-r23b and <sdk>/ndk/*). Install one with ./build.sh --prepare, or:" >&2
        echo "  sdkmanager \"ndk;27.3.13750724\"   (then export ANDROID_NDK_HOME=<sdk>/ndk/27.3.13750724)" >&2
        exit 1
    fi
    echo "$best"
}

# native/curl is vendored (curl tool + libcurl + nghttp2/nghttp3/ngtcp2, see native/curl/README.md) and is
# compiled into its own cached archive (build_curl_lib), so it is hashed separately from the helper sources.
curl_src_hash() {
    { find native/curl -type f \( -name '*.c' -o -name '*.h' -o -name 'sources.txt' -o -name 'build_curl.sh' \) -print0 \
        | sort -z | xargs -0 sha256sum
      echo "boringssl=${MV_BORINGSSL_VERSION}"
    } | sha256sum | cut -d' ' -f1
}

# BoringSSL (static libssl.a / libcrypto.a + headers) for the curl applet: the prefab AAR that curl-android
# itself uses, cached in native/curl/.deps. Override with MV_BORINGSSL_DIR=<dir holding include/ and
# <abi>/libssl.a,libcrypto.a> to use your own build (or to build offline).
fetch_boringssl() {
    local arch="$1" root="native/curl/.deps/boringssl-${MV_BORINGSSL_VERSION}"
    if [[ -n "${MV_BORINGSSL_DIR:-}" ]]; then BSSL_ROOT="$MV_BORINGSSL_DIR"; return; fi
    if [[ ! -d "$root/aar" ]]; then
        command -v unzip >/dev/null 2>&1 || { echo "unzip is required to unpack BoringSSL" >&2; exit 1; }
        echo "==> fetching BoringSSL ${MV_BORINGSSL_VERSION}"
        mkdir -p "$root"
        curl -fsSL -o "$root/boringssl.aar" \
            "https://repo1.maven.org/maven2/io/github/vvb2060/ndk/boringssl/${MV_BORINGSSL_VERSION}/boringssl-${MV_BORINGSSL_VERSION}.aar"
        mkdir -p "$root/aar" && unzip -q -o "$root/boringssl.aar" -d "$root/aar"
    fi
    BSSL_ROOT="$root/aar"
}

# Locates BoringSSL's include dir and libssl.a / libcrypto.a for <arch> inside $BSSL_ROOT (prefab layout:
# prefab/modules/<m>/libs/android.<abi>/lib*.a, headers in prefab/modules/<m>/include).
locate_boringssl() {
    local arch="$1" inc
    inc=$(find "$BSSL_ROOT" -type f -path '*/openssl/ssl.h' | head -n 1)
    [[ -n "$inc" ]] || { echo "BoringSSL headers (openssl/ssl.h) not found under $BSSL_ROOT" >&2; exit 1; }
    BSSL_INC="${inc%/openssl/ssl.h}"
    # exact ABI directory (android.<abi>/ or <abi>/), so "x86" never picks up x86_64
    BSSL_SSL=$(find "$BSSL_ROOT" -type f -name 'libssl*.a' \( -path "*android.${arch}/*" -o -path "*/${arch}/*" \) | head -n 1)
    BSSL_CRYPTO=$(find "$BSSL_ROOT" -type f -name 'libcrypto*.a' \( -path "*android.${arch}/*" -o -path "*/${arch}/*" \) | head -n 1)
    [[ -f "$BSSL_SSL" && -f "$BSSL_CRYPTO" ]] || { echo "BoringSSL libssl.a/libcrypto.a for ${arch} not found under $BSSL_ROOT" >&2; exit 1; }
}

# Builds native/curl/.build/<arch>/libmvcurl.a (curl tool + libcurl + nghttp2/3 + ngtcp2), cached by curl_src_hash.
build_curl_lib() {
    local arch="$1" cc="$2" ar="$3"
    local out="native/curl/.build/${arch}" hash; hash=$(curl_src_hash)
    if [[ "$FORCE_UPDATE_HELPER" != "1" && -f "$out/libmvcurl.a" && "$(cat "$out/.stamp" 2>/dev/null)" == "$hash" ]]; then
        echo "==> libmvcurl.a (${arch}) is up to date, skipping"
        return
    fi
    echo "==> building curl for ${arch} (BoringSSL ${MV_BORINGSSL_VERSION})"
    rm -rf "$out"; mkdir -p "$out"
    bash native/curl/build_curl.sh "$cc" "$ar" "$BSSL_INC" "$out"
    echo -n "$hash" > "$out/.stamp"
}

# SHA-256 of the xray binary built for <arch>; baked into that arch's xhuskydg_helper.
xray_sha256() { sha256sum "module/bin/$1/xray" | cut -d' ' -f1; }

helper_src_hash() {
    local arch="$1"
    { find native -type f \( -name '*.c' -o -name '*.cpp' -o -name '*.h' \) -not -path 'native/tests/*' \
            -not -path 'native/curl/*' -not -path 'native/bpf2socks/*' -not -path 'native/busybox*' -not -path 'native/.build-busybox/*' -print0 | sort -z | xargs -0 sha256sum
      echo "xtables_lock=${MV_XTABLES_LOCK}"
      echo "curl=$(curl_src_hash)"
      echo "ldflag=${PAGE_LDFLAG}"
      echo "xray_sha256=$(xray_sha256 "$arch")"
    } | sha256sum | cut -d' ' -f1
}

build_helper() {
    local arch="$1"
    local dest="module/bin/${arch}"
    local vfile="${dest}/xhuskydg_helper.version"
    need "${dest}/xray"          # build_xray runs first: its digest is compiled into the helper
    local xsha; xsha=$(xray_sha256 "$arch")
    local hash; hash=$(helper_src_hash "$arch")
    if [[ "$FORCE_UPDATE_HELPER" != "1" && -x "${dest}/xhuskydg_helper" && -f "$vfile" && "$(cat "$vfile")" == "$hash" ]]; then
        echo "==> module/bin/${arch}/xhuskydg_helper is up to date, skipping build"
        return
    fi
    local triple
    case "$arch" in
        arm64-v8a)   triple="aarch64-linux-android31" ;;
        armeabi-v7a) triple="armv7a-linux-androideabi31" ;;
        x86_64)      triple="x86_64-linux-android31" ;;
        x86)         triple="i686-linux-android31" ;;
        *) echo "unknown arch: $arch" >&2; exit 1 ;;
    esac
    local ndk tc; ndk=$(find_ndk)
    tc=$(echo "$ndk"/toolchains/llvm/prebuilt/*/bin | awk '{print $1}')
    [[ -x "${tc}/${triple}-clang" ]] || { echo "missing ${tc}/${triple}-clang" >&2; exit 1; }
    local cc="${tc}/${triple}-clang" cxx="${tc}/${triple}-clang++"

    fetch_boringssl "$arch"; locate_boringssl "$arch"
    build_curl_lib "$arch" "$cc" "${tc}/llvm-ar"

    echo "==> building xhuskydg_helper for ${arch} (NDK: ${ndk}, xray sha256 ${xsha})"
    local obj; obj=$(mktemp -d)
    local cflags=(-std=gnu11 -D_GNU_SOURCE -Os -ffunction-sections -fdata-sections
                  -fstack-protector-strong -Wall -Wextra -Wno-override-init
                  "-DMV_XTABLES_LOCK=\"${MV_XTABLES_LOCK}\""
                  "-DMV_XRAY_SHA256=\"${xsha}\"")
    local cxxflags=(-std=c++17 -Os -ffunction-sections -fdata-sections)
    local objs=() src o
    for src in native/jni/service/*.c; do
        o="${obj}/$(basename "${src%.c}").o"
        "$cc" "${cflags[@]}" -c "$src" -o "$o"
        objs+=("$o")
    done
    for src in native/jni/*.cpp; do
        o="${obj}/$(basename "${src%.cpp}").o"
        "$cxx" "${cxxflags[@]}" -c "$src" -o "$o"
        objs+=("$o")
    done
    mkdir -p "$dest"
    # curl's archive comes before BoringSSL (it needs it); zlib is the NDK's static libz.a.
    "$cxx" "${objs[@]}" "native/curl/.build/${arch}/libmvcurl.a" "$BSSL_SSL" "$BSSL_CRYPTO" \
        -static -Wl,--gc-sections "$PAGE_LDFLAG" -lz -o "${obj}/xhuskydg_helper"
    "${tc}/llvm-strip" "${obj}/xhuskydg_helper"
    install -m 0755 "${obj}/xhuskydg_helper" "${dest}/xhuskydg_helper"
    echo -n "$hash" > "$vfile"
    rm -rf "$obj"
    echo "    built ${dest}/xhuskydg_helper ($(du -h "${dest}/xhuskydg_helper" | cut -f1))"
}

# bpf2socks (native/bpf2socks): the eBPF-to-SOCKS bridge of the root bpf2socks mode. Its own
# Makefile tracks dependencies, including the BPF object it embeds.
build_bpf2socks() {
    local arch="$1" dest="module/bin/$1" ndk
    [[ -f native/bpf2socks/Makefile ]] || { echo "native/bpf2socks is missing (run: git submodule update --init)" >&2; exit 1; }
    # The BPF object overflows the 512-byte BPF stack when compiled with the clang of old NDKs (r23: clang 12),
    # so this needs r27+ (clang 18) even when ANDROID_NDK_HOME points at an older NDK used for the rest.
    ndk=$(realpath "$(find_ndk_min 27)")   # make -C changes directory
    echo "==> building bpf2socks for ${arch} (NDK: ${ndk})"
    ANDROID_NDK_HOME="$ndk" make -C native/bpf2socks android ABI="$arch" ANDROID_API=26 \
        ANDROID_LDFLAGS="$PAGE_LDFLAG"
    mkdir -p "$dest"
    install -m 0755 "native/bpf2socks/build/android/${arch}/libbpf2socks.so" "${dest}/bpf2socks"
}

# BusyBox for the non-root app (its applets are symlinked into files/module/bin at runtime, NonRootEnv),
# built static with ndk-build from native/busybox (topjohnwu/ndk-busybox, GPLv2); native/busybox-jni holds the
# build files and the libselinux / pcre2 submodules. Needs NDK r27+ (16 KB pages). Cached like the helper.
busybox_src_hash() {
    {
        find native/busybox native/busybox-jni -type f \( -name '*.c' -o -name '*.h' -o -name '*.S' -o -name '*.mk' \) \
            -not -path '*/.git/*' -print0 | sort -z | xargs -0 sha256sum
        cat "$(find_ndk_min 27)/source.properties"
    } | sha256sum | cut -d' ' -f1
}

build_busybox() {
    local arch="$1" root="$PWD"
    local dest="module/bin/${arch}"
    local vfile="${dest}/busybox.version"
    local ndk hash; ndk=$(find_ndk_min 27); hash=$(busybox_src_hash)
    if [[ "$FORCE_UPDATE_BUSYBOX" != "1" && -x "${dest}/busybox" && -f "$vfile" && "$(cat "$vfile")" == "$hash" ]]; then
        echo "==> ${dest}/busybox is up to date, skipping build"
        return
    fi
    echo "==> building busybox for ${arch} (NDK: ${ndk})"
    local out="${root}/native/.build-busybox"
    # -C native/busybox: its Android.mk uses "-include include/autoconf.h" relative to that directory.
    "$ndk/ndk-build" -C native/busybox -j"$(nproc 2>/dev/null || echo 4)" \
        NDK_PROJECT_PATH=. \
        APP_BUILD_SCRIPT="${root}/native/busybox-jni/Android.mk" \
        NDK_APPLICATION_MK="${root}/native/busybox-jni/Application.mk" \
        APP_ABI="$arch" NDK_OUT="${out}/obj" NDK_LIBS_OUT="${out}/libs"
    mkdir -p "$dest"
    install -m 0755 "${out}/libs/${arch}/busybox" "${dest}/busybox"
    echo -n "$hash" > "$vfile"
}

# Stages the executables as fake JNI libs so the APK can carry them per
# ABI. The package manager extracts lib*.so to nativeLibraryDir; the app then
# copies them to /data/adb/modules/magic_v2ray/bin/ as root.
stage_jnilibs() {
    local arch="$1"
    local dst="app/src/main/jniLibs/${arch}"
    need "module/bin/${arch}/xray" "module/bin/${arch}/xhuskydg_helper" "module/bin/${arch}/busybox" "module/bin/${arch}/bpf2socks"
    mkdir -p "$dst"
    install -m 0755 "module/bin/${arch}/xray"             "$dst/libxray.so"
    install -m 0755 "module/bin/${arch}/xhuskydg_helper"  "$dst/libxhuskydg_helper.so"
    install -m 0755 "module/bin/${arch}/busybox"          "$dst/libbusybox.so"
    install -m 0755 "module/bin/${arch}/bpf2socks"        "$dst/libbpf2socks.so"
    echo "    staged $dst"
}


# ---------------------------------------------------------------------------
# APK
# ---------------------------------------------------------------------------
GRADLE_CMD=""

# Verifies JDK / Gradle / Android SDK up front, before the slow downloads and
# native builds, and says how to install whatever is missing.
check_apk_tools() {
    local problems=() jv gv gmaj gmin
    if ! command -v java >/dev/null 2>&1; then
        problems+=("JDK 17 is not installed.
      Debian/Ubuntu: sudo apt install openjdk-17-jdk
      macOS:         brew install openjdk@17
      Other:         https://adoptium.net")
    else
        jv=$(java -version 2>&1 | sed -n '1s/.*version "\([0-9]*\).*/\1/p')
        [[ "${jv:-0}" -ge 17 ]] || problems+=("JDK ${jv:-?} found, but JDK 17+ is required (java -version).")
    fi

    [[ -f core/xray-core/go.mod ]] || problems+=("core/xray-core is missing (run: git submodule update --init --recursive).")
    [[ -f native/busybox/Android.mk && -d native/busybox-jni/selinux/libselinux && -d native/busybox-jni/pcre/src ]] \
        || problems+=("busybox sources are missing (run: git submodule update --init --recursive).")
    command -v go >/dev/null 2>&1 || problems+=("Go is not installed (see core/xray-core/go.mod for the required version): https://go.dev/dl/")

    [[ -f ./gradlew && ! -x ./gradlew ]] && chmod +x ./gradlew
    if [[ -x ./gradlew ]]; then
        GRADLE_CMD="./gradlew"
    elif command -v gradle >/dev/null 2>&1; then
        GRADLE_CMD="gradle"
        read -r gmaj gmin < <(gradle --version 2>/dev/null | sed -n 's/^Gradle \([0-9]*\)\.\([0-9]*\).*/\1 \2/p' | head -n 1)
        if [[ -z "${gmaj:-}" ]] || (( gmaj < 9 || (gmaj == 9 && gmin < 4) )); then
            problems+=("Gradle ${gmaj:-?}.${gmin:-?} is too old; the Android Gradle Plugin here needs Gradle 9.4.1+ (9.4.1 recommended).
      Install a newer one, e.g.: curl -s https://get.sdkman.io | bash && sdk install gradle 9.4.1
      (distro packages such as apt's gradle are usually too old)")
        fi
    else
        problems+=("Gradle is not installed. Install Gradle 9.4.1 (needs JDK 17):
      SDKMAN (Linux/macOS):  curl -s https://get.sdkman.io | bash && sdk install gradle 9.4.1
      Homebrew:              brew install gradle
      Manual:                https://gradle.org/install/   (apt's gradle package is too old)
      Then re-run ./build.sh. (Or run ./build.sh --prepare once.)")
    fi

    if [[ -z "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}" ]] && ! grep -qs '^sdk.dir=' local.properties; then
        problems+=("Android SDK not found. Set ANDROID_HOME (or sdk.dir in local.properties) to an SDK that has
      platform android-37.0 and build-tools:
      sdkmanager \"platforms;android-37.0\" \"build-tools;36.0.0\"
      (the SDK comes with Android Studio, or as the standalone command-line tools:
       https://developer.android.com/studio#command-tools)")
    fi

    if (( ${#problems[@]} )); then
        echo "Cannot build the APK (first build? run ./build.sh --prepare to set everything up):" >&2
        local p
        for p in "${problems[@]}"; do echo "  - $p" >&2; done
        exit 1
    fi
}

# ---------------------------------------------------------------------------
# --prepare: first-time environment setup. Idempotent: every step is skipped when
# what it provides is already there, so it can be re-run after a submodule bump
# (new Go version) or an NDK upgrade. Downloads land in .toolchain/ (git-ignored).
# Overridable: MV_CMDLINE_TOOLS_VERSION, MV_ANDROID_PLATFORM, MV_BUILD_TOOLS, MV_NDK_PACKAGE.
# ---------------------------------------------------------------------------
MV_CMDLINE_TOOLS_VERSION="${MV_CMDLINE_TOOLS_VERSION:-13114758}"
MV_ANDROID_PLATFORM="${MV_ANDROID_PLATFORM:-platforms;android-37.0}"
MV_BUILD_TOOLS="${MV_BUILD_TOOLS:-build-tools;36.0.0}"

ver_ge() { [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n 1)" == "$2" ]]; }

host_os_arch() {
    case "$(uname -s)" in
        Linux)  HOST_OS=linux ;;
        Darwin) HOST_OS=mac ;;
        *) echo "--prepare supports Linux and macOS only (on Windows use WSL)" >&2; exit 1 ;;
    esac
    case "$(uname -m)" in
        x86_64|amd64)  HOST_ARCH=x64 ;;
        aarch64|arm64) HOST_ARCH=aarch64 ;;
        *) echo "unsupported host CPU: $(uname -m)" >&2; exit 1 ;;
    esac
}

# Downloads <url> and unpacks it into .toolchain/<name> (the archive's single top-level dir is stripped).
fetch_unpack() {
    local url="$1" name="$2" tmp
    tmp=$(mktemp -d)
    echo "    downloading $url"
    curl -fL --retry 3 -o "$tmp/archive" "$url"
    mkdir -p "$tmp/x"
    case "$url" in
        *.zip) unzip -q "$tmp/archive" -d "$tmp/x" ;;
        *)     tar -xzf "$tmp/archive" -C "$tmp/x" ;;
    esac
    rm -rf "${TOOLCHAIN_DIR:?}/$name"
    mkdir -p "$TOOLCHAIN_DIR"
    local top; top=$(find "$tmp/x" -mindepth 1 -maxdepth 1)
    if [[ $(wc -l <<<"$top") -eq 1 && -d "$top" ]]; then mv "$top" "$TOOLCHAIN_DIR/$name"; else mv "$tmp/x" "$TOOLCHAIN_DIR/$name"; fi
    rm -rf "$tmp"
}

prepare_host_tools() {
    local missing=() t
    for t in git curl unzip tar sha256sum; do command -v "$t" >/dev/null 2>&1 || missing+=("$t"); done
    if (( ${#missing[@]} )); then
        echo "Missing host tools: ${missing[*]}" >&2
        echo "  Debian/Ubuntu: sudo apt install ${missing[*]/sha256sum/coreutils}" >&2
        echo "  macOS:         brew install ${missing[*]/sha256sum/coreutils}" >&2
        exit 1
    fi
}

prepare_submodules() {
    echo "==> git submodules"
    git submodule sync --recursive
    git submodule update --init --recursive
}

prepare_jdk() {
    local jv=""
    command -v java >/dev/null 2>&1 && jv=$(java -version 2>&1 | sed -n '1s/.*version "\([0-9]*\).*/\1/p')
    if [[ "${jv:-0}" -ge 17 ]]; then echo "==> JDK ${jv} found, ok"; return; fi
    echo "==> JDK 17 (Eclipse Temurin) -> .toolchain/jdk"
    fetch_unpack "https://api.adoptium.net/v3/binary/latest/17/ga/${HOST_OS}/${HOST_ARCH}/jdk/hotspot/normal/eclipse" jdk
    # macOS archives hold the JDK under Contents/Home
    if [[ -d "$TOOLCHAIN_DIR/jdk/Contents/Home" ]]; then
        mv "$TOOLCHAIN_DIR/jdk" "$TOOLCHAIN_DIR/jdk.bundle" && ln -s "jdk.bundle/Contents/Home" "$TOOLCHAIN_DIR/jdk"
    fi
    unset JAVA_HOME; load_toolchain_env
}

prepare_go() {
    local want have=""
    want=$(sed -n 's/^go \([0-9.]*\).*/\1/p' core/xray-core/go.mod | head -n 1)
    [[ -n "$want" ]] || { echo "cannot read the Go version from core/xray-core/go.mod" >&2; exit 1; }
    [[ "$want" =~ ^[0-9]+\.[0-9]+$ ]] && want="${want}.0"
    command -v go >/dev/null 2>&1 && have=$(go env GOVERSION 2>/dev/null | sed 's/^go//')
    if [[ -n "$have" ]] && ver_ge "$have" "$want"; then echo "==> Go ${have} found (need ${want}), ok"; return; fi
    local garch; [[ "$HOST_ARCH" == x64 ]] && garch=amd64 || garch=arm64
    local gos; [[ "$HOST_OS" == mac ]] && gos=darwin || gos=linux
    echo "==> Go ${want} -> .toolchain/go"
    fetch_unpack "https://go.dev/dl/go${want}.${gos}-${garch}.tar.gz" go
    export PATH="$TOOLCHAIN_DIR/go/bin:$PATH"
}

prepare_android_sdk() {
    local sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
    [[ -z "$sdk" ]] && sdk=$(sed -n 's/^sdk\.dir=//p' local.properties 2>/dev/null | head -n 1)
    [[ -z "$sdk" ]] && sdk="$TOOLCHAIN_DIR/android-sdk"
    local sm="$sdk/cmdline-tools/latest/bin/sdkmanager"
    if [[ ! -x "$sm" ]]; then
        echo "==> Android command-line tools -> $sdk/cmdline-tools/latest"
        local os; [[ "$HOST_OS" == mac ]] && os=mac || os=linux
        local tmp; tmp=$(mktemp -d)
        curl -fL --retry 3 -o "$tmp/clt.zip" \
            "https://dl.google.com/android/repository/commandlinetools-${os}-${MV_CMDLINE_TOOLS_VERSION}_latest.zip"
        unzip -q "$tmp/clt.zip" -d "$tmp"
        mkdir -p "$sdk/cmdline-tools"
        rm -rf "$sdk/cmdline-tools/latest"
        mv "$tmp/cmdline-tools" "$sdk/cmdline-tools/latest"
        rm -rf "$tmp"
    fi
    export ANDROID_HOME="$sdk"
    echo "==> accepting Android SDK licenses"
    yes 2>/dev/null | "$sm" --sdk_root="$sdk" --licenses >/dev/null || true

    # NDK: newest stable side-by-side NDK (busybox needs r27+), unless MV_NDK_PACKAGE pins one.
    local ndk_pkg="${MV_NDK_PACKAGE:-}"
    if [[ -z "$ndk_pkg" ]]; then
        ndk_pkg=$("$sm" --sdk_root="$sdk" --list 2>/dev/null \
            | sed -n 's/^ *\(ndk;[0-9][0-9.]*\) .*/\1/p' | sort -u -t';' -k2,2V | tail -n 1)
    fi
    [[ -n "$ndk_pkg" ]] || { echo "could not find an NDK package in sdkmanager --list" >&2; exit 1; }
    echo "==> SDK packages: ${MV_ANDROID_PLATFORM}, ${MV_BUILD_TOOLS}, ${ndk_pkg}"
    "$sm" --sdk_root="$sdk" --install "platform-tools" "$MV_ANDROID_PLATFORM" "$MV_BUILD_TOOLS" "$ndk_pkg"

    # Gradle reads the SDK from local.properties when ANDROID_HOME is not set in the shell.
    if ! grep -qs '^sdk.dir=' local.properties; then
        echo "sdk.dir=$sdk" >> local.properties
        echo "    wrote sdk.dir to local.properties"
    fi
    if [[ -z "${ANDROID_NDK_HOME:-}" ]]; then
        export ANDROID_NDK_HOME="$sdk/ndk/${ndk_pkg#ndk;}"
    fi
}

prepare_gradle() {
    echo "==> Gradle (wrapper)"
    chmod +x ./gradlew
    ./gradlew --no-daemon --version
}

prepare_boringssl() {
    echo "==> BoringSSL ${MV_BORINGSSL_VERSION} for the curl applet"
    fetch_boringssl arm64-v8a
}

prepare_env() {
    host_os_arch
    prepare_host_tools
    prepare_submodules
    prepare_jdk
    prepare_go
    prepare_android_sdk
    prepare_gradle
    prepare_boringssl
    echo
    echo "Environment ready. Toolchains downloaded here live in .toolchain/ and are picked up"
    echo "by ./build.sh automatically. Next: ./build.sh"
    if [[ -n "${ANDROID_NDK_HOME:-}" ]]; then echo "NDK: $ANDROID_NDK_HOME"; fi
}

# An APK is also a module zip (rename .apk -> .zip), so it must carry the installer
# files at its root and the executables for its ABI(s). Fail the build otherwise.
verify_flashable() {
    local f="$1" abis need lib abi list
    command -v unzip >/dev/null 2>&1 || { echo "    (unzip missing, skipped zip-layout check)"; return; }
    list=$(unzip -l "$f")
    for need in META-INF/com/google/android/update-binary META-INF/com/google/android/updater-script \
                customize.sh module.prop service.sh uninstall.sh action.sh \
                bin/geoip.dat bin/geosite.dat AndroidManifest.xml; do
        grep -q " ${need}\$" <<<"$list" || { echo "!! $f is missing ${need}" >&2; exit 1; }
    done
    case "$f" in
        *arm64-v8a*)   abis="arm64-v8a" ;;
        *armeabi-v7a*) abis="armeabi-v7a" ;;
        *x86_64*)      abis="x86_64" ;;
        *-x86.apk)     abis="x86" ;;
        *)             abis="arm64-v8a armeabi-v7a x86_64 x86" ;;
    esac
    for abi in $abis; do
        for lib in libxray.so libxhuskydg_helper.so libbusybox.so libbpf2socks.so; do
            grep -q " lib/${abi}/${lib}\$" <<<"$list" || { echo "!! $f is missing lib/${abi}/${lib}" >&2; exit 1; }
        done
        # the xray in the APK must be the one whose digest this ABI's helper has compiled in
        local want got
        want=$(xray_sha256 "$abi")
        got=$(unzip -p "$f" "lib/${abi}/libxray.so" | sha256sum | cut -d' ' -f1)
        [[ "$got" == "$want" ]] || { echo "!! $f: lib/${abi}/libxray.so (sha256 $got) is not the xray the helper expects ($want)" >&2; exit 1; }
    done
}

build_apk() {
    local a f name
    for a in arm64-v8a armeabi-v7a x86_64 x86; do
        build_xray "$a"; build_helper "$a"; build_bpf2socks "$a"; build_busybox "$a"; stage_jnilibs "$a"
    done
    echo "==> ${GRADLE_CMD} assembleRelease"
    rm -f app/build/outputs/apk/release/*.apk
    "$GRADLE_CMD" --no-daemon assembleRelease
    for f in app/build/outputs/apk/release/*.apk; do
        [[ -e "$f" ]] || { echo "gradle produced no APK" >&2; exit 1; }
        name=$(basename "$f" .apk); name=${name#app-}; name=${name%-release}
        cp -f "$f" "$OUT/${MODID}-${VERSION}-${name}.apk"
        verify_flashable "$OUT/${MODID}-${VERSION}-${name}.apk"
        echo "    $OUT/${MODID}-${VERSION}-${name}.apk ($(du -h "$f" | cut -f1))"
    done
}

FORCE_UPDATE_XRAY=0
FORCE_UPDATE_HELPER=0
FORCE_UPDATE_BUSYBOX=0
PREPARE=0
# xtables lock file netd uses (compiled into the service daemon); differs per ROM.
MV_XTABLES_LOCK="${MV_XTABLES_LOCK:-/system/etc/xtables.lock}"
# BoringSSL release (vvb2060 prefab AAR on Maven Central) linked into the curl applet.
MV_BORINGSSL_VERSION="${MV_BORINGSSL_VERSION:-20251124}"

for a in "$@"; do
    case "$a" in
        --update-xray)     FORCE_UPDATE_XRAY=1 ;;
        --update-helper)   FORCE_UPDATE_HELPER=1 ;;
        --update-busybox)  FORCE_UPDATE_BUSYBOX=1 ;;
        --prepare)         PREPARE=1 ;;
        *) echo "usage: $0 [--prepare] [--update-xray] [--update-helper] [--update-busybox]" >&2; exit 2 ;;
    esac
done

if [[ "$PREPARE" == "1" ]]; then
    prepare_env
    exit 0
fi

# Fail fast (before downloads / NDK builds) if the APK toolchain is missing.
check_apk_tools

# Drop stale outputs, including zips left over from older versions of this script.
rm -f "$OUT"/*.apk "$OUT"/*.zip

build_apk

echo
echo "Built into $OUT/:"
ls -la "$OUT"
echo
echo "Each .apk is also a module zip: rename it to .zip to flash it (installs the module, then the app)."
echo "Reminder: point update.json's zipUrl at the universal build unless you"
echo "publish per-arch update manifests — the module manager cannot pick."