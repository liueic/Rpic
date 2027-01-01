import { platform } from "nsh";
import { RpicEngine } from "rpic-native";

export type TargetFormat = "original" | "webp" | "avif" | "jpeg" | "png";
export type HdrMode = "preserve" | "passthrough" | "sdr";
export type HdrChroma = "yuv420" | "yuv444";
export type LinkFormat = "markdown" | "url" | "html" | "ubb" | "custom";
export type WatermarkPosition =
  | "bottomRight"
  | "bottomLeft"
  | "topRight"
  | "topLeft"
  | "center"
  | "tile";

export const DEFAULT_CACHE_CONTROL = "public, max-age=31536000, immutable";

export interface WatermarkOptions {
  enabled: boolean;
  text: string;
  position: WatermarkPosition;
  opacity: number;
  fontSize: number;
  color: string;
}

export const DEFAULT_WATERMARK_OPTIONS: WatermarkOptions = {
  enabled: false,
  text: "",
  position: "bottomRight",
  opacity: 0.45,
  fontSize: 24,
  color: "#FFFFFF",
};

export interface TyporaServerStatus {
  running: boolean;
  port: number;
  endpoint: string;
  cliCommand: string;
}

export interface EngineInfo {
  version: string;
  os: string;
  arch: string;
  dataDir: string;
}

export type ProviderKind = "s3" | "webdav" | "github" | "see" | "http";
export type HttpMethod = "POST" | "PUT";

export interface ProviderCapabilities {
  canUpload: boolean;
  canList: boolean;
  canDelete: boolean;
  canRead: boolean;
  canSyncIndex: boolean;
  canTestConnection: boolean;
}

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  forcePathStyle: boolean;
  customDomain: string;
  cacheControl: string;
}

export interface S3ConfigInput extends S3Config {
  secretAccessKey: string;
}

export interface WebDavConfig {
  endpoint: string;
  root: string;
  username: string;
  useBearerToken: boolean;
  publicBaseUrl: string;
}

export interface WebDavConfigInput extends WebDavConfig {
  password: string;
}

export interface GithubConfig {
  owner: string;
  repo: string;
  root: string;
  customDomain: string;
}

export interface GithubConfigInput extends GithubConfig {
  token: string;
}

export interface SeeConfig {
  baseUrl: string;
  domain: string;
  isPrivate: boolean;
}

export interface SeeConfigInput extends SeeConfig {
  apiToken: string;
}

export interface HttpConfig {
  endpoint: string;
  method: HttpMethod;
  fileField: string;
  authHeaderName: string;
  authHeaderPrefix: string;
  headers: Record<string, string>;
  extraFields: Record<string, string>;
  responseUrlPath: string;
  responseKeyPath: string;
  responseSuccessPath: string;
  responseErrorPath: string;
}

export interface HttpConfigInput extends HttpConfig {
  authSecret: string;
}

export interface StorageProfile {
  id: string;
  name: string;
  provider: ProviderKind;
  capabilities: ProviderCapabilities;
  subtitle: string;
  hasSecret: boolean;
  pathTemplate: string;
  urlSuffix: string;
  isDefault: boolean;
  s3?: S3Config;
  webdav?: WebDavConfig;
  github?: GithubConfig;
  see?: SeeConfig;
  http?: HttpConfig;
}

export interface StorageProfileInput {
  id: string;
  name: string;
  provider: ProviderKind;
  pathTemplate: string;
  urlSuffix: string;
  isDefault: boolean;
  s3?: S3ConfigInput;
  webdav?: WebDavConfigInput;
  github?: GithubConfigInput;
  see?: SeeConfigInput;
  http?: HttpConfigInput;
}

/** Alias kept for readability in S3-specific code paths. */
export type S3Profile = StorageProfile;
export type S3ProfileInput = StorageProfileInput;

export function defaultS3ConfigInput(): S3ConfigInput {
  return {
    endpoint: "",
    region: "us-east-1",
    bucket: "",
    accessKeyId: "",
    secretAccessKey: "",
    forcePathStyle: true,
    customDomain: "",
    cacheControl: DEFAULT_CACHE_CONTROL,
  };
}

export function defaultWebDavConfigInput(): WebDavConfigInput {
  return {
    endpoint: "",
    root: "/",
    username: "",
    password: "",
    useBearerToken: false,
    publicBaseUrl: "",
  };
}

export function defaultGithubConfigInput(): GithubConfigInput {
  return {
    owner: "",
    repo: "",
    root: "/",
    token: "",
    customDomain: "",
  };
}

export const DEFAULT_SEE_BASE_URL = "https://s.ee/api/v1";

export function defaultSeeConfigInput(): SeeConfigInput {
  return {
    baseUrl: DEFAULT_SEE_BASE_URL,
    apiToken: "",
    domain: "",
    isPrivate: false,
  };
}

