import {
  Clipboard,
  effect,
  Image,
  keymap,
  openUrl,
  Overlay,
  Scroll,
  signal,
  Text,
  token,
  View,
} from "nsh";
import { Button, Switch } from "nsh/base";
import {
  formatBytes,
  formatDateTime,
  formatSavedBadge,
  RpicApi,
  type AppSettings,
  type GalleryItem,
  type LinkFormat,
} from "../api/rpicApi";
import { getFluentPalette } from "../theme/platformTheme";
import {
  FLUENT_EASE,
  FluentButton,
  FluentCard,
  FluentInfoBar,
  FluentPageEnter,
  FluentTextBox,
  FluentToggleRow,
} from "../ui/FluentControls";
import { FluentIcon } from "../ui/FluentIcon";

export interface GalleryPageProps {
  settings: () => AppSettings;
  refreshToken: () => number;
  onCountChanged: () => Promise<void>;
}

const FORMAT_FILTERS = ["all", "WebP", "AVIF", "PNG", "JPEG", "GIF", "SVG"];

function isHdrItem(item: GalleryItem): boolean {
  return (
    item.uploadedFormat.toUpperCase().includes("HDR") ||
    item.originalFormat.toUpperCase().includes("HDR")
  );
}

interface GalleryLightboxProps {
  item: () => GalleryItem;
  index: () => number;
  total: () => number;
  copiedNotice: () => string | null;
  onPrev: () => void;
  onNext: () => void;
  onCopy: (item: GalleryItem) => void;
  onOpenBrowser: (item: GalleryItem) => void;
  onClose: () => void;
}

