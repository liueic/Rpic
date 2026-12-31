import { Notifications, signal } from "nsh";
import {
  RpicApi,
  type CapturedDisplay,
  type ScreenPermissionStatus,
} from "../api/rpicApi";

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
export const captureStarting = signal(false);
export const permissionGuide = signal<ScreenPermissionStatus | null>(null);
export const previewCards = signal<PreviewCardItem[]>([]);
export const pinnedItems = signal<PinItem[]>([]);
export const activeEditor = signal<EditorItem | null>(null);

export function closeCaptureSession() {
  const cur = activeCapture();
  if (cur) {
    activeCapture.set(null);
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
  // Close any previous editor temp file cleanly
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

export async function triggerScreenCapture(options?: { enableNotifications?: boolean }) {
  if (captureStarting() || activeCapture() !== null) {
    return;
  }

  captureStarting.set(true);
  try {
    const perm = RpicApi.checkScreenPermission();
    if (!perm.granted) {
      // Request once so macOS adds Rpic to the Screen Recording list in System Settings
      if (perm.canRequest) {
        RpicApi.requestScreenPermission();
      }
      const after = RpicApi.checkScreenPermission();
      if (!after.granted) {
        permissionGuide.set(after);
        return;
      }
    }

    const captured = await RpicApi.startCaptureSession();
    permissionGuide.set(null);
    activeCapture.set(captured);
  } catch (err) {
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

    if (options?.enableNotifications !== false) {
      try {
        await Notifications.show({
          id: `rpic-capture-err-${Date.now()}`,
          title: "截图启动失败",
          body: msg.replace(/^Error:\s*/i, ""),
        });
      } catch {
        // Ignore when notification capability is unavailable
      }
    }
  } finally {
    captureStarting.set(false);
  }
}
