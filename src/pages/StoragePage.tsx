import { Scroll, signal, Text, token, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import {
  DEFAULT_CACHE_CONTROL,
  RpicApi,
  S3_PROVIDER_PRESETS,
  type S3Profile,
  type S3ProfileInput,
  type S3ProviderPreset,
} from "../api/rpicApi";
import { getPlatformPalette } from "../theme/platformTheme";
import {
  NativeBadge,
  NativeButton,
  NativeChip,
  NativeGroup,
  NativeGroupRow,
  NativeInfoBar,
  NativePageEnter,
  NativeSectionTitle,
  NativeTextBox,
  NativeToggleRow,
} from "../ui/NativeControls";
import { NativeIcon } from "../ui/NativeIcon";

export interface StoragePageProps {
  profiles: () => S3Profile[];
  onRefreshProfiles: () => Promise<void>;
}

const DEFAULT_PATH_TEMPLATE = "{year}/{month}/{day}/{md5}.{ext}";

const PATH_TEMPLATE_PRESETS: { label: string; template: string }[] = [
  { label: "YYYY/MM/DD/MD5", template: "{year}/{month}/{day}/{md5}.{ext}" },
  { label: "YYYY/MM/MD5短码", template: "{year}/{month}/{md5_16}.{ext}" },
  { label: "YYYY/MM/DD/SHA256(16)", template: "{year}/{month}/{day}/{sha256_16}.{ext}" },
  { label: "YYYY/MM/DD/SHA256(32)", template: "{year}/{month}/{day}/{sha256_32}.{ext}" },
  { label: "YYYY/MM/DD/UUID", template: "{year}/{month}/{day}/{uuid}.{ext}" },
  { label: "时间戳+短码", template: "{year}/{month}/{timestamp}_{hash8}.{ext}" },
  { label: "仅 MD5 平铺", template: "{md5}.{ext}" },
];

const CACHE_CONTROL_PRESETS: { label: string; value: string }[] = [
  { label: "1 年强缓存 (推荐)", value: DEFAULT_CACHE_CONTROL },
  { label: "7 天缓存", value: "public, max-age=604800" },
  { label: "不设置", value: "" },
];

const MONO_FONT = "ui-monospace, 'SF Mono', Menlo, monospace";

function emptyDraft(): S3ProfileInput {
  return {
    id: "",
    name: "",
    endpoint: "",
    region: "us-east-1",
    bucket: "",
    accessKeyId: "",
    secretAccessKey: "",
    forcePathStyle: true,
    customDomain: "",
    pathTemplate: DEFAULT_PATH_TEMPLATE,
    urlSuffix: "",
    cacheControl: DEFAULT_CACHE_CONTROL,
    isDefault: false,
  };
}

export function StoragePage(props: StoragePageProps) {
  // selectedId === "" means "no profile selected"; editing indicates whether the form is shown.
  const selectedId = signal("");
  const creating = signal(false);
  const draft = signal<S3ProfileInput>(emptyDraft());
  const editingHasSavedSecret = signal(false);
  const busy = signal(false);
  const testing = signal(false);
  const importing = signal(false);
  const feedback = signal<{ kind: "info" | "success" | "error"; message: string } | null>(null);

  const isEditingForm = () => creating() || selectedId() !== "";

  function startCreate() {
    selectedId.set("");
    draft.set(emptyDraft());
    editingHasSavedSecret.set(false);
    feedback.set(null);
    creating.set(true);
  }

  function startEdit(p: S3Profile) {
    selectedId.set(p.id);
    creating.set(false);
    draft.set({
      id: p.id,
      name: p.name,
      endpoint: p.endpoint,
      region: p.region,
      bucket: p.bucket,
      accessKeyId: p.accessKeyId,
      secretAccessKey: "",
      forcePathStyle: p.forcePathStyle,
      customDomain: p.customDomain,
      pathTemplate: p.pathTemplate || DEFAULT_PATH_TEMPLATE,
      urlSuffix: p.urlSuffix,
      cacheControl: p.cacheControl ?? DEFAULT_CACHE_CONTROL,
      isDefault: p.isDefault,
    });
    editingHasSavedSecret.set(p.hasSecret);
    feedback.set(null);
  }

  function closeEditor() {
    creating.set(false);
    selectedId.set("");
    feedback.set(null);
  }

  function applyPreset(preset: S3ProviderPreset) {
    draft.update((cur) => ({
      ...cur,
      name: cur.name.trim() ? cur.name : preset.label,
      endpoint: preset.endpointHint,
      region: preset.regionHint,
      forcePathStyle: preset.forcePathStyle,
      customDomain: cur.customDomain.trim() ? cur.customDomain : preset.domainHint,
    }));
  }

  function updateField<K extends keyof S3ProfileInput>(key: K, val: S3ProfileInput[K]) {
    draft.update((cur) => ({ ...cur, [key]: val }));
  }

  async function handleSave(makeDefault: boolean) {
    const d = draft();
    if (!d.name.trim()) {
      feedback.set({ kind: "error", message: "请填写配置名称（例如：我的 R2 / 公司 MinIO）" });
      return;
    }
    if (!d.endpoint.trim() || !d.bucket.trim() || !d.accessKeyId.trim()) {
      feedback.set({ kind: "error", message: "Endpoint、Bucket 和 AccessKey ID 为必填项" });
      return;
    }
    if (!d.secretAccessKey.trim() && !editingHasSavedSecret()) {
      feedback.set({ kind: "error", message: "请填写 SecretAccessKey" });
      return;
    }

    busy.set(true);
    try {
      const saved = await RpicApi.saveProfile({ ...d, isDefault: makeDefault || d.isDefault });
      await props.onRefreshProfiles();
      const savedId = saved?.id || d.id;
      const current = props.profiles().find((p) => p.id === savedId);
      if (current) {
        startEdit(current);
      } else {
        closeEditor();
      }
      feedback.set({
        kind: "success",
        message: `已保存 S3 配置「${d.name}」（Secret 已加密存入系统凭据库）`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    } finally {
      busy.set(false);
    }
  }

  async function handleTestConnection() {
    testing.set(true);
    feedback.set({ kind: "info", message: "正在向目标存储桶写入并清理探测文件…" });
    try {
      const msg = await RpicApi.testProfile(draft());
      feedback.set({ kind: "success", message: msg });
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    } finally {
      testing.set(false);
    }
  }

  async function handleSetDefault(p: S3Profile) {
    try {
      await RpicApi.setDefaultProfile(p.id);
      await props.onRefreshProfiles();
      feedback.set({ kind: "success", message: `已将「${p.name}」设为默认上传图床` });
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    }
  }

  async function confirmDelete(p: S3Profile) {
    try {
      const res = await AlertDialog.show({
        title: `删除图床配置「${p.name}」？`,
        description: "仅移除本地配置与已保存的凭据，不会删除云端存储桶中的图片。",
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "delete", label: "删除", role: "destructive" },
        ],
      });
      if (res.action !== "delete") return;
    } catch {
      // If the system dialog is unavailable, fall back to direct deletion like before.
    }

    try {
      await RpicApi.deleteProfile(p.id);
      await props.onRefreshProfiles();
      if (selectedId() === p.id) {
        selectedId.set("");
        creating.set(false);
      }
      feedback.set({ kind: "info", message: `已删除配置「${p.name}」` });
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    }
  }

  async function handleImportPiclist() {
    try {
      const path = await FileDialog.openFile({
        title: "选择 PicList / PicGo 配置文件 (data.json)",
        filters: [
          {
            name: "PicList / PicGo 配置 (JSON)",
            extensions: ["json"],
          },
        ],
      });
      if (!path) return;
      importing.set(true);
      const imported = await RpicApi.importPiclistConfig(path);
      await props.onRefreshProfiles();
      if (imported.length === 0) {
        feedback.set({
          kind: "info",
          message: "未在该配置文件中检测到可导入的 S3 / OSS / COS / 七牛云图床配置",
        });
      } else {
        const names = imported.map((p) => p.name).join("、");
        if (imported[0]) startEdit(imported[0]);
        feedback.set({
          kind: "success",
          message: `已成功从 PicList / PicGo 导入 ${imported.length} 个 S3 配置：${names}`,
        });
      }
    } catch (err) {
      feedback.set({ kind: "error", message: `导入 PicList / PicGo 配置失败：${String(err)}` });
    } finally {
      importing.set(false);
    }
  }

  const previewKey = () =>
    RpicApi.previewPathTemplate(draft().pathTemplate || DEFAULT_PATH_TEMPLATE, "screenshot", "webp");

  const selectedProfile = (): S3Profile | undefined =>
    props.profiles().find((p) => p.id === selectedId());

  const canSetDefaultSelected = (): boolean => {
    const cur = selectedProfile();
    return Boolean(cur && !cur.isDefault && !creating());
  };

  return (
    <NativePageEnter>
      <View
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          flexDirection: "row",
          backgroundColor: token("background"),
        }}
      >
        {/* Left Master List (~248pt) */}
        <View
          style={{
            width: 214,
            flexShrink: 0,
            backgroundColor: getPlatformPalette().isMac ? (getPlatformPalette().isDark ? "#26262a" : "#f0f0f3") : token("sidebar"),
            borderRightWidth: 0.5,
            borderRightColor: token("border"),
          }}
        >
          {/* List header: title + "+" + quiet import */}
          <View style={{ paddingHorizontal: 12, paddingTop: 44, paddingBottom: 8, gap: 6 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text style={{ fontSize: 13, fontWeight: "600", color: token("foreground") }}>
                存储位置
              </Text>
              <NativeButton
                variant="subtle"
                icon="add"
                label="新建配置"
                accessibilityLabel="新建 S3 配置"
                onPress={startCreate}
                style={{ height: 24, paddingHorizontal: 6 }}
              />
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <NativeButton
                variant="subtle"
                icon="download"
                label={importing() ? "正在导入…" : "导入 PicList"}
                disabled={importing()}
                onPress={() => void handleImportPiclist()}
                style={{ height: 24, paddingHorizontal: 2 }}
              />
              <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                {String(props.profiles().length)} 个配置
              </Text>
            </View>
          </View>

          <View style={{ height: 0.5, backgroundColor: token("border") }} />

          {/* Scrollable profile rows */}
          <Scroll style={{ flex: 1 }} contentStyle={{ paddingHorizontal: 8, paddingVertical: 8, gap: 2 }}>
            <If
              when={props.profiles().length > 0}
              else={
                <View style={{ paddingHorizontal: 10, paddingVertical: 18, alignItems: "center", gap: 6 }}>
                  <Text style={{ fontSize: 12.5, color: token("muted-foreground") }}>暂无配置</Text>
                  <Text style={{ fontSize: 11, color: token("muted-foreground"), textAlign: "center" }}>
                    点击上方「+」新建，或从 PicList 导入
                  </Text>
                </View>
              }
            >
              <Each of={props.profiles()} key={(p) => p.id}>
                {(profile) => {
                  const isSelected = () =>
                    !creating() && selectedId() === profile().id;
                  return (
                    <Button
                      selected={isSelected()}
                      accessibilityLabel={`选择图床 ${profile().name}`}
                      onPress={() => startEdit(profile())}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 8,
                        paddingHorizontal: 9,
                        paddingVertical: 7,
                        borderRadius: 6,
                        borderCurve: "continuous",
                        backgroundColor: isSelected()
                          ? getPlatformPalette().navSelectedBg
                          : "transparent",
                        cursor: "pointer",
                        transitionProperty: "background-color",
                        transitionDuration: "120ms",
                      }}
                      hoverStyle={{
                        backgroundColor: isSelected()
                          ? getPlatformPalette().navSelectedBg
                          : getPlatformPalette().subtleHoverBg,
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 6,
                          }}
                        >
                          <Text
                            style={{
                              flex: 1,
                              minWidth: 0,
                              fontSize: 13,
                              fontWeight: "500",
                              color: token("foreground"),
                              numberOfLines: 1,
                            }}
                          >
                            {profile().name}
                          </Text>
                          <If when={profile().isDefault}>
                            <NativeBadge tone="accent" label="默认" />
                          </If>
                        </View>
                        <Text
                          style={{
                            fontSize: 11,
                            color: token("muted-foreground"),
                            numberOfLines: 1,
                          }}
                        >
                          {`${profile().bucket || "未命名桶"} · ${profile().endpoint || "未填写 Endpoint"}`}
                        </Text>
                      </View>
                    </Button>
                  );
                }}
              </Each>
            </If>
          </Scroll>

          <View style={{ height: 0.5, backgroundColor: token("border") }} />

          {/* Quiet bottom actions */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 8,
              paddingVertical: 6,
              gap: 4,
            }}
          >
            <NativeButton
              variant="subtle"
              icon="star"
              label="设为默认"
              disabled={!canSetDefaultSelected()}
              onPress={() => {
                const cur = selectedProfile();
                if (cur) void handleSetDefault(cur);
              }}
            />
            <NativeButton
              variant="subtle"
              disabled={!selectedProfile()}
              accessibilityLabel="删除选中图床配置"
              onPress={() => {
                const cur = selectedProfile();
                if (cur) void confirmDelete(cur);
              }}
            >
              <NativeIcon name="delete" size={13} color={token("destructive")} />
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: token("destructive"), userSelect: "none" }}>
                删除
              </Text>
            </NativeButton>
          </View>
        </View>

        {/* Right Detail Pane */}
        <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
          <If
            when={isEditingForm()}
            else={
              <View
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  padding: 32,
                  gap: 12,
                }}
              >
                <View
                  style={{
                    width: 56,
                    height: 56,
                    borderRadius: 28,
                    backgroundColor: getPlatformPalette().badgeBg,
                    alignItems: "center",
                    justifyContent: "center",
                    marginBottom: 4,
                  }}
                >
                  <NativeIcon name="cloud" size={28} color={token("primary")} />
                </View>
                <Text style={{ fontSize: 15, fontWeight: "600", color: token("foreground") }}>
                  {props.profiles().length > 0 ? "选择一个图床查看详情，或新建配置" : "尚未添加 S3 图床"}
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    color: token("muted-foreground"),
                    textAlign: "center",
                    maxWidth: 380,
                  }}
                >
                  支持 AWS S3、Cloudflare R2、MinIO、阿里云 OSS、腾讯云 COS 及任意 S3 兼容存储
                </Text>
                <View style={{ marginTop: 6 }}>
                  <NativeButton
                    variant="accent"
                    icon="add"
                    label="新建配置"
                    accessibilityLabel="新建 S3 配置"
                    onPress={startCreate}
                  />
                </View>
                <If when={feedback()}>
                  {(fb) => (
                    <View style={{ maxWidth: 480, marginTop: 8 }}>
                      <NativeInfoBar
                        kind={fb().kind}
                        message={fb().message}
                        onDismiss={() => feedback.set(null)}
                      />
                    </View>
                  )}
                </If>
              </View>
            }
          >
            <View style={{ flex: 1, minHeight: 0 }}>
              {/* Editor toolbar */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  paddingHorizontal: 24,
                  paddingTop: 44,
                  paddingBottom: 12,
                  borderBottomWidth: 0.5,
                  borderBottomColor: token("border"),
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text style={{ fontSize: 17, fontWeight: "600", color: token("foreground") }}>
                    {creating() ? "新建 S3 配置" : "编辑配置"}
                  </Text>
                  <Text style={{ fontSize: 11.5, color: token("muted-foreground"), numberOfLines: 1 }}>
                    {creating()
                      ? "配置 S3 兼容对象存储连接与外链规则"
                      : `${draft().bucket || "未设置桶"} · 凭据加密保存在系统钥匙串`}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
                  <If when={creating()}>
                    <NativeButton
                      variant="subtle"
                      label="取消"
                      onPress={closeEditor}
                    />
                  </If>
                  <NativeButton
                    variant="standard"
                    icon="plug"
                    label={testing() ? "测试连接中…" : "测试连接"}
                    disabled={testing() || busy()}
                    onPress={() => void handleTestConnection()}
                  />
                  <NativeButton
                    variant="accent"
                    label={busy() ? "保存中…" : "保存"}
                    disabled={busy()}
                    onPress={() => void handleSave(false)}
                  />
                </View>
              </View>

              <Scroll
                style={{ flex: 1 }}
                contentStyle={{ paddingHorizontal: 24, paddingTop: 10, paddingBottom: 28, maxWidth: 720 }}
              >
                <If when={feedback()}>
                  {(fb) => (
                    <View style={{ marginBottom: 6 }}>
                      <NativeInfoBar
                        kind={fb().kind}
                        message={fb().message}
                        onDismiss={() => feedback.set(null)}
                      />
                    </View>
                  )}
                </If>

                {/* Group 1: Basic Info */}
                <NativeSectionTitle title="基本信息" />
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 10, marginTop: 2 }}>
                  <Each of={S3_PROVIDER_PRESETS} key={(p) => p.id}>
                    {(preset) => (
                      <NativeChip
                        compact
                        label={preset().label}
                        active={draft().endpoint === preset().endpointHint && draft().region === preset().regionHint}
                        onPress={() => applyPreset(preset())}
                      />
                    )}
                  </Each>
                </View>

                <NativeGroup>
                  <View style={{ paddingHorizontal: 13, paddingVertical: 10, backgroundColor: token("card") }}>
                    <NativeTextBox
                      label="配置名称 *"
                      placeholder="例如：Cloudflare R2 博客图床"
                      value={draft().name}
                      onChange={(v) => updateField("name", v)}
                    />
                  </View>
                  <View
                    style={{
                      paddingHorizontal: 13,
                      paddingVertical: 10,
                      backgroundColor: token("card"),
                      gap: 10,
                    }}
                  >
                    <NativeTextBox
                      label="Endpoint 地址 *"
                      placeholder="https://<account>.r2.cloudflarestorage.com"
                      value={draft().endpoint}
                      onChange={(v) => updateField("endpoint", v)}
                    />
                    <View style={{ flexDirection: "row", gap: 10 }}>
                      <NativeTextBox
                        label="Region 区域"
                        placeholder="auto / us-east-1"
                        value={draft().region}
                        onChange={(v) => updateField("region", v)}
                        style={{ flex: 1 }}
                      />
                      <NativeTextBox
                        label="Bucket 存储桶 *"
                        placeholder="例如：my-images"
                        value={draft().bucket}
                        onChange={(v) => updateField("bucket", v)}
                        style={{ flex: 1 }}
                      />
                    </View>
                  </View>
                  <NativeToggleRow
                    icon="globe"
                    title="使用 Path-Style 访问路径"
                    description="使用 endpoint/bucket/key 格式；MinIO、R2 与多数自建 S3 推荐开启"
                    checked={draft().forcePathStyle}
                    onChange={(v) => updateField("forcePathStyle", v)}
                  />
                </NativeGroup>

                {/* Group 2: Credentials */}
                <NativeSectionTitle title="凭据" />
                <NativeGroup>
                  <View style={{ paddingHorizontal: 13, paddingVertical: 10, backgroundColor: token("card"), gap: 10 }}>
                    <NativeTextBox
                      label="Access Key ID *"
                      placeholder="AKIA..."
                      value={draft().accessKeyId}
                      onChange={(v) => updateField("accessKeyId", v)}
                    />
                    <NativeTextBox
                      label="Secret Access Key *"
                      placeholder={
                        editingHasSavedSecret()
                          ? "已保存在系统密钥库，留空则保持不变"
                          : "输入 Secret Access Key"
                      }
                      masked
                      value={draft().secretAccessKey}
                      onChange={(v) => updateField("secretAccessKey", v)}
                    />
                  </View>
                </NativeGroup>

                {/* Group 3: URL & Path */}
                <NativeSectionTitle title="外链与路径" />
                <NativeGroup>
                  <View style={{ paddingHorizontal: 13, paddingVertical: 10, backgroundColor: token("card"), gap: 10 }}>
                    <View style={{ flexDirection: "row", gap: 10 }}>
                      <NativeTextBox
                        label="自定义公开域名 / CDN（可选）"
                        placeholder="https://img.example.com"
                        value={draft().customDomain}
                        onChange={(v) => updateField("customDomain", v)}
                        style={{ flex: 2 }}
                      />
                      <NativeTextBox
                        label="URL 后缀（可选）"
                        placeholder="?imageView2/0"
                        value={draft().urlSuffix}
                        onChange={(v) => updateField("urlSuffix", v)}
                        style={{ flex: 1 }}
                      />
                    </View>
                    <NativeTextBox
                      label="路径模板"
                      hint="变量：{year} {month} {day} {md5} {md5_16} {sha256_16} {uuid} {timestamp} {hash8} {filename} {ext}"
                      value={draft().pathTemplate}
                      onChange={(v) => updateField("pathTemplate", v)}
                    />
                  </View>

                  <NativeGroupRow
                    title="路径预览"
                    style={{ paddingVertical: 8, alignItems: "center" }}
                    trailing={
                      <View
                        style={{
                          paddingHorizontal: 9,
                          paddingVertical: 5,
                          borderRadius: 6,
                          backgroundColor: getPlatformPalette().badgeBg,
                          maxWidth: 420,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            fontFamily: MONO_FONT,
                            color: token("muted-foreground"),
                            numberOfLines: 1,
                          }}
                        >
                          {previewKey()}
                        </Text>
                      </View>
                    }
                  />

                  <View style={{ paddingHorizontal: 13, paddingVertical: 10, backgroundColor: token("card"), gap: 8 }}>
                    <Text style={{ fontSize: 12, fontWeight: "500", color: token("muted-foreground") }}>
                      常用路径格式
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <Each of={PATH_TEMPLATE_PRESETS} key={(p) => p.template}>
                        {(preset) => (
                          <NativeChip
                            compact
                            label={preset().label}
                            active={(draft().pathTemplate || DEFAULT_PATH_TEMPLATE) === preset().template}
                            onPress={() => updateField("pathTemplate", preset().template)}
                          />
                        )}
                      </Each>
                    </View>
                  </View>

                  <View style={{ paddingHorizontal: 13, paddingVertical: 10, backgroundColor: token("card"), gap: 8 }}>
                    <NativeTextBox
                      label="Cache-Control 缓存响应头"
                      placeholder="public, max-age=31536000, immutable（留空则不设置）"
                      value={draft().cacheControl ?? ""}
                      onChange={(v) => updateField("cacheControl", v)}
                    />
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <Each of={CACHE_CONTROL_PRESETS} key={(p) => p.label}>
                        {(preset) => (
                          <NativeChip
                            compact
                            label={preset().label}
                            active={(draft().cacheControl ?? "") === preset().value}
                            onPress={() => updateField("cacheControl", preset().value)}
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                </NativeGroup>

                {/* Bottom secondary actions */}
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginTop: 16,
                  }}
                >
                  <NativeButton
                    variant="standard"
                    icon="plug"
                    label={testing() ? "测试连接中…" : "测试连接"}
                    disabled={testing() || busy()}
                    onPress={() => void handleTestConnection()}
                  />
                  <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                    <NativeButton
                      variant="standard"
                      icon="star"
                      label="保存并设为默认"
                      disabled={busy()}
                      onPress={() => void handleSave(true)}
                    />
                    <NativeButton
                      variant="accent"
                      label="保存"
                      disabled={busy()}
                      onPress={() => void handleSave(false)}
                    />
                  </View>
                </View>
              </Scroll>
            </View>
          </If>
        </View>
      </View>
    </NativePageEnter>
  );
}
