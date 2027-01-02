# Magic V2Ray API

[English](../API.md) | [Tiếng Việt](../vi/API.md) | [Русский](../ru/API.md) | [简体中文](../zh-CN/API.md) | [繁體中文（台灣）](./API.md) | [繁體中文（香港）](../zh-HK/API.md)

[← README](README.md)

---

## 供應商深層連結

Magic V2Ray 註冊了 `magicv2ray://` 與 `v2rayng://` 兩種 scheme。VPN 業者可以把這些連結放在網站或機器人訊息中，讓客戶一鍵完成設定。從應用程式外部開啟的連結在新增任何內容之前都會請使用者確認；只有供應商自己的迷你瀏覽器內的「同步」連結才會直接匯入。

### 新增供應商本身：`magicv2ray://add-provider`

```
magicv2ray://add-provider?url=<網站>&remark=<顯示名稱>
```

| 參數 | 是否必填 | 說明 |
|------|----------|------|
| `url` | 是 | 供應商網站。缺少時會自動補上 `https://`；僅接受 `https` 網站。 |
| `remark` | 否 | 分類名稱（也可使用 `name`）。預設為網站主機名稱。若名稱已存在，會附加 `(2)`、`(3)`…… |

範例（請對值進行 URL 編碼）：

```
magicv2ray://add-provider?url=vless4gtiktok.duckdns.org&remark=Free%20Server%20VLESS
```

使用者確認後，應用程式會建立分類，取得網站的 `<title>` 與圖示，並在迷你瀏覽器中開啟該網站。`add-privider` 可作為 `add-provider` 的別名使用。

### 從供應商網站同步節點

在迷你瀏覽器內，如下連結會將訂閱匯入**該供應商的分類**（節點會被取代，網址會保留以便重新載入 / 自動更新），並返回應用程式：

```
v2rayng://install-config?url=<經 URL 編碼的訂閱網址>
```

`v2rayng://install-sub?...` 以及 `magicv2ray://install-config?...` / `magicv2ray://install-sub?...` 的作用相同。給網站作者的說明：

- 請用 `encodeURIComponent` 對訂閱網址進行編碼（必須是 `http(s)://`）。未編碼的 `&` 會截斷網址。
- 把連結放在一般按鈕或 `<a href>` 後面即可；用 JavaScript 的 `location.href = ...` 也可以。
- 指向其他網域的連結（Telegram 登入、付款頁面等）以及 `tg:`、`mailto:`、`tel:` 會在迷你瀏覽器之外開啟。其他 scheme 會被封鎖。

### 不經供應商分類新增訂閱

在迷你瀏覽器之外（任何瀏覽器或應用程式），同樣的 install 連結在使用者確認後會新增一般訂閱：

```
v2rayng://install-config?url=https%3A%2F%2Fexample.com%2Fsub%2Ftoken
magicv2ray://install-sub?url=https%3A%2F%2Fexample.com%2Fsub%2Ftoken
```

### 供應商網站範例程式碼

```html
<a href="magicv2ray://add-provider?url=example.com&remark=My%20VPN">加入 Magic V2Ray</a>

<script>
  const sub = 'https://example.com/sub/USER_TOKEN';
  document.getElementById('sync').href =
    'v2rayng://install-config?url=' + encodeURIComponent(sub);
</script>
<a id="sync">同步</a>
```

---

## 從其他應用程式與網站連線

任何應用程式或網站都可以請求 Magic V2Ray 在一段時間內讓流量經過某個伺服器。該伺服器是**暫時**的：你自己的節點不會被更動，結束連線後會恢復你先前選擇的節點（若先前正在執行，則會重新執行）。

| 方式 | 格式 |
|---|---|
| 連結 | `magicv2ray://connect?uri=<urlencoded uri>&name=<名稱>&exclude=<package,package>` |
| 連結 | `magicv2ray://disconnect` |
| 原生應用程式 | 使用 `startActivity`，action 為 `com.huskydg.magicv2ray.action.CONNECT` / `.DISCONNECT`，extras 為 `uri`、`name`、`exclude` |
| 原生應用程式 | 使用 `sendBroadcast`，action 與 extras 相同（connect 會顯示一則「點按以檢視」的通知，因為 Android 10+ 禁止從背景開啟確認視窗） |

