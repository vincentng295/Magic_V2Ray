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
#
# Needs JDK 17, Gradle 8.11.1+, curl + unzip (BoringSSL download), Go (version from core/xray-core/go.mod) and an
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
# else ./android-ndk-r23b. Override the netd xtables lock with MV_XTABLES_LOCK.
#
set -euo pipefail

cd "$(dirname "$0")"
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

xray_src_hash() {
    {
        find core/xray-core -type f \( -name '*.go' -o -name 'go.mod' -o -name 'go.sum' \) \
            -not -path '*/.git/*' -print0 | sort -z | xargs -0 sha256sum
        go version
        echo "ldflag=${PAGE_LDFLAG}"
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
        arm64-v8a)   goarch=arm64; triple="aarch64-linux-android31" ;;
        armeabi-v7a) goarch=arm;   triple="armv7a-linux-androideabi31" ;;
        x86_64)      goarch=amd64; triple="x86_64-linux-android31" ;;
        x86)         goarch=386;   triple="i686-linux-android31" ;;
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
            -not -path 'native/curl/*' -not -path 'native/busybox*' -not -path 'native/.build-busybox/*' -print0 | sort -z | xargs -0 sha256sum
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

# BusyBox for the non-root app (its applets are symlinked into files/module/bin at runtime, NonRootEnv),
# built static with ndk-build from native/busybox (topjohnwu/ndk-busybox, GPLv2); native/busybox-jni holds the
# build files and the libselinux / pcre2 submodules. Needs NDK r27+ (16 KB pages). Cached like the helper.
busybox_src_hash() {
    {
        find native/busybox native/busybox-jni -type f \( -name '*.c' -o -name '*.h' -o -name '*.S' -o -name '*.mk' \) \
            -not -path '*/.git/*' -print0 | sort -z | xargs -0 sha256sum
        cat "$(find_ndk)/source.properties"
    } | sha256sum | cut -d' ' -f1
}

build_busybox() {
    local arch="$1" root="$PWD"
    local dest="module/bin/${arch}"
    local vfile="${dest}/busybox.version"
    local ndk hash; ndk=$(find_ndk); hash=$(busybox_src_hash)
    if [[ "$FORCE_UPDATE_BUSYBOX" != "1" && -x "${dest}/busybox" && -f "$vfile" && "$(cat "$vfile")" == "$hash" ]]; then
        echo "==> ${dest}/busybox is up to date, skipping build"
        return
    fi
    local rev; rev=$(sed -n 's/^Pkg.Revision *= *\([0-9]*\).*/\1/p' "$ndk/source.properties")
    (( ${rev:-0} >= 27 )) || { echo "busybox needs NDK r27+ (found r${rev:-?} at $ndk)" >&2; exit 1; }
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
    need "module/bin/${arch}/xray" "module/bin/${arch}/xhuskydg_helper" "module/bin/${arch}/busybox"
    mkdir -p "$dst"
    install -m 0755 "module/bin/${arch}/xray"             "$dst/libxray.so"
    install -m 0755 "module/bin/${arch}/xhuskydg_helper"  "$dst/libxhuskydg_helper.so"
    install -m 0755 "module/bin/${arch}/busybox"          "$dst/libbusybox.so"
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

    if [[ -x ./gradlew ]]; then
        GRADLE_CMD="./gradlew"
    elif command -v gradle >/dev/null 2>&1; then
        GRADLE_CMD="gradle"
        read -r gmaj gmin < <(gradle --version 2>/dev/null | sed -n 's/^Gradle \([0-9]*\)\.\([0-9]*\).*/\1 \2/p' | head -n 1)
        if [[ -z "${gmaj:-}" ]] || (( gmaj < 8 || (gmaj == 8 && gmin < 11) )); then
            problems+=("Gradle ${gmaj:-?}.${gmin:-?} is too old; the Android Gradle Plugin here needs Gradle 8.11.1+ (8.11.1 recommended).
      Install a newer one, e.g.: curl -s https://get.sdkman.io | bash && sdk install gradle 8.11.1
      (distro packages such as apt's gradle are usually too old)")
        fi
    else
        problems+=("Gradle is not installed. Install Gradle 8.11.1 (needs JDK 17):
      SDKMAN (Linux/macOS):  curl -s https://get.sdkman.io | bash && sdk install gradle 8.11.1
      Homebrew:              brew install gradle
      Manual:                https://gradle.org/install/   (apt's gradle package is too old)
      Then re-run ./build.sh. (Optional: 'gradle wrapper --gradle-version 8.11.1' once, to get ./gradlew.)")
    fi

    if [[ -z "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}" ]] && ! grep -qs '^sdk.dir=' local.properties; then
        problems+=("Android SDK not found. Set ANDROID_HOME (or sdk.dir in local.properties) to an SDK that has
      platform android-36 and build-tools:
      sdkmanager \"platforms;android-36\" \"build-tools;36.0.0\"
      (the SDK comes with Android Studio, or as the standalone command-line tools:
       https://developer.android.com/studio#command-tools)")
    fi

    if (( ${#problems[@]} )); then
        echo "Cannot build the APK:" >&2
        local p
        for p in "${problems[@]}"; do echo "  - $p" >&2; done
        exit 1
    fi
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
        for lib in libxray.so libxhuskydg_helper.so libbusybox.so; do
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
        build_xray "$a"; build_helper "$a"; build_busybox "$a"; stage_jnilibs "$a"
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
# xtables lock file netd uses (compiled into the service daemon); differs per ROM.
MV_XTABLES_LOCK="${MV_XTABLES_LOCK:-/system/etc/xtables.lock}"
# BoringSSL release (vvb2060 prefab AAR on Maven Central) linked into the curl applet.
MV_BORINGSSL_VERSION="${MV_BORINGSSL_VERSION:-20251124}"

for a in "$@"; do
    case "$a" in
        --update-xray)     FORCE_UPDATE_XRAY=1 ;;
        --update-helper)   FORCE_UPDATE_HELPER=1 ;;
        --update-busybox)  FORCE_UPDATE_BUSYBOX=1 ;;
        *) echo "usage: $0 [--update-xray] [--update-helper] [--update-busybox]" >&2; exit 2 ;;
    esac
done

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