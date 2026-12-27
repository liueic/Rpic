import { Clipboard, Scroll, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import {
  formatBytes,
  RpicApi,
  type AppSettings,
  type CompressionPreview,
  type CompressOptions,
  type EngineInfo,
  type HdrMode,
  type LinkFormat,
  type TargetFormat,
  type TyporaServerStatus,
} from "../api/rpicApi";
import { getFluentPalette } from "../theme/platformTheme";
import {
  FLUENT_EASE,
  FluentButton,
  FluentCard,
  FluentInfoBar,
  FluentPageEnter,
  FluentSectionTitle,
  FluentSliderRow,
  FluentTextBox,
  FluentToggleRow,
} from "../ui/FluentControls";
import { FluentIcon } from "../ui/FluentIcon";

export interface SettingsPageProps {
  settings: () => AppSettings;
  engineInfo: EngineInfo;
  typoraStatus: () => TyporaServerStatus;
  onUpdateSettings: (next: AppSettings) => Promise<void>;
}

const HDR_MODES: { id: HdrMode; title: string; subtitle: string }[] = [
  { id: "preserve", title: "自动保留 HDR（推荐）", subtitle: "HDR PNG 压为 10-bit PQ/HLG AVIF 或 16-bit HDR PNG；Ultra HDR 完整保留" },
  { id: "passthrough", title: "HDR 原图透传", subtitle: "检测到 HDR 照片/截图时跳过重编码，原样上传" },
  { id: "sdr", title: "转为标准 SDR", subtitle: "强制降为 8-bit SDR 格式" },
];

const TARGET_FORMATS: { id: TargetFormat; title: string; subtitle: string }[] = [
  { id: "webp", title: "WebP", subtitle: "画质与体积最佳平衡（推荐）" },
  { id: "avif", title: "AVIF", subtitle: "新一代极致压缩率" },
  { id: "jpeg", title: "JPEG", subtitle: "高兼容渐进式编码" },
  { id: "png", title: "PNG", subtitle: "oxipng 无损优化" },
  { id: "original", title: "保持原格式", subtitle: "不改后缀仅压缩优化" },
];

const MAX_DIM_PRESETS: { label: string; value: number | null }[] = [
  { label: "不限制", value: null },
  { label: "1280px", value: 1280 },
  { label: "1920px", value: 1920 },
  { label: "2560px", value: 2560 },
  { label: "3840px", value: 3840 },
];

const LINK_FORMATS: { id: LinkFormat; label: string }[] = [
  { id: "markdown", label: "Markdown" },
  { id: "url", label: "URL" },
  { id: "html", label: "HTML" },
  { id: "ubb", label: "UBB" },
  { id: "custom", label: "Custom" },
];

export function SettingsPage(props: SettingsPageProps) {
  const dryRunResult = signal<CompressionPreview | null>(null);
  const dryRunBusy = signal(false);
  const feedback = signal<{ kind: "info" | "success" | "error"; message: string } | null>(null);

  function patchCompress(patch: Partial<CompressOptions>) {
    const cur = props.settings();
    void props.onUpdateSettings({
      ...cur,
      compress: { ...cur.compress, ...patch },
    });
  }

  function patchApp(patch: Partial<AppSettings>) {
    const cur = props.settings();
    void props.onUpdateSettings({ ...cur, ...patch });
  }

  async function handleDryRunTest() {
    try {
      const path = await FileDialog.openFile({
        title: "选择一张本地图片测试当前压缩效果",
        filters: [
          {
            name: "图片文件",
            extensions: ["png", "jpg", "jpeg", "webp", "avif", "gif", "bmp", "svg"],
          },
        ],
      });
      if (!path) return;
      dryRunBusy.set(true);
      const res = await RpicApi.previewCompressionFile(path);
      dryRunResult.set(res);
      const hdrTag = res.isHdrInput
        ? res.hdrPreserved
          ? ` · HDR 已保留 (${res.hdrLabel ?? "HDR"})`
          : " · 已转为 SDR"
        : "";
      feedback.set({
        kind: "success",
        message: `本地压缩测试：${formatBytes(res.originalSize)} (${res.originalFormat}) → ${formatBytes(
          res.compressedSize
        )} (${res.outputFormat})，体积 ${
          res.savedPercent >= 0
            ? `-${res.savedPercent.toFixed(1)}%`
            : `+${Math.abs(res.savedPercent).toFixed(1)}%`
        }${hdrTag}`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    } finally {
      dryRunBusy.set(false);
    }
  }

  const compress = () => props.settings().compress;

  return (
    <FluentPageEnter>
      <View style={{ flex: 1, paddingHorizontal: 28, paddingVertical: 20, gap: 14 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ gap: 2, flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 22, fontWeight: "600", color: token("foreground") }}>
              压缩与设置
            </Text>
            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
              所有修改即时自动保存，下一次拖拽或粘贴上传立即生效
            </Text>
          </View>

          <View style={{ flexShrink: 0 }}>
            <FluentButton
              variant="standard"
              icon="compress"
              label={dryRunBusy() ? "试跑压缩中…" : "本地压缩试跑"}
              disabled={dryRunBusy()}
              onPress={() => void handleDryRunTest()}
            />
          </View>
        </View>

        <If when={feedback()}>
          {(fb) => (
            <FluentInfoBar
              kind={fb().kind}
              message={fb().message}
              onDismiss={() => feedback.set(null)}
            />
          )}
        </If>

        <Scroll style={{ flex: 1 }} contentStyle={{ gap: 10, paddingBottom: 24 }}>
          <FluentSectionTitle title="上传前图片压缩" />

          <FluentToggleRow
            icon="compress"
            title="启用上传前自动压缩"
            description="关闭时将直接上传原图（仍会自动生成本地 320px 相册缩略图）"
            checked={compress().enabled}
            onChange={(enabled) => patchCompress({ enabled })}
          />

          <If when={compress().enabled}>
            <View style={{ gap: 10 }}>
              {/* Target Output Format Cards */}
              <FluentCard style={{ padding: 14, gap: 10 }}>
                <Text style={{ fontSize: 13, fontWeight: "500", color: token("foreground") }}>
                  目标输出格式
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <Each of={TARGET_FORMATS} key={(f) => f.id}>
                    {(fmt) => {
                      const active = () => compress().targetFormat === fmt().id;
                      return (
                        <Button
                          selected={active()}
                          onPress={() => patchCompress({ targetFormat: fmt().id })}
                          style={{
                            minWidth: 132,
                            flex: 1,
                            paddingHorizontal: 12,
                            paddingVertical: 10,
                            borderRadius: 6,
                            backgroundColor: active()
                              ? getFluentPalette().dropActiveBg
                              : getFluentPalette().controlBg,
                            borderWidth: active() ? 1.5 : 1,
                            borderColor: active()
                              ? token("primary")
                              : getFluentPalette().controlBorder,
                            gap: 2,
                            cursor: "pointer",
                            transitionProperty: "background-color, border-color, transform",
                            transitionDuration: "130ms",
                            transitionTimingFunction: FLUENT_EASE,
                          }}
                          hoverStyle={{ borderColor: token("primary") }}
                          activeStyle={{ scale: 0.98 }}
                        >
                          <Text
                            style={{
                              fontSize: 13,
                              fontWeight: "600",
                              color: active() ? token("primary") : token("foreground"),
                            }}
                          >
                            {fmt().title}
                          </Text>
                          <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                            {fmt().subtitle}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </FluentCard>

              {/* Quality Slider (applicable to WebP / AVIF / JPEG / Original) */}
              <If when={compress().targetFormat !== "png" && !(compress().targetFormat === "webp" && compress().losslessWebp)}>
                <FluentSliderRow
                  icon="image"
                  title="压缩画质（Quality）"
                  description="数值越高画质越接近原图、文件越大；推荐 75–85"
                  value={compress().quality}
                  min={20}
                  max={100}
                  step={1}
                  valueLabel={`${compress().quality}%`}
                  onChange={(quality) => patchCompress({ quality })}
                />
              </If>

              {/* Format-specific controls */}
              <If when={compress().targetFormat === "webp"}>
                <FluentToggleRow
                  icon="image"
                  title="WebP 无损模式"
                  description="适合 UI 截图、图标和文字密集图，体积通常小于 PNG 且完全无损"
                  checked={compress().losslessWebp}
                  onChange={(losslessWebp) => patchCompress({ losslessWebp })}
                />
              </If>

              <If when={compress().targetFormat === "avif"}>
                <FluentSliderRow
                  icon="compress"
                  title="AVIF 编码速度档位"
                  description="数值越大编码越快（推荐 6–8）；数值越小压缩率更高但耗时更长"
                  value={compress().avifSpeed}
                  min={2}
                  max={10}
                  step={1}
                  valueLabel={`Speed ${compress().avifSpeed}`}
                  onChange={(avifSpeed) => patchCompress({ avifSpeed })}
                />
              </If>

              {/* Max Width Downscaling */}
              <FluentCard style={{ padding: 14, gap: 10 }}>
                <View style={{ gap: 2 }}>
                  <Text style={{ fontSize: 13, fontWeight: "500", color: token("foreground") }}>
                    最大宽度限制（等比 SIMD 缩放）
                  </Text>
                  <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                    超过此宽度的超大图会自动等比缩小（不会放大本来更小的图片）
                  </Text>
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <Each of={MAX_DIM_PRESETS} key={(p) => p.label}>
                    {(preset) => {
                      const active = () => compress().maxWidth === preset().value;
                      return (
                        <Button
                          selected={active()}
                          onPress={() => patchCompress({ maxWidth: preset().value })}
                          style={{
                            height: 28,
                            paddingHorizontal: 12,
                            borderRadius: 4,
                            backgroundColor: active()
                              ? token("primary")
                              : getFluentPalette().controlBg,
                            borderWidth: 1,
                            borderColor: active()
                              ? token("primary")
                              : getFluentPalette().controlBorder,
                            alignItems: "center",
                            justifyContent: "center",
                            cursor: "pointer",
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: active() ? "600" : "400",
                              color: active() ? token("primary-foreground") : token("foreground"),
                            }}
                          >
                            {preset().label}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </FluentCard>

              {/* HDR Preservation Policy */}
              <FluentCard style={{ padding: 14, gap: 10 }}>
                <View style={{ gap: 2 }}>
                  <Text style={{ fontSize: 13, fontWeight: "500", color: token("foreground") }}>
                    HDR 图像保留策略（BT.2020 PQ / HLG / Ultra HDR Gain Map）
                  </Text>
                  <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                    压缩 HDR 照片或 Windows 11 HDR 截图时避免高光灰暗与色域降级
                  </Text>
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <Each of={HDR_MODES} key={(m) => m.id}>
                    {(mode) => {
                      const active = () => (compress().hdrMode ?? "preserve") === mode().id;
                      return (
                        <Button
                          selected={active()}
                          onPress={() => patchCompress({ hdrMode: mode().id })}
                          style={{
                            minWidth: 180,
                            flex: 1,
                            paddingHorizontal: 12,
                            paddingVertical: 10,
                            borderRadius: 6,
                            backgroundColor: active()
                              ? getFluentPalette().dropActiveBg
                              : getFluentPalette().controlBg,
                            borderWidth: active() ? 1.5 : 1,
                            borderColor: active()
                              ? token("primary")
                              : getFluentPalette().controlBorder,
                            gap: 2,
                            cursor: "pointer",
                            transitionProperty: "background-color, border-color, transform",
                            transitionDuration: "130ms",
                            transitionTimingFunction: FLUENT_EASE,
                          }}
                          hoverStyle={{ borderColor: token("primary") }}
                          activeStyle={{ scale: 0.98 }}
                        >
                          <Text
                            style={{
                              fontSize: 13,
                              fontWeight: "600",
                              color: active() ? token("primary") : token("foreground"),
                            }}
                          >
                            {mode().title}
                          </Text>
                          <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                            {mode().subtitle}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </FluentCard>

              {/* Protection Toggles */}
              <FluentToggleRow
                icon="key"
                title="自动校正 EXIF 方向并剥离隐私信息"
                description="先按 EXIF Orientation 旋转像素防止竖拍倒转，再清除 GPS 与设备元数据"
                checked={compress().stripExif}
                onChange={(stripExif) => patchCompress({ stripExif })}
              />

              <FluentToggleRow
                icon="check"
                title="防变大保护"
                description="原格式优化时如果压缩后体积不降反增，自动回退上传原图"
                checked={compress().skipIfLarger}
                onChange={(skipIfLarger) => patchCompress({ skipIfLarger })}
              />

              <FluentToggleRow
                icon="gallery"
                title="智能透传动图 GIF 与矢量 SVG"
                description="避免将多帧动画 GIF 压成静态图，或将矢量 SVG 光栅化"
                checked={compress().passthroughAnimatedGif && compress().passthroughSvg}
                onChange={(v) =>
                  patchCompress({ passthroughAnimatedGif: v, passthroughSvg: v })
                }
              />
            </View>
          </If>

          <FluentSectionTitle title="输出链接与相册偏好" />

          <FluentCard style={{ padding: 14, gap: 10 }}>
            <Text style={{ fontSize: 13, fontWeight: "500", color: token("foreground") }}>
              默认复制链接格式
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <Each of={LINK_FORMATS} key={(f) => f.id}>
                {(fmt) => {
                  const active = () => props.settings().defaultLinkFormat === fmt().id;
                  return (
                    <Button
                      selected={active()}
                      onPress={() => patchApp({ defaultLinkFormat: fmt().id })}
                      style={{
                        height: 28,
                        paddingHorizontal: 12,
                        borderRadius: 4,
                        backgroundColor: active()
                          ? token("primary")
                          : getFluentPalette().controlBg,
                        borderWidth: 1,
                        borderColor: active()
                          ? token("primary")
                          : getFluentPalette().controlBorder,
                        alignItems: "center",
                        justifyContent: "center",
                        cursor: "pointer",
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: active() ? "600" : "400",
                          color: active() ? token("primary-foreground") : token("foreground"),
                        }}
                      >
                        {fmt().label}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>

            <FluentTextBox
              label="Custom 自定义链接模板"
              hint="支持变量：{url}（图片外链）、{alt} 或 {name}（文件名）"
              value={props.settings().customLinkTemplate}
              placeholder="![{alt}]({url})"
              onChange={(customLinkTemplate) => patchApp({ customLinkTemplate })}
            />
          </FluentCard>

          <FluentToggleRow
            icon="copy"
            title="上传成功后自动复制链接到剪贴板"
            description="多图批量上传时将所有外链按行合并复制"
            checked={props.settings().autoCopy}
            onChange={(autoCopy) => patchApp({ autoCopy })}
          />

          <FluentToggleRow
            icon="check"
            title="启用 SHA-256 重复图片检测（秒传复用已有外链）"
            description="上传前比对当前 S3 图床的本地记录，相同图片直接复用已有外链并跳过重复上传"
            checked={props.settings().deduplicateBySha256}
            onChange={(deduplicateBySha256) => patchApp({ deduplicateBySha256 })}
          />

          <FluentToggleRow
            icon="delete"
            title="相册删除时默认勾选「同步删除 S3 云端文件」"
            description="开启后在相册详情中删除图片会默认同步清理远端对象存储文件"
            checked={props.settings().deleteRemoteByDefault}
            onChange={(deleteRemoteByDefault) => patchApp({ deleteRemoteByDefault })}
          />

          <FluentSectionTitle title="桌面托盘、通知与快捷键" />

          <FluentToggleRow
            icon="cloud"
            title="关闭窗口时最小化到系统托盘"
            description="点击窗口关闭按钮时隐藏到系统托盘而非退出，保持内置 Typora 服务与全局快捷键持续可用"
            checked={props.settings().closeToTray}
            onChange={(closeToTray) => patchApp({ closeToTray })}
          />

          <FluentToggleRow
            icon="info"
            title="上传完成弹出系统通知"
            description="拖拽、粘贴或通过全局快捷键完成上传后弹出系统原生通知"
            checked={props.settings().enableNotifications}
            onChange={(enableNotifications) => patchApp({ enableNotifications })}
          />

          <FluentCard style={{ padding: 14, gap: 10 }}>
            <FluentTextBox
              label="全局快捷键粘贴上传"
              hint="在任意应用中按下此快捷键立即上传剪贴板截图（例如 ctrl+alt+u 或 mod+shift+u，留空可禁用）"
              value={props.settings().globalShortcut}
              placeholder="ctrl+alt+u"
              onChange={(globalShortcut) => patchApp({ globalShortcut })}
            />
          </FluentCard>

          <FluentSectionTitle title="Typora / PicGo 协议兼容" />

          <FluentToggleRow
            icon="plug"
            title="启用内置 Typora / PicGo 本地上传服务（HTTP）"
            description={
              props.typoraStatus().running
                ? `运行中：${props.typoraStatus().endpoint}（Typora 中直接选 PicGo (app) 或 Obsidian 插件即可对接）`
                : "开启后监听本地 36677 端口（POST /upload），完全兼容 Typora 与 PicGo 协议"
            }
            checked={props.settings().typoraServerEnabled}
            onChange={(typoraServerEnabled) => patchApp({ typoraServerEnabled })}
          />

          <FluentCard style={{ padding: 14, gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <FluentTextBox
                label="本地服务端口（PicGo 默认 36677）"
                value={String(props.settings().typoraServerPort || 36677)}
                placeholder="36677"
                onChange={(v) => {
                  const n = Number.parseInt(v, 10);
                  if (Number.isFinite(n) && n >= 1024 && n <= 65535) {
                    patchApp({ typoraServerPort: n });
                  }
                }}
                style={{ width: 200 }}
              />
              <FluentButton
                variant="standard"
                icon="copy"
                label="复制上传接口 URL"
                onPress={() => {
                  void Clipboard.writeText(props.typoraStatus().endpoint);
                  feedback.set({
                    kind: "success",
                    message: `已复制接口地址：${props.typoraStatus().endpoint}`,
                  });
                }}
                style={{ marginTop: 18 }}
              />
            </View>

            <View
              style={{
                padding: 10,
                borderRadius: 6,
                backgroundColor: getFluentPalette().badgeBg,
                gap: 6,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground") }}>
                  Typora「自定义命令」（即使关闭 Rpic 主窗口也能自动压缩并上传）
                </Text>
                <FluentButton
                  variant="accent"
                  icon="copy"
                  label="复制命令"
                  onPress={() => {
                    void Clipboard.writeText(props.typoraStatus().cliCommand);
                    feedback.set({
                      kind: "success",
                      message: `已复制 Typora 自定义命令：${props.typoraStatus().cliCommand}`,
                    });
                  }}
                  style={{ height: 26, paddingHorizontal: 10 }}
                />
              </View>
              <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                {props.typoraStatus().cliCommand}
              </Text>
              <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                在 Typora 偏好设置 → 图像 → 上传服务选择「Custom Command」，粘贴上方命令即可。
              </Text>
            </View>
          </FluentCard>

          <FluentSectionTitle title="关于与本地存储" />
          <FluentCard style={{ padding: 14, gap: 4 }}>
            <Text style={{ fontSize: 13, fontWeight: "600", color: token("foreground") }}>
              {`Rpic Core v${props.engineInfo.version} (${props.engineInfo.os} / ${props.engineInfo.arch})`}
            </Text>
            <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
              {`本地数据库与缩略图缓存目录：${props.engineInfo.dataDir || "系统默认应用数据目录"}`}
            </Text>
          </FluentCard>
        </Scroll>
      </View>
    </FluentPageEnter>
  );
}