export function defaultHttpConfigInput(): HttpConfigInput {
  return {
    endpoint: "",
    method: "POST",
    fileField: "image",
    authHeaderName: "X-API-Key",
    authHeaderPrefix: "",
    authSecret: "",
    headers: {},
    extraFields: {},
    responseUrlPath: "url",
    responseKeyPath: "",
    responseSuccessPath: "success",
    responseErrorPath: "message",
  };
}

export function providerLabel(kind: ProviderKind): string {
  switch (kind) {
    case "webdav":
      return "WebDAV";
    case "github":
      return "GitHub";
    case "see":
      return "S.EE";
    case "http":
      return "HTTP POST";
    default:
      return "S3";
  }
}

export function profileSubtitle(profile: StorageProfile): string {
  if (profile.subtitle) return profile.subtitle;
  if (profile.provider === "s3" && profile.s3?.bucket) return profile.s3.bucket;
  if (profile.provider === "webdav" && profile.webdav?.endpoint) {
    try {
      return new URL(profile.webdav.endpoint).host || "WebDAV";
    } catch {
      return profile.webdav.endpoint;
    }
  }
  if (profile.provider === "github" && profile.github?.owner && profile.github?.repo) {
    return `${profile.github.owner}/${profile.github.repo}`;
  }
  if (profile.provider === "see") return profile.see?.domain || "s.ee";
  if (profile.provider === "http" && profile.http?.endpoint) {
    try {
      return new URL(profile.http.endpoint).host || "HTTP POST";
    } catch {
      return profile.http.endpoint;
    }
  }
  return profile.name;
}

export interface CompressOptions {
  enabled: boolean;
  targetFormat: TargetFormat;
  quality: number;
  losslessWebp: boolean;
  avifSpeed: number;
  maxWidth: number | null;
  maxHeight: number | null;
  stripExif: boolean;
  skipIfLarger: boolean;
  passthroughAnimatedGif: boolean;
  passthroughSvg: boolean;
  hdrMode: HdrMode;
  hdrChroma?: HdrChroma;
  maxFileSizeKb?: number | null;
  watermark?: WatermarkOptions;
}

export interface AppSettings {
  compress: CompressOptions;
  defaultLinkFormat: LinkFormat;
  customLinkTemplate: string;
  autoCopy: boolean;
  deleteRemoteByDefault: boolean;
  typoraServerEnabled: boolean;
  typoraServerPort: number;
  closeToTray: boolean;
  globalShortcut: string;
  captureShortcut?: string;
  ocrShortcut?: string;
  fullscreenShortcut?: string;
  repeatShortcut?: string;
  clipboardEditShortcut?: string;
  autoConfirmCapture?: boolean;
  enableNotifications: boolean;
  deduplicateBySha256: boolean;
  launchAtLogin?: boolean;
  startMinimizedToTray?: boolean;
  showMiniDropWindow?: boolean;
}

export interface GalleryItem {
  id: string;
  profileId: string;
  profileName: string;
  objectKey: string;
  publicUrl: string;
  originalName: string;
  originalFormat: string;
  originalSize: number;
  uploadedFormat: string;
  uploadedSize: number;
  width: number;
  height: number;
  thumbPath: string | null;
  thumbUri: string | null;
  sha256: string;
  createdAt: string;
}

export interface GalleryQuery {
  search?: string;
  profileId?: string;
  format?: string;
  limit?: number;
  offset?: number;
}

export interface UploadOutcome {
  item: GalleryItem;
  formattedLink: string;
  savedPercent: number;
  wasCompressionSkipped: boolean;
  wasDeduplicated: boolean;
  isHdrInput: boolean;
  hdrPreserved: boolean;
  hdrLabel: string | null;
  elapsedMs: number;
}

export interface PreparedUploadInfo {
  preparedId: string;
  originalName: string;
  originalSize: number;
  compressedSize: number;
  originalFormat: string;
  outputFormat: string;
  savedPercent: number;
  width: number;
  height: number;
  isHdrInput: boolean;
  hdrPreserved: boolean;
  hdrLabel: string | null;
  wasDeduplicated: boolean;
  deduplicatedOutcome: UploadOutcome | null;
}

export interface CloudObject {
  key: string;
  name: string;
  size: number;
  lastModified: string | null;
  publicUrl: string;
  isDir: boolean;
  contentType: string | null;
}

export interface BackupReport {
  profilesImported: number;
  uploadsImported: number;
  settingsRestored: boolean;
}

export interface SyncReport {
  pushedCount: number;
  pulledCount: number;
  totalCount: number;
  remoteKey: string;
}

export interface CompressionPreview {
  originalSize: number;
  compressedSize: number;
  savedPercent: number;
  originalFormat: string;
  outputFormat: string;
  width: number;
  height: number;
  wasSkipped: boolean;
  isHdrInput: boolean;
  hdrPreserved: boolean;
  hdrLabel: string | null;
}

