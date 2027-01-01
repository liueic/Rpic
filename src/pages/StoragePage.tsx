import { effect, Scroll, signal, Text, token, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import {
  DEFAULT_CACHE_CONTROL,
  DEFAULT_SEE_BASE_URL,
  defaultGithubConfigInput,
  defaultHttpConfigInput,
  defaultS3ConfigInput,
  defaultSeeConfigInput,
  defaultWebDavConfigInput,
  HTTP_PROVIDER_PRESETS,
  providerLabel,
  RpicApi,
  S3_PROVIDER_PRESETS,
  type GithubConfigInput,
  type HttpConfigInput,
  type HttpMethod,
  type HttpProviderPreset,
  type ProviderKind,
  type S3ConfigInput,
  type S3ProviderPreset,
  type SeeConfigInput,
  type StorageProfile,
  type StorageProfileInput,
  type WebDavConfigInput,
} from "../api/rpicApi";
import {
  NativeButton,
  NativeChip,
  NativeGroup,
  NativeInfoBar,
  NativePageEnter,
  NativeSectionTitle,
  NativeSegmentedControl,
  NativeTextBox,
  NativeToggleRow,
} from "../ui/NativeControls";
import { NativeIcon } from "../ui/NativeIcon";

export interface StoragePageProps {
  profiles: () => StorageProfile[];
  onRefreshProfiles: () => Promise<void>;
  initialProfileId?: () => string;
  initialCreate?: () => boolean;
  /** Incremented by the window host on every open request so a mounted page re-applies the target. */
  requestToken?: () => number;
}

const DEFAULT_PATH_TEMPLATE = "{year}/{month}/{day}/{md5}.{ext}";

const PROVIDER_OPTIONS: { id: ProviderKind; label: string }[] = [
  { id: "s3", label: "S3" },
  { id: "webdav", label: "WebDAV" },
  { id: "github", label: "GitHub" },
  { id: "see", label: "S.EE" },
  { id: "http", label: "HTTP" },
];

const WEBDAV_PRESETS: { label: string; endpoint: string; root: string }[] = [
  { label: "Alist / OpenList", endpoint: "https://your-alist.example.com/dav", root: "/images" },
  { label: "Nextcloud", endpoint: "https://cloud.example.com/remote.php/dav/files/USER", root: "/images" },
  { label: "坚果云", endpoint: "https://dav.jianguoyun.com/dav", root: "/Rpic" },
];

const HTTP_METHOD_OPTIONS: { id: HttpMethod; label: string }[] = [
  { id: "POST", label: "POST" },
  { id: "PUT", label: "PUT" },
];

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

interface KvRow {
  id: number;
  key: string;
  value: string;
}

let nextKvId = 1;

function recordToKvRows(rec?: Record<string, string>): KvRow[] {
  if (!rec) return [];
  return Object.entries(rec).map(([key, value]) => ({ id: nextKvId++, key, value }));
}

function kvRowsToRecord(rows: KvRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const k = row.key.trim();
    if (k) out[k] = row.value;
  }
  return out;
}

function emptyDraft(provider: ProviderKind = "s3"): StorageProfileInput {
  return {
    id: "",
    name: "",
    provider,
    pathTemplate: DEFAULT_PATH_TEMPLATE,
    urlSuffix: "",
    isDefault: false,
    s3: defaultS3ConfigInput(),
    webdav: defaultWebDavConfigInput(),
    github: defaultGithubConfigInput(),
    see: defaultSeeConfigInput(),
    http: defaultHttpConfigInput(),
  };
}

function profileToDraft(p: StorageProfile): StorageProfileInput {
  return {
    id: p.id,
    name: p.name,
    provider: p.provider,
    pathTemplate: p.pathTemplate || DEFAULT_PATH_TEMPLATE,
    urlSuffix: p.urlSuffix,
    isDefault: p.isDefault,
    s3: p.s3
      ? {
          ...p.s3,
          cacheControl: p.s3.cacheControl ?? DEFAULT_CACHE_CONTROL,
          secretAccessKey: "",
        }
      : defaultS3ConfigInput(),
    webdav: p.webdav
      ? {
          ...p.webdav,
          root: p.webdav.root || "/",
          password: "",
        }
      : defaultWebDavConfigInput(),
    github: p.github
      ? {
          ...p.github,
          root: p.github.root || "/",
          token: "",
        }
      : defaultGithubConfigInput(),
    see: p.see
      ? {
          ...p.see,
          baseUrl: p.see.baseUrl || DEFAULT_SEE_BASE_URL,
          apiToken: "",
        }
      : defaultSeeConfigInput(),
    http: p.http
      ? {
          ...p.http,
          headers: { ...(p.http.headers ?? {}) },
          extraFields: { ...(p.http.extraFields ?? {}) },
          authSecret: "",
        }
      : defaultHttpConfigInput(),
  };
}

