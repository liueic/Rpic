import {
  cleanup,
  Clipboard,
  computed,
  effect,
  Image,
  keymap,
  List,
  openUrl,
  Overlay,
  Scroll,
  signal,
  Text,
  token,
  View,
  type ListRef,
} from "nsh";
import { Button } from "nsh/base";
import {
  formatBytes,
  formatDateTime,
  formatSavedBadge,
  RpicApi,
  type AppSettings,
  type GalleryItem,
  type LinkFormat,
} from "../api/rpicApi";
import {
  getPlatformPalette,
  glassMacosBackdrop,
  glassSurfaceStyle,
  LIQUID_GLASS_MAC,
} from "../theme/platformTheme";
import {
  NativeBadge,
  NativeButton,
  NativeChip,
  NativeGroup,
  NativeGroupRow,
  NativeInfoBar,
  NativePageEnter,
  NativeSectionTitle,
  NativeSwitch,
  NativeTextBox,
  NativeToggleRow,
  PLATFORM_EASE,
} from "../ui/NativeControls";
import { NativeIcon } from "../ui/NativeIcon";
import { NativeEmptyState, PageScaffold } from "../ui/PageScaffold";

export interface GalleryPageProps {
  settings: () => AppSettings;
  refreshToken: () => number;
  onCountChanged: () => Promise<void>;
  /** Whether this page is the visible tab. */
  active?: () => boolean;
}

