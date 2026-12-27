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
  RpicApi,
  type AppSettings,
  type UploadOutcome,
} from "../api/rpicApi";
import type { UploadBatchSummary } from "../pages/UploadPage";
import { getFluentPalette } from "../theme/platformTheme";
import { FLUENT_EASE } from "../ui/FluentControls";
import { FluentIcon } from "../ui/FluentIcon";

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

  const pillBg = () => {
    const k = statusKind();
    if (k === "success") return getFluentPalette().successBg;
    if (k === "error") return "rgba(196, 43, 28, 0.16)";
    if (k === "compressing" || k === "uploading") return getFluentPalette().dropActiveBg;
    return getFluentPalette().badgeBg;
  };

  const pillFg = () => {
    const k = statusKind();
    if (k === "success") return getFluentPalette().successFg;
    if (k === "error") return token("destructive");
    if (k === "compressing" || k === "uploading") return token("primary");
    return token("muted-foreground");
  };

  const mainIcon = () => {
    const k = statusKind();
    if (k === "success") return "check" as const;
    if (k === "error") return "warning" as const;
    if (k === "compressing") return "compress" as const;
    return "upload" as const;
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
        backgroundColor: getFluentPalette().layerBg,
        padding: 8,
        gap: 6,
      }}
    >
      {/* Compact Draggable Header Bar */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: 24,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          paddingHorizontal: 2,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 16,
              height: 16,
              borderRadius: 4,
              backgroundColor: token("primary"),
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <Text
              style={{
                fontSize: 9,
                fontWeight: "700",
                color: token("primary-foreground"),
                userSelect: "none",
              }}
            >
              R
            </Text>
          </View>
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 1,
              borderRadius: 4,
              backgroundColor: getFluentPalette().badgeBg,
              maxWidth: 180,
            }}
          >
            <Text
              style={{
                fontSize: 10,
                fontWeight: "600",
                color: token("foreground"),
                numberOfLines: 1,
                userSelect: "none",
              }}
            >
              {props.activeProfileName() || "未配置 S3"}
            </Text>
          </View>
        </View>

        <Button
          desktop={{ windowDrag: false }}
          accessibilityLabel="关闭悬浮上传窗"
          onPress={props.onClose}
          style={{
            width: 22,
            height: 22,
            borderRadius: 4,
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            transitionProperty: "background-color, transform",
            transitionDuration: "120ms",
            transitionTimingFunction: FLUENT_EASE,
          }}
          hoverStyle={{ backgroundColor: getFluentPalette().subtleHoverBg }}
          activeStyle={{ backgroundColor: getFluentPalette().subtlePressedBg, scale: 0.92 }}
        >
          <Text
            style={{
              fontSize: 13,
              fontWeight: "600",
              color: token("muted-foreground"),
              userSelect: "none",
            }}
          >
            ×
          </Text>
        </Button>
      </View>

      {/* Main Drop / Click-to-Paste Capsule */}
      <Button
        disabled={busy()}
        accessibilityLabel="拖入图片或点击粘贴上传"
        onPress={() => void handleClipboardUpload()}
        style={{
          flex: 1,
          borderRadius: 8,
          borderWidth: isDragging() ? 2 : 1.5,
          borderStyle: "dashed",
          borderColor: isDragging()
            ? token("primary")
            : statusKind() === "error"
              ? token("destructive")
              : getFluentPalette().controlBevelBottom,
          backgroundColor: isDragging()
            ? getFluentPalette().dropActiveBg
            : getFluentPalette().cardBg,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 10,
          paddingVertical: 8,
          gap: 8,
          cursor: "pointer",
          transitionProperty: "background-color, border-color, transform",
          transitionDuration: "150ms",
          transitionTimingFunction: FLUENT_EASE,
        }}
        hoverStyle={{
          borderColor: token("primary"),
          backgroundColor: getFluentPalette().cardHoverBg,
        }}
        activeStyle={{ scale: 0.985 }}
        disabledStyle={{ opacity: 0.78 }}
      >
        <View
          style={{
            width: 34,
            height: 34,
            borderRadius: 17,
            backgroundColor: isDragging()
              ? token("primary")
              : getFluentPalette().badgeBg,
            alignItems: "center",
            justifyContent: "center",
            transform: [{ scale: iconScale }, { translateY: iconY }],
          }}
        >
          <FluentIcon
            name={mainIcon()}
            size={16}
            color={
              isDragging()
                ? token("primary-foreground")
                : statusKind() === "success"
                  ? getFluentPalette().successFg
                  : statusKind() === "error"
                    ? token("destructive")
                    : token("primary")
            }
          />
        </View>

        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 3,
            borderRadius: 999,
            backgroundColor: pillBg(),
            maxWidth: "100%",
          }}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: "600",
              color: pillFg(),
              numberOfLines: 1,
              userSelect: "none",
            }}
          >
            {isDragging() ? "松开立即上传" : statusText()}
          </Text>
        </View>
      </Button>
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
        defaultSize={{ width: 268, height: 162 }}
        minSize={{ width: 240, height: 150 }}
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
        backdrop="popover"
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