- **本機 SOCKS5**：傳送 `uri=socks://127.0.0.1:4311`。不需要任何新機制，SOCKS 節點本來就受到支援。
- **顯示名稱**（狀態標籤、通知、圖塊：`RUNNING - <名稱>`）：依序取 `name` 參數、呼叫端應用程式名稱、uri 的 remark、其主機名稱。它只是一個標籤，不會因此信任任何對象。
- **防止迴圈**：提供 SOCKS5 連接埠並透過本裝置連上網際網路的應用程式必須被排除在 VPN 之外，否則它的流量會繞回自身。請傳入 `exclude=<package>`；已驗證的、提供本機位址服務的原生呼叫端會被自動排除。非 Root 模式使用 VPN 的 disallowed-apps 清單，Root 模式則將 uid 加入 iptables 的 `XRAY_EXCLUDE_APP` 鏈。兩者都只在連線持續期間生效，不受「排除應用程式」開關影響。
- **結束連線**：`magicv2ray://disconnect`、通知中的按鈕、快速設定圖塊、應用程式內的「停止 / 中斷連線」按鈕。重新啟動裝置也會結束連線。
- **安全性**：任何網站都可以觸發 `connect` 連結，因此每次連線都需確認，並顯示完整的 uri、呼叫端與被排除的應用程式。只有當呼叫端資訊由 Android 提供（絕不使用可偽造的 `EXTRA_REFERRER`）且不是瀏覽器時，才算「已驗證」。明文 VLESS / Trojan 節點仍保留原有警告。**存取權限**分頁列出了設為「一律信任」的應用程式；該選項僅對來自已驗證原生應用程式的明確 intent 提供（連結與瀏覽器永遠不行），並綁定到應用程式的簽署憑證。即使是受信任的應用程式，遇到明文節點以及排除自身以外的應用程式時仍需確認。

### 資訊與狀態事件（API level 1）

應用程式可以查詢目前執行的內容，並在代理**中斷**（或連線）時收到通知，無論是由什麼原因引起：發出請求的應用程式、圖塊、通知按鈕、當機，還是 Root 服務。

**1. Info**（版本、支援的 API、目前狀態）

```java
// A) ContentProvider：同步，無介面，可在任何執行緒呼叫
Bundle b = getContentResolver().call(Uri.parse("content://com.huskydg.magicv2ray.api"), "getInfo", null, null);
String json = b.getString("json");        // 完整 JSON，見下文
int apiLevel = b.getInt("apiLevel");      // 另有：versionName、versionCode、mode、connected、known
// "getState" 僅回傳狀態。query(content://com.huskydg.magicv2ray.api/info | /state) 回傳一列資料。

// B) Ordered broadcast：回覆為 JSON（result data）+ extras json / versionName / apiLevel
Intent i = new Intent("com.huskydg.magicv2ray.action.GET_INFO").setPackage("com.huskydg.magicv2ray");
sendOrderedBroadcast(i, null, new BroadcastReceiver() {
    @Override public void onReceive(Context c, Intent r) { String json = getResultData(); }   // null = 未安裝
}, null, Activity.RESULT_CANCELED, null, null);
```

Android 11+：請在呼叫端應用程式的 manifest 中加入 `<queries><package android:name="com.huskydg.magicv2ray"/></queries>`。

```json
{ "app": "Magic V2Ray", "package": "com.huskydg.magicv2ray", "versionName": "v2.5-alpha", "versionCode": 192, "mode": "root",
  "api": { "level": 4,
           "actions": ["com.huskydg.magicv2ray.action.CONNECT", "...DISCONNECT", "...GET_INFO"],
           "schemes": ["magicv2ray://connect", "magicv2ray://disconnect"],
           "events": ["com.huskydg.magicv2ray.event.STATE_CHANGED"],
           "extras": ["uri", "name", "exclude", "overrides", "overridesUri", "assets"],
           "overrides": ["traffic", "network", "exclude", "routing", "hosts", "assets"],
           "provider": { "authority": "com.huskydg.magicv2ray.api", "methods": ["getInfo", "getState", "getNodes", "getActiveNode", "getNodeAccess"], "uris": ["..."] },
           "features": ["connect", "disconnect", "overrides", "exclude", "info", "state_events", "state_provider", "nodes", "node_access_request", "connect_freedom", "connect_chain", "connect_nodeid", "overrides_unlimited", "overrides_uri", "custom_assets", "connect_policygroup", "custom_outbounds", "dns_outbound_domain"] },
  "state": { "connected": true, "known": true, "mode": "root",
             "session": { "active": true, "name": "My server", "caller": "com.example.app", "startedAt": 1731670000000 } } }
```

| 欄位 | 意義 |
|---|---|
| `versionName`、`versionCode` | 目前安裝的 Magic V2Ray 版本 |
| `mode` | `root` 或 `nonroot` |
| `api.level` | 每當 API 新增了其他應用程式需要檢測的內容時遞增 |
| `api.actions`、`schemes`、`extras`、`overrides` | 支援的 action、深層連結、extras 以及 `overrides` 分組 |
| `api.events`、`api.provider` | 發出的事件以及 provider 的存取方式 |
| `api.features` | 功能清單，可用於逐項檢測 |
| `state.connected` | 代理是否正在執行 |
| `state.known` | Root 模式下尚無法讀取狀態時（未授予 Root、服務未執行）為 `false`；此時 `connected` 只是預設的 `false` |
| `state.session` | 目前的外部連線工作階段（名稱、呼叫端、開始時間）；不含伺服器位址與設定 |

