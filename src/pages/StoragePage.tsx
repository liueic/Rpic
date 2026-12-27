import { Scroll, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import {
  DEFAULT_CACHE_CONTROL,
  RpicApi,
  S3_PROVIDER_PRESETS,
  type S3Profile,
  type S3ProfileInput,
  type S3ProviderPreset,
} from "../api/rpicApi";
import { getFluentPalette } from "../theme/platformTheme";
import {
  FLUENT_EASE,
  FluentButton,
  FluentCard,
  FluentInfoBar,
  FluentPageEnter,
  FluentSectionTitle,
  FluentTextBox,
  FluentToggleRow,
} from "../ui/FluentControls";
import { FluentIcon } from "../ui/FluentIcon";

export interface StoragePageProps {
  profiles: () => S3Profile[];
  onRefreshProfiles: () => Promise<void>;
}

const DEFAULT_PATH_TEMPLATE = "{year}/{month}/{day}/{md5}.{ext}";

const PATH_TEMPLATE_PRESETS: { label: string; template: string }[] = [
  { label: "YYYY/MM/DD/MD5（默认）", template: "{year}/{month}/{day}/{md5}.{ext}" },
  { label: "YYYY/MM/MD5短码", template: "{year}/{month}/{md5_16}.{ext}" },
  { label: "YYYY/MM/DD/SHA256(16)", template: "{year}/{month}/{day}/{sha256_16}.{ext}" },
  { label: "YYYY/MM/DD/SHA256(32)", template: "{year}/{month}/{day}/{sha256_32}.{ext}" },
  { label: "YYYY/MM/DD/UUID", template: "{year}/{month}/{day}/{uuid}.{ext}" },
  { label: "YYYY/MM/时间戳+短码", template: "{year}/{month}/{timestamp}_{hash8}.{ext}" },
  { label: "仅 MD5 平铺", template: "{md5}.{ext}" },
];

const CACHE_CONTROL_PRESETS: { label: string; value: string }[] = [
  { label: "1 年强缓存 (推荐)", value: DEFAULT_CACHE_CONTROL },
  { label: "7 天缓存", value: "public, max-age=604800" },
  { label: "不设置", value: "" },
];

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
  const editing = signal(false);
  const draft = signal<S3ProfileInput>(emptyDraft());
  const editingHasSavedSecret = signal(false);
  const busy = signal(false);
  const testing = signal(false);
  const importing = signal(false);
  const feedback = signal<{ kind: "info" | "success" | "error"; message: string } | null>(null);

  function startCreate() {
    draft.set(emptyDraft());
    editingHasSavedSecret.set(false);
    feedback.set(null);
    editing.set(true);
  }

  function startEdit(p: S3Profile) {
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
    editing.set(true);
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
      await RpicApi.saveProfile({ ...d, isDefault: makeDefault || d.isDefault });
      await props.onRefreshProfiles();
      editing.set(false);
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

  async function handleDelete(p: S3Profile) {
    try {
      await RpicApi.deleteProfile(p.id);
      await props.onRefreshProfiles();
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

  return (
    <FluentPageEnter>
      <View style={{ flex: 1, paddingHorizontal: 28, paddingVertical: 20, gap: 14 }}>
        {/* Header */}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ gap: 2, flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 22, fontWeight: "600", color: token("foreground") }}>
              S3 对象存储配置
            </Text>
            <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
              支持任意 S3 / S3 兼容协议自定义 Endpoint、Region、Bucket、Path-Style 与自定义 CDN 域名
            </Text>
          </View>

          <View style={{ flexShrink: 0 }}>
            <If
              when={!editing()}
              else={
                <FluentButton
                  variant="standard"
                  icon="close"
                  label="返回列表"
                  onPress={() => editing.set(false)}
                />
              }
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <FluentButton
                  variant="standard"
                  icon="download"
                  label={importing() ? "导入中…" : "导入 PicList / PicGo"}
                  disabled={importing()}
                  onPress={() => void handleImportPiclist()}
                />
                <FluentButton variant="accent" icon="add" label="新建 S3 配置" onPress={startCreate} />
              </View>
            </If>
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

        {/* Profile List View */}
        <If when={!editing()}>
          <Scroll style={{ flex: 1 }} contentStyle={{ gap: 10, paddingBottom: 16 }}>
            <If
              when={props.profiles().length > 0}
              else={
                <FluentCard
                  style={{
                    minHeight: 240,
                    alignItems: "center",
                    justifyContent: "center",
                    padding: 28,
                    gap: 12,
                  }}
                >
                  <View
                    style={{
                      width: 52,
                      height: 52,
                      borderRadius: 26,
                      backgroundColor: getFluentPalette().badgeBg,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FluentIcon name="cloud" size={24} color={token("primary")} />
                  </View>
                  <Text style={{ fontSize: 15, fontWeight: "600", color: token("foreground") }}>
                    尚未配置 S3 对象存储
                  </Text>
                  <Text
                    style={{
                      fontSize: 12,
                      color: token("muted-foreground"),
                      textAlign: "center",
                      maxWidth: 420,
                    }}
                  >
                    支持 AWS S3、Cloudflare R2、MinIO、阿里云 OSS (S3)、腾讯云 COS (S3)、七牛云或任何自建 S3 兼容服务
                  </Text>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 4 }}>
                    <FluentButton
                      variant="standard"
                      icon="download"
                      label={importing() ? "导入中…" : "导入 PicList / PicGo"}
                      disabled={importing()}
                      onPress={() => void handleImportPiclist()}
                    />
                    <FluentButton
                      variant="accent"
                      icon="add"
                      label="添加第一个 S3 图床"
                      onPress={startCreate}
                    />
                  </View>
                </FluentCard>
              }
            >
              <Each of={props.profiles()} key={(p) => p.id}>
                {(profile) => (
                  <FluentCard
                    style={{
                      padding: 16,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 14,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 14, flex: 1, minWidth: 0 }}>
                      <View
                        style={{
                          width: 40,
                          height: 40,
                          borderRadius: 8,
                          backgroundColor: profile().isDefault
                            ? token("primary")
                            : getFluentPalette().badgeBg,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <FluentIcon
                          name="cloud"
                          size={18}
                          color={
                            profile().isDefault ? token("primary-foreground") : token("primary")
                          }
                        />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                          <Text style={{ fontSize: 14, fontWeight: "600", color: token("foreground") }}>
                            {profile().name}
                          </Text>
                          <If when={profile().isDefault}>
                            <View
                              style={{
                                paddingHorizontal: 7,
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
                                默认
                              </Text>
                            </View>
                          </If>
                          <If when={profile().forcePathStyle}>
                            <View
                              style={{
                                paddingHorizontal: 6,
                                paddingVertical: 1,
                                borderRadius: 4,
                                backgroundColor: getFluentPalette().badgeBg,
                              }}
                            >
                              <Text style={{ fontSize: 10, color: token("muted-foreground") }}>
                                Path-Style
                              </Text>
                            </View>
                          </If>
                        </View>
                        <Text
                          style={{
                            fontSize: 12,
                            color: token("muted-foreground"),
                            numberOfLines: 1,
                          }}
                        >
                          {`Bucket: ${profile().bucket} · Region: ${profile().region} · ${profile().endpoint}`}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            color: token("muted-foreground"),
                            numberOfLines: 1,
                          }}
                        >
                          {`路径模板: ${profile().pathTemplate || DEFAULT_PATH_TEMPLATE}`}
                        </Text>
                        <If when={profile().customDomain.trim().length > 0}>
                          <Text
                            style={{
                              fontSize: 11,
                              color: token("primary"),
                              numberOfLines: 1,
                            }}
                          >
                            {`公开域名: ${profile().customDomain}`}
                          </Text>
                        </If>
                        <If when={(profile().cacheControl ?? "").trim().length > 0}>
                          <Text
                            style={{
                              fontSize: 11,
                              color: token("muted-foreground"),
                              numberOfLines: 1,
                            }}
                          >
                            {`Cache-Control: ${profile().cacheControl}`}
                          </Text>
                        </If>
                      </View>
                    </View>

                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <If when={!profile().isDefault}>
                        <FluentButton
                          variant="standard"
                          icon="star"
                          label="设为默认"
                          onPress={() => void handleSetDefault(profile())}
                        />
                      </If>
                      <FluentButton
                        variant="standard"
                        icon="edit"
                        label="编辑"
                        onPress={() => startEdit(profile())}
                      />
                      <FluentButton
                        variant="subtle"
                        icon="delete"
                        accessibilityLabel="删除配置"
                        onPress={() => void handleDelete(profile())}
                      />
                    </View>
                  </FluentCard>
                )}
              </Each>
            </If>
          </Scroll>
        </If>

        {/* Custom S3 Profile Editor */}
        <If when={editing()}>
          <Scroll style={{ flex: 1 }} contentStyle={{ gap: 12, paddingBottom: 24 }}>
            <FluentSectionTitle title="快速填充模板（所有字段均可自由修改）" />
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <Each of={S3_PROVIDER_PRESETS} key={(p) => p.id}>
                {(preset) => (
                  <Button
                    onPress={() => applyPreset(preset())}
                    style={{
                      height: 28,
                      paddingHorizontal: 10,
                      borderRadius: 4,
                      backgroundColor: getFluentPalette().controlBg,
                      borderWidth: 1,
                      borderColor: getFluentPalette().controlBorder,
                      borderBottomColor: getFluentPalette().controlBevelBottom,
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "pointer",
                      transitionProperty: "background-color, transform",
                      transitionDuration: "120ms",
                      transitionTimingFunction: FLUENT_EASE,
                    }}
                    hoverStyle={{ backgroundColor: getFluentPalette().controlHoverBg }}
                    activeStyle={{ scale: 0.97 }}
                  >
                    <Text style={{ fontSize: 12, color: token("foreground") }}>
                      {preset().label}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>

            <FluentSectionTitle title="连接与凭据" />
            <FluentCard style={{ padding: 16, gap: 12 }}>
              <View style={{ flexDirection: "row", gap: 12 }}>
                <FluentTextBox
                  label="配置名称 *"
                  placeholder="例如：Cloudflare R2 博客图床"
                  value={draft().name}
                  onChange={(v) => updateField("name", v)}
                  style={{ flex: 1 }}
                />
                <FluentTextBox
                  label="Bucket 存储桶 *"
                  placeholder="例如：my-images"
                  value={draft().bucket}
                  onChange={(v) => updateField("bucket", v)}
                  style={{ flex: 1 }}
                />
              </View>

              <View style={{ flexDirection: "row", gap: 12 }}>
                <FluentTextBox
                  label="Endpoint 地址 *"
                  placeholder="https://<account>.r2.cloudflarestorage.com 或 http://127.0.0.1:9000"
                  value={draft().endpoint}
                  onChange={(v) => updateField("endpoint", v)}
                  style={{ flex: 2 }}
                />
                <FluentTextBox
                  label="Region 区域"
                  placeholder="auto / us-east-1"
                  value={draft().region}
                  onChange={(v) => updateField("region", v)}
                  style={{ flex: 1 }}
                />
              </View>

              <View style={{ flexDirection: "row", gap: 12 }}>
                <FluentTextBox
                  label="AccessKey ID *"
                  placeholder="AKIA..."
                  value={draft().accessKeyId}
                  onChange={(v) => updateField("accessKeyId", v)}
                  style={{ flex: 1 }}
                />
                <FluentTextBox
                  label="SecretAccessKey *"
                  placeholder={
                    editingHasSavedSecret()
                      ? "已安全保存在系统密钥库，留空保持不变"
                      : "输入 SecretAccessKey（将加密存入系统密钥库）"
                  }
                  masked
                  value={draft().secretAccessKey}
                  onChange={(v) => updateField("secretAccessKey", v)}
                  style={{ flex: 1 }}
                />
              </View>
            </FluentCard>

            <FluentToggleRow
              icon="globe"
              title="强制使用 Path-Style 访问模式"
              description="开启后使用 endpoint/bucket/key（MinIO、Cloudflare R2、大部分自建 S3 推荐开启）；关闭则使用 bucket.endpoint/key"
              checked={draft().forcePathStyle}
              onChange={(v) => updateField("forcePathStyle", v)}
            />

            <FluentSectionTitle title="访问域名与对象路径模板" />
            <FluentCard style={{ padding: 16, gap: 12 }}>
              <View style={{ flexDirection: "row", gap: 12 }}>
                <FluentTextBox
                  label="自定义公开访问域名 / CDN（可选）"
                  placeholder="https://img.example.com（留空则自动拼接 Endpoint）"
                  value={draft().customDomain}
                  onChange={(v) => updateField("customDomain", v)}
                  style={{ flex: 2 }}
                />
                <FluentTextBox
                  label="自定义 URL 后缀（可选）"
                  placeholder="例如：?imageView2/0 或留空"
                  value={draft().urlSuffix}
                  onChange={(v) => updateField("urlSuffix", v)}
                  style={{ flex: 1 }}
                />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground") }}>
                  常用路径格式预设（默认不保留原文件名）
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <Each of={PATH_TEMPLATE_PRESETS} key={(p) => p.template}>
                    {(preset) => {
                      const active = () => (draft().pathTemplate || DEFAULT_PATH_TEMPLATE) === preset().template;
                      return (
                        <Button
                          selected={active()}
                          onPress={() => updateField("pathTemplate", preset().template)}
                          style={{
                            height: 26,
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
                          activeStyle={{ scale: 0.97 }}
                        >
                          <Text
                            style={{
                              fontSize: 11,
                              fontWeight: active() ? "600" : "400",
                              color: active() ? token("primary-foreground") : token("foreground"),
                            }}
                          >
                            {preset().label}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>

              <FluentTextBox
                label="对象路径模板（支持自定义）"
                hint="可用变量：{year}/{YYYY} {month}/{MM} {day}/{DD} {md5}/{MD5} {md5_16} {sha256} {sha256_32} {sha256_16} {uuid} {timestamp} {hash8} {filename} {ext}"
                value={draft().pathTemplate}
                onChange={(v) => updateField("pathTemplate", v)}
              />

              <View
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                  borderRadius: 4,
                  backgroundColor: getFluentPalette().badgeBg,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <FluentIcon name="link" size={12} color={token("muted-foreground")} />
                <Text style={{ fontSize: 11, color: token("muted-foreground"), numberOfLines: 1 }}>
                  {`路径预览：${previewKey()}`}
                </Text>
              </View>

              <View style={{ gap: 6, marginTop: 4 }}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground") }}>
                  Cache-Control 预设
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <Each of={CACHE_CONTROL_PRESETS} key={(p) => p.label}>
                    {(preset) => {
                      const active = () => (draft().cacheControl ?? "") === preset().value;
                      return (
                        <Button
                          selected={active()}
                          onPress={() => updateField("cacheControl", preset().value)}
                          style={{
                            height: 26,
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
                          activeStyle={{ scale: 0.97 }}
                        >
                          <Text
                            style={{
                              fontSize: 11,
                              fontWeight: active() ? "600" : "400",
                              color: active() ? token("primary-foreground") : token("foreground"),
                            }}
                          >
                            {preset().label}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>

              <FluentTextBox
                label="Cache-Control 缓存响应头"
                placeholder="例如：public, max-age=31536000, immutable（留空则不设置）"
                hint="上传对象时写入 S3 Cache-Control 响应头，控制 CDN 与浏览器缓存策略"
                value={draft().cacheControl ?? ""}
                onChange={(v) => updateField("cacheControl", v)}
              />
            </FluentCard>

            {/* Footer Action Buttons */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                marginTop: 4,
              }}
            >
              <FluentButton
                variant="standard"
                icon="plug"
                label={testing() ? "测试连接中…" : "测试连接"}
                disabled={testing() || busy()}
                onPress={() => void handleTestConnection()}
              />

              <View style={{ flexDirection: "row", gap: 8 }}>
                <FluentButton
                  variant="standard"
                  label="取消"
                  onPress={() => editing.set(false)}
                />
                <FluentButton
                  variant="standard"
                  icon="save"
                  label="保存"
                  disabled={busy()}
                  onPress={() => void handleSave(false)}
                />
                <FluentButton
                  variant="accent"
                  icon="starFill"
                  label="保存并设为默认"
                  disabled={busy()}
                  onPress={() => void handleSave(true)}
                />
              </View>
            </View>
          </Scroll>
        </If>
      </View>
    </FluentPageEnter>
  );
}