export interface S3ProviderPreset {
  id: string;
  label: string;
  endpointHint: string;
  regionHint: string;
  forcePathStyle: boolean;
  domainHint: string;
}

export const S3_PROVIDER_PRESETS: S3ProviderPreset[] = [
  {
    id: "custom",
    label: "自定义 S3",
    endpointHint: "https://s3.example.com",
    regionHint: "us-east-1",
    forcePathStyle: true,
    domainHint: "",
  },
  {
    id: "r2",
    label: "Cloudflare R2",
    endpointHint: "https://<ACCOUNT_ID>.r2.cloudflarestorage.com",
    regionHint: "auto",
    forcePathStyle: true,
    domainHint: "https://img.yourdomain.com",
  },
  {
    id: "aws",
    label: "AWS S3",
    endpointHint: "https://s3.us-east-1.amazonaws.com",
    regionHint: "us-east-1",
    forcePathStyle: false,
    domainHint: "",
  },
  {
    id: "minio",
    label: "MinIO / 自建",
    endpointHint: "http://127.0.0.1:9000",
    regionHint: "us-east-1",
    forcePathStyle: true,
    domainHint: "",
  },
  {
    id: "oss",
    label: "阿里云 OSS (S3)",
    endpointHint: "https://oss-cn-hangzhou.aliyuncs.com",
    regionHint: "oss-cn-hangzhou",
    forcePathStyle: false,
    domainHint: "",
  },
  {
    id: "cos",
    label: "腾讯云 COS (S3)",
    endpointHint: "https://cos.ap-shanghai.myqcloud.com",
    regionHint: "ap-shanghai",
    forcePathStyle: false,
    domainHint: "",
  },
  {
    id: "qiniu",
    label: "七牛云 Kodo (S3)",
    endpointHint: "https://s3.cn-east-1.qiniucs.com",
    regionHint: "cn-east-1",
    forcePathStyle: false,
    domainHint: "https://cdn.yourdomain.com",
  },
];

export interface HttpProviderPreset {
  id: string;
  label: string;
  endpoint: string;
  method: HttpMethod;
  fileField: string;
  authHeaderName: string;
  authHeaderPrefix: string;
  responseUrlPath: string;
  responseKeyPath: string;
  responseSuccessPath: string;
  responseErrorPath: string;
  hint: string;
}

export const HTTP_PROVIDER_PRESETS: HttpProviderPreset[] = [
  {
    id: "nodeimage",
    label: "NodeImage",
    endpoint: "https://api.nodeimage.com/api/upload",
    method: "POST",
    fileField: "image",
    authHeaderName: "X-API-Key",
    authHeaderPrefix: "",
    responseUrlPath: "links.direct",
    responseKeyPath: "image_id",
    responseSuccessPath: "success",
    responseErrorPath: "message",
    hint: "NodeSeek 官方图床，使用 X-API-Key 鉴权与 image 表单字段",
  },
  {
    id: "lsky-pro",
    label: "Lsky Pro",
    endpoint: "https://your-lsky.example.com/api/v1/upload",
    method: "POST",
    fileField: "file",
    authHeaderName: "Authorization",
    authHeaderPrefix: "Bearer ",
    responseUrlPath: "data.links.url",
    responseKeyPath: "data.key",
    responseSuccessPath: "status",
    responseErrorPath: "message",
    hint: "兰空图床 V2：替换为你的实例域名，使用 Bearer Token 鉴权",
  },
  {
    id: "smms",
    label: "SM.MS",
    endpoint: "https://sm.ms/api/v2/upload",
    method: "POST",
    fileField: "smfile",
    authHeaderName: "Authorization",
    authHeaderPrefix: "",
    responseUrlPath: "data.url",
    responseKeyPath: "data.hash",
    responseSuccessPath: "success",
    responseErrorPath: "message",
    hint: "SM.MS 图床 API v2：Authorization 直接填 Token（不加 Bearer）",
  },
  {
    id: "chevereto",
    label: "Chevereto",
    endpoint: "https://your-chevereto.example.com/api/1/upload",
    method: "POST",
    fileField: "source",
    authHeaderName: "X-API-Key",
    authHeaderPrefix: "",
    responseUrlPath: "image.url",
    responseKeyPath: "image.name",
    responseSuccessPath: "",
    responseErrorPath: "error.message",
    hint: "Chevereto V4：替换为你的实例域名，使用 X-API-Key 鉴权",
  },
  {
    id: "easyimage",
    label: "EasyImage",
    endpoint: "https://your-easyimage.example.com/api/index.php",
    method: "POST",
    fileField: "image",
    authHeaderName: "",
    authHeaderPrefix: "",
    responseUrlPath: "url",
    responseKeyPath: "",
    responseSuccessPath: "",
    responseErrorPath: "message",
    hint: "简单图床 2.0：请在下方「额外表单字段」中添加 token = 你的 API Token",
  },
  {
    id: "custom-http",
    label: "自定义 HTTP POST",
    endpoint: "",
    method: "POST",
    fileField: "file",
    authHeaderName: "Authorization",
    authHeaderPrefix: "Bearer ",
    responseUrlPath: "data.url",
    responseKeyPath: "",
    responseSuccessPath: "",
    responseErrorPath: "message",
    hint: "适用于任意 multipart/form-data 上传接口（如自建 API）",
  },
];