請檢測 `api.level` 或 `features` 中的名稱，而不是比較應用程式版本號。回傳的資料絕不包含伺服器位址或設定。

**2. 狀態事件**：廣播 `com.huskydg.magicv2ray.event.STATE_CHANGED`

| Extra | 值 |
|---|---|
| `state` / `connected` | `"connected"` / `"disconnected"` 以及 `true` / `false` |
| `reason` | `started`、`session_started`、`session_ended`（外部工作階段已結束）、`stopped`（正常停止）、`error`（引擎錯誤、VPN 權限遺失）、`crashed` |
| `session`、`sessionName`、`caller` | 是否涉及外部工作階段 / 工作階段名稱 / 發起工作階段的應用程式套件名稱 |
| `mode` | `root` 或 `nonroot` |
| `time`、`seq` | 時間（epoch ms）與序號，在每個 Magic V2Ray 程序內遞增 |

```java
registerReceiver(new BroadcastReceiver() {
    @Override public void onReceive(Context c, Intent i) {
        if (!i.getBooleanExtra("connected", false)) {
            onMagicV2RayDisconnected(i.getStringExtra("reason"));
        }
    }
}, new IntentFilter("com.huskydg.magicv2ray.event.STATE_CHANGED"), Context.RECEIVER_EXPORTED);
```

- **誰能收到**：任何應用程式在執行時期註冊的 receiver（`registerReceiver`）都會將其作為一般廣播收到；擁有該工作階段的應用程式可能會收到同一事件兩次，請依 `seq` + `time` 去除重複。發起外部工作階段的應用程式還會被**明確**投遞，因此在 manifest 中宣告的 receiver 也能收到。對於在 Android 14 以下透過 `sendBroadcast` 發起的工作階段，Magic V2Ray 無從得知呼叫端是哪個應用程式，請使用執行時期註冊的 receiver 或下方的 observer。
- **用 observer 取代 receiver**：`registerContentObserver(Uri.parse("content://com.huskydg.magicv2ray.api/state"), false, observer)`，被回呼時再讀取 `getState`。
- **通知時機**：只有在 2 秒後引擎仍處於關閉狀態時才會通知中斷，因此重新啟動或重新載入（切換節點、變更設定）不會被視為中斷。外部工作階段結束（`session_ended`）會立即通知。如果啟動失敗且先前並未在執行，則不產生事件。
- **Root 模式**：Root 服務透過 `am broadcast ... ENGINE_CHANGED` 通知應用程式，應用程式重新讀取真實狀態後再發出事件。該廣播的內容不被信任，因此其他應用程式偽造傳送也只會讓應用程式重新檢查狀態。如此同樣能捕捉當機以及來自 shell 的停止指令。
- **限制**：在非 Root 模式下，如果 Magic V2Ray 程序被系統終止，VPN 也會隨之結束，無法傳送任何事件。若此事很重要，請定期呼叫 `getState`。
- **隱私**：事件與 info 只包含狀態，不含伺服器位址、節點 uri 或設定。

### 節點與特殊 connect uri（API level 2，僅限應用程式）

當存在 features `nodes`、`node_access_request`、`connect_freedom`、`connect_chain` 和 `connect_nodeid` 時，`api.level` 為 `2`。

**1. 權限。** 應用程式必須經使用者允許才能讀取節點。呼叫者是 Android 為該呼叫本身回報的套件名稱，因此網站、連結或廣播永遠無法讀取節點，也沒有任何東西能冒充其他應用程式。使用者決定應用程式能看到**什麼**以及**多久**：

| 選項 | 含義 |
|---|---|
| 匿名資訊（預設） | 名稱、協定和 id；節點顯示為 `nodeid://<id>` 而不是 `vless://...`。沒有伺服器、連接埠和憑證。 |
| 完整節點資訊 | 真實的節點連結（`vless://...`），包含伺服器和憑證。 |
| 允許一次 | 有效 10 分鐘，僅儲存在記憶體中。 |
| 一律允許 | 保留到在「存取權限」分頁中撤銷；與應用程式的簽章憑證綁定。 |
| 取消 | 不授予任何權限。 |

