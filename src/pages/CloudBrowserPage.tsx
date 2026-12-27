import {
  cleanup,
  Clipboard,
  computed,
  effect,
  Image,
  openUrl,
  Scroll,
  signal,
  Text,
  token,
  View,
} from "nsh";
import { Button } from "nsh/base";
import {
  formatBytes,
  formatDateTime,
  RpicApi,
  type AppSettings,
  type CloudObject,
  type S3Profile,
} from "../api/rpicApi";
import { getFluentPalette } from "../theme/platformTheme";
import {
  FLUENT_EASE,
  FluentButton,
  FluentCard,
  FluentInfoBar,
  FluentPageEnter,
  FluentTextBox,
} from "../ui/FluentControls";
import { FluentIcon } from "../ui/FluentIcon";

export interface CloudBrowserPageProps {
  profiles: () => S3Profile[];
  activeProfileId: () => string;
  onSelectProfileId: (id: string) => void;
  settings: () => AppSettings;
  onGallerySynced: () => Promise<void>;
  onNavigateStorage: () => void;
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "avif", "gif", "svg"]);

function isImageObject(obj: CloudObject): boolean {
  if (obj.isDir) return false;
  if (obj.contentType && obj.contentType.toLowerCase().startsWith("image/")) {
    return true;
  }
  const source = obj.name || obj.key;
  const clean = source.split("?")[0].split("#")[0];
  const dot = clean.lastIndexOf(".");
  if (dot < 0 || dot === clean.length - 1) return false;
  return IMAGE_EXTENSIONS.has(clean.slice(dot + 1).toLowerCase());
}

function displayDirName(obj: CloudObject): string {
  const raw = (obj.name || obj.key).replace(/\/+$/, "");
  const parts = raw.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? raw;
}

function parentPrefixOf(prefix: string): string {
  const trimmed = prefix.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx < 0) return "";
  return `${trimmed.slice(0, idx + 1)}`;
}

interface BreadcrumbSegment {
  label: string;
  prefix: string;
}

function buildBreadcrumbs(prefix: string): BreadcrumbSegment[] {
  const result: BreadcrumbSegment[] = [{ label: "根目录", prefix: "" }];
  const parts = prefix.split("/").filter(Boolean);
  let acc = "";
  for (const part of parts) {
    acc += `${part}/`;
    result.push({ label: part, prefix: acc });
  }
  return result;
}

