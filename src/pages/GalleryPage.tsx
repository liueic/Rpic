import { Clipboard, effect, Image, openUrl, Scroll, signal, Text, token, View } from "nsh";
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

export function GalleryPage(props: GalleryPageProps) {
  const search = signal("");
  const formatFilter = signal("all");
  const items = signal<GalleryItem[]>([]);
  const loading = signal(false);
  const selected = signal<GalleryItem | null>(null);
  const deleteRemote = signal(props.settings().deleteRemoteByDefault);
  const deleting = signal(false);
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
      const cur = selected();
      if (cur && !list.some((i) => i.id === cur.id)) {
        selected.set(null);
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

  async function handleDelete(item: GalleryItem) {
    deleting.set(true);
    try {
      await RpicApi.deleteGalleryItem(item.id, deleteRemote());
      selected.set(null);
      await loadGallery();
      await props.onCountChanged();
      feedback.set({
        kind: "success",
        message: deleteRemote()
          ? `已删除「${item.originalName}」及 S3 云端对象`
          : `已从本地相册移除「${item.originalName}」`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    } finally {
      deleting.set(false);
    }
  }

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

          <View style={{ flexShrink: 0 }}>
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

        {/* Main Gallery Body: Thumbnail Grid + Optional Right Inspector Drawer */}
        <View style={{ flex: 1, flexDirection: "row", gap: 14, minHeight: 0 }}>
          <Scroll style={{ flex: 1, minWidth: 0 }} contentStyle={{ flexDirection: "row", flexWrap: "wrap", gap: 12, paddingBottom: 16 }}>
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
                  const isSel = () => selected()?.id === item().id;
                  const imgSrc = () => item().thumbUri ?? item().publicUrl;
                  return (
                    <Button
                      selected={isSel()}
                      onPress={() => {
                        deleteRemote.set(props.settings().deleteRemoteByDefault);
                        selected.set(item());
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
                        <View
                          style={{
                            position: "absolute",
                            right: 6,
                            bottom: 6,
                            paddingHorizontal: 6,
                            paddingVertical: 1,
                            borderRadius: 4,
                            backgroundColor: "rgba(0, 0, 0, 0.62)",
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
                        <Text style={{ fontSize: 11, color: token("muted-foreground"), numberOfLines: 1 }}>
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
          <If when={selected()}>
            {(item) => (
              <FluentCard
                style={{
                  width: 304,
                  padding: 14,
                  gap: 12,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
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
                    onPress={() => selected.set(null)}
                    style={{ width: 28, height: 28, paddingHorizontal: 0 }}
                  />
                </View>

                <View
                  style={{
                    height: 168,
                    borderRadius: 6,
                    backgroundColor: token("muted"),
                    overflow: "hidden",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Image
                    src={item().thumbUri ?? item().publicUrl}
                    style={{ width: 274, height: 168, objectFit: "contain" }}
                  />
                </View>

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
                    <Text style={{ fontSize: 11, color: token("muted-foreground"), numberOfLines: 2 }}>
                      {`Key：${item().objectKey}`}
                    </Text>
                    <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                      {`上传时间：${formatDateTime(item().createdAt)}`}
                    </Text>
                  </View>

                  <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground"), marginTop: 4 }}>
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

                  <FluentButton
                    variant="standard"
                    icon="open"
                    label="在浏览器中打开原图"
                    onPress={() => void openUrl(item().publicUrl)}
                    style={{ marginTop: 2 }}
                  />

                  <FluentToggleRow
                    title="同时删除 S3 云端文件"
                    checked={deleteRemote()}
                    onChange={(v) => deleteRemote.set(v)}
                  />

                  <FluentButton
                    variant="danger"
                    icon="delete"
                    label={deleting() ? "删除中…" : deleteRemote() ? "删除记录并删云端" : "仅删除本地记录"}
                    disabled={deleting()}
                    onPress={() => void handleDelete(item())}
                  />
                </Scroll>
              </FluentCard>
            )}
          </If>
        </View>
      </View>
    </FluentPageEnter>
  );
}