```java
// 1) ask. status: ok | permission_required | unknown_caller | unavailable
Uri api = Uri.parse("content://com.huskydg.magicv2ray.api");
Bundle b = getContentResolver().call(api, "getNodes", null, null);
if ("permission_required".equals(b.getString("status"))) {
    // 2) the permission dialog: MUST be startActivityForResult (that is how the caller is verified)
    Intent i = new Intent("com.huskydg.magicv2ray.action.REQUEST_NODE_ACCESS").setPackage("com.huskydg.magicv2ray");
    i.putExtra("level", "full");          // optional: what the app would like; the dialog still starts on "anonymous"
    startActivityForResult(i, 42);        // result: granted, level ("anonymous" | "full"), persistent
}
// 3) read (after RESULT_OK, or any time later)
String json = getContentResolver().call(api, "getNodes", null, null).getString("json");
```

| 方法 | 回傳 |
|---|---|
| `getNodeAccess` | `granted`、`level`、`persistent`；從不彈出對話框 |
| `getNodes` | `json` = `{level, activeId, nodes:[{id, name, protocol, uri, (僅完整等級：category, address, port)}]}`，另有 `count`、`activeId` |
| `getActiveNode` | `json` = `{connected, known, source, session?, node}`，另有 `connected`、`source` |

`source` 為 `session`（應用程式暫時設定的節點）、`selected`（使用者自己選的節點）或 `direct`（內建的無代理節點）。匿名讀取者永遠看不到由應用程式設定、且不屬於使用者自己節點的 uri：它會回傳為 `<scheme>://hidden`。鏈一律顯示為 `chain://localhost/?hopList=...`。

**2. Connect uri。** connect 請求（連結、intent 或廣播）的 `uri` 還可以是：

| uri | 含義 |
|---|---|
| `freedom://localhost` | 內建的「無代理」節點：xray 僅作為路由器，所有路由規則仍然生效 |
| `chain://localhost/?hopList=<urlencode(JSON array of node uris)>` | 2 到 16 跳的代理鏈：`["vless://...", "vmess://...", "socks://...", ...]`。第一項由裝置直接撥出，之後每一跳都透過前一跳的隧道，最後一項是出口。 |
| `nodeid://<id>` | 使用者自己的某個節點，可單獨使用，也可作為鏈中的一跳。僅限已驗證且獲准讀取節點（任一等級）的應用程式，因此匿名等級的應用程式也能使用它從未見過的節點。 |

照常需要確認：對話框會顯示鏈的協定（或「直連」），由第一跳決定是否要讓該應用程式繞過 VPN（`freedom://` 沒有可供流量迴圈的伺服器）。

### 在 Termux（或任何 shell）中使用

shell 無法註冊 receiver，在沒有 Root 時也無法使用 provider，因此需要使用 `am`。下列指令是根據 API 的運作方式推導出來的；其中 info 指令與輪詢迴圈取決於 Termux 的 `am` 是否像系統 `am` 一樣印出廣播結果。

```sh
# Info：`am broadcast` 是 ordered broadcast，會以 data="<json>" 的形式輸出回覆
am broadcast -a com.huskydg.magicv2ray.action.GET_INFO -p com.huskydg.magicv2ray
# 有 Root 時，可以直接呼叫 provider：
su -c 'content call --uri content://com.huskydg.magicv2ray.api --method getInfo'

# Connect / disconnect（connect 仍需使用者確認）
am start -a com.huskydg.magicv2ray.action.CONNECT -p com.huskydg.magicv2ray \
  --es uri 'socks://127.0.0.1:5353' --es name 'Termux' --es exclude com.termux
am start -a com.huskydg.magicv2ray.action.DISCONNECT -p com.huskydg.magicv2ray
```

shell 收不到 `STATE_CHANGED`，所以請輪詢 info。下面的指令碼會檢查 API level，然後在每次狀態變化時回報，直到 Magic V2Ray 中斷：

```sh
#!/data/data/com.termux/files/usr/bin/sh
info() { am broadcast -a com.huskydg.magicv2ray.action.GET_INFO -p com.huskydg.magicv2ray 2>/dev/null \
         | sed -n 's/.*data="\(.*\)".*/\1/p'; }
J=$(info)
[ -n "$J" ] || { echo "Magic V2Ray 未安裝或版本過舊（沒有 API level 1）"; exit 1; }
echo "$J" | jq -r '"Magic V2Ray \(.versionName), API \(.api.level), \(.mode)"'
last=
while sleep 2; do
  c=$(info | jq -r '.state.connected')
  [ "$c" = "$last" ] || { echo "connected=$c"; last=$c; }
  [ "$c" = "false" ] && break
done
echo "Magic V2Ray 已中斷連線"
```

