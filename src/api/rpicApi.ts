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

export interface S3Profile {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  hasSecret: boolean;
  forcePathStyle: boolean;
  customDomain: string;
  pathTemplate: string;
  urlSuffix: string;
  cacheControl?: string;
  isDefault: boolean;
}

export interface S3ProfileInput {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  customDomain: string;
  pathTemplate: string;
  urlSuffix: string;
  cacheControl?: string;
  isDefault: boolean;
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

export const DEFAULT_SETTINGS: AppSettings = {
  compress: {
    enabled: true,
    targetFormat: "webp",
    quality: 80,
    losslessWebp: false,
    avifSpeed: 6,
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
  enableNotifications: true,
  deduplicateBySha256: false,
  launchAtLogin: false,
  startMinimizedToTray: false,
  showMiniDropWindow: false,
};

export const DEFAULT_APP_SETTINGS: AppSettings = DEFAULT_SETTINGS;

function normalizeProfileInput(profile: S3ProfileInput): S3ProfileInput {
  return {
    ...profile,
    cacheControl: profile.cacheControl ?? DEFAULT_CACHE_CONTROL,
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

  async listProfiles(): Promise<S3Profile[]> {
    const raw = await RpicEngine.listProfiles();
    return JSON.parse(raw) as S3Profile[];
  },

  async saveProfile(profile: S3ProfileInput): Promise<S3Profile> {
    const raw = await RpicEngine.saveProfile(JSON.stringify(normalizeProfileInput(profile)));
    return JSON.parse(raw) as S3Profile;
  },

  async setDefaultProfile(id: string): Promise<void> {
    await RpicEngine.setDefaultProfile(id);
  },

  async deleteProfile(id: string): Promise<void> {
    await RpicEngine.deleteProfile(id);
  },

  async testProfile(profile: S3ProfileInput): Promise<string> {
    return await RpicEngine.testProfile(JSON.stringify(normalizeProfileInput(profile)));
  },

  async importPiclistConfig(pathOrJson: string): Promise<S3Profile[]> {
    const raw = await RpicEngine.importPiclistConfig(pathOrJson);
    return JSON.parse(raw) as S3Profile[];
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
    size: number
  ): Promise<GalleryItem> {
    const raw = await RpicEngine.syncCloudObjectToGallery(profileId, key, size);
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
};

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
