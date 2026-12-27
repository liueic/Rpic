# Rpic

> **PicList 的原生轻量化平替** —— 基于 [Native Shell (`nsh.dev`)](https://nsh.dev/) 与 Rust 构建的跨平台系统原生图床上传与 HDR/多格式压缩工具。

![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0067c0?style=flat-square)
![UI](https://img.shields.io/badge/UI-Native%20Shell%20v0.11.1%20(No%20WebView)-107c10?style=flat-square)
![Core](https://img.shields.io/badge/Core-Rust%202024%20%2B%20OpenDAL%20%2B%20SQLite-d83b01?style=flat-square)
![Typora](https://img.shields.io/badge/Typora-CLI%20%2B%20HTTP%2036677-6b4fbb?style=flat-square)

---

## 为什么选择 Rpic？

传统桌面图床工具大多基于 Electron，安装包动辄百余 MB、常驻内存高且界面与操作系统割裂。Rpic 使用 **NSH (`nsh.dev` Hybrid: TSX UI + Rust `rpic-native`)** 与独立 **Rust 核心引擎** 构建，彻底移除 Chromium/WebView，在三端呈现真正贴合系统原生的视觉与性能体验：

| 对比维度 | 传统 Electron 图床（PicList / PicGo） | **Rpic** |
| :--- | :--- | :--- |
| **渲染架构** | Chromium WebView + Node.js | **NSH 原生视图渲染（零 WebView）+ Rust 核心引擎** |
| **多平台原生观感** | 统一 Web 皮肤 | **Windows：Fluent 2（Mica Alt / 3px 弹簧指示条）**<br>**macOS：Apple HIG（Vibrancy / 交通灯融合侧栏）**<br>**Linux：GTK 4 / Libadwaita（原生明暗与分层表面）** |
| **图片压缩引擎** | JS / `sharp` 绑定 | **纯 Rust SIMD 管线**（`fast_image_resize` / `rav1e` / `oxipng` / `libwebp`），原生支持 **10-bit HDR AVIF、16-bit HDR PNG、Ultra HDR Gain Map、Display P3 ICC** |
| **本地相册（Gallery）** | JSON 文件加载远程图 | **SQLite (`rusqlite`) + 本地 320px WebP 缩略图缓存**，秒开、断网可查、支持多选批量操作与灯箱预览 |
| **Typora 集成** | 需启动主程序或配置 Node 环境 | **双模式原生兼容**：内置 `127.0.0.1:36677` HTTP 服务（兼容 PicGo-App / Obsidian）+ 独立轻量 `rpic-cli` 二进制 |

---

## 核心特性

### 1. 自定义 S3 对象存储（Apache OpenDAL 驱动）

- **全协议兼容**：基于 `opendal` (`services-s3`)，支持任意 S3 及 S3 兼容对象存储。
- **7 套开箱预设模板**：内置 **自定义 S3、Cloudflare R2、AWS S3、MinIO / 自建、阿里云 OSS (S3)、腾讯云 COS (S3)、七牛云 Kodo (S3)** 快捷模板。
- **精细控制**：支持 Virtual-Host / Path-Style 切换、自定义公开 CDN 域名、URL 处理后缀（如 `?x-oss-process=...`）与一键真实「测试连接」。
- **灵活路径模板**：默认 `rpic/{year}/{month}/{hash8}_{filename}.{ext}`，支持 `{year}`、`{month}`、`{day}`、`{timestamp}`、`{uuid}`、`{hash8}`、`{filename}`、`{ext}` 实时预览。
- **系统密钥库加密存储**：`SecretAccessKey` 优先写入操作系统原生密钥库（Windows Credential Manager / macOS Keychain / Linux Secret Service），不以明文暴露。

### 2. 多格式图片压缩与 HDR / 广色域全链路保留

所有解码、旋转、缩放与编码均在 Rust 后台线程池执行，绝不阻塞 UI：

| 能力 | 技术细节 |
| :--- | :--- |
| **多格式编码** | 支持输出 **WebP（有损 / 无损）**、**AVIF（`ravif` / `rav1e`）**、**JPEG（`jpeg-encoder`）**、**PNG（`oxipng` 无损优化）** 或 **保持原格式** |
| **智能预处理** | `fast_image_resize` SIMD（AVX2 / NEON）限宽限高缩放、EXIF Orientation 自动物理旋转校正与隐私元数据剥离、防变大自动回退、动图 GIF / 矢量 SVG 智能透传 |
| **HDR 10-bit PQ / HLG AVIF** | 自动识别 BT.2020 / Display P3 的 PQ（ST 2084）与 HLG 高动态范围输入，通过 `rav1e` + `avif-serialize` 编码为 **10-bit HDR AVIF** 并写入 `cICP` / `nclx` 色彩信息 |
| **16-bit HDR PNG** | 保留 16-bit 色深与 `cICP` / `cLLi` / `mDCv` 元数据的 HDR-safe PNG 无损优化 |
| **Ultra HDR Gain Map** | 自动检测 Google / Adobe Ultra HDR（`hdrgm` XMP）及 Apple ISO Gain Map JPEG，智能保护增益图不被压扁为 8-bit SDR |
| **Display P3 / ICC 色彩保留** | 自动提取输入 PNG（`iCCP`）与 JPEG（`APP2 ICC_PROFILE`）中的广色域 ICC 配置文件，在编码 SDR WebP 时封装标准 **WebP Extended Format (`VP8X` + `ICCP`)**，防止广色域偏色发灰 |
| **HDR 策略可选** | 支持 `preserve`（智能保留，默认）、`passthrough`（原样透传）、`sdr`（显式转 SDR）三档，并提供「本地压缩试跑」即时预览体积节省率 |

### 3. 本地相册（Gallery）与 SHA-256 秒传去重

- **本地缩略图秒开**：上传成功时同步在本地生成 320px WebP 缩略图并存入 SQLite，浏览历史零云端流量、离线可查。
- **搜索与筛选**：支持按文件名/链接搜索、按图床配置与格式筛选，顶部实时统计累计节省流量。
- **多选批量操作**：支持多选批量复制外链（按当前默认格式换行拼接）与批量删除（支持勾选「同时删除 S3 云端文件」），配备**两步内联安全删除确认**，防止误删。
- **全屏灯箱预览（Lightbox）**：点击详情图或「放大预览」进入全屏灯箱，展示原图尺寸、HDR/压缩状态徽标、上一张/下一张切换、`Esc` 关闭及快捷复制。
- **SHA-256 重复图片检测**：可在设置开启秒传去重，同图床重复图片直接复用已有外链并标记「秒传复用」。

### 4. 类 PicList 极速交互与桌面原生能力

- **全方式极速上传**：
  - 拖拽单图 / 多图 / 整个文件夹到窗口（3 并发队列 + 任务栏进度条 + 压缩前后体积对比 + 失败重试）
  - **直接从浏览器（Chrome / Edge 等）拖拽网页图片 URL** 自动拉取并压缩上传
  - 剪贴板粘贴截图（`Ctrl+V` / `Cmd+V`）与系统原生文件选择对话框
- **多格式自动复制**：内置 `Markdown`、`URL`、`HTML`、`UBB` 与 `Custom` 自定义模板（如 `![{alt}]({url})`），上传后自动写入剪贴板。
- **关闭到系统托盘（Close-to-Tray）**：点击窗口关闭按钮最小化至系统托盘常驻后台，保证内置 Typora HTTP 服务与全局快捷键持续可用；托盘菜单支持一键粘贴截图上传与彻底退出。
- **全局快捷键 & 系统通知**：支持配置全局快捷键（默认 `ctrl+alt+u`，可在设置自定义）在任意应用内一键上传剪贴板截图，上传完成发送原生系统通知。

### 5. Typora 双模式兼容（CLI + HTTP 36677）

Rpic 原生提供两种 Typora 接入方式，与 GUI **共享同一套 S3 配置、系统密钥库、压缩预设与 SQLite 相册**：

#### 模式 A：内置 HTTP 服务（兼容 Typora `PicGo (app)` 与 Obsidian）

Rpic 启动后默认监听 `http://127.0.0.1:36677`（端口可在「压缩与设置」修改），切回 Rpic 窗口时相册自动静默同步：

- **Typora 设置**：`偏好设置 → 图像 → 插入图片时选择「上传图片」→ 上传服务选择「PicGo (app)」`（无需修改默认端口 `36677`）。
- **Obsidian（Image Auto Upload 插件）**：上传接口填 `http://127.0.0.1:36677/upload`。
- **接口说明**：
  - `GET /health`（或 `/`、`/heartbeat`）：返回 `{"success":true,"app":"Rpic","protocol":"picgo-typora"}`
  - `POST /upload`：请求体 `{"list": ["/path/to/img1.png", ...], "profile_id": "可选"}`，返回 `{"success":true,"result":["https://..."]}`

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

### 6. 一键导入 PicList / PicGo 配置

在 **「S3 图床」** 页面点击 **「导入 PicList / PicGo」**，选择现有的 `data.json` 文件，即可自动解析 `picBed`（支持 `aws-s3`、`s3`、`aws-s3-plist`、`aliyun`、`tcyun`、`qiniu`）及 PicList 的 `uploader.<type>.configList` 多配置数组并导入保存。

---

## 仓库结构

```text
Rpic/
├── App.tsx                       # NSH 应用入口（窗口配置、系统托盘、全局快捷键、通知、生命周期同步）
├── App.test.tsx                  # NSH 无头端到端 UI 测试
├── nsh.json                      # NSH 应用元数据、明暗主题 CSS 变量与原生模块依赖
├── crates/                       # 独立 Rust 核心 Workspace（完全与 UI 解耦）
│   ├── Cargo.toml                # Workspace 成员与 dev/release 编译优化配置
│   ├── rpic-compress/            # 多格式压缩、EXIF 校正、SIMD 缩放、10-bit HDR AVIF、HDR PNG、Ultra HDR、Display P3 WebP ICC
│   ├── rpic-storage/             # 基于 Apache OpenDAL 的 S3 对象存储客户端与 URL 构建
│   ├── rpic-gallery/             # SQLite 历史索引、设置持久化、系统密钥库与本地缩略图缓存
│   ├── rpic-core/                # 并发上传管线、SHA-256 去重、URL 拉取、PicList 导入与 Typora HTTP 36677 服务
│   └── rpic-cli/                 # Typora Custom Command CLI、本地压缩基准测试与 SDR/HDR 样图生成器
├── ext/
│   └── rpic-native/              # NSH #[native_module("rpic-native")] 桥接层（Rust -> TSX 强类型异步 API）
├── src/
│   ├── api/rpicApi.ts            # 前端类型定义、S3 预设与原生桥接封装
│   ├── theme/platformTheme.ts    # Windows Fluent 2 / macOS HIG / Linux GTK 4 响应式 Design Tokens
│   ├── shell/AppShell.tsx        # 三端原生窗口外壳与弹簧侧边导航栏
│   ├── ui/                       # Fluent 2 原生质感控件与 Segoe Fluent Icons 图标集
│   └── pages/                    # UploadPage / GalleryPage / StoragePage / SettingsPage
├── .cargo/config.toml            # Windows MinGW 编译 quickjs-jit-sys 所需 Windows 10 API 宏
└── .github/workflows/ci.yml      # Windows / macOS / Linux 三端 CI 测试与发布打包流水线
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
# 1. 运行全部 Rust 核心 crate 单元测试（压缩 / HDR / Display P3 ICC / S3 / SQLite / Dedup / PicList 导入 / Typora 服务）
cargo test --manifest-path crates/Cargo.toml

# 2. NSH 静态检查（编译 rpic-native 并校验全部 TypeScript 类型）
nsh check

# 3. 运行 NSH 无头 UI 测试（App.test.tsx）
nsh test

# 4. 启动原生桌面应用（TSX 支持状态保留热重载）
nsh run
```

### 构建独立 CLI 与本地压缩测试

```bash
# 构建发布版 rpic-cli（已启用 strip + thin LTO 优化）
cargo build --manifest-path crates/Cargo.toml --release --bin rpic-cli

# 生成本地 SDR / 16-bit HDR PNG / Ultra HDR JPEG / SVG 测试样图到 test-assets/
./crates/target/release/rpic-cli gen-samples

# 本地压缩试跑（示例：将 16-bit BT.2020 PQ HDR PNG 压缩为 10-bit HDR AVIF）
./crates/target/release/rpic-cli compress test-assets/03-hdr-bt2020-pq-16bit.png --format avif --quality 80 --hdr preserve --out ./out
```

### 跨平台打包发布

```bash
# Windows（输出可执行目录与 .zip，可选 --format msix）
nsh package --target windows --out dist/windows

# macOS（--sign - 为 ad-hoc 签名；正式签名替换为 Developer ID）
nsh package --target macos --sign - --out dist/macos

# Linux（输出可执行目录、.desktop 与 .tar.gz；可选 --format appimage 或 --format deb）
nsh package --target linux --out dist/linux
```

### CI/CD 自动化流水线

仓库内置 [.github/workflows/ci.yml](.github/workflows/ci.yml)：
- **Push (`main` / `master`) 与 Pull Request**：在 Windows、macOS、Linux 三端自动运行 `rust-core`（`cargo test` + `rpic-cli` release 构建）与 `nsh-verify`（`nsh check` + `nsh test`）。
- **版本标签（`v*`）或手动触发（`workflow_dispatch`）**：在验证全部通过后自动执行 `package-release`，打包三端桌面应用并附带对应平台的 `rpic-cli` 二进制上传为构建产物。

---

## 更多文档

- 架构调研与演进路线图见 [PLAN.md](PLAN.md)。