注意：從 Android 10 起，在背景執行 `am start` 需要為 Termux 授予「顯示在其他應用程式上層」權限。Magic V2Ray 能否將 Termux 識別為呼叫端（從而提供「一律信任」），取決於 Android 為 `am` 回報的資訊；未知的呼叫端一律需要確認。請使用 `pkg install jq` 安裝 `jq`。

### 暫時設定（`overrides`）

除了節點之外，`connect` 還可以攜帶 `overrides` 參數，在連線期間**暫時變更**流量設定、網路設定、排除的應用程式、路由與自訂 hosts。存在 `overrides` 時，`uri` 為選填（此時使用你目前選取的節點）。

- 連結：`magicv2ray://connect?uri=...&overrides=<JSON 的 base64url>`；intent / broadcast：`overrides` extra 為 JSON 字串。
- 只接受白名單內、型別與數值範圍正確的鍵，其餘一律捨棄（請參閱 `ExternalSession.sanitizeOverrides`）。不可覆寫：`exposeSocks*`、專業模式、語言 / 主題。路由規則的 `outboundTag` 接受 `proxy`、`direct`、`block`、`drop`，或同一請求中定義的自訂 outbound 名稱（API level 4，見下文）；絕不接受使用者的節點或節點組。

```json
{
  "traffic": { "mux": true, "mtu": 1400, "directDns": "quic+local://223.5.5.5" },
  "network": { "networkMode": 1, "allowTether": false, "bypassIfaces": ["tailscale0"], "bypassVpnService": true },
  "exclude": { "apps": ["com.example.app"], "mode": "add", "enabled": true },
  "routing": { "domainStrategy": "IPIfNonMatch", "mode": "prepend",
               "rules": [ { "domain": "geosite:google", "outboundTag": "proxy", "remarks": "temp" },
                          { "process": ["com.example.app"], "outboundTag": "direct", "remarks": "app direct" },
                           { "sourceIP": "192.168.43.0/24", "sourcePort": "1000-2000", "outboundTag": "block", "remarks": "hotspot clients" } ] },
  "hosts":   { "mode": "merge", "entries": { "example.com": "1.2.3.4", "b.com": ["::1", "10.0.0.1"] } }
}
```

**隱私：暫時設定絕不會被儲存。**

| 模式 | 工作階段存放位置 | 絕不寫入 |
|---|---|---|
| Root | `/mnt/runtime/magicv2ray/run/override/`（tmpfs，重新啟動後消失） | `/data/adb/magic_v2ray` |
| 非 Root | `cache/override/` | `files/data/`（連 `config.v2.json` 也不會） |

- 引擎會從工作階段目錄讀取 `config.v2.json`、`settings.base64`、`excludelist.txt` 與 `bypassIface.txt`，**取代**你的同名檔案；你的檔案只會被讀取，不會被修改。中斷連線即刪除工作階段目錄，並以你自己的設定重新啟動引擎。
- 待確認的請求只儲存在記憶體中；工作階段僅儲存中繼資料（名稱、呼叫端、排除清單），既不儲存伺服器，也不儲存任何被覆寫的值。
- 工作階段**重新啟動後不會恢復**（Root：`/mnt/runtime` 會被清空，且服務在啟動時清理該目錄；非 Root：VpnService 為 `START_NOT_STICKY`，應用程式開啟時會捨棄過期的工作階段）。需要再次使用的應用程式必須在每次開機後重新傳送 `connect`。暫時工作階段也不會改變決定開機時恢復什麼的 `enabled` 旗標。
- 帶有 `overrides` 的請求需要確認（對話方塊會列出將變更的內容）。選擇了**一律允許**的應用程式，在變更設定時**不會再次詢問**：新增或已變更的 `overrides` 會直接套用。連結與瀏覽器永遠不能被信任。每個應用程式的請求和所做的決定都會記錄在它的活動記錄中（存取權限分頁，應用程式卡片上的記錄按鈕）。

---

### 不限數量的規則與 hosts、自定義 `.dat` 檔案（API level 3，僅限應用）

當存在功能 `overrides_unlimited`、`overrides_uri` 和 `custom_assets` 時，`api.level` 為 `3`。以上內容保持不變。

**1. 規則與 hosts 不限數量。** `routing.rules` 和 `hosts.entries` 可包含任意數量的條目，每個 host 可有任意數量的地址，規則的 `domain` / `ip` 可以是逗號分隔的字串，**也可以是字串的 JSON 陣列**（長列表直接寫成陣列即可）。只剩位元組數上限，因為 intent 最多隻能攜帶約 1 MB，而手機記憶體有限：

| `overrides` 的傳遞方式 | 上限 |
|---|---|
| `overrides` extra / 深度連結 | 256 KB JSON（與之前相同，但條目數量不再重要） |
| `overridesUri`（檔案） | 64 MB JSON |

