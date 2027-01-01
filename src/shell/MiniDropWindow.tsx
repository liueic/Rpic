import {
  cleanup,
  Clipboard,
  createAnimatedValue,
  effect,
  signal,
  Text,
  token,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import {
  formatTargetLabel,
  RpicApi,
  type AppSettings,
  type UploadOutcome,
} from "../api/rpicApi";
import type { UploadBatchSummary } from "../pages/UploadPage";
import { getPlatformPalette, isLinuxOS } from "../theme/platformTheme";
import { PLATFORM_EASE } from "../ui/NativeControls";
import { NativeIcon } from "../ui/NativeIcon";

export interface MiniDropWindowProps {
  visible: () => boolean;
  activeProfileId: () => string;
  activeProfileName: () => string;
  settings: () => AppSettings;
  onUploaded: (summary?: UploadBatchSummary) => Promise<void>;
  onClose: () => void;
}

type MiniStatusKind = "idle" | "compressing" | "uploading" | "success" | "error";

interface MiniEntry {
  name: string;
  source: "file" | "clipboard" | "url";
  path?: string;
  url?: string;
  bytes?: Uint8Array;
}

function extractBaseName(pathOrUri: string): string {
  const clean = pathOrUri.replace(/\\/g, "/");
  const last = clean.split("/").pop() ?? "image";
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function extractUrlName(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const last = parsed.pathname.split("/").filter(Boolean).pop();
    if (last) {
      try {
        return decodeURIComponent(last);
      } catch {
        return last;
      }
    }
    return parsed.hostname || "web-image";
  } catch {
    return "web-image";
  }
}

function MiniDropContent(props: Omit<MiniDropWindowProps, "visible">) {
  const isDragging = signal(false);
  const busy = signal(false);
  const statusKind = signal<MiniStatusKind>("idle");
  const statusText = signal<string>("拖入图片或点击粘贴");

  const iconScale = createAnimatedValue(1);
  const iconY = createAnimatedValue(0);

  let disposed = false;
  let resetTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    disposed = true;
    if (resetTimer !== null) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
  });

  effect(() => {
    const dragging = isDragging();
    void iconScale.spring(dragging ? 1.16 : 1, { stiffness: 420, damping: 24 });
    void iconY.spring(dragging ? -3 : 0, { stiffness: 420, damping: 24 });
  });

  function scheduleIdleReset(delayMs = 2600) {
    if (resetTimer !== null) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      if (!disposed && !busy()) {
        statusKind.set("idle");
        statusText.set("拖入图片或点击粘贴");
      }
    }, delayMs);
  }

  function showError(msg: string) {
    statusKind.set("error");
    const compact = msg.replace(/^Error:\s*/i, "").trim();
    statusText.set(compact.length > 34 ? `${compact.slice(0, 33)}…` : compact);
    scheduleIdleReset(3400);
  }

  async function processEntries(entries: MiniEntry[]) {
    if (entries.length === 0 || busy()) return;

    const profileId = props.activeProfileId();
    if (!profileId) {
      showError("请先配置 S3 图床");
      return;
    }

    if (resetTimer !== null) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }

    busy.set(true);
    const fmt = props.settings().defaultLinkFormat;
    const customTpl = props.settings().customLinkTemplate;
    const profileName = props.activeProfileName() || "默认 S3";

    const links: string[] = [];
    let deduplicatedCount = 0;
    let firstItemName: string | undefined;
    let lastErr: string | null = null;

    try {
      for (let i = 0; i < entries.length; i += 1) {
        if (disposed) return;
        const entry = entries[i];
        const taskId = `mini-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`;
        const countLabel = entries.length > 1 ? ` (${i + 1}/${entries.length})` : "";

        try {
          statusKind.set("compressing");
          statusText.set(`压缩中${countLabel}…`);

          const prepared =
            entry.source === "file" && entry.path
              ? await RpicApi.prepareUploadFile(taskId, entry.path, profileId, fmt)
              : entry.source === "url" && entry.url
                ? await RpicApi.prepareUploadUrl(taskId, entry.url, profileId, fmt)
                : await RpicApi.prepareUploadBytes(
                    taskId,
                    entry.bytes ?? new Uint8Array(),
                    entry.name,
                    profileId,
                    fmt
                  );

          if (disposed) return;

          let outcome: UploadOutcome;
          if (prepared.wasDeduplicated && prepared.deduplicatedOutcome) {
            outcome = prepared.deduplicatedOutcome;
          } else {
            statusKind.set("uploading");
            statusText.set(`上传中${countLabel}…`);
            outcome = await RpicApi.commitPreparedUpload(taskId, prepared.preparedId);
          }

          if (disposed) return;

          const formatted = RpicApi.formatLink(
            fmt,
            outcome.item.publicUrl,
            outcome.item.originalName,
            customTpl
          );
          links.push(formatted);
          if (outcome.wasDeduplicated) deduplicatedCount += 1;
          if (!firstItemName) {
            firstItemName = outcome.item.originalName || entry.name;
          }
        } catch (err) {
          lastErr = String(err);
        }
      }

      if (disposed) return;

      if (links.length > 0) {
        const autoCopied = props.settings().autoCopy;
        if (autoCopied) {
          await Clipboard.writeText(links.join("\n"));
        }
        await props.onUploaded({
          succeededCount: links.length,
          totalCount: entries.length,
          deduplicatedCount,
          profileName,
          autoCopied,
          linkFormat: fmt,
          firstItemName,
        });
        if (!disposed) {
          statusKind.set("success");
          statusText.set(
            autoCopied
              ? links.length > 1
                ? `已上传 ${links.length} 张并复制`
                : "已上传并复制"
              : links.length > 1
                ? `已上传 ${links.length} 张`
                : "上传成功"
          );
          scheduleIdleReset(2800);
        }
      } else {
        showError(lastErr ?? "上传失败");
      }
    } finally {
      if (!disposed) {
        busy.set(false);
      }
    }
  }

  async function handleDrop(uris: string[], links: string[]) {
    const entries: MiniEntry[] = [];
    try {
      if (uris.length > 0) {
        const expanded = await RpicApi.expandPaths(uris);
        for (const p of expanded) {
          entries.push({
            name: extractBaseName(p),
            source: "file",
            path: p,
          });
        }
      }

      const seenLinks = new Set<string>();
      for (const raw of links) {
        const link = raw.trim();
        if (!/^https?:\/\//i.test(link) || seenLinks.has(link)) continue;
        seenLinks.add(link);
        entries.push({
          name: extractUrlName(link),
          source: "url",
          url: link,
        });
      }

      if (entries.length === 0) {
        showError("未检测到图片或链接");
        return;
      }

      await processEntries(entries);
    } catch (err) {
      showError(String(err));
    }
  }

  async function handleClipboardUpload() {
    if (busy()) return;
    try {
      const files = await Clipboard.readFiles();
      if (files.length > 0) {
        await handleDrop(files, []);
        return;
      }

      const img = await Clipboard.readImage();
      if (img) {
        const res = await fetch(img.url);
        const bytes = await res.bytes();
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        await processEntries([
          {
            name: `mini-clipboard-${stamp}.png`,
            source: "clipboard",
            bytes,
          },
        ]);
        return;
      }

      const text = (await Clipboard.readText()).trim();
      if (text) {
        const urls = text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => /^https?:\/\//i.test(line));
        if (urls.length > 0) {
          await handleDrop([], urls);
          return;
        }
      }

      showError("剪贴板无图片或链接");
    } catch (err) {
      showError(String(err));
    }
  }

  const p = () => getPlatformPalette();

  const mainIcon = () => {
    const k = statusKind();
    if (k === "success") return "check" as const;
    if (k === "error") return "warning" as const;
    if (k === "compressing") return "compress" as const;
    return "upload" as const;
  };

  const statusColor = (): string => {
    const k = statusKind();
    if (k === "success") return p().successFg;
    if (k === "error") return token("destructive");
    if (k === "compressing" || k === "uploading") return token("primary");
    return token("foreground");
  };

  return (
    <View
      onFileDragEnter={() => isDragging.set(true)}
      onFileDragLeave={() => isDragging.set(false)}
      onFileDrop={(e) => {
        isDragging.set(false);
        void handleDrop(e.uris ?? [], e.links ?? []);
      }}
      style={{
        flex: 1,
        // Popover material comes from the Window backdrop; keep content layer transparent.
        backgroundColor: "transparent",
        borderRadius: p().isMac ? 12 : 8,
        borderCurve: p().borderCurve,
        paddingHorizontal: 12,
        paddingTop: 4,
        paddingBottom: 10,
        gap: 8,
        overflow: "hidden",
      }}
    >
      {/* Compact Draggable Header Bar */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: 26,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 11.5,
            fontWeight: "500",
            color: token("muted-foreground"),
            numberOfLines: 1,
            userSelect: "none",
          }}
        >
          {props.activeProfileName() ? `拖入即传 · ${props.activeProfileName()}` : "拖入即传"}
        </Text>

        <Button
          desktop={{ windowDrag: false }}
          accessibilityLabel="关闭悬浮窗"
          onPress={props.onClose}
          style={{
            width: 22,
            height: 22,
            borderRadius: 6,
            backgroundColor: "transparent",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            transitionProperty: "background-color, transform",
            transitionDuration: "120ms",
            transitionTimingFunction: PLATFORM_EASE,
          }}
          hoverStyle={{ backgroundColor: p().subtleHoverBg }}
          activeStyle={{ backgroundColor: p().subtlePressedBg, scale: 0.92 }}
        >
          <NativeIcon name="close" size={11} weight="medium" color={token("muted-foreground")} />
        </Button>
      </View>

      {/* Main Drop / Click-to-Paste Target — floats directly on popover glass */}
      <Button
        disabled={busy()}
        accessibilityLabel="拖入图片或点击粘贴上传"
        onPress={() => void handleClipboardUpload()}
        style={{
          flex: 1,
          borderRadius: 10,
          borderCurve: p().borderCurve,
          borderWidth: isDragging() ? 1.5 : 1,
          borderStyle: "dashed",
          borderColor: isDragging()
            ? token("primary")
            : statusKind() === "error"
              ? token("destructive")
              : p().isMac
                ? "rgba(128, 128, 128, 0.42)"
                : p().controlBevelBottom,
          backgroundColor: isDragging()
            ? p().dropActiveBg
            : p().isMac
              ? "rgba(255, 255, 255, 0.05)"
              : "transparent",
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 12,
          paddingVertical: 10,
          gap: 6,
          cursor: "pointer",
          transitionProperty: "background-color, border-color",
          transitionDuration: "150ms",
          transitionTimingFunction: PLATFORM_EASE,
        }}
        hoverStyle={{
          borderColor: token("primary"),
          backgroundColor: isDragging() ? p().dropActiveBg : "rgba(128, 128, 128, 0.08)",
        }}
        disabledStyle={{ opacity: 0.82 }}
      >
        <View
          style={{
            alignItems: "center",
            justifyContent: "center",
            transform: [{ scale: iconScale }, { translateY: iconY }],
          }}
        >
          <NativeIcon
            name={mainIcon()}
            size={24}
            weight="medium"
            color={
              isDragging()
                ? token("primary")
                : statusKind() === "success"
                  ? p().successFg
                  : statusKind() === "error"
                    ? token("destructive")
                    : token("primary")
            }
          />
        </View>

        <Text
          style={{
            fontSize: 12,
            fontWeight: "500",
            color: statusColor(),
            textAlign: "center",
            numberOfLines: 1,
            maxWidth: "100%",
            userSelect: "none",
          }}
        >
          {isDragging() ? "松开立即上传" : statusKind() === "idle" ? "拖入图片或按 ⌘V" : statusText()}
        </Text>
      </Button>

      {/* Quiet footer: compression preset + auto-copy state */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 2,
        }}
      >
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 10.5,
            color: token("muted-foreground"),
            numberOfLines: 1,
            userSelect: "none",
          }}
        >
          {formatTargetLabel(props.settings().compress)}
        </Text>
        <Text
          style={{
            fontSize: 10.5,
            color: props.settings().autoCopy ? token("muted-foreground") : token("muted-foreground"),
            numberOfLines: 1,
            userSelect: "none",
          }}
        >
          {props.settings().autoCopy ? "自动复制链接" : "不自动复制"}
        </Text>
      </View>
    </View>
  );
}

export function MiniDropWindow(props: MiniDropWindowProps) {
  return (
    <If when={props.visible()}>
      <Window
        id="rpic-mini-drop"
        kind="panel"
        level="floating"
        title="Rpic 悬浮上传"
        defaultSize={{ width: 272, height: 176 }}
        minSize={{ width: 240, height: 160 }}
        maxSize={{ width: 320, height: 220 }}
        resizable={false}
        movable={true}
        minimizable={false}
        maximizable={false}
        closable={true}
        closeOnPress={false}
        closeOnEscape={false}
        closeOnBlur={false}
        taskbar={false}
        backdrop={isLinuxOS ? "none" : "popover"}
        shadow={true}
        restoreBounds
        titleBar={{ style: "hidden", height: 28, controls: "app" }}
        onClosePress={() => props.onClose()}
        onOpenChange={(e) => {
          if (!e.open) {
            props.onClose();
          }
        }}
      >
        {() => (
          <MiniDropContent
            activeProfileId={props.activeProfileId}
            activeProfileName={props.activeProfileName}
            settings={props.settings}
            onUploaded={props.onUploaded}
            onClose={props.onClose}
          />
        )}
      </Window>
    </If>
  );
}