function GalleryLightbox(props: GalleryLightboxProps) {
  keymap.bind(
    {
      escape: () => props.onClose(),
      left: () => props.onPrev(),
      right: () => props.onNext(),
    },
    { when: "always" }
  );

  const hasMultiple = () => props.total() > 1;
  const savedBadge = () => formatSavedBadge(props.item().originalSize, props.item().uploadedSize);
  const savedPositive = () => props.item().originalSize > props.item().uploadedSize;

  return (
    <Overlay
      onCancel={props.onClose}
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: "rgba(12, 12, 16, 0.90)",
        padding: 20,
        gap: 14,
        zIndex: 100,
      }}
    >
      {/* Top Info & Action Bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderRadius: 8,
          backgroundColor: "rgba(28, 28, 34, 0.92)",
          borderWidth: 1,
          borderColor: "rgba(255, 255, 255, 0.10)",
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text
            style={{
              fontSize: 14,
              fontWeight: "600",
              color: "#ffffff",
              numberOfLines: 1,
            }}
          >
            {props.item().originalName}
          </Text>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 4,
                backgroundColor: "rgba(255, 255, 255, 0.12)",
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: "rgba(255, 255, 255, 0.92)" }}>
                {`${props.index() + 1} / ${props.total()}`}
              </Text>
            </View>

            <Text style={{ fontSize: 11, color: "rgba(255, 255, 255, 0.78)" }}>
              {props.item().width > 0
                ? `${props.item().width} × ${props.item().height}`
                : "矢量/未知尺寸"}
            </Text>

            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 4,
                backgroundColor: isHdrItem(props.item())
                  ? "rgba(245, 158, 11, 0.24)"
                  : "rgba(96, 205, 255, 0.18)",
                borderWidth: 1,
                borderColor: isHdrItem(props.item())
                  ? "rgba(251, 191, 36, 0.45)"
                  : "rgba(96, 205, 255, 0.35)",
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "600",
                  color: isHdrItem(props.item()) ? "#fcd34d" : "#93ddff",
                }}
              >
                {isHdrItem(props.item())
                  ? `HDR · ${props.item().uploadedFormat}`
                  : props.item().uploadedFormat}
              </Text>
            </View>

            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 4,
                backgroundColor: savedPositive()
                  ? "rgba(108, 203, 95, 0.18)"
                  : "rgba(255, 255, 255, 0.10)",
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "500",
                  color: savedPositive() ? "#8be07e" : "rgba(255, 255, 255, 0.80)",
                }}
              >
                {`${formatBytes(props.item().originalSize)} → ${formatBytes(
                  props.item().uploadedSize
                )}${savedBadge() ? ` (${savedBadge()})` : ""}`}
              </Text>
            </View>

            <If when={props.copiedNotice()}>
              {(msg) => (
                <View
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 4,
                    backgroundColor: "rgba(108, 203, 95, 0.24)",
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: "#8be07e" }}>
                    {msg()}
                  </Text>
                </View>
              )}
            </If>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <FluentButton
            variant="accent"
            icon="copy"
            label="复制链接"
            onPress={() => props.onCopy(props.item())}
          />

          <Button
            accessibilityLabel="在浏览器中打开原图"
            onPress={() => props.onOpenBrowser(props.item())}
            style={{
              height: 32,
              paddingHorizontal: 12,
              borderRadius: 4,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              backgroundColor: "rgba(255, 255, 255, 0.12)",
              borderWidth: 1,
              borderColor: "rgba(255, 255, 255, 0.18)",
              cursor: "pointer",
            }}
            hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.20)" }}
            activeStyle={{ scale: 0.98 }}
          >
            <FluentIcon name="open" size={13} color="#ffffff" />
            <Text style={{ fontSize: 12, color: "#ffffff", userSelect: "none" }}>浏览器打开</Text>
          </Button>

          <Button
            accessibilityLabel="关闭预览"
            onPress={props.onClose}
            style={{
              height: 32,
              paddingHorizontal: 12,
              borderRadius: 4,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              backgroundColor: "rgba(255, 255, 255, 0.12)",
              borderWidth: 1,
              borderColor: "rgba(255, 255, 255, 0.18)",
              cursor: "pointer",
            }}
            hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.22)" }}
            activeStyle={{ scale: 0.98 }}
          >
            <FluentIcon name="close" size={12} color="#ffffff" />
            <Text style={{ fontSize: 12, color: "#ffffff", userSelect: "none" }}>关闭</Text>
          </Button>
        </View>
      </View>

      {/* Main Image Stage + Prev / Next Navigation */}
      <View
        style={{
          flex: 1,
          minHeight: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 14,
        }}
      >
        <Button
          disabled={!hasMultiple()}
          accessibilityLabel="上一张"
          onPress={props.onPrev}
          style={{
            height: 44,
            paddingHorizontal: 14,
            borderRadius: 6,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 4,
            backgroundColor: "rgba(255, 255, 255, 0.12)",
            borderWidth: 1,
            borderColor: "rgba(255, 255, 255, 0.18)",
            cursor: "pointer",
          }}
          hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.22)" }}
          activeStyle={{ scale: 0.96 }}
          disabledStyle={{ opacity: 0.35 }}
        >
          <Text style={{ fontSize: 16, fontWeight: "600", color: "#ffffff", userSelect: "none" }}>
            ‹
          </Text>
          <Text style={{ fontSize: 12, color: "#ffffff", userSelect: "none" }}>上一张</Text>
        </Button>

        <View
          style={{
            flex: 1,
            height: "100%",
            minWidth: 0,
            minHeight: 0,
            borderRadius: 8,
            backgroundColor: "rgba(0, 0, 0, 0.36)",
            borderWidth: 1,
            borderColor: "rgba(255, 255, 255, 0.08)",
            alignItems: "center",
            justifyContent: "center",
            overflow: "hidden",
            padding: 10,
          }}
        >
          <Image
            src={props.item().publicUrl || props.item().thumbUri || ""}
            placeholder={props.item().thumbUri ?? undefined}
            style={{ width: "100%", height: "100%", objectFit: "contain" }}
          />
        </View>

        <Button
          disabled={!hasMultiple()}
          accessibilityLabel="下一张"
          onPress={props.onNext}
          style={{
            height: 44,
            paddingHorizontal: 14,
            borderRadius: 6,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 4,
            backgroundColor: "rgba(255, 255, 255, 0.12)",
            borderWidth: 1,
            borderColor: "rgba(255, 255, 255, 0.18)",
            cursor: "pointer",
          }}
          hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.22)" }}
          activeStyle={{ scale: 0.96 }}
          disabledStyle={{ opacity: 0.35 }}
        >
          <Text style={{ fontSize: 12, color: "#ffffff", userSelect: "none" }}>下一张</Text>
          <Text style={{ fontSize: 16, fontWeight: "600", color: "#ffffff", userSelect: "none" }}>
            ›
          </Text>
        </Button>
      </View>

      {/* Bottom Footer */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          paddingHorizontal: 4,
        }}
      >
        <Text
          style={{
            fontSize: 11,
            color: "rgba(255, 255, 255, 0.65)",
            flex: 1,
            numberOfLines: 1,
          }}
        >
          {`${props.item().profileName} · ${props.item().objectKey} · ${formatDateTime(
            props.item().createdAt
          )}`}
        </Text>
        <Text style={{ fontSize: 11, color: "rgba(255, 255, 255, 0.52)", flexShrink: 0 }}>
          ← / → 切换图片 · Esc 关闭预览
        </Text>
      </View>
    </Overlay>
  );
}