這些上限會在 `getInfo` 的 `api.limits` 中報告。只有無效的條目才會被丟棄（`outboundTag` 不是 `proxy` / `direct` / `block` / `drop` 的規則、格式錯誤的域名或地址），絕不會因為列表太長而丟棄。

**2. `overridesUri`：把 overrides 放進檔案。** 指向檔案的 `content://` URI，檔案內容與 `overrides` 的 JSON 相同。提供時它會**取代** `overrides` extra。連結和瀏覽器無法使用。

**3. `assets`：自定義 `.dat` 資料庫。** `geoip.dat`、`geosite.dat` 以及透過 `ext:<檔案>.dat:<標籤>` 引用的任何檔案，都可以在連線期間提供。該 extra 是 JSON 陣列 `[{"name": "geoip.dat", "uri": "content://..."}, ...]`。

- `name` 是以 `.dat` 結尾的純檔名（字母、數字、`.`、`_`、`-`）。您**沒有**傳送的檔案照常工作：引擎優先使用您的 `assets`，其餘名稱使用使用者自己的資料庫，所以只傳送 `geosite.dat` 時 `geoip.dat` 保持不變。
- 每個檔案在請求到達時都會檢查（必須像 geo 資料庫，而不是 HTML 頁面或 zip）。最多 32 個檔案，每個 256 MB，合計 512 MB；root 模式下它們在會話期間駐留於記憶體。
- 檔案是替換而非合併：您的 `geosite.dat` 會**取代**使用者的，用於所有 `geosite:` 規則，包括使用者自己的路由規則。

```
{ "uri": "freedom://localhost", "assets": [ {"name": "geosite.dat", "uri": "content://..."} ] }
```

**授予檔案訪問權。** 只接受 `content://` URI，且每個 URI 還必須出現在 intent 的 `ClipData` 中並帶有 `FLAG_GRANT_READ_URI_PERMISSION`；未以此方式授予的 URI 會被拒絕。請使用動作為 `CONNECT` 的 `startActivity` 或 `sendBroadcast`；shell（Termux、`adb`）無法授予 URI，因此無法傳送檔案，深度連結同樣不行。

```java
// Files you own, shared through your FileProvider (or any ContentProvider that honours URI grants)
Uri ov    = FileProvider.getUriForFile(this, getPackageName() + ".files", overridesJsonFile);
Uri geoip = FileProvider.getUriForFile(this, getPackageName() + ".files", geoipDatFile);
Uri site  = FileProvider.getUriForFile(this, getPackageName() + ".files", geositeDatFile);

JSONArray assets = new JSONArray()
    .put(new JSONObject().put("name", "geoip.dat").put("uri", geoip.toString()))
    .put(new JSONObject().put("name", "geosite.dat").put("uri", site.toString()));

Intent i = new Intent("com.huskydg.magicv2ray.action.CONNECT").setPackage("com.huskydg.magicv2ray");
i.putExtra("uri", "freedom://localhost");                 // optional, as before
i.putExtra("overridesUri", ov.toString());                // the same JSON as `overrides`, from a file
i.putExtra("assets", assets.toString());
ClipData clip = ClipData.newRawUri("mv", ov);              // EVERY uri used above must be in the ClipData
clip.addItem(new ClipData.Item(geoip));
clip.addItem(new ClipData.Item(site));
i.setClipData(clip);
i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
startActivity(i);                                         // or sendBroadcast(i): the request then waits for a tap
```

**隱私與同意。**

- 自定義資料庫會改變每條 `geoip:` / `geosite:` / `ext:` 規則的匹配結果，因此確認對話方塊會明確說明，並列出每個檔案的大小和 SHA-256 字首。未經使用者同意不會應用任何內容，唯一例外是設為「一律允許」的應用，無論傳送什麼 overrides 和檔案都不會再次詢問。
- 請求最多等待 10 分鐘。等待期間檔案位於應用私有快取中，已檢查並計算雜湊；**拒絕、出錯或超時都會立即刪除它們**。
- 使用者同意後，它們被移入會話目錄（root：`/mnt/runtime` 下的 tmpfs，重啟即消失；非 root：快取目錄），**絕不會**寫入使用者的資料目錄或 `location_assets`。斷開連線、重啟或崩潰都會刪除它們，引擎回到使用者自己的資料庫。
- 如果檔案無法讀取或未透過檢查，則不會連線任何內容，並向使用者說明原因。

**檢測方式：** `getInfo` -> `api.level >= 3`，或 `api.features` 中包含 `"custom_assets"`。

---

### 以策略組作為節點：`policygroup://`（API level 3）