/** Platform-correct default OCR shortcut (matches Rust `default_ocr_shortcut`). */
export function defaultOcrShortcut(): string {
  return platform.os === "macos" ? "ctrl+alt+cmd+o" : "ctrl+alt+o";
}

export const DEFAULT_SETTINGS: AppSettings = {
  compress: {
    enabled: true,
    targetFormat: "webp",
    quality: 80,
    losslessWebp: false,
    avifSpeed: 8,
    maxWidth: null,
    maxHeight: null,
    stripExif: true,
    skipIfLarger: true,
    passthroughAnimatedGif: true,
    passthroughSvg: true,
    hdrMode: "preserve",
    hdrChroma: "yuv420",
    maxFileSizeKb: null,
    watermark: { ...DEFAULT_WATERMARK_OPTIONS },
  },
  defaultLinkFormat: "markdown",
  customLinkTemplate: "![{alt}]({url})",
  autoCopy: true,
  deleteRemoteByDefault: false,
  typoraServerEnabled: true,
  typoraServerPort: 36677,
  closeToTray: true,
  globalShortcut: "ctrl+alt+u",
  captureShortcut: "alt+shift+a",
  ocrShortcut: defaultOcrShortcut(),
  fullscreenShortcut: "",
  repeatShortcut: "",
  clipboardEditShortcut: "",
  autoConfirmCapture: false,
  enableNotifications: true,
  deduplicateBySha256: false,
  launchAtLogin: false,
  startMinimizedToTray: false,
  showMiniDropWindow: false,
};

export const DEFAULT_APP_SETTINGS: AppSettings = DEFAULT_SETTINGS;

function normalizeProfileInput(profile: StorageProfileInput): StorageProfileInput {
  if (profile.provider === "s3") {
    const s3 = profile.s3 ?? defaultS3ConfigInput();
    return {
      ...profile,
      s3: {
        ...s3,
        cacheControl: s3.cacheControl ?? DEFAULT_CACHE_CONTROL,
      },
      webdav: undefined,
      github: undefined,
      see: undefined,
      http: undefined,
    };
  }
  if (profile.provider === "webdav") {
    const webdav = profile.webdav ?? defaultWebDavConfigInput();
    return {
      ...profile,
      s3: undefined,
      webdav: {
        ...webdav,
        root: webdav.root.trim() || "/",
      },
      github: undefined,
      see: undefined,
      http: undefined,
    };
  }
  if (profile.provider === "github") {
    const github = profile.github ?? defaultGithubConfigInput();
    return {
      ...profile,
      s3: undefined,
      webdav: undefined,
      github: {
        ...github,
        root: github.root.trim() || "/",
      },
      see: undefined,
      http: undefined,
    };
  }
  if (profile.provider === "see") {
    const see = profile.see ?? defaultSeeConfigInput();
    return {
      ...profile,
      s3: undefined,
      webdav: undefined,
      github: undefined,
      see: {
        ...see,
        baseUrl: see.baseUrl.trim() || DEFAULT_SEE_BASE_URL,
      },
      http: undefined,
    };
  }
  const http = profile.http ?? defaultHttpConfigInput();
  return {
    ...profile,
    s3: undefined,
    webdav: undefined,
    github: undefined,
    see: undefined,
    http: {
      ...http,
      method: http.method || "POST",
      fileField: http.fileField || "image",
      headers: http.headers ?? {},
      extraFields: http.extraFields ?? {},
    },
  };
}

