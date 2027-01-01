import { Clipboard, openUrl, platform, Scroll, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import {
  applyUpdateNow,
  applyUpdateOnQuit,
  cancelUpdateDownload,
  checkForAppUpdate,
  hasActionableUpdate,
  startUpdateDownload,
  updateDownloadPercent,
  updateState,
} from "../updater/appUpdater";
import {
  DEFAULT_WATERMARK_OPTIONS,
  defaultOcrShortcut,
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
import {
  ambientLightFieldStyle,
  getPlatformPalette,
  glassMacosBackdrop,
  glassSurfaceStyle,
  isMacOS,
} from "../theme/platformTheme";
import {
  NativeButton,
  NativeChip,
  NativeGroup,
  NativeGroupRow,
  NativeInfoBar,
  NativePageEnter,
  NativeSectionTitle,
  NativeSegmentedControl,
  NativeSlider,
  NativeSliderRow,
  NativeTextBox,
  NativeToggleRow,
} from "../ui/NativeControls";
import { NativeIcon, type NativeIconName } from "../ui/NativeIcon";
import { NativeShortcutRecorder } from "../ui/NativeShortcutRecorder";
import { miniDropOpen } from "../shell/shellState";

export type SettingsCategory = "general" | "compress" | "links" | "service" | "data";

export interface SettingsPageProps {
  settings: () => AppSettings;
  engineInfo: EngineInfo;
  typoraStatus: () => TyporaServerStatus;
  onUpdateSettings: (next: AppSettings) => Promise<void>;
  onDataSynced?: () => Promise<void>;
  /** Controlled category, passed in by the window host so deep-links need no module-global state. */
  category: () => SettingsCategory;
  onCategoryChange: (category: SettingsCategory) => void;
}


const CATEGORIES: { id: SettingsCategory; label: string; icon: NativeIconName }[] = [
  { id: "general", label: "通用", icon: "settings" },
  { id: "compress", label: "压缩", icon: "compress" },
  { id: "links", label: "链接与相册", icon: "link" },
  { id: "service", label: "服务与兼容", icon: "plug" },
  { id: "data", label: "备份与关于", icon: "save" },
];

const TARGET_FORMATS: { id: TargetFormat; title: string; subtitle: string }[] = [
  { id: "avif", title: "AVIF", subtitle: "高压缩率" },
  { id: "webp", title: "WebP", subtitle: "均衡推荐" },
  { id: "jpeg", title: "JPEG", subtitle: "高兼容" },
  { id: "png", title: "PNG", subtitle: "无损优化" },
  { id: "original", title: "原格式", subtitle: "仅优化" },
];

const MAX_DIM_PRESETS: { label: string; value: number | null }[] = [
  { label: "不限制", value: null },
  { label: "1280px", value: 1280 },
  { label: "1920px", value: 1920 },
  { label: "2560px", value: 2560 },
  { label: "3840px", value: 3840 },
];

const MAX_FILE_SIZE_PRESETS: { label: string; value: number | null }[] = [
  { label: "不限", value: null },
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
  { label: "白色", value: "#FFFFFF" },
  { label: "黑色", value: "#000000" },
  { label: "浅灰", value: "#E5E7EB" },
  { label: "金色", value: "#FACC15" },
];

const LINK_FORMATS: { id: LinkFormat; label: string }[] = [
  { id: "markdown", label: "Markdown" },
  { id: "url", label: "URL" },
  { id: "html", label: "HTML" },
  { id: "ubb", label: "UBB" },
  { id: "custom", label: "Custom" },
];

function ChoiceList<T extends string>(props: {
  options: readonly { id: T; title: string; subtitle: string }[];
  selected: T;
  onSelect: (id: T) => void;
}) {
  return (
    <View style={{ backgroundColor: token("card") }}>
      <Each of={props.options} key={(o) => o.id}>
        {(o, idx) => {
          const active = () => props.selected === o().id;
          return (
            <>
              <If when={idx() > 0}>
                <View style={{ height: 0.5, backgroundColor: token("border") }} />
              </If>
              <NativeGroupRow
                title={o().title}
                description={o().subtitle}
                onPress={() => props.onSelect(o().id)}
                trailing={
                  <If when={active()}>
                    <NativeIcon name="check" size={14} color={token("primary")} />
                  </If>
                }
              />
            </>
          );
        }}
      </Each>
    </View>
  );
}

export function SettingsPage(props: SettingsPageProps) {
  const category = () => props.category();
  const dryRunBusy = signal(false);
  const backupIncludeSecrets = signal(false);
  const backupBusy = signal(false);
  const syncBusy = signal(false);
  const screenPerm = signal(RpicApi.checkScreenPermission());
  const feedback = signal<{ kind: "info" | "success" | "error"; message: string } | null>(null);

  function patchCompress(patch: Partial<CompressOptions>) {
    const cur = props.settings();
    void props.onUpdateSettings({
      ...cur,
      compress: { ...cur.compress, ...patch },
    });
  }

  function patchWatermark(patch: Partial<WatermarkOptions>) {
    const base: WatermarkOptions = {
      ...DEFAULT_WATERMARK_OPTIONS,
      ...(props.settings().compress.watermark ?? {}),
    };
    patchCompress({ watermark: { ...base, ...patch } });
  }

  function patchApp(patch: Partial<AppSettings>) {
    void props.onUpdateSettings({ ...props.settings(), ...patch });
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
      const hdrTag = res.isHdrInput
        ? res.hdrPreserved
          ? ` · HDR 已保留 (${res.hdrLabel ?? "HDR"})`
          : " · 已转为 SDR"
        : "";
      feedback.set({
        kind: "success",
        message: `本地试跑：${formatBytes(res.originalSize)} (${res.originalFormat}) → ${formatBytes(
          res.compressedSize
        )} (${res.outputFormat})，体积 ${
          res.savedPercent >= 0 ? `-${res.savedPercent.toFixed(1)}%` : `+${Math.abs(res.savedPercent).toFixed(1)}%`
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
        message: `已导出备份：${report.profilesImported} 个图床配置、${report.uploadsImported} 条相册记录${
          backupIncludeSecrets() ? "（含密钥）" : "（不含密钥）"
        }`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: `导出失败：${String(err)}` });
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
        message: `已导入：${report.profilesImported} 个图床配置、${report.uploadsImported} 条相册记录`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: `导入失败：${String(err)}` });
    } finally {
      backupBusy.set(false);
    }
  }

  async function handleSyncGalleryWithS3() {
    syncBusy.set(true);
    feedback.set({ kind: "info", message: "正在与默认图床同步相册索引…" });
    try {
      const report = await RpicApi.syncGalleryWithS3("");
      await props.onDataSynced?.();
      feedback.set({
        kind: "success",
        message: `同步完成：拉取 ${report.pulledCount}、推送 ${report.pushedCount}，共 ${report.totalCount} 条`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: `同步失败：${String(err)}` });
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
    <NativePageEnter>
      <View
        style={{
          flex: 1,
          position: "relative",
          flexDirection: "row",
          backgroundColor: "transparent",
        }}
      >
        <If when={isMacOS}>
          <View style={ambientLightFieldStyle()} />
        </If>
        {/* Category sidebar — standard macOS settings navigation */}
        <View
          desktop={{ windowDrag: true }}
          macos={glassMacosBackdrop()}
          style={[
            {
              width: 178,
              flexShrink: 0,
              paddingTop: 50,
              paddingBottom: 12,
              paddingHorizontal: 8,
              backgroundColor: getPlatformPalette().isMac ? "transparent" : token("sidebar"),
              borderRightWidth: 0.5,
              borderRightColor: token("border"),
              gap: 2,
            },
            getPlatformPalette().isMac
              ? glassSurfaceStyle({
                  variant: "regular",
                  blurPx: 24,
                  saturate: 1.5,
                  fallbackBackground: getPlatformPalette().isDark
                    ? "rgba(40, 40, 46, 0.86)"
                    : "rgba(240, 243, 250, 0.86)",
                })
              : {},
          ]}
        >
          <Each of={CATEGORIES} key={(c) => c.id}>
            {(c) => {
              const selected = () => category() === c().id;
              return (
                <Button
                  accessibilityLabel={`设置分类：${c().label}`}
                  onPress={() => props.onCategoryChange(c().id)}
                  style={{
                    height: 30,
                    flexDirection: "row",
                    alignItems: "center",
                    borderRadius: 6,
                    borderCurve: "continuous",
                    paddingHorizontal: 8,
                    gap: 8,
                    backgroundColor: selected()
                      ? getPlatformPalette().navSelectedBg
                      : "transparent",
                    cursor: "pointer",
                  }}
                >
                  <NativeIcon name={c().icon} size={14} color={token("primary")} />
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: selected() ? "600" : "400",
                      color: token("foreground"),
                      userSelect: "none",
                      flex: 1,
                    }}
                  >
                    {c().label}
                  </Text>
                  <If when={c().id === "data" && hasActionableUpdate(updateState())}>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: token("primary"),
                      }}
                    />
                  </If>
                </Button>
              );
            }}
          </Each>
        </View>

        {/* Detail pane */}
        <View
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            backgroundColor: token("background"),
          }}
        >
          <View style={{ paddingHorizontal: 22, paddingTop: 16, paddingBottom: 8, gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ fontSize: 18, fontWeight: "600", color: token("foreground") }}>
                {() => CATEGORIES.find((c) => c.id === category())?.label ?? "通用"}
              </Text>
              <If when={category() === "compress"}>
                <NativeButton
                  variant="standard"
                  label={dryRunBusy() ? "试跑中…" : "本地压缩试跑…"}
                  disabled={dryRunBusy()}
                  onPress={() => void handleDryRunTest()}
                />
              </If>
            </View>
            <If when={feedback()}>
              {(fb) => (
                <NativeInfoBar
                  kind={fb().kind}
                  message={fb().message}
                  onDismiss={() => feedback.set(null)}
                />
              )}
            </If>
          </View>

          <Scroll style={{ flex: 1 }} contentStyle={{ paddingHorizontal: 22, paddingBottom: 24 }}>
            <If when={category() === "general"}>
              <View>
                <NativeSectionTitle title="桌面行为" />
                <NativeGroup>
                  <NativeToggleRow
                    title="开机自动启动"
                    checked={props.settings().launchAtLogin ?? false}
                    onChange={(launchAtLogin) => patchApp({ launchAtLogin })}
                  />
                  <NativeToggleRow
                    title="关闭窗口时最小化到系统托盘"
                    description="保持内置 Typora 上传服务与全局快捷键后台可用"
                    checked={props.settings().closeToTray}
                    onChange={(closeToTray) => patchApp({ closeToTray })}
                  />
                  <NativeToggleRow
                    title="启动时静默最小化到托盘"
                    checked={props.settings().startMinimizedToTray ?? false}
                    onChange={(startMinimizedToTray) => patchApp({ startMinimizedToTray })}
                  />
                  <NativeToggleRow
                    title="显示悬浮上传小窗"
                    checked={miniDropOpen()}
                    onChange={(open) => miniDropOpen.set(open)}
                  />
                  <NativeToggleRow
                    title="上传完成弹出系统通知"
                    checked={props.settings().enableNotifications}
                    onChange={(enableNotifications) => patchApp({ enableNotifications })}
                  />
                  <NativeToggleRow
                    title="框选松手后直接弹出悬浮预览卡"
                    description="省去按回车确认一步（松手前按住 Option/Alt 仍可临时停留微调选区）"
                    checked={props.settings().autoConfirmCapture ?? false}
                    onChange={(autoConfirmCapture) => patchApp({ autoConfirmCapture })}
                  />
                </NativeGroup>

                <NativeSectionTitle title="快捷键" />
                <If when={platform.os === "macos"}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12,
                      marginBottom: 8,
                      paddingHorizontal: 14,
                      paddingVertical: 10,
                      borderRadius: 10,
                      borderCurve: "continuous",
                      backgroundColor: token("card"),
                      borderWidth: 0.5,
                      borderColor: token("border"),
                    }}
                  >
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ fontSize: 12.5, fontWeight: "500", color: token("foreground") }}>
                        想改用 ⌘⇧4 替代系统自带截图？
                      </Text>
                      <Text style={{ fontSize: 11.5, color: token("muted-foreground"), lineHeight: 16 }}>
                        先在系统「键盘快捷键 → 截屏」取消勾选默认热键，再点击下方胶囊直接按下组合键录制。
                      </Text>
                    </View>
                    <NativeButton
                      variant="standard"
                      label="打开系统快捷键"
                      onPress={() => {
                        void openUrl("x-apple.systempreferences:com.apple.Keyboard-Settings.extension");
                      }}
                    />
                  </View>
                </If>
                <NativeGroup>
                  <NativeGroupRow
                    title="区域截图"
                    description="冻结屏幕、吸附窗口、放大镜取色、悬浮预览与一键上传"
                    trailing={
                      <NativeShortcutRecorder
                        value={props.settings().captureShortcut ?? "alt+shift+a"}
                        placeholder="录制快捷键"
                        accessibilityLabel="区域截图快捷键"
                        onChange={(captureShortcut) => patchApp({ captureShortcut })}
                      />
                    }
                  />
                  <NativeGroupRow
                    title="极速文字 / 二维码识别 (OCR)"
                    description="框选松手即通过 Apple Vision 离线提取文字或二维码并复制"
                    trailing={
                      <NativeShortcutRecorder
                        value={props.settings().ocrShortcut || defaultOcrShortcut()}
                        placeholder="录制快捷键"
                        accessibilityLabel="全局 OCR 快捷键"
                        onChange={(ocrShortcut) => patchApp({ ocrShortcut })}
                      />
                    }
                  />
                  <NativeGroupRow
                    title="全屏截图"
                    description="一键截取当前显示器整屏并弹出右侧悬浮预览卡"
                    trailing={
                      <NativeShortcutRecorder
                        value={props.settings().fullscreenShortcut ?? ""}
                        placeholder="录制快捷键"
                        accessibilityLabel="全屏截图快捷键"
                        onChange={(fullscreenShortcut) => patchApp({ fullscreenShortcut })}
                      />
                    }
                  />
                  <NativeGroupRow
                    title="重复上次选区"
                    description="以相同坐标立即再次截取上一次框选的区域"
                    trailing={
                      <NativeShortcutRecorder
                        value={props.settings().repeatShortcut ?? ""}
                        placeholder="录制快捷键"
                        accessibilityLabel="重复上次选区快捷键"
                        onChange={(repeatShortcut) => patchApp({ repeatShortcut })}
                      />
                    }
                  />
                  <NativeGroupRow
                    title="标注剪贴板图片"
                    description="直接将剪贴板中的图片送入标注与智能打码编辑器"
                    trailing={
                      <NativeShortcutRecorder
                        value={props.settings().clipboardEditShortcut ?? ""}
                        placeholder="录制快捷键"
                        accessibilityLabel="标注剪贴板图片快捷键"
                        onChange={(clipboardEditShortcut) => patchApp({ clipboardEditShortcut })}
                      />
                    }
                  />
                  <NativeGroupRow
                    title="粘贴并上传剪贴板"
                    description="在任意应用中直接压缩并上传剪贴板中的图片"
                    trailing={
                      <NativeShortcutRecorder
                        value={props.settings().globalShortcut}
                        placeholder="录制快捷键"
                        accessibilityLabel="粘贴上传快捷键"
                        onChange={(globalShortcut) => patchApp({ globalShortcut })}
                      />
                    }
                  />
                </NativeGroup>

                <If when={platform.os === "macos"}>
                  <NativeSectionTitle title="截图权限" />
                  <NativeGroup>
                    <NativeGroupRow
                      title="屏幕录制权限"
                      description={
                        screenPerm().granted
                          ? "已授权，可直接冻结屏幕并精准取色"
                          : "未授权（或自签名更新后被系统重置），需在系统设置中开启 Rpic"
                      }
                      trailing={
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                          <NativeButton
                            variant="standard"
                            label="刷新状态"
                            onPress={() => screenPerm.set(RpicApi.checkScreenPermission())}
                          />
                          <If when={!screenPerm().granted}>
                            <NativeButton
                              variant="accent"
                              label="前往授权"
                              onPress={() => {
                                const st = RpicApi.checkScreenPermission();
                                if (st.canRequest) RpicApi.requestScreenPermission();
                                if (st.settingsUrl) void openUrl(st.settingsUrl);
                                screenPerm.set(RpicApi.checkScreenPermission());
                              }}
                            />
                          </If>
                        </View>
                      }
                    />
                  </NativeGroup>
                </If>
              </View>
            </If>

            <If when={category() === "compress"}>
              <View>
                <NativeGroup>
                  <NativeToggleRow
                    title="上传前自动压缩"
                    description="关闭时直接上传原图（仍生成 320px 本地缩略图）"
                    checked={compress().enabled}
                    onChange={(enabled) => patchCompress({ enabled })}
                  />
                </NativeGroup>

                <If when={compress().enabled}>
                  <View>
                    <NativeSectionTitle title="目标格式" />
                    <NativeGroup>
                      <ChoiceList
                        options={TARGET_FORMATS}
                        selected={compress().targetFormat}
                        onSelect={(targetFormat) => patchCompress({ targetFormat })}
                      />
                    </NativeGroup>

                    <If when={compress().targetFormat !== "png" && !(compress().targetFormat === "webp" && compress().losslessWebp)}>
                      <NativeSectionTitle title="质量与编码" />
                    </If>
                    <View style={{ gap: 0 }}>
                      <If when={compress().targetFormat !== "png" && !(compress().targetFormat === "webp" && compress().losslessWebp)}>
                        <NativeGroup>
                          <NativeSliderRow
                            title="压缩画质"
                            description="推荐 75–85"
                            value={compress().quality}
                            min={20}
                            max={100}
                            step={1}
                            valueLabel={`${compress().quality}%`}
                            onChange={(quality) => patchCompress({ quality })}
                          />
                        </NativeGroup>
                      </If>
                      <If when={compress().targetFormat === "webp"}>
                        <View style={{ marginTop: 8 }}>
                          <NativeGroup>
                            <NativeToggleRow
                              title="WebP 无损模式"
                              description="适合 UI 截图、图标与文字密集图"
                              checked={compress().losslessWebp}
                              onChange={(losslessWebp) => patchCompress({ losslessWebp })}
                            />
                          </NativeGroup>
                        </View>
                      </If>
                      <If when={compress().targetFormat === "avif"}>
                        <View style={{ marginTop: 8 }}>
                          <NativeGroup>
                            <NativeSliderRow
                              title="AVIF 编码速度档位"
                              description="推荐 6–8；越低压缩率越高但越慢"
                              value={compress().avifSpeed}
                              min={2}
                              max={10}
                              step={1}
                              valueLabel={`Speed ${compress().avifSpeed}`}
                              onChange={(avifSpeed) => patchCompress({ avifSpeed })}
                            />
                          </NativeGroup>
                        </View>
                      </If>
                    </View>

                    <NativeSectionTitle title="尺寸与体积限制" />
                    <NativeGroup>
                      <View style={{ padding: 12, backgroundColor: token("card"), gap: 8 }}>
                        <Text style={{ fontSize: 13, color: token("foreground") }}>最大宽度限制</Text>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                          <Each of={MAX_DIM_PRESETS} key={(p) => p.label}>
                            {(preset) => (
                              <NativeChip
                                label={preset().label}
                                active={compress().maxWidth === preset().value}
                                onPress={() => patchCompress({ maxWidth: preset().value })}
                              />
                            )}
                          </Each>
                        </View>
                      </View>
                      <View style={{ padding: 12, backgroundColor: token("card"), gap: 8 }}>
                        <Text style={{ fontSize: 13, color: token("foreground") }}>目标体积上限</Text>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                          <Each of={MAX_FILE_SIZE_PRESETS} key={(p) => p.label}>
                            {(preset) => (
                              <NativeChip
                                label={preset().label}
                                active={(compress().maxFileSizeKb ?? null) === preset().value}
                                onPress={() => patchCompress({ maxFileSizeKb: preset().value })}
                              />
                            )}
                          </Each>
                        </View>
                        <NativeTextBox
                          placeholder="自定义 KB，留空不限制"
                          value={compress().maxFileSizeKb != null ? String(compress().maxFileSizeKb) : ""}
                          onChange={(v) => {
                            const trimmed = v.trim();
                            if (!trimmed) {
                              patchCompress({ maxFileSizeKb: null });
                              return;
                            }
                            const n = Number.parseInt(trimmed, 10);
                            if (Number.isFinite(n) && n > 0) patchCompress({ maxFileSizeKb: n });
                          }}
                          style={{ maxWidth: 240 }}
                        />
                      </View>
                    </NativeGroup>

                    <NativeSectionTitle title="HDR 保留策略" />
                    <NativeGroup>
                      <ChoiceList
                        options={[
                          { id: "preserve" as HdrMode, title: "自动保留 HDR（推荐）", subtitle: "输出 10-bit PQ/HLG AVIF 或 16-bit HDR PNG，保留 Ultra HDR" },
                          { id: "passthrough" as HdrMode, title: "HDR 原图透传", subtitle: "检测到 HDR 时跳过重编码，原样上传" },
                          { id: "sdr" as HdrMode, title: "转为标准 SDR", subtitle: "强制降为 8-bit SDR 格式" },
                        ]}
                        selected={compress().hdrMode ?? "preserve"}
                        onSelect={(hdrMode) => patchCompress({ hdrMode })}
                      />
                    </NativeGroup>
                    <If when={(compress().hdrMode ?? "preserve") === "preserve"}>
                      <View style={{ marginTop: 8 }}>
                        <NativeGroup>
                          <View style={{ padding: 10, backgroundColor: token("card") }}>
                          <NativeSegmentedControl
                            options={[
                              { id: "yuv420", label: "4:2:0 快且小（推荐）" },
                              { id: "yuv444", label: "4:4:4 锐利文字" },
                            ]}
                            value={compress().hdrChroma ?? "yuv420"}
                            onChange={(hdrChroma: HdrChroma) => patchCompress({ hdrChroma })}
                          />
                          </View>
                        </NativeGroup>
                      </View>
                    </If>

                    <NativeSectionTitle title="水印与图像保护" />
                    <NativeGroup>
                      <NativeToggleRow
                        title="图片文字水印"
                        checked={watermark().enabled}
                        onChange={(enabled) => patchWatermark({ enabled })}
                      />
                    </NativeGroup>
                    <If when={watermark().enabled}>
                      <View style={{ marginTop: 8 }}>
                        <NativeGroup>
                          <View style={{ padding: 12, backgroundColor: token("card") }}>
                            <NativeTextBox
                              label="水印文字："
                              labelWidth={96}
                              placeholder="例如：© Rpic"
                              value={watermark().text}
                              onChange={(text) => patchWatermark({ text })}
                            />
                          </View>
                          <View style={{ padding: 12, backgroundColor: token("card"), gap: 8 }}>
                            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>位置</Text>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                              <Each of={WATERMARK_POSITIONS} key={(p) => p.id}>
                                {(pos) => (
                                  <NativeChip
                                    label={pos().label}
                                    active={watermark().position === pos().id}
                                    onPress={() => patchWatermark({ position: pos().id })}
                                  />
                                )}
                              </Each>
                            </View>
                          </View>
                          <NativeSliderRow
                            title="不透明度"
                            value={Math.round(watermark().opacity * 100)}
                            min={10}
                            max={100}
                            valueLabel={`${Math.round(watermark().opacity * 100)}%`}
                            onChange={(pct) => patchWatermark({ opacity: pct / 100 })}
                          />
                          <NativeSliderRow
                            title="字号"
                            value={watermark().fontSize}
                            min={12}
                            max={72}
                            valueLabel={`${watermark().fontSize}px`}
                            onChange={(fontSize) => patchWatermark({ fontSize })}
                          />
                          <View style={{ padding: 12, backgroundColor: token("card"), gap: 8 }}>
                            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>颜色</Text>
                            <View style={{ flexDirection: "row", gap: 6 }}>
                              <Each of={WATERMARK_COLORS} key={(c) => c.value}>
                                {(c) => (
                                  <NativeChip
                                    label={c().label}
                                    dotColor={c().value}
                                    active={watermark().color.toUpperCase() === c().value.toUpperCase()}
                                    onPress={() => patchWatermark({ color: c().value })}
                                  />
                                )}
                              </Each>
                            </View>
                          </View>
                        </NativeGroup>
                      </View>
                    </If>

                    <View style={{ marginTop: 8 }}>
                      <NativeGroup>
                        <NativeToggleRow
                          title="校正 EXIF 方向并剥离隐私元数据"
                          description="按 EXIF 旋转像素后清除 GPS 与设备信息"
                          checked={compress().stripExif}
                          onChange={(stripExif) => patchCompress({ stripExif })}
                        />
                        <NativeToggleRow
                          title="防变大保护"
                          description="优化后体积不降反增时自动回退原图"
                          checked={compress().skipIfLarger}
                          onChange={(skipIfLarger) => patchCompress({ skipIfLarger })}
                        />
                        <NativeToggleRow
                          title="透传动图 GIF 与矢量 SVG"
                          checked={compress().passthroughAnimatedGif && compress().passthroughSvg}
                          onChange={(v) => patchCompress({ passthroughAnimatedGif: v, passthroughSvg: v })}
                        />
                      </NativeGroup>
                    </View>
                  </View>
                </If>
              </View>
            </If>

            <If when={category() === "links"}>
              <View>
                <NativeSectionTitle title="默认链接格式" />
                <NativeGroup>
                  <View style={{ padding: 12, backgroundColor: token("card"), gap: 10 }}>
                    <NativeSegmentedControl
                      options={LINK_FORMATS}
                      value={props.settings().defaultLinkFormat}
                      onChange={(defaultLinkFormat) => patchApp({ defaultLinkFormat })}
                    />
                    <If when={props.settings().defaultLinkFormat === "custom"}>
                      <NativeTextBox
                        label="自定义模板"
                        hint="支持 {url}、{alt}、{name}"
                        value={props.settings().customLinkTemplate}
                        placeholder="![{alt}]({url})"
                        onChange={(customLinkTemplate) => patchApp({ customLinkTemplate })}
                      />
                    </If>
                  </View>
                </NativeGroup>

                <NativeSectionTitle title="相册与上传" />
                <NativeGroup>
                  <NativeToggleRow
                    title="上传成功后自动复制链接"
                    description="批量上传时将所有外链按行合并复制"
                    checked={props.settings().autoCopy}
                    onChange={(autoCopy) => patchApp({ autoCopy })}
                  />
                  <NativeToggleRow
                    title="SHA-256 去重（秒传复用）"
                    description="相同图片直接复用已有外链，跳过重复上传"
                    checked={props.settings().deduplicateBySha256}
                    onChange={(deduplicateBySha256) => patchApp({ deduplicateBySha256 })}
                  />
                  <NativeToggleRow
                    title="相册删除时默认同步删除云端文件"
                    checked={props.settings().deleteRemoteByDefault}
                    onChange={(deleteRemoteByDefault) => patchApp({ deleteRemoteByDefault })}
                  />
                </NativeGroup>
              </View>
            </If>

            <If when={category() === "service"}>
              <View>
                <NativeSectionTitle title="Typora / PicGo 兼容" />
                <NativeGroup>
                  <NativeToggleRow
                    title="内置 HTTP 上传服务"
                    description={
                      props.typoraStatus().running
                        ? `运行中 · ${props.typoraStatus().endpoint}`
                        : "兼容 Typora、PicGo、Obsidian PicGo 插件（POST /upload）"
                    }
                    checked={props.settings().typoraServerEnabled}
                    onChange={(typoraServerEnabled) => patchApp({ typoraServerEnabled })}
                  />
                  <View style={{ padding: 12, backgroundColor: token("card"), gap: 10 }}>
                    <View style={{ flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", gap: 10 }}>
                      <NativeTextBox
                        label="本地服务端口"
                        value={String(props.settings().typoraServerPort || 36677)}
                        placeholder="36677"
                        onChange={(v) => {
                          const n = Number.parseInt(v, 10);
                          if (Number.isFinite(n) && n >= 1024 && n <= 65535) patchApp({ typoraServerPort: n });
                        }}
                        style={{ width: 180 }}
                      />
                      <NativeButton
                        variant="standard"
                        icon="copy"
                        label="复制接口地址"
                        onPress={() => {
                          void Clipboard.writeText(props.typoraStatus().endpoint);
                          feedback.set({ kind: "success", message: `已复制接口地址：${props.typoraStatus().endpoint}` });
                        }}
                      />
                    </View>
                  </View>
                </NativeGroup>

                <NativeSectionTitle title="Typora「自定义命令」（无需开启 HTTP 服务）" />
                <NativeGroup>
                  <View style={{ padding: 12, backgroundColor: token("card"), gap: 8 }}>
                    <Text style={{ fontSize: 11.5, color: token("muted-foreground"), numberOfLines: 3 }}>
                      {props.typoraStatus().cliCommand}
                    </Text>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                      <Text style={{ fontSize: 11, color: token("muted-foreground"), flex: 1 }}>
                        在 Typora → 图像 → 上传服务选「Custom Command」粘贴
                      </Text>
                      <NativeButton
                        variant="standard"
                        icon="copy"
                        label="复制命令"
                        onPress={() => {
                          void Clipboard.writeText(props.typoraStatus().cliCommand);
                          feedback.set({ kind: "success", message: `已复制命令：${props.typoraStatus().cliCommand}` });
                        }}
                      />
                    </View>
                  </View>
                </NativeGroup>
              </View>
            </If>

            <If when={category() === "data"}>
              <View>
                <NativeSectionTitle title="备份与云同步" />
                <NativeGroup>
                  <NativeToggleRow
                    title="导出时包含图床密钥（Secret / API Key）"
                    description="默认关闭以保护凭据安全"
                    checked={backupIncludeSecrets()}
                    onChange={(v) => backupIncludeSecrets.set(v)}
                  />
                  <View style={{ padding: 12, backgroundColor: token("card"), flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    <NativeButton
                      variant="standard"
                      icon="save"
                      label={backupBusy() ? "处理中…" : "导出备份…"}
                      disabled={backupBusy() || syncBusy()}
                      onPress={() => void handleExportBackup()}
                    />
                    <NativeButton
                      variant="standard"
                      icon="download"
                      label="导入备份…"
                      disabled={backupBusy() || syncBusy()}
                      onPress={() => void handleImportBackup()}
                    />
                    <NativeButton
                      variant="standard"
                      icon="refresh"
                      label={syncBusy() ? "同步中…" : "S3 相册云同步"}
                      disabled={backupBusy() || syncBusy()}
                      onPress={() => void handleSyncGalleryWithS3()}
                    />
                  </View>
                </NativeGroup>

                <NativeSectionTitle title="软件更新与关于" />
                <NativeGroup>
                  {() => {
                    const upd = () => updateState();
                    const pct = () => updateDownloadPercent(upd());
                    const target = () => upd().update;
                    const versionSubtitle = () => {
                      const u = upd();
                      if (u.phase === "checking") return "正在向 GitHub Releases 检查更新…";
                      if (u.phase === "downloading" && u.update) {
                        const rec = formatBytes(u.receivedBytes);
                        const tot = u.totalBytes ? ` / ${formatBytes(u.totalBytes)}` : "";
                        const p = pct() !== null ? ` (${pct()}%)` : "";
                        return `正在下载 v${u.update.version}：${rec}${tot}${p}`;
                      }
                      if (u.phase === "downloaded" && u.update) {
                        return `v${u.update.version} 已下载并校验签名通过，可立即重启或退出时更新`;
                      }
                      if (u.phase === "scheduled-on-quit" && u.update) {
                        return `已就绪：下次退出 Rpic 时将自动安装 v${u.update.version}`;
                      }
                      if (u.phase === "installing" && u.update) {
                        return `正在替换为 v${u.update.version} 并重启…`;
                      }
                      if (u.phase === "available" && u.update) {
                        return u.update.canInstall
                          ? `发现新版本 v${u.update.version}（已通过签名校验）`
                          : `发现新版本 v${u.update.version}（当前目录只读，可前往下载安装包）`;
                      }
                      if (u.phase === "error" && u.error) return u.error;
                      if (u.isDevBuild && u.lastCheckedAt) {
                        return "当前为开发运行环境（仅打包安装包支持在线自动更新）";
                      }
                      if (u.phase === "up-to-date") {
                        return `当前 v${props.engineInfo.version} 已是最新版本`;
                      }
                      return "自动定时感知 GitHub Releases 签名更新（每 4 小时静默检查）";
                    };

                    return (
                      <View style={{ backgroundColor: token("card") }}>
                        <NativeGroupRow
                          title={
                            target()
                              ? `软件更新 · v${props.engineInfo.version} → v${target()!.version}`
                              : "软件更新"
                          }
                          description={versionSubtitle()}
                          trailing={
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                              <If when={upd().phase === "downloading"}>
                                <NativeButton
                                  variant="standard"
                                  icon="close"
                                  label="取消"
                                  onPress={() => cancelUpdateDownload()}
                                />
                              </If>
                              <If when={upd().phase === "available" && target() !== null}>
                                <NativeButton
                                  variant="accent"
                                  icon={target()?.canInstall ? "download" : "open"}
                                  label={target()?.canInstall ? "下载更新" : "前往下载"}
                                  onPress={() => void startUpdateDownload()}
                                />
                              </If>
                              <If when={upd().phase === "downloaded" || upd().phase === "scheduled-on-quit"}>
                                <NativeButton
                                  variant="accent"
                                  icon="refresh"
                                  label="立即重启更新"
                                  onPress={() => void applyUpdateNow()}
                                />
                              </If>
                              <If when={upd().phase === "downloaded"}>
                                <NativeButton
                                  variant="standard"
                                  label="退出时更新"
                                  onPress={() => void applyUpdateOnQuit()}
                                />
                              </If>
                              <If when={upd().phase === "error" && target() !== null}>
                                <NativeButton
                                  variant="accent"
                                  icon="download"
                                  label="重试下载"
                                  onPress={() => void startUpdateDownload()}
                                />
                              </If>
                              <If
                                when={
                                  upd().phase === "idle" ||
                                  upd().phase === "checking" ||
                                  upd().phase === "up-to-date" ||
                                  upd().phase === "error" ||
                                  upd().phase === "available"
                                }
                              >
                                <NativeButton
                                  variant="standard"
                                  icon="refresh"
                                  label={upd().phase === "checking" ? "检查中…" : "检查更新"}
                                  disabled={upd().phase === "checking"}
                                  onPress={() => void checkForAppUpdate({ quiet: false })}
                                />
                              </If>
                            </View>
                          }
                        />

                        {/* Real-time download progress bar */}
                        <If when={upd().phase === "downloading"}>
                          <View
                            style={{
                              paddingHorizontal: 14,
                              paddingBottom: 12,
                              gap: 6,
                            }}
                          >
                            <View
                              style={{
                                height: 6,
                                borderRadius: 3,
                                backgroundColor: token("muted"),
                                overflow: "hidden",
                              }}
                            >
                              <View
                                style={{
                                  height: 6,
                                  borderRadius: 3,
                                  width: `${pct() ?? 15}%`,
                                  backgroundColor: token("primary"),
                                }}
                              />
                            </View>
                          </View>
                        </If>

                        {/* Release notes when manifest provides them */}
                        <If when={Boolean(target()?.notes && target()!.notes!.trim().length > 0)}>
                          <View
                            style={{
                              marginHorizontal: 14,
                              marginBottom: 12,
                              paddingHorizontal: 12,
                              paddingVertical: 10,
                              borderRadius: 8,
                              borderCurve: "continuous",
                              backgroundColor: token("muted"),
                              gap: 4,
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 11,
                                fontWeight: "600",
                                color: token("foreground"),
                              }}
                            >
                              {`v${target()!.version} 更新日志`}
                            </Text>
                            <Text
                              style={{
                                fontSize: 11.5,
                                lineHeight: 17,
                                color: token("muted-foreground"),
                              }}
                            >
                              {target()!.notes!.trim()}
                            </Text>
                          </View>
                        </If>
                      </View>
                    );
                  }}
                  <NativeGroupRow
                    title="Rpic Core"
                    description={`版本 ${props.engineInfo.version} · ${props.engineInfo.os} / ${props.engineInfo.arch}`}
                  />
                  <NativeGroupRow
                    title="本地数据目录"
                    description={props.engineInfo.dataDir || "系统默认应用数据目录"}
                  />
                </NativeGroup>
              </View>
            </If>
          </Scroll>
        </View>
      </View>
    </NativePageEnter>
  );
}