const FORMAT_FILTERS = ["all", "WebP", "AVIF", "PNG", "JPEG", "GIF", "SVG", "MP4", "MOV", "WebM"];
const PAGE_SIZE = 60;
const GRID_GAP = 10;
const ESTIMATED_CARD_HEIGHT = 182;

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

  const p = () => getPlatformPalette();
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
        backgroundColor: "rgba(10, 10, 14, 0.84)",
        padding: 20,
        gap: 14,
        zIndex: 100,
        ...(p().isMac ? { backdropFilter: "blur(24px)" } : {}),
      }}
    >
      {/* Top Info & Action Bar (floating glass overlay on media) */}
      <View
        macos={glassMacosBackdrop()}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          paddingHorizontal: 16,
          paddingVertical: 10,
          borderRadius: 12,
          borderCurve: "continuous",
          ...glassSurfaceStyle({
            variant: "regular",
            blurPx: 24,
            tint: "rgba(30, 30, 36, 0.62)",
            fallbackBackground: "rgba(30, 30, 36, 0.76)",
            fallbackBorder: { width: 0.5, color: "rgba(255, 255, 255, 0.14)" },
          }),
          ...(LIQUID_GLASS_MAC ? { borderWidth: 0, boxShadow: "none" } : {}),
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
          <Text
            style={{
              fontSize: 13.5,
              fontWeight: "600",
              color: "#ffffff",
              numberOfLines: 1,
            }}
          >
            {props.item().originalName}
          </Text>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Text style={{ fontSize: 11, fontWeight: "500", color: "rgba(255, 255, 255, 0.85)" }}>
              {`${props.index() + 1} / ${props.total()}`}
            </Text>
            <Text style={{ fontSize: 11, color: "rgba(255, 255, 255, 0.5)" }}>·</Text>
            <Text style={{ fontSize: 11, color: "rgba(255, 255, 255, 0.78)" }}>
              {props.item().width > 0
                ? `${props.item().width} × ${props.item().height}`
                : "矢量/未知尺寸"}
            </Text>
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: isHdrItem(props.item())
                  ? "rgba(245, 158, 11, 0.24)"
                  : "rgba(96, 205, 255, 0.18)",
              }}
            >
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: "600",
                  color: isHdrItem(props.item()) ? "#fcd34d" : "#93ddff",
                }}
              >
                {isHdrItem(props.item())
                  ? `HDR · ${props.item().uploadedFormat}`
                  : props.item().uploadedFormat}
              </Text>
            </View>
            <Text
              style={{
                fontSize: 11,
                fontWeight: "500",
                color: savedPositive() ? "#8be07e" : "rgba(255, 255, 255, 0.72)",
              }}
            >
              {`${formatBytes(props.item().originalSize)} → ${formatBytes(
                props.item().uploadedSize
              )}${savedBadge() ? ` (${savedBadge()})` : ""}`}
            </Text>

            <If when={props.copiedNotice()}>
              {(msg) => (
                <Text style={{ fontSize: 11, fontWeight: "600", color: "#8be07e" }}>{msg()}</Text>
              )}
            </If>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <NativeButton
            variant="accent"
            icon="copy"
            label="复制链接"
            onPress={() => props.onCopy(props.item())}
          />

          <Button
            accessibilityLabel="在浏览器中打开原图"
            onPress={() => props.onOpenBrowser(props.item())}
            style={{
              height: 28,
              paddingHorizontal: 11,
              borderRadius: 6,
              borderCurve: "continuous",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              backgroundColor: "rgba(255, 255, 255, 0.12)",
              cursor: "pointer",
            }}
            hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.2)" }}
          >
            <NativeIcon name="open" size={12} color="#ffffff" />
            <Text style={{ fontSize: 12, color: "#ffffff", userSelect: "none" }}>浏览器打开</Text>
          </Button>

          <Button
            accessibilityLabel="关闭预览"
            onPress={props.onClose}
            style={{
              height: 28,
              paddingHorizontal: 11,
              borderRadius: 6,
              borderCurve: "continuous",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              backgroundColor: "rgba(255, 255, 255, 0.12)",
              cursor: "pointer",
            }}
            hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.2)" }}
          >
            <NativeIcon name="close" size={11} color="#ffffff" />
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
            width: 36,
            height: 36,
            borderRadius: 18,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: "rgba(255, 255, 255, 0.12)",
            cursor: "pointer",
          }}
          hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.22)" }}
          disabledStyle={{ opacity: 0.3 }}
        >
          <NativeIcon name="chevronLeft" size={15} color="#ffffff" />
        </Button>

        <View
          style={{
            flex: 1,
            height: "100%",
            minWidth: 0,
            minHeight: 0,
            borderRadius: 10,
            borderCurve: "continuous",
            backgroundColor: "rgba(0, 0, 0, 0.28)",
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
            width: 36,
            height: 36,
            borderRadius: 18,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: "rgba(255, 255, 255, 0.12)",
            cursor: "pointer",
          }}
          hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.22)" }}
          disabledStyle={{ opacity: 0.3 }}
        >
          <NativeIcon name="chevronRight" size={15} color="#ffffff" />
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
            color: "rgba(255, 255, 255, 0.62)",
            flex: 1,
            numberOfLines: 1,
          }}
        >
          {`${props.item().profileName} · ${props.item().objectKey} · ${formatDateTime(
            props.item().createdAt
          )}`}
        </Text>
        <Text style={{ fontSize: 11, color: "rgba(255, 255, 255, 0.45)", flexShrink: 0 }}>
          ← / → 切换 · Esc 关闭
        </Text>
      </View>
    </Overlay>
  );
}