export const RpicApi = {
  engineInfo(): EngineInfo {
    try {
      return JSON.parse(RpicEngine.engineInfo()) as EngineInfo;
    } catch {
      return { version: "0.1.0", os: "unknown", arch: "unknown", dataDir: "" };
    }
  },

  async listProfiles(): Promise<StorageProfile[]> {
    const raw = await RpicEngine.listProfiles();
    return JSON.parse(raw) as StorageProfile[];
  },

  async saveProfile(profile: StorageProfileInput): Promise<StorageProfile> {
    const raw = await RpicEngine.saveProfile(JSON.stringify(normalizeProfileInput(profile)));
    return JSON.parse(raw) as StorageProfile;
  },

  async setDefaultProfile(id: string): Promise<void> {
    await RpicEngine.setDefaultProfile(id);
  },

  async deleteProfile(id: string): Promise<void> {
    await RpicEngine.deleteProfile(id);
  },

  async testProfile(profile: StorageProfileInput): Promise<string> {
    return await RpicEngine.testProfile(JSON.stringify(normalizeProfileInput(profile)));
  },

  async importPiclistConfig(pathOrJson: string): Promise<StorageProfile[]> {
    const raw = await RpicEngine.importPiclistConfig(pathOrJson);
    return JSON.parse(raw) as StorageProfile[];
  },

  async loadSettings(): Promise<AppSettings> {
    const raw = await RpicEngine.loadSettings();
    return JSON.parse(raw) as AppSettings;
  },

  async saveSettings(settings: AppSettings): Promise<void> {
    await RpicEngine.saveSettings(JSON.stringify(settings));
  },

  async expandPaths(paths: string[]): Promise<string[]> {
    const raw = await RpicEngine.expandPaths(JSON.stringify(paths));
    return JSON.parse(raw) as string[];
  },

  async uploadFile(
    pathOrUri: string,
    profileId: string,
    linkFormat: LinkFormat
  ): Promise<UploadOutcome> {
    const raw = await RpicEngine.uploadFile(pathOrUri, profileId, linkFormat);
    return JSON.parse(raw) as UploadOutcome;
  },

  async uploadBytes(
    bytes: Uint8Array,
    suggestedName: string,
    profileId: string,
    linkFormat: LinkFormat
  ): Promise<UploadOutcome> {
    const raw = await RpicEngine.uploadBytes(bytes, suggestedName, profileId, linkFormat);
    return JSON.parse(raw) as UploadOutcome;
  },

  async uploadUrl(
    url: string,
    profileId: string,
    linkFormat: LinkFormat
  ): Promise<UploadOutcome> {
    const raw = await RpicEngine.uploadUrl(url, profileId, linkFormat);
    return JSON.parse(raw) as UploadOutcome;
  },

  async prepareUploadFile(
    taskId: string,
    pathOrUri: string,
    profileId: string,
    linkFormat: LinkFormat
  ): Promise<PreparedUploadInfo> {
    const raw = await RpicEngine.prepareUploadFile(taskId, pathOrUri, profileId, linkFormat);
    return JSON.parse(raw) as PreparedUploadInfo;
  },

  async prepareUploadBytes(
    taskId: string,
    bytes: Uint8Array,
    originalName: string,
    profileId: string,
    linkFormat: LinkFormat
  ): Promise<PreparedUploadInfo> {
    const raw = await RpicEngine.prepareUploadBytes(
      taskId,
      bytes,
      originalName,
      profileId,
      linkFormat
    );
    return JSON.parse(raw) as PreparedUploadInfo;
  },

  async prepareUploadUrl(
    taskId: string,
    url: string,
    profileId: string,
    linkFormat: LinkFormat
  ): Promise<PreparedUploadInfo> {
    const raw = await RpicEngine.prepareUploadUrl(taskId, url, profileId, linkFormat);
    return JSON.parse(raw) as PreparedUploadInfo;
  },

  async commitPreparedUpload(taskId: string, preparedId: string): Promise<UploadOutcome> {
    const raw = await RpicEngine.commitPreparedUpload(taskId, preparedId);
    return JSON.parse(raw) as UploadOutcome;
  },

  cancelUpload(taskId: string): boolean {
    return RpicEngine.cancelUpload(taskId);
  },

  async previewCompressionFile(pathOrUri: string): Promise<CompressionPreview> {
    const raw = await RpicEngine.previewCompressionFile(pathOrUri);
    return JSON.parse(raw) as CompressionPreview;
  },

  async queryGallery(query: GalleryQuery = {}): Promise<GalleryItem[]> {
    const raw = await RpicEngine.queryGallery(JSON.stringify(query));
    return JSON.parse(raw) as GalleryItem[];
  },

  async galleryCount(): Promise<number> {
    return await RpicEngine.galleryCount();
  },

  async deleteGalleryItem(id: string, deleteRemote: boolean): Promise<GalleryItem> {
    const raw = await RpicEngine.deleteGalleryItem(id, deleteRemote);
    return JSON.parse(raw) as GalleryItem;
  },

  async listCloudObjects(
    profileId: string,
    prefix = "",
    limit = 200
  ): Promise<CloudObject[]> {
    const raw = await RpicEngine.listCloudObjects(profileId, prefix, limit);
    return JSON.parse(raw) as CloudObject[];
  },

  async deleteCloudObject(profileId: string, key: string): Promise<void> {
    await RpicEngine.deleteCloudObject(profileId, key);
  },

  async syncCloudObjectToGallery(
    profileId: string,
    key: string,
    size: number,
    publicUrl = ""
  ): Promise<GalleryItem> {
    const raw = await RpicEngine.syncCloudObjectToGallery(profileId, key, size, publicUrl);
    return JSON.parse(raw) as GalleryItem;
  },

  async exportBackup(filePath: string, includeSecrets = false): Promise<BackupReport> {
    const raw = await RpicEngine.exportBackup(filePath, includeSecrets);
    return JSON.parse(raw) as BackupReport;
  },

  async importBackup(filePath: string): Promise<BackupReport> {
    const raw = await RpicEngine.importBackup(filePath);
    return JSON.parse(raw) as BackupReport;
  },

  async syncGalleryWithS3(profileId = ""): Promise<SyncReport> {
    const raw = await RpicEngine.syncGalleryWithS3(profileId);
    return JSON.parse(raw) as SyncReport;
  },

  formatLink(format: LinkFormat, url: string, alt: string, customTemplate = ""): string {
    return RpicEngine.formatLink(format, url, alt, customTemplate);
  },

  previewPathTemplate(template: string, sampleName = "screenshot", ext = "webp"): string {
    return RpicEngine.previewPathTemplate(template, sampleName, ext);
  },

  async syncTyporaServer(enabled: boolean, port: number): Promise<TyporaServerStatus> {
    const raw = await RpicEngine.syncTyporaServer(enabled, port);
    return JSON.parse(raw) as TyporaServerStatus;
  },

  typoraServerStatus(): TyporaServerStatus {
    try {
      return JSON.parse(RpicEngine.typoraServerStatus()) as TyporaServerStatus;
    } catch {
      return {
        running: false,
        port: 36677,
        endpoint: "http://127.0.0.1:36677/upload",
        cliCommand: "rpic-cli upload",
      };
    }
  },

  sfSymbolUri(name: string, pointSize = 16, weight: string = "regular"): string {
    try {
      const fn = (RpicEngine as unknown as {
        sfSymbolUri?: (name: string, pointSize: number, weight: string) => string;
      }).sfSymbolUri;
      if (typeof fn !== "function") return "";
      return fn(name, Math.round(pointSize), weight) || "";
    } catch {
      return "";
    }
  },

  checkScreenPermission(): ScreenPermissionStatus {
    try {
      return JSON.parse(RpicEngine.checkScreenPermission()) as ScreenPermissionStatus;
    } catch {
      return { granted: true, canRequest: false, settingsUrl: "", platform: "unknown" };
    }
  },

  requestScreenPermission(): boolean {
    try {
      return Boolean(RpicEngine.requestScreenPermission());
    } catch {
      return false;
    }
  },

  resetScreenPermissionCache(): { ok: boolean; error?: string } {
    try {
      const fn = (
        RpicEngine as unknown as {
          resetScreenPermissionCache?: () => void;
        }
      ).resetScreenPermissionCache;
      if (typeof fn !== "function") return { ok: false, error: "当前版本暂不支持自动重置" };
      fn();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err).replace(/^Error:\s*/i, "") };
    }
  },

  async startCaptureSession(): Promise<CapturedDisplay> {
    const raw = await RpicEngine.startCaptureSession();
    return JSON.parse(raw) as CapturedDisplay;
  },

  sampleCaptureLoupe(sessionId: string, x: number, y: number, radius = 7): LoupeSample | null {
    try {
      const raw = RpicEngine.sampleCaptureLoupe(sessionId, x, y, radius);
      return JSON.parse(raw) as LoupeSample;
    } catch {
      return null;
    }
  },

  measureCaptureRuler(
    sessionId: string,
    x: number,
    y: number,
    threshold = 16
  ): RulerMeasurement | null {
    try {
      const raw = RpicEngine.measureCaptureRuler(sessionId, x, y, threshold);
      return JSON.parse(raw) as RulerMeasurement;
    } catch {
      return null;
    }
  },

  async cropCaptureToFile(
    sessionId: string,
    x: number,
    y: number,
    width: number,
    height: number,
    destPath = ""
  ): Promise<CroppedFileResult> {
    const raw = await RpicEngine.cropCaptureToFile(sessionId, x, y, width, height, destPath);
    return JSON.parse(raw) as CroppedFileResult;
  },

  async cropCaptureToClipboard(
    sessionId: string,
    x: number,
    y: number,
    width: number,
    height: number
  ): Promise<{ pixelWidth: number; pixelHeight: number }> {
    const raw = await RpicEngine.cropCaptureToClipboard(sessionId, x, y, width, height);
    return JSON.parse(raw) as { pixelWidth: number; pixelHeight: number };
  },

  async copyImageFileToClipboard(path: string): Promise<void> {
    await RpicEngine.copyImageFileToClipboard(path);
  },

  async cropCaptureAndUpload(
    sessionId: string,
    x: number,
    y: number,
    width: number,
    height: number,
    profileId: string,
    linkFormat: LinkFormat
  ): Promise<UploadOutcome> {
    const raw = await RpicEngine.cropCaptureAndUpload(
      sessionId,
      x,
      y,
      width,
      height,
      profileId,
      linkFormat
    );
    return JSON.parse(raw) as UploadOutcome;
  },

  discardCaptureSession(sessionId: string): boolean {
    try {
      return RpicEngine.discardCaptureSession(sessionId);
    } catch {
      return false;
    }
  },

  async captureFullscreenToFile(): Promise<DirectCaptureFileResult> {
    const raw = await RpicEngine.captureFullscreenToFile();
    return JSON.parse(raw) as DirectCaptureFileResult;
  },

  async captureRegionToFile(
    x: number,
    y: number,
    width: number,
    height: number
  ): Promise<DirectCaptureFileResult> {
    const raw = await RpicEngine.captureRegionToFile(x, y, width, height);
    return JSON.parse(raw) as DirectCaptureFileResult;
  },

  async captureRegionOnDisplayToFile(
    displayId: number,
    x: number,
    y: number,
    width: number,
    height: number
  ): Promise<DirectCaptureFileResult> {
    const raw = await RpicEngine.captureRegionOnDisplayToFile(displayId, x, y, width, height);
    return JSON.parse(raw) as DirectCaptureFileResult;
  },

  async saveClipboardImageToTempFile(): Promise<CroppedFileResult> {
    const raw = await RpicEngine.saveClipboardImageToTempFile();
    return JSON.parse(raw) as CroppedFileResult;
  },

  async savePinFileAs(srcPath: string, destPath: string): Promise<number> {
    return await RpicEngine.savePinFileAs(srcPath, destPath);
  },

  removePinTempFile(path: string): boolean {
    try {
      return RpicEngine.removePinTempFile(path);
    } catch {
      return false;
    }
  },

  async cleanupCaptureTempFiles(maxAgeSecs = 86400): Promise<number> {
    try {
      const fn = (
        RpicEngine as unknown as {
          cleanupCaptureTempFiles?: (maxAgeSecs: number) => Promise<number>;
        }
      ).cleanupCaptureTempFiles;
      if (typeof fn !== "function") return 0;
      return await fn(maxAgeSecs);
    } catch {
      return 0;
    }
  },

  async cropImageFile(
    srcPath: string,
    x: number,
    y: number,
    width: number,
    height: number
  ): Promise<CroppedFileResult> {
    const raw = await RpicEngine.cropImageFile(srcPath, x, y, width, height);
    return JSON.parse(raw) as CroppedFileResult;
  },

  startFileDrag(path: string): boolean {
    try {
      const fn = (
        RpicEngine as unknown as {
          startFileDrag?: (path: string) => boolean;
        }
      ).startFileDrag;
      if (typeof fn !== "function") return false;
      return Boolean(fn(path));
    } catch {
      return false;
    }
  },

  async renderAnnotatedPreview(
    srcPath: string,
    ops: AnnotationOp[]
  ): Promise<CroppedFileResult> {
    const raw = await RpicEngine.renderAnnotatedPreview(srcPath, JSON.stringify(ops));
    return JSON.parse(raw) as CroppedFileResult;
  },

  async exportAnnotatedToFile(
    srcPath: string,
    ops: AnnotationOp[],
    destPath = ""
  ): Promise<CroppedFileResult> {
    const raw = await RpicEngine.exportAnnotatedToFile(srcPath, JSON.stringify(ops), destPath);
    return JSON.parse(raw) as CroppedFileResult;
  },

  async exportAnnotatedToClipboard(
    srcPath: string,
    ops: AnnotationOp[]
  ): Promise<{ pixelWidth: number; pixelHeight: number }> {
    const raw = await RpicEngine.exportAnnotatedToClipboard(srcPath, JSON.stringify(ops));
    return JSON.parse(raw) as { pixelWidth: number; pixelHeight: number };
  },

  async exportAnnotatedAndUpload(
    srcPath: string,
    ops: AnnotationOp[],
    profileId: string,
    linkFormat: LinkFormat
  ): Promise<UploadOutcome> {
    const raw = await RpicEngine.exportAnnotatedAndUpload(
      srcPath,
      JSON.stringify(ops),
      profileId,
      linkFormat
    );
    return JSON.parse(raw) as UploadOutcome;
  },

  async visionOcrFile(path: string): Promise<VisionOcrResult> {
    const raw = await RpicEngine.visionOcrFile(path);
    return JSON.parse(raw) as VisionOcrResult;
  },

  async visionOcrSessionCrop(
    sessionId: string,
    x: number,
    y: number,
    width: number,
    height: number
  ): Promise<VisionOcrResult> {
    const raw = await RpicEngine.visionOcrSessionCrop(sessionId, x, y, width, height);
    return JSON.parse(raw) as VisionOcrResult;
  },

  async visionDetectSensitive(
    path: string,
    options: SmartRedactOptions = {}
  ): Promise<SmartRedactReport> {
    const raw = await RpicEngine.visionDetectSensitive(path, JSON.stringify(options));
    return JSON.parse(raw) as SmartRedactReport;
  },
};

