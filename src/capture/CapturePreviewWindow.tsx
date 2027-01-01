import { cleanup, Clipboard, Image, keymap, Notifications, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FileDialog, Menu, Window } from "nsh/desktop";
import { RpicApi, type AppSettings } from "../api/rpicApi";
import type { UploadBatchSummary } from "../pages/UploadPage";
import { getPlatformPalette, usePlatformTheme } from "../theme/platformTheme";
import { NativeIcon, type NativeIconName } from "../ui/NativeIcon";
import {
  openPreviewCardInEditor,
  previewCards,
  promotePreviewCardToPin,
  removePreviewCard,
  type PreviewCardItem,
} from "./captureState";

export interface CapturePreviewWindowsHostProps {
  activeProfileId: () => string;
  activeProfileName: () => string;
  settings: () => AppSettings;
  onUploaded: (summary?: UploadBatchSummary) => Promise<void>;
}

const CARD_WIDTH = 248;
const THUMB_MAX_W = 224;
const THUMB_MIN_H = 112;
const THUMB_MAX_H = 196;
const TOP_BAR_H = 30;
const BOTTOM_BAR_H = 46;

export function computePreviewCardLayout(logicalW: number, logicalH: number) {
  const safeW = Math.max(1, logicalW);
  const safeH = Math.max(1, logicalH);
  const ratio = safeW / safeH;

  let thumbW = THUMB_MAX_W;
  let thumbH = Math.round(thumbW / ratio);
  if (thumbH > THUMB_MAX_H) {
    thumbH = THUMB_MAX_H;
    thumbW = Math.min(THUMB_MAX_W, Math.max(84, Math.round(thumbH * ratio)));
  } else if (thumbH < THUMB_MIN_H) {
    thumbH = THUMB_MIN_H;
  }

  return {
    cardWidth: CARD_WIDTH,
    cardHeight: TOP_BAR_H + thumbH + BOTTOM_BAR_H,
    thumbBoxWidth: THUMB_MAX_W,
    thumbBoxHeight: thumbH,
  };
}

function DragGripDots(props: { color: string }) {
  const dots = [0, 1, 2, 3];
  return (
    <View style={{ gap: 3, alignItems: "center", justifyContent: "center" }}>
      <View style={{ flexDirection: "row", gap: 4 }}>
        <Each of={dots} key={(i) => i}>
          {() => (
            <View
              style={{
                width: 2.5,
                height: 2.5,
                borderRadius: 1.5,
                backgroundColor: props.color,
              }}
            />
          )}
        </Each>
      </View>
      <View style={{ flexDirection: "row", gap: 4 }}>
        <Each of={dots} key={(i) => i}>
          {() => (
            <View
              style={{
                width: 2.5,
                height: 2.5,
                borderRadius: 1.5,
                backgroundColor: props.color,
              }}
            />
          )}
        </Each>
      </View>
    </View>
  );
}

function PreviewActionIcon(props: {
  icon: NativeIconName;
  label: string;
  active?: boolean;
  disabled?: boolean;
  accent?: boolean;
  onPress: () => void;
}) {
  const dark = () => getPlatformPalette().isDark;
  const fg = () => {
    if (props.accent) return "#0A84FF";
    if (props.active) return "#34C759";
    return dark() ? "#F2F2F7" : "#1D1D1F";
  };

  return (
    <Button
      accessibilityLabel={props.label}
      tooltip={
        <View
          style={{
            paddingHorizontal: 8,
            paddingVertical: 4,
            borderRadius: 6,
            backgroundColor: "rgba(24, 24, 28, 0.92)",
            borderWidth: 0.5,
            borderColor: "rgba(255, 255, 255, 0.14)",
          }}
        >
          <Text style={{ fontSize: 11, fontWeight: "500", color: "#FFFFFF" }}>{props.label}</Text>
        </View>
      }
      disabled={props.disabled}
      onPress={props.onPress}
      style={{
        width: 38,
        height: 32,
        borderRadius: 8,
        borderCurve: "continuous",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: props.active
          ? "rgba(52, 199, 89, 0.14)"
          : "transparent",
        cursor: "pointer",
      }}
      hoverStyle={{
        backgroundColor: dark() ? "rgba(255, 255, 255, 0.10)" : "rgba(0, 0, 0, 0.06)",
      }}
    >
      <NativeIcon name={props.icon} size={16} weight="regular" color={fg()} />
    </Button>
  );
}