export function GalleryPage(props: GalleryPageProps) {
  const search = signal("");
  const formatFilter = signal("all");
  const items = signal<GalleryItem[]>([]);
  const offset = signal(0);
  const hasMore = signal(false);
  const loading = signal(false);
  const loadingMore = signal(false);
  const listWidth = signal(0);

  let listRef: ListRef | null = null;
  let requestGeneration = 0;
  let disposed = false;

  cleanup(() => {
    disposed = true;
    requestGeneration += 1;
  });

  // Single-item inspector & safe delete confirmation
  const selected = signal<GalleryItem | null>(null);
  const deleteRemote = signal(props.settings().deleteRemoteByDefault);
  const confirmDeleteSingle = signal(false);
  const deleting = signal(false);

  // Multi-select batch mode
  const multiSelectMode = signal(false);
  const selectedIds = signal<string[]>([]);
  const selectedIdSet = computed(() => new Set(selectedIds()));
  const batchDeleteRemote = signal(props.settings().deleteRemoteByDefault);
  const confirmBatchDelete = signal(false);
  const batchDeleting = signal(false);

  // Full-window lightbox state
  const lightboxId = signal<string | null>(null);
  const lightboxCopiedNotice = signal<string | null>(null);

  const feedback = signal<{ kind: "info" | "success" | "error"; message: string } | null>(null);

  function reconcileSelection(list: GalleryItem[]) {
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
  }

  async function loadFirstPage(scrollToTop = false) {
    if (disposed) return;
    const gen = ++requestGeneration;
    loading.set(true);
    loadingMore.set(false);
    offset.set(0);
    try {
      const page = await RpicApi.queryGallery({
        search: search(),
        format: formatFilter(),
        limit: PAGE_SIZE,
        offset: 0,
      });
      if (disposed || gen !== requestGeneration) return;
      items.set(page);
      offset.set(page.length);
      hasMore.set(page.length === PAGE_SIZE);
      reconcileSelection(page);
      if (scrollToTop) {
        listRef?.scrollToOffset({ offset: 0, animated: false });
      }
    } catch (err) {
      if (disposed || gen !== requestGeneration) return;
      feedback.set({ kind: "error", message: String(err) });
    } finally {
      if (!disposed && gen === requestGeneration) {
        loading.set(false);
      }
    }
  }

  async function loadNextPage() {
    if (disposed || loading() || loadingMore() || !hasMore()) return;
    const gen = requestGeneration;
    const currentItems = items();
    const nextOffset = currentItems.length;
    loadingMore.set(true);
    try {
      const page = await RpicApi.queryGallery({
        search: search(),
        format: formatFilter(),
        limit: PAGE_SIZE,
        offset: nextOffset,
      });
      if (disposed || gen !== requestGeneration) return;

      const latest = items();
      const seen = new Set(latest.map((it) => it.id));
      const fresh = page.filter((it) => !seen.has(it.id));
      const merged = fresh.length > 0 ? [...latest, ...fresh] : latest;

      items.set(merged);
      offset.set(merged.length);
      hasMore.set(page.length === PAGE_SIZE && fresh.length > 0);
    } catch (err) {
      if (disposed || gen !== requestGeneration) return;
      feedback.set({ kind: "error", message: String(err) });
    } finally {
      if (!disposed && gen === requestGeneration) {
        loadingMore.set(false);
      }
    }
  }

  effect(() => {
    // Re-query whenever search, format filter, refresh token, or tab visibility changes
    const active = props.active ? props.active() : true;
    search();
    formatFilter();
    props.refreshToken();
    if (!active) return;
    queueMicrotask(() => {
      if (!disposed) {
        void loadFirstPage(true);
      }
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
      const remaining = items().filter((it) => it.id !== item.id);
      items.set(remaining);
      offset.set(remaining.length);
      reconcileSelection(remaining);
      if (remaining.length === 0 && hasMore()) {
        await loadFirstPage();
      } else if (remaining.length < PAGE_SIZE && hasMore()) {
        await loadNextPage();
      }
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
    const next = selectedIdSet().has(id)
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
    const idSet = selectedIdSet();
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
    const deletedIds = new Set<string>();
    const failedIds: string[] = [];
    let lastError = "";

    try {
      for (const id of idsToDelete) {
        try {
          await RpicApi.deleteGalleryItem(id, shouldDeleteRemote);
          deletedIds.add(id);
        } catch (err) {
          failedIds.push(id);
          lastError = String(err);
        }
      }

      selectedIds.set(failedIds);
      confirmBatchDelete.set(false);
      if (lightboxId() && deletedIds.has(lightboxId()!)) {
        lightboxId.set(null);
      }

      const remaining = items().filter((it) => !deletedIds.has(it.id));
      items.set(remaining);
      offset.set(remaining.length);
      reconcileSelection(remaining);
      if (remaining.length === 0 && hasMore()) {
        await loadFirstPage();
      } else if (remaining.length < PAGE_SIZE && hasMore()) {
        await loadNextPage();
      }
      await props.onCountChanged();

      if (failedIds.length === 0) {
        feedback.set({
          kind: "success",
          message: shouldDeleteRemote
            ? `已批量删除 ${deletedIds.size} 张图片及 S3 云端对象`
            : `已从本地相册批量移除 ${deletedIds.size} 张图片`,
        });
      } else {
        feedback.set({
          kind: "error",
          message: `已删除 ${deletedIds.size} 张，${failedIds.length} 张失败：${lastError}`,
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
    if (delta > 0 && nextIdx >= list.length - 5 && hasMore()) {
      void loadNextPage();
    }
  }

  const inspectorItem = (): GalleryItem | null => (multiSelectMode() ? null : selected());

  const numColumns = computed(() => {
    const w = listWidth();
    if (w <= 0) {
      return inspectorItem() ? 2 : 4;
    }
    return Math.max(1, Math.min(8, Math.floor((w + GRID_GAP) / 160)));
  });

  return (
    <NativePageEnter>
      <View
        style={{
          flex: 1,
          flexDirection: "row",
          minHeight: 0,
          minWidth: 0,
          position: "relative",
        }}
      >
        {/* Main Column */}
        <View
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            paddingTop: 20,
            paddingLeft: 28,
            paddingRight: 28,
            paddingBottom: 18,
            gap: 14,
          }}
        >
          {/* Title + Primary Actions */}
          <View
            style={{
              height: 32,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, minWidth: 0 }}>
              <Text style={{ fontSize: 20, fontWeight: "700", color: token("foreground") }}>
                相册
              </Text>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                {hasMore() ? `${items().length}+ 张` : `${items().length} 张`}
              </Text>
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
              <NativeButton
                variant={multiSelectMode() ? "accent" : "standard"}
                icon={multiSelectMode() ? "close" : "check"}
                label={multiSelectMode() ? "完成" : "多选"}
                accessibilityLabel={multiSelectMode() ? "退出批量选择" : "批量选择"}
                onPress={toggleMultiSelectMode}
              />
              <NativeButton
                variant="subtle"
                icon="refresh"
                accessibilityLabel={loading() ? "刷新中" : "刷新"}
                onPress={() => void loadFirstPage(true)}
              />
            </View>
          </View>

          {/* Search & Format Filter Toolbar */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <NativeTextBox
              value={search()}
              placeholder="搜索文件名或路径…"
              onChange={(v) => search.set(v)}
              style={{ width: 220 }}
            />

            <View style={{ flexDirection: "row", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
              <Each of={FORMAT_FILTERS} key={(f) => f}>
                {(fmt) => (
                  <NativeChip
                    compact
                    label={fmt() === "all" ? "全部" : fmt()}
                    active={formatFilter() === fmt()}
                    onPress={() => formatFilter.set(fmt())}
                  />
                )}
              </Each>
            </View>
          </View>

          {/* Action feedback only (no decorative banners) */}
          <If when={feedback()}>
            {(fb) => (
              <NativeInfoBar
                kind={fb().kind}
                message={fb().message}
                onDismiss={() => feedback.set(null)}
              />
            )}
          </If>

          {/* Multi-Select Batch Action Toolbar */}
          <If when={multiSelectMode() || selectedIds().length > 0}>
            <View
              style={{
                borderRadius: 8,
                borderCurve: "continuous",
                borderWidth: 0.5,
                borderColor: token("border"),
                backgroundColor: token("card"),
                overflow: "hidden",
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  gap: 10,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text style={{ fontSize: 12, fontWeight: "500", color: token("foreground") }}>
                    {`已选 ${selectedIds().length} 张`}
                  </Text>
                  <NativeButton
                    variant="subtle"
                    label={
                      items().length > 0 && selectedIds().length === items().length
                        ? "取消全选"
                        : "全选"
                    }
                    disabled={items().length === 0}
                    onPress={selectAllVisible}
                    style={{ height: 24, paddingHorizontal: 8 }}
                  />
                  <If when={selectedIds().length > 0}>
                    <NativeButton
                      variant="subtle"
                      label="清空"
                      onPress={() => {
                        selectedIds.set([]);
                        confirmBatchDelete.set(false);
                      }}
                      style={{ height: 24, paddingHorizontal: 8 }}
                    />
                  </If>
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginRight: 4 }}>
                    <Text style={{ fontSize: 12, color: token("muted-foreground"), userSelect: "none" }}>
                      同时删云端
                    </Text>
                    <NativeSwitch
                      checked={batchDeleteRemote()}
                      accessibilityLabel="同时删云端"
                      onChange={(checked) => batchDeleteRemote.set(checked)}
                    />
                  </View>

                  <NativeButton
                    variant="standard"
                    icon="copy"
                    label="复制链接"
                    disabled={selectedIds().length === 0}
                    onPress={() => void handleBatchCopy()}
                  />

                  <NativeButton
                    variant="danger"
                    icon="delete"
                    label="删除"
                    disabled={selectedIds().length === 0 || batchDeleting()}
                    onPress={() => confirmBatchDelete.set(true)}
                  />
                </View>
              </View>

              <If when={confirmBatchDelete() && selectedIds().length > 0}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: 10,
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderTopWidth: 0.5,
                    borderTopColor: token("border"),
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 200 }}>
                    <NativeIcon name="warning" size={14} color={token("destructive")} />
                    <Text style={{ fontSize: 12, color: token("foreground"), flex: 1 }}>
                      {batchDeleteRemote()
                        ? `确认删除 ${selectedIds().length} 张图片及 S3 云端文件？此操作不可恢复。`
                        : `确认从本地相册移除 ${selectedIds().length} 张图片？云端文件将保留。`}
                    </Text>
                  </View>

                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <NativeButton
                      variant="danger"
                      label={batchDeleting() ? "删除中…" : "确认删除"}
                      disabled={batchDeleting()}
                      onPress={() => void handleBatchDelete()}
                    />
                    <NativeButton
                      variant="subtle"
                      label="取消"
                      disabled={batchDeleting()}
                      onPress={() => confirmBatchDelete.set(false)}
                    />
                  </View>
                </View>
              </If>
            </View>
          </If>

          {/* Virtualized Thumbnail Grid or shared NativeEmptyState */}
          <If
            when={items().length > 0 || loading()}
            else={
              <NativeEmptyState
                icon={search().trim() ? "search" : "image"}
                title={loading() ? "正在加载相册…" : search().trim() ? "没有匹配的图片" : "相册还是空的"}
                description={
                  loading()
                    ? ""
                    : search().trim()
                      ? "换个关键词或切换格式筛选试试"
                      : "上传图片后会自动归档到相册，方便再次复制外链"
                }
              />
            }
          >
          <View
            style={{ flex: 1, minWidth: 0, minHeight: 0 }}
            onLayout={(e) => {
              const w = Math.floor(e.bounds.size.width);
              if (w > 0 && w !== listWidth()) {
                listWidth.set(w);
              }
            }}
          >
            <List
              ref={(node) => {
                listRef = node;
              }}
              each={items()}
              keyExtractor={(it) => it.id}
              numColumns={numColumns()}
              estimatedItemSize={ESTIMATED_CARD_HEIGHT}
              loadMoreThreshold={1}
              onLoadMore={() => void loadNextPage()}
              style={{ flex: 1, minWidth: 0, minHeight: 0 }}
              contentStyle={{
                rowGap: GRID_GAP,
                columnGap: GRID_GAP,
                paddingBottom: 16,
              }}
              footer={() => (
                <If when={loadingMore() || (!hasMore() && items().length > PAGE_SIZE)}>
                  <View
                    style={{
                      paddingVertical: 12,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <If
                      when={loadingMore()}
                      else={
                        <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                          {`共 ${items().length} 张`}
                        </Text>
                      }
                    >
                      <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                        加载更多…
                      </Text>
                    </If>
                  </View>
                </If>
              )}
            >
              {(item) => {
                const isChecked = () => selectedIdSet().has(item().id);
                const isSel = () =>
                  multiSelectMode() ? isChecked() : selected()?.id === item().id;
                const imgSrc = () => item().thumbUri ?? item().publicUrl;
                return (
                  <Button
                    selected={isSel()}
                    accessibilityLabel={item().originalName}
                    onPress={() => {
                      const current = item();
                      if (multiSelectMode()) {
                        toggleCardSelection(current.id);
                      } else {
                        confirmDeleteSingle.set(false);
                        deleteRemote.set(props.settings().deleteRemoteByDefault);
                        selected.set(current);
                      }
                    }}
                    style={{
                      width: "100%",
                      padding: 4,
                      gap: 4,
                      borderRadius: 8,
                      borderCurve: "continuous",
                      backgroundColor: isSel()
                        ? getPlatformPalette().dropActiveBg
                        : "transparent",
                      borderWidth: 1.5,
                      borderColor: isSel() ? token("primary") : "transparent",
                      overflow: "hidden",
                      cursor: "pointer",
                      transitionProperty: "background-color, border-color, opacity",
                      transitionDuration: "120ms",
                      transitionTimingFunction: PLATFORM_EASE,
                    }}
                    hoverStyle={{
                      backgroundColor: isSel()
                        ? getPlatformPalette().dropActiveBg
                        : getPlatformPalette().subtleHoverBg,
                    }}
                    activeStyle={{ opacity: 0.85 }}
                  >
                    <View
                      style={{
                        width: "100%",
                        height: 120,
                        borderRadius: 6,
                        borderCurve: "continuous",
                        backgroundColor: token("muted"),
                        alignItems: "center",
                        justifyContent: "center",
                        position: "relative",
                        overflow: "hidden",
                      }}
                    >
                      <Image
                        src={imgSrc()}
                        style={{ width: "100%", height: "100%", objectFit: "cover" }}
                      />

                      {/* Multi-select checkbox */}
                      <If when={multiSelectMode()}>
                        <View
                          style={{
                            position: "absolute",
                            left: 7,
                            top: 7,
                            width: 20,
                            height: 20,
                            borderRadius: 10,
                            backgroundColor: isChecked()
                              ? token("primary")
                              : "rgba(0, 0, 0, 0.42)",
                            borderWidth: 1.5,
                            borderColor: isChecked()
                              ? token("primary")
                              : "rgba(255, 255, 255, 0.92)",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <If when={isChecked()}>
                            <NativeIcon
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
                          paddingHorizontal: 5,
                          paddingVertical: 1,
                          borderRadius: 4,
                          backgroundColor: isHdrItem(item())
                            ? "rgba(180, 83, 9, 0.88)"
                            : "rgba(0, 0, 0, 0.62)",
                        }}
                      >
                        <Text style={{ fontSize: 10, fontWeight: "600", color: "#ffffff" }}>
                          {item().uploadedFormat}
                        </Text>
                      </View>
                    </View>
                    <View style={{ paddingHorizontal: 4, paddingTop: 2, paddingBottom: 3, gap: 1 }}>
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: "500",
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
            </List>
          </View>
          </If>
        </View>

        {/* Right-edge Docked Inspector — opaque content surface (window-sized glass hurts scroll fps) */}
        <If when={inspectorItem()}>
          {(item) => (
            <View
              style={{
                width: 280,
                flexShrink: 0,
                alignSelf: "stretch",
                borderLeftWidth: 0.5,
                borderLeftColor: token("border"),
                backgroundColor: token("background"),
                paddingTop: 40,
                paddingHorizontal: 14,
                paddingBottom: 14,
                minHeight: 0,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  marginBottom: 10,
                }}
              >
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: "600",
                    color: token("foreground"),
                    flex: 1,
                    minWidth: 0,
                    numberOfLines: 1,
                  }}
                >
                  {item().originalName}
                </Text>
                <NativeButton
                  variant="subtle"
                  icon="close"
                  accessibilityLabel="关闭详情"
                  onPress={() => {
                    confirmDeleteSingle.set(false);
                    selected.set(null);
                  }}
                  style={{ width: 26, height: 26, paddingHorizontal: 0 }}
                />
              </View>

              <Scroll style={{ flex: 1 }} contentStyle={{ gap: 10, paddingBottom: 12 }}>
                {/* Clickable Preview Image -> Opens Lightbox */}
                <Button
                  accessibilityLabel="放大预览图片"
                  onPress={() => openLightbox(item())}
                  style={{
                    height: 168,
                    borderRadius: 8,
                    borderCurve: "continuous",
                    backgroundColor: token("muted"),
                    overflow: "hidden",
                    alignItems: "center",
                    justifyContent: "center",
                    position: "relative",
                    cursor: "pointer",
                  }}
                  hoverStyle={{ opacity: 0.92 }}
                  activeStyle={{ opacity: 0.85 }}
                >
                  <Image
                    src={item().thumbUri ?? item().publicUrl}
                    style={{ width: 250, height: 168, objectFit: "contain" }}
                  />
                  <If when={isHdrItem(item())}>
                    <View
                      style={{
                        position: "absolute",
                        left: 8,
                        top: 8,
                        paddingHorizontal: 6,
                        paddingVertical: 1.5,
                        borderRadius: 4,
                        backgroundColor: "rgba(180, 83, 9, 0.88)",
                      }}
                    >
                      <Text style={{ fontSize: 10, fontWeight: "600", color: "#ffffff" }}>
                        {`HDR · ${item().uploadedFormat}`}
                      </Text>
                    </View>
                  </If>
                </Button>

                {/* Metadata Group */}
                <NativeGroup style={{ borderRadius: 8, borderCurve: "continuous" }}>
                  <NativeGroupRow
                    title="尺寸"
                    trailing={
                      <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                        {item().width > 0 ? `${item().width} × ${item().height}` : "矢量/未知"}
                      </Text>
                    }
                  />
                  <NativeGroupRow
                    title="压缩后"
                    description={`${item().originalFormat} → ${item().uploadedFormat} · 原 ${formatBytes(
                      item().originalSize
                    )}`}
                    trailing={
                      <View style={{ alignItems: "flex-end", gap: 2 }}>
                        <Text style={{ fontSize: 12, color: token("foreground") }}>
                          {formatBytes(item().uploadedSize)}
                        </Text>
                        <If when={formatSavedBadge(item().originalSize, item().uploadedSize)}>
                          <NativeBadge
                            tone="success"
                            label={formatSavedBadge(item().originalSize, item().uploadedSize)}
                          />
                        </If>
                      </View>
                    }
                  />
                  <NativeGroupRow
                    title="图床"
                    trailing={
                      <Text
                        style={{
                          fontSize: 12,
                          color: token("muted-foreground"),
                          maxWidth: 150,
                          numberOfLines: 1,
                        }}
                      >
                        {item().profileName}
                      </Text>
                    }
                  />
                  <NativeGroupRow
                    title="路径"
                    description={item().objectKey}
                  />
                  <NativeGroupRow
                    title="上传时间"
                    trailing={
                      <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
                        {formatDateTime(item().createdAt)}
                      </Text>
                    }
                  />
                </NativeGroup>

                {/* Copy & Open Actions */}
                <NativeGroup style={{ borderRadius: 8, borderCurve: "continuous" }}>
                  <View
                    style={{
                      backgroundColor: token("card"),
                      paddingHorizontal: 13,
                      paddingVertical: 10,
                      gap: 8,
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: "500", color: token("muted-foreground") }}>
                      复制链接
                    </Text>
                    <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                      <NativeButton
                        variant="accent"
                        label="Markdown"
                        onPress={() => void copyItemAs(item(), "markdown")}
                        style={{ height: 26, paddingHorizontal: 9 }}
                      />
                      <NativeButton
                        variant="standard"
                        label="URL"
                        onPress={() => void copyItemAs(item(), "url")}
                        style={{ height: 26, paddingHorizontal: 9 }}
                      />
                      <NativeButton
                        variant="standard"
                        label="HTML"
                        onPress={() => void copyItemAs(item(), "html")}
                        style={{ height: 26, paddingHorizontal: 9 }}
                      />
                      <NativeButton
                        variant="standard"
                        label="UBB"
                        onPress={() => void copyItemAs(item(), "ubb")}
                        style={{ height: 26, paddingHorizontal: 9 }}
                      />
                    </View>
                  </View>
                  <View
                    style={{
                      backgroundColor: token("card"),
                      paddingHorizontal: 13,
                      paddingVertical: 10,
                      flexDirection: "row",
                      gap: 8,
                    }}
                  >
                    <NativeButton
                      variant="standard"
                      icon="search"
                      label="放大预览"
                      onPress={() => openLightbox(item())}
                      style={{ flex: 1 }}
                    />
                    <NativeButton
                      variant="standard"
                      icon="open"
                      label="浏览器打开"
                      onPress={() => void openUrl(item().publicUrl)}
                      style={{ flex: 1 }}
                    />
                  </View>
                </NativeGroup>

                {/* Delete Group */}
                <NativeGroup style={{ borderRadius: 8, borderCurve: "continuous" }}>
                  <NativeToggleRow
                    title="同时删除云端文件"
                    checked={deleteRemote()}
                    onChange={(v) => deleteRemote.set(v)}
                  />
                  <View
                    style={{
                      backgroundColor: token("card"),
                      paddingHorizontal: 13,
                      paddingVertical: 9,
                      gap: 8,
                    }}
                  >
                    <If
                      when={confirmDeleteSingle()}
                      else={
                        <NativeButton
                          variant="danger"
                          icon="delete"
                          label={deleteRemote() ? "删除记录和云端文件" : "从相册删除"}
                          disabled={deleting()}
                          onPress={() => confirmDeleteSingle.set(true)}
                        />
                      }
                    >
                      <View style={{ gap: 8 }}>
                        <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
                          {deleteRemote()
                            ? "将同时永久删除 S3 云端对象，无法恢复。"
                            : "仅移除本地相册记录，云端文件保留。"}
                        </Text>
                        <View style={{ flexDirection: "row", gap: 8 }}>
                          <NativeButton
                            variant="danger"
                            label={deleting() ? "删除中…" : "确认删除"}
                            disabled={deleting()}
                            onPress={() => void handleDelete(item())}
                            style={{ flex: 1 }}
                          />
                          <NativeButton
                            variant="subtle"
                            label="取消"
                            disabled={deleting()}
                            onPress={() => confirmDeleteSingle.set(false)}
                            style={{ flex: 1 }}
                          />
                        </View>
                      </View>
                    </If>
                  </View>
                </NativeGroup>
              </Scroll>
            </View>
          )}
        </If>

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
    </NativePageEnter>
  );
}