export interface ScreenPermissionStatus {
  granted: boolean;
  canRequest: boolean;
  settingsUrl: string;
  platform: string;
}

export interface WindowRect {
  id: number;
  title: string;
  appName: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CapturedDisplay {
  sessionId: string;
  displayId: number;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  pixelWidth: number;
  pixelHeight: number;
  previewUri: string;
  windows: WindowRect[];
}

export interface LoupeSample {
  pixelX: number;
  pixelY: number;
  r: number;
  g: number;
  b: number;
  hex: string;
  gridSize: number;
  rgb: number[];
}

export interface RulerMeasurement {
  cursorX: number;
  cursorY: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  distLeft: number;
  distRight: number;
  distTop: number;
  distBottom: number;
  pixelDistLeft: number;
  pixelDistRight: number;
  pixelDistTop: number;
  pixelDistBottom: number;
  hitLeft: boolean;
  hitRight: boolean;
  hitTop: boolean;
  hitBottom: boolean;
  scaleFactor: number;
}

export interface CroppedFileResult {
  path: string;
  fileUri: string;
  pixelWidth: number;
  pixelHeight: number;
  logicalWidth: number;
  logicalHeight: number;
  byteSize: number;
}

export interface DirectCaptureFileResult {
  file: CroppedFileResult;
  displayId: number;
  displayX: number;
  displayY: number;
  displayWidth: number;
  displayHeight: number;
  scaleFactor: number;
}

export type AnnotationOp =
  | {
      kind: "arrow";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      color: string;
      strokeWidth: number;
    }
  | {
      kind: "rect";
      x: number;
      y: number;
      width: number;
      height: number;
      color: string;
      strokeWidth: number;
      radius?: number;
    }
  | {
      kind: "ellipse";
      x: number;
      y: number;
      width: number;
      height: number;
      color: string;
      strokeWidth: number;
    }
  | {
      kind: "pen";
      points: [number, number][];
      color: string;
      strokeWidth: number;
    }
  | {
      kind: "highlighter";
      points: [number, number][];
      color: string;
      strokeWidth: number;
      opacity?: number;
    }
  | {
      kind: "text";
      x: number;
      y: number;
      text: string;
      color: string;
      fontSize: number;
    }
  | {
      kind: "step";
      x: number;
      y: number;
      number: number;
      color: string;
      radius?: number;
    }
  | {
      kind: "pixelate";
      x: number;
      y: number;
      width: number;
      height: number;
      blockSize?: number;
      seed?: number;
    }
  | {
      kind: "blur";
      x: number;
      y: number;
      width: number;
      height: number;
      radius?: number;
      seed?: number;
    }
  | {
      kind: "erase";
      x: number;
      y: number;
      width: number;
      height: number;
      color?: string | null;
    };

export type SensitiveCategory =
  | "secret"
  | "email"
  | "phone"
  | "idCard"
  | "bankCard"
  | "ipAddress"
  | "face"
  | "barcode";

export interface SmartRedactOptions {
  secrets?: boolean;
  contacts?: boolean;
  network?: boolean;
  faces?: boolean;
  barcodes?: boolean;
}

export interface SensitiveRegion {
  category: SensitiveCategory;
  label: string;
  preview: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SmartRedactReport {
  supported: boolean;
  regions: SensitiveRegion[];
  durationMs: number;
}

export interface OcrTextLine {
  text: string;
  confidence: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrBarcode {
  payload: string;
  symbology: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VisionOcrResult {
  supported: boolean;
  text: string;
  lines: OcrTextLine[];
  barcodes: OcrBarcode[];
  durationMs: number;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatSavedBadge(originalSize: number, uploadedSize: number): string {
  if (originalSize <= 0) return "";
  const pct = ((originalSize - uploadedSize) / originalSize) * 100;
  if (Math.abs(pct) < 0.5) return "原大小";
  return pct > 0 ? `-${pct.toFixed(0)}%` : `+${Math.abs(pct).toFixed(0)}%`;
}

export function formatDateTime(iso: string): string {
  try {
    const d = new Date(iso);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${y}-${m}-${day} ${hh}:${mm}`;
  } catch {
    return iso;
  }
}

export function formatTargetLabel(compress: CompressOptions): string {
  if (!compress.enabled) return "原图直传（不压缩）";
  const nameMap: Record<TargetFormat, string> = {
    webp: compress.losslessWebp ? "WebP 无损" : `WebP · Q${compress.quality}`,
    avif: `AVIF · Q${compress.quality}`,
    jpeg: `JPEG · Q${compress.quality}`,
    png: "PNG 无损优化",
    original: `原格式 · Q${compress.quality}`,
  };
  const dim =
    compress.maxWidth || compress.maxHeight
      ? ` · ≤${compress.maxWidth ?? "∞"}×${compress.maxHeight ?? "∞"}`
      : "";
  return `${nameMap[compress.targetFormat]}${dim}`;
}
