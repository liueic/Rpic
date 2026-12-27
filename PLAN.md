# Rpic 技术调研与开发计划（Plan）

> **定位**：基于 [Native Shell (`nsh.dev`)](https://nsh.dev/) 与 Rust 构建的轻量级、跨平台、系统原生图床上传与压缩工具，目标成为 **PicList 的原生轻量化平替**，支持 **Windows、macOS、Linux**。

---

## 1. 背景与目标

### 1.1 为什么平替 PicList？

| 维度 | PicList（现状） | Rpic（目标） |
| :--- | :--- | :--- |
| **底层技术** | Electron（Chromium + Node.js + `sharp`） | **NSH (`nsh.dev`) + Rust**（零 WebView、原生渲染管线） |
| **系统原生感** | Web 统一皮肤，非系统原生控件与材质 | **按 OS 适配原生设计语言**：Windows 遵循 **Fluent 2**（Mica/Acrylic）、macOS 遵循 **Apple HIG**（Vibrancy/Liquid Glass）、Linux 遵循 **GTK 4 / Adwaita** 风格 |
| **资源占用** | 安装包 ~100–200 MB，常驻内存 ~150–400 MB | 目标安装包 < 20–30 MB，空闲内存 < 40–60 MB，毫秒级冷启动 |
| **核心能力（v1）** | 功能繁杂（含大量插件、WebDAV、图床同步等） | 聚焦高频核心：**对象存储上传 + 上传前多格式压缩 + 本地相册（Gallery） + 拖拽/粘贴极速上传** |

### 1.2 第一版（v1）核心范围

1. **对象存储类图床上传**：支持 S3 及所有 S3 兼容存储（AWS S3、Cloudflare R2、MinIO、Backblaze B2 等）、阿里云 OSS、腾讯云 COS、七牛云 Kodo、又拍云 Upyun，支持多配置管理、自定义路径模板、自定义 CDN 域名与连接测试。
2. **上传前多格式压缩与处理**：支持输出为 **WebP（有损/无损）、AVIF、JPEG、PNG（无损优化）、保持原格式压缩**，支持质量调节、最大宽高限制、自动按 EXIF 校正方向并剥离隐私元数据（GPS/EXIF）、防变大保护（压缩后反而更大则回退原图）以及 GIF/SVG 智能透传。
3. **Gallery（本地相册管理）**：记录已上传图片的元信息与本地缩略图缓存，支持虚拟滚动网格浏览、搜索/筛选（按图床、格式、时间）、一键复制多种链接格式、大图详情预览、单条/批量删除（可选同步删除云端对象）。
4. **类 PicList 极速交互**：主页面提供显著的拖拽上传区，支持 **拖入文件/多图/文件夹**、**剪贴板粘贴截图（`Ctrl+V` / `Cmd+V`）**、**点击调用系统文件选择器**，上传完成后按所选格式（Markdown / URL / HTML / UBB / 自定义模板）自动复制链接。

---

## 2. 核心技术调研

### 2.1 Native Shell (`nsh.dev` / `longbridge/nsh`) 调研结论

NSH 是 Longbridge 开源的 Rust 驱动跨平台原生 UI 框架，其核心特性与本项目的匹配度如下：

- **真正的原生渲染后端（无 WebView）**：
  - **Windows**：`nsh-platform-windows`（Win32 + Direct2D / DirectWrite，支持 Windows 10 1809+ / Windows 11 原生 **Mica / Mica Alt / Acrylic** 窗口材质）。
  - **macOS**：`nsh-platform-macos`（AppKit + Core Animation + CoreText，支持 macOS 14+ 原生 `NSVisualEffectView` Vibrancy 与 `glassEffect`）。
  - **Linux**：`nsh-platform-linux`（GTK 4.14+ + Pango，保持干净的原生不透明表面与系统明暗主题同步）。
- **高性能核心引擎**：
  - 布局由 Rust 的 **Taffy**（Flexbox / Grid）在非主线程计算，响应式采用 **SolidJS 风格的细粒度 Signal**（组件只执行一次，状态变更直接精准更新原生视图属性，无虚拟 DOM diff 开销）。
- **已验证的关键桌面能力**：
  - **文件拖拽（File Drop）**：支持桌面文件拖入事件（`onFileDrop` / 拖放状态高亮与 dropped file paths 上报）。
  - **剪贴板图片**：支持跨平台读写文本与图片字节流（含 Windows 的 `PNG`/`CF_DIB` 回退处理）。
  - **自定义标题栏与窗口材质**：支持隐藏系统默认边框（`TitleBarStyle::Hidden`）、声明窗口拖动区域（`.window_drag(true/false)`）以及 Windows Mica/Acrylic 和 macOS Vibrancy 背景配置。
  - **桌面集成（`nsh/desktop`）**：提供原生系统托盘（`Tray`）、应用菜单栏（`MenuBar`）、右键上下文菜单及原生文件选择对话框。
  - **图片与大列表**：内置 `nsh_core::image::DiskCache` 与视口级虚拟列表/网格支持，适合 Gallery 高帧率滚动。
- **重要架构认知（`nsh/base` 无样式原则）**：
  - `nsh/base` 只提供无样式的行为、焦点、键盘导航与无障碍语义（类似 Radix / Base UI），**视觉样式完全由应用层的 Design Tokens（`cssVars`）和组件层掌控**。
  - 这对我们反而是**优势**：我们可以在同一套业务逻辑之上，通过平台感知的 Token 与 Shell 适配层，精准还原 **Windows Fluent 2**、**macOS HIG** 和 **Linux GTK 4 / Adwaita** 三套原生视觉体验。

### 2.2 NSH 开发模式选型：Hybrid（TSX UI + Rust `nshm`）vs Pure Rust

NSH 同时支持「TSX 前端 + Rust `nshm` 扩展模块」与「纯 Rust（`--template rust`）」两种架构，对比如下：

| 对比维度 | 方案 A：Hybrid（TSX + Tailwind UI + Rust `nshm` 核心）【推荐】 | 方案 B：Pure Rust（`nsh init --template rust`） |
| :--- | :--- | :--- |
| **渲染方式** | 100% 系统原生视图（Win32/AppKit/GTK4），**无 WebView** | 100% 系统原生视图（Win32/AppKit/GTK4），**无 WebView** |
| **运行时开销** | 仅嵌入轻量 QuickJS 沙箱（约 1–2 MB，远非 Electron） | 零 JS 引擎，体积和内存极限最小 |
| **UI 迭代效率** | **极高**：支持 `nsh run` 状态保留热重载 + Tailwind 类名 + `cssVars` 主题变量，打磨 Fluent 2 / macOS 视觉细节效率最高 | 偏慢：每次调边距/配色需重新触发 Rust 编译 |
| **类型安全** | `nsh` 自动从 Rust `#[native_module]` 生成 `.nsh/types/*.d.ts`，`nsh check` 静态校验 | 单一语言完全类型安全，无跨边界序列化 |
| **数据传递开销** | 大文件/图片字节**完全留在 Rust 侧**（仅传递文件路径、压缩统计与状态 JSON），无性能瓶颈 | 直接内存引用 |
| **长期扩展性** | 天然支持 NSH 的 `.nshpkg` 沙箱插件生态（未来可扩展自定义图床/脚本） | 扩展插件需自行设计机制 |

> **建议**：优先采用 **方案 A（Hybrid：TSX UI + Rust `nshm` 核心）** —— UI 层的 Fluent 2 / macOS / Linux 三套视觉打磨效率远高于纯 Rust，同时所有重活（图片解码压缩、对象存储上传、SQLite 相册、系统密钥链）全部放在 Rust Workspace 中，兼具原生性能与高效开发体验。  
> *(如果你强烈偏好 100% 纯 Rust 单一工具链、不要任何 TypeScript 文件，也可以在开工前切换为方案 B，底层 `crates/rpic-*` 架构 100% 复用不变。)*

### 2.3 PicList 界面与交互参考分析

调研 PicList 的主界面与核心交互，提炼出用户最习惯的效率路径，并剔除臃肿项：

1. **整体布局**：左侧可折叠导航栏 + 右侧主内容区。v1 精简为 4 个清晰入口：
   - **上传（Upload）** — 默认首页
   - **相册（Gallery）** — 历史记录与外链管理
   - **图床（Storage）** — 对象存储配置管理
   - **压缩与设置（Compression & Settings）** — 压缩预设、命名模板、应用偏好
2. **上传页核心结构（对标 PicList 并增强）**：
   - **顶部栏**：当前激活的对象存储配置下拉切换（如 `Cloudflare R2 · 个人博客`）+ 当前压缩预设胶囊（如 `WebP · 质量 80 · 限宽 1920px`，点击可快速开关/切换）。
   - **中央拖拽区（Drop Zone）**：大面积虚线框，支持拖入图片/文件夹、粘贴剪贴板截图、点击选文件；拖入悬停时触发高亮与原生视觉反馈。
   - **底部输出格式栏**：`Markdown` / `URL` / `HTML` / `UBB` / `Custom` 单选分段控件 + 「上传后自动复制」开关。
   - **实时任务与压缩反馈条**：直接展示本次队列进度与**压缩前后体积对比**（例如：`screenshot.png 2.4 MB → 186 KB WebP (-92.3%)`），每条记录支持一键复制外链与失败重试。
3. **相册页核心结构**：
   - 顶部搜索框 + 图床/格式筛选 + 排序 + 批量选择工具栏（批量复制链接、批量删除、同步删云端开关）。
   - 响应式的虚拟滚动缩略图网格，点击打开右侧检查器/灯箱预览（展示原图/压缩后尺寸、体积节省率、存储路径、所有格式快捷复制按钮）。

---

## 3. 跨平台原生设计方案（Multi-OS Visual Adaptation）

Rpic 通过 **「共享交互逻辑 + 平台感知 Design Tokens + 平台专属 Window Shell」** 实现一套代码在不同系统下呈现地道原生观感：

### 3.1 Windows：Fluent 2 设计规范

严格参考 [Fluent 2 Design System](https://fluent2.microsoft.design/)：

- **材质与层次（Materials）**：
  - 主窗口底层启用 Windows 11 原生 **Mica**（`Mica Alt` 用于侧边导航区域），使窗口随桌面壁纸自然着色，失焦时自动回退中性色（Windows 10 自动优雅降级为不透明纯色表面）。
  - 弹出菜单、下拉选择、Tooltip 使用 **Acrylic** 磨砂材质。
  - 内容区使用 Fluent 2 的浅浮层卡片（`LayerFillColorDefault` + 极细 1px 顶部高光描边 + `8px` 圆角）。
- **窗口框架与导航（Chrome & NavigationView）**：
  - 隐藏默认标题栏（`TitleBarStyle::Hidden`），左侧展示应用图标与标题，右侧保留 Windows 标准最小化/最大化/关闭按钮，标题栏空白区启用 `.window_drag(true)`。
  - 左侧采用 Fluent 2 **NavigationView**：支持展开/折叠为图标模式；选中项左侧带标志性的 **3px 垂直强调色指示条（Accent Pill）**。
- **网格、字体与配色**：
  - 严格采用 Fluent 2 的 **4px 基准间距体系（4x Ramp）**。
  - 字体栈：`Segoe UI Variable`（Text / Display / Small）。
  - 遵循系统浅色/深色模式自动切换，并同步 Windows 系统主题强调色（Accent Color）。

### 3.2 macOS：Apple HIG 原生体验

- **材质与层次**：
  - 透明窗口 + `NSVisualEffectView`（侧边栏使用 `sidebar` / `underWindowBackground` Vibrancy 材质，支持 macOS 新版 Liquid Glass 效果）。
- **窗口框架与导航**：
  - 原生左上角红黄绿交通灯（Traffic Lights）自然融入半透明侧边栏顶部，配合 Unified Toolbar 顶部工具栏。
  - 左侧采用 macOS **Source List** 风格：分组标题 + 整行圆角胶囊选中态（Rounded Pill Highlight），`SplitView` 分隔。
- **字体与原生交互**：
  - 字体栈：`SF Pro`（系统默认），遵循 macOS 习惯快捷键（`⌘V` 粘贴上传、`⌘O` 选择文件、`⌘,` 打开设置、`⌘C` 复制外链），集成原生顶部 `MenuBar` 与状态栏图标。

### 3.3 Linux：GTK 4 / Libadwaita 风格

- **材质与层次**：依托 `nsh-platform-linux`（GTK 4.14+），采用干净的高对比度不透明分层表面（HeaderBar + Sidebar + Content Canvas），不强行做易碎的合成器模糊，兼容 Wayland 与 X11。
- **视觉规范**：遵循 Libadwaita 间距与圆角卡片语言（`8px`/`12px`），自动同步桌面环境的 Light / Dark 偏好（FreeDesktop Portal）。

---

## 4. 系统架构与模块设计

### 4.1 总体分层架构

```mermaid
flowchart TB
    subgraph UI["UI 层 (NSH TSX + Tailwind + Multi-OS Design Tokens)"]
        Shell["Platform Shell (Fluent 2 / macOS HIG / GTK 4)"]
        UploadPage["上传页 (拖拽 / 粘贴 / 队列)"]
        GalleryPage["相册页 (虚拟网格 / 预览 / 筛选)"]
        StoragePage["图床配置页 (多配置 / 测试连接)"]
        CompressPage["压缩与设置页 (格式预设 / 模板)"]
    end

    subgraph Bridge["NSH Native Bridge (ext/rpic-native · #[native_module])"]
        API["Typed Async Commands & Progress Signals"]
        OS["Desktop Hooks (FileDrop / Clipboard / Dialog / Tray / Keychain)"]
    end

    subgraph Core["Rust 核心引擎 (UI 无关，可独立测试/复用)"]
        Orchestrator["rpic-core (上传管道 / 并发队列 / 路径模板 / 链接格式化)"]
        Compress["rpic-compress (解码 / EXIF校正 / SIMD缩放 / 多格式编码)"]
        Storage["rpic-storage (Apache OpenDAL 统一对象存储抽象)"]
        Gallery["rpic-gallery (SQLite 历史索引 + 本地缩略图磁盘缓存)"]
    end

    UI --> Bridge
    Bridge --> Orchestrator
    Bridge --> Gallery
    Orchestrator --> Compress
    Orchestrator --> Storage
    Orchestrator --> Gallery
```

### 4.2 核心 Rust Crate 选型与技术细节

#### 1. 对象存储引擎（`crates/rpic-storage`）
采用 **Apache OpenDAL (`opendal`)** 作为统一对象存储访问层，避免为每家云厂商重复手写签名与 HTTP 协议：

| 对象存储服务 | OpenDAL 接入方式 | 说明 |
| :--- | :--- | :--- |
| **AWS S3 / MinIO / Backblaze B2 / DigitalOcean Spaces** | `services-s3` | 原生支持自定义 Endpoint、Region、Path-Style / Virtual-Host 模式 |
| **Cloudflare R2** | `services-r2` / `services-s3` | 内置 R2 Endpoint 模板（`https://<account_id>.r2.cloudflarestorage.com`）+ 强制自定义公开域名提示 |
| **阿里云 OSS** | `services-oss` | 原生阿里云签名驱动，支持自定义加速域名 / CDN 域名 |
| **腾讯云 COS** | `services-cos` / S3 兼容 | 支持 `cos.<region>.myqcloud.com` 与原生 Bucket/AppId 配置模板 |
| **七牛云 Kodo** | S3 兼容（`services-s3`） | 预置七牛各区域 S3 Endpoint（华东/华北/华南/北美等）；如遇非 S3 场景可按需补轻量原生上传适配器 |
| **又拍云 Upyun** | `services-upyun` | OpenDAL 原生驱动支持读/写/删 |

- **凭据安全**：配置元数据（Bucket、Region、Endpoint、自定义域名、路径模板）存为本地配置文件（`config.json` / SQLite），敏感的 `SecretAccessKey` / `Password` 优先存入系统原生密钥库（`keyring` crate：Windows Credential Manager / macOS Keychain / Linux Secret Service），并保留「便携模式 / 加密本地存储」回退选项。
- **路径与命名模板**：支持 `{year}`, `{month}`, `{day}`, `{timestamp}`, `{uuid}`, `{hash8}`, `{filename}`, `{ext}` 等占位符（例如：`img/{year}/{month}/{hash8}_{filename}.{ext}`）。
- **连接自检**：每个配置提供「测试连接」按钮（上传极小临时探针文件并删除，同时校验自定义 CDN 域名可达性）。

#### 2. 图片压缩与格式转换管线（`crates/rpic-compress`）

处理流水线（全程在 Rust 后台线程池 `tokio::task::spawn_blocking` / `rayon` 并发执行，绝不阻塞 UI）：

```mermaid
flowchart LR
    Input["输入图片 (文件路径 / 剪贴板字节)"] --> Sniff["魔数识别格式"]
    Sniff -->|SVG / 动图 GIF| Pass["智能透传 (可选跳过压缩)"]
    Sniff -->|静态位图| Decode["解码 (image crate)"]
    Decode --> Orient["读取 EXIF Orientation 并物理旋转校正"]
    Orient --> Resize["可选缩放 (fast_image_resize SIMD: AVX2 / NEON)"]
    Resize --> Encode["目标格式编码"]
    Encode --> Guard{"防变大检测\n(仅原格式优化或开启时)"}
    Guard -->|压缩后更小| Out["输出压缩后字节 + 新扩展名 + Content-Type"]
    Guard -->|压缩后更大| Fallback["回退原始字节"]
```

编码器 crate 选型（兼顾压缩率、画质与 Windows/macOS/Linux 跨平台编译体验）：

| 目标格式 | 推荐 Crate | 压缩模式与参数 | 跨平台构建评估 |
| :--- | :--- | :--- | :--- |
| **WebP** | `webp`（内置 `libwebp` 源码，由 `cc` 编译） | 支持**有损（Quality 1–100）**与**无损**模式，画质/体积综合最佳 | 零外部系统依赖，MSVC / Clang / GCC 均可直接静态编译 |
| **AVIF** | `ravif`（纯 Rust `rav1e`） | 质量 1–100 + 速度档位（默认 `speed = 6` 平衡耗时与压缩率） | **100% 纯 Rust**，无 C 依赖 |
| **PNG** | `oxipng`（+ 可选 `imagequant` 有损色板） | 无损优化级别 1–6、自动降色深、安全剥离非必要 Chunk | `oxipng` **100% 纯 Rust**，多线程极快 |
| **JPEG** | `jpeg-encoder`（纯 Rust）或 `mozjpeg`（可选 feature） | 质量 1–100、渐进式（Progressive）、4:2:0 色度子采样 | v1 默认 `jpeg-encoder` 保证三端零坑编译，后续可开启 `mozjpeg` 提升 5–10% 压缩率 |
| **缩放** | `fast_image_resize` | Lanczos3 / Mitchell / Bilinear，运行时自动检测 SSE4.1/AVX2/NEON | **100% 纯 Rust**，性能业界标杆 |

> **细节兜底**：在剥离 EXIF 隐私信息前，必须先读取 `Orientation` 标签并旋转像素（`kamadak-exif`），避免手机竖拍照片上传后倒转 90°。

#### 3. 相册与本地数据层（`crates/rpic-gallery`）

- **数据库**：`rusqlite`（启用 `bundled` 特性，零外部 SQLite 依赖），数据存于系统标准应用目录（Windows `%APPDATA%/Rpic`，macOS `~/Library/Application Support/Rpic`，Linux `$XDG_DATA_HOME/rpic`）。
- **核心表结构（`uploads`）**：
  - `id` (UUID), `profile_id` (所属图床配置), `provider_type` (s3/r2/oss/cos/upyun)
  - `object_key` (云端对象路径，用于同步删除), `public_url` (完整访问外链)
  - `original_name`, `original_format`, `original_size_bytes`
  - `uploaded_format`, `uploaded_size_bytes`, `width`, `height`
  - `thumb_path` (本地 320px WebP 缩略图路径), `sha256` (可用于重复上传提示)
  - `tags` (JSON 数组，预留标签筛选), `created_at`
- **本地缩略图缓存**：上传成功时同步在本地生成一张 ~15 KB 的 320px 缩略图。Gallery 浏览时优先加载本地缩略图，实现**秒开、零云端流量消耗、断网可查历史**。

---

## 5. 推荐仓库目录结构

```text
Rpic/
├── PLAN.md                      # 本开发计划文档
├── nsh.json                     # NSH 应用配置（窗口尺寸、权限、多平台 Backdrop、主题）
├── Cargo.toml                   # Rust Workspace 根配置
├── package.json                 # (若选 Hybrid) TS 工具配置（无需运行 Node 服务端）
├── crates/
│   ├── rpic-core/               # 领域模型、配置管理、路径模板、链接格式化、并发上传管线
│   ├── rpic-compress/           # 图片解码、EXIF 校正、SIMD 缩放、WebP/AVIF/PNG/JPEG 编码
│   ├── rpic-storage/            # 基于 OpenDAL 的统一对象存储客户端与厂商预设
│   └── rpic-gallery/            # SQLite 历史记录仓库 + 本地缩略图缓存管理
├── ext/
│   └── rpic-native/             # NSH #[native_module] 桥接层（异步命令、进度推送、Keyring）
├── src/                         # NSH UI 层
│   ├── theme/
│   │   ├── tokens.ts            # 统一语义 Token 定义
│   │   ├── fluent2.json         # Windows Fluent 2 浅/深色 Token（4px 网格、Mica 层次）
│   │   ├── macos.json           # macOS Apple HIG 浅/深色 Token（Vibrancy、SF 风格）
│   │   └── linux.json           # Linux GTK 4 / Adwaita 浅/深色 Token
│   ├── shell/
│   │   ├── AppShell.tsx         # 平台路由壳（自动按 OS 选用对应窗口与侧边栏规范）
│   │   ├── WindowsShell.tsx     # Fluent 2 自定义标题栏 + NavigationView
│   │   ├── MacOSShell.tsx       # 交通灯融合侧边栏 + Unified Toolbar
│   │   └── LinuxShell.tsx       # HeaderBar + Split Sidebar
│   ├── components/              # 平台适配基础控件（Button, Card, DropZone, Switch, Slider, Toast）
│   └── pages/
│       ├── UploadPage.tsx       # 拖拽/粘贴/文件选择上传首页 + 压缩对比队列
│       ├── GalleryPage.tsx      # 虚拟滚动相册网格 + 筛选 + 详情抽屉
│       ├── StoragePage.tsx      # 对象存储多配置 CRUD + 测试连接
│       └── SettingsPage.tsx     # 压缩格式预设、命名模板、链接格式与通用设置
└── .github/workflows/           # 后续补齐三端 CI/CD 打包流水线
```

---

## 6. 分阶段实施路线图

### Phase 0：环境搭建与 NSH 桌面能力 Spike（概念验证）
- [x] 安装 `nsh` CLI (`v0.11.1`) 并初始化 Hybrid (`--template mixed`) 项目骨架。
- [x] 解决 Windows MinGW (`x86_64-pc-windows-gnu`) 编译 `quickjs-jit-sys` 所需的 Windows 10 头文件宏（`.cargo/config.toml` 配置 `CFLAGS_x86_64_pc_windows_gnu = "-D_WIN32_WINNT=0x0A00"`）。
- [x] 验证 `ext/rpic-native` 的 `#[native_module]` 异步调用（`blocking` 线程池、`Vec<u8>` 零拷贝映射 `Uint8Array`）并通过 `nsh check` 与 `nsh test`。
- [x] Windows 11 原生 Fluent 2 / WinUI 3 外壳（Mica Alt、自定义标题栏、Segoe Fluent Icons、弹簧滑块 NavigationView、页面切入动效）真机跑通。

### Phase 1：Rust 核心引擎实现与单元测试（无 UI 依赖）
- [x] **`rpic-compress`**：实现解码 + EXIF 自动旋转 + `fast_image_resize` SIMD 缩放 + WebP / AVIF (`ravif`) / JPEG (`jpeg-encoder`) / PNG (`oxipng`) 编码 + 防变大回退 + GIF/SVG 透传 + 320px 缩略图生成（4/4 单测通过）。
- [x] **`rpic-storage`**：集成 `opendal 0.53` (`services-s3`, `rustls`)，实现自定义 S3 `put_object`、`delete_object`、`test_connection` 与 Virtual-Host / Path-Style / 自定义域名 URL 拼接。
- [x] **`rpic-gallery`**：完成 SQLite (`rusqlite` bundled) 历史表、配置表、设置表迁移、CRUD、筛选检索、OS Keychain (`keyring`) 密钥加密与本地缩略图缓存。
- [x] **`rpic-core`**：串联「压缩 → 上传 → 缩略图 → 入库 → 格式化外链」异步并发管线与本地压缩试跑能力。

### Phase 2：三端原生设计体系与上传首页（MVP 可用）
- [x] 建立 **Fluent 2（Windows）**、**Apple HIG（macOS）**、**GTK 4（Linux）** 三套 Token 与 `AppShell` 骨架。
- [x] 实现 **S3 图床配置页（StoragePage）**：多配置 CRUD、7 套对象存储快填模板、全字段自定义、路径模板实时预览、Keychain 密钥存储与一键真实「测试连接」。
- [x] 实现 **上传首页（UploadPage）**：顶部 S3 目标快切 + 压缩预设入口、中央拖拽上传区（多图/文件夹拖入、点击选文件、`Ctrl+V` 粘贴截图）、任务栏进度条、底部 `Markdown / URL / HTML / UBB / Custom` 切换与自动复制、压缩前后体积对比与失败重试。

### Phase 3：相册（Gallery）与精细化压缩设置
- [x] 实现 **相册页（GalleryPage）**：SQLite 历史检索、格式筛选、累计节省流量统计、本地缩略图秒开网格、右侧详情预览抽屉（多格式快捷复制、浏览器打开、可选同步删 S3 云端文件）。
- [x] 实现 **压缩与设置页（SettingsPage）**：目标格式卡片、画质/AVIF 速度滑块、最大宽度限制、EXIF 自动校正剥离、防变大保护、GIF/SVG 透传、**本地压缩试跑** 与自定义链接模板。

### Phase 4：桌面体验打磨、HDR 全链路与跨平台发布
- [x] 系统托盘（`nsh/desktop` Tray）：支持托盘提示计数、点击唤起主窗、托盘菜单快捷「粘贴剪贴板截图并上传」与退出。
- [x] HDR / 广色域全链路保留：10-bit HDR AVIF (`rav1e` + `avif-serialize`)、16-bit HDR PNG、Ultra HDR Gain Map 保护、Display P3 WebP (`VP8X` + `ICCP`)。
- [x] Typora 双模式接入（内置 HTTP `127.0.0.1:36677` + 独立 `rpic-cli`）、SHA-256 秒传去重与 PicList / PicGo `data.json` 一键导入。
- [x] GitHub Actions 三端 CI 验证与自动打包流水线（`.github/workflows/ci.yml`）与 Windows 本地 Release 独立打包（`nsh package --target windows` + `rpic-cli.exe`）。
- [ ] macOS / Linux 真机视觉专项验收（持续跟进）。

### Phase 5：v2 能力跃迁（已完成）
- [x] **S3 存储与缓存增强（`rpic-storage` / `rpic-core` / `StoragePage`）**：对象上传支持 `Cache-Control` 响应头（默认 `public, max-age=31536000, immutable` + 快捷预设 + SQLite 自动无损迁移）；路径模板新增 `{sha256}`、`{sha256_32}`、`{sha256_16}`、`{md5}`、`{md5_16}` 及一键预设。
- [x] **Typora / PicGo HTTP 36677 协议完备化（`rpic-core::server`）**：在既有 JSON `list` 基础上，新增空请求体/`{}`/`{"list":[]}` 自动读取剪贴板图片上传（`arboard`）与纯 Rust `multipart/form-data` 单/多文件二进制上传（最高 50 MiB）。
- [x] **压缩引擎 v2（`rpic-compress` / `rpic-cli` / `SettingsPage`）**：
  - 10-bit HDR AVIF 色度子采样可选 `4:2:0`（默认，快且小）与 `4:4:4`（锐利文字）；
  - 目标体积上限（`maxFileSizeKb` / `--max-kb`，有界二分画质 + 渐进降采样）；
  - 纯 Rust 图片文字水印（`ab_glyph` + 位图回退，6 种位置、透明度/字号/颜色、16-bit HDR 与 HDR PNG 元数据块保留）；
  - HEIC / HEIF 系统原生解码回退（Windows WIC / macOS `sips` / Linux `heif-convert` 或 `ffmpeg`）。
- [x] **相册原生虚拟化分页（`GalleryPage`）**：升级为 NSH 原生 `<List>` 虚拟网格 + `PAGE_SIZE = 60` 增量分页、自适应列数、多选批量复制/删除与灯箱临近末尾预取。
- [x] **云端存储桶浏览器（`CloudBrowserPage` + `AppShell` 5 视图）**：支持 S3 前缀目录浏览、缩略图预览、复制外链、两步删除以及单图/整目录同步到本地相册。
- [x] **两阶段可取消上传与置顶悬浮上传小窗（`UploadPage` / `MiniDropWindow` / `rpic-native`）**：拆分「压缩处理中…」与「上传中…」阶段，支持单任务即时取消与重试；新增紧凑置顶悬浮上传小窗（支持拖入文件/文件夹/URL 与点击粘贴剪贴板）。
- [x] **开机自启、启动静默托盘与配置备份/S3 相册双向同步（`App.tsx` / `SettingsPage` / `rpic-core`）**：接入 `Application.setLaunchAtLogin` 与启动最小化托盘；支持 JSON 配置与相册备份恢复（默认隐藏密钥并安全保留旧密钥）以及基于 `.rpic-sync/gallery-index.json` 的 S3 相册双向合并同步。

---

## 7. 潜在风险与应对策略

| 风险点 | 影响 | 缓解策略 |
| :--- | :--- | :--- |
| **NSH 框架较新且迭代快** | 部分桌面原生 API（如复杂拖拽反馈、Mica Alt 细节、GTK4 兼容性）可能存在边界问题 | 1) 在 **Phase 0 Spike** 阶段第一时间逐项实测验证；2) 锁定 `nsh` 版本号；3) 核心引擎全部在 `crates/rpic-*` 中保持与 UI 解耦，任何时候都无框架绑定风险 |
| **Windows / Linux 跨平台编译 C 依赖（如 `libwebp`）** | 若缺少工具链可能导致构建失败 | `webp` crate 内置 C 源码通过 `cc` 自动编译（只需标准 MSVC/GCC/Clang）；AVIF (`ravif`)、PNG (`oxipng`)、JPEG (`jpeg-encoder`)、缩放 (`fast_image_resize`) 全部选用**纯 Rust** 实现，最小化 C 编译风险 |
| **各家对象存储的 Endpoint / 域名差异** | 用户容易填错 Endpoint、Region 或 Path-Style 导致上传失败或外链 404 | 内置各主流厂商预设表单（引导必填项并自动拼标准 Endpoint），并提供「一键测试连接」给出明确排错提示 |
| **AVIF 编码耗时较长** | 大尺寸截图转 AVIF 若速度参数太低会卡顿数秒 | 默认使用 `ravif` 较快档位（`speed = 6`）+ 后台并发队列 + 进度状态反馈，并默认推荐 **WebP** 作为平衡速度与压缩率的默认选项 |

---

## 8. 已确认决策记录

1. **NSH 开发模式**：已确认采用 **方案 A（Hybrid：TSX + Tailwind UI + Rust `nshm` 核心）**。
2. **首个验证与开发平台**：已确认优先在 **Windows** 上推进（从 Phase 0 开始，先跑通 Fluent 2 Mica 窗口 + 拖拽/剪贴板粘贴 Spike），保持跨平台目录与平台适配架构，后续平滑扩展至 macOS / Linux。
3. **v1 优先对象存储**：以 **通用 S3 及 S3 兼容协议（支持用户完全自定义 Endpoint、Region、Bucket、Path-Style/Virtual-Host、自定义访问域名、路径模板等）** 作为第一优先级的开箱即用主力配置（天然覆盖 AWS S3、Cloudflare R2、MinIO、七牛 S3、腾讯云 COS S3、Backblaze B2、自建对象存储等），同时底层保留 Apache OpenDAL 扩展能力。
