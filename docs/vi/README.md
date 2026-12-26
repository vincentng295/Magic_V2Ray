# Magic V2Ray

[English](../README.md) | [Tiếng Việt](./README.md) | [Русский](../ru/README.md) | [简体中文](../zh-CN/README.md) | [繁體中文（台灣）](../zh-TW/README.md) | [繁體中文（香港）](../zh-HK/README.md)

![screenshot_1](../images/screenshot_1.jpg)

Một ứng dụng quản lý proxy Internet mạnh mẽ và hiện đại cho Android (hỗ trợ cả thiết bị **Root** và **Chưa Root / Non-Root**). Dự án giúp bạn định tuyến toàn bộ lưu lượng mạng của hệ thống và ứng dụng qua proxy để bảo mật kết nối, vượt tường lửa và chia sẻ mạng cho các thiết bị khác.

---

## Tải về

- **Bản release ổn định**: [GitHub Releases](https://github.com/vincentng295/Magic_V2Ray/releases)
- **Bản alpha (dùng trước các tính năng)**: [alpha-build](https://github.com/vincentng295/Magic_V2Ray/tree/alpha-build)

---

## Magic V2Ray là gì?

**Magic V2Ray** là giải pháp mạng nâng cao dành cho Android. Được thiết kế lại thành một ứng dụng Android độc lập, ứng dụng đóng gói sẵn toàn bộ các binary và tài nguyên quản lý proxy để tạo ra trải nghiệm mượt mà nhất.

Từ phiên bản **v2.0**, Magic V2Ray chính thức hỗ trợ **Chế độ Non-Root (VpnService)**, cho phép người dùng máy chưa root sử dụng lõi proxy an toàn và tiện lợi. Đối với máy đã root, ứng dụng vẫn giữ nguyên sức mạnh với cơ chế định tuyến tiến trình daemon cấp hệ thống.

Đi kèm với ứng dụng là một giao diện Web UI tối giản, giúp bạn dễ dàng tổ chức các cấu hình proxy, quản lý liên kết đăng ký (subscription) và kiểm soát mạng chỉ với vài thao tác.

---

## Các chế độ hoạt động chính

### 1. Chế độ Root (Daemon Engine)
Dành cho máy đã root (Magisk, KernelSU, APatch) với hiệu năng tối đa:
* **Kết nối bền vững, không lo văng app:** Hoạt động như một tiến trình hệ thống (system daemon). Trình quản lý bộ nhớ RAM (Low Memory Killer) của Android sẽ không tự ý tắt ứng dụng khi thiếu RAM.
* **Định tuyến toàn diện:** Đánh nhãn gói tin ngay tại tầng Netfilter, hỗ trợ định tuyến cho cả các ứng dụng/tiến trình hệ thống mà API VPN thông thường không thể can thiệp.
* **Không chiếm dụng ô VPN mặc định:** Hoạt động độc lập mà không bật biểu tượng chìa khóa VPN trên thanh trạng thái, không lo xung đột khi dùng chung với ứng dụng VPN khác.
* **Phát Hotspot / Tethering trực tiếp:** Đánh chặn lưu lượng tại chuỗi `PREROUTING`, tự động định tuyến toàn bộ các thiết bị bắt Wi-Fi Hotspot hoặc USB Tethering qua đường hầm proxy.
* **Chuyển mạng siêu tốc:** Phát hiện sự kiện chuyển đổi giữa Wi-Fi ↔ 4G/5G trực tiếp từ kernel (`ip monitor`) để áp dụng ngay lập tức các quy tắc mạng.

### 2. Chế độ Non-Root (VpnService)
Từ phiên bản **v2.0**, các thiết bị chưa root có thể chạy Magic V2Ray dễ dàng thông qua API `VpnService` tích hợp sẵn của Android:
* Chạy an toàn ở không gian người dùng (user-space).
* Dễ dàng cài đặt và sử dụng ngay mà không cần quyền Root hay module kernel.

---

## Tính năng nổi bật khác

- **Phím tắt Quick Settings (Quick Settings Tile):** Bật/tắt nhanh proxy ngay từ thanh thông báo Quick Settings. Nhấn giữ phím tắt để mở nhanh ứng dụng.
- **Cập nhật Module trực tiếp (Live Module Update):** Hỗ trợ cập nhật trực tiếp cho phiên bản 176 trở lên, giúp nâng cấp service mượt mà mà không cần khởi động lại thiết bị.
- **Quản lý danh mục (Category Organizing):** Gom nhóm các proxy server vào các thư mục hoặc danh mục tùy chỉnh.
- **Nhập liên kết thông minh (Smart Subscription Import):** Dán nhanh các URL đăng ký, chuỗi cấu hình thô hoặc đoạn mã hỗn hợp.
- **Cập nhật 1-Click (Auto-Reload):** Lưu liên kết đăng ký để cập nhật lại toàn bộ server chỉ bằng một thao tác.
- **Chia sẻ điểm phát sóng không cần root:** Ở chế độ không cần root (Non-Root mode), Shizuku có thể chia sẻ proxy với các thiết bị kết nối qua điểm phát sóng hoặc cáp USB (Android 13 trở lên).
- **Chia sẻ Hotspot Native:** Chia sẻ kết nối proxy cho máy tính, console hoặc điện thoại khác qua Wi-Fi Hotspot với đầy đủ hỗ trợ IPv4 và IPv6.
- **Website nhà cung cấp:** Thêm website bán VPN thành một danh mục, mở bằng mini trình duyệt tích hợp, nhấn nút Đồng bộ để nhập node và ghim phím tắt ra màn hình chính. Xem [Deep Link](API.md#deep-link-cho-nhà-cung-cấp).

---

## Cài đặt & Sử dụng

File APK phát hành của Magic V2Ray vừa là ứng dụng Android độc lập, vừa đóng vai trò là một file zip module có thể flash qua bộ quản lý Root.

> [!IMPORTANT]
> File `.zip` tải từ [modules.kernelsu.org](https://modules.kernelsu.org) **chỉ là trình cài đặt**, không phải file APK. Hãy tải APK tại [trang Releases của repo](https://github.com/vincentng295/Magic_V2Ray/releases).

### Dành cho máy Chưa Root (Non-Root)
1. Tải và cài đặt file `magic_v2ray-*-arm64-v8a.apk` (hoặc `-x86_64.apk`).
2. Mở app, chọn **Chế độ Non-Root (VpnService)**, cấp quyền VPN và bắt đầu sử dụng.

### Dành cho máy Đã Root (Magisk / KernelSU / APatch)
**Cách A: Flash qua Root Manager (Cài cả Module + App)**
1. Đổi tên file `magic_v2ray-*.apk` thành `magic_v2ray-*.zip`.
2. Flash file zip trong Magisk / KernelSU / APatch (Modules → Install from storage). Hệ thống sẽ cài module nền và tự động gọi `pm install` để cài ứng dụng.
3. Khởi động lại máy hoặc mở trực tiếp ứng dụng.

**Cách B: Cài file APK thông thường**
1. Cài đặt `magic_v2ray-*-arm64-v8a.apk` rồi mở app.
2. Cấp quyền Root. Ứng dụng sẽ tự động kiểm tra và cài đặt/cập nhật module daemon tại `/data/adb/modules/magic_v2ray` (cài đặt cá nhân được giữ tại `/data/adb/magic_v2ray`).

*Lưu ý: Nút **Action** của module (Magisk 27+ / KernelSU / APatch) cho phép mở nhanh ứng dụng và tự động cài `app.apk` nếu thiết bị chưa cài đặt.*

---

## Windows & Linux (thử nghiệm)

Magic V2Ray còn có phiên bản máy tính (đang thử nghiệm), dùng chung WebUI.

### Windows

Yêu cầu Windows 64-bit, quyền Administrator và [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/). Xray và `wintun.dll` đã có sẵn trong bộ cài.

1. Tải bộ cài đặt:
   - Bản ổn định: [GitHub Releases](https://github.com/vincentng295/Magic_V2Ray/releases) (`magic_v2ray-*-windows-x64-setup.exe`)
   - Alpha: [magic_v2ray-alpha-windows-x64-setup.exe](https://github.com/vincentng295/Magic_V2Ray/raw/alpha-build/magic_v2ray-alpha-windows-x64-setup.exe)
2. Chạy file và làm theo hướng dẫn. Nếu SmartScreen cảnh báo, hãy kiểm tra file được tải từ liên kết ở trên rồi chọn **More info → Run anyway**.
3. Mở **Magic V2Ray**, thêm node hoặc link đăng ký rồi khởi động. Khi đóng cửa sổ, ứng dụng vẫn chạy ở khay hệ thống; menu khay có **Start/Stop**, **Start with Windows** và **Exit**.

Gỡ cài đặt tại **Settings → Apps**. Dữ liệu trong `%APPDATA%\magic_v2ray` được giữ lại, trừ khi bạn chọn xoá.

### Linux

Yêu cầu máy x86_64 hoặc arm64 có systemd, `/dev/net/tun`, quyền root, `ip`, `curl` và `tar` (thêm `openssl` nếu dùng `--tls`).

> [!NOTE]
> Bản Linux hiện chỉ được phát hành ở kênh **alpha**, vì vậy hãy giữ `--alpha` trong các lệnh bên dưới.

```sh
curl -fsSL https://raw.githubusercontent.com/vincentng295/Magic_V2Ray/alpha/install.sh -o install.sh
sudo sh install.sh install --alpha
```

Trình cài đặt chạy Magic V2Ray dưới dạng service, sau đó in ra địa chỉ panel, user `admin` và mật khẩu ngẫu nhiên (**chỉ hiện một lần**). Mở địa chỉ đó bằng trình duyệt và đăng nhập.

> [!WARNING]
> Mặc định panel lắng nghe trên mọi giao diện mạng bằng HTTP thường, nên mật khẩu được gửi không mã hoá. Trên máy chủ hoặc mạng không tin cậy, hãy dùng `--tls`, `--local` hoặc VPN.

Các tuỳ chọn cài đặt (có thể kết hợp). Nếu không có `--port`, cổng được chọn ngẫu nhiên; hãy mở cổng trên tường lửa hoặc nhà cung cấp cloud nếu cần (`ufw` đang bật sẽ được mở tự động).

```sh
# HTTPS với chứng chỉ tự ký (trình duyệt cảnh báo một lần)
sudo sh install.sh install --alpha --tls
# chỉ truy cập nội bộ
sudo sh install.sh install --alpha --local
ssh -L PORT:127.0.0.1:PORT user@SERVER   # với máy chủ từ xa, chạy trên máy của bạn
# cổng cố định
sudo sh install.sh install --alpha --port 8443
```

Quản lý sau khi cài:

```sh
sudo mv2 status           # trạng thái và địa chỉ panel
mv2 help                  # xem tất cả lệnh
sudo mv2 reset-password   # đặt username và mật khẩu tuỳ chỉnh
sudo mv2 update --alpha   # cập nhật
sudo mv2 uninstall        # gỡ cài đặt (dữ liệu vẫn ở /etc/magicv2ray)
```

**Chưa hỗ trợ trên máy tính:** giới hạn lưu lượng theo thiết bị, thiết lập hotspot, công cụ mạng di động, nhập file geo từ máy và chạy dạng Windows service.

---

## API & Tích hợp

Mọi thứ dành cho website, nhà bán VPN và ứng dụng khác muốn tích hợp Magic V2Ray (deep link, kết nối / ngắt kết nối, đọc node, thiết lập tạm) được ghi trong [API.md](API.md):

- [Deep Link cho nhà cung cấp](API.md#deep-link-cho-nhà-cung-cấp)
- [Kết nối từ ứng dụng và website khác](API.md#kết-nối-từ-ứng-dụng-và-website-khác)
  - [Thông tin và sự kiện trạng thái (API level 1)](API.md#thông-tin-và-sự-kiện-trạng-thái-api-level-1)
  - [Node và các uri connect đặc biệt (API level 2, chỉ dành cho ứng dụng)](API.md#node-và-các-uri-connect-đặc-biệt-api-level-2-chỉ-dành-cho-ứng-dụng)
  - [Dùng từ Termux (hoặc shell bất kỳ)](API.md#dùng-từ-termux-hoặc-shell-bất-kỳ)
  - [Thiết lập tạm (`overrides`)](API.md#thiết-lập-tạm-overrides)

---

## Build từ mã nguồn

```sh
./build.sh          # Xuất các file APK (arm64-v8a, x86_64, universal) vào thư mục dist/
                    # (Mỗi file APK có thể đổi đuôi sang .zip để làm bộ cài module)

```

**Yêu cầu môi trường:**

* JDK 17+
* Gradle 9.4.1+ (Khuyến nghị 9.4.1)
* Android SDK (`ANDROID_HOME`, platform `android-37.0`)
* Android NDK (dành cho phần native helper)

Mã nguồn Web UI nằm tại `app/src/main/assets/webroot`. Ứng dụng cung cấp sẵn cầu nối tương thích với `window.ksu` (`exec`, `listPackages`, `getPackagesInfo`).

---

## Ghi nhận & Đóng góp

* **[Xray-core](https://github.com/XTLS/Xray-core):** Lõi xử lý proxy thế hệ mới (VLESS, VMess, Trojan, v.v.).
* **[curl-android](https://github.com/vvb2060/curl-android):** Công cụ `curl` và thư viện tĩnh `libcurl` biên dịch cho Android.
* **[bpf2socks](https://github.com/Asterisk4Magisk/bpf2socks): ** Cầu nối eBPF sang SOCKS của root engine `bpf2socks` (thử nghiệm).

---

## Ủng hộ

Magic V2Ray hoàn toàn miễn phí. Nếu thấy hữu ích, bạn có thể ủng hộ để dự án tiếp tục phát triển qua chuyển khoản ngân hàng:

* **Ngân hàng:** BIDV
* **Số tài khoản:** `6110710542`
* **Chủ tài khoản:** NGUYEN HOANG THE VI

---

## Giấy phép (License)

Dự án này được phát hành dưới giấy phép **GNU General Public License v3.0 (GPL-3.0)**. Bằng cách sử dụng dự án này, bạn đồng ý với các điều khoản và điều kiện được quy định trong giấy phép. Để biết thêm chi tiết, vui lòng xem tệp [LICENSE](../../LICENSE) trong kho lưu trữ này.

Về cơ bản, bạn được tự do sử dụng, sửa đổi và phân phối phần mềm này, miễn là bạn giữ nguyên giấy phép và công khai mã nguồn trong dự án của chính bạn. Thêm nữa, việc sử dụng mã nguồn hoặc sao chép các tính năng của Magic V2Ray trong phần mềm nguồn đóng có thể vi phạm điều khoản giấy phép.