功能 `connect_policygroup`。連線請求的 `uri` 可以是**由請求自身定義的策略組**：Xray 用其負載均衡策略在多個節點之間分配所有流量。用法與 `chain://` 類似，但這些節點是互為備選，而不是依次串聯的跳。

```
policygroup://localhost/?type=<策略>&members=<urlencode(節點 uri 的 JSON 陣列)>
```

| 部分 | 含義 |
|---|---|
| `type` | `random`（預設）、`roundRobin`、`leastPing`、`leastLoad` |
| `members` | 2 到 256 個節點 URI（`vless://`、`trojan://`、`ss://` 等）或 `nodeid://<id>` |

- 成員不能是 `chain://`、`freedom://` 或另一個策略組。`nodeid://` 成員遵循與鏈相同的規則：只有經過驗證且獲准訪問節點的應用才能使用；使用者的真實節點會顯示在對話方塊中，但絕不會返回給應用。
- `leastPing` 和 `leastLoad` 會啟用 Xray 的 observatory（探測 `https://www.google.com/generate_204`）；如果所有成員都被判定為不可用，則使用第一個成員作為後備。
- 策略組僅在本次會話中存在，不會被儲存，不會出現在使用者的節點或策略組中，也不會與它們衝突。確認對話方塊會顯示策略和節點數；未加密的 VLESS 或 Trojan 成員會觸發常規警告。`overrides`、`exclude` 和 `assets` 的行為與其他節點相同。
- “應用提供本地 SOCKS5”這一規則取指向本機的那個成員，因此呼叫方應用會自動被排除在 VPN 之外。

```java
JSONArray members = new JSONArray()
    .put("vless://...@a.example.com:443?security=reality&...#A")
    .put("trojan://...@b.example.com:443?security=tls#B")
    .put("nodeid://3f9c2a");                      // the user's own node: needs node access (see Nodes)

String uri = "policygroup://localhost/?type=leastPing&members=" + Uri.encode(members.toString());

Intent i = new Intent("com.huskydg.magicv2ray.action.CONNECT").setPackage("com.huskydg.magicv2ray");
i.putExtra("uri", uri);
startActivity(i);
```

可透過 `getInfo` 讀取：`api.connectUris` 列出該形式，`api.features` 包含 `connect_policygroup`。在 `activeNode` 中，策略組會連同其成員一起返回（對沒有完整節點訪問許可權的應用則為匿名化形式）。

---

### 自訂 outbound 與 outbound 網域的 DNS（API level 4）
**檢測方式：** `getInfo` -> `api.level >= 4`，或 `api.features` 中包含 `"custom_outbounds"` / `"dns_outbound_domain"`。

#### `overrides.routing.outbounds`: 供路由規則使用的自訂 outbound 節點

請求可以額外定義一些 outbound，它們**不是**本次連線的節點，只供路由規則使用：規則透過名稱把流量送往該 outbound，與 `proxy`、`direct`、`block`、`drop` 並列。

```json
{
  "routing": {
    "mode": "prepend",
    "outbounds": [
      { "name": "work",   "uri": "vless://...@work.example.com:443?security=reality&...#Work" },
      { "name": "bridge", "uri": "chain://localhost/?hopList=<urlencode(節點 uri 的 JSON 陣列)>" },
      { "name": "local",  "uri": "freedom://localhost" }
    ],
    "rules": [
      { "domain": "geosite:google", "outboundTag": "work" },
      { "process": ["com.example.app"], "outboundTag": "bridge" }
    ]
  }
}
```

| 欄位 | 意義 |
|---|---|
| `name` | 1 到 32 個字元，可用 `A-Z a-z 0-9 _ . -`。`proxy`、`direct`、`block`、`drop`（不分大小寫）為保留名稱。重複的名稱會被忽略。 |
| `uri` | 節點 uri（`vless://`、`trojan://`、`ss://` 等）、`freedom://localhost`，或由節點 uri 組成的 `chain://`。不接受 `nodeid://`（也不能作為跳），也不接受 `policygroup://`。 |

- **與使用者的節點互相獨立。** outbound 位於獨立的命名空間：名稱永遠不會命中使用者已儲存的節點或策略組（即使同名），自訂 outbound 也無法參照使用者的節點。它們不會被儲存，不會出現在使用者的節點清單中，工作階段結束後即消失。
- 每個請求最多 64 個 outbound。`outboundTag` 既不是內建名稱、也不是同一請求中所定義名稱的規則，會如以往般被捨棄。沒有任何已啟用規則使用的 outbound，不會寫入引擎設定。
- outbound 的伺服器位址與憑證只寫入本次工作階段的引擎設定。工作階段記錄只保留名稱與通訊協定（scheme）。確認對話框會對每個自訂 outbound 重複顯示明文 VLESS / Trojan 警告。
- `routing` 部分與其他 override 一樣出現在權限提示中；使用者選擇了**一律允許**的應用程式不會再被詢問。

