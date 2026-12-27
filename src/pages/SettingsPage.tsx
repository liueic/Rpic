import { Clipboard, Scroll, signal, Text, token, View } from "nsh";
import { Button, Slider, Switch } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import {
  DEFAULT_WATERMARK_OPTIONS,
  formatBytes,
  RpicApi,
  type AppSettings,
  type CompressionPreview,
  type CompressOptions,
  type EngineInfo,
  type HdrChroma,
  type HdrMode,
  type LinkFormat,
  type TargetFormat,
  type TyporaServerStatus,
  type WatermarkOptions,
  type WatermarkPosition,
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
  onDataSynced?: () => Promise<void>;
}

const HDR_MODES: { id: HdrMode; title: string; subtitle: string }[] = [
  { id: "preserve", title: "自动保留 HDR（推荐）", subtitle: "HDR PNG 压为 10-bit PQ/HLG AVIF 或 16-bit HDR PNG；Ultra HDR 完整保留" },
  { id: "passthrough", title: "HDR 原图透传", subtitle: "检测到 HDR 照片/截图时跳过重编码，原样上传" },
  { id: "sdr", title: "转为标准 SDR", subtitle: "强制降为 8-bit SDR 格式" },
];

const HDR_CHROMA_MODES: { id: HdrChroma; title: string; subtitle: string }[] = [
  { id: "yuv420", title: "4:2:0 快且小（推荐，提速 2–3×）", subtitle: "标准 10-bit HDR 色度采样，编码速度更快、体积更小" },
  { id: "yuv444", title: "4:4:4 锐利文字", subtitle: "全色度分辨率保留，适合含细小彩色文字的 HDR 截图" },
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

const MAX_FILE_SIZE_PRESETS: { label: string; value: number | null }[] = [
  { label: "不限制", value: null },
  { label: "200 KB", value: 200 },
  { label: "500 KB", value: 500 },
  { label: "1 MB", value: 1024 },
  { label: "2 MB", value: 2048 },
];

const WATERMARK_POSITIONS: { id: WatermarkPosition; label: string }[] = [
  { id: "bottomRight", label: "右下角" },
  { id: "bottomLeft", label: "左下角" },
  { id: "topRight", label: "右上角" },
  { id: "topLeft", label: "左上角" },
  { id: "center", label: "居中" },
  { id: "tile", label: "平铺" },
];

const WATERMARK_COLORS: { label: string; value: string }[] = [
  { label: "白色 #FFFFFF", value: "#FFFFFF" },
  { label: "黑色 #000000", value: "#000000" },
  { label: "浅灰 #E5E7EB", value: "#E5E7EB" },
  { label: "金色 #FACC15", value: "#FACC15" },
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
  const backupIncludeSecrets = signal(false);
  const backupBusy = signal(false);
  const syncBusy = signal(false);
  const feedback = signal<{ kind: "info" | "success" | "error"; message: string } | null>(null);

  function patchCompress(patch: Partial<CompressOptions>) {
    const cur = props.settings();
    void props.onUpdateSettings({
      ...cur,
      compress: { ...cur.compress, ...patch },
    });
  }

  function patchWatermark(patch: Partial<WatermarkOptions>) {
    const cur = props.settings().compress;
    const base: WatermarkOptions = {
      ...DEFAULT_WATERMARK_OPTIONS,
      ...(cur.watermark ?? {}),
    };
    patchCompress({
      watermark: { ...base, ...patch },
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
            extensions: ["png", "jpg", "jpeg", "webp", "avif", "gif", "bmp", "svg", "heic", "heif"],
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

  async function handleExportBackup() {
    try {
      const path = await FileDialog.saveFile({
        title: "导出 Rpic 配置与相册备份",
        fileName: "rpic-backup.json",
        filters: [{ name: "Rpic 备份文件 (JSON)", extensions: ["json"] }],
      });
      if (!path) return;
      backupBusy.set(true);
      const report = await RpicApi.exportBackup(path, backupIncludeSecrets());
      feedback.set({
        kind: "success",
        message: `已导出备份：${report.profilesImported} 个 S3 配置、${report.uploadsImported} 条相册记录${
          backupIncludeSecrets() ? "（含 Access Secret 密钥，请妥善保管）" : "（不含密钥）"
        }`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: `导出备份失败：${String(err)}` });
    } finally {
      backupBusy.set(false);
    }
  }

  async function handleImportBackup() {
    try {
      const path = await FileDialog.openFile({
        title: "选择 Rpic 备份文件 (JSON)",
        filters: [{ name: "Rpic 备份文件 (JSON)", extensions: ["json"] }],
      });
      if (!path) return;
      backupBusy.set(true);
      const report = await RpicApi.importBackup(path);
      await props.onDataSynced?.();
      feedback.set({
        kind: "success",
        message: `已导入备份：${report.profilesImported} 个 S3 配置、${report.uploadsImported} 条相册记录${
          report.settingsRestored ? "，应用设置已恢复" : ""
        }`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: `导入备份失败：${String(err)}` });
    } finally {
      backupBusy.set(false);
    }
  }

  async function handleSyncGalleryWithS3() {
    syncBusy.set(true);
    feedback.set({ kind: "info", message: "正在与当前默认 S3 桶双向同步相册索引…" });
    try {
      const report = await RpicApi.syncGalleryWithS3("");
      await props.onDataSynced?.();
      feedback.set({
        kind: "success",
        message: `S3 相册双向同步完成：拉取 ${report.pulledCount} 条、推送 ${report.pushedCount} 条，共 ${report.totalCount} 条记录`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: `S3 相册同步失败：${String(err)}` });
    } finally {
      syncBusy.set(false);
    }
  }

  const compress = () => props.settings().compress;
  const watermark = (): WatermarkOptions => ({
    ...DEFAULT_WATERMARK_OPTIONS,
    ...(compress().watermark ?? {}),
  });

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

              {/* Target Max File Size */}
              <FluentCard style={{ padding: 14, gap: 10 }}>
                <View style={{ gap: 2 }}>
                  <Text style={{ fontSize: 13, fontWeight: "500", color: token("foreground") }}>
                    目标体积上限
                  </Text>
                  <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                    自动二分搜索最优画质，尽量将输出文件控制在指定 KB 体积以内
                  </Text>
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <Each of={MAX_FILE_SIZE_PRESETS} key={(p) => p.label}>
                    {(preset) => {
                      const active = () => (compress().maxFileSizeKb ?? null) === preset().value;
                      return (
                        <Button
                          selected={active()}
                          onPress={() => patchCompress({ maxFileSizeKb: preset().value })}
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
                <FluentTextBox
                  label="自定义体积上限 (KB)"
                  placeholder="输入 KB 数值，例如 300（留空不限制）"
                  value={compress().maxFileSizeKb != null ? String(compress().maxFileSizeKb) : ""}
                  onChange={(v) => {
                    const trimmed = v.trim();
                    if (!trimmed) {
                      patchCompress({ maxFileSizeKb: null });
                      return;
                    }
                    const n = Number.parseInt(trimmed, 10);
                    if (Number.isFinite(n) && n > 0) {
                      patchCompress({ maxFileSizeKb: n });
                    }
                  }}
                  style={{ maxWidth: 260 }}
                />
              </FluentCard>

              {/* Text Watermark */}
              <FluentToggleRow
                icon="edit"
                title="图片文字水印"
                description="上传前在图片上叠加半透明文字水印（支持角落定位、居中与全图平铺）"
                checked={watermark().enabled}
                onChange={(enabled) => patchWatermark({ enabled })}
              />

              <If when={watermark().enabled}>
                <FluentCard style={{ padding: 14, gap: 12 }}>
                  <FluentTextBox
                    label="水印文字"
                    placeholder="例如：© Rpic"
                    hint="留空时不会绘制水印"
                    value={watermark().text}
                    onChange={(text) => patchWatermark({ text })}
                  />

                  <View style={{ gap: 6 }}>
                    <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground") }}>
                      水印位置
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <Each of={WATERMARK_POSITIONS} key={(p) => p.id}>
                        {(pos) => {
                          const active = () => watermark().position === pos().id;
                          return (
                            <Button
                              selected={active()}
                              onPress={() => patchWatermark({ position: pos().id })}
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
                                {pos().label}
                              </Text>
                            </Button>
                          );
                        }}
                      </Each>
                    </View>
                  </View>

                  <View style={{ gap: 6 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                      <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground") }}>
                        水印不透明度
                      </Text>
                      <View
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 2,
                          borderRadius: 4,
                          backgroundColor: getFluentPalette().badgeBg,
                        }}
                      >
                        <Text style={{ fontSize: 12, fontWeight: "600", color: token("primary") }}>
                          {`${Math.round(Math.min(1, Math.max(0.1, watermark().opacity)) * 100)}%`}
                        </Text>
                      </View>
                    </View>
                    <Slider
                      value={Math.round(Math.min(1, Math.max(0.1, watermark().opacity)) * 100)}
                      min={10}
                      max={100}
                      step={1}
                      accessibilityLabel="水印不透明度"
                      onChange={(e) => {
                        const val = Array.isArray(e.value) ? e.value[0] : e.value;
                        const pct = Math.min(100, Math.max(10, Math.round(val)));
                        patchWatermark({ opacity: pct / 100 });
                      }}
                      trackClass="h-6 justify-center"
                      indicatorStyle={{
                        height: 4,
                        borderRadius: 2,
                        backgroundColor: getFluentPalette().badgeBg,
                      }}
                      rangeStyle={{
                        height: 4,
                        borderRadius: 2,
                        backgroundColor: token("primary"),
                      }}
                      thumbClass="size-4 rounded-full hover:scale-110 active:scale-95 transition-transform"
                      thumbStyle={{
                        backgroundColor: token("primary"),
                        borderWidth: 3,
                        borderColor: token("card"),
                        boxShadow: "0 1px 4px rgba(0,0,0,0.28)",
                      }}
                    />
                  </View>

                  <View style={{ gap: 6 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                      <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground") }}>
                        水印字号
                      </Text>
                      <View
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 2,
                          borderRadius: 4,
                          backgroundColor: getFluentPalette().badgeBg,
                        }}
                      >
                        <Text style={{ fontSize: 12, fontWeight: "600", color: token("primary") }}>
                          {`${Math.round(Math.min(72, Math.max(12, watermark().fontSize)))}px`}
                        </Text>
                      </View>
                    </View>
                    <Slider
                      value={Math.round(Math.min(72, Math.max(12, watermark().fontSize)))}
                      min={12}
                      max={72}
                      step={1}
                      accessibilityLabel="水印字号"
                      onChange={(e) => {
                        const val = Array.isArray(e.value) ? e.value[0] : e.value;
                        const size = Math.min(72, Math.max(12, Math.round(val)));
                        patchWatermark({ fontSize: size });
                      }}
                      trackClass="h-6 justify-center"
                      indicatorStyle={{
                        height: 4,
                        borderRadius: 2,
                        backgroundColor: getFluentPalette().badgeBg,
                      }}
                      rangeStyle={{
                        height: 4,
                        borderRadius: 2,
                        backgroundColor: token("primary"),
                      }}
                      thumbClass="size-4 rounded-full hover:scale-110 active:scale-95 transition-transform"
                      thumbStyle={{
                        backgroundColor: token("primary"),
                        borderWidth: 3,
                        borderColor: token("card"),
                        boxShadow: "0 1px 4px rgba(0,0,0,0.28)",
                      }}
                    />
                  </View>

                  <View style={{ gap: 6 }}>
                    <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground") }}>
                      水印颜色预设
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <Each of={WATERMARK_COLORS} key={(c) => c.value}>
                        {(preset) => {
                          const active = () =>
                            watermark().color.trim().toUpperCase() === preset().value.toUpperCase();
                          return (
                            <Button
                              selected={active()}
                              onPress={() => patchWatermark({ color: preset().value })}
                              style={{
                                height: 28,
                                paddingHorizontal: 10,
                                borderRadius: 4,
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 6,
                                backgroundColor: active()
                                  ? token("primary")
                                  : getFluentPalette().controlBg,
                                borderWidth: 1,
                                borderColor: active()
                                  ? token("primary")
                                  : getFluentPalette().controlBorder,
                                cursor: "pointer",
                              }}
                            >
                              <View
                                style={{
                                  width: 12,
                                  height: 12,
                                  borderRadius: 6,
                                  backgroundColor: preset().value,
                                  borderWidth: 1,
                                  borderColor: "rgba(128,128,128,0.45)",
                                }}
                              />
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
                  </View>
                </FluentCard>
              </If>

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

                <If when={(compress().hdrMode ?? "preserve") === "preserve"}>
                  <View style={{ gap: 8, marginTop: 4 }}>
                    <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground") }}>
                      HDR AVIF 色度子采样（Chroma Subsampling）
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                      <Each of={HDR_CHROMA_MODES} key={(c) => c.id}>
                        {(chroma) => {
                          const active = () => (compress().hdrChroma ?? "yuv420") === chroma().id;
                          return (
                            <Button
                              selected={active()}
                              onPress={() => patchCompress({ hdrChroma: chroma().id })}
                              style={{
                                minWidth: 200,
                                flex: 1,
                                paddingHorizontal: 12,
                                paddingVertical: 9,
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
                                  fontSize: 12,
                                  fontWeight: "600",
                                  color: active() ? token("primary") : token("foreground"),
                                }}
                              >
                                {chroma().title}
                              </Text>
                              <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                                {chroma().subtitle}
                              </Text>
                            </Button>
                          );
                        }}
                      </Each>
                    </View>
                  </View>
                </If>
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
            icon="open"
            title="开机自动启动 Rpic"
            description="系统登录时自动启动 Rpic，确保快捷键截图上传与本地服务随时可用"
            checked={props.settings().launchAtLogin ?? false}
            onChange={(launchAtLogin) => patchApp({ launchAtLogin })}
          />

          <FluentToggleRow
            icon="cloud"
            title="启动时静默最小化到系统托盘"
            description="应用启动时不弹出主窗口，直接驻留系统托盘后台运行"
            checked={props.settings().startMinimizedToTray ?? false}
            onChange={(startMinimizedToTray) => patchApp({ startMinimizedToTray })}
          />

          <FluentToggleRow
            icon="upload"
            title="启用置顶悬浮上传小窗"
            description="在桌面角落常驻微型拖拽悬浮窗，拖入图片即可一键压缩上传并复制链接"
            checked={props.settings().showMiniDropWindow ?? false}
            onChange={(showMiniDropWindow) => patchApp({ showMiniDropWindow })}
          />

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

          <FluentSectionTitle title="配置备份与 S3 相册云同步" />

          <FluentCard style={{ padding: 14, gap: 12 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 14,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
                <FluentIcon name="key" size={16} color={token("foreground")} style={{ width: 20 }} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text style={{ fontSize: 13, fontWeight: "500", color: token("foreground") }}>
                    导出备份时包含 Access Secret 密钥
                  </Text>
                  <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                    默认关闭以保护凭据安全；导入不含密钥的备份时会保留本地已保存的密钥
                  </Text>
                </View>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                <Text style={{ fontSize: 12, color: token("muted-foreground"), userSelect: "none" }}>
                  {backupIncludeSecrets() ? "开" : "关"}
                </Text>
                <Switch
                  checked={backupIncludeSecrets()}
                  accessibilityLabel="导出备份时包含 Access Secret 密钥"
                  onChange={(e) => backupIncludeSecrets.set(e.checked)}
                  style={{ flexDirection: "row", alignItems: "center", cursor: "pointer" }}
                  trackStyle={{
                    width: 40,
                    height: 20,
                    borderRadius: 10,
                    paddingHorizontal: 3,
                    justifyContent: "center",
                    backgroundColor: backupIncludeSecrets() ? token("primary") : "transparent",
                    borderWidth: 1,
                    borderColor: backupIncludeSecrets() ? token("primary") : token("muted-foreground"),
                    transitionProperty: "background-color, border-color",
                    transitionDuration: "140ms",
                    transitionTimingFunction: FLUENT_EASE,
                  }}
                  thumbClass="size-3 rounded-full transition-transform checked:translate-x-5 active:scale-x-125"
                  thumbStyle={{
                    backgroundColor: backupIncludeSecrets()
                      ? token("primary-foreground")
                      : token("muted-foreground"),
                  }}
                />
              </View>
            </View>

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <FluentButton
                variant="standard"
                icon="save"
                label={backupBusy() ? "处理中…" : "导出配置与相册备份"}
                disabled={backupBusy() || syncBusy()}
                onPress={() => void handleExportBackup()}
              />
              <FluentButton
                variant="standard"
                icon="download"
                label={backupBusy() ? "处理中…" : "导入备份"}
                disabled={backupBusy() || syncBusy()}
                onPress={() => void handleImportBackup()}
              />
              <FluentButton
                variant="accent"
                icon="refresh"
                label={syncBusy() ? "同步中…" : "与当前默认 S3 桶双向同步相册"}
                disabled={backupBusy() || syncBusy()}
                onPress={() => void handleSyncGalleryWithS3()}
              />
            </View>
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
