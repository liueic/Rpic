import { Notifications, signal } from "nsh";
import {
  RpicApi,
  type CapturedDisplay,
  type DirectCaptureFileResult,
  type ScreenPermissionStatus,
} from "../api/rpicApi";

export type CaptureIntent = "standard" | "ocr";

export interface CaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Originating display id, so repeat capture stays on the same monitor. */
  displayId?: number;
}

export interface PinItem {
  id: string;
  path: string;
  fileUri: string;
  pixelWidth: number;
  pixelHeight: number;
  logicalWidth: number;
  logicalHeight: number;
  originX: number;
  originY: number;
  createdAt: number;
}

export interface PreviewCardItem {
  id: string;
  path: string;
  fileUri: string;
  pixelWidth: number;
  pixelHeight: number;
  logicalWidth: number;
  logicalHeight: number;
  /** Where the card initially parks on screen (typically right edge of the captured display). */
  cardX: number;
  cardY: number;
  /** Original selection screen origin, used if promoted to a full-size borderless PinWindow. */
  selectionOriginX: number;
  selectionOriginY: number;
  createdAt: number;
}

export interface EditorItem {
  id: string;
  path: string;
  fileUri: string;
  pixelWidth: number;
  pixelHeight: number;
  logicalWidth: number;
  logicalHeight: number;
  originX: number;
  originY: number;
}

export const activeCapture = signal<CapturedDisplay | null>(null);
export const activeCaptureIntent = signal<CaptureIntent>("standard");
export const captureStarting = signal(false);
export const permissionGuide = signal<ScreenPermissionStatus | null>(null);
export const previewCards = signal<PreviewCardItem[]>([]);
export const pinnedItems = signal<PinItem[]>([]);
export const activeEditor = signal<EditorItem | null>(null);
export const lastCaptureRect = signal<CaptureRect | null>(null);

export function rememberCaptureRect(rect: CaptureRect) {
  if (rect.width >= 4 && rect.height >= 4) {
    lastCaptureRect.set({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      displayId: rect.displayId,
    });
  }
}

export function closeCaptureSession() {
  const cur = activeCapture();
  if (cur) {
    activeCapture.set(null);
    activeCaptureIntent.set("standard");
    RpicApi.discardCaptureSession(cur.sessionId);
  }
}

export function dismissPermissionGuide() {
  permissionGuide.set(null);
}

export function addPreviewCard(card: PreviewCardItem) {
  previewCards.update((prev) => [...prev, card]);
}

export function removePreviewCard(id: string, keepFile = false) {
  const target = previewCards().find((c) => c.id === id);
  previewCards.update((prev) => prev.filter((c) => c.id !== id));
  if (!keepFile && target?.path) {
    RpicApi.removePinTempFile(target.path);
  }
}

export function promotePreviewCardToPin(id: string) {
  const card = previewCards().find((c) => c.id === id);
  if (!card) return;
  // Remove preview card without deleting the underlying PNG file, then mount as PinWindow
  removePreviewCard(id, true);
  addPinItem({
    id: `pin-${card.id}`,
    path: card.path,
    fileUri: card.fileUri,
    pixelWidth: card.pixelWidth,
    pixelHeight: card.pixelHeight,
    logicalWidth: card.logicalWidth,
    logicalHeight: card.logicalHeight,
    originX: card.selectionOriginX,
    originY: card.selectionOriginY,
    createdAt: Date.now(),
  });
}

export function openPreviewCardInEditor(id: string) {
  const card = previewCards().find((c) => c.id === id);
  if (!card) return;
  const prev = activeEditor();
  if (prev && prev.path !== card.path) {
    RpicApi.removePinTempFile(prev.path);
  }
  removePreviewCard(id, true);
  activeEditor.set({
    id: `ed-${card.id}`,
    path: card.path,
    fileUri: card.fileUri,
    pixelWidth: card.pixelWidth,
    pixelHeight: card.pixelHeight,
    logicalWidth: card.logicalWidth,
    logicalHeight: card.logicalHeight,
    originX: card.selectionOriginX,
    originY: card.selectionOriginY,
  });
}

export function openEditorWithItem(item: EditorItem) {
  const prev = activeEditor();
  if (prev && prev.path !== item.path) {
    RpicApi.removePinTempFile(prev.path);
  }
  activeEditor.set(item);
}

export function closeActiveEditor(keepFile = false) {
  const cur = activeEditor();
  if (cur) {
    activeEditor.set(null);
    if (!keepFile && cur.path) {
      RpicApi.removePinTempFile(cur.path);
    }
  }
}

export function addPinItem(pin: PinItem) {
  pinnedItems.update((prev) => [...prev, pin]);
}