#### `overrides.traffic.dnsOutboundDomain`: outbound 網域的 DNS 伺服器

**僅**用於解析 outbound 即將連線的位址（節點本身的網域、鏈中的某一跳、上面的自訂 outbound）的 DNS 伺服器，絕不用於應用程式自己的查詢。它與 DNS 設定中的「DNS domain outbound」是同一個值，因此也決定 Magic V2Ray 在連線之前所做的解析。

```json
{ "traffic": { "dnsOutboundDomain": "localdns, https://one.one.one.one/dns-query, 1.1.1.1" } }
```

最長 2000 個字元的字串：項目以逗號或空格分隔；`localdns` 表示裝置本身的解析器。留空或省略則保留使用者的設定；使用者自己的值絕不會被修改。

```java
JSONObject ov = new JSONObject()
    .put("traffic", new JSONObject().put("dnsOutboundDomain", "localdns, 1.1.1.1"))
    .put("routing", new JSONObject()
        .put("mode", "prepend")
        .put("outbounds", new JSONArray().put(new JSONObject()
            .put("name", "work").put("uri", "vless://...#Work")))
        .put("rules", new JSONArray().put(new JSONObject()
            .put("domain", "geosite:google").put("outboundTag", "work"))));

Intent i = new Intent("com.huskydg.magicv2ray.action.CONNECT").setPackage("com.huskydg.magicv2ray");
i.putExtra("overrides", ov.toString());
startActivity(i);
```

---

### 白名單與附加規則（API 等級 5）
**檢測方法：** `getInfo` -> `api.level >= 5` 或 `"exclude_whitelist"` / `"routing_append"` 位於 `api.features`.

```json
{ "exclude": { "listMode": "whitelist", "apps": ["com.example.app"] },
  "routing": { "mode": "append", "rules": [ { "domain": "geosite:google", "outboundTag": "direct" } ] } }
```

- `exclude.listMode`: `"blacklist"`（預設）：清單中的應用程式略過代理。`"whitelist"`：僅清單中的應用程式（及系統 UID）走代理。沒有任何有效應用程式的白名單會被忽略。
- `exclude.mode: "add"`: 在使用者設定基礎上擴充。使用者開啟了應用程式排除時保留其清單模式：應用程式會加入清單；若 `listMode` 相反，則從清單中移除。
- `routing.mode`: `"replace"`（預設）、`"prepend"`（在使用者規則之前）或 `"append"`（在其之後；使用者的兜底規則仍然優先）。
- `mode` 還可能是 `"proxy"`：不攔截流量，應用程式需自行使用 SOCKS5 / HTTP `127.0.0.1:10808`；`exclude` 不生效。

---

### 延遲測試（API 等級 5，僅限應用程式）

**偵測支援：** `getInfo` -> `api.level >= 5`，或 `api.features` 中包含 `"test_connection"` / `"test_node"`。

| 方法 | 權限 | 測量內容 |
|---|---|---|
| `testConnection` | 不需要 | 透過目前代理請求 HTTP `generate_204`（`method` = `http`） |
| `testNode` | 節點讀取權限（任一等級） | 不經代理，與節點伺服器進行 TCP 交握（`method` = `tcp`） |

```java
Uri api = Uri.parse("content://com.huskydg.magicv2ray.api");
// 目前代理的實際延遲
Bundle c = getContentResolver().call(api, "testConnection", null, null);
// 對已儲存的節點進行 TCPing（id 來自 getNodes）
Bundle n = getContentResolver().call(api, "testNode", "nodeid://3f9c2a", null);
String status = n.getString("status");
long ms = n.getLong("ms", -1);
```

`status`：`ok`、`busy`、`unavailable`；`testConnection` 另有 `not_connected`；`testNode` 另有 `permission_required`、`unknown_caller`、`not_found`、`unsupported`（鏈式、策略群組、freedom、使用 UDP 的節點）。狀態為 `ok` 時，`ms` = -1 代表測試失敗。TCPing 成功只表示連接埠開啟，不代表節點可用。呼叫最多阻塞約 20 秒，請勿在主執行緒呼叫。`testConnection` 的結果會沿用 2 秒。

`testNode` 的參數也可以是未儲存的節點連結（`vless://`、`vmess://`、`trojan://`、`ss://`、`socks://`、`http://`，需含主機與連接埠），讓應用程式在連線前測試設定。這需要**完整**節點讀取權限。這類連結中的回送位址不會被測試（`ms` = -1）。測試不經代理，因此該伺服器會看到真實 IP。
