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
  initialProfileId?: () => string;
  initialCreate?: () => boolean;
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
  const requestedId = props.initialProfileId?.() ?? "";
  const target = props.profiles().find((p) => p.id === requestedId);
  // selectedId === "" means "no profile selected"; editing indicates whether the form is shown.
  const selectedId = signal(props.initialCreate?.() ? "" : target ? target.id : (props.profiles()[0]?.id ?? ""));
  const creating = signal(Boolean(props.initialCreate?.()) || props.profiles().length === 0);
  const draftInitial = target ? target : null;
  const draft = signal<S3ProfileInput>(
    draftInitial
      ? {
          id: draftInitial.id,
          name: draftInitial.name,
          endpoint: draftInitial.endpoint,
          region: draftInitial.region,
          bucket: draftInitial.bucket,
          accessKeyId: draftInitial.accessKeyId,
          secretAccessKey: "",
          forcePathStyle: draftInitial.forcePathStyle,
          customDomain: draftInitial.customDomain,
          pathTemplate: draftInitial.pathTemplate || DEFAULT_PATH_TEMPLATE,
          urlSuffix: draftInitial.urlSuffix,
          cacheControl: draftInitial.cacheControl || DEFAULT_CACHE_CONTROL,
          isDefault: draftInitial.isDefault,
        }
      : emptyDraft()
  );
  const editingHasSavedSecret = signal(Boolean(draftInitial?.hasSecret));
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
          backgroundColor: token("background"),
        }}
      >
        {/* Window toolbar row (clear of traffic lights at y=16..30) */}
        <View
          desktop={{ windowDrag: true }}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            paddingLeft: 104,
            paddingRight: 22,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Each of={props.profiles()} key={(p) => p.id}>
              {(pr) => {
                const active = () => !creating() && selectedId() === pr().id;
                return (
                  <NativeChip
                    compact
                    label={pr().name}
                    active={active()}
                    onPress={() => startEdit(pr())}
                  />
                );
              }}
            </Each>
            <NativeButton
              variant="subtle"
              icon="add"
              label="新建配置"
              accessibilityLabel="新建 S3 配置"
              onPress={startCreate}
              style={{ height: 24, paddingHorizontal: 6 }}
            />
          </View>
          <NativeButton
            variant="subtle"
            icon="download"
            label={importing() ? "导入中…" : "导入 PicList"}
            disabled={importing()}
            onPress={() => void handleImportPiclist()}
            style={{ height: 24, paddingHorizontal: 6, flexShrink: 0 }}
          />
        </View>

        <If
          when={isEditingForm()}
          else={
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 28, gap: 10 }}>
              <NativeIcon name="cloud" size={36} color={token("muted-foreground")} />
              <Text style={{ fontSize: 15, fontWeight: "600", color: token("foreground") }}>
                {props.profiles().length > 0 ? "选择上方图床进行编辑，或新建配置" : "尚未添加 S3 图床"}
              </Text>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                支持 AWS S3、Cloudflare R2、MinIO、阿里云 OSS、腾讯云 COS 及任意 S3 兼容存储
              </Text>
              <View style={{ marginTop: 6 }}>
                <NativeButton
                  variant="accent"
                  icon="add"
                  label="新建配置"
                  onPress={startCreate}
                />
              </View>
              <If when={feedback()}>
                {(fb) => (
                  <View style={{ maxWidth: 460, marginTop: 8 }}>
                    <NativeInfoBar kind={fb().kind} message={fb().message} onDismiss={() => feedback.set(null)} />
                  </View>
                )}
              </If>
            </View>
          }
        >
          <View style={{ flex: 1, minHeight: 0 }}>
            {/* Editor header */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                paddingHorizontal: 24,
                paddingTop: 2,
                paddingBottom: 10,
              }}
            >
              <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                <Text style={{ fontSize: 17, fontWeight: "600", color: token("foreground") }}>
                  {creating() ? "新建 S3 配置" : `编辑「${draft().name}」`}
                </Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
                <If when={!creating()}>
                  <NativeButton
                    variant="subtle"
                    icon="star"
                    label="设为默认"
                    disabled={Boolean(selectedProfile()?.isDefault)}
                    onPress={() => {
                      const cur = selectedProfile();
                      if (cur) void handleSetDefault(cur);
                    }}
                    style={{ height: 26 }}
                  />
                </If>
                <NativeButton
                  variant="subtle"
                  icon="plug"
                  label={testing() ? "测试中…" : "测试连接"}
                  disabled={testing() || busy()}
                  onPress={() => void handleTestConnection()}
                  style={{ height: 26 }}
                />
                <NativeButton
                  variant="accent"
                  label={busy() ? "保存中…" : "保存"}
                  disabled={busy()}
                  onPress={() => void handleSave(false)}
                  style={{ height: 26 }}
                />
              </View>
            </View>

            <Scroll style={{ flex: 1 }} contentStyle={{ paddingHorizontal: 24, paddingTop: 2, paddingBottom: 24 }}>
              <If when={feedback()}>
                {(fb) => (
                  <View style={{ marginBottom: 8 }}>
                    <NativeInfoBar kind={fb().kind} message={fb().message} onDismiss={() => feedback.set(null)} />
                  </View>
                )}
              </If>

              {/* macOS form convention: right-aligned labels + left-aligned controls */}
              <NativeSectionTitle title="连接与凭据" />
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 8, marginTop: 2 }}>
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
                <View style={{ paddingHorizontal: 14, paddingVertical: 11, backgroundColor: token("card"), gap: 8 }}>
                  <NativeTextBox
                    label="名称："
                    labelWidth={124}
                    placeholder="例如：博客图床"
                    value={draft().name}
                    onChange={(v) => updateField("name", v)}
                  />
                  <NativeTextBox
                    label="Endpoint："
                    labelWidth={124}
                    placeholder="https://<account>.r2.cloudflarestorage.com"
                    value={draft().endpoint}
                    onChange={(v) => updateField("endpoint", v)}
                  />
                  <View style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}>
                    <NativeTextBox
                      label="Region："
                      labelWidth={124}
                      placeholder="auto / us-east-1"
                      value={draft().region}
                      onChange={(v) => updateField("region", v)}
                      style={{ flex: 1 }}
                    />
                  </View>
                  <NativeTextBox
                    label="存储桶："
                    labelWidth={124}
                    placeholder="Bucket 名称，例如 my-images"
                    value={draft().bucket}
                    onChange={(v) => updateField("bucket", v)}
                  />
                  <NativeTextBox
                    label="Access Key："
                    labelWidth={124}
                    placeholder="Access Key ID"
                    value={draft().accessKeyId}
                    onChange={(v) => updateField("accessKeyId", v)}
                  />
                  <NativeTextBox
                    label="Secret："
                    labelWidth={124}
                    placeholder={editingHasSavedSecret() ? "已保存在系统钥匙串，留空保持不变" : "Secret Access Key"}
                    masked
                    value={draft().secretAccessKey}
                    onChange={(v) => updateField("secretAccessKey", v)}
                  />
                </View>
                <NativeToggleRow
                  title="使用 Path-Style 访问路径"
                  description="使用 endpoint/bucket/key 格式；MinIO、R2 与自建 S3 推荐开启"
                  checked={draft().forcePathStyle}
                  onChange={(v) => updateField("forcePathStyle", v)}
                />
              </NativeGroup>

              <NativeSectionTitle title="外链与路径" />
              <NativeGroup>
                <View style={{ paddingHorizontal: 14, paddingVertical: 11, backgroundColor: token("card"), gap: 8 }}>
                  <NativeTextBox
                    label="自定义域名："
                    labelWidth={124}
                    placeholder="可选，如 https://img.example.com"
                    value={draft().customDomain}
                    onChange={(v) => updateField("customDomain", v)}
                  />
                  <NativeTextBox
                    label="URL 后缀："
                    labelWidth={124}
                    placeholder="可选，如 ?imageView2/0"
                    value={draft().urlSuffix}
                    onChange={(v) => updateField("urlSuffix", v)}
                  />
                  <NativeTextBox
                    label="路径模板："
                    labelWidth={124}
                    hint="变量：{year} {month} {day} {md5} {md5_16} {sha256_16} {uuid} {timestamp} {ext}"
                    value={draft().pathTemplate}
                    onChange={(v) => updateField("pathTemplate", v)}
                  />
                  <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10, paddingTop: 2 }}>
                    <Text style={{ width: 124, fontSize: 13, color: token("foreground"), textAlign: "right" }}>
                      预览：
                    </Text>
                    <Text style={{ flex: 1, fontSize: 11.5, fontFamily: MONO_FONT, color: token("muted-foreground"), marginTop: 1 }}>
                      {previewKey()}
                    </Text>
                  </View>
                </View>
              </NativeGroup>

              <View style={{ marginTop: 10, flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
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

              <NativeSectionTitle title="缓存策略" />
              <NativeGroup>
                <View style={{ paddingHorizontal: 14, paddingVertical: 11, backgroundColor: token("card"), gap: 8 }}>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    <Each of={CACHE_CONTROL_PRESETS} key={(p) => p.label}>
                      {(preset) => (
                        <NativeChip
                          compact
                          label={preset().label}
                          active={draft().cacheControl === preset().value}
                          onPress={() => updateField("cacheControl", preset().value)}
                        />
                      )}
                    </Each>
                  </View>
                  <NativeTextBox
                    label="Cache-Control："
                    labelWidth={124}
                    placeholder="public, max-age=31536000, immutable"
                    value={draft().cacheControl ?? ""}
                    onChange={(v) => updateField("cacheControl", v)}
                  />
                </View>
              </NativeGroup>

              <If when={!creating() && selectedProfile()}>
                <View style={{ marginTop: 12, flexDirection: "row", justifyContent: "flex-end" }}>
                  <NativeButton
                    variant="danger"
                    icon="delete"
                    label="删除此图床配置"
                    onPress={() => {
                      const cur = selectedProfile();
                      if (cur) void confirmDelete(cur);
                    }}
                  />
                </View>
              </If>
            </Scroll>
          </View>
        </If>
      </View>
    </NativePageEnter>
  );
}
