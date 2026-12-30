# Rpic

<p align="center">
  <img src="assets/icon.png" width="128" height="128" alt="Rpic Icon" />
</p>

> **PicList 的原生轻量化平替** —— 基于 [Native Shell (`nsh.dev`)](https://nsh.dev/) 与 Rust 构建的跨平台系统原生图床上传与 HDR/多格式压缩工具。

![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0067c0?style=flat-square)
![UI](https://img.shields.io/badge/UI-Native%20Shell%20v0.11.1%20(No%20WebView)-107c10?style=flat-square)
![Core](https://img.shields.io/badge/Core-Rust%202024%20%2B%20OpenDAL%20%2B%20SQLite-d83b01?style=flat-square)
![Typora](https://img.shields.io/badge/Typora-CLI%20%2B%20HTTP%2036677-6b4fbb?style=flat-square)

---

## 界面预览（macOS）

| 上传主页（Liquid Glass 侧栏） | 本地相册（AVIF -96%） |
| :---: | :---: |
| ![上传主页](docs/screenshots/macos-upload.png) | ![本地相册](docs/screenshots/macos-gallery.png) |

| 图床配置 · S3 对象存储 | 图床配置 · S.EE |
| :---: | :---: |
| ![S3 对象存储](docs/screenshots/macos-storage-s3.png) | ![S.EE](docs/screenshots/macos-storage-see.png) |

| 图床配置 · HTTP POST（NodeImage 预设） | 系统设置 |
| :---: | :---: |
| ![HTTP POST](docs/screenshots/macos-storage-http.png) | ![系统设置](docs/screenshots/macos-settings.png) |

---

## 为什么选择 Rpic？

传统桌面图床工具大多基于 Electron，安装包动辄百余 MB、常驻内存高且界面与操作系统割裂。Rpic 使用 **NSH (`nsh.dev` Hybrid: TSX UI + Rust `rpic-native`)** 与独立 **Rust 核心引擎** 构建，彻底移除 Chromium/WebView，在三端呈现真正贴合系统原生的视觉与性能体验：

| 对比维度 | 传统 Electron 图床（PicList / PicGo） | **Rpic** |
| :--- | :--- | :--- |
| **渲染架构** | Chromium WebView + Node.js | **NSH 原生视图渲染（零 WebView）+ Rust 核心引擎** |
| **多平台原生观感** | 统一 Web 皮肤 | **Windows：Fluent 2（Mica Alt / 3px 弹簧指示条）**<br>**macOS：Apple HIG（Vibrancy / 交通灯融合侧栏）**<br>**Linux：GTK 4 / Libadwaita（原生明暗与分层表面）** |
| **图片与视频处理** | JS / `sharp` 绑定 | **纯 Rust SIMD 管线**（`fast_image_resize` / `rav1e` / `oxipng` / `libwebp` / `ab_glyph`），原生支持 **10-bit HDR AVIF（4:2:0 / 4:4:4）、目标体积上限、文字水印、HEIC/HEIF 解码、16-bit HDR PNG、Ultra HDR Gain Map、Display P3 ICC**，并支持 **MP4/MOV/WebM/M4V/MKV/AVI 视频透传上传** |
| **相册与云端管理** | JSON 文件加载远程图 | **SQLite (`rusqlite`) + 原生虚拟化 `<List>` 增量分页 + 本地 320px WebP 缩略图缓存 + 多图床云端浏览器（S3 / WebDAV / GitHub / S.EE）+ 云端相册双向同步** |
| **Typora / Obsidian 集成** | 需启动主程序或配置 Node 环境 | **双模式原生兼容**：内置 `127.0.0.1:36677` HTTP 服务（支持 JSON / 空体剪贴板 / `multipart/form-data`）+ 独立轻量 `rpic-cli` 二进制 |

---

## 核心特性

### 1. 多 Provider 可插拔存储架构（S3 / WebDAV / GitHub / S.EE / 通用 HTTP POST）

Rpic 已将存储层抽象为统一的 `StorageProfile` + `ProviderKind` + `ProviderCapabilities` 架构，内置 **5 类存储后端**；所有图床密钥（S3 `SecretAccessKey` / WebDAV 密码或 Bearer Token / GitHub PAT / S.EE `API Token` / HTTP `API Key`）均优先存入操作系统原生密钥库（Windows Credential Manager / macOS Keychain / Linux Secret Service）。其中 **S3 / WebDAV / GitHub** 基于 **Apache OpenDAL** 统一共享 **`TimeoutLayer`（请求/IO 超时保护）+ `RetryLayer`（指数退避 + Jitter 自动重试）** 与全局 `reqwest::Client` 连接池：

| Provider | 上传 | 云端浏览 | 删除远端 | 连接测试 | 相册索引同步 | 说明 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **S3 对象存储** (`s3`) | ✅ | ✅ | ✅ | ✅ | ✅ | 基于 Apache OpenDAL (`services-s3`)，共享 `TimeoutLayer` + `RetryLayer`；内置 **Cloudflare R2、AWS S3、MinIO、阿里云 OSS、腾讯云 COS、七牛云 Kodo、自定义 S3** 共 7 套预设；支持 Virtual-Host / Path-Style、自定义 CDN 域名、URL 后缀与 `Cache-Control` 强缓存预设 |
| **WebDAV** (`webdav`) | ✅ | ✅ | ✅ | ✅ | ✅ | 基于 Apache OpenDAL (`services-webdav`)，共享 `TimeoutLayer` + `RetryLayer`；适配 **Nextcloud、ownCloud、Alist / OpenList、坚果云、NAS 与 Nginx/Apache WebDAV**；支持 Basic Auth / Bearer Token、自定义工作根目录与公网/CDN 访问域名映射 |
| **GitHub** (`github`) | ✅ | ✅ | ✅ | ✅ | ✅ | 基于 Apache OpenDAL (`services-github`)，共享 `TimeoutLayer` + `RetryLayer`；通过 GitHub Contents API + Personal Access Token 上传与管理仓库图片，支持自定义目录前缀与 **jsDelivr / 自定义 CDN 域名** 映射 |
| **S.EE 官方 API** (`see`) | ✅ | ✅ | ✅ | ✅（只读） | — | 对齐官方 [sdotee/sdk.rs](https://github.com/sdotee/sdk.rs) 规范（`Authorization: <api_key>`）：上传 `POST /file/upload`（可选 `domain` 与 `is_private=1`）、浏览 `GET /files?page=`、删除 `GET /file/delete/{hash}`、只读 `GET /file/domains` 零配额校验 Token 并列出可用域名 |
| **通用 HTTP POST/PUT** (`http`) | ✅ | — | — | — | — | 适配任意 `multipart/form-data` 上传接口，内置 **NodeImage** 与 **自定义 HTTP POST** 预设；支持自定义请求方法、文件字段名、鉴权 Header 与前缀、动态增删请求头/表单字段（值内可用 `{secret}`），以及点分 JSON 路径提取（如 `links.direct`、`image_id`、`data.0.url`，留空支持纯文本 URL） |

- **灵活路径模板与哈希变量**（S3 / WebDAV / GitHub）：默认 `{year}/{month}/{day}/{md5}.{ext}`，支持 `{year}`、`{month}`、`{day}`、`{timestamp}`、`{uuid}`、`{sha256}`、`{sha256_32}`、`{sha256_16}`、`{md5}`、`{md5_16}`、`{hash8}`、`{filename}`、`{ext}`（哈希与日期变量兼容大写写法）实时预览。
- **向后兼容**：SQLite `profiles` 表无损迁移（保留全部旧列），旧版扁平 S3 备份 JSON 可自动识别升级；「云端桶」页针对不支持目录列举的图床会自动展示友好提示。

### 2. 图片压缩引擎 v2 与视频透传上传

所有解码、旋转、缩放、水印绘制、编码与视频容器嗅探均在 Rust 后台线程池执行，绝不阻塞 UI：

| 能力 | 技术细节 |
| :--- | :--- |
| **多格式编码** | 支持输出 **WebP（有损 / 无损）**、**AVIF（`ravif` / `rav1e`）**、**JPEG（`jpeg-encoder`）**、**PNG（`oxipng` 无损优化）** 或 **保持原格式** |
| **视频透传上传** | 原生识别并直传 **MP4 / MOV / WebM / M4V / MKV / AVI** 短视频与媒体文件（按文件头与扩展名嗅探对应 `Content-Type`，跳过图片解码、零转码保留原画质），支持拖入上传、文件选择器、批量文件夹展开与本地相册记录 |
| **智能预处理** | `fast_image_resize` SIMD（AVX2 / NEON）限宽限高缩放、EXIF Orientation 自动物理旋转校正与隐私元数据剥离、防变大自动回退、动图 GIF / 矢量 SVG 智能透传 |
| **10-bit HDR AVIF（4:2:0 / 4:4:4）** | 自动识别 BT.2020 / Display P3 的 PQ（ST 2084）与 HLG 输入，通过 `rav1e` + `avif-serialize` 编码为 **10-bit HDR AVIF** 并写入 `cICP` / `nclx`；色度子采样可选 **`4:2:0`（默认，快且小，提速 2–3×）** 或 **`4:4:4`（锐利文字/细节）** |
| **目标体积上限（`maxFileSizeKb` / `--max-kb`）** | 可在设置页快捷选择 `不限制 / 200 KB / 500 KB / 1 MB / 2 MB` 或自定义 KB 上限；针对有损 WebP / AVIF / JPEG / 10-bit HDR AVIF 自动执行有界二分画质调节（最低 Q20，最多 5 轮）及必要时渐进 `0.75×` 降采样，精准控制输出体积 |
| **纯 Rust 图片文字水印** | 基于 `ab_glyph` 加载系统字体（内置可扩展 5×7 位图字体兜底），支持自定义文字、**6 种位置**（`右下角`/`左下角`/`右上角`/`左上角`/`居中`/`平铺`）、透明度（`10%–100%`）、字号（`12px–72px`）与颜色预设（白/黑/浅灰/金），带柔和暗影并原生兼容 **16-bit HDR 图像**与 HDR PNG 元数据块保留 |
| **HEIC / HEIF 原生系统解码** | 自动识别 ISOBMFF `heic` / `heix` / `hevc` / `hevx` / `mif1` / `msf1` 文件（精准排除 AVIF），通过操作系统原生解码回退（Windows WIC / macOS `sips` / Linux `heif-convert` 或 `ffmpeg`）无感转码后进入压缩与上传管线，同时支持上传对话框与「本地压缩试跑」 |
| **16-bit HDR PNG / Ultra HDR / Display P3 ICC** | 保留 16-bit 色深与 `cICP` / `cLLi` / `mDCv` 元数据；自动识别 Google / Adobe Ultra HDR（`hdrgm` XMP）及 Apple ISO Gain Map JPEG；自动提取 PNG/JPEG 中的广色域 ICC 并在 SDR WebP 中封装标准 `VP8X` + `ICCP`，防止偏色发灰 |
| **HDR 策略可选** | 支持 `preserve`（智能保留，默认）、`passthrough`（原样透传）、`sdr`（显式转 SDR）三档，并提供「本地压缩试跑」即时预览体积节省率 |
| **零拷贝与单次解码加速** | 不透明图像自动走 RGB 快路径（WebP `from_rgb` + `thread_level = 1`、AVIF `encode_rgb` + `rgb::FromSlice` 零拷贝、JPEG 直传 `as_raw()`、SIMD `Rgb8` 缩放）；两阶段上传在 Phase 1 同一次解码中复用生成 320px 缩略图；`crates/Cargo.toml` 与 `ext/rpic-native/Cargo.toml` 均对编解码依赖开启 dev `opt-level = 3` |

**实测压缩基准**（`1333×2000`，`357 KB` sRGB JPEG，release 模式）：

| 格式 / 参数 | 耗时 | 输出体积 | 节省率 |
| :--- | :---: | :---: | :---: |
| JPEG q80 | 21.6 ms | 271 KB | 23.9% |
| WebP q80 (`method=4`) | 160.9 ms | 123 KB | 65.4% |
| AVIF q80 (`speed=6`，默认) | 1137.6 ms | 105 KB | 70.5% |
| AVIF q80 (`speed=9`) | 478.8 ms | 111 KB | 68.9% |
| AVIF q80 (`speed=10`) | 225.1 ms | 122 KB | 65.7% |

### 3. 本地相册（Gallery）虚拟化分页与 SHA-256 秒传去重

- **原生虚拟化 `<List>` 增量分页**：相册网格基于 NSH 原生虚拟化 `<List>` 组件构建，每页按 **`PAGE_SIZE = 60`** 增量加载，滚动到底自动拉取下一页，并根据窗口宽度与右侧详情抽屉状态自适应列数，海量图片下保持低内存与流畅帧率。
- **本地缩略图秒开**：上传成功时同步在本地生成 320px WebP 缩略图并存入 SQLite，浏览历史零云端流量、离线可查。
- **搜索、筛选与多选批量操作**：支持按文件名/链接搜索、按格式筛选，顶部实时统计累计节省流量；支持多选批量复制外链（按当前默认格式换行拼接）与批量删除（支持勾选「同时删云端」），配备**两步内联安全确认**，防止误删。
- **全屏灯箱预览（Lightbox）**：点击详情图或「放大预览」进入全屏灯箱，展示原图尺寸、HDR/压缩状态徽标、上一张/下一张切换（临近末尾自动预取下一页）、`Esc` 关闭及快捷复制。
- **SHA-256 重复图片检测**：开启后同图床重复图片直接秒传复用已有外链。

### 4. 云端文件浏览器（`云端桶`）

侧边栏内置独立 **「云端桶」** 页面，直接管理和浏览 **S3 / WebDAV / GitHub / S.EE** 中的线上文件：

- **多配置与目录前缀导航**：支持切换任意已保存的图床配置；S3 / WebDAV / GitHub 支持按文件夹前缀逐级进入、面包屑跳转或点击「上级」返回，S.EE 支持分页浏览历史记录，均支持当前列表关键字过滤（不支持列举的 HTTP POST 图床自动展示友好提示）。
- **在线预览与快捷操作**：内置图片缩略预览、文件体积与修改时间展示，支持按当前默认链接格式一键「复制链接」、「浏览器打开」以及两步内联确认「删除」云端对象。
- **反向同步到本地相册**：支持对单张云端图片点击「同步到相册」，或点击顶部 **「一键同步当前目录图片到相册」** 将已有云端图片批量纳入本地 SQLite Gallery 管理。

### 5. 两阶段可取消上传、置顶悬浮上传小窗与桌面原生集成

- **两阶段可取消上传管线**：
  - 上传队列（3 并发 + 任务栏进度条 + 历史上限自动裁剪与准备缓存 10 分钟 TTL 回收）拆分为 **阶段 1「压缩处理中…」** 与 **阶段 2「上传中…（展示压缩前后体积与节省率）」**，任务进行中随时可点击 **「取消」** 中止当前项（不会误报错误），并支持一键 **「重试」**。
  - 支持拖入单图 / 多图 / 短视频（`MP4`/`MOV`/`WebM`/`M4V`/`MKV`/`AVI`）/ 文件夹、直接拖入浏览器网页图片 URL、剪贴板粘贴截图（`Ctrl+V` / `Cmd+V`）及原生文件选择对话框（含 `.heic` / `.heif` 与视频格式）。
- **置顶悬浮上传小窗（`悬浮上传窗`）**：
  - 可通过侧边栏底部「悬浮上传窗」按钮、系统托盘菜单或设置页随时开启紧凑置顶悬浮面板（`268×162`，不占任务栏）。
  - 支持直接将图片、视频、文件夹或网页图片链接拖到悬浮窗，或点击悬浮窗一键粘贴剪贴板图片，实时显示 `压缩中…` / `上传中…` / `已上传并复制` 状态。
- **多格式自动复制**：内置 `Markdown`、`URL`、`HTML`、`UBB` 与 `Custom` 自定义模板（如 `![{alt}]({url})`），上传后自动写入剪贴板。
- **开机自启、托盘常驻与全局快捷键**：
  - 设置页支持一键开启 **「开机自动启动 Rpic」** 与 **「启动时静默最小化到系统托盘」**。
  - 点击主窗口关闭按钮默认最小化到系统托盘常驻后台，保证内置 Typora HTTP 服务与全局快捷键（默认 `ctrl+alt+u`，可自定义）持续可用；托盘菜单支持打开主窗口、开关悬浮上传窗、粘贴并上传剪贴板与退出。

### 6. 配置备份/恢复与云端相册双向同步

在 **「压缩与设置 → 配置备份与相册云同步」** 中支持：

- **配置与相册一键备份/恢复**：导出/导入包含图床配置、压缩与桌面设置、相册记录的完整 JSON 备份；导出时**默认不包含密钥**（可按需勾选「导出备份时包含密钥」），导入同 ID 配置且密钥留空时自动保留本机已存密钥。
- **云端相册双向同步**：一键将本地相册索引与当前默认 **S3 / WebDAV / GitHub** 图床中的 **`.rpic-sync/gallery-index.json`**（以 `Cache-Control: no-cache` 写入）执行双向合并同步，自动剥离本机缩略图路径并在界面汇报拉取 / 推送 / 总条目数，轻松跨设备共享图床历史。

### 7. Typora / PicGo / Obsidian 双模式兼容（CLI + HTTP 36677）

Rpic 原生提供两种接入方式，与 GUI **共享同一套 S3 配置、系统密钥库、压缩预设与 SQLite 相册**：

#### 模式 A：内置 HTTP 服务（兼容 Typora `PicGo (app)` 与 Obsidian）

Rpic 启动后默认监听 `http://127.0.0.1:36677`（端口可在「压缩与设置」修改），切回 Rpic 窗口时相册自动静默同步：

- **Typora 设置**：`偏好设置 → 图像 → 插入图片时选择「上传图片」→ 上传服务选择「PicGo (app)」`（无需修改默认端口 `36677`）。
- **Obsidian（Image Auto Upload 插件）**：上传接口填 `http://127.0.0.1:36677/upload`。
- **接口说明**：
  - `GET /health`（或 `/`、`/heartbeat`）：返回 `{"success":true,"app":"Rpic","protocol":"picgo-typora"}`
  - `POST /upload` 支持三种负载格式：
    1. **JSON 文件列表**：`{"list": ["/path/to/img1.png", ...], "profile_id": "可选"}`，返回 `{"success":true,"result":["https://..."]}`
    2. **空请求体剪贴板上传**：空请求体、`{}` 或 `{"list": []}` 时，自动读取操作系统剪贴板图片编码为 `clipboard.png` 并经压缩管线上传，返回 `{"success":true,"result":["https://..."]}`
    3. **`multipart/form-data` 二进制上传**：直接上传一个或多个图片表单字段（最高 50 MiB，支持标准及 RFC 5987 `filename*` 文件名），返回 `{"success":true,"result":["https://..."]}`

#### 模式 B：独立命令行 `rpic-cli`（Typora Custom Command）

无需保持 Rpic 桌面窗口运行，适合轻量无后台场景：

- **Typora 设置**：`偏好设置 → 图像 → 上传服务选择「Custom Command（自定义命令）」`，命令填写：
  ```text
  # Windows
  "C:\path\to\rpic-cli.exe" upload

  # macOS / Linux
  /path/to/rpic-cli upload
  ```
  > 提示：直接填写 `"C:\path\to\rpic-cli.exe"`（不带 `upload` 子命令）同样支持，裸文件路径参数默认执行上传并按 Typora 协议输出 `Upload Success:` 与外链列表。

### 8. 一键导入 PicList / PicGo 配置

在 **「图床配置」** 页面点击 **「导入 PicList / PicGo」**，选择现有的 `data.json` 文件，即可自动解析 `picBed`（支持 `aws-s3`、`s3`、`aws-s3-plist`、`aliyun`、`tcyun`、`qiniu`）及 PicList 的 `uploader.<type>.configList` 多配置数组并导入保存。

---

## 仓库结构

```text
Rpic/
├── App.tsx                       # NSH 应用入口（主窗与悬浮上传窗、系统托盘、开机自启、全局快捷键、通知、生命周期同步）
├── App.test.tsx                  # NSH 无头端到端 5 视图集成测试
├── nsh.json                      # NSH 应用元数据（v0.1.1）、明暗主题 CSS 变量与原生模块依赖
├── codemagic.yaml                # Codemagic macOS arm64 (mac_mini_m2) 标签自动打包与 PrettyDMG 发布流水线
├── crates/                       # 独立 Rust 核心 Workspace（完全与 UI 解耦）
│   ├── Cargo.toml                # Workspace 成员与 dev/release 编译优化配置
│   ├── rpic-compress/            # 多格式压缩、EXIF 校正、SIMD 缩放、10-bit HDR AVIF (4:2:0/4:4:4)、目标体积上限、纯 Rust 水印、HEIC 解码、Display P3 WebP ICC 与视频透传识别（MP4/MOV/WebM/M4V/MKV/AVI）
│   ├── rpic-storage/             # 可插拔 5 Provider 存储层（opendal_shared.rs 共享 TimeoutLayer+RetryLayer、s3.rs、webdav.rs、github.rs、see.rs、http.rs）
│   ├── rpic-gallery/             # SQLite 历史索引、多 Provider 配置表无损迁移、系统密钥库与本地缩略图缓存
│   ├── rpic-core/                # 两阶段并发上传管线、SHA-256 去重与模板、云端浏览/同步、备份恢复、PicList 导入与 Typora HTTP 36677 服务
│   └── rpic-cli/                 # Typora Custom Command CLI、本地压缩基准测试（含 HDR 色度/体积上限/水印参数）与 SDR/HDR 样图生成器
├── ext/
│   └── rpic-native/              # NSH #[native_module("rpic-native")] 桥接层（单例 RpicCore、两阶段上传 TTL 回收、取消任务、云端浏览与同步导出 API）
├── src/
│   ├── api/rpicApi.ts            # 前端类型定义、5 类 Provider 预设（S3 / WebDAV / GitHub / S.EE / NodeImage / HTTP POST）与原生桥接封装
│   ├── theme/platformTheme.ts    # Windows Fluent 2 / macOS HIG / Linux GTK 4 响应式 Design Tokens
│   ├── shell/
│   │   ├── AppShell.tsx          # 三端原生窗口外壳、可拖拽侧边栏与悬浮窗开关
│   │   └── MiniDropWindow.tsx    # 置顶悬浮上传小窗（拖入图片/视频/文件夹/URL + 点击粘贴剪贴板）
│   ├── ui/                       # 原生质感控件与图标集（含 macOS SF Symbols）
│   └── pages/
│       ├── UploadPage.tsx        # 两阶段可取消上传队列、历史上限裁剪、拖拽/粘贴/文件选择（含视频直传）与外链自动复制
│       ├── GalleryPage.tsx       # NSH 原生虚拟化 <List> 分页相册、多选批量操作、详情抽屉与灯箱
│       ├── CloudBrowserPage.tsx  # 云端文件浏览器（支持 S3 / WebDAV / GitHub / S.EE；对不支持列举的 HTTP 图床自动降级提示）
│       ├── StoragePage.tsx       # 多 Provider 配置窗口（S3 / WebDAV / GitHub / S.EE / HTTP POST 预设、curl 预览与 PicList 导入）
│       └── SettingsPage.tsx      # 独立设置窗口（压缩 v2、开机自启、Typora 服务、备份恢复与云端相册双向同步）
├── scripts/
│   ├── release.sh                # 本地 macOS arm64 一键 PrettyDMG 打包、内嵌 rpic-cli、拉取 Windows 产物并签发 Release 脚本
│   └── dmg_settings.py           # dmgbuild PrettyDMG 窗口布局与 Retina 背景配置
├── assets/
│   ├── icon.png                  # 1024×1024 应用图标（macOS / Windows / Linux 打包共用）
│   └── dmg-background.png        # 1320×800 @2x macOS PrettyDMG 安装器背景图
├── docs/screenshots/             # macOS AppKit 原生渲染截图
├── .cargo/config.toml            # Windows MinGW 编译 quickjs-jit-sys 所需 Windows 10 API 宏
└── .github/workflows/ci.yml      # GitHub Actions 测试、Windows 发布打包与双端更新清单签名流水线
```

---

## 本地开发、测试与打包

### 环境准备

1. **Rust 工具链**：Rust 1.85+（项目使用 `edition = "2024"`）。
2. **NSH CLI (`v0.11.1`)**：
   ```bash
   # macOS / Linux
   curl -fsSL https://nsh.dev/install.sh | sh

   # Windows (PowerShell)
   irm https://nsh.dev/install.ps1 | iex
   ```
3. **Linux 额外依赖（Ubuntu 24.04+ / Debian）**：
   ```bash
   sudo apt-get update
   sudo apt-get install -y \
     libgtk-4-dev libpango1.0-dev libcairo2-dev libgdk-pixbuf-2.0-dev \
     libglib2.0-dev libgraphene-1.0-dev pkg-config libdbus-1-dev libsecret-1-dev
   ```
4. **Windows 工具链说明**：同时支持 `x86_64-pc-windows-msvc` 与 `x86_64-pc-windows-gnu`（仓库 `.cargo/config.toml` 已内置 MinGW 所需的 `-D_WIN32_WINNT=0x0A00` 配置）。

### 运行测试与本地开发

```bash
# 1. 运行全部 Rust 核心 crate 单元测试（压缩/HDR/水印/HEIC/S3/SQLite/两阶段上传/备份同步/HTTP multipart）
cargo test --manifest-path crates/Cargo.toml

# 2. NSH 静态检查（编译 rpic-native 并校验全部 TypeScript 类型）
nsh check

# 3. 运行 NSH 无头 UI 测试（App.test.tsx 5 视图集成测试 + rpic-native 单测）
nsh test

# 4. 启动原生桌面应用（TSX 支持状态保留热重载）
nsh run
```

### 构建独立 CLI 与本地压缩测试

```bash
# 构建发布版 rpic-cli（已启用 strip + thin LTO 优化）
cargo build --manifest-path crates/Cargo.toml -p rpic-cli --release

# 生成本地 SDR / 16-bit HDR PNG / Ultra HDR JPEG / SVG 测试样图到 test-assets/
./crates/target/release/rpic-cli gen-samples

# 示例 1：将 16-bit BT.2020 PQ HDR PNG 压缩为 10-bit HDR AVIF（可选 --hdr-chroma 420 或 444）
./crates/target/release/rpic-cli compress test-assets/03-hdr-bt2020-pq-16bit.png \
  --format avif --quality 80 --hdr preserve --hdr-chroma 420 --out ./out

# 示例 2：限制输出体积不超过 300 KB 并叠加文字水印
./crates/target/release/rpic-cli compress test-assets/01-photo-sdr.png \
  --format webp --quality 85 --max-kb 300 --watermark "© Rpic" --out ./out
```

`rpic-cli compress` 完整参数：
- `--format / -f <webp|avif|jpeg|png|original>`：目标输出格式
- `--quality / -q <1-100>`：有损压缩画质（默认 `80`）
- `--speed <1-10>`：AVIF 编码速度（默认 `6`；`9` 可提速约 2.4×，`10` 可提速约 5×）
- `--hdr <preserve|passthrough|sdr>`：HDR 处理策略
- `--hdr-chroma <420|444>`：10-bit HDR AVIF 色度子采样（`420` 更快更小，`444` 保留完整色度细节）
- `--max-kb <KB>`：目标文件体积上限（`0` 表示不限制）
- `--watermark <TEXT>`：叠加纯 Rust 文字水印（默认右下角）
- `--out / -o <dir>`：输出压缩后的图片到指定目录

### 跨平台打包发布（含 Windows 独立便携包）

```powershell
# Windows：构建独立 Release CLI + NSH 便携包（输出 Rpic.exe 运行目录与 Rpic.zip，可选 --format msix）
cargo build --manifest-path crates/Cargo.toml -p rpic-cli --release
nsh package --target windows --out dist/windows
Copy-Item crates/target/release/rpic-cli.exe dist/windows/rpic-cli.exe
```

```bash
# macOS（--sign - 为 ad-hoc 签名；正式签名替换为 Developer ID）
nsh package --target macos --sign - --out dist/macos

# Linux（输出可执行目录、.desktop 与 .tar.gz；可选 --format appimage 或 --format deb）
nsh package --target linux --out dist/linux
```

> 说明：Windows 打包产物默认生成在 `dist/windows/` 下（已在 `.gitignore` 中忽略，不会误提交至 Git），包含可直接运行的便携目录、`.zip` 归档包以及独立的 `rpic-cli.exe`。

### CI/CD 自动化流水线与 Release 自动更新

仓库采用 **GitHub Actions + Codemagic + 本地 PrettyDMG 发布脚本** 协同构建与签名：

- **GitHub Actions ([.github/workflows/ci.yml](.github/workflows/ci.yml))**：
  - **Push (`main` / `master`) 与 Pull Request**：在 Windows 与 Linux (`ubuntu-latest`) 上自动运行 `rust-core`（`cargo test` + `rpic-cli` release 构建）与 `nsh-verify`（`nsh check` + `nsh test`）。
  - **推送版本标签（`v*`）**：构建 **Windows (`x86_64`)** 便携包（自动将 `rpic-cli.exe` 打入 `Rpic.exe` 同级目录）与独立 `rpic-cli.exe` 并上传到 GitHub Release；当 macOS 与 Windows 双端更新归档均就绪后，`sign-release` 任务自动使用 GitHub Secret `NSH_UPDATER_SECRET_KEY` 调用 `nsh update-manifest` 签发 **`latest.json` + `latest.json.sig`** 及 `SHA256SUMS.txt`（亦支持 `workflow_dispatch` 手动指定 `sign_tag` 触发）。
- **Codemagic macOS 打包 ([codemagic.yaml](codemagic.yaml))**：
  - 仅监听 `v*` 标签在 Apple Silicon (`mac_mini_m2`) 上运行，构建 `rpic-cli` 与 ad-hoc 签名的 **macOS (`arm64`)** `.app`（内嵌 `rpic-cli` 于 `Rpic.app/Contents/MacOS/`），通过 `sips` + `tiffutil` 生成 Retina `@1x/@2x` 背景并调用 `dmgbuild`（[scripts/dmg_settings.py](scripts/dmg_settings.py)）输出 PrettyDMG 样式安装包 `Rpic-<ver>-macos-arm64.dmg`、更新归档 `.tar.gz` 与独立 `rpic-cli`，上传至 GitHub Release 后自动触发 GitHub Actions 的 `sign-release` 完成双端更新清单签名。
- **本地 PrettyDMG 发布脚本 ([scripts/release.sh](scripts/release.sh))**：
  - 支持在本地 Apple Silicon Mac 上一键完成 `rpic-cli` 编译、`nsh package`、内嵌 CLI 重签名、Retina PrettyDMG 镜像制作、自动拉取 GitHub Actions 的 Windows 产物、使用本机密钥签发 `latest.json` / `SHA256SUMS.txt` 并上传到 GitHub Release：
    ```bash
    # 本地完整打包并发布指定版本（自动拉取同标签 Windows 产物）
    ./scripts/release.sh v0.1.1

    # 仅本地试跑 PrettyDMG 打包，不上传 GitHub Release
    RPIC_DRY_RUN=1 ./scripts/release.sh v0.1.1
    ```
- **发布产物与应用内更新**：
  - **macOS**：`Rpic-<ver>-macos-arm64.dmg`（PrettyDMG 拖拽安装到 `/Applications`，内嵌 `rpic-cli`）、更新归档 `.tar.gz`、`rpic-cli-<ver>-macos-arm64`
  - **Windows**：`Rpic-<ver>-windows-x86_64.zip`（含嵌入式图标的 `Rpic.exe` 与 `rpic-cli.exe` 便携包兼更新归档）、`rpic-cli-<ver>-windows-x86_64.exe`
  - 应用内支持启动时静默检查更新，也可从菜单栏「文件 → 检查更新…」或「设置 → 备份与关于 → 检查更新…」手动触发。

发布新版本：
```bash
git tag v0.1.1
git push origin v0.1.1
```

---

## 更多文档

- 架构调研与演进路线图见 [PLAN.md](PLAN.md)。