export function removePinItem(id: string) {
  const target = pinnedItems().find((p) => p.id === id);
  pinnedItems.update((prev) => prev.filter((p) => p.id !== id));
  if (target?.path) {
    RpicApi.removePinTempFile(target.path);
  }
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function computeParkedCardPosition(
  displayX: number,
  displayY: number,
  displayW: number,
  displayH: number,
  cardW = 248,
  cardH = 240
) {
  const cascade = (previewCards().length % 5) * 24;
  const cardX = Math.round(
    clamp(displayX + displayW - cardW - 28 - cascade, displayX + 16, displayX + displayW - cardW - 16)
  );
  const cardY = Math.round(
    clamp(displayY + 72 + cascade, displayY + 36, displayY + displayH - cardH - 24)
  );
  return { cardX, cardY };
}

function addDirectCapturePreviewCard(
  res: DirectCaptureFileResult,
  selOriginX: number,
  selOriginY: number
) {
  const { cardX, cardY } = computeParkedCardPosition(
    res.displayX,
    res.displayY,
    res.displayWidth,
    res.displayHeight
  );
  addPreviewCard({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    path: res.file.path,
    fileUri: res.file.fileUri,
    pixelWidth: res.file.pixelWidth,
    pixelHeight: res.file.pixelHeight,
    logicalWidth: res.file.logicalWidth,
    logicalHeight: res.file.logicalHeight,
    cardX,
    cardY,
    selectionOriginX: Math.round(selOriginX),
    selectionOriginY: Math.round(selOriginY),
    createdAt: Date.now(),
  });
}

async function ensureScreenPermission(): Promise<boolean> {
  const perm = RpicApi.checkScreenPermission();
  if (perm.granted) return true;
  if (perm.canRequest) {
    RpicApi.requestScreenPermission();
  }
  const after = RpicApi.checkScreenPermission();
  if (!after.granted) {
    permissionGuide.set(after);
    return false;
  }
  return true;
}

async function handleCaptureFailure(
  title: string,
  err: unknown,
  enableNotifications = true
) {
  const msg = String(err);
  const lower = msg.toLowerCase();
  if (
    lower.includes("权限") ||
    lower.includes("permission") ||
    lower.includes("declined") ||
    lower.includes("denied")
  ) {
    const status = RpicApi.checkScreenPermission();
    permissionGuide.set({
      ...status,
      granted: false,
    });
    return;
  }
  if (enableNotifications) {
    try {
      await Notifications.show({
        id: `rpic-capture-err-${Date.now()}`,
        title,
        body: msg.replace(/^Error:\s*/i, ""),
      });
    } catch {
      // Ignore when notification capability is unavailable
    }
  }
}

export async function triggerScreenCapture(options?: {
  enableNotifications?: boolean;
  intent?: CaptureIntent;
}) {
  if (captureStarting() || activeCapture() !== null) {
    return;
  }

  captureStarting.set(true);
  try {
    if (!(await ensureScreenPermission())) return;
    const captured = await RpicApi.startCaptureSession();
    permissionGuide.set(null);
    activeCaptureIntent.set(options?.intent ?? "standard");
    activeCapture.set(captured);
  } catch (err) {
    await handleCaptureFailure("截图启动失败", err, options?.enableNotifications !== false);
  } finally {
    captureStarting.set(false);
  }
}

export async function triggerFullscreenCapture(options?: { enableNotifications?: boolean }) {
  if (captureStarting() || activeCapture() !== null) {
    return;
  }

  captureStarting.set(true);
  try {
    if (!(await ensureScreenPermission())) return;
    const res = await RpicApi.captureFullscreenToFile();
    permissionGuide.set(null);
    addDirectCapturePreviewCard(res, res.displayX + 40, res.displayY + 40);
  } catch (err) {
    await handleCaptureFailure("全屏截图失败", err, options?.enableNotifications !== false);
  } finally {
    captureStarting.set(false);
  }
}

export async function triggerRepeatCapture(options?: { enableNotifications?: boolean }) {
  if (captureStarting() || activeCapture() !== null) {
    return;
  }
  const rect = lastCaptureRect();
  if (!rect) {
    if (options?.enableNotifications !== false) {
      try {
        await Notifications.show({
          id: `rpic-repeat-empty-${Date.now()}`,
          title: "暂无上次截图选区",
          body: "请先进行一次区域截图，之后即可一键重复截取相同位置",
        });
      } catch {
        // ignore
      }
    }
    return;
  }

  captureStarting.set(true);
  try {
    if (!(await ensureScreenPermission())) return;
    const res =
      rect.displayId !== undefined
        ? await RpicApi.captureRegionOnDisplayToFile(
            rect.displayId,
            rect.x,
            rect.y,
            rect.width,
            rect.height
          )
        : await RpicApi.captureRegionToFile(rect.x, rect.y, rect.width, rect.height);
    permissionGuide.set(null);
    // `res.displayX/Y` is the captured display's origin and `rect` is display-local.
    addDirectCapturePreviewCard(res, res.displayX + rect.x, res.displayY + rect.y);
  } catch (err) {
    await handleCaptureFailure("重复选区截图失败", err, options?.enableNotifications !== false);
  } finally {
    captureStarting.set(false);
  }
}

export async function triggerClipboardEdit(options?: { enableNotifications?: boolean }) {
  try {
    const saved = await RpicApi.saveClipboardImageToTempFile();
    openEditorWithItem({
      id: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      path: saved.path,
      fileUri: saved.fileUri,
      pixelWidth: saved.pixelWidth,
      pixelHeight: saved.pixelHeight,
      logicalWidth: saved.logicalWidth,
      logicalHeight: saved.logicalHeight,
      originX: 120,
      originY: 120,
    });
  } catch (err) {
    if (options?.enableNotifications !== false) {
      try {
        await Notifications.show({
          id: `rpic-clip-ed-err-${Date.now()}`,
          title: "无法打开剪贴板图片",
          body: String(err).replace(/^Error:\s*/i, ""),
        });
      } catch {
        // ignore
      }
    }
  }
}
