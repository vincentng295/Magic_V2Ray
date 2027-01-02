# Magic V2Ray — Development Guide

---

## 1. What the project is

Magic V2Ray is a transparent proxy manager for Android built around [Xray-core](https://github.com/XTLS/Xray-core). It ships as **one APK** that is also a **flashable root module** (rename `.apk` → `.zip`).

| | Root mode | Non-root mode |
|---|---|---|
| Capture traffic | Netfilter (iptables/ip6tables `mangle`/`nat`/`filter`) + policy routing + a TUN device `xraytun0` | Android `VpnService` |
| Engine owner | A native daemon (`xhuskydg_helper service`) started at boot by the module | `MagicVpnService` inside the app |
| Per-app bypass | uid-based iptables chain `XRAY_EXCLUDE_APP` | `VpnService.addDisallowedApplication` |
| Hotspot / tethering | `PREROUTING` interception, native | Optional, via Shizuku (`HotspotService`) |
| Survives low-memory kill | Yes (daemon is root, `oom_score_adj` protected) | Foreground VPN service |
| State/config dir | `/data/adb/magic_v2ray` | `<app files>/data` |

The UI is an **HTML/JS WebUI** rendered in a WebView (`app/src/main/assets/webroot`). Business logic is split three ways:

1. **WebUI (JavaScript)**: settings, node/profile management, Xray config generation.
2. **App (Java)**: host for the WebView, bridge to root/native, non-root VPN engine, external API, remote WebUI server.
3. **Native (C/C++)**: root service daemon (routing, firewall, Xray lifecycle) and small applets, all inside one binary called `xhuskydg_helper`.

---

## 2. Glossary

| Term | Meaning |
|---|---|
| **MODDIR** | `/data/adb/modules/magic_v2ray` (root). Holds `bin/xray`, `bin/xhuskydg_helper`, `bin/bpf2socks`, geo `.dat` files, `app.apk`. Non-root uses `files/module` in app storage. |
| **DATADIR** | User data: `/data/adb/magic_v2ray` (root) or `files/data` (non-root). Survives module updates. |
| **STUB_DIR** | Runtime state in `/mnt/runtime/magicv2ray` (tmpfs, wiped at reboot and on every service start): `run/` (control pipe, status files) and `logs/`. |
| **xhuskydg_helper** | The single native multi-call binary: `service`, `proxy_control`, `openxtun`, `vpnrun`, `dnsjson`, `tcping`, `obsprobe`, `runas`, `get_randport`, `curl`. |
| **proxy_control** | Client applet that sends a verb (`start`, `stop`, `status`, …) to the service's control FIFO. The WebUI always drives the engine through this. |
| **xraytun0** | TUN device used by the default (`tun`) root engine. |
| **bpf2socks** | eBPF-to-SOCKS bridge (submodule `native/bpf2socks`), installed as `MODDIR/bin/bpf2socks`; used by the experimental root engine of the same name (§6.5). |
| **XRAY UID** | Xray runs as uid `9999` (nobody, gid 0), just below the app range and inside the system-uid range 0-9999 that Doze / Battery Saver exempt. This uid is what makes Xray bypass the tun (there is **no fwmark** since v7.0). Builds before this change used `999909999`; their rules are removed on upgrade. |
| **External session** | A temporary node/settings request from another app or website (`magicv2ray://connect`, see `API.md`). |
| **ksu bridge** | `window.ksu` JS object (`KsuBridge.java`), a KernelSU-WebUI-compatible API implemented by the APK so the same webroot works everywhere. |

---

## 3. High-level architecture

```
                 ┌──────────────────────────── Android app (Java) ───────────────────────────┐
                 │  MainActivity ─ WebView ─ window.ksu (KsuBridge)                           │
 WebUI (JS) ───► │  RootShell (libsu)   VpnController ─► MagicVpnService   ExternalSession/Api │
 settings, nodes │  ModuleInstaller      HttpBridge        RemoteWebServer  HotspotService     │
 config gen      └───────┬───────────────────────┬──────────────────────────────┬────────────┘
                         │ root: sh via su       │ non-root                      │ other apps
                         ▼                       ▼                               ▼
           xhuskydg_helper proxy_control   VpnService.establish()      magicv2ray:// links,
                         │ FIFO                  │ tun fd (SCM_RIGHTS)    intents, ContentProvider
                         ▼                       ▼
           xhuskydg_helper service      xhuskydg_helper vpnrun
           (root daemon, C)                      │
              │ ipt.c / netlink.c                │
              │ iptables + ip rule               │
              ▼                                  ▼
            xray (uid 9999) ◄── config.v3.json ──► Xray-core fork (core/xray-core)
```

**Golden rule:** the WebUI never talks to iptables or Xray directly. It writes files in DATADIR (settings, `config.v3.json`) and then calls `proxy_control <verb>`; the engine (service daemon or `MagicVpnService`) reads those files.

---

## 4. Repository map

```
Magic_V2Ray/
├── app/                              Android app (Gradle module)
│   ├── build.gradle                  compileSdk/targetSdk 37, minSdk 26, applicationId com.huskydg.magicv2ray
│   └── src/main/
│       ├── AndroidManifest.xml       activities, services, receivers, provider
│       ├── aidl/…/IHotspotService.aidl   Binder contract for Shizuku hotspot helper
│       ├── java/com/huskydg/magicv2ray/  (see §7)
│       ├── res/                      native UI for welcome/setup/ADB-pair, strings in en/vi/ru/zh-*
│       └── assets/webroot/           the WebUI (see §8)
├── native/
│   ├── jni/                          helper applets (C++): main.cpp dispatcher, openxtun, vpnrun, dnsjson,
│   │                                 tcping, obsprobe, randport, proxy_control
│   ├── jni/service/                  root service daemon (C), see §6 and service/README.md
│   ├── tests/                        host tests (iptables engine, traffic, subscription, …)
│   ├── curl/ busybox/ busybox-jni/   submodules / vendored builds (curl tool, BusyBox from source)
├── native/bpf2socks/                 submodule: github.com/Asterisk4Magisk/bpf2socks (§6.5)
├── core/xray-core/                   submodule: fork github.com/vincentng295/Xray-core, branch huskydg/xhuskydg
├── module/                           flashable-module payload: module.prop, customize.sh, service.sh, action.sh,
│                                     uninstall.sh, bin/geoip.dat, bin/geosite.dat, META-INF/
├── stub/                             tiny installer zip (action.sh + module.prop) for the KernelSU module catalog
├── docs/                             README.md, API.md, development.md + translations (vi, ru, zh-CN, zh-HK, zh-TW)
├── .github/                          CI workflow, i18n checker, python control-pipe tests
├── build.sh                          release builder (APKs for all ABIs)
├── module.yaml                       KernelSU module-catalog metadata
├── TERM.md                           Terms of Use shown on first launch (versioned)
└── CHANGELOG.md                      release notes of the current version
```

> The `core/xray-core`, `native/bpf2socks`, `native/curl`, `native/busybox`, `native/busybox-jni/{pcre,selinux}` directories are **git submodules**; clone with `--recurse-submodules`.

---

## 5. On-device files

### DATADIR (`/data/adb/magic_v2ray` or app `files/data`)

| File | Written by | Purpose |
|---|---|---|
| `settings.base64` | WebUI | All settings (Traffic/Network/DNS/routing/…) |
| `profiles.base64` | WebUI | Saved nodes, categories, subscriptions |
| `active_config.txt` | WebUI | Currently selected node |
| `config.v3.json` | WebUI | **Generated Xray config** that the engine runs (v2 → v3 migration strips `sockopt.mark`) |
| `config.base.json` | external session | Backup of the config while an external session is active; restored at boot by `module/service.sh` |
| `hosts` | WebUI | Custom Hosts in real `/etc/hosts` syntax |
| `excludelist.txt` | WebUI | Exclude-apps list (one package per line) |
| `bypassIface.txt`, `ip_hunt.list` | WebUI | Interface bypass list / mobile IP hunter |
| `location_assets/` | WebUI / API | User-managed `geoip.dat`, `geosite.dat`, extra `.dat` (`XRAY_LOCATION_ASSET`) |
| `pending_sublist.txt`, `autocheck_sublist.txt` | service `subupdate.c` / WebUI | Hourly subscription auto-update hand-off |
| `traffic_ctl`, `traffic_off`, `enabled` | service | Device block/limit rules, counting switch, "xray was running" flag |
| `xray.log`, `service.log`, `proxy_control.log` | service | Logs (Xray output is also kept in an in-RAM ring buffer) |

### STUB_DIR (`/mnt/runtime/magicv2ray`, tmpfs)

`run/control.pipe` (command FIFO), `run/time_res`, `run/addr_info`, `run/traffic`, `run/latency.hb`, `run/override/` (external-session overrides), `logs/` (log pipes).

---

## 6. Native layer

### 6.1 `xhuskydg_helper` applets (`native/jni/main.cpp` dispatches)

| Applet | Source | Used for |
|---|---|---|
| `service -m <MODDIR> [-f]` | `jni/service/*` | Root daemon (boot sequencer, control loop, monitors) |
| `proxy_control <verb>` | `proxy_control.cpp` | Client of the control FIFO; same contract in non-root via `VpnController` |
| `openxtun [--uid N --gid N] <tun> <cmd…>` | `openxtun.cpp` | Create tun, drop to the Xray uid keeping capabilities, exec Xray with `XRAY_TUN_FD` |
| `vpnrun <abstract-socket> <cmd…>` | `vpnrun.cpp` | Non-root: receive VpnService tun fd over `SCM_RIGHTS`, exec Xray |
| `dnsjson <domain> [dns]` | `dnsjson.cpp` | Resolve a domain (A+AAAA) as JSON; resolves a domain for the node probes and TCPing |
| `tcping`, `obsprobe` | `tcping.cpp`, `obsprobe.cpp` | Node TCPing, Xray observatory "real delay" probe |
| `runas [--uid N] <cmd>` | `main.cpp` | Run a command as the Xray uid so probes reach the real network |
| `get_randport` | `randport.cpp` | Pick a free loopback `A:B` pair |
| `curl …` | `native/curl` | Full curl (BoringSSL); also invocable through a `curl` symlink |

**Integrity:** `build.sh` hashes `module/bin/<arch>/xray` and compiles the SHA-256 into the helper (`-DMV_XRAY_SHA256`). `service`, `openxtun` and `vpnrun` refuse to exec any Xray with a different digest (`xray_verify.c`).

### 6.2 Root service daemon (`native/jni/service/`)

One static-ish binary replaces the former `service.sh` + `iptables`/`ip`/busybox/curl calls. Full detail: [`native/jni/service/README.md`](../native/jni/service/README.md).

| File | Responsibility |
|---|---|
| `service_main.c` | Boot sequencer, runtime-dir prep, `stop_svc`/`service --stop`, live upgrade |
| `control.c` | FIFO command loop (`REQ <reply-fifo> <verb>` protocol, queue + executor thread) |
| `xray.c`, `xraylog.c`, `proc_track.c`, `privdrop.h`, `xray_verify.c` | Start/stop/reload Xray, tun creation, uid/gid drop with ambient caps, in-RAM log ring buffer, child reaping, binary verification |
| `routing.c`, `iface.c`, `ula.c`, `iphunt.c` | Policy routing + firewall rules (`XRAY_MARK` etc.), upstream-interface pinning (uid rule), IPv6 ULA decoy, mobile IP hunter |
| `ipt.c/.h`, `netlink.c/.h` | Native xtables engine (talks `IPT_SO_*` sockopts, one atomic replace per table) and netlink (`ip rule/route/addr/link/monitor`) |
| `exclude.c` | Exclude Apps chain `XRAY_EXCLUDE_APP`, inotify apps monitor, uid of the app itself |
| `traffic.c` | Traffic Monitor + device control (chains `MV2R_HS_UP`, `MV2R_HS_DN`, `MV2R_TRAFFIC_CTL`) |
| `latency.c`, `subupdate.c`, `dnsrefresh.c`, `webui.c` | Latency monitor, hourly subscription update, pre-start DNS pin refresh, remote WebUI supervisor |
| `paths.h`, `common.h`, `service.h` | **Paths, constants (`MV_XRAY_UID`), cross-module API**; read these first |

**Control verbs:** `start stop restart reload status reapply start_monitor stop_monitor start_monitor_latency stop_monitor_latency latency_heartbeat reset_mobile_network traffic_poll traffic_readonly traffic_reset traffic_stop` (+ `traffic_block|unblock|limit|limit_all|reset_mac`, `log_read N`, `log_flush`). `status` prints `running` (0) / `stopped` (1) / `crashed` (2).

**Requirements:** kernel must expose the legacy xtables sockopt interface (`ip_tables`/`ip6_tables`); nft-only kernels are unsupported. The `xtables.lock` path can be overridden with `MV_XTABLES_LOCK`.

### 6.3 Root-mode packet path (mark → policy route → `xraytun0`)

This section describes the default `tun` engine (for `bpf2socks`, see §6.5). Root mode does **not** use TPROXY or REDIRECT. Every packet that should be proxied is **marked** in `mangle`, a policy-routing rule sends marked packets to routing table 100, whose default route is the TUN device `xraytun0`. Xray reads the TUN (`tun-in`), applies its own routing and dials out. Xray's own sockets are exempted by **uid**, not by mark.

```
  local app socket (uid N)                 hotspot / tethered client
          │                                          │
   mangle OUTPUT                              mangle PREROUTING
   └─► XRAY_MARK                              └─► HOTSPOT_PREROUTING   (only when "Allow tethering" is on)
        1. jump XRAY_EXCLUDE_APP  (excluded uids: ACCEPT → never marked)
        2. uid 9999 (xray)   RETURN      ← the ONLY thing that lets xray bypass the tun
        3. -o <bypass iface>      RETURN
        4. DNS (tcp/udp :53, dst ≠ loopback) → MARK, RETURN     (DNS capture)
        5. dst in LAN-bypass list RETURN
        6. uid 1001 (radio)       RETURN
        7. networkMode 1/2: skip or restrict by mobile interfaces
        8. uid 0-max              → MARK PROXY_MARK (bit 30, 0x40000000)
          │                                          │ -i != xraytun0, proto tcp/udp/icmp → MARK
          ▼                                          ▼
   ip rule pref 1010: fwmark 0x40000000/0x40000000 → table 100
   table 100: default dev xraytun0  (+ blackhole route, metric 4000, so marked packets are dropped, not leaked, while the tun is down)
          ▼
      xraytun0  ──►  Xray tun-in  ──►  routing / DNS / outbounds  ──►  socket owned by uid 9999
                                                                          │
                                           (optional) ip rule pref 1000: uidrange 9999 → upstream interface table
                                                                          ▼
                                                                  physical network (wlan0 / rmnet*)
```

Important points:

* **`PROXY_MARK` is a single dedicated bit (bit 30).** It is set with `--set-xmark BIT/BIT` and matched with `fwmark BIT/BIT`, so netd's own mark bits (netId, "explicitly selected", permission bits) survive. Do not replace it with a plain `mark 1`: apps that bind to a `Network` (GMS, Play Store) break.
* **No fwmark 255 any more** (removed in v7.0). The old `sockopt.mark = 255` is stripped from configs (`config.v2.json` → `config.v3.json`); leftover marks in a Professional-mode config are reported and removed on save.
* **Xray bypass = uid `9999`.** A VPN's `uidrange` rule (`tun0`, Tailscale, …) spans the whole user and therefore covers 9999, so Xray's sockets would be looped into it unless the pref `1000` uid rule (below) is always installed; it sits before every VPN rule. `runas` runs node probes under the same uid.
* **Auto** (`upstreamIface = auto`, the default; the old `auto_workaround` value means the same): the daemon asks `GetRealInterface` (app_process) for the physical interface and **always** installs the pref `1000` uid rule to it (`from all uidrange 9999 lookup <iface table>`, v4 + v6). A named interface pins the same rule to that interface instead (falling back to Auto while it is not up). This also covers custom ROMs that don't set up netd's default-network rule correctly (`fwmark 0x0/0xffff iif lo`).
  * `GetRealInterface` skips VPN, restricted and non-INTERNET networks, then scores: validated > active > Ethernet > Wi-Fi > cellular. It prints the interface name, or an empty line.
  * `iface.c` calls it outside `g_lock` and caches the answer: refreshed on route/rule events and `reapply`; on idle ticks after 60 s (5 s while empty). A pinned interface runs it only when netd offers no network.
  * If the cached interface has no default route (or Java fails), `fallback_upstream()` picks one from netd's tables.
* **Backup rule** (all upstream modes): `uidrange 9999 lookup <iface>` at pref `31500`, between netd's default rule (31000) and `unreachable` (32000). The interface is the default network, else the last Java answer, else netd's tables; with none the previous rule stays. Removed on service shutdown.
* **Other ip rules** (pref): `1000` uid→upstream table (always, while a physical network exists), `1010` fwmark → table 100, `5000` `iif lo` goto `6000`, `5010` `iif xraytun0` lookup main (suppress prefix length 0), `5020` `iif xraytun0` goto `6000`, `5025` bypass destinations → main, `5030` LAN source ranges → table 100 (tethering), `6000` no-op landing point. IPv6 mirrors the same prefs when enabled; otherwise IPv6 is made unreachable/dropped.
* **Hotspot / tethering:** `HOTSPOT_PREROUTING` marks forwarded traffic that did not come from `xraytun0` (TCP/UDP/ICMP for v4); `5030` rules route tethered LAN sources to table 100; a `nat PREROUTING` rule DNATs tethered DNS (port 53) to `1.1.1.1` so it enters the tun and is hijacked by Xray; TCP MSS is clamped on `-o xraytun0`.
* **Filter table:** `FORWARD` accepts anything entering/leaving the tun; `OUTPUT` REJECTs (tcp-reset) apps with uid ≥ `HIDE_UID_LO` (except Xray and the app itself) from reaching the proxy inbound `127.17.1.3:808` and the plain pool `127.18.0.0/16:80`; `XRAY_EXCLUDE_TUN` drops excluded uids bound to `xraytun0` (`SO_BINDTODEVICE` leak).
* **Hold/release:** `XRAY_HOLD` / `XRAY_HOLD_OUT` rules reject traffic during restarts (fail-closed). `root_direct_window()` temporarily lets uid 0 bypass the blackhole so `dnsjson` can resolve outbound domains while the tun is down.
* **Tun addressing:** `198.18.0.1/16`, plus (IPv6) `fdfe:dcba:9876::1/64` and `2001:db8:7872:6179::1/64`; MTU from setting `mtu` (default 1350). The tun is created by the service (`TUNSETIFF`), the fd passed to Xray as `XRAY_TUN_FD`.
* **FakeDNS IPv6 pool** must not be `fc00::/7` (Chromium treats ULA as private → local-network-access prompt); the project uses `2001:2::/48`.
* **Non-root equivalent:** `VpnService` captures everything, the app is excluded from the VPN so Xray's sockets never enter the tunnel (no uid or mark trick needed).

### 6.4 Xray-core fork (`core/xray-core`)

* **Repo / branch:** [`vincentng295/Xray-core`](https://github.com/vincentng295/Xray-core), branch `huskydg/xhuskydg` (tracked in `.gitmodules`).
* **Pinned base:** upstream **v26.11.9** (commit `676eaf66`). The fork carries **5 small commits** on top. Everything else is stock Xray.
* The helper only runs the Xray it was built with: its SHA-256 is compiled into `xhuskydg_helper` (see §6.1), so bumping the submodule always rebuilds the helper.

| Commit | Change | Files | Why |
|---|---|---|---|
| `b90d0b4c` | **Allow VLESS and Trojan without transport security.** Comments out `requiresTransportSecurity(...)` checks in `validateOutboundTransportSecurity` | `infra/conf/xray.go` | Upstream rejects plaintext VLESS/Trojan to public addresses; Magic V2Ray allows it (UI shows warnings) |
| `197a07e5` | **Android UID-based process finder.** Registers `RegisterAndroidProcessFinder(findProcessByUID)`; for routing `process` rules it returns the socket **owner UID as the process name** (`"10123"`), `"-1"` when a local socket is not found; `self/` still works. Reads `/proc/net/{tcp,tcp6,udp,udp6}` (IPv4 also looked up as `::ffff:a.b.c.d`; unconnected UDP matches wildcard bind); 3 s / 4096-entry cache; tethered (non-local) sources return `ErrNotLocal` | `common/net/find_process_android_uid.go`, `common/net/find_uid_procnet.go` | Android has no per-app `/proc/<pid>`; WebUI converts package names to UIDs when building rules |
| `db05c1cc` | **Non-root lookup through the app** (`getConnectionOwnerUid`) and **original-target matching.** If env `MV_UID_SOCK` is set, Xray asks the app over an abstract unix socket (`tcp\|udp SRC SPORT DST DPORT` → UID / `err …`); `ProcessNameMatcher` now uses the connection's *original* IP:port (before sniffing replaced it with a domain) | `common/net/find_uid_app.go`, `common/net/find_process_android_uid.go`, `app/router/condition.go` | Non-root Xray cannot read `/proc/net` (SELinux); the VPN app can call `getConnectionOwnerUid` (needs the full 5-tuple). Server side: `UidLookupServer.java` |
| `114340b5` | **DNS: route lookups by purpose.** New optional `purpose` list on a DNS server: `routing` (resolving for routing rules), `outbound` (resolving an address an outbound will dial), `hijack` (answering captured port-53 traffic). Empty = all purposes. A server dedicated to a purpose and without domain rules is picked ahead of domain matching; FakeDNS may not serve `outbound`. Call sites (`proxy/dns`, `proxy/wireguard`, `transport/internet/dialer`, routing DNS context) now state their purpose | `app/dns/*`, `features/dns/client.go`, `features/routing/dns/context.go`, `infra/conf/dns.go`, `proxy/dns/dns.go`, `proxy/wireguard/client.go`, `transport/internet/dialer.go` | Lets the WebUI send outbound-domain lookups (`dnsOutboundDomain`) to different servers than hijacked app DNS |
| `64d6cf8d` | **Observatory: probe twice on one keep-alive connection.** `probe()` sends the probe URL 2× through the same `http.Transport` (body drained so the connection is reused) and reports the faster one | `app/observatory/observer.go` | Same measurement as v2rayNG's `measureInstDelay`: the second request skips the TCP/proxy/TLS handshakes, so "Check HTTP" and `leastPing` report the real round trip instead of 2–3× it |
| `66a60dcc` | **Dynamic `localdns` via `MV_DNS_SYSTEM_FD`.** When `MV_DNS_SYSTEM_FD` is set, `localdns` / `dns-gateway.local` queries the host over that Unix stream socket (`get <seq>` → `<seq> <ip1,ip2,...>`) and performs UDP port-53 resolution directly against those IPs | `app/dns/nameserver_localdns.go`, `app/dns/nameserver.go`, `app/dns/dns.go`, `transport/internet/udp/dispatcher.go` | Replaces static `localdns` pinning in `dns.hosts` so network/DNS changes take effect without rewriting config or restarting Xray. Root: `sysdns.c` ↔ `SystemDnsMain`; non-root: `SystemDnsServer` via `vpnrun` |
| _pending_ | **DNS64 + NAT64 on `64:ff9b:1::/96`.** `queryStrategy` `Use/ForceIP+DNS64` and `Use/ForceIPv6+DNS64` synthesize AAAA from A when a name has no AAAA; `Use/ForceIPv4+DNS64` synthesizes every AAAA. Global strategy only. The dispatcher turns such destinations back into IPv4 before sniffing and routing (`OriginalTarget` is kept for `process` rules); the dialer does the same. Loopback, `0.0.0.0/8`, multicast and broadcast are never translated. Apps only reach these addresses with IPv6 enabled | `app/dns/dns64.go`, `app/dns/dns.go`, `app/dns/config.proto`, `common/net/nat64/`, `app/dispatcher/nat64.go`, `app/dispatcher/default.go`, `transport/internet/dialer.go`, `infra/conf/dns.go`, `infra/conf/fakedns.go` | IPv6 answers for IPv4-only names without a NAT64 gateway in the network |
| _pending_ | **Built-in dynamic host `gateway.magicv2ray.huskydg.internal`.** Resolves to the device's own addresses at query time (not loopback, link-local, wildcard, multicast, or `lo`/`xraytun*`/`tun*`; same set as the WebUI's `gateway.local`). A `hosts` entry with the same name wins. Addresses come from `net.Interfaces`; when that fails (Android 11+ denies `RTM_GETLINK` to apps) from `RTM_GETADDR` + `SIOCGIFNAME`/`SIOCGIFFLAGS` ioctls. IPv4 listed first, cached 1 s | `app/dns/dns.go`, `app/dns/hosts_gateway.go`, `app/dns/gateway_addrs.go`, `app/dns/gateway_addrs_linux.go`, `app/dns/gateway_addrs_other.go` | Replaces pinning the device addresses in `dns.hosts`: a hotspot client or app can use one fixed name that stays correct after a network change, with no config rewrite and no restart. No dependency on `MV_DNS_SYSTEM_FD` |

**Updating the fork:** rebase the 5 commits onto the new upstream tag, `go test ./app/dns/... ./infra/conf/...`, push `huskydg/xhuskydg`, bump the submodule pointer, rebuild with `./build.sh --update-xray`. Keep this table in sync.

### 6.4b Root engine `tproxy` (experimental)

Selected with **Root engine = TPROXY** (`rootEngine = "tproxy"`); root mode only. No TUN device: the kernel's `xt_TPROXY` hands marked packets to Xray's `dokodemo-door` inbound (tag `tun-in`, port `TPROXY_PORT` = 810, `sockopt.tproxy = "tproxy"`), so every routing / DNS rule keeps working unchanged. Implemented in `tproxy.c`:

* **Local traffic** is filtered in `mangle/OUTPUT` (`XRAY_TP_OUT`): Xray itself (uid `9999`, plus the unique gid `MV_XRAY_BPF_GID` as a fallback on kernels < 4.3 without ambient capabilities), Exclude Apps, bypass interfaces, `networkMode`, radio (1001), clatd, IPsec/VoWiFi and the device's own addresses return unmarked; the rest is marked `PROXY_MARK`.
* **Marked packets** match `ip rule pref 990 fwmark ... lookup 100` (`local default dev lo`) and re-enter `mangle/PREROUTING` (`XRAY_TP_PRE`) on `lo`, where `TPROXY` delivers them to the listener. Pref `990`/`995` stay ahead of the uid → upstream rule at pref `1000`.
* **Hotspot clients** (`allowTether`) are intercepted only on detected AP/USB/BT-PAN interfaces, with a connected-subnet reply table (106). A netlink monitor keeps `XRAY_TP_LOCAL`, the hotspot hooks and the reply routes in sync on handovers.
* IPv6 non-DNS traffic is dropped by `XRAY_TP_V6BLK` (and by a routing rule) while IPv6 is off.

### 6.5 Root engine `bpf2socks` (experimental)

Selected with **Root engine** in the WebUI (`rootEngine`, default `tun`); root mode only. eBPF hooks redirect app sockets to the `bpf2socks` bridge, which forwards TCP/UDP to an Xray SOCKS inbound. There is no TUN device, `PROXY_MARK` or table 100. **ICMP is not carried**; echo requests are answered on the device (see **Fake ICMP echo** below).

```
app socket ─► cgroup eBPF ─► bpf2socks bridge (:65532) ─► SOCKS5 127.17.1.3:809 (tag tun-in) ─► Xray outbounds
hotspot client ─► tc ingress/egress ─► bpf2socks bridge ─► (same)
```

**Engine selection.** `helper.js` writes `tun-in` as a password-protected SOCKS inbound with the account `__asterisk_flow_v1`; the password is `bpfToken` (32 hex digits). The daemon does not read `rootEngine`: `bpf_config_token()` looks for that account in the active config. A Professional-mode or external-session config without it runs on the TUN. The inbound keeps the tag `tun-in`, so routing and DNS-hijack rules apply unchanged. With IPv6 off, a `::/0 → drop` rule is prepended, because the bridge still hooks IPv6.

| File | Role |
|---|---|
| `service/bpf.c` | Writes `STUB_DIR/run/bpf2socks.json` (mode 0600), runs `--probe`, `--start`, `--stop`; pid in `run/bpf2socks.pid`; pinned objects in `/sys/fs/bpf/magicv2ray` |
| `service/routing.c` (`apply_bpf_rules`) | Builds the bridge policy and the filter rules that keep the loopback inbounds closed to ordinary apps |
| `service/routing.c` (`fake_icmp_apply`, `fake_icmp_clear`) | Fake ICMP echo replies (see below) |
| `service/tether.c` | Hotspot: attaches the pinned tc programs, reply routes, forward guard |
| `service/radvd.c` | Hotspot: advertises the IPv6 decoy to clients while the upstream has no IPv6 |
| `service/xray.c` | Skips tun creation; switching engines does a full stop/start with traffic held |

**Lifecycle.** Xray starts first, then `apply_routing_rules()` starts the bridge (gid `999909999`, `MV_XRAY_BPF_GID`). The bridge is considered up if it is still running after 1.5 s. If it cannot start, Xray is stopped so the status is never a false "running". If it exits later, the daemon only logs it; restart the engine.

**Policy.** UIDs `9999`, `1001` and excluded apps bypass the bridge. uid `0` does not: netd lives there and sends the system DNS and Private DNS (DoT) of every app, so those go through xray like the tun path does. The exclude list is read when the bridge starts, so changes need the bridge to be restarted. Bypass interfaces, LAN CIDRs and `networkMode` are passed as ignored interfaces and CIDRs.

**Private DNS.** Both engines call `dns_nat_apply()` (the bridge skips LAN destinations; the tun path relies on the DNS capture of `XRAY_MARK`, which marks the packet in `mangle` before this `nat` rule rewrites it, and the re-route keeps the mark): `nat/OUTPUT` chain `XRAY_DNS_NAT` DNATs UDP/TCP 53 to a still-bypassed private range (`10/8`, `100.64/10`, `169.254/16`, `172.16/12`, `192.168/16`) to `1.1.1.1`. Not rewritten: uids `9999` and `1001`, the Magic V2Ray app (uid `0`, i.e. netd, is rewritten), Exclude apps, `lo` and the bypass interfaces. The chain is dropped by `clear_routing_rules()`.

**IPv6 token route.** The connect hooks rewrite IPv6 destinations into `fd7a:7374:6572:6973::/64`. `bpf.c` installs `local <prefix> dev lo` when the bridge starts and removes it in `bpf_stop()`, with or without a hotspot. IPv4 needs no route because all of `127.0.0.0/8` is already local.

**Hotspot.** `tether.c` attaches to interfaces matching `ap+`, `swlan+`, `softap+`, `rndis+`, `ncm+`, `usb+`, `bt-pan` and others (see `SELECTORS`), never to an interface holding a default route. It re-checks on link/address changes and every 10 s. Forwarded traffic through an interface without the filters is rejected (fail-closed). Replies use table 105 (rule pref 5027). Untested on most devices.

**Hotspot IPv6 decoy.** With the decoy and tethering on, `radvd.c` gives each hotspot interface `2001:db8:6875:74<ifindex>::1/64` and sends RAs for it while neither the upstream nor Android provides IPv6 (rule pref 985, table 107). Lifetimes 0 withdraw it.

**Fake ICMP echo.** Always on with this engine. The reply is generated by the local kernel: the destination is never contacted, so any address "answers" with a near-zero RTT.

| | Device (`OUTPUT`) | Hotspot client (`PREROUTING`) |
|---|---|---|
| IPv4 | `nat` `XRAY_FAKE_ICMP`: DNAT to `127.0.0.1` | `nat` `XRAY_FAKE_ICMP_HS`: `REDIRECT` |
| IPv6 on | `mangle` `XRAY_FAKE_ICMP`: mark `0x20000000` | `mangle` `XRAY_FAKE_ICMP_HS`: same mark |
| IPv6 off | `filter` `XRAY_FAKE_ICMP`: drop, so the real address is not exposed | not covered by these chains |

* IPv6 marked requests follow `ip -6 rule` pref `900` to table `909999` (fixed), which holds `local default dev lo`. No IPv6 NAT is needed.
* IPv4 cannot use a private table: `icmp_reply()` will not send from an address that is not in the `local` table, so the ping gets no reply. Keep NAT for IPv4.
* `OUTPUT` leaves real: UIDs `9999`, `0`, `1001`, `lo`, the ignored interfaces and the LAN CIDRs. Test from a non-root shell.
* Apps in Exclude Apps are **not** exempted yet; they also get fake replies.
* Only echo requests are matched (ICMP type 8, ICMPv6 type 128), so NDP and ICMP errors are untouched.
* `clear_routing_rules()` and `module/uninstall.sh` remove the chains, rule and table.
* IPv6, hotspot and on-device behaviour are still untested. Detectors can spot fake replies (reply from a blocked host, very low RTT).

**Build and install.** `build.sh` (`build_bpf2socks`) builds the submodule for each ABI (API 26); the APK carries it as `lib/<abi>/libbpf2socks.so`. Both installers must copy it to `MODDIR/bin/bpf2socks`: `ModuleInstaller.install()` (`NATIVE_BINS` **and** a `put` line in the root script) and `module/customize.sh`.

**Troubleshooting.** Check that `MODDIR/bin/bpf2socks` exists and is executable, then read `service.log`. The message "this kernel cannot run it" also appears when the binary is missing. Otherwise switch back to `tun`. Kernel requirements are listed in `native/bpf2socks/README.md` ("Platform requirements and safety").

---

## 7. Java layer (`app/src/main/java/com/huskydg/magicv2ray`)

| Area | Classes |
|---|---|
| **UI host & bridge** | `MainActivity` (WebView, setup/welcome screens, Terms), `KsuBridge` (`window.ksu`: `exec`, `httpRequest`, `listPackages`, ext* and provider* hooks, …), `HttpBridge` (`ksu.httpRequest`/`httpDownload`) |
| **Root plumbing** | `RootShell` (pooled libsu root shells; scripts run from files, not argv), `ModuleInstaller` (checks root, installs the module from the APK payload into MODDIR, copies `app.apk`), `OomGuard`, `AlwaysOn` |
| **Non-root engine** | `MagicVpnService`, `VpnController` (answers `proxy_control` verbs without a shell), `NonRootEnv` (app-private layout mirroring root), `UidLookupServer` (resolves `process` routing rules via `getConnectionOwnerUid`), `CoreTileService`, `ProxyNotifier`, `TrafficMeter` |
| **External API** | `ExternalApi` (info + state events, `API_LEVEL = 5`), `ExternalSession` (connect/disconnect, caller identity, trust), `ExternalNodes`, `ExternalTest` (latency tests), `NodeEndpoint` (server of a node link), `ExternalAssets` (`.dat` override staging), `ExternalAppLog`, `ExternalApiProvider` (ContentProvider), `ExternalControlReceiver`, `ExternalHeadless[Service]`, `ExternalPromptActivity`, `ExternalNodeAccessActivity` |
| **Remote WebUI** | `RemoteWebServer` (plain HTTP/1.1, no libs), `RemoteApi` (typed REST endpoints), `RemoteAuth` (PBKDF2 hash, sessions, CSRF), `RemoteConfig`, `RemoteEngine`/`RemoteRootEngine`, `RemoteWebMain` (root: runs in bare `app_process`), `RemoteWebService`, `RemoteWebSettings`, `RemotePackages`, `RemoteProbes`, `RemoteReflect` |
| **Hotspot without root** | `ShizukuHotspot` (app side), `HotspotService` + `IHotspotService.aidl` (privileged side), `HotspotMain`, `HotspotBinder*`, `AdbBridge/AdbHelper/AdbPair*/AdbPorts` (app's own ADB identity for pairing) |
| **DNS / logs / updates** | `GetRealInterface` (app_process: physical interface for Auto (Workaround)), `DnsRefresh` + `DnsRefreshMain` (re-pin `dns.hosts` before xray starts, replaying metadata the WebUI stored), `LogExporter`, `UpdateChecker` + `UpdateJobService`, `ApkInstaller`, `GeoAssets` |
| **Utilities** | `RunMode` (root vs nonroot pref), `AppPrefs`, `MiniJson` (dependency-free JSON, shared by app and `app_process` daemon), `NetInfo`, `BatteryOpt`, `Terms`, `SystemUi`, `HiddenApi` |

**Proxy-only mode** (`proxy`): non-root without a VPN. `RunMode.isNonRoot()` is also true, so paths and `VpnController` are shared; `MagicVpnService` runs xray as a plain foreground service and `NonRootEnv.toProxyOnly()` turns the tun inbound into SOCKS5 / HTTP on `127.0.0.1:10808` and drops `process` rules. `ksu.mode()` says `nonroot`, `ksu.proxyOnly()` tells them apart.

**Run-mode switch:** `RunMode.get()` → `root` / `nonroot` / `proxy`. The WebUI asks `ksu.mode()`; in non-root mode `KsuBridge` routes `proxy_control` commands to `VpnController.intercept()` instead of a shell.

---

## 8. WebUI (`app/src/main/assets/webroot`)

Plain JS (no bundler), loaded by `index.html` in a fixed order (`native-shim.js` first). **Every user-visible string goes through `i18n.js`.**

| File | Role |
|---|---|
| `index.html` | All tabs: Dashboard, Traffic Settings, Network Settings, Exclude Apps, Access permissions, Routing Settings, Custom Hosts, Xray Log, Network Latency, Traffic Monitor, App Settings, About (+ proxy-info tab) |
| `vars.js` | Paths (`DATADIR`, `CONFIG_JSON`, …), defaults (`advSettings`), `TRAFFIC_SETTING_KEYS` (what "Reset to defaults" restores), LAN CIDR list, DNS strategies |
| `helper.js` | **Config generator**: `convert_uri_to_xray_json()` (node URI → full Xray config), chains (`convert_chain_hops_to_xray_json`), policy groups, routing-rule builders, DNS engine options, hosts parsing, FakeDNS pools |
| `main.js` (~9k lines) | App logic: settings load/save, start/stop/reload flow, profiles/subscriptions/categories, routing tab (drag & drop, process picker, presets), DNS modals, Traffic Monitor, latency, IP hunter, provider sites, deep links, Shizuku sharing |
| `external.js` | External-control UI: `magicv2ray://connect`, overrides, "Access permissions" tab |
| `excludeapps.js` | Exclude Apps tab (draft → commit, writes `excludelist.txt`) |
| `settingsio.js` | Backup & restore by scope (nodes, traffic, network, DNS, routing, hosts, exclude, appearance) |
| `exportlogs.js` | Builds `settings.txt`/`config.txt` for "Export app logs" (UUIDs masked) |
| `appsettings.js`, `theme.js`, `backnav.js`, `bottomnav.js` (bottom navigation bar, `App interface` setting), `updatecheck.js`, `geoassets.js` | App settings, theming, predictive-back, update check, geo database management |
| `remote-shim.js`, `remote-login.*`, `remotewebui.js`, `remote-override.js`, `login.html` | Remote (browser) mode: replaces `window.ksu` by calls to the app's REST API; **no remote shell** |

### Config generation flow

1. User picks a node (URI: `vless://`, `vmess://`, `trojan://`, `ss://`, `socks://`, `freedom://direct`, `chain://…`, `policygroup://…`, …).
2. `main.js` collects settings into `genSettings` and calls `convert_uri_to_xray_json(uri, settings, MV_NONROOT)`.
3. `gateway.local` is a default alias (`DEFAULT_DNS_HOSTS`) of the fork's built-in `gateway.magicv2ray.huskydg.internal`, which Xray resolves to the device's addresses at query time. Only if a user removed that alias does `finalizeConfigDns()` still pin `gateway.local` into `dns.hosts` and store a metadata blob so `DnsRefresh` can redo it natively before the next start. Outbound domains are not pinned: with `dnsSystemResolveOutbound` the outbound DNS servers are just `localdns` (`_buildOutboundDnsServers`), which xray asks live. Only the node probes still pin (their throw-away xray has no `localdns` bridge).
4. Result is written (base64, via `writeFileB64`) to `config.v3.json`.
5. WebUI calls `proxy_control start|reload|restart`.

### The `block` and `drop` outbounds

Both are `freedom` outbounds with a catch-all `firewall` rule; the `blackhole` protocol is deprecated in Xray. They are defined in `helper.js`, `vars.js` (Professional-mode template) and `NonRootEnv.java` (hotspot bridge, `drop` only plus `block`). Keep `delay: 0` (the default holds each blocked connection for 30-90 s) and never set `sockopt.dialerProxy` on them, because Xray then ignores `firewall` and the traffic goes out. User-supplied `blackhole` outbounds are still accepted.

| Tag | `firewall` rule | Behavior |
|---|---|---|
| `block` | `{action: block, delay: 0, logLevel: none, reply: {type: http}}` | Closes the connection and answers with HTTP 403 where possible |
| `drop` | `{action: block, delay: 0, logLevel: none}` | Closes the connection silently: no reply, no log, no delay |

`drop` is a fourth built-in routing target next to `proxy` / `direct` / `block` (`ROUTING_BUILTIN_TAGS` in `helper.js`, `ROUTING_BUILTIN_TAGS_UI` and the rule's outbound picker in `main.js`, string `opt_outbound_drop` in `i18n.js`). All generated "IPv6 off" rules (`::/0`) use `drop`, not `block`.

### Security rules for WebUI code (enforced by CI)

* Never interpolate untrusted values into `execShell(\`…\`)`; use `writeFileB64()` for file contents.
* Do not build event handlers as strings (`escapeAttr` was removed).
* Do not call `curl` from the WebUI; use `ksu.httpRequest` / `httpDownload`.
* No unconditional `allowInsecureTls: true`.
* Every `data-i18n` key must exist in all languages (`node .github/scripts/check-i18n.js`).

---

## 9. Feature notes (where behavior lives)

| Feature | Root implementation | Non-root implementation |
|---|---|---|
| Start/stop/status | `control.c` → `xray.c` | `VpnController` → `MagicVpnService` |
| Root engine `bpf2socks` | `bpf.c`, `tether.c` (§6.5) | not available |
| Exclude apps | `exclude.c` (`XRAY_EXCLUDE_APP`, inotify monitor) | `addDisallowedApplication` |
| LAN bypass | `routing.c` (`LAN_V4/LAN_V6` lists) | `excludeRoute` (Android 13+) |
| IPv6 off | ip6tables drop | leading `::/0 → drop` Xray rule |
| DNS hijack | Xray `dns-out` rule for port 53 from `tun-in` | same config |
| Upstream interface | uid rule (`iface.c`); Auto (Workaround) adds `GetRealInterface` | greyed out |
| Traffic Monitor | `traffic.c` (per-client counters at hotspot interface; block/limit by MAC) | tunnel totals via `TrafficMeter` only |
| `process` routing rules | Xray fork reads `/proc/net/*` and matches the socket's owner **UID** (§6.4) | `UidLookupServer` over abstract socket `MV_UID_SOCK` (`getConnectionOwnerUid`) |
| Subscription auto-update | `subupdate.c` (hourly worker) | `SubUpdateJobService` (hourly job) → `SubUpdater.java`, same files as root |
| Manual node order | WebUI only: long-press a node and drag (`_attachLongPressSort`, `main.js`). The `nodes` array order in `profiles.base64` is the display order; `customOrder` on the category makes subscription reloads and background imports keep it (`_keepNodeOrder`; new nodes go to the end) | same |
| Latency monitor | `latency.c` (HTTP `generate_204` through SOCKS inbound on one kept-alive connection, time to first byte, no TLS) | `LatencyProbe.java` via `ksu.latencyProbe` (same method) |
| Node tests | `tcping`, `obsprobe` run via `runas` as the Xray uid | same applets |
| Remote WebUI | `webui.c` supervises an `app_process` daemon | `RemoteWebService` foreground service |

Other notes:

* **Proxy chains:** `chain://localhost/?hopList=<urlencode(JSON array of node URIs)>`, 2–16 hops.
* **Policy groups:** `policygroup://localhost/?type=<random|roundRobin|leastPing|leastLoad>&members=…` (API level 3).
* **Xray fork changes:** block on VLESS no-TLS/no-encryption and Trojan no-TLS is removed (UI shows warnings); UID-based process lookup (`common/net/find_uid_app.go`).
* **Live upgrade:** from versionCode 176 the app stops the service (`service --stop`), replaces the module and restarts without reboot; older installs stage in `modules_update` and need a reboot.
* **Terms:** nothing runs (root check, module install, engine) until `TERM.md` is accepted; bump its version to re-prompt.

---

## 10. External API (summary)

Full reference: [`API.md`](API.md). Implementation: `ExternalApi.java`, `ExternalSession.java`, `external.js`.

| Level | Adds |
|---|---|
| 1 | Info + state events (`GET_INFO` broadcast, `STATE_CHANGED`, ContentProvider) |
| 2 | Nodes (permission-gated, apps only); `freedom://`, `chain://`, `nodeid://` connect URIs |
| 3 | Unlimited routing rules/hosts, `overridesUri`, custom `.dat` assets, `policygroup://` |
| 4 | Custom outbounds (`overrides.routing.outbounds`), `traffic.dnsOutboundDomain` |
| 5 | Whitelist (`overrides.exclude.listMode`), `overrides.routing.mode` = `append`, provider `testConnection` (real delay) and `testNode` (TCPing of a saved node; of an unsaved link with full node access) |

Rules of thumb: a connect request is only a *request* (the user confirms); the session is temporary and never touches the user's profiles; only `config.v3.json` is swapped (backup in `config.base.json`) so any ending path restores the previous node. Bump `API_LEVEL` whenever apps need something to feature-test.

---

## 11. Build, run, test

### Prerequisites
JDK 17+, Gradle 9.4.1+ (AGP 9.2.1), Android SDK platform `android-37.0`, Android NDK r27+ (BusyBox; r23b fallback is looked up as `./android-ndk-r23b`), Go (version from `core/xray-core/go.mod`), `curl`, `unzip`.

```sh
git clone --recurse-submodules https://github.com/vincentng295/Magic_V2Ray
cd Magic_V2Ray
./build.sh --prepare           # first time only: submodules + missing JDK 17 / Go / SDK+NDK / Gradle into .toolchain/
./build.sh                     # APKs: arm64-v8a, armeabi-v7a, x86_64, x86, universal -> dist/
./build.sh --update-xray       # force-rebuild Xray
./build.sh --update-helper     # force-rebuild xhuskydg_helper
./build.sh --update-busybox
stub/build-stub.sh             # installer stub zip (run AFTER build.sh)
```

* Binaries are cached per arch in `module/bin/<arch>/` with `.version` stamps (hash of sources).
* Signing: `MV_KEYSTORE`, `MV_KEYSTORE_PASSWORD`, `MV_KEY_ALIAS`, `MV_KEY_PASSWORD` (or `MV2R_KEYSTORE.env`, see `MV2R_KEYSTORE.env.example`); otherwise the debug key is used.
* Each APK carries the installer files (`META-INF`, `customize.sh`, …) so it can be flashed renamed to `.zip`.

### Test suites

| What | Command |
|---|---|
| iptables engine (host, ASan) | `gcc -Wno-override-init -fsanitize=address,undefined -o test_ipt native/tests/test_ipt.c native/jni/service/ipt.c -lpthread && ./test_ipt` |
| Other native host tests | `native/tests/run_host_tests.sh` |
| Control-pipe applet vs fake daemon | `python3 -m unittest discover -s .github/tests` |
| Remote WebUI (Java) | `app/src/test/run_remote_tests.sh` (`RemoteWebTest`) |
| i18n completeness | `node .github/scripts/check-i18n.js` |
| Live (root, device) | `native/tests/live_*.c`, `MV_LIVE_SERVICE_TEST=1` |

### CI (`.github/workflows/ci.yml`)
Jobs: shell (dash/shellcheck), native compile + iptables tests, web UI (syntax, i18n, injection guards), python tests, packaging checks (manifest, `updateJson` must be https), then build/upload APKs per ABI and publish release (alpha builds stamp a prerelease version).

---

## 12. How to… (cheat sheet)

| Task | Touch |
|---|---|
| Add a setting | default in `vars.js` (`advSettings`) → control in `index.html` → load/save in `main.js` → use in `helper.js` config generation → strings in `i18n.js` (all languages) → mention in `docs/README.md`/translations; add key to `TRAFFIC_SETTING_KEYS` if it belongs to Traffic tab reset |
| Change generated Xray config | `helper.js` (`convert_uri_to_xray_json` and its `_build*` helpers); network-dependent parts in `main.js` (`finalizeConfigDns`) and `DnsRefresh.java` |
| New `proxy_control` verb | `native/jni/service/control.c`, client `proxy_control.cpp`, non-root `VpnController.java`, whitelist in `main.js` (verb list near line 1306), remote whitelist in `RemoteApi.java`/`remote-shim.js` |
| Change firewall/routing | `routing.c`, `ipt.c`, `netlink.c`; keep chain cleanup in `service_shutdown` and `module/uninstall.sh` in sync |
| Change how Xray starts / sandboxing | `xray.c`, `privdrop.h`, `openxtun.cpp`, `vpnrun.cpp`, `paths.h` |
| Extend the external API | `ExternalApi.java` (bump `API_LEVEL`), `ExternalSession.java`, `external.js`, `docs/API.md` + all translations |
| New language | `i18n.js`, `res/values-<lang>/strings.xml`, `docs/<lang>/README.md` and `API.md` |
| Release | bump `module/module.prop` (`version`, `versionCode`), update `CHANGELOG.md`, tag; CI builds and publishes |

---

## 13. Conventions and gotchas

* **English is the source** for docs; translations mirror it under `docs/<lang_code>/`. API docs stay separate from the README.
* **KernelSU API** is called through `window.ksu`, never `import … from 'kernelsu'`.
* **Root exec safety:** the root bridge runs whatever string the WebUI builds; treat every external string as hostile.
* **Parity:** a change in root mode must be considered for non-root (VpnService) mode and vice versa; options that need iptables are greyed out in non-root.
* **Runtime dir** `/mnt/runtime/magicv2ray` is recreated on every service start; never store persistent state there.
* **Counters survive table commits** in `ipt.c` via `IPT_SO_SET_ADD_COUNTERS`; keep that invariant when touching table replacement.
* **Tethering offload** in hardware bypasses netfilter, so traffic counters can under-report; the `H` interface line exposes it.
* **Log export over the remote WebUI:** `POST /api/logs/export` returns the zip as a browser download, without `app.log`. In root mode `LogExporter.buildForDaemon` runs in the daemon, which has no `Context`.
* **Remote WebUI is deliberately locked down:** auth required, PBKDF2 hash, CSRF, strict CSP, typed endpoints only. Do not add generic exec/file endpoints.
* Fork-specific Xray behavior lives in the `huskydg/xhuskydg` branch; changing `core/xray-core` changes the verified SHA-256 and rebuilds the helper.

---

## 14. Settings reference (`advSettings`)

Stored in `settings.base64` (JSON) and defined in `app/src/main/assets/webroot/vars.js` (`advSettings`); the literal there is the single source of truth for defaults. Some comments in `vars.js` still say `service.sh`: that logic is now the C daemon (`native/jni/service/*`).
**Native** = also read by the root daemon through `settings.c` (`settings_is_true` / `settings_query`); everything else is consumed only while the WebUI generates the Xray config.

### Traffic Settings tab (`TRAFFIC_SETTING_KEYS`, restored by "Reset to defaults")

| Key | Default | Effect |
|---|---|---|
| `loglevel` | `"info"` | Xray `log.loglevel` |
| `sniffing` | `true` | Inbound sniffing on `tun-in` |
| `routeOnly` | `false` | Sniffing `routeOnly`. `process` rules do not depend on it (Xray looks up the owner with the original target) |
| `queryStrategy` | `"UseIPv4"` | Xray `dns.queryStrategy` (`UseIP`/`UseIPv4`/`UseIPv6`/`UseSystem`, plus `UseIP`/`UseIPv4`/`UseIPv6` `+DNS64`, see §6.4); migrated from old `preferIpv6` by `resolveDnsQueryStrategy()` |
| `dnsViaProxy` | `true` | Xray's upstream DNS queries follow the proxy |
| `hijackDns` | `true` | Port-53 traffic from `tun-in`/`socks-test-in` → `dns-out` → Xray DNS module (prevents leaks) |
| `mux`, `mux_connections` | `false`, `8` | `settings.multiplex` on VLESS / VMess outbounds; with Vision only UDP is multiplexed |
| `fragment`, `fragment_packets`, `fragment_length`, `fragment_interval` | `false`, `"tlshello"`, `"50-100"`, `"10-20"` | Freedom fragment |
| `tcpFastOpen` | `false` | `streamSettings.sockopt.tcpFastOpen = true` on every proxy outbound (not `direct`) |
| `mtu` | `1350` | Tun MTU (**Native**; valid 1280–9000) |
| `exposeSocks`, `exposeSocksPort`, `exposeSocksAuth`, `exposeSocksUser`, `exposeSocksPass` | `false`, `10808`, `false`, `""`, `""` | Extra `socks-in` inbound on `0.0.0.0`/`::` for LAN devices (`buildExposedSocksInbounds`) |
| `localDns`, `fakeDnsLocal` | `false`, `false` | Local DNS pinning / FakeDNS (not available on the built-in `freedom://` node) |
| `dnsPreset` | `"auto"` | Built-in DNS server set: `auto` (from the device time zone, `detectCountry` in `helper.js`) / `global` / `chinese` / `russian` / `iranian` / `custom` (`DNS_PRESETS` in `helper.js`). A built-in set replaces `foreignDns`, `directDns`, `directDnsDomains` and `dnsOutboundDomain` at config-generation time only |
| `foreignDns` | `DEFAULT_FOREIGN_DNS` | Comma-separated foreign DNS list (defaults to `LEGACY_DNS`) |
| `directDns`, `directDnsDomains` | `"quic+local://223.5.5.5"`, `DEFAULT_DIRECT_DNS_DOMAINS` | DNS used for direct domains |
| `dnsDisableCache`, `dnsServeStale`, `dnsServeExpiredTTL`, `dnsDisableFallback`, `dnsDisableFallbackIfMatch`, `dnsParallelQuery`, `dnsUseSystemHosts` | `false`, `false`, `0`, `false`, `false`, `false`, `false` | Xray DNS engine options (`buildDnsEngineOptions`) |

### Network Settings tab

| Key | Default | Effect |
|---|---|---|
| `rootEngine`, `bpfToken` | `"tun"`, `""` | Root engine (`tun`/`tproxy`/`bpf2socks`) and the generated bridge token (§6.4b, §6.5) |
| `enableIPv6` | `false` | **Native.** Adds v6 tun address, v6 mark rules; off = v6 unreachable/dropped |
| `enableIPv6ULA` | `false` | **Native.** ULA decoy address on the active interface (`ula.c`), both root engines. The `default` route (metric 9999) goes into that interface's own table, with no extra table or rule. Xray sees it too, so without native IPv6 its IPv6 dials go to the decoy and fail |
| `networkMode` | `0` | **Native.** `0` all networks, `1` Wi-Fi/Ethernet only, `2` mobile only (non-root: re-establishes the tunnel per network; Xray restarts on it and keeps running without routes on unselected networks) |
| `allowTether` | `true` | **Native.** Enables `HOTSPOT_PREROUTING` marking, `5030` rules, tethered-DNS DNAT |
| `upstreamIface` | `"auto"` | **Native.** Pins Xray's egress via uid rule (`1000`), always; `auto` pins the interface reported by `GetRealInterface` (legacy `auto_workaround` = `auto`), a name pins that interface |
| `lanProxyCidrs` | `""` | **Native.** Space-separated LAN ranges the user *unticked* (sent into Xray); empty = all of `LAN_BYPASS_CIDRS` bypassed. Replaces legacy `includeLan` (migrated by `migrateLanBypassSetting`) |
| `bypassVpnService` | `true` | Adds `tun+` to the bypass-interface list (`bypassIface.txt`) |
| `shizukuShareWifi`, `shizukuShareUsb`, `shizukuShareAuto` | `true`, `false`, `false` | Non-root hotspot sharing via Shizuku |
| `excludeApps` | `false` | **Native.** Master switch for `excludelist.txt` / `XRAY_EXCLUDE_APP` |
| `excludeAutoApply` | `false` | UI only: restart automatically after list changes |

### Routing / DNS / misc

| Key | Default | Effect |
|---|---|---|
| `domainStrategy` | `"AsIs"` | Xray `routing.domainStrategy` (`AsIs`/`IPIfNonMatch`/`IPOnDemand`; anything else → `AsIs`) |
| `routingRules` | built-in list | Ordered rules; `outboundTag` = `proxy`/`direct`/`block`/`drop`/node remark/custom outbound. `process` accepts package names, `pkg@user`, UIDs, or `__unknown_apps__` (→ `-1`), converted to UIDs by `_resolveProcessUids` |
| `policyGroups` | `[]` | → `routing.balancers` (not touched by "reset rules") |
| `customHosts` | `""` | Merged with `DEFAULT_DNS_HOSTS` by `buildDnsHosts` (the **Custom Hosts tab** edits the separate `hosts` file) |
| `dnsSystemResolveOutbound` | `true` | Outbound DNS is `localdns` only (the device DNS, asked live); the DNS domain outbound list is ignored and nothing is pinned in `dns.hosts` |
| `dnsOutboundDomain` | `localdns, https://one.one.one.one/dns-query, https://dns.google/dns-query` | Servers for that lookup (`localdns` = system resolver); uses the fork's `outbound` DNS purpose |
| `proMode` | `false` | Use `config.v3.json` verbatim instead of generating it |

Other persisted UI keys (theme, language, update check, notification traffic, Expose WebUI settings, …) live in the same file or in separate files (`RemoteConfig`, `AppPrefs`); `settingsio.js` `classify()` decides which backup scope a key belongs to.

**Adding a native-read key:** add it to the WebUI defaults, then read it in C with `settings_query`/`settings_is_true` (`settings.c` reads `settings.base64`), and call `proxy_control reapply` after saving so the rules are rebuilt.

---

## 15. Sequence diagrams

### 15.1 Start the proxy (root mode)

```mermaid
sequenceDiagram
    participant UI as WebUI (main.js)
    participant K as KsuBridge / RootShell
    participant PC as proxy_control applet
    participant S as service daemon (control.c)
    participant X as xray (uid 9999)
    participant N as kernel (ipt/netlink)

    UI->>UI: convert_uri_to_xray_json(), finalizeConfigDns()
    UI->>K: writeFileB64(config.v3.json)
    UI->>K: exec "xhuskydg_helper proxy_control start"
    K->>PC: su sh
    PC->>S: REQ <reply-fifo> start  (run/control.pipe)
    S->>S: queue -> executor thread
    S->>S: mv_xray_verify(xray)
    S->>N: create xraytun0 (TUNSETIFF)
    S->>X: fork, drop uid/gid (ambient caps), exec with XRAY_TUN_FD, XRAY_LOCATION_ASSET
    S->>N: apply_routing_rules(): XRAY_MARK, ip rules, table 100
    S->>S: start monitors (iface, apps, latency, traffic)
    S-->>PC: "<rc>" + o/e lines
    PC-->>UI: status text
    S->>K: am broadcast ENGINE_CHANGED (app re-reads status)
```

### 15.2 Start the proxy (non-root mode)

```mermaid
sequenceDiagram
    participant UI as WebUI
    participant KB as KsuBridge
    participant VC as VpnController
    participant VS as MagicVpnService
    participant H as xhuskydg_helper vpnrun
    participant X as xray

    UI->>KB: exec "...proxy_control start"
    KB->>VC: intercept(verb)
    VC->>VS: startService(ACTION_START) (asks VPN permission if needed)
    VS->>VS: VpnService.establish() -> tun fd
    VS->>VS: listen on abstract socket, start UidLookupServer
    VS->>H: spawn "vpnrun <socket> xray run -c config.v3.json"
    H->>VS: connect
    VS-->>H: tun fd (SCM_RIGHTS)
    H->>H: verify xray SHA-256, set XRAY_TUN_FD
    H->>X: exec xray
    VS->>VS: ProxyNotifier / TrafficMeter, announce state
```

### 15.3 Network change while running

A network change never restarts xray. The interface monitor only re-pins the uid rule / ULA, and `localdns` is asked live through `MV_DNS_SYSTEM_FD`. The pins stored in the config (`_mv2r_dyn`) are refreshed by `DnsRefresh` only **before** xray starts (`dns_refresh_prepare()` in root, `refreshConfigBeforeStart()` in non-root).

```mermaid
sequenceDiagram
    participant NL as netlink monitor (iface.c)
    participant S as service
    participant X as xray
    NL->>S: default network changed
    opt upstreamIface = auto (or pinned interface without a network)
        S->>S: GetRealInterface (app_process), cache result
    end
    S->>S: re-pin uid rule (always), reapply ULA
    Note over S,X: xray keeps running, no restart
```

### 15.4 External app session (`magicv2ray://connect`)

```mermaid
sequenceDiagram
    participant A as Other app / website
    participant R as ExternalControlReceiver / link
    participant ES as ExternalSession
    participant UI as WebUI (external.js)
    participant E as Engine
    A->>R: connect(uri, overrides, assets, exclude)
    R->>ES: park request, record caller (verified package)
    ES->>UI: takeExternalRequest()
    UI->>UI: show confirmation (or trusted: Always allow)
    UI->>ES: extBegin(json)
    ES->>ES: save config.v3.json -> config.base.json, stage assets
    UI->>E: generate temp config, proxy_control start/reload
    E-->>A: STATE_CHANGED (connected, reason session_started)
    A->>R: disconnect / user stops
    ES->>ES: restore config.base.json, drop session overrides
    E-->>A: STATE_CHANGED (session_ended)
```

---

## 16. Open questions (to verify on a device)

- [ ] **Fake ICMP echo (`bpf2socks`).** Verify IPv6 (including ROM `rpfilter` rules in `ip6tables raw`), hotspot clients and IPv4 on a device (§6.5).
- [ ] **`process` rules in root mode.** Mechanism is known (fork reads `/proc/net/*` as uid `9999` with ambient capabilities, §6.4), but whether SELinux/ROM policy allows that read on every device, and the behavior for tethered clients (`ErrNotLocal`, no match), needs an on-device check.
- [ ] **Hotspot on root mode.** Documented path is mark in `HOTSPOT_PREROUTING` + table 100; hardware tethering offload bypasses netfilter, so clients may not be proxied or counted on some devices (`H` line of the Traffic Monitor shows interface totals).
- [ ] Settings keys that are persisted but not in `advSettings` (theme, remote WebUI, notification traffic): not enumerated.
- [ ] A test strategy for the Xray fork patches (only the DNS commit ships unit tests: `app/dns/dns_internal_test.go`, `dns_test.go`, `infra/conf/dns_test.go`).