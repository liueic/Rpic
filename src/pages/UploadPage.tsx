import {
  Clipboard,
  createAnimatedValue,
  createMotion,
  effect,
  Image,
  keymap,
  openUrl,
  Scroll,
  signal,
  Text,
  token,
  View,
  windowSize,
} from "nsh";
import { Button } from "nsh/base";
import { currentWindow, FileDialog } from "nsh/desktop";
import {
  formatBytes,
  formatSavedBadge,
  formatTargetLabel,
  profileSubtitle,
  RpicApi,
  type AppSettings,
  type LinkFormat,
  type PreparedUploadInfo,
  type StorageProfile,
  type UploadOutcome,
} from "../api/rpicApi";
import { getPlatformPalette } from "../theme/platformTheme";
import {
  NativeBadge,
  NativeButton,
  NativeGroup,
  NativeInfoBar,
  NativeToolbarButton,
  NativeToolbarGroup,
  NativePageEnter,
  NativeSegmentedControl,
  PLATFORM_EASE,
} from "../ui/NativeControls";
import { NativeIcon } from "../ui/NativeIcon";
import { PageScaffold } from "../ui/PageScaffold";
import { sidebarHidden, sidebarWidth } from "../shell/sidebarState";

export interface UploadTaskItem {
  id: string;
  name: string;
  source: "file" | "clipboard" | "url";
  sourcePath?: string;
  sourceUrl?: string;
  sourceBytes?: Uint8Array;
  previewSrc: string | null;
  status: "compressing" | "uploading" | "done" | "error" | "cancelled";
  preparedInfo?: PreparedUploadInfo;
  error?: string;
  outcome?: UploadOutcome;
}

export interface UploadBatchSummary {
  succeededCount: number;
  totalCount: number;
  deduplicatedCount: number;
  profileName: string;
  autoCopied: boolean;
  linkFormat: LinkFormat;
  firstItemName?: string;
}

const CONCURRENCY = 3;
export const MAX_UPLOAD_TASKS = 100;

function isActiveTask(task: UploadTaskItem): boolean {
  return task.status === "compressing" || task.status === "uploading";
}

function canRetryTask(task: UploadTaskItem): boolean {
  if (task.source === "file") return Boolean(task.sourcePath);
  if (task.source === "url") return Boolean(task.sourceUrl);
  return Boolean(task.sourceBytes && task.sourceBytes.byteLength > 0);
}

/**
 * Caps upload task history to `maxTasks` while preserving every active
 * (`compressing` / `uploading`) task and trimming the oldest finished
 * (`done` / `error` / `cancelled`) tasks first.
 */
export function capUploadTasks(
  tasks: UploadTaskItem[],
  maxTasks = MAX_UPLOAD_TASKS
): UploadTaskItem[] {
  if (tasks.length <= maxTasks) return tasks;

  let activeCount = 0;
  for (const task of tasks) {
    if (isActiveTask(task)) activeCount += 1;
  }

  const finishedBudget = Math.max(0, maxTasks - activeCount);
  let finishedKept = 0;
  const kept: UploadTaskItem[] = [];

  for (const task of tasks) {
    if (isActiveTask(task)) {
      kept.push(task);
    } else if (finishedKept < finishedBudget) {
      kept.push(task);
      finishedKept += 1;
    }
  }

  return kept;
}

const LINK_FORMATS: { id: LinkFormat; label: string }[] = [
  { id: "markdown", label: "Markdown" },
  { id: "url", label: "URL" },
  { id: "html", label: "HTML" },
  { id: "ubb", label: "UBB" },
  { id: "custom", label: "自定义" },
];

export interface UploadPageProps {
  profiles: () => StorageProfile[];
  activeProfileId: () => string;
  onSelectProfileId: (id: string) => void;
  settings: () => AppSettings;
  onChangeLinkFormat: (fmt: LinkFormat) => void;
  tasks: () => UploadTaskItem[];
  onSetTasks: (updater: (prev: UploadTaskItem[]) => UploadTaskItem[]) => void;
  onUploadComplete: (summary?: UploadBatchSummary) => Promise<void>;
  onNavigateStorage: () => void;
  onNavigateSettings: () => void;
  onStartCapture?: () => void;
  registerPasteHandler: (fn: () => Promise<void>) => void;
  /** Whether this page is the visible tab. Hidden kept-alive pages must not bind global keys. */
  active?: () => boolean;
}

function isCancelledError(err: unknown): boolean {
  const msg = String(err).toLowerCase();
  return msg.includes("已取消") || msg.includes("cancel");
}

function formatUploadingSubtitle(info?: PreparedUploadInfo): string {
  if (!info) return "上传中…";
  const orig = formatBytes(info.originalSize);
  const comp = formatBytes(info.compressedSize);
  const pct =
    info.originalSize > 0
      ? info.savedPercent >= 0
        ? `-${info.savedPercent.toFixed(1)}%`
        : `+${Math.abs(info.savedPercent).toFixed(1)}%`
      : "0%";
  const hdr = info.hdrPreserved ? " · HDR" : "";
  return `上传中… (${orig} → ${comp}, ${pct}${hdr})`;
}

function TaskRow(props: {
  task: () => UploadTaskItem;
  copiedId: () => string | null;
  onCopy: (task: UploadTaskItem) => void;
  onRetry: (task: UploadTaskItem) => void;
  onCancel: (task: UploadTaskItem) => void;
}) {
  const isCopied = () => props.copiedId() === props.task().id;
  const thumb = () => props.task().outcome?.item.thumbUri ?? props.task().previewSrc;
  const p = getPlatformPalette;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 12,
        paddingVertical: 9,
        backgroundColor: token("card"),
        gap: 12,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 11, flex: 1, minWidth: 0 }}>
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 6,
            borderCurve: "continuous",
            backgroundColor: token("muted"),
            overflow: "hidden",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <If
            when={thumb()}
            else={<NativeIcon name="image" size={16} color={token("muted-foreground")} />}
          >
            {(src) => <Image src={src()} style={{ width: 36, height: 36, objectFit: "cover" }} />}
          </If>
        </View>

        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text
              style={{
                fontSize: 12.5,
                fontWeight: "500",
                color: token("foreground"),
                numberOfLines: 1,
                flexShrink: 1,
              }}
            >
              {props.task().name}
            </Text>
            <If when={props.task().status === "done" ? props.task().outcome : null}>
              {(out) => {
                const badge = out().wasCompressionSkipped
                  ? "直传"
                  : formatSavedBadge(out().item.originalSize, out().item.uploadedSize);
                return (
                  <Text style={{ fontSize: 11.5, color: p().successFg }}>
                    {`${out().item.uploadedFormat.toUpperCase()} · ${badge}${out().hdrPreserved ? " · HDR" : ""}`}
                  </Text>
                );
              }}
            </If>
            <If when={props.task().status === "done" && Boolean(props.task().outcome?.wasDeduplicated)}>
              <NativeBadge tone="accent" label="秒传" />
            </If>
            <If when={props.task().status === "cancelled"}>
              <NativeBadge tone="neutral" label="已取消" />
            </If>
          </View>

          <If when={props.task().status === "compressing"}>
            <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
              {props.task().source === "url" ? "拉取并压缩中…" : "压缩处理中…"}
            </Text>
          </If>
          <If when={props.task().status === "uploading"}>
            <Text style={{ fontSize: 11.5, color: token("primary"), numberOfLines: 1 }}>
              {formatUploadingSubtitle(props.task().preparedInfo)}
            </Text>
          </If>
          <If when={props.task().status === "error"}>
            <Text style={{ fontSize: 11.5, color: token("destructive"), numberOfLines: 1 }}>
              {props.task().error ?? "上传失败"}
            </Text>
          </If>
          <If when={props.task().status === "done" ? props.task().outcome : null}>
            {(out) => (
              <Text
                style={{ fontSize: 11, color: token("muted-foreground"), numberOfLines: 1 }}
              >
                {`${formatBytes(out().item.originalSize)} → ${formatBytes(out().item.uploadedSize)} · ${(out().elapsedMs / 1000).toFixed(2)}s · ${out().item.publicUrl}`}
              </Text>
            )}
          </If>
        </View>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
        <If when={props.task().status === "compressing" || props.task().status === "uploading"}>
          <NativeButton
            variant="subtle"
            label="取消"
            onPress={() => props.onCancel(props.task())}
          />
        </If>
        <If
          when={
            (props.task().status === "error" || props.task().status === "cancelled") &&
            canRetryTask(props.task())
          }
        >
          <NativeButton
            variant="subtle"
            icon="refresh"
            label="重试"
            onPress={() => props.onRetry(props.task())}
          />
        </If>
        <If when={props.task().status === "done" ? props.task().outcome : null}>
          {(out) => (
            <>
              <NativeButton
                variant="subtle"
                icon="open"
                accessibilityLabel="在浏览器打开"
                onPress={() => void openUrl(out().item.publicUrl)}
              />
              <NativeButton
                variant="subtle"
                icon={isCopied() ? "check" : "copy"}
                label={isCopied() ? "已复制" : "复制"}
                onPress={() => props.onCopy(props.task())}
              />
            </>
          )}
        </If>
      </View>
    </View>
  );
}

export function UploadPage(props: UploadPageProps) {
  const win = currentWindow();
  const isDragging = signal(false);
  const statusBanner = signal<string>("");
  const statusKind = signal<"idle" | "success" | "warn">("idle");
  const busy = signal(false);
  const copiedId = signal<string | null>(null);
  const cancelledIds = new Set<string>();

  const dropIconScale = createAnimatedValue(1);
  const dropIconY = createAnimatedValue(0);

  effect(() => {
    const dragging = isDragging();
    void dropIconScale.spring(dragging ? 1.14 : 1, { stiffness: 420, damping: 24 });
    void dropIconY.spring(dragging ? -4 : 0, { stiffness: 420, damping: 24 });
  });

  // Sidebar ~232pt + page horizontal margins 56pt + trailing chrome; compact below 640pt content width
  const innerContentWidth = () =>
    windowSize().width - (sidebarHidden() ? 0 : sidebarWidth()) - 56;
  // Left group (~216pt) + gap (16pt) + right group (~439pt) ≈ 671pt minimum for single row
  const isCompactContent = () => innerContentWidth() < 680;
  const linkTrackWidth = () => Math.max(260, innerContentWidth() - 62);

  const activeProfile = () => {
    const list = props.profiles();
    if (list.length === 0) return null;
    const explicit = list.find((p) => p.id === props.activeProfileId());
    return explicit ?? list.find((p) => p.isDefault) ?? list[0];
  };

  function markCopied(id: string) {
    copiedId.set(id);
    setTimeout(() => {
      if (copiedId() === id) copiedId.set(null);
    }, 1800);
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

  async function runUploadBatch(
    entries: {
      name: string;
      source: "file" | "clipboard" | "url";
      path?: string;
      url?: string;
      bytes?: Uint8Array;
      previewSrc: string | null;
    }[]
  ) {
    if (entries.length === 0) return;
    const profile = activeProfile();
    if (!profile) {
      statusKind.set("warn");
      statusBanner.set("尚未配置图床，请先前往「图床配置」添加配置");
      return;
    }
    const targetProfileId = profile.id;
    const targetProfileName = profile.name;

    busy.set(true);
    const fmt = props.settings().defaultLinkFormat;
    const customTpl = props.settings().customLinkTemplate;

    const created: UploadTaskItem[] = entries.map((e) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: e.name,
      source: e.source,
      sourcePath: e.path,
      sourceUrl: e.url,
      sourceBytes: e.bytes,
      previewSrc: e.previewSrc,
      status: "compressing",
    }));

    props.onSetTasks((prev) => capUploadTasks([...created, ...prev]));

    const linkSlots: (string | null)[] = new Array(created.length).fill(null);
    let nextIndex = 0;
    let completedCount = 0;
    let deduplicatedCount = 0;
    let cancelledCount = 0;
    let firstSuccessId: string | null = null;
    let firstSuccessName: string | undefined;

    win.set({ progress: { value: 0.05, state: "normal" } });

    async function worker() {
      while (true) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= created.length) return;

        const task = created[idx];
        if (cancelledIds.has(task.id)) {
          cancelledCount += 1;
          props.onSetTasks((prev) =>
            prev.map((it) =>
              it.id === task.id
                ? { ...it, status: "cancelled", error: undefined, sourceBytes: undefined }
                : it
            )
          );
          cancelledIds.delete(task.id);
          completedCount += 1;
          win.set({ progress: { value: completedCount / created.length, state: "normal" } });
          continue;
        }

        try {
          // Phase 1: Prepare (read / fetch / compress / dedup check)
          const prep =
            task.source === "file" && task.sourcePath
              ? await RpicApi.prepareUploadFile(task.id, task.sourcePath, targetProfileId, fmt)
              : task.source === "url" && task.sourceUrl
                ? await RpicApi.prepareUploadUrl(task.id, task.sourceUrl, targetProfileId, fmt)
                : await RpicApi.prepareUploadBytes(
                    task.id,
                    task.sourceBytes ?? new Uint8Array(),
                    task.name,
                    targetProfileId,
                    fmt
                  );

          if (cancelledIds.has(task.id)) {
            try {
              RpicApi.cancelUpload(task.id);
            } catch {
              // ignore cleanup error
            }
            cancelledCount += 1;
            props.onSetTasks((prev) =>
              prev.map((it) =>
                it.id === task.id
                  ? { ...it, status: "cancelled", error: undefined, sourceBytes: undefined }
                  : it
              )
            );
          } else if (prep.wasDeduplicated && prep.deduplicatedOutcome) {
            const outcome = prep.deduplicatedOutcome;
            const formatted = RpicApi.formatLink(
              fmt,
              outcome.item.publicUrl,
              outcome.item.originalName,
              customTpl
            );
            linkSlots[idx] = formatted;
            deduplicatedCount += 1;
            if (!firstSuccessId) {
              firstSuccessId = task.id;
              firstSuccessName = outcome.item.originalName || task.name;
            }
            props.onSetTasks((prev) =>
              prev.map((it) =>
                it.id === task.id
                  ? {
                      ...it,
                      name: outcome.item.originalName || it.name,
                      status: "done",
                      preparedInfo: prep,
                      outcome,
                      previewSrc: outcome.item.thumbUri ?? it.previewSrc,
                      sourceBytes: undefined,
                    }
                  : it
              )
            );
          } else {
            // Phase 2: Commit prepared upload to storage
            props.onSetTasks((prev) =>
              prev.map((it) =>
                it.id === task.id
                  ? {
                      ...it,
                      name: prep.originalName || it.name,
                      status: "uploading",
                      preparedInfo: prep,
                    }
                  : it
              )
            );

            const outcome = await RpicApi.commitPreparedUpload(task.id, prep.preparedId);

            if (cancelledIds.has(task.id)) {
              cancelledCount += 1;
              props.onSetTasks((prev) =>
                prev.map((it) =>
                  it.id === task.id
                    ? { ...it, status: "cancelled", error: undefined, sourceBytes: undefined }
                    : it
                )
              );
            } else {
              const formatted = RpicApi.formatLink(
                fmt,
                outcome.item.publicUrl,
                outcome.item.originalName,
                customTpl
              );
              linkSlots[idx] = formatted;
              if (outcome.wasDeduplicated) deduplicatedCount += 1;
              if (!firstSuccessId) {
                firstSuccessId = task.id;
                firstSuccessName = outcome.item.originalName || task.name;
              }
              props.onSetTasks((prev) =>
                prev.map((it) =>
                  it.id === task.id
                    ? {
                        ...it,
                        name: outcome.item.originalName || it.name,
                        status: "done",
                        preparedInfo: prep,
                        outcome,
                        previewSrc: outcome.item.thumbUri ?? it.previewSrc,
                        sourceBytes: undefined,
                      }
                    : it
                )
              );
            }
          }
        } catch (err) {
          if (cancelledIds.has(task.id) || isCancelledError(err)) {
            cancelledIds.add(task.id);
            cancelledCount += 1;
            props.onSetTasks((prev) =>
              prev.map((it) =>
                it.id === task.id
                  ? { ...it, status: "cancelled", error: undefined, sourceBytes: undefined }
                  : it
              )
            );
          } else {
            props.onSetTasks((prev) =>
              prev.map((it) =>
                it.id === task.id ? { ...it, status: "error", error: String(err) } : it
              )
            );
          }
        } finally {
          cancelledIds.delete(task.id);
        }

        completedCount += 1;
        win.set({ progress: { value: completedCount / created.length, state: "normal" } });
      }
    }

    const workerCount = Math.min(CONCURRENCY, created.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    props.onSetTasks((prev) => capUploadTasks(prev));

    const succeededLinks = linkSlots.filter((l): l is string => l !== null);

    win.set({ progress: null });
    busy.set(false);

    if (succeededLinks.length > 0) {
      const autoCopied = props.settings().autoCopy;
      if (autoCopied) {
        await Clipboard.writeText(succeededLinks.join("\n"));
        if (firstSuccessId) markCopied(firstSuccessId);
      }
      await props.onUploadComplete({
        succeededCount: succeededLinks.length,
        totalCount: created.length,
        deduplicatedCount,
        profileName: targetProfileName,
        autoCopied,
        linkFormat: fmt,
        firstItemName: firstSuccessName,
      });
      const dedupText = deduplicatedCount > 0 ? `（含 ${deduplicatedCount} 张秒传复用）` : "";
      statusKind.set("success");
      statusBanner.set(
        `已成功上传 ${succeededLinks.length}/${created.length} 张图片到「${targetProfileName}」${dedupText}${
          autoCopied ? `，${fmt.toUpperCase()} 外链已复制到剪贴板` : ""
        }`
      );
    } else if (cancelledCount === created.length) {
      statusKind.set("idle");
      statusBanner.set("上传任务已取消");
    } else {
      statusKind.set("warn");
      statusBanner.set("上传失败，请检查下方错误信息或测试图床连接");
    }
  }

  async function ingestDropPayload(pathsOrUris: string[], rawLinks: string[] = []) {
    const entries: {
      name: string;
      source: "file" | "url";
      path?: string;
      url?: string;
      previewSrc: string | null;
    }[] = [];

    try {
      if (pathsOrUris.length > 0) {
        const expanded = await RpicApi.expandPaths(pathsOrUris);
        for (const p of expanded) {
          const uri = p.startsWith("file://")
            ? p
            : `file:///${p.replace(/\\/g, "/").replace(/^\/+/, "")}`;
          entries.push({
            name: extractBaseName(p),
            source: "file",
            path: p,
            previewSrc: uri,
          });
        }
      }

      const seenLinks = new Set<string>();
      for (const raw of rawLinks) {
        const link = raw.trim();
        if (!/^https?:\/\//i.test(link) || seenLinks.has(link)) continue;
        seenLinks.add(link);
        entries.push({
          name: extractUrlName(link),
          source: "url",
          url: link,
          previewSrc: link,
        });
      }

      if (entries.length === 0) {
        statusKind.set("warn");
        statusBanner.set("未检测到可上传的图片文件或网络图片链接");
        return;
      }

      await runUploadBatch(entries);
    } catch (err) {
      statusKind.set("warn");
      statusBanner.set(`处理文件失败：${String(err)}`);
    }
  }

  async function ingestLocalPaths(pathsOrUris: string[]) {
    if (pathsOrUris.length === 0) return;
    await ingestDropPayload(pathsOrUris, []);
  }

  async function handlePickFiles() {
    try {
      const paths = await FileDialog.openFiles({
        title: "选择要上传的图片或视频",
        filters: [
          {
            name: "图片与视频文件",
            extensions: [
              "png", "jpg", "jpeg", "webp", "avif", "heic", "heif", "gif", "svg", "bmp", "tiff",
              "mp4", "mov", "webm", "m4v", "mkv", "avi",
            ],
          },
        ],
      });
      await ingestLocalPaths(paths);
    } catch (err) {
      statusKind.set("warn");
      statusBanner.set(`打开文件选择器失败：${String(err)}`);
    }
  }

  async function handlePasteFromClipboard() {
    try {
      const copiedFiles = await Clipboard.readFiles();
      if (copiedFiles.length > 0) {
        await ingestLocalPaths(copiedFiles);
        return;
      }

      const img = await Clipboard.readImage();
      if (!img) {
        statusKind.set("warn");
        statusBanner.set("剪贴板中没有检测到图片或图片文件");
        return;
      }

      const res = await fetch(img.url);
      const bytes = await res.bytes();
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      await runUploadBatch([
        {
          name: `screenshot-${stamp}.png`,
          source: "clipboard",
          bytes,
          previewSrc: img.url,
        },
      ]);
    } catch (err) {
      statusKind.set("warn");
      statusBanner.set(`读取剪贴板失败：${String(err)}`);
    }
  }

  function handleCancel(task: UploadTaskItem) {
    cancelledIds.add(task.id);
    try {
      RpicApi.cancelUpload(task.id);
    } catch {
      // ignore if task is not currently tracked natively
    }
    props.onSetTasks((prev) =>
      prev.map((it) =>
        it.id === task.id && (it.status === "compressing" || it.status === "uploading")
          ? { ...it, status: "cancelled", error: undefined, sourceBytes: undefined }
          : it
      )
    );
  }

  async function handleRetryTask(task: UploadTaskItem) {
    if (!canRetryTask(task)) return;
    props.onSetTasks((prev) => prev.filter((t) => t.id !== task.id));
    await runUploadBatch([
      {
        name: task.name,
        source: task.source,
        path: task.sourcePath,
        url: task.sourceUrl,
        bytes: task.sourceBytes,
        previewSrc: task.previewSrc,
      },
    ]);
  }

  async function handleCopyTask(task: UploadTaskItem) {
    if (!task.outcome) return;
    const fmt = props.settings().defaultLinkFormat;
    const formatted = RpicApi.formatLink(
      fmt,
      task.outcome.item.publicUrl,
      task.outcome.item.originalName,
      props.settings().customLinkTemplate
    );
    await Clipboard.writeText(formatted);
    markCopied(task.id);
    statusKind.set("success");
    statusBanner.set(`已复制 ${fmt.toUpperCase()} 链接`);
  }

  props.registerPasteHandler(handlePasteFromClipboard);

  effect(() => {
    if (props.active && !props.active()) return;
    return keymap.bind(
      "mod+v",
      () => {
        void handlePasteFromClipboard();
      },
      { when: "notEditing" }
    );
  });

  return (
    <PageScaffold
      title="上传"
      subtitle={activeProfile() ? `上传到 ${activeProfile()!.name}` : undefined}
      trailing={
        <NativeToolbarGroup>
          <If when={props.onStartCapture}>
            {(startCap) => (
              <NativeToolbarButton
                icon="capture"
                accessibilityLabel="区域截图"
                onPress={startCap()}
              />
            )}
          </If>
          <NativeToolbarButton
            icon="paste"
            accessibilityLabel="粘贴截图上传"
            disabled={busy()}
            onPress={() => void handlePasteFromClipboard()}
          />
          <NativeToolbarButton
            icon="sliders"
            accessibilityLabel="压缩设置"
            onPress={props.onNavigateSettings}
          />
          <Button
            disabled={busy()}
            accessibilityLabel="选择图片"
            onPress={() => void handlePickFiles()}
            style={{
              height: 28,
              paddingHorizontal: 12,
              marginLeft: 2,
              borderRadius: 14,
              borderCurve: "continuous",
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              backgroundColor: token("primary"),
              cursor: "default",
            }}
            hoverStyle={{ opacity: 0.9 }}
          >
            <Text style={{ fontSize: 12.5, fontWeight: "500", color: "#ffffff", userSelect: "none" }}>
              选择图片
            </Text>
          </Button>
        </NativeToolbarGroup>
      }
    >
      <View
        onFileDragEnter={() => isDragging.set(true)}
        onFileDragLeave={() => isDragging.set(false)}
        onFileDrop={(e) => {
          isDragging.set(false);
          void ingestDropPayload(e.uris ?? [], e.links ?? []);
        }}
        style={{ flex: 1, minHeight: 0, gap: 14 }}
      >
        {/* Target & Link Format toolbar: responsive row/stack via windowSize, explicit widths — never overlaps */}
        <View
          style={{
            flexDirection: isCompactContent() ? "column" : "row",
            alignItems: isCompactContent() ? "stretch" : "center",
            justifyContent: "space-between",
            gap: isCompactContent() ? 8 : 12,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 26 }}>
            <NativeIcon name="cloud" size={14} color={activeProfile() ? token("primary") : token("muted-foreground")} />
            <If
              when={activeProfile()}
              else={
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text style={{ fontSize: 12.5, color: token("muted-foreground"), numberOfLines: 1 }}>未配置图床</Text>
                  <Button
                    onPress={props.onNavigateStorage}
                    style={{ paddingHorizontal: 6, height: 24, borderRadius: 5, justifyContent: "center", cursor: "default" }}
                    hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
                  >
                    <Text style={{ fontSize: 12.5, color: token("primary"), numberOfLines: 1 }}>去配置</Text>
                  </Button>
                </View>
              }
            >
              {(prof) => (
                <Text style={{ fontSize: 12.5, color: token("muted-foreground"), numberOfLines: 1 }}>
                  {profileSubtitle(prof())}
                </Text>
              )}
            </If>
            <Button
              onPress={props.onNavigateSettings}
              accessibilityLabel="压缩预设"
              style={{
                marginLeft: 6,
                flexDirection: "row",
                alignItems: "center",
                height: 24,
                paddingHorizontal: 6,
                borderRadius: 5,
                cursor: "default",
              }}
              hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
            >
              <Text style={{ fontSize: 12, color: token("muted-foreground"), numberOfLines: 1 }}>
                {formatTargetLabel(props.settings().compress)}
              </Text>
            </Button>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Text style={{ fontSize: 12.5, color: token("muted-foreground"), numberOfLines: 1 }}>链接格式</Text>
            <NativeSegmentedControl
              options={LINK_FORMATS}
              value={props.settings().defaultLinkFormat}
              onChange={(fmt) => props.onChangeLinkFormat(fmt)}
              segmentWidth={74}
              style={isCompactContent() ? { width: linkTrackWidth() } : undefined}
            />
          </View>
        </View>

        {/* Main drop work surface: clean rounded container, subtle hairline */}
        <Button
          onPress={() => void handlePickFiles()}
          accessibilityLabel="拖拽或点击选择图片"
          style={{
            flex: 1,
            minHeight: 200,
            borderRadius: 12,
            borderCurve: "continuous",
            borderWidth: 1,
            borderStyle: isDragging() ? "solid" : "dashed",
            borderColor: isDragging() ? token("primary") : token("input"),
            backgroundColor: isDragging() ? getPlatformPalette().dropActiveBg : token("card"),
            alignItems: "center",
            justifyContent: "center",
            cursor: "default",
            transitionProperty: "background-color, border-color",
            transitionDuration: "150ms",
          }}
          hoverStyle={{
            backgroundColor: getPlatformPalette().cardHoverBg,
          }}
        >
          <NativeIcon
            name={isDragging() ? "download" : "upload"}
            size={34}
            color={isDragging() ? token("primary") : token("muted-foreground")}
          />
          <Text style={{ fontSize: 15, fontWeight: "500", color: token("foreground"), marginTop: 12, userSelect: "none" }}>
            {isDragging() ? "松开即可上传" : "拖入图片、视频或文件夹到这里上传"}
          </Text>
          <Text style={{ fontSize: 12.5, color: token("muted-foreground"), marginTop: 6, userSelect: "none" }}>
            {getPlatformPalette().isMac
              ? "支持图片、短视频（MP4/MOV/WebM 直传）、文件夹，也可以按 ⌘V 粘贴截图"
              : "支持图片、短视频（MP4/MOV/WebM 直传）、文件夹，也可以按 Ctrl+V 粘贴截图"}
          </Text>
        </Button>

        <If when={statusBanner() !== "" || busy()}>
          <NativeInfoBar
            kind={statusKind() === "warn" ? "error" : statusKind() === "success" ? "success" : "info"}
            message={busy() ? "正在压缩并上传…" : statusBanner()}
          />
        </If>

        <If when={props.tasks().length > 0}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ fontSize: 12, fontWeight: "600", color: token("muted-foreground") }}>
              {`最近上传（${props.tasks().length}）`}
            </Text>
            <NativeButton
              variant="subtle"
              label="清空队列"
              onPress={() => props.onSetTasks(() => [])}
            />
          </View>
          <Scroll style={{ flex: 1, minHeight: 0 }} contentStyle={{ paddingBottom: 8 }}>
            <NativeGroup>
              <Each of={props.tasks()} key={(it) => it.id}>
                {(task) => (
                  <TaskRow
                    task={task}
                    copiedId={copiedId}
                    onCopy={(t) => void handleCopyTask(t)}
                    onRetry={(t) => void handleRetryTask(t)}
                    onCancel={handleCancel}
                  />
                )}
              </Each>
            </NativeGroup>
          </Scroll>
        </If>
      </View>
    </PageScaffold>
  );
}