function PreviewCardContent(props: {
  card: PreviewCardItem;
  thumbBoxWidth: number;
  thumbBoxHeight: number;
  activeProfileId: () => string;
  activeProfileName: () => string;
  settings: () => AppSettings;
  onUploaded: (summary?: UploadBatchSummary) => Promise<void>;
}) {
  usePlatformTheme();

  const busy = signal<"copy" | "save" | "upload" | "ocr" | null>(null);
  const copiedFlash = signal(false);
  const uploadedFlash = signal(false);
  const ocrFlash = signal(false);
  const statusPill = signal<string | null>(null);

  let pillTimer: ReturnType<typeof setTimeout> | null = null;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let fileDragOrigin: { x: number; y: number } | null = null;
  let fileDragStarted = false;

  cleanup(() => {
    if (pillTimer !== null) clearTimeout(pillTimer);
    if (flashTimer !== null) clearTimeout(flashTimer);
  });

  function showPill(msg: string, ms = 1600) {
    statusPill.set(msg);
    if (pillTimer !== null) clearTimeout(pillTimer);
    pillTimer = setTimeout(() => {
      statusPill.set(null);
      pillTimer = null;
    }, ms);
  }

  async function handleCopy() {
    if (busy()) return;
    busy.set("copy");
    try {
      await RpicApi.copyImageFileToClipboard(props.card.path);
      const { id, pixelWidth, pixelHeight } = props.card;
      removePreviewCard(id);
      if (props.settings().enableNotifications) {
        try {
          await Notifications.show({
            id: `rpic-preview-copy-${Date.now()}`,
            title: "已复制截图到剪贴板",
            body: `${pixelWidth} × ${pixelHeight} px`,
          });
        } catch {
          // Ignore when notification capability is unavailable
        }
      }
      return;
    } catch (err) {
      showPill(`复制失败：${String(err).replace(/^Error:\s*/i, "")}`, 2400);
    } finally {
      busy.set(null);
    }
  }

  async function handleSave() {
    if (busy()) return;
    busy.set("save");
    try {
      const now = new Date();
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(
        now.getDate()
      ).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(
        now.getMinutes()
      ).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
      const dest = await FileDialog.saveFile({
        title: "保存截图",
        fileName: `Rpic-${stamp}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!dest) return;
      await RpicApi.savePinFileAs(props.card.path, dest);
      showPill("已保存 PNG");
    } catch (err) {
      showPill(`保存失败：${String(err).replace(/^Error:\s*/i, "")}`, 2400);
    } finally {
      busy.set(null);
    }
  }

  async function handleUpload() {
    if (busy()) return;
    const profileId = props.activeProfileId();
    if (!profileId) {
      showPill("请先配置图床", 2200);
      return;
    }
    busy.set("upload");
    showPill("正在压缩并上传…", 10000);
    try {
      const fmt = props.settings().defaultLinkFormat;
      const customTpl = props.settings().customLinkTemplate;
      const outcome = await RpicApi.uploadFile(props.card.path, profileId, fmt);
      const formatted = RpicApi.formatLink(
        fmt,
        outcome.item.publicUrl,
        outcome.item.originalName,
        customTpl
      );
      const autoCopied = props.settings().autoCopy;
      if (autoCopied) {
        await Clipboard.writeText(formatted);
      }
      await props.onUploaded({
        succeededCount: 1,
        totalCount: 1,
        deduplicatedCount: outcome.wasDeduplicated ? 1 : 0,
        profileName: props.activeProfileName() || outcome.item.profileName,
        autoCopied,
        linkFormat: fmt,
        firstItemName: outcome.item.originalName,
      });
      uploadedFlash.set(true);
      showPill(autoCopied ? `已上传并复制 ${fmt.toUpperCase()}` : "上传成功", 2200);
    } catch (err) {
      showPill(`上传失败：${String(err).replace(/^Error:\s*/i, "")}`, 2800);
    } finally {
      busy.set(null);
    }
  }

  function handleEdit() {
    openPreviewCardInEditor(props.card.id);
  }

  async function handleOcr() {
    if (busy()) return;
    busy.set("ocr");
    showPill("正在识别文字 / 二维码…", 8000);
    try {
      const res = await RpicApi.visionOcrFile(props.card.path);
      if (!res.supported) {
        showPill("当前系统暂不支持离线 OCR", 2200);
        return;
      }
      const qrPayloads = res.barcodes.map((b) => b.payload.trim()).filter(Boolean);
      const output = res.text.trim() || qrPayloads.join("\n");
      if (!output) {
        showPill("未检测到文字或二维码", 2000);
        return;
      }
      await Clipboard.writeText(output);
      ocrFlash.set(true);
      const summary = res.text.trim()
        ? `已复制 ${res.lines.length} 行文字 (${res.durationMs}ms)`
        : `已复制二维码内容 (${res.durationMs}ms)`;
      showPill(summary, 2200);
      if (props.settings().enableNotifications) {
        try {
          await Notifications.show({
            id: `rpic-ocr-${Date.now()}`,
            title: res.text.trim() ? "OCR 文字已复制" : "二维码内容已复制",
            body: output.length > 90 ? `${output.slice(0, 90)}…` : output,
          });
        } catch {
          // ignore
        }
      }
    } catch (err) {
      showPill(`识别失败：${String(err).replace(/^Error:\s*/i, "")}`, 2400);
    } finally {
      busy.set(null);
    }
  }

  function handlePin() {
    promotePreviewCardToPin(props.card.id);
  }

  // Focused card shortcuts (Shottr parity)
  cleanup(keymap.bind("e", handleEdit));
  cleanup(keymap.bind("o", () => void handleOcr()));
  cleanup(keymap.bind("mod+c", () => void handleCopy()));
  cleanup(keymap.bind("mod+s", () => void handleSave()));
  cleanup(keymap.bind("mod+u", () => void handleUpload()));
  cleanup(keymap.bind("enter", () => void handleUpload()));
  cleanup(keymap.bind("p", () => handlePin()));

  const isDark = () => getPlatformPalette().isDark;

  return (
    <View
      onContextMenu={(e) => {
        void Menu.popup(
          [
            {
              label: "标注与打码编辑 (E)",
              onSelect: handleEdit,
            },
            {
              label: busy() === "upload" ? "上传中…" : "上传图床并复制链接",
              disabled: busy() !== null,
              onSelect: () => void handleUpload(),
            },
            {
              label: "复制图片 (⌘C)",
              onSelect: () => void handleCopy(),
            },
            {
              label: "另存为 PNG… (⌘S)",
              onSelect: () => void handleSave(),
            },
            {
              label: "文字 / 二维码识别并复制 (O)",
              disabled: busy() !== null,
              onSelect: () => void handleOcr(),
            },
            {
              label: "转为原尺寸置顶贴图 (P)",
              onSelect: handlePin,
            },
            { type: "separator" },
            {
              label: "关闭预览卡 (Esc)",
              onSelect: () => removePreviewCard(props.card.id),
            },
          ],
          e.pagePosition
        );
      }}
      style={{
        flex: 1,
        borderRadius: 15,
        borderCurve: "continuous",
        backgroundColor: isDark() ? "rgba(38, 39, 44, 0.96)" : "rgba(247, 247, 249, 0.97)",
        borderWidth: 1,
        borderColor: isDark() ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.11)",
        overflow: "hidden",
      }}
    >
      {/* Top drag handle bar — exact Shottr layout: close X left, 8-dot grip center */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: TOP_BAR_H,
          position: "relative",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 9,
        }}
      >
        <Button
          desktop={{ windowDrag: false }}
          accessibilityLabel="关闭预览卡"
          onPress={() => removePreviewCard(props.card.id)}
          style={{
            width: 20,
            height: 20,
            borderRadius: 999,
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
          }}
          hoverStyle={{
            backgroundColor: isDark() ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.08)",
          }}
        >
          <NativeIcon
            name="close"
            size={10}
            weight="semibold"
            color={isDark() ? "rgba(255, 255, 255, 0.65)" : "rgba(0, 0, 0, 0.55)"}
          />
        </Button>

        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "none",
          }}
        >
          <DragGripDots
            color={isDark() ? "rgba(255, 255, 255, 0.34)" : "rgba(0, 0, 0, 0.32)"}
          />
        </View>

        <Text
          style={{
            fontSize: 9.5,
            color: isDark() ? "rgba(255, 255, 255, 0.42)" : "rgba(0, 0, 0, 0.38)",
            userSelect: "none",
          }}
        >
          {props.card.pixelWidth}×{props.card.pixelHeight}
        </Text>
      </View>

      {/* Rounded screenshot thumbnail preview: drag outward to share PNG file to WeChat/Feishu/Browser/Finder; double-click to Pin */}
      <View
        desktop={{ windowDrag: false }}
        tooltip={
          <View
            style={{
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: "rgba(24, 24, 28, 0.92)",
              borderWidth: 0.5,
              borderColor: "rgba(255, 255, 255, 0.14)",
            }}
          >
            <Text style={{ fontSize: 11, fontWeight: "500", color: "#FFFFFF" }}>
              拖出文件到微信 / 飞书 / 浏览器，或双击贴图（拖顶栏移动卡片）
            </Text>
          </View>
        }
        onPressDown={(e) => {
          fileDragOrigin = { x: e.position.x, y: e.position.y };
          fileDragStarted = false;
        }}
        onMouseMove={(e) => {
          if (!fileDragOrigin || fileDragStarted) return;
          const dist = Math.hypot(
            e.position.x - fileDragOrigin.x,
            e.position.y - fileDragOrigin.y
          );
          if (dist >= 5) {
            fileDragStarted = true;
            fileDragOrigin = null;
            RpicApi.startFileDrag(props.card.path);
          }
        }}
        onMouseUp={() => {
          fileDragOrigin = null;
          fileDragStarted = false;
        }}
        onPress={(e) => {
          if (e.clickCount >= 2) handlePin();
        }}
        style={{
          paddingHorizontal: 12,
          alignItems: "center",
          justifyContent: "center",
          position: "relative",
          cursor: "grab",
        }}
      >
        <View
          style={{
            width: props.thumbBoxWidth,
            height: props.thumbBoxHeight,
            borderRadius: 9,
            borderCurve: "continuous",
            overflow: "hidden",
            backgroundColor: isDark() ? "#1C1C1E" : "#FFFFFF",
            borderWidth: 0.5,
            borderColor: isDark() ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.08)",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Image
            src={props.card.fileUri}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "contain",
            }}
          />
        </View>

        {/* Inline status pill overlaid cleanly at bottom of thumbnail */}
        <If when={statusPill()}>
          {(msg) => (
            <View
              style={{
                position: "absolute",
                bottom: 8,
                left: 16,
                right: 16,
                alignItems: "center",
                pointerEvents: "none",
              }}
            >
              <View
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  backgroundColor: "rgba(22, 23, 27, 0.88)",
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: "500",
                    color: "#FFFFFF",
                    userSelect: "none",
                  }}
                >
                  {msg()}
                </Text>
              </View>
            </View>
          )}
        </If>
      </View>

      {/* Bottom minimalist Shottr-style monochrome icon action row */}
      <View
        style={{
          height: BOTTOM_BAR_H,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-evenly",
          paddingHorizontal: 10,
        }}
      >
        <PreviewActionIcon
          icon="edit"
          label="标注与打码编辑 (E)"
          disabled={busy() !== null}
          onPress={handleEdit}
        />
        <PreviewActionIcon
          icon={copiedFlash() ? "check" : "copy"}
          label="复制并关闭 (⌘C)"
          active={copiedFlash()}
          disabled={busy() !== null}
          onPress={() => void handleCopy()}
        />
        <PreviewActionIcon
          icon="save"
          label="另存为 PNG (⌘S)"
          disabled={busy() !== null}
          onPress={() => void handleSave()}
        />
        <PreviewActionIcon
          icon={uploadedFlash() ? "check" : "cloud"}
          label="一键上传图床并复制链接 (↵ / ⌘U)"
          active={uploadedFlash()}
          accent={busy() === "upload"}
          disabled={busy() !== null}
          onPress={() => void handleUpload()}
        />
        <PreviewActionIcon
          icon={ocrFlash() ? "check" : "ocr"}
          label="离线 OCR / 二维码识别并复制 (O)"
          active={ocrFlash()}
          accent={busy() === "ocr"}
          disabled={busy() !== null}
          onPress={() => void handleOcr()}
        />
        <PreviewActionIcon
          icon="pin"
          label="转为原尺寸置顶贴图 (P)"
          disabled={busy() !== null}
          onPress={handlePin}
        />
      </View>
    </View>
  );
}

export function CapturePreviewWindowsHost(props: CapturePreviewWindowsHostProps) {
  return (
    <Each of={previewCards()} key={(c) => c.id}>
      {(cardAccessor) => {
        const card = cardAccessor();
        const layout = computePreviewCardLayout(card.logicalWidth, card.logicalHeight);
        return (
          <Window
            id={`rpic-preview-${card.id}`}
            title="Rpic Preview"
            kind="panel"
            level="floating"
            frame="none"
            transparent
            shadow
            resizable={false}
            taskbar={false}
            workspaces="all"
            focusable
            activate={false}
            closeOnEscape
            defaultPosition={{ x: card.cardX, y: card.cardY }}
            defaultSize={{ width: layout.cardWidth, height: layout.cardHeight }}
            onOpenChange={(e) => {
              if (!e.open) removePreviewCard(card.id);
            }}
          >
            {() => (
              <PreviewCardContent
                card={card}
                thumbBoxWidth={layout.thumbBoxWidth}
                thumbBoxHeight={layout.thumbBoxHeight}
                activeProfileId={props.activeProfileId}
                activeProfileName={props.activeProfileName}
                settings={props.settings}
                onUploaded={props.onUploaded}
              />
            )}
          </Window>
        );
      }}
    </Each>
  );
}
