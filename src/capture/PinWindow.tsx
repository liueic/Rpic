import { cleanup, Clipboard, Image, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FileDialog, Menu, Window } from "nsh/desktop";
import { RpicApi, type AppSettings } from "../api/rpicApi";
import type { UploadBatchSummary } from "../pages/UploadPage";
import { NativeIcon } from "../ui/NativeIcon";
import { pinnedItems, removePinItem, type PinItem } from "./captureState";

export interface PinWindowsHostProps {
  activeProfileId: () => string;
  activeProfileName: () => string;
  settings: () => AppSettings;
  onUploaded: (summary?: UploadBatchSummary) => Promise<void>;
}

function PinCardContent(props: {
  pin: PinItem;
  activeProfileId: () => string;
  activeProfileName: () => string;
  settings: () => AppSettings;
  onUploaded: (summary?: UploadBatchSummary) => Promise<void>;
}) {
  const opacity = signal(1);
  const hovered = signal(false);
  const uploading = signal(false);
  const badgeText = signal<string | null>(null);

  let badgeTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (badgeTimer !== null) {
      clearTimeout(badgeTimer);
      badgeTimer = null;
    }
  });

  function flashBadge(msg: string, ms = 1400) {
    badgeText.set(msg);
    if (badgeTimer !== null) clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => {
      badgeText.set(null);
      badgeTimer = null;
    }, ms);
  }

  async function handleCopy() {
    try {
      await RpicApi.copyImageFileToClipboard(props.pin.path);
      flashBadge("已复制图片");
    } catch (err) {
      flashBadge(`复制失败：${String(err).replace(/^Error:\s*/i, "")}`, 2400);
    }
  }

  async function handleUpload() {
    if (uploading()) return;
    const profileId = props.activeProfileId();
    if (!profileId) {
      flashBadge("请先配置图床", 2200);
      return;
    }
    uploading.set(true);
    flashBadge("上传中…", 8000);
    try {
      const fmt = props.settings().defaultLinkFormat;
      const customTpl = props.settings().customLinkTemplate;
      const outcome = await RpicApi.uploadFile(props.pin.path, profileId, fmt);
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
      flashBadge(autoCopied ? "已上传并复制链接" : "上传成功", 1800);
    } catch (err) {
      flashBadge(`上传失败：${String(err).replace(/^Error:\s*/i, "")}`, 2800);
    } finally {
      uploading.set(false);
    }
  }

  async function handleSaveAs() {
    try {
      const dest = await FileDialog.saveFile({
        title: "另存贴图",
        fileName: `Rpic-pin-${props.pin.pixelWidth}x${props.pin.pixelHeight}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!dest) return;
      await RpicApi.savePinFileAs(props.pin.path, dest);
      flashBadge("已保存 PNG");
    } catch (err) {
      flashBadge(`保存失败：${String(err).replace(/^Error:\s*/i, "")}`, 2400);
    }
  }

  return (
    <View
      desktop={{ windowDrag: true }}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onWheel={(e) => {
        const delta = e.delta.y > 0 ? -0.06 : 0.06;
        const next = Math.max(0.25, Math.min(1, Number((opacity() + delta).toFixed(2))));
        opacity.set(next);
        flashBadge(`透明度 ${Math.round(next * 100)}%`, 900);
      }}
      onContextMenu={(e) => {
        void Menu.popup(
          [
            {
              label: uploading() ? "正在上传…" : "上传到图床并复制链接",
              disabled: uploading(),
              onSelect: () => void handleUpload(),
            },
            {
              label: "复制图片到剪贴板",
              onSelect: () => void handleCopy(),
            },
            {
              label: "另存为 PNG…",
              onSelect: () => void handleSaveAs(),
            },
            { type: "separator" },
            {
              label: "重置透明度 (100%)",
              onSelect: () => {
                opacity.set(1);
                flashBadge("透明度 100%");
              },
            },
            {
              label: "关闭贴图 (Esc)",
              onSelect: () => removePinItem(props.pin.id),
            },
          ],
          e.pagePosition
        );
      }}
      style={{
        flex: 1,
        position: "relative",
        borderRadius: 8,
        borderCurve: "continuous",
        overflow: "hidden",
        borderWidth: 1,
        borderColor: hovered() ? "rgba(10, 132, 255, 0.72)" : "rgba(0, 0, 0, 0.16)",
        backgroundColor: "transparent",
        opacity: opacity(),
      }}
    >
      <Image
        src={props.pin.fileUri}
        style={{
          width: "100%",
          height: "100%",
          objectFit: "contain",
        }}
      />

      {/* Hover mini action bar */}
      <If when={hovered()}>
        <View
          desktop={{ windowDrag: false }}
          style={{
            position: "absolute",
            top: 8,
            right: 8,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 5,
            paddingVertical: 4,
            borderRadius: 999,
            backgroundColor: "rgba(24, 24, 28, 0.84)",
            borderWidth: 0.75,
            borderColor: "rgba(255, 255, 255, 0.16)",
          }}
        >
          <Button
            accessibilityLabel="上传贴图到图床"
            disabled={uploading()}
            onPress={() => void handleUpload()}
            style={{
              height: 24,
              paddingHorizontal: 8,
              borderRadius: 999,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              backgroundColor: "#0A84FF",
              cursor: "pointer",
            }}
          >
            <NativeIcon name="upload" size={11.5} color="#FFFFFF" />
            <Text style={{ fontSize: 11, fontWeight: "600", color: "#FFFFFF", userSelect: "none" }}>
              {uploading() ? "上传中" : "上传"}
            </Text>
          </Button>
          <Button
            accessibilityLabel="复制贴图"
            onPress={() => void handleCopy()}
            style={{
              width: 24,
              height: 24,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
            hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.14)" }}
          >
            <NativeIcon name="copy" size={11.5} color="#FFFFFF" />
          </Button>
          <Button
            accessibilityLabel="关闭贴图"
            onPress={() => removePinItem(props.pin.id)}
            style={{
              width: 24,
              height: 24,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
            hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.14)" }}
          >
            <NativeIcon name="close" size={11.5} color="#FFFFFF" />
          </Button>
        </View>
      </If>

      {/* Transient opacity / action badge */}
      <If when={badgeText()}>
        {(msg) => (
          <View
            style={{
              position: "absolute",
              bottom: 10,
              left: 0,
              right: 0,
              alignItems: "center",
              pointerEvents: "none",
            }}
          >
            <View
              style={{
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 999,
                backgroundColor: "rgba(24, 24, 28, 0.86)",
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "500", color: "#FFFFFF", userSelect: "none" }}>
                {msg()}
              </Text>
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

export function PinWindowsHost(props: PinWindowsHostProps) {
  return (
    <Each of={pinnedItems()} key={(p) => p.id}>
      {(pinAccessor) => {
        const pin = pinAccessor();
        const w = Math.max(120, Math.round(pin.logicalWidth));
        const h = Math.max(80, Math.round(pin.logicalHeight));
        return (
          <Window
            id={`rpic-pin-${pin.id}`}
            title="Rpic Pin"
            kind="panel"
            level="floating"
            frame="none"
            transparent
            shadow
            resizable
            aspectRatio={w / h}
            taskbar={false}
            workspaces="all"
            activate={false}
            closeOnEscape
            defaultPosition={{ x: pin.originX, y: pin.originY }}
            defaultSize={{ width: w, height: h }}
            minSize={{ width: 96, height: 64 }}
            onOpenChange={(e) => {
              if (!e.open) removePinItem(pin.id);
            }}
          >
            {() => (
              <PinCardContent
                pin={pin}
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