export function GalleryPage(props: GalleryPageProps) {
  const search = signal("");
  const formatFilter = signal("all");
  const items = signal<GalleryItem[]>([]);
  const loading = signal(false);

  // Single-item inspector & safe delete confirmation
  const selected = signal<GalleryItem | null>(null);
  const deleteRemote = signal(props.settings().deleteRemoteByDefault);
  const confirmDeleteSingle = signal(false);
  const deleting = signal(false);

  // Multi-select batch mode
  const multiSelectMode = signal(false);
  const selectedIds = signal<string[]>([]);
  const batchDeleteRemote = signal(props.settings().deleteRemoteByDefault);
  const confirmBatchDelete = signal(false);
  const batchDeleting = signal(false);

  // Full-window lightbox state
  const lightboxId = signal<string | null>(null);
  const lightboxCopiedNotice = signal<string | null>(null);

  const feedback = signal<{ kind: "info" | "success" | "error"; message: string } | null>(null);

  async function loadGallery() {
    loading.set(true);
    try {
      const list = await RpicApi.queryGallery({
        search: search(),
        format: formatFilter(),
        limit: 300,
        offset: 0,
      });
      items.set(list);

      const validIds = new Set(list.map((i) => i.id));
      const cur = selected();
      if (cur && !validIds.has(cur.id)) {
        selected.set(null);
        confirmDeleteSingle.set(false);
      }

      const curLightbox = lightboxId();
      if (curLightbox && !validIds.has(curLightbox)) {
        lightboxId.set(null);
      }

      const prevSel = selectedIds();
      const keptSel = prevSel.filter((id) => validIds.has(id));
      if (keptSel.length !== prevSel.length) {
        selectedIds.set(keptSel);
        if (keptSel.length === 0) {
          confirmBatchDelete.set(false);
        }
      }
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    } finally {
      loading.set(false);
    }
  }

  effect(() => {
    // Re-query whenever search, format filter, or upload refresh token changes
    search();
    formatFilter();
    props.refreshToken();
    queueMicrotask(() => {
      void loadGallery();
    });
  });

  async function copyItemAs(item: GalleryItem, fmt: LinkFormat) {
    const formatted = RpicApi.formatLink(
      fmt,
      item.publicUrl,
      item.originalName,
      props.settings().customLinkTemplate
    );
    await Clipboard.writeText(formatted);
    feedback.set({ kind: "success", message: `已复制 ${fmt.toUpperCase()} 链接` });
  }

  async function copyFromLightbox(item: GalleryItem) {
    const fmt = props.settings().defaultLinkFormat;
    await copyItemAs(item, fmt);
    lightboxCopiedNotice.set(`已复制 ${fmt.toUpperCase()} 链接`);
  }

  async function handleDelete(item: GalleryItem) {
    deleting.set(true);
    try {
      const shouldDeleteRemote = deleteRemote();
      await RpicApi.deleteGalleryItem(item.id, shouldDeleteRemote);
      confirmDeleteSingle.set(false);
      selected.set(null);
      if (lightboxId() === item.id) {
        lightboxId.set(null);
      }
      await loadGallery();
      await props.onCountChanged();
      feedback.set({
        kind: "success",
        message: shouldDeleteRemote
          ? `已删除「${item.originalName}」及 S3 云端对象`
          : `已从本地相册移除「${item.originalName}」`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    } finally {
      deleting.set(false);
    }
  }

  function toggleMultiSelectMode() {
    if (multiSelectMode()) {
      multiSelectMode.set(false);
      selectedIds.set([]);
      confirmBatchDelete.set(false);
    } else {
      multiSelectMode.set(true);
      selected.set(null);
      confirmDeleteSingle.set(false);
      batchDeleteRemote.set(props.settings().deleteRemoteByDefault);
      confirmBatchDelete.set(false);
    }
  }

  function toggleCardSelection(id: string) {
    const next = selectedIds().includes(id)
      ? selectedIds().filter((x) => x !== id)
      : [...selectedIds(), id];
    selectedIds.set(next);
    if (next.length === 0) {
      confirmBatchDelete.set(false);
    }
  }

  function selectAllVisible() {
    const allIds = items().map((it) => it.id);
    if (allIds.length > 0 && selectedIds().length === allIds.length) {
      selectedIds.set([]);
      confirmBatchDelete.set(false);
    } else {
      selectedIds.set(allIds);
    }
  }

  async function handleBatchCopy() {
    const idSet = new Set(selectedIds());
    const picked = items().filter((it) => idSet.has(it.id));
    if (picked.length === 0) return;

    const fmt = props.settings().defaultLinkFormat;
    const customTpl = props.settings().customLinkTemplate;
    const joined = picked
      .map((it) => RpicApi.formatLink(fmt, it.publicUrl, it.originalName, customTpl))
      .join("\n");

    await Clipboard.writeText(joined);
    feedback.set({
      kind: "success",
      message: `已批量复制 ${picked.length} 条 ${fmt.toUpperCase()} 链接`,
    });
  }

  async function handleBatchDelete() {
    const idsToDelete = [...selectedIds()];
    if (idsToDelete.length === 0) return;

    batchDeleting.set(true);
    const shouldDeleteRemote = batchDeleteRemote();
    let deletedCount = 0;
    const failedIds: string[] = [];
    let lastError = "";

    try {
      for (const id of idsToDelete) {
        try {
          await RpicApi.deleteGalleryItem(id, shouldDeleteRemote);
          deletedCount += 1;
        } catch (err) {
          failedIds.push(id);
          lastError = String(err);
        }
      }

      selectedIds.set(failedIds);
      confirmBatchDelete.set(false);
      if (lightboxId() && !failedIds.includes(lightboxId()!)) {
        lightboxId.set(null);
      }

      await loadGallery();
      await props.onCountChanged();

      if (failedIds.length === 0) {
        feedback.set({
          kind: "success",
          message: shouldDeleteRemote
            ? `已批量删除 ${deletedCount} 张图片及 S3 云端对象`
            : `已从本地相册批量移除 ${deletedCount} 张图片`,
        });
      } else {
        feedback.set({
          kind: "error",
          message: `已删除 ${deletedCount} 张，${failedIds.length} 张失败：${lastError}`,
        });
      }
    } finally {
      batchDeleting.set(false);
    }
  }

  const lightboxIndex = () => {
    const id = lightboxId();
    return id ? items().findIndex((it) => it.id === id) : -1;
  };

  const lightboxItem = (): GalleryItem | null => {
    const idx = lightboxIndex();
    return idx >= 0 ? items()[idx] : null;
  };

  function openLightbox(item: GalleryItem) {
    lightboxCopiedNotice.set(null);
    lightboxId.set(item.id);
  }

  function closeLightbox() {
    lightboxCopiedNotice.set(null);
    lightboxId.set(null);
  }

  function stepLightbox(delta: number) {
    const list = items();
    const idx = lightboxIndex();
    if (list.length <= 1 || idx < 0) return;
    const nextIdx = (idx + delta + list.length) % list.length;
    const nextItem = list[nextIdx];
    lightboxCopiedNotice.set(null);
    lightboxId.set(nextItem.id);
    if (!multiSelectMode()) {
      confirmDeleteSingle.set(false);
      deleteRemote.set(props.settings().deleteRemoteByDefault);
      selected.set(nextItem);
    }
  }

  const inspectorItem = (): GalleryItem | null => (multiSelectMode() ? null : selected());

  const totalSavedBytes = () =>
    items().reduce((acc, it) => acc + Math.max(0, it.originalSize - it.uploadedSize), 0);

  return (
    <FluentPageEnter>
      <View style={{ flex: 1, paddingHorizontal: 28, paddingVertical: 20, gap: 14 }}>
        {/* Header */}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ gap: 2, flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 22, fontWeight: "600", color: token("foreground") }}>
              相册（Gallery）
            </Text>
            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
              {`共 ${items().length} 张已上传图片 · 累计压缩节省 ${formatBytes(totalSavedBytes())}`}
            </Text>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <FluentButton
              variant={multiSelectMode() ? "accent" : "standard"}
              icon={multiSelectMode() ? "close" : "check"}
              label={multiSelectMode() ? "退出多选" : "多选"}
              onPress={toggleMultiSelectMode}
            />
            <FluentButton
              variant="standard"
              icon="refresh"
              label={loading() ? "刷新中…" : "刷新"}
              onPress={() => void loadGallery()}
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

        {/* Search & Format Filter Toolbar */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <FluentTextBox
            value={search()}
            placeholder="搜索文件名、对象路径或外链…"
            onChange={(v) => search.set(v)}
            style={{ width: 260 }}
          />

          <View style={{ flexDirection: "row", gap: 4, flexWrap: "wrap" }}>
            <Each of={FORMAT_FILTERS} key={(f) => f}>
              {(fmt) => {
                const active = () => formatFilter() === fmt();
                return (
                  <Button
                    selected={active()}
                    onPress={() => formatFilter.set(fmt())}
                    style={{
                      height: 30,
                      paddingHorizontal: 10,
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
                      transitionProperty: "background-color, transform",
                      transitionDuration: "120ms",
                      transitionTimingFunction: FLUENT_EASE,
                    }}
                    activeStyle={{ scale: 0.96 }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: active() ? "600" : "400",
                        color: active() ? token("primary-foreground") : token("foreground"),
                      }}
                    >
                      {fmt() === "all" ? "全部" : fmt()}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>

        {/* Multi-Select Batch Action Toolbar */}
        <If when={multiSelectMode()}>
          <View style={{ gap: 8 }}>
            <FluentCard
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                paddingHorizontal: 14,
                paddingVertical: 9,
                gap: 10,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                <View
                  style={{
                    paddingHorizontal: 9,
                    paddingVertical: 3,
                    borderRadius: 4,
                    backgroundColor:
                      selectedIds().length > 0
                        ? token("primary")
                        : getFluentPalette().badgeBg,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: "600",
                      color:
                        selectedIds().length > 0
                          ? token("primary-foreground")
                          : token("muted-foreground"),
                    }}
                  >
                    {`已选 ${selectedIds().length} 张`}
                  </Text>
                </View>

                <FluentButton
                  variant="standard"
                  label="全选"
                  disabled={items().length === 0}
                  onPress={selectAllVisible}
                  style={{ height: 28, paddingHorizontal: 10 }}
                />

                <If when={selectedIds().length > 0}>
                  <FluentButton
                    variant="subtle"
                    label="清空"
                    onPress={() => {
                      selectedIds.set([]);
                      confirmBatchDelete.set(false);
                    }}
                    style={{ height: 28, paddingHorizontal: 8 }}
                  />
                </If>
              </View>

              <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text style={{ fontSize: 12, color: token("muted-foreground"), userSelect: "none" }}>
                    同时删云端
                  </Text>
                  <Switch
                    checked={batchDeleteRemote()}
                    accessibilityLabel="同时删云端"
                    onChange={(e) => batchDeleteRemote.set(e.checked)}
                    style={{ flexDirection: "row", alignItems: "center", cursor: "pointer" }}
                    trackStyle={{
                      width: 40,
                      height: 20,
                      borderRadius: 10,
                      paddingHorizontal: 3,
                      justifyContent: "center",
                      backgroundColor: batchDeleteRemote() ? token("primary") : "transparent",
                      borderWidth: 1,
                      borderColor: batchDeleteRemote()
                        ? token("primary")
                        : token("muted-foreground"),
                      transitionProperty: "background-color, border-color",
                      transitionDuration: "140ms",
                      transitionTimingFunction: FLUENT_EASE,
                    }}
                    thumbClass="size-3 rounded-full transition-transform checked:translate-x-5 active:scale-x-125"
                    thumbStyle={{
                      backgroundColor: batchDeleteRemote()
                        ? token("primary-foreground")
                        : token("muted-foreground"),
                    }}
                  />
                </View>

                <FluentButton
                  variant="accent"
                  icon="copy"
                  label="批量复制链接"
                  disabled={selectedIds().length === 0}
                  onPress={() => void handleBatchCopy()}
                  style={{ height: 28, paddingHorizontal: 11 }}
                />

                <FluentButton
                  variant="danger"
                  icon="delete"
                  label="批量删除"
                  disabled={selectedIds().length === 0 || batchDeleting()}
                  onPress={() => confirmBatchDelete.set(true)}
                  style={{ height: 28, paddingHorizontal: 11 }}
                />
              </View>
            </FluentCard>

            {/* Two-step Batch Delete Confirmation Bar */}
            <If when={confirmBatchDelete() && selectedIds().length > 0}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 10,
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  borderRadius: 6,
                  backgroundColor: "rgba(196, 43, 28, 0.13)",
                  borderWidth: 1,
                  borderColor: token("destructive"),
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 200 }}>
                  <FluentIcon name="warning" size={15} color={token("destructive")} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ fontSize: 12, fontWeight: "600", color: token("destructive") }}>
                      {`确认删除选中的 ${selectedIds().length} 张图片？`}
                    </Text>
                    <Text style={{ fontSize: 11, color: token("foreground") }}>
                      {batchDeleteRemote()
                        ? "警告：已开启「同时删云端」，S3 云端文件将被永久删除且无法恢复！"
                        : "仅移除本地相册记录，S3 云端文件将被保留。"}
                    </Text>
                  </View>
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <FluentButton
                    variant="danger"
                    label={batchDeleting() ? "删除中…" : "确认"}
                    disabled={batchDeleting()}
                    onPress={() => void handleBatchDelete()}
                    style={{ height: 28, paddingHorizontal: 12 }}
                  />
                  <FluentButton
                    variant="standard"
                    label="取消"
                    disabled={batchDeleting()}
                    onPress={() => confirmBatchDelete.set(false)}
                    style={{ height: 28, paddingHorizontal: 12 }}
                  />
                </View>
              </View>
            </If>
          </View>
        </If>

        {/* Main Gallery Body: Thumbnail Grid + Optional Right Inspector Drawer */}
        <View style={{ flex: 1, flexDirection: "row", gap: 14, minHeight: 0 }}>
          <Scroll
            style={{ flex: 1, minWidth: 0 }}
            contentStyle={{ flexDirection: "row", flexWrap: "wrap", gap: 12, paddingBottom: 16 }}
          >
            <If
              when={items().length > 0}
              else={
                <FluentCard
                  style={{
                    flex: 1,
                    minHeight: 240,
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 10,
                    padding: 24,
                  }}
                >
                  <View
                    style={{
                      width: 48,
                      height: 48,
                      borderRadius: 24,
                      backgroundColor: getFluentPalette().badgeBg,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FluentIcon name="gallery" size={22} color={token("muted-foreground")} />
                  </View>
                  <Text style={{ fontSize: 14, fontWeight: "600", color: token("foreground") }}>
                    {search().trim() ? "没有匹配的上传记录" : "相册还是空的"}
                  </Text>
                  <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                    {search().trim()
                      ? "试试更换搜索关键词或切换格式筛选"
                      : "前往「上传」页面拖入或粘贴图片，上传成功后会自动展示在这里"}
                  </Text>
                </FluentCard>
              }
            >
              <Each of={items()} key={(it) => it.id}>
                {(item) => {
                  const isChecked = () => selectedIds().includes(item().id);
                  const isSel = () =>
                    multiSelectMode() ? isChecked() : selected()?.id === item().id;
                  const imgSrc = () => item().thumbUri ?? item().publicUrl;
                  return (
                    <Button
                      selected={isSel()}
                      onPress={() => {
                        if (multiSelectMode()) {
                          toggleCardSelection(item().id);
                        } else {
                          confirmDeleteSingle.set(false);
                          deleteRemote.set(props.settings().deleteRemoteByDefault);
                          selected.set(item());
                        }
                      }}
                      style={{
                        width: 178,
                        borderRadius: 6,
                        backgroundColor: getFluentPalette().cardBg,
                        borderWidth: isSel() ? 2 : 1,
                        borderColor: isSel() ? token("primary") : getFluentPalette().cardBorder,
                        boxShadow: getFluentPalette().cardShadow,
                        overflow: "hidden",
                        cursor: "pointer",
                        transitionProperty: "background-color, border-color, transform",
                        transitionDuration: "140ms",
                        transitionTimingFunction: FLUENT_EASE,
                      }}
                      hoverStyle={{
                        backgroundColor: getFluentPalette().cardHoverBg,
                        borderColor: token("primary"),
                      }}
                      activeStyle={{ scale: 0.985 }}
                    >
                      <View
                        style={{
                          width: 176,
                          height: 120,
                          backgroundColor: token("muted"),
                          alignItems: "center",
                          justifyContent: "center",
                          position: "relative",
                        }}
                      >
                        <Image
                          src={imgSrc()}
                          style={{ width: 176, height: 120, objectFit: "cover" }}
                        />

                        {/* Multi-select Fluent 2 Accent Checkbox Badge */}
                        <If when={multiSelectMode()}>
                          <View
                            style={{
                              position: "absolute",
                              left: 8,
                              top: 8,
                              width: 20,
                              height: 20,
                              borderRadius: 4,
                              backgroundColor: isChecked()
                                ? token("primary")
                                : "rgba(0, 0, 0, 0.45)",
                              borderWidth: 1.5,
                              borderColor: isChecked()
                                ? token("primary")
                                : "rgba(255, 255, 255, 0.88)",
                              alignItems: "center",
                              justifyContent: "center",
                              boxShadow: "0 1px 3px rgba(0, 0, 0, 0.28)",
                            }}
                          >
                            <If when={isChecked()}>
                              <FluentIcon
                                name="check"
                                size={11}
                                color={token("primary-foreground")}
                              />
                            </If>
                          </View>
                        </If>

                        <View
                          style={{
                            position: "absolute",
                            right: 6,
                            bottom: 6,
                            paddingHorizontal: 6,
                            paddingVertical: 1,
                            borderRadius: 4,
                            backgroundColor: isHdrItem(item())
                              ? "rgba(180, 83, 9, 0.86)"
                              : "rgba(0, 0, 0, 0.62)",
                          }}
                        >
                          <Text style={{ fontSize: 10, fontWeight: "600", color: "#ffffff" }}>
                            {item().uploadedFormat}
                          </Text>
                        </View>
                      </View>
                      <View style={{ padding: 9, gap: 2 }}>
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: "600",
                            color: token("foreground"),
                            numberOfLines: 1,
                          }}
                        >
                          {item().originalName}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            color: token("muted-foreground"),
                            numberOfLines: 1,
                          }}
                        >
                          {`${formatBytes(item().uploadedSize)} · ${formatSavedBadge(
                            item().originalSize,
                            item().uploadedSize
                          )}`}
                        </Text>
                      </View>
                    </Button>
                  );
                }}
              </Each>
            </If>
          </Scroll>

          {/* Right-side Detail Inspector Drawer */}
          <If when={inspectorItem()}>
            {(item) => (
              <FluentCard
                  style={{
                    width: 304,
                    padding: 14,
                    gap: 12,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 14,
                        fontWeight: "600",
                        color: token("foreground"),
                        flex: 1,
                        numberOfLines: 1,
                      }}
                    >
                      {item().originalName}
                    </Text>
                    <FluentButton
                      variant="subtle"
                      icon="close"
                      accessibilityLabel="关闭详情"
                      onPress={() => {
                        confirmDeleteSingle.set(false);
                        selected.set(null);
                      }}
                      style={{ width: 28, height: 28, paddingHorizontal: 0 }}
                    />
                  </View>

                  {/* Clickable Preview Image -> Opens Lightbox */}
                  <Button
                    accessibilityLabel="放大预览图片"
                    onPress={() => openLightbox(item())}
                    style={{
                      height: 168,
                      borderRadius: 6,
                      backgroundColor: token("muted"),
                      overflow: "hidden",
                      alignItems: "center",
                      justifyContent: "center",
                      position: "relative",
                      cursor: "pointer",
                      borderWidth: 1,
                      borderColor: getFluentPalette().cardBorder,
                      transitionProperty: "border-color, opacity",
                      transitionDuration: "120ms",
                      transitionTimingFunction: FLUENT_EASE,
                    }}
                    hoverStyle={{ borderColor: token("primary") }}
                    activeStyle={{ opacity: 0.9 }}
                  >
                    <Image
                      src={item().thumbUri ?? item().publicUrl}
                      style={{ width: 274, height: 168, objectFit: "contain" }}
                    />
                    <View
                      style={{
                        position: "absolute",
                        right: 8,
                        bottom: 8,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 7,
                        paddingVertical: 3,
                        borderRadius: 4,
                        backgroundColor: "rgba(0, 0, 0, 0.62)",
                      }}
                    >
                      <FluentIcon name="search" size={11} color="#ffffff" />
                      <Text style={{ fontSize: 10, fontWeight: "600", color: "#ffffff" }}>
                        点击放大
                      </Text>
                    </View>
                  </Button>

                  <Scroll style={{ flex: 1 }} contentStyle={{ gap: 8 }}>
                    <View style={{ gap: 3 }}>
                      <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                        {`尺寸：${item().width > 0 ? `${item().width} × ${item().height}` : "矢量/未知"}`}
                      </Text>
                      <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                        {`压缩：${formatBytes(item().originalSize)} (${item().originalFormat}) → ${formatBytes(
                          item().uploadedSize
                        )} (${item().uploadedFormat}) ${formatSavedBadge(
                          item().originalSize,
                          item().uploadedSize
                        )}`}
                      </Text>
                      <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                        {`存储：${item().profileName}`}
                      </Text>
                      <Text
                        style={{
                          fontSize: 11,
                          color: token("muted-foreground"),
                          numberOfLines: 2,
                        }}
                      >
                        {`Key：${item().objectKey}`}
                      </Text>
                      <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                        {`上传时间：${formatDateTime(item().createdAt)}`}
                      </Text>
                    </View>

                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: "600",
                        color: token("foreground"),
                        marginTop: 4,
                      }}
                    >
                      快捷复制外链
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <FluentButton
                        variant="accent"
                        icon="copy"
                        label="Markdown"
                        onPress={() => void copyItemAs(item(), "markdown")}
                        style={{ height: 28, paddingHorizontal: 10 }}
                      />
                      <FluentButton
                        variant="standard"
                        label="URL"
                        onPress={() => void copyItemAs(item(), "url")}
                        style={{ height: 28, paddingHorizontal: 10 }}
                      />
                      <FluentButton
                        variant="standard"
                        label="HTML"
                        onPress={() => void copyItemAs(item(), "html")}
                        style={{ height: 28, paddingHorizontal: 10 }}
                      />
                      <FluentButton
                        variant="standard"
                        label="UBB"
                        onPress={() => void copyItemAs(item(), "ubb")}
                        style={{ height: 28, paddingHorizontal: 10 }}
                      />
                    </View>

                    <View style={{ flexDirection: "row", gap: 6, marginTop: 2 }}>
                      <FluentButton
                        variant="standard"
                        icon="search"
                        label="放大预览"
                        onPress={() => openLightbox(item())}
                        style={{ flex: 1 }}
                      />
                      <FluentButton
                        variant="standard"
                        icon="open"
                        label="浏览器打开"
                        onPress={() => void openUrl(item().publicUrl)}
                        style={{ flex: 1 }}
                      />
                    </View>

                    <FluentToggleRow
                      title="同时删除 S3 云端文件"
                      checked={deleteRemote()}
                      onChange={(v) => deleteRemote.set(v)}
                    />

                    {/* Two-step Safe Delete Confirmation */}
                    <If
                      when={confirmDeleteSingle()}
                      else={
                        <FluentButton
                          variant="danger"
                          icon="delete"
                          label={deleteRemote() ? "删除记录并删云端" : "删除"}
                          disabled={deleting()}
                          onPress={() => confirmDeleteSingle.set(true)}
                        />
                      }
                    >
                      <View
                        style={{
                          padding: 10,
                          borderRadius: 6,
                          backgroundColor: "rgba(196, 43, 28, 0.13)",
                          borderWidth: 1,
                          borderColor: token("destructive"),
                          gap: 8,
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <FluentIcon name="warning" size={14} color={token("destructive")} />
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: "600",
                              color: token("destructive"),
                            }}
                          >
                            确认删除？
                          </Text>
                        </View>
                        <Text style={{ fontSize: 11, color: token("foreground") }}>
                          {deleteRemote()
                            ? "警告：已开启「同时删除 S3 云端文件」，云端对象将被永久删除且无法恢复！"
                            : "仅从本地相册移除记录，S3 云端文件将被保留。"}
                        </Text>
                        <View style={{ flexDirection: "row", gap: 8 }}>
                          <FluentButton
                            variant="danger"
                            label={deleting() ? "删除中…" : "确认"}
                            disabled={deleting()}
                            onPress={() => void handleDelete(item())}
                            style={{ flex: 1, height: 28 }}
                          />
                          <FluentButton
                            variant="standard"
                            label="取消"
                            disabled={deleting()}
                            onPress={() => confirmDeleteSingle.set(false)}
                            style={{ flex: 1, height: 28 }}
                          />
                        </View>
                      </View>
                    </If>
                  </Scroll>
                </FluentCard>
            )}
          </If>
        </View>

        {/* Full-Window Lightbox Preview Overlay */}
        <If when={lightboxItem()}>
          {(lbItem) => (
            <GalleryLightbox
              item={lbItem}
              index={lightboxIndex}
              total={() => items().length}
              copiedNotice={lightboxCopiedNotice}
              onPrev={() => stepLightbox(-1)}
              onNext={() => stepLightbox(1)}
              onCopy={(it) => void copyFromLightbox(it)}
              onOpenBrowser={(it) => void openUrl(it.publicUrl)}
              onClose={closeLightbox}
            />
          )}
        </If>
      </View>
    </FluentPageEnter>
  );
}