export function StoragePage(props: StoragePageProps) {
  const requestedId = props.initialProfileId?.() ?? "";
  const target = props.profiles().find((p) => p.id === requestedId);
  const selectedId = signal(
    props.initialCreate?.() ? "" : target ? target.id : (props.profiles()[0]?.id ?? "")
  );
  const creating = signal(Boolean(props.initialCreate?.()) || props.profiles().length === 0);
  const draft = signal<StorageProfileInput>(target ? profileToDraft(target) : emptyDraft("s3"));
  const headerRows = signal<KvRow[]>(recordToKvRows(target?.http?.headers));
  const extraFieldRows = signal<KvRow[]>(recordToKvRows(target?.http?.extraFields));
  const seeDomains = signal<string[]>([]);
  const editingHasSavedSecret = signal(Boolean(target?.hasSecret));
  const busy = signal(false);
  const testing = signal(false);
  const importing = signal(false);
  const feedback = signal<{ kind: "info" | "success" | "error"; message: string } | null>(null);

  // Re-apply deep-link selection requests to an already mounted page instead of remounting the window.
  if (props.requestToken) {
    let lastToken = props.requestToken();
    effect(() => {
      const token = props.requestToken!();
      if (token === lastToken) return;
      lastToken = token;
      const reqId = props.initialProfileId?.() ?? "";
      const reqCreate = Boolean(props.initialCreate?.());
      if (reqCreate) {
        startCreate();
        return;
      }
      const targetProfile = reqId ? props.profiles().find((p) => p.id === reqId) : undefined;
      if (targetProfile) {
        startEdit(targetProfile);
      } else if (props.profiles().length > 0) {
        startEdit(props.profiles()[0]);
      } else {
        startCreate();
      }
    });
  }

  const isEditingForm = () => creating() || selectedId() !== "";
  const currentS3 = (): S3ConfigInput => draft().s3 ?? defaultS3ConfigInput();
  const currentWebDav = (): WebDavConfigInput => draft().webdav ?? defaultWebDavConfigInput();
  const currentGithub = (): GithubConfigInput => draft().github ?? defaultGithubConfigInput();
  const currentSee = (): SeeConfigInput => draft().see ?? defaultSeeConfigInput();
  const currentHttp = (): HttpConfigInput => draft().http ?? defaultHttpConfigInput();

  function startCreate() {
    selectedId.set("");
    draft.set(emptyDraft("s3"));
    headerRows.set([]);
    extraFieldRows.set([]);
    seeDomains.set([]);
    editingHasSavedSecret.set(false);
    feedback.set(null);
    creating.set(true);
  }

  function startEdit(p: StorageProfile) {
    selectedId.set(p.id);
    creating.set(false);
    draft.set(profileToDraft(p));
    headerRows.set(recordToKvRows(p.http?.headers));
    extraFieldRows.set(recordToKvRows(p.http?.extraFields));
    seeDomains.set([]);
    editingHasSavedSecret.set(p.hasSecret);
    feedback.set(null);
  }

  function closeEditor() {
    creating.set(false);
    selectedId.set("");
    feedback.set(null);
  }

  function switchProvider(next: ProviderKind) {
    draft.update((cur) => {
      const nextName =
        next === "see" && !cur.name.trim()
          ? "S.EE"
          : cur.provider === "see" && cur.name === "S.EE" && next !== "see" && creating()
            ? ""
            : cur.name;
      return {
        ...cur,
        provider: next,
        name: nextName,
        s3: cur.s3 ?? defaultS3ConfigInput(),
        webdav: cur.webdav ?? defaultWebDavConfigInput(),
        github: cur.github ?? defaultGithubConfigInput(),
        see: cur.see ?? defaultSeeConfigInput(),
        http: cur.http ?? defaultHttpConfigInput(),
      };
    });
    feedback.set(null);
  }

  function applyS3Preset(preset: S3ProviderPreset) {
    draft.update((cur) => {
      const s3 = cur.s3 ?? defaultS3ConfigInput();
      return {
        ...cur,
        name: cur.name.trim() ? cur.name : preset.label,
        s3: {
          ...s3,
          endpoint: preset.endpointHint,
          region: preset.regionHint,
          forcePathStyle: preset.forcePathStyle,
          customDomain: s3.customDomain.trim() ? s3.customDomain : preset.domainHint,
        },
      };
    });
  }

  function applyHttpPreset(preset: HttpProviderPreset) {
    draft.update((cur) => {
      const http = cur.http ?? defaultHttpConfigInput();
      return {
        ...cur,
        name: cur.name.trim() ? cur.name : preset.label,
        http: {
          ...http,
          endpoint: preset.endpoint,
          method: preset.method,
          fileField: preset.fileField,
          authHeaderName: preset.authHeaderName,
          authHeaderPrefix: preset.authHeaderPrefix,
          responseUrlPath: preset.responseUrlPath,
          responseKeyPath: preset.responseKeyPath,
          responseSuccessPath: preset.responseSuccessPath,
          responseErrorPath: preset.responseErrorPath,
        },
      };
    });
  }

  function updateRootField<K extends keyof StorageProfileInput>(
    key: K,
    val: StorageProfileInput[K]
  ) {
    draft.update((cur) => ({ ...cur, [key]: val }));
  }

  function updateS3Field<K extends keyof S3ConfigInput>(key: K, val: S3ConfigInput[K]) {
    draft.update((cur) => ({
      ...cur,
      s3: { ...(cur.s3 ?? defaultS3ConfigInput()), [key]: val },
    }));
  }

  function updateWebDavField<K extends keyof WebDavConfigInput>(key: K, val: WebDavConfigInput[K]) {
    draft.update((cur) => ({
      ...cur,
      webdav: { ...(cur.webdav ?? defaultWebDavConfigInput()), [key]: val },
    }));
  }

  function updateGithubField<K extends keyof GithubConfigInput>(key: K, val: GithubConfigInput[K]) {
    draft.update((cur) => ({
      ...cur,
      github: { ...(cur.github ?? defaultGithubConfigInput()), [key]: val },
    }));
  }

  function updateSeeField<K extends keyof SeeConfigInput>(key: K, val: SeeConfigInput[K]) {
    draft.update((cur) => ({
      ...cur,
      see: { ...(cur.see ?? defaultSeeConfigInput()), [key]: val },
    }));
  }

  function updateHttpField<K extends keyof HttpConfigInput>(key: K, val: HttpConfigInput[K]) {
    draft.update((cur) => ({
      ...cur,
      http: { ...(cur.http ?? defaultHttpConfigInput()), [key]: val },
    }));
  }

  function buildPayload(makeDefault = false): StorageProfileInput {
    const d = draft();
    return {
      ...d,
      isDefault: makeDefault || d.isDefault,
      s3: d.provider === "s3" ? (d.s3 ?? defaultS3ConfigInput()) : undefined,
      webdav: d.provider === "webdav" ? (d.webdav ?? defaultWebDavConfigInput()) : undefined,
      github: d.provider === "github" ? (d.github ?? defaultGithubConfigInput()) : undefined,
      see: d.provider === "see" ? (d.see ?? defaultSeeConfigInput()) : undefined,
      http:
        d.provider === "http"
          ? {
              ...(d.http ?? defaultHttpConfigInput()),
              headers: kvRowsToRecord(headerRows()),
              extraFields: kvRowsToRecord(extraFieldRows()),
            }
          : undefined,
    };
  }

  async function handleSave(makeDefault: boolean) {
    const d = buildPayload(makeDefault);
    if (!d.name.trim()) {
      feedback.set({ kind: "error", message: "请填写配置名称（例如：我的 R2 / NodeImage）" });
      return;
    }

    if (d.provider === "s3") {
      const s3 = d.s3!;
      if (!s3.endpoint.trim() || !s3.bucket.trim() || !s3.accessKeyId.trim()) {
        feedback.set({ kind: "error", message: "Endpoint、Bucket 和 AccessKey ID 为必填项" });
        return;
      }
      if (!s3.secretAccessKey.trim() && !editingHasSavedSecret()) {
        feedback.set({ kind: "error", message: "请填写 SecretAccessKey" });
        return;
      }
    } else if (d.provider === "webdav") {
      const dav = d.webdav!;
      if (!dav.endpoint.trim()) {
        feedback.set({ kind: "error", message: "请填写 WebDAV Endpoint URL" });
        return;
      }
      if (!/^https?:\/\//i.test(dav.endpoint.trim())) {
        feedback.set({ kind: "error", message: "WebDAV Endpoint 必须以 http:// 或 https:// 开头" });
        return;
      }
      if (dav.useBearerToken && !dav.password.trim() && !editingHasSavedSecret()) {
        feedback.set({ kind: "error", message: "已启用 Bearer Token，请填写 Token" });
        return;
      }
      if (!dav.useBearerToken && dav.username.trim() && !dav.password && !editingHasSavedSecret()) {
        feedback.set({ kind: "error", message: "已填写用户名，请同时填写密码" });
        return;
      }
    } else if (d.provider === "github") {
      const gh = d.github!;
      if (!gh.owner.trim() || !gh.repo.trim()) {
        feedback.set({ kind: "error", message: "GitHub Owner 和仓库名为必填项" });
        return;
      }
      if (!gh.token.trim() && !editingHasSavedSecret()) {
        feedback.set({ kind: "error", message: "请填写 GitHub Personal Access Token" });
        return;
      }
    } else if (d.provider === "see") {
      const see = d.see!;
      if (!see.apiToken.trim() && !editingHasSavedSecret()) {
        feedback.set({ kind: "error", message: "请填写 S.EE API Token" });
        return;
      }
      if (see.baseUrl.trim() && !/^https?:\/\//i.test(see.baseUrl.trim())) {
        feedback.set({ kind: "error", message: "S.EE API 地址必须以 http:// 或 https:// 开头" });
        return;
      }
    } else {
      const http = d.http!;
      if (!http.endpoint.trim()) {
        feedback.set({ kind: "error", message: "请填写上传接口 URL" });
        return;
      }
      if (!/^https?:\/\//i.test(http.endpoint.trim())) {
        feedback.set({ kind: "error", message: "上传接口 URL 必须以 http:// 或 https:// 开头" });
        return;
      }
      if (!http.fileField.trim()) {
        feedback.set({ kind: "error", message: "请填写 multipart 文件字段名（例如 image 或 file）" });
        return;
      }
      if (http.authHeaderName.trim() && !http.authSecret.trim() && !editingHasSavedSecret()) {
        feedback.set({
          kind: "error",
          message: `已设置鉴权 Header「${http.authHeaderName.trim()}」，请填写 API Key / Token`,
        });
        return;
      }
    }

    busy.set(true);
    try {
      const saved = await RpicApi.saveProfile(d);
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
        message: `已保存 ${providerLabel(d.provider)} 配置「${d.name}」（密钥已加密存入系统凭据库）`,
      });
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    } finally {
      busy.set(false);
    }
  }

  async function handleTestConnection() {
    testing.set(true);
    feedback.set({
      kind: "info",
      message:
        draft().provider === "see"
          ? "正在通过只读域名接口校验 S.EE API Token…"
          : draft().provider === "github"
            ? "正在向目标 GitHub 仓库写入并删除探测文件…"
            : "正在向目标存储写入并清理探测文件…",
    });
    try {
      const msg = await RpicApi.testProfile(buildPayload(false));
      let displayMsg = msg;
      if (draft().provider === "see") {
        const match = msg.match(/可用域名：([^（(]+)/);
        if (match) {
          const domains = match[1]
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          if (domains.length > 0) {
            seeDomains.set(domains);
            if (!currentSee().domain.trim()) {
              updateSeeField("domain", domains[0]);
              displayMsg = `${msg} · 已自动填入「${domains[0]}」`;
            }
          }
        }
      }
      feedback.set({ kind: "success", message: displayMsg });
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    } finally {
      testing.set(false);
    }
  }

  async function handleSetDefault(p: StorageProfile) {
    try {
      await RpicApi.setDefaultProfile(p.id);
      await props.onRefreshProfiles();
      feedback.set({ kind: "success", message: `已将「${p.name}」设为默认上传图床` });
    } catch (err) {
      feedback.set({ kind: "error", message: String(err) });
    }
  }

  async function confirmDelete(p: StorageProfile) {
    try {
      const res = await AlertDialog.show({
        title: `删除图床配置「${p.name}」？`,
        description: "仅移除本地配置与已保存的凭据，不会删除远端图床中的图片。",
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "delete", label: "删除", role: "destructive" },
        ],
      });
      if (res.action !== "delete") return;
    } catch {
      // Fallback to direct delete when native dialog is unavailable.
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
        filters: [{ name: "PicList / PicGo 配置 (JSON)", extensions: ["json"] }],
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
          message: `已成功从 PicList / PicGo 导入 ${imported.length} 个配置：${names}`,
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

  const selectedProfile = (): StorageProfile | undefined =>
    props.profiles().find((p) => p.id === selectedId());

  const curlPreview = () => {
    const h = currentHttp();
    const method = h.method || "POST";
    const endpoint = h.endpoint.trim() || "https://api.example.com/api/upload";
    const authHeader = h.authHeaderName.trim();
    const parts = [`curl -X ${method} "${endpoint}"`];
    if (authHeader) {
      parts.push(`-H "${authHeader}: ${h.authHeaderPrefix}<Key>"`);
    }
    for (const row of headerRows()) {
      if (row.key.trim()) parts.push(`-H "${row.key.trim()}: ${row.value}"`);
    }
    for (const row of extraFieldRows()) {
      if (row.key.trim()) parts.push(`-F "${row.key.trim()}=${row.value}"`);
    }
    parts.push(`-F "${h.fileField.trim() || "image"}=@/path/to/image.webp"`);
    return parts.join(" \\\n  ");
  };

  function addKvRow(target: typeof headerRows) {
    target.update((prev) => [...prev, { id: nextKvId++, key: "", value: "" }]);
  }

  function updateKvRow(
    target: typeof headerRows,
    id: number,
    patch: Partial<Pick<KvRow, "key" | "value">>
  ) {
    target.update((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }

  function removeKvRow(target: typeof headerRows, id: number) {
    target.update((prev) => prev.filter((r) => r.id !== id));
  }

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
          <View
            style={{
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              flexWrap: "wrap",
            }}
          >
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
              accessibilityLabel="新建图床配置"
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
            <View
              style={{
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                padding: 28,
                gap: 10,
              }}
            >
              <NativeIcon name="cloud" size={36} color={token("muted-foreground")} />
              <Text style={{ fontSize: 15, fontWeight: "600", color: token("foreground") }}>
                {props.profiles().length > 0
                  ? "选择上方图床进行编辑，或新建配置"
                  : "尚未添加图床配置"}
              </Text>
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                支持 S3 兼容对象存储（R2 / AWS / MinIO / OSS / COS）、S.EE 官方 API 与通用 HTTP POST 接口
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
                  {creating()
                    ? `新建 ${providerLabel(draft().provider)} 配置`
                    : `编辑「${draft().name}」`}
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
                <If when={draft().provider !== "http"}>
                  <NativeButton
                    variant="subtle"
                    icon="plug"
                    label={testing() ? "测试中…" : "测试连接"}
                    disabled={testing() || busy()}
                    onPress={() => void handleTestConnection()}
                    style={{ height: 26 }}
                  />
                </If>
                <NativeButton
                  variant="accent"
                  label={busy() ? "保存中…" : "保存"}
                  disabled={busy()}
                  onPress={() => void handleSave(false)}
                  style={{ height: 26 }}
                />
              </View>
            </View>

            <Scroll
              style={{ flex: 1 }}
              contentStyle={{ paddingHorizontal: 24, paddingTop: 2, paddingBottom: 24 }}
            >
              <If when={feedback()}>
                {(fb) => (
                  <View style={{ marginBottom: 8 }}>
                    <NativeInfoBar
                      kind={fb().kind}
                      message={fb().message}
                      onDismiss={() => feedback.set(null)}
                    />
                  </View>
                )}
              </If>

              {/* Provider selector */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  marginBottom: 10,
                }}
              >
                <Text style={{ fontSize: 12.5, color: token("muted-foreground") }}>
                  图床提供方式
                </Text>
                <NativeSegmentedControl
                  options={PROVIDER_OPTIONS}
                  value={draft().provider}
                  segmentWidth={74}
                  onChange={switchProvider}
                />
              </View>

              {/* ---- S3 Provider Form ---- */}
              <If when={draft().provider === "s3"}>
                <View>
                  <NativeSectionTitle title="连接与凭据" />
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 8, marginTop: 2 }}>
                    <Each of={S3_PROVIDER_PRESETS} key={(p) => p.id}>
                      {(preset) => (
                        <NativeChip
                          compact
                          label={preset().label}
                          active={
                            currentS3().endpoint === preset().endpointHint &&
                            currentS3().region === preset().regionHint
                          }
                          onPress={() => applyS3Preset(preset())}
                        />
                      )}
                    </Each>
                  </View>

                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <NativeTextBox
                        label="名称："
                        labelWidth={124}
                        placeholder="例如：博客图床"
                        value={draft().name}
                        onChange={(v) => updateRootField("name", v)}
                      />
                      <NativeTextBox
                        label="Endpoint："
                        labelWidth={124}
                        placeholder="https://<account>.r2.cloudflarestorage.com"
                        value={currentS3().endpoint}
                        onChange={(v) => updateS3Field("endpoint", v)}
                      />
                      <NativeTextBox
                        label="Region："
                        labelWidth={124}
                        placeholder="auto / us-east-1"
                        value={currentS3().region}
                        onChange={(v) => updateS3Field("region", v)}
                      />
                      <NativeTextBox
                        label="存储桶："
                        labelWidth={124}
                        placeholder="Bucket 名称，例如 my-images"
                        value={currentS3().bucket}
                        onChange={(v) => updateS3Field("bucket", v)}
                      />
                      <NativeTextBox
                        label="Access Key："
                        labelWidth={124}
                        placeholder="Access Key ID"
                        value={currentS3().accessKeyId}
                        onChange={(v) => updateS3Field("accessKeyId", v)}
                      />
                      <NativeTextBox
                        label="Secret："
                        labelWidth={124}
                        placeholder={
                          editingHasSavedSecret()
                            ? "已保存在系统钥匙串，留空保持不变"
                            : "Secret Access Key"
                        }
                        masked
                        value={currentS3().secretAccessKey}
                        onChange={(v) => updateS3Field("secretAccessKey", v)}
                      />
                    </View>
                    <NativeToggleRow
                      title="使用 Path-Style 访问路径"
                      description="使用 endpoint/bucket/key 格式；MinIO、R2 与自建 S3 推荐开启"
                      checked={currentS3().forcePathStyle}
                      onChange={(v) => updateS3Field("forcePathStyle", v)}
                    />
                  </NativeGroup>

                  <NativeSectionTitle title="外链与路径" />
                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <NativeTextBox
                        label="自定义域名："
                        labelWidth={124}
                        placeholder="可选，如 https://img.example.com"
                        value={currentS3().customDomain}
                        onChange={(v) => updateS3Field("customDomain", v)}
                      />
                      <NativeTextBox
                        label="URL 后缀："
                        labelWidth={124}
                        placeholder="可选，如 ?imageView2/0"
                        value={draft().urlSuffix}
                        onChange={(v) => updateRootField("urlSuffix", v)}
                      />
                      <NativeTextBox
                        label="路径模板："
                        labelWidth={124}
                        hint="变量：{year} {month} {day} {md5} {md5_16} {sha256_16} {uuid} {timestamp} {ext}"
                        value={draft().pathTemplate}
                        onChange={(v) => updateRootField("pathTemplate", v)}
                      />
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "flex-start",
                          gap: 10,
                          paddingTop: 2,
                        }}
                      >
                        <Text
                          style={{
                            width: 124,
                            fontSize: 13,
                            color: token("foreground"),
                            textAlign: "right",
                          }}
                        >
                          预览：
                        </Text>
                        <Text
                          style={{
                            flex: 1,
                            fontSize: 11.5,
                            fontFamily: MONO_FONT,
                            color: token("muted-foreground"),
                            marginTop: 1,
                          }}
                        >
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
                          active={
                            (draft().pathTemplate || DEFAULT_PATH_TEMPLATE) === preset().template
                          }
                          onPress={() => updateRootField("pathTemplate", preset().template)}
                        />
                      )}
                    </Each>
                  </View>

                  <NativeSectionTitle title="缓存策略" />
                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        <Each of={CACHE_CONTROL_PRESETS} key={(p) => p.label}>
                          {(preset) => (
                            <NativeChip
                              compact
                              label={preset().label}
                              active={currentS3().cacheControl === preset().value}
                              onPress={() => updateS3Field("cacheControl", preset().value)}
                            />
                          )}
                        </Each>
                      </View>
                      <NativeTextBox
                        label="Cache-Control："
                        labelWidth={124}
                        placeholder="public, max-age=31536000, immutable"
                        value={currentS3().cacheControl ?? ""}
                        onChange={(v) => updateS3Field("cacheControl", v)}
                      />
                    </View>
                  </NativeGroup>
                </View>
              </If>

              {/* ---- WebDAV Provider Form (OpenDAL) ---- */}
              <If when={draft().provider === "webdav"}>
                <View>
                  <NativeSectionTitle title="WebDAV 连接与凭据" />
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 8, marginTop: 2 }}>
                    <Each of={WEBDAV_PRESETS} key={(p) => p.label}>
                      {(preset) => (
                        <NativeChip
                          compact
                          label={preset().label}
                          active={currentWebDav().endpoint === preset().endpoint}
                          onPress={() =>
                            draft.update((cur) => ({
                              ...cur,
                              name: cur.name.trim() ? cur.name : preset().label,
                              webdav: {
                                ...(cur.webdav ?? defaultWebDavConfigInput()),
                                endpoint: preset().endpoint,
                                root: preset().root,
                              },
                            }))
                          }
                        />
                      )}
                    </Each>
                  </View>

                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <NativeTextBox
                        label="名称："
                        labelWidth={124}
                        placeholder="例如：我的 Alist / NAS"
                        value={draft().name}
                        onChange={(v) => updateRootField("name", v)}
                      />
                      <NativeTextBox
                        label="Endpoint："
                        labelWidth={124}
                        placeholder="https://dav.example.com/dav"
                        value={currentWebDav().endpoint}
                        onChange={(v) => updateWebDavField("endpoint", v)}
                      />
                      <NativeTextBox
                        label="根目录："
                        labelWidth={124}
                        placeholder="/images"
                        value={currentWebDav().root}
                        onChange={(v) => updateWebDavField("root", v)}
                      />
                      <If when={!currentWebDav().useBearerToken}>
                        <NativeTextBox
                          label="用户名："
                          labelWidth={124}
                          placeholder="留空则尝试匿名访问"
                          value={currentWebDav().username}
                          onChange={(v) => updateWebDavField("username", v)}
                        />
                      </If>
                      <NativeTextBox
                        label={currentWebDav().useBearerToken ? "Token：" : "密码："}
                        labelWidth={124}
                        placeholder={
                          editingHasSavedSecret()
                            ? "已保存在系统钥匙串，留空保持不变"
                            : currentWebDav().useBearerToken
                              ? "Bearer Token"
                              : "WebDAV 密码 / 应用密码"
                        }
                        masked
                        value={currentWebDav().password}
                        onChange={(v) => updateWebDavField("password", v)}
                      />
                    </View>
                    <NativeToggleRow
                      title="使用 Bearer Token 认证"
                      description="开启后发送 Authorization: Bearer <Token>，替代 Basic Auth"
                      checked={currentWebDav().useBearerToken}
                      onChange={(v) => updateWebDavField("useBearerToken", v)}
                    />
                  </NativeGroup>

                  <NativeSectionTitle title="外链与路径" />
                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <NativeTextBox
                        label="公开访问前缀："
                        labelWidth={124}
                        placeholder="可选，如 https://cdn.example.com/images"
                        hint="留空则直接使用 Endpoint + 根目录 + 对象路径"
                        value={currentWebDav().publicBaseUrl}
                        onChange={(v) => updateWebDavField("publicBaseUrl", v)}
                      />
                      <NativeTextBox
                        label="URL 后缀："
                        labelWidth={124}
                        placeholder="可选，拼接到返回链接末尾"
                        value={draft().urlSuffix}
                        onChange={(v) => updateRootField("urlSuffix", v)}
                      />
                      <NativeTextBox
                        label="路径模板："
                        labelWidth={124}
                        hint="变量：{year} {month} {day} {md5} {md5_16} {sha256_16} {uuid} {timestamp} {ext}"
                        value={draft().pathTemplate}
                        onChange={(v) => updateRootField("pathTemplate", v)}
                      />
                    </View>
                  </NativeGroup>

                  <View style={{ marginTop: 10, flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    <Each of={PATH_TEMPLATE_PRESETS} key={(p) => p.template}>
                      {(preset) => (
                        <NativeChip
                          compact
                          label={preset().label}
                          active={
                            (draft().pathTemplate || DEFAULT_PATH_TEMPLATE) === preset().template
                          }
                          onPress={() => updateRootField("pathTemplate", preset().template)}
                        />
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              {/* ---- GitHub Provider Form (OpenDAL) ---- */}
              <If when={draft().provider === "github"}>
                <View>
                  <NativeSectionTitle title="GitHub 仓库与凭据" />
                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <NativeTextBox
                        label="名称："
                        labelWidth={124}
                        placeholder="例如：GitHub 图床"
                        value={draft().name}
                        onChange={(v) => updateRootField("name", v)}
                      />
                      <NativeTextBox
                        label="Owner："
                        labelWidth={124}
                        placeholder="用户名或组织名，例如 liueic"
                        value={currentGithub().owner}
                        onChange={(v) => updateGithubField("owner", v)}
                      />
                      <NativeTextBox
                        label="仓库名："
                        labelWidth={124}
                        placeholder="例如 images"
                        value={currentGithub().repo}
                        onChange={(v) => updateGithubField("repo", v)}
                      />
                      <NativeTextBox
                        label="目录路径："
                        labelWidth={124}
                        placeholder="/images（默认仓库根目录）"
                        hint="OpenDAL 0.53 使用仓库默认分支，PAT 需授予 Contents: Read and write 权限"
                        value={currentGithub().root}
                        onChange={(v) => updateGithubField("root", v)}
                      />
                      <NativeTextBox
                        label="Access Token："
                        labelWidth={124}
                        placeholder={
                          editingHasSavedSecret()
                            ? "已保存在系统钥匙串，留空保持不变"
                            : "github_pat_... 或 ghp_..."
                        }
                        masked
                        value={currentGithub().token}
                        onChange={(v) => updateGithubField("token", v)}
                      />
                    </View>
                  </NativeGroup>

                  <NativeSectionTitle title="外链与路径" />
                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        <NativeChip
                          compact
                          label="raw.githubusercontent"
                          active={!currentGithub().customDomain.trim()}
                          onPress={() => updateGithubField("customDomain", "")}
                        />
                        <NativeChip
                          compact
                          label="jsDelivr CDN"
                          active={currentGithub().customDomain.includes("cdn.jsdelivr.net")}
                          onPress={() => {
                            const owner = currentGithub().owner.trim() || "owner";
                            const repo = currentGithub().repo.trim() || "repo";
                            const root = currentGithub().root.trim().replace(/^\/+|\/+$/g, "");
                            const base = root
                              ? `https://cdn.jsdelivr.net/gh/${owner}/${repo}@main/${root}`
                              : `https://cdn.jsdelivr.net/gh/${owner}/${repo}@main`;
                            updateGithubField("customDomain", base);
                          }}
                        />
                      </View>
                      <NativeTextBox
                        label="自定义域名："
                        labelWidth={124}
                        placeholder="可选，如 https://cdn.jsdelivr.net/gh/owner/repo@main/images"
                        hint="留空默认使用 raw.githubusercontent.com/<owner>/<repo>/HEAD/<path>"
                        value={currentGithub().customDomain}
                        onChange={(v) => updateGithubField("customDomain", v)}
                      />
                      <NativeTextBox
                        label="URL 后缀："
                        labelWidth={124}
                        placeholder="可选，拼接到返回链接末尾"
                        value={draft().urlSuffix}
                        onChange={(v) => updateRootField("urlSuffix", v)}
                      />
                      <NativeTextBox
                        label="路径模板："
                        labelWidth={124}
                        hint="变量：{year} {month} {day} {md5} {md5_16} {sha256_16} {uuid} {timestamp} {ext}"
                        value={draft().pathTemplate}
                        onChange={(v) => updateRootField("pathTemplate", v)}
                      />
                    </View>
                  </NativeGroup>

                  <View style={{ marginTop: 10, flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    <Each of={PATH_TEMPLATE_PRESETS} key={(p) => p.template}>
                      {(preset) => (
                        <NativeChip
                          compact
                          label={preset().label}
                          active={
                            (draft().pathTemplate || DEFAULT_PATH_TEMPLATE) === preset().template
                          }
                          onPress={() => updateRootField("pathTemplate", preset().template)}
                        />
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              {/* ---- S.EE Provider Form ---- */}
              <If when={draft().provider === "see"}>
                <View>
                  <NativeSectionTitle title="S.EE API 凭据" />
                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <NativeTextBox
                        label="名称："
                        labelWidth={124}
                        placeholder="例如：S.EE 图床"
                        value={draft().name}
                        onChange={(v) => updateRootField("name", v)}
                      />
                      <NativeTextBox
                        label="API Token："
                        labelWidth={124}
                        placeholder={
                          editingHasSavedSecret()
                            ? "已保存在系统钥匙串，留空保持不变"
                            : "在 s.ee 控制台生成的 API Token"
                        }
                        masked
                        value={currentSee().apiToken}
                        onChange={(v) => updateSeeField("apiToken", v)}
                      />
                      <NativeTextBox
                        label="分享域名："
                        labelWidth={124}
                        placeholder="可选，如 s.ee 或 i.see.you"
                        hint="留空使用账号默认域名；点击右上角「测试连接」可零配额校验 Token 并自动列出/回填可用域名"
                        value={currentSee().domain}
                        onChange={(v) => updateSeeField("domain", v)}
                      />
                      <If when={seeDomains().length > 0}>
                        <View
                          style={{
                            flexDirection: "row",
                            flexWrap: "wrap",
                            gap: 6,
                            paddingLeft: 134,
                            paddingTop: 2,
                          }}
                        >
                          <Each of={seeDomains()} key={(d) => d}>
                            {(domain) => (
                              <NativeChip
                                compact
                                label={domain()}
                                active={currentSee().domain.trim() === domain()}
                                onPress={() => updateSeeField("domain", domain())}
                              />
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>
                    <NativeToggleRow
                      title="默认设为私有上传"
                      description="上传时携带 is_private=1 参数"
                      checked={currentSee().isPrivate}
                      onChange={(v) => updateSeeField("isPrivate", v)}
                    />
                  </NativeGroup>

                  <NativeSectionTitle title="高级选项" />
                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <NativeTextBox
                        label="API 地址："
                        labelWidth={124}
                        placeholder={DEFAULT_SEE_BASE_URL}
                        value={currentSee().baseUrl}
                        onChange={(v) => updateSeeField("baseUrl", v)}
                      />
                      <NativeTextBox
                        label="URL 后缀："
                        labelWidth={124}
                        placeholder="可选，拼接到返回链接末尾"
                        value={draft().urlSuffix}
                        onChange={(v) => updateRootField("urlSuffix", v)}
                      />
                    </View>
                  </NativeGroup>
                </View>
              </If>

              {/* ---- HTTP POST Provider Form ---- */}
              <If when={draft().provider === "http"}>
                <View>
                  <NativeSectionTitle title="接口与鉴权" />
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      gap: 6,
                      marginBottom: 8,
                      marginTop: 2,
                    }}
                  >
                    <Each of={HTTP_PROVIDER_PRESETS} key={(p) => p.id}>
                      {(preset) => (
                        <NativeChip
                          compact
                          label={preset().label}
                          active={
                            preset().endpoint !== "" &&
                            currentHttp().endpoint === preset().endpoint
                          }
                          onPress={() => applyHttpPreset(preset())}
                        />
                      )}
                    </Each>
                  </View>

                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <NativeTextBox
                        label="名称："
                        labelWidth={124}
                        placeholder="例如：NodeImage"
                        value={draft().name}
                        onChange={(v) => updateRootField("name", v)}
                      />
                      <NativeTextBox
                        label="上传 URL："
                        labelWidth={124}
                        placeholder="https://api.nodeimage.com/api/upload"
                        value={currentHttp().endpoint}
                        onChange={(v) => updateHttpField("endpoint", v)}
                      />
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                        <Text
                          style={{
                            width: 124,
                            fontSize: 13,
                            color: token("foreground"),
                            textAlign: "right",
                          }}
                        >
                          请求方式：
                        </Text>
                        <NativeSegmentedControl
                          options={HTTP_METHOD_OPTIONS}
                          value={currentHttp().method || "POST"}
                          onChange={(m) => updateHttpField("method", m)}
                        />
                      </View>
                      <NativeTextBox
                        label="文件字段名："
                        labelWidth={124}
                        placeholder="image / file / smfile"
                        hint="对应 curl -F '<字段名>=@image.jpg'"
                        value={currentHttp().fileField}
                        onChange={(v) => updateHttpField("fileField", v)}
                      />
                      <NativeTextBox
                        label="鉴权 Header："
                        labelWidth={124}
                        placeholder="X-API-Key 或 Authorization（可留空）"
                        value={currentHttp().authHeaderName}
                        onChange={(v) => updateHttpField("authHeaderName", v)}
                      />
                      <NativeTextBox
                        label="Header 前缀："
                        labelWidth={124}
                        placeholder="可选，如 Bearer （注意末尾空格）"
                        value={currentHttp().authHeaderPrefix}
                        onChange={(v) => updateHttpField("authHeaderPrefix", v)}
                      />
                      <NativeTextBox
                        label="API Key："
                        labelWidth={124}
                        placeholder={
                          editingHasSavedSecret()
                            ? "已保存在系统钥匙串，留空保持不变"
                            : "输入 API Key 或 Token"
                        }
                        masked
                        value={currentHttp().authSecret}
                        onChange={(v) => updateHttpField("authSecret", v)}
                      />
                    </View>
                  </NativeGroup>

                  <NativeSectionTitle title="响应 JSON 解析" />
                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <NativeTextBox
                        label="URL 路径："
                        labelWidth={124}
                        placeholder="如 links.direct / data.url"
                        hint="点分路径（支持数组索引如 data.0.url）；留空则接受纯文本 URL 响应"
                        value={currentHttp().responseUrlPath}
                        onChange={(v) => updateHttpField("responseUrlPath", v)}
                      />
                      <NativeTextBox
                        label="远端 ID 路径："
                        labelWidth={124}
                        placeholder="可选，如 image_id / filename"
                        value={currentHttp().responseKeyPath}
                        onChange={(v) => updateHttpField("responseKeyPath", v)}
                      />
                      <NativeTextBox
                        label="成功标志路径："
                        labelWidth={124}
                        placeholder="可选，如 success"
                        value={currentHttp().responseSuccessPath}
                        onChange={(v) => updateHttpField("responseSuccessPath", v)}
                      />
                      <NativeTextBox
                        label="错误消息路径："
                        labelWidth={124}
                        placeholder="可选，如 message"
                        value={currentHttp().responseErrorPath}
                        onChange={(v) => updateHttpField("responseErrorPath", v)}
                      />
                      <NativeTextBox
                        label="URL 后缀："
                        labelWidth={124}
                        placeholder="可选，拼接到返回链接末尾"
                        value={draft().urlSuffix}
                        onChange={(v) => updateRootField("urlSuffix", v)}
                      />
                    </View>
                  </NativeGroup>

                  <NativeSectionTitle title="自定义请求头与表单字段（可选）" />
                  <NativeGroup>
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 11,
                        backgroundColor: token("card"),
                        gap: 8,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                          额外请求头（值中可用 {"{secret}"} 引用上方密钥）
                        </Text>
                        <NativeButton
                          variant="subtle"
                          icon="add"
                          label="添加请求头"
                          onPress={() => addKvRow(headerRows)}
                          style={{ height: 22, paddingHorizontal: 6 }}
                        />
                      </View>
                      <Each of={headerRows()} key={(r) => r.id}>
                        {(row) => (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <NativeTextBox
                              placeholder="Header 名称"
                              value={row().key}
                              onChange={(v) => updateKvRow(headerRows, row().id, { key: v })}
                              style={{ flex: 1 }}
                            />
                            <NativeTextBox
                              placeholder="Header 值"
                              value={row().value}
                              onChange={(v) => updateKvRow(headerRows, row().id, { value: v })}
                              style={{ flex: 1.4 }}
                            />
                            <NativeButton
                              variant="subtle"
                              icon="close"
                              accessibilityLabel="移除请求头"
                              onPress={() => removeKvRow(headerRows, row().id)}
                            />
                          </View>
                        )}
                      </Each>

                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          paddingTop: 4,
                        }}
                      >
                        <Text style={{ fontSize: 12, color: token("muted-foreground") }}>
                          额外 multipart 表单字段
                        </Text>
                        <NativeButton
                          variant="subtle"
                          icon="add"
                          label="添加字段"
                          onPress={() => addKvRow(extraFieldRows)}
                          style={{ height: 22, paddingHorizontal: 6 }}
                        />
                      </View>
                      <Each of={extraFieldRows()} key={(r) => r.id}>
                        {(row) => (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <NativeTextBox
                              placeholder="字段名"
                              value={row().key}
                              onChange={(v) => updateKvRow(extraFieldRows, row().id, { key: v })}
                              style={{ flex: 1 }}
                            />
                            <NativeTextBox
                              placeholder="字段值"
                              value={row().value}
                              onChange={(v) => updateKvRow(extraFieldRows, row().id, { value: v })}
                              style={{ flex: 1.4 }}
                            />
                            <NativeButton
                              variant="subtle"
                              icon="close"
                              accessibilityLabel="移除字段"
                              onPress={() => removeKvRow(extraFieldRows, row().id)}
                            />
                          </View>
                        )}
                      </Each>

                      <View style={{ paddingTop: 6, gap: 4 }}>
                        <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
                          等效请求预览（保存后直接上传一张图片即可验证，避免发送无用探测请求）：
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            fontFamily: MONO_FONT,
                            color: token("muted-foreground"),
                          }}
                        >
                          {curlPreview()}
                        </Text>
                      </View>
                    </View>
                  </NativeGroup>
                </View>
              </If>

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