export function CloudBrowserPage(props: CloudBrowserPageProps) {
  const prefix = signal("");
  const filterText = signal("");
  const objects = signal<CloudObject[]>([]);
  const loading = signal(false);
  const copiedKey = signal<string | null>(null);
  const confirmDeleteKey = signal<string | null>(null);
  const deletingKey = signal<string | null>(null);
  const syncingKey = signal<string | null>(null);
  const syncedKeys = signal<string[]>([]);
  const batchSyncing = signal(false);
  const batchProgress = signal("");
  const feedback = signal<{ kind: "info" | "success" | "error"; message: string } | null>(null);

  let requestGen = 0;
  let lastProfileId = "";
  let disposed = false;
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    disposed = true;
    requestGen += 1;
    if (copyResetTimer !== null) {
      clearTimeout(copyResetTimer);
      copyResetTimer = null;
    }
  });

  const activeProfile = (): S3Profile | null => {
    const list = props.profiles();
    if (list.length === 0) return null;
    const explicit = list.find((p) => p.id === props.activeProfileId());
    return explicit ?? list.find((p) => p.isDefault) ?? list[0];
  };

  const syncedKeySet = computed(() => new Set(syncedKeys()));

  const breadcrumbs = computed(() => buildBreadcrumbs(prefix()));

  const filteredObjects = computed(() => {
    const q = filterText().trim().toLowerCase();
    const list = objects();
    const matched = q
      ? list.filter(
          (obj) =>
            obj.name.toLowerCase().includes(q) || obj.key.toLowerCase().includes(q)
        )
      : list;
    return [...matched].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  });

  const visibleImages = computed(() => filteredObjects().filter((obj) => isImageObject(obj)));
  const visibleFolderCount = computed(() => filteredObjects().filter((obj) => obj.isDir).length);
  const visibleFileCount = computed(() => filteredObjects().filter((obj) => !obj.isDir).length);

  async function loadObjects(profileId: string, targetPrefix: string) {
    if (disposed) return;
    if (!profileId) {
      objects.set([]);
      loading.set(false);
      return;
    }
    const gen = ++requestGen;
    loading.set(true);
    confirmDeleteKey.set(null);
    try {
      const list = await RpicApi.listCloudObjects(profileId, targetPrefix, 200);
      if (disposed || gen !== requestGen) return;
      objects.set(list);
    } catch (err) {
      if (disposed || gen !== requestGen) return;
      objects.set([]);
      feedback.set({ kind: "error", message: `加载云端目录失败：${String(err)}` });
    } finally {
      if (!disposed && gen === requestGen) {
        loading.set(false);
      }
    }
  }

  effect(() => {
    const prof = activeProfile();
    const profId = prof?.id ?? "";
    const curPrefix = prefix();

    queueMicrotask(() => {
      if (disposed) return;
      if (profId !== lastProfileId) {
        lastProfileId = profId;
        filterText.set("");
        confirmDeleteKey.set(null);
        syncedKeys.set([]);
        if (curPrefix !== "") {
          prefix.set("");
          return;
        }
      }
      void loadObjects(profId, curPrefix);
    });
  });

  function navigateToPrefix(nextPrefix: string) {
    if (nextPrefix === prefix()) return;
    filterText.set("");
    confirmDeleteKey.set(null);
    prefix.set(nextPrefix);
  }

  function handleRefresh() {
    const prof = activeProfile();
    if (!prof) return;
    feedback.set(null);
    void loadObjects(prof.id, prefix());
  }

  async function handleCopyLink(obj: CloudObject) {
    if (!obj.publicUrl) {
      feedback.set({ kind: "error", message: "该对象暂无可用的公开链接" });
      return;
    }
    const fmt = props.settings().defaultLinkFormat;
    const formatted = RpicApi.formatLink(
      fmt,
      obj.publicUrl,
      obj.name || obj.key,
      props.settings().customLinkTemplate
    );
    await Clipboard.writeText(formatted);
    copiedKey.set(obj.key);
    if (copyResetTimer !== null) clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      if (!disposed && copiedKey() === obj.key) {
        copiedKey.set(null);
      }
    }, 1800);
    feedback.set({
      kind: "success",
      message: `已复制「${obj.name || obj.key}」的 ${fmt.toUpperCase()} 链接`,
    });
  }

  async function handleSyncSingle(obj: CloudObject) {
    const prof = activeProfile();
    if (!prof || syncingKey() || batchSyncing()) return;
    syncingKey.set(obj.key);
    try {
      await RpicApi.syncCloudObjectToGallery(prof.id, obj.key, obj.size);
      if (disposed) return;
      if (!syncedKeySet().has(obj.key)) {
        syncedKeys.set([...syncedKeys(), obj.key]);
      }
      await props.onGallerySynced();
      feedback.set({
        kind: "success",
        message: `已将「${obj.name || obj.key}」同步到本地相册`,
      });
    } catch (err) {
      if (!disposed) {
        feedback.set({ kind: "error", message: `同步失败：${String(err)}` });
      }
    } finally {
      if (!disposed) {
        syncingKey.set(null);
      }
    }
  }

  async function handleBatchSyncCurrentDir() {
    const prof = activeProfile();
    const imgs = visibleImages();
    if (!prof || imgs.length === 0 || batchSyncing()) return;

    batchSyncing.set(true);
    let succeeded = 0;
    let failed = 0;
    let lastError = "";
    const newlySynced: string[] = [];

    try {
      for (let i = 0; i < imgs.length; i += 1) {
        if (disposed) return;
        const obj = imgs[i];
        batchProgress.set(`同步中 (${i + 1}/${imgs.length})…`);
        try {
          await RpicApi.syncCloudObjectToGallery(prof.id, obj.key, obj.size);
          succeeded += 1;
          newlySynced.push(obj.key);
        } catch (err) {
          failed += 1;
          lastError = String(err);
        }
      }

      if (disposed) return;
      if (newlySynced.length > 0) {
        const merged = new Set([...syncedKeys(), ...newlySynced]);
        syncedKeys.set(Array.from(merged));
        await props.onGallerySynced();
      }

      if (failed === 0) {
        feedback.set({
          kind: "success",
          message: `已将当前目录 ${succeeded} 张图片全部同步到本地相册`,
        });
      } else {
        feedback.set({
          kind: "error",
          message: `已同步 ${succeeded} 张，${failed} 张失败：${lastError}`,
        });
      }
    } finally {
      if (!disposed) {
        batchSyncing.set(false);
        batchProgress.set("");
      }
    }
  }

  async function handleConfirmDelete(obj: CloudObject) {
    const prof = activeProfile();
    if (!prof || deletingKey()) return;
    deletingKey.set(obj.key);
    try {
      await RpicApi.deleteCloudObject(prof.id, obj.key);
      if (disposed) return;
      objects.update((prev) => prev.filter((item) => item.key !== obj.key));
      confirmDeleteKey.set(null);
      feedback.set({
        kind: "success",
        message: `已从云端存储桶删除「${obj.name || obj.key}」`,
      });
    } catch (err) {
      if (!disposed) {
        feedback.set({ kind: "error", message: `删除失败：${String(err)}` });
      }
    } finally {
      if (!disposed) {
        deletingKey.set(null);
      }
    }
  }

  return (
    <FluentPageEnter>
      <View style={{ flex: 1, paddingHorizontal: 28, paddingVertical: 20, gap: 14, minHeight: 0 }}>
        {/* Header */}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ gap: 2, flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 22, fontWeight: "600", color: token("foreground") }}>
              云端存储桶
            </Text>
            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
              {activeProfile()
                ? `${activeProfile()!.name} (${activeProfile()!.bucket}) · ${visibleFolderCount()} 个目录 · ${visibleFileCount()} 个文件`
                : "浏览、复制外链、删除或同步 S3 云端存储桶中的图片"}
            </Text>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <FluentButton
              variant="accent"
              icon="download"
              label={batchSyncing() ? batchProgress() : "一键同步当前目录图片到相册"}
              disabled={!activeProfile() || loading() || batchSyncing() || visibleImages().length === 0}
              onPress={() => void handleBatchSyncCurrentDir()}
            />
            <FluentButton
              variant="standard"
              icon="refresh"
              label={loading() ? "刷新中…" : "刷新"}
              disabled={!activeProfile() || loading()}
              onPress={handleRefresh}
            />
          </View>
        </View>

        {/* Profile Selector Card */}
        <FluentCard
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 14,
            paddingVertical: 10,
            gap: 12,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
            <View
              style={{
                width: 34,
                height: 34,
                borderRadius: 6,
                backgroundColor: getFluentPalette().badgeBg,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <FluentIcon
                name="cloud"
                size={17}
                color={activeProfile() ? token("primary") : token("muted-foreground")}
              />
            </View>

            <If
              when={activeProfile()}
              else={
                <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1 }}>
                  <View style={{ gap: 2, flex: 1 }}>
                    <Text style={{ fontSize: 13, fontWeight: "600", color: token("foreground") }}>
                      尚未配置 S3 对象存储
                    </Text>
                    <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                      请先添加 S3 / R2 / MinIO 配置，即可在线浏览与管理云端存储桶
                    </Text>
                  </View>
                  <FluentButton
                    variant="accent"
                    icon="add"
                    label="去配置 S3"
                    onPress={props.onNavigateStorage}
                    style={{ height: 28, paddingHorizontal: 12 }}
                  />
                </View>
              }
            >
              {(prof) => (
                <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <Text style={{ fontSize: 13, fontWeight: "600", color: token("foreground") }}>
                      {`当前存储桶：${prof().name}`}
                    </Text>
                    <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                      {`(${prof().bucket})`}
                    </Text>
                    <If when={props.profiles().length > 1}>
                      <View style={{ flexDirection: "row", gap: 4, flexWrap: "wrap" }}>
                        <Each of={props.profiles()} key={(p) => p.id}>
                          {(p) => {
                            const selected = () => prof().id === p().id;
                            return (
                              <Button
                                selected={selected()}
                                onPress={() => props.onSelectProfileId(p().id)}
                                style={{
                                  height: 22,
                                  paddingHorizontal: 8,
                                  borderRadius: 4,
                                  backgroundColor: selected()
                                    ? token("primary")
                                    : getFluentPalette().badgeBg,
                                  alignItems: "center",
                                  justifyContent: "center",
                                  cursor: "pointer",
                                  transitionProperty: "background-color",
                                  transitionDuration: "120ms",
                                  transitionTimingFunction: FLUENT_EASE,
                                }}
                              >
                                <Text
                                  style={{
                                    fontSize: 11,
                                    color: selected()
                                      ? token("primary-foreground")
                                      : token("muted-foreground"),
                                    userSelect: "none",
                                  }}
                                >
                                  {p().name}
                                </Text>
                              </Button>
                            );
                          }}
                        </Each>
                      </View>
                    </If>
                  </View>
                </View>
              )}
            </If>
          </View>
        </FluentCard>

        <If when={feedback()}>
          {(fb) => (
            <FluentInfoBar
              kind={fb().kind}
              message={fb().message}
              onDismiss={() => feedback.set(null)}
            />
          )}
        </If>

        {/* Breadcrumb + Quick Filter Toolbar */}
        <If when={activeProfile() !== null}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <View
              style={{
                flex: 1,
                minWidth: 220,
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 4,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 6,
                backgroundColor: getFluentPalette().cardBg,
                borderWidth: 1,
                borderColor: getFluentPalette().cardBorder,
              }}
            >
              <If when={prefix() !== ""}>
                <FluentButton
                  variant="subtle"
                  label="上级"
                  accessibilityLabel="返回上级目录"
                  onPress={() => navigateToPrefix(parentPrefixOf(prefix()))}
                  style={{ height: 24, paddingHorizontal: 8 }}
                />
              </If>

              <Each of={breadcrumbs()} key={(seg) => seg.prefix || "__root__"}>
                {(seg) => {
                  const isLast = () => seg().prefix === prefix();
                  return (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                      <If when={seg().prefix !== ""}>
                        <FluentIcon
                          name="chevronRight"
                          size={10}
                          color={token("muted-foreground")}
                        />
                      </If>
                      <Button
                        disabled={isLast()}
                        onPress={() => navigateToPrefix(seg().prefix)}
                        style={{
                          height: 24,
                          paddingHorizontal: 7,
                          borderRadius: 4,
                          alignItems: "center",
                          justifyContent: "center",
                          cursor: isLast() ? "default" : "pointer",
                          backgroundColor: isLast()
                            ? getFluentPalette().badgeBg
                            : "transparent",
                        }}
                        hoverStyle={
                          isLast()
                            ? undefined
                            : { backgroundColor: getFluentPalette().subtleHoverBg }
                        }
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: isLast() ? "600" : "400",
                            color: isLast() ? token("foreground") : token("primary"),
                            userSelect: "none",
                          }}
                        >
                          {seg().label}
                        </Text>
                      </Button>
                    </View>
                  );
                }}
              </Each>
            </View>

            <FluentTextBox
              value={filterText()}
              placeholder="筛选当前目录文件名或路径…"
              onChange={(v) => filterText.set(v)}
              style={{ width: 240 }}
            />
          </View>
        </If>

        {/* Object List */}
        <Scroll style={{ flex: 1, minHeight: 0 }} contentStyle={{ gap: 8, paddingBottom: 16 }}>
          <If when={!activeProfile()}>
            <FluentCard
              style={{
                padding: 36,
                alignItems: "center",
                justifyContent: "center",
                gap: 10,
              }}
            >
              <FluentIcon name="cloud" size={28} color={token("muted-foreground")} />
              <Text style={{ fontSize: 14, fontWeight: "600", color: token("foreground") }}>
                还没有可用的 S3 存储桶
              </Text>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                配置好 S3 / Cloudflare R2 / MinIO 后即可在此浏览云端文件
              </Text>
              <FluentButton
                variant="accent"
                icon="add"
                label="前往配置 S3"
                onPress={props.onNavigateStorage}
              />
            </FluentCard>
          </If>

          <If when={activeProfile() !== null && loading() && objects().length === 0}>
            <FluentCard
              style={{
                padding: 32,
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
              }}
            >
              <FluentIcon name="refresh" size={22} color={token("primary")} />
              <Text style={{ fontSize: 13, color: token("muted-foreground") }}>
                正在列出云端对象…
              </Text>
            </FluentCard>
          </If>

          <If when={activeProfile() !== null && !loading() && filteredObjects().length === 0}>
            <FluentCard
              style={{
                padding: 36,
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
              }}
            >
              <FluentIcon name="folder" size={26} color={token("muted-foreground")} />
              <Text style={{ fontSize: 14, fontWeight: "600", color: token("foreground") }}>
                {filterText().trim() ? "未找到匹配的文件或目录" : "当前目录为空"}
              </Text>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                {filterText().trim()
                  ? "请尝试清空筛选关键词，或切换到其他目录"
                  : "上传图片到此存储桶后，将在此实时显示"}
              </Text>
            </FluentCard>
          </If>

          <Each of={filteredObjects()} key={(obj) => `${obj.isDir ? "d:" : "f:"}${obj.key}`}>
            {(obj) => {
              const isDir = () => obj().isDir;
              const isImg = () => isImageObject(obj());
              const isCopied = () => copiedKey() === obj().key;
              const isConfirmingDelete = () => confirmDeleteKey() === obj().key;
              const isDeleting = () => deletingKey() === obj().key;
              const isSyncing = () => syncingKey() === obj().key;
              const isSynced = () => syncedKeySet().has(obj().key);

              return (
                <If
                  when={isDir()}
                  else={
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        paddingHorizontal: 12,
                        paddingVertical: 10,
                        borderRadius: 6,
                        backgroundColor: getFluentPalette().cardBg,
                        borderWidth: 1,
                        borderColor: isConfirmingDelete()
                          ? token("destructive")
                          : getFluentPalette().cardBorder,
                        boxShadow: getFluentPalette().cardShadow,
                        gap: 12,
                        transitionProperty: "background-color, border-color",
                        transitionDuration: "120ms",
                        transitionTimingFunction: FLUENT_EASE,
                      }}
                      hoverStyle={{ backgroundColor: getFluentPalette().cardHoverBg }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 12,
                          flex: 1,
                          minWidth: 0,
                        }}
                      >
                        <View
                          style={{
                            width: 44,
                            height: 44,
                            borderRadius: 4,
                            backgroundColor: token("muted"),
                            borderWidth: 1,
                            borderColor: getFluentPalette().cardBorder,
                            overflow: "hidden",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          <If
                            when={isImg() && obj().publicUrl ? obj().publicUrl : null}
                            else={
                              <FluentIcon
                                name={isImg() ? "image" : "cloud"}
                                size={17}
                                color={token("muted-foreground")}
                              />
                            }
                          >
                            {(src) => (
                              <Image
                                src={src()}
                                style={{ width: 44, height: 44, objectFit: "cover" }}
                              />
                            )}
                          </If>
                        </View>

                        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Text
                              style={{
                                fontSize: 13,
                                fontWeight: "600",
                                color: token("foreground"),
                                numberOfLines: 1,
                              }}
                            >
                              {obj().name || obj().key}
                            </Text>
                            <If when={isSynced()}>
                              <View
                                style={{
                                  paddingHorizontal: 6,
                                  paddingVertical: 1,
                                  borderRadius: 4,
                                  backgroundColor: getFluentPalette().successBg,
                                }}
                              >
                                <Text
                                  style={{
                                    fontSize: 10,
                                    fontWeight: "600",
                                    color: getFluentPalette().successFg,
                                  }}
                                >
                                  已同步
                                </Text>
                              </View>
                            </If>
                          </View>

                          <Text
                            style={{
                              fontSize: 11,
                              color: token("muted-foreground"),
                              numberOfLines: 1,
                            }}
                          >
                            {`${formatBytes(obj().size)}${
                              obj().lastModified ? ` · ${formatDateTime(obj().lastModified!)}` : ""
                            } · ${obj().key}`}
                          </Text>
                        </View>
                      </View>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        <If
                          when={isConfirmingDelete()}
                          else={
                            <>
                              <FluentButton
                                variant={isCopied() ? "accent" : "standard"}
                                icon={isCopied() ? "check" : "copy"}
                                label={isCopied() ? "已复制" : "复制链接"}
                                onPress={() => void handleCopyLink(obj())}
                                style={{ height: 30, paddingHorizontal: 10 }}
                              />
                              <FluentButton
                                variant="standard"
                                icon="download"
                                label={isSyncing() ? "同步中…" : "同步到相册"}
                                disabled={isSyncing() || batchSyncing()}
                                onPress={() => void handleSyncSingle(obj())}
                                style={{ height: 30, paddingHorizontal: 10 }}
                              />
                              <FluentButton
                                variant="subtle"
                                icon="open"
                                label="浏览器打开"
                                disabled={!obj().publicUrl}
                                onPress={() => {
                                  if (obj().publicUrl) void openUrl(obj().publicUrl);
                                }}
                                style={{ height: 30, paddingHorizontal: 8 }}
                              />
                              <FluentButton
                                variant="subtle"
                                icon="delete"
                                label="删除"
                                onPress={() => confirmDeleteKey.set(obj().key)}
                                style={{ height: 30, paddingHorizontal: 8 }}
                              />
                            </>
                          }
                        >
                          <FluentButton
                            variant="danger"
                            icon="delete"
                            label={isDeleting() ? "删除中…" : "确认删除"}
                            disabled={isDeleting()}
                            onPress={() => void handleConfirmDelete(obj())}
                            style={{ height: 30, paddingHorizontal: 10 }}
                          />
                          <FluentButton
                            variant="standard"
                            label="取消"
                            disabled={isDeleting()}
                            onPress={() => confirmDeleteKey.set(null)}
                            style={{ height: 30, paddingHorizontal: 10 }}
                          />
                        </If>
                      </View>
                    </View>
                  }
                >
                  <Button
                    onPress={() => navigateToPrefix(obj().key)}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                      borderRadius: 6,
                      backgroundColor: getFluentPalette().cardBg,
                      borderWidth: 1,
                      borderColor: getFluentPalette().cardBorder,
                      boxShadow: getFluentPalette().cardShadow,
                      gap: 12,
                      cursor: "pointer",
                      transitionProperty: "background-color, border-color",
                      transitionDuration: "120ms",
                      transitionTimingFunction: FLUENT_EASE,
                    }}
                    hoverStyle={{ backgroundColor: getFluentPalette().cardHoverBg }}
                    activeStyle={{ scale: 0.995 }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
                      <View
                        style={{
                          width: 36,
                          height: 36,
                          borderRadius: 6,
                          backgroundColor: getFluentPalette().badgeBg,
                          alignItems: "center",
                          justifyContent: "center",
                          flexShrink: 0,
                        }}
                      >
                        <FluentIcon name="folder" size={17} color={token("primary")} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text
                          style={{
                            fontSize: 13,
                            fontWeight: "600",
                            color: token("foreground"),
                            numberOfLines: 1,
                          }}
                        >
                          {displayDirName(obj())}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            color: token("muted-foreground"),
                            numberOfLines: 1,
                          }}
                        >
                          {obj().key}
                        </Text>
                      </View>
                    </View>

                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text style={{ fontSize: 11, color: token("muted-foreground") }}>目录</Text>
                      <FluentIcon name="chevronRight" size={12} color={token("muted-foreground")} />
                    </View>
                  </Button>
                </If>
              );
            }}
          </Each>
        </Scroll>
      </View>
    </FluentPageEnter>
  );
}
