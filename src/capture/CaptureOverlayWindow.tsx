import {
  Canvas,
  cleanup,
  Clipboard,
  Image,
  keymap,
  Notifications,
  signal,
  Text,
  View,
  type CanvasRenderingContext2D,
  type CanvasSize,
  type ViewStyle,
} from "nsh";
import { Button } from "nsh/base";
import { FileDialog, Window } from "nsh/desktop";
import {
  RpicApi,
  type AppSettings,
  type CapturedDisplay,
  type LoupeSample,
  type RulerMeasurement,
  type WindowRect,
} from "../api/rpicApi";
import type { UploadBatchSummary } from "../pages/UploadPage";
import { NativeIcon } from "../ui/NativeIcon";
import {
  activeCapture,
  activeCaptureIntent,
  addPinItem,
  addPreviewCard,
  closeCaptureSession,
  openEditorWithItem,
  previewCards,
  rememberCaptureRect,
  type CaptureIntent,
} from "./captureState";
import { computePreviewCardLayout } from "./CapturePreviewWindow";

export interface CaptureOverlayWindowProps {
  activeProfileId: () => string;
  activeProfileName: () => string;
  settings: () => AppSettings;
  onUploaded: (summary?: UploadBatchSummary) => Promise<void>;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type HandleId = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
type InteractionMode = "hover" | "creating" | "selected" | "moving" | "resizing";

const HANDLE_RADIUS = 5;
const HANDLE_HIT_RADIUS = 10;
const MIN_SELECTION_SIZE = 6;
const LOUPE_RADIUS = 7; // 15x15 grid
const RULER_THRESHOLDS = [6, 12, 16, 26, 44] as const;

type RulerUnitMode = "logical" | "physical";

function formatRulerNumber(val: number): string {
  const rounded = Math.round(val * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function drawRulerBadge(
  cx: CanvasRenderingContext2D,
  text: string,
  centerX: number,
  centerY: number,
  bgColor: string,
  canvasW: number,
  canvasH: number
) {
  cx.save();
  cx.font = "600 11px -apple-system, BlinkMacSystemFont, 'SF Mono', Menlo, monospace";
  const tw = Math.ceil(cx.measureText(text).width);
  const padX = 6;
  const h = 20;
  const w = tw + padX * 2;
  const x = clamp(centerX - w / 2, 6, Math.max(6, canvasW - w - 6));
  const y = clamp(centerY - h / 2, 6, Math.max(6, canvasH - h - 6));

  cx.beginPath();
  cx.roundRect(x, y, w, h, 6);
  cx.fillStyle = bgColor;
  cx.fill();
  cx.strokeStyle = "rgba(255, 255, 255, 0.28)";
  cx.lineWidth = 0.75;
  cx.stroke();

  cx.fillStyle = "#FFFFFF";
  cx.textBaseline = "middle";
  cx.textAlign = "center";
  cx.fillText(text, x + w / 2, y + h / 2 + 0.5);
  cx.restore();
}

function drawRulerOverlay(
  cx: CanvasRenderingContext2D,
  m: RulerMeasurement,
  unitMode: RulerUnitMode,
  accent: string,
  tintRgba: string,
  borderRgba: string,
  canvasW: number,
  canvasH: number
) {
  const wSpan = Math.max(0, m.right - m.left);
  const hSpan = Math.max(0, m.bottom - m.top);
  const tickHalf = 5.5;

  cx.save();

  // 1. Subtle enclosed bounding region highlight
  if (wSpan >= 2 && hSpan >= 2) {
    cx.fillStyle = tintRgba;
    cx.fillRect(m.left, m.top, wSpan, hSpan);
    cx.setLineDash([4, 3]);
    cx.strokeStyle = borderRgba;
    cx.lineWidth = 1;
    cx.strokeRect(m.left + 0.5, m.top + 0.5, Math.max(0, wSpan - 1), Math.max(0, hSpan - 1));
    cx.setLineDash([]);
  }

  // 2. White contrast halo behind the 4-way rays so redlines stay readable on any UI color
  cx.strokeStyle = "rgba(255, 255, 255, 0.72)";
  cx.lineWidth = 3;
  cx.beginPath();
  cx.moveTo(m.left, m.cursorY);
  cx.lineTo(m.right, m.cursorY);
  cx.moveTo(m.cursorX, m.top);
  cx.lineTo(m.cursorX, m.bottom);
  cx.stroke();

  // 3. Crisp primary redlines & perpendicular T-cap end ticks
  cx.strokeStyle = accent;
  cx.lineWidth = 1.5;
  cx.beginPath();
  // Horizontal ray
  cx.moveTo(m.left, m.cursorY);
  cx.lineTo(m.right, m.cursorY);
  if (m.hitLeft) {
    cx.moveTo(m.left + 0.5, m.cursorY - tickHalf);
    cx.lineTo(m.left + 0.5, m.cursorY + tickHalf);
  }
  if (m.hitRight) {
    cx.moveTo(m.right - 0.5, m.cursorY - tickHalf);
    cx.lineTo(m.right - 0.5, m.cursorY + tickHalf);
  }
  // Vertical ray
  cx.moveTo(m.cursorX, m.top);
  cx.lineTo(m.cursorX, m.bottom);
  if (m.hitTop) {
    cx.moveTo(m.cursorX - tickHalf, m.top + 0.5);
    cx.lineTo(m.cursorX + tickHalf, m.top + 0.5);
  }
  if (m.hitBottom) {
    cx.moveTo(m.cursorX - tickHalf, m.bottom - 0.5);
    cx.lineTo(m.cursorX + tickHalf, m.bottom - 0.5);
  }
  cx.stroke();

  // 4. Center reticle dot
  cx.beginPath();
  cx.arc(m.cursorX, m.cursorY, 3, 0, Math.PI * 2);
  cx.fillStyle = "#FFFFFF";
  cx.fill();
  cx.strokeStyle = accent;
  cx.lineWidth = 1.5;
  cx.stroke();

  // 5. Width & Height dimension pills placed cleanly without colliding
  const wLabel =
    unitMode === "physical" ? `${m.pixelWidth}px` : `${formatRulerNumber(m.width)}`;
  const hLabel =
    unitMode === "physical" ? `${m.pixelHeight}px` : `${formatRulerNumber(m.height)}`;

  const hMidX = (m.left + m.right) / 2;
  const hBadgeY = m.cursorY > 34 ? m.cursorY - 16 : m.cursorY + 16;
  drawRulerBadge(cx, wLabel, hMidX, hBadgeY, accent, canvasW, canvasH);

  let vMidY = (m.top + m.bottom) / 2;
  let vBadgeX = m.cursorX + 24;
  if (vBadgeX + 28 > canvasW) vBadgeX = m.cursorX - 24;
  // Avoid overlapping the horizontal width pill when cursor is near the center
  if (Math.abs(vMidY - hBadgeY) < 22 && Math.abs(vBadgeX - hMidX) < 42) {
    vMidY = m.cursorY + 18;
  }
  drawRulerBadge(cx, hLabel, vBadgeX, vMidY, accent, canvasW, canvasH);

  cx.restore();
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function normalizeRect(x0: number, y0: number, x1: number, y1: number, maxW: number, maxH: number): Rect {
  const left = clamp(Math.min(x0, x1), 0, maxW);
  const top = clamp(Math.min(y0, y1), 0, maxH);
  const right = clamp(Math.max(x0, x1), 0, maxW);
  const bottom = clamp(Math.max(y0, y1), 0, maxH);
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function hitTestWindow(windows: WindowRect[], x: number, y: number): WindowRect | null {
  for (let i = 0; i < windows.length; i += 1) {
    const w = windows[i];
    if (x >= w.x && x <= w.x + w.width && y >= w.y && y <= w.y + w.height) {
      return w;
    }
  }
  return null;
}

function getHandlePoints(r: Rect): { id: HandleId; x: number; y: number }[] {
  const mx = r.x + r.width / 2;
  const my = r.y + r.height / 2;
  const rx = r.x + r.width;
  const by = r.y + r.height;
  return [
    { id: "nw", x: r.x, y: r.y },
    { id: "n", x: mx, y: r.y },
    { id: "ne", x: rx, y: r.y },
    { id: "e", x: rx, y: my },
    { id: "se", x: rx, y: by },
    { id: "s", x: mx, y: by },
    { id: "sw", x: r.x, y: by },
    { id: "w", x: r.x, y: my },
  ];
}

function hitTestHandle(r: Rect, x: number, y: number): HandleId | null {
  for (const h of getHandlePoints(r)) {
    if (Math.hypot(x - h.x, y - h.y) <= HANDLE_HIT_RADIUS) {
      return h.id;
    }
  }
  return null;
}

function pointInRect(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
}

function cursorForHandle(handle: HandleId | null): ViewStyle["cursor"] {
  switch (handle) {
    case "nw":
    case "se":
      return "nwse-resize";
    case "ne":
    case "sw":
      return "nesw-resize";
    case "n":
    case "s":
      return "ns-resize";
    case "e":
    case "w":
      return "ew-resize";
    default:
      return "crosshair";
  }
}

function drawDimMask(cx: CanvasRenderingContext2D, size: CanvasSize, hole: Rect | null, alpha: number) {
  cx.fillStyle = `rgba(0, 0, 0, ${alpha})`;
  if (!hole || hole.width < 1 || hole.height < 1) {
    cx.fillRect(0, 0, size.width, size.height);
    return;
  }
  const rx = hole.x + hole.width;
  const by = hole.y + hole.height;
  // Top strip
  if (hole.y > 0) cx.fillRect(0, 0, size.width, hole.y);
  // Bottom strip
  if (by < size.height) cx.fillRect(0, by, size.width, size.height - by);
  // Left strip
  if (hole.x > 0) cx.fillRect(0, hole.y, hole.x, hole.height);
  // Right strip
  if (rx < size.width) cx.fillRect(rx, hole.y, size.width - rx, hole.height);
}

function drawPillLabel(
  cx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  canvasW: number,
  canvasH: number
) {
  cx.font = "500 11.5px -apple-system, BlinkMacSystemFont, 'SF Mono', Menlo, monospace";
  const metrics = cx.measureText(text);
  const padX = 9;
  const h = 23;
  const w = Math.ceil(metrics.width) + padX * 2;
  const px = clamp(x, 8, Math.max(8, canvasW - w - 8));
  const py = clamp(y, 8, Math.max(8, canvasH - h - 8));

  cx.save();
  cx.beginPath();
  cx.roundRect(px, py, w, h, 11.5);
  cx.fillStyle = "rgba(24, 24, 28, 0.86)";
  cx.fill();
  cx.strokeStyle = "rgba(255, 255, 255, 0.16)";
  cx.lineWidth = 0.75;
  cx.stroke();
  cx.fillStyle = "#FFFFFF";
  cx.textBaseline = "middle";
  cx.textAlign = "left";
  cx.fillText(text, px + padX, py + h / 2 + 0.5);
  cx.restore();
}

function drawLoupe(
  cx: CanvasRenderingContext2D,
  sample: LoupeSample,
  cursorX: number,
  cursorY: number,
  canvasW: number,
  canvasH: number
) {
  const grid = sample.gridSize;
  if (grid <= 0 || sample.rgb.length < grid * grid * 3) return;

  const cellPx = 9;
  const gridBox = grid * cellPx; // 135px for 15x15
  const cardPad = 8;
  const infoH = 44;
  const cardW = gridBox + cardPad * 2;
  const cardH = gridBox + cardPad * 2 + infoH;

  let lx = cursorX + 22;
  let ly = cursorY + 22;
  if (lx + cardW > canvasW - 12) lx = cursorX - cardW - 22;
  if (ly + cardH > canvasH - 12) ly = cursorY - cardH - 22;
  lx = clamp(lx, 12, Math.max(12, canvasW - cardW - 12));
  ly = clamp(ly, 12, Math.max(12, canvasH - cardH - 12));

  cx.save();
  // Card shell
  cx.beginPath();
  cx.roundRect(lx, ly, cardW, cardH, 12);
  cx.fillStyle = "rgba(20, 21, 25, 0.92)";
  cx.fill();
  cx.strokeStyle = "rgba(255, 255, 255, 0.22)";
  cx.lineWidth = 1;
  cx.stroke();

  const gx = lx + cardPad;
  const gy = ly + cardPad;

  // Clip inner pixel grid to rounded rect
  cx.save();
  cx.beginPath();
  cx.roundRect(gx, gy, gridBox, gridBox, 6);
  cx.clip();

  const rgb = sample.rgb;
  for (let row = 0; row < grid; row += 1) {
    for (let col = 0; col < grid; col += 1) {
      const idx = (row * grid + col) * 3;
      cx.fillStyle = `rgb(${rgb[idx]}, ${rgb[idx + 1]}, ${rgb[idx + 2]})`;
      cx.fillRect(gx + col * cellPx, gy + row * cellPx, cellPx, cellPx);
    }
  }

  // Subtle pixel gridlines
  cx.strokeStyle = "rgba(255, 255, 255, 0.10)";
  cx.lineWidth = 0.5;
  cx.beginPath();
  for (let i = 1; i < grid; i += 1) {
    const pos = i * cellPx;
    cx.moveTo(gx + pos, gy);
    cx.lineTo(gx + pos, gy + gridBox);
    cx.moveTo(gx, gy + pos);
    cx.lineTo(gx + gridBox, gy + pos);
  }
  cx.stroke();

  // Center pixel reticle
  const centerIdx = Math.floor(grid / 2);
  const rx = gx + centerIdx * cellPx;
  const ry = gy + centerIdx * cellPx;
  cx.strokeStyle = "#FFFFFF";
  cx.lineWidth = 1.5;
  cx.strokeRect(rx + 0.5, ry + 0.5, cellPx - 1, cellPx - 1);
  cx.strokeStyle = "#0A84FF";
  cx.lineWidth = 1;
  cx.strokeRect(rx - 0.5, ry - 0.5, cellPx + 1, cellPx + 1);
  cx.restore();

  // Bottom color & coordinates info bar
  const infoY = gy + gridBox + 9;
  // Color swatch
  cx.beginPath();
  cx.roundRect(gx, infoY + 2, 16, 16, 4);
  cx.fillStyle = sample.hex;
  cx.fill();
  cx.strokeStyle = "rgba(255, 255, 255, 0.45)";
  cx.lineWidth = 1;
  cx.stroke();

  // HEX code
  cx.fillStyle = "#FFFFFF";
  cx.font = "600 12px -apple-system, BlinkMacSystemFont, 'SF Mono', Menlo, monospace";
  cx.textBaseline = "middle";
  cx.textAlign = "left";
  cx.fillText(sample.hex, gx + 23, infoY + 10);

  // Coords + shortcut hint
  cx.fillStyle = "rgba(255, 255, 255, 0.68)";
  cx.font = "400 10px -apple-system, BlinkMacSystemFont, 'SF Mono', Menlo, monospace";
  cx.fillText(`${sample.pixelX}, ${sample.pixelY} · Tab 复制`, gx, infoY + 30);

  cx.restore();
}

function CaptureOverlayContent(props: {
  session: CapturedDisplay;
  intent: CaptureIntent;
  activeProfileId: () => string;
  activeProfileName: () => string;
  settings: () => AppSettings;
  onUploaded: (summary?: UploadBatchSummary) => Promise<void>;
}) {
  const s = props.session;
  const isOcrMode = props.intent === "ocr";
  const accentColor = isOcrMode ? "#5E5CE6" : "#0A84FF";
  const mode = signal<InteractionMode>("hover");
  const selection = signal<Rect | null>(null);
  const hoveredWin = signal<WindowRect | null>(null);
  const cursor = signal<{ x: number; y: number } | null>(null);
  const frameReady = signal(false);
  const loupeEnabled = signal(true);
  const loupeSample = signal<LoupeSample | null>(null);
  const rulerActive = signal(false);
  const rulerUnit = signal<RulerUnitMode>("logical");
  const rulerThresholdIdx = signal(2); // index into RULER_THRESHOLDS -> default 16
  const rulerLive = signal<RulerMeasurement | null>(null);
  const pinnedRulers = signal<RulerMeasurement[]>([]);
  const hoverHandle = signal<HandleId | null>(null);
  const busyAction = signal<"confirm" | "edit" | "ocr" | "upload" | "copy" | "pin" | "save" | null>(null);
  const toastMessage = signal<string | null>(null);

  let dragStart = { x: 0, y: 0 };
  let dragMoved = false;
  let dragOriginRect: Rect | null = null;
  let activeHandle: HandleId | null = null;
  let lastSampleKey = "";
  let lastRulerKey = "";
  let preRulerLoupeEnabled = true;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  // Safety fallback in case an already-cached image or headless runner skips onLoad
  const frameReadyFallbackTimer = setTimeout(() => {
    frameReady.set(true);
  }, 240);

  cleanup(() => {
    clearTimeout(frameReadyFallbackTimer);
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  });

  function showToast(msg: string, durationMs = 1500) {
    toastMessage.set(msg);
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastMessage.set(null);
      toastTimer = null;
    }, durationMs);
  }

  function updateLoupe(x: number, y: number) {
    if (!loupeEnabled()) return;
    const px = Math.round(x * s.scaleFactor);
    const py = Math.round(y * s.scaleFactor);
    const key = `${px},${py}`;
    if (key === lastSampleKey) return;
    lastSampleKey = key;
    const sampled = RpicApi.sampleCaptureLoupe(s.sessionId, x, y, LOUPE_RADIUS);
    if (sampled) {
      loupeSample.set(sampled);
    }
  }

  function currentRulerThreshold(): number {
    return RULER_THRESHOLDS[rulerThresholdIdx()] ?? 16;
  }

  function updateRuler(x: number, y: number, force = false) {
    if (!rulerActive()) return;
    const thresh = currentRulerThreshold();
    const px = Math.round(x * s.scaleFactor);
    const py = Math.round(y * s.scaleFactor);
    const key = `${px},${py},${thresh}`;
    if (!force && key === lastRulerKey) return;
    lastRulerKey = key;
    const measured = RpicApi.measureCaptureRuler(s.sessionId, x, y, thresh);
    if (measured) {
      rulerLive.set(measured);
    }
  }

  function toggleRulerMode() {
    if (busyAction()) return;
    const next = !rulerActive();
    rulerActive.set(next);
    if (next) {
      preRulerLoupeEnabled = loupeEnabled();
      loupeEnabled.set(false);
      selection.set(null);
      hoveredWin.set(null);
      mode.set("hover");
      lastRulerKey = "";
      const cur = cursor();
      if (cur) {
        updateRuler(cur.x, cur.y, true);
      }
      showToast("已开启像素标尺 · 悬停自动吸附边缘，单击固定标尺", 1800);
    } else {
      loupeEnabled.set(preRulerLoupeEnabled);
      rulerLive.set(null);
      pinnedRulers.set([]);
      lastRulerKey = "";
      showToast("已退出像素标尺", 1200);
    }
  }

  function adjustRulerSensitivity(delta: number) {
    if (!rulerActive()) return;
    const nextIdx = clamp(rulerThresholdIdx() + delta, 0, RULER_THRESHOLDS.length - 1);
    if (nextIdx === rulerThresholdIdx()) return;
    rulerThresholdIdx.set(nextIdx);
    const labels = ["极高", "较高", "标准", "宽松", "仅强边"];
    showToast(`边缘灵敏度：${labels[nextIdx]} (Δ≥${RULER_THRESHOLDS[nextIdx]})`, 1200);
    const cur = cursor();
    if (cur) {
      updateRuler(cur.x, cur.y, true);
    }
  }

  async function handleCopyRulerDimension() {
    const m = rulerLive() ?? pinnedRulers()[pinnedRulers().length - 1];
    if (!m) return;
    const text =
      rulerUnit() === "physical"
        ? `${m.pixelWidth} × ${m.pixelHeight}px`
        : `${formatRulerNumber(m.width)} × ${formatRulerNumber(m.height)}`;
    try {
      await Clipboard.writeText(text);
      showToast(`已复制尺寸 ${text}`);
    } catch {
      showToast("复制尺寸失败");
    }
  }

  function convertRulerToSelection() {
    const m = rulerLive();
    if (!m) return;
    const w = m.right - m.left;
    const h = m.bottom - m.top;
    if (w < MIN_SELECTION_SIZE || h < MIN_SELECTION_SIZE) return;
    rulerActive.set(false);
    loupeEnabled.set(preRulerLoupeEnabled);
    rulerLive.set(null);
    pinnedRulers.set([]);
    selection.set({ x: m.left, y: m.top, width: w, height: h });
    mode.set("selected");
  }

  async function notify(title: string, body: string) {
    if (!props.settings().enableNotifications) return;
    try {
      await Notifications.show({
        id: `rpic-cap-${Date.now()}`,
        title,
        body,
      });
    } catch {
      // ignore if notifications unavailable
    }
  }

  async function handleCopyHex() {
    const sample = loupeSample();
    if (!sample) return;
    try {
      await Clipboard.writeText(sample.hex);
      showToast(`已复制色值 ${sample.hex}`);
    } catch {
      showToast("复制色值失败");
    }
  }

  async function handleCopyImage() {
    const r = selection();
    if (!r || r.width < 2 || r.height < 2 || busyAction()) return;
    rememberCaptureRect({ ...r, displayId: s.displayId });
    busyAction.set("copy");
    try {
      const { pixelWidth, pixelHeight } = await RpicApi.cropCaptureToClipboard(
        s.sessionId,
        r.x,
        r.y,
        r.width,
        r.height
      );
      closeCaptureSession();
      await notify("已复制截图到剪贴板", `${pixelWidth} × ${pixelHeight} px`);
    } catch (err) {
      showToast(`复制失败：${String(err).replace(/^Error:\s*/i, "")}`, 2600);
    } finally {
      busyAction.set(null);
    }
  }

  async function handleConfirmToPreviewCard() {
    const r = selection();
    if (!r || r.width < 2 || r.height < 2 || busyAction()) return;
    rememberCaptureRect({ ...r, displayId: s.displayId });
    busyAction.set("confirm");
    try {
      const saved = await RpicApi.cropCaptureToFile(
        s.sessionId,
        r.x,
        r.y,
        r.width,
        r.height,
        ""
      );
      const layout = computePreviewCardLayout(r.width, r.height);
      const existingCount = previewCards().length;
      const cascade = (existingCount % 5) * 24;
      const cardX = Math.round(
        clamp(s.x + s.width - layout.cardWidth - 28 - cascade, s.x + 16, s.x + s.width - layout.cardWidth - 16)
      );
      const cardY = Math.round(
        clamp(s.y + 72 + cascade, s.y + 36, s.y + s.height - layout.cardHeight - 24)
      );
      addPreviewCard({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        path: saved.path,
        fileUri: saved.fileUri,
        pixelWidth: saved.pixelWidth,
        pixelHeight: saved.pixelHeight,
        logicalWidth: r.width,
        logicalHeight: r.height,
        cardX,
        cardY,
        selectionOriginX: Math.round(s.x + r.x),
        selectionOriginY: Math.round(s.y + r.y),
        createdAt: Date.now(),
      });
      closeCaptureSession();
    } catch (err) {
      showToast(`生成预览卡失败：${String(err).replace(/^Error:\s*/i, "")}`, 2600);
    } finally {
      busyAction.set(null);
    }
  }

  async function handleEditSelection() {
    const r = selection();
    if (!r || r.width < 2 || r.height < 2 || busyAction()) return;
    rememberCaptureRect({ ...r, displayId: s.displayId });
    busyAction.set("edit");
    try {
      const saved = await RpicApi.cropCaptureToFile(
        s.sessionId,
        r.x,
        r.y,
        r.width,
        r.height,
        ""
      );
      openEditorWithItem({
        id: `ed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        path: saved.path,
        fileUri: saved.fileUri,
        pixelWidth: saved.pixelWidth,
        pixelHeight: saved.pixelHeight,
        logicalWidth: r.width,
        logicalHeight: r.height,
        originX: Math.round(s.x + r.x),
        originY: Math.round(s.y + r.y),
      });
      closeCaptureSession();
    } catch (err) {
      showToast(`打开标注编辑器失败：${String(err).replace(/^Error:\s*/i, "")}`, 2600);
    } finally {
      busyAction.set(null);
    }
  }

  async function handleOcrSelection() {
    const r = selection();
    if (!r || r.width < 2 || r.height < 2 || busyAction()) return;
    rememberCaptureRect({ ...r, displayId: s.displayId });
    busyAction.set("ocr");
    showToast("正在离线识别文字 / 二维码…", 8000);
    try {
      const res = await RpicApi.visionOcrSessionCrop(s.sessionId, r.x, r.y, r.width, r.height);
      if (!res.supported) {
        showToast("当前系统暂不支持离线 OCR", 2200);
        return;
      }
      const qrPayloads = res.barcodes.map((b) => b.payload.trim()).filter(Boolean);
      const output = res.text.trim() || qrPayloads.join("\n");
      if (!output) {
        showToast("选区内未检测到文字或二维码", 2200);
        return;
      }
      await Clipboard.writeText(output);
      closeCaptureSession();
      await notify(
        res.text.trim() ? `已识别并复制 ${res.lines.length} 行文字` : "已识别并复制二维码内容",
        output.length > 90 ? `${output.slice(0, 90)}…` : output
      );
    } catch (err) {
      showToast(`识别失败：${String(err).replace(/^Error:\s*/i, "")}`, 2600);
    } finally {
      busyAction.set(null);
    }
  }

  async function handlePinSelection() {
    const r = selection();
    if (!r || r.width < 2 || r.height < 2 || busyAction()) return;
    rememberCaptureRect({ ...r, displayId: s.displayId });
    busyAction.set("pin");
    try {
      const saved = await RpicApi.cropCaptureToFile(
        s.sessionId,
        r.x,
        r.y,
        r.width,
        r.height,
        ""
      );
      addPinItem({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        path: saved.path,
        fileUri: saved.fileUri,
        pixelWidth: saved.pixelWidth,
        pixelHeight: saved.pixelHeight,
        logicalWidth: r.width,
        logicalHeight: r.height,
        originX: Math.round(s.x + r.x),
        originY: Math.round(s.y + r.y),
        createdAt: Date.now(),
      });
      closeCaptureSession();
    } catch (err) {
      showToast(`贴图失败：${String(err).replace(/^Error:\s*/i, "")}`, 2600);
    } finally {
      busyAction.set(null);
    }
  }

  async function handleSaveImage() {
    const r = selection();
    if (!r || r.width < 2 || r.height < 2 || busyAction()) return;
    rememberCaptureRect({ ...r, displayId: s.displayId });
    busyAction.set("save");
    try {
      const now = new Date();
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(
        now.getDate()
      ).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(
        now.getMinutes()
      ).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
      const dest = await FileDialog.saveFile({
        title: "保存截图",
        fileName: `Rpic-${stamp}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!dest) {
        busyAction.set(null);
        return;
      }
      const saved = await RpicApi.cropCaptureToFile(
        s.sessionId,
        r.x,
        r.y,
        r.width,
        r.height,
        dest
      );
      closeCaptureSession();
      await notify("截图已保存", `${saved.pixelWidth} × ${saved.pixelHeight} px · ${saved.path}`);
    } catch (err) {
      showToast(`保存失败：${String(err).replace(/^Error:\s*/i, "")}`, 2600);
    } finally {
      busyAction.set(null);
    }
  }

  async function handleUploadSelection() {
    const r = selection();
    if (!r || r.width < 2 || r.height < 2 || busyAction()) return;
    rememberCaptureRect({ ...r, displayId: s.displayId });
    const profileId = props.activeProfileId();
    if (!profileId) {
      showToast("尚未配置图床，请先在主窗口添加图床配置", 2800);
      return;
    }

    busyAction.set("upload");
    try {
      const fmt = props.settings().defaultLinkFormat;
      const customTpl = props.settings().customLinkTemplate;
      const outcome = await RpicApi.cropCaptureAndUpload(
        s.sessionId,
        r.x,
        r.y,
        r.width,
        r.height,
        profileId,
        fmt
      );
      const formatted = RpicApi.formatLink(
        fmt,
        outcome.item.publicUrl,
        outcome.item.originalName,
        customTpl
      );
      const autoCopied = props.settings().autoCopy;
      if (autoCopied) {
        await Clipboard.writeText(formatted);
      }
      closeCaptureSession();
      await props.onUploaded({
        succeededCount: 1,
        totalCount: 1,
        deduplicatedCount: outcome.wasDeduplicated ? 1 : 0,
        profileName: props.activeProfileName() || outcome.item.profileName,
        autoCopied,
        linkFormat: fmt,
        firstItemName: outcome.item.originalName,
      });
    } catch (err) {
      showToast(`上传失败：${String(err).replace(/^Error:\s*/i, "")}`, 3000);
    } finally {
      busyAction.set(null);
    }
  }

  function nudgeSelection(dx: number, dy: number) {
    const r = selection();
    if (!r) return;
    selection.set({
      x: clamp(r.x + dx, 0, Math.max(0, s.width - r.width)),
      y: clamp(r.y + dy, 0, Math.max(0, s.height - r.height)),
      width: r.width,
      height: r.height,
    });
  }

  function applyResize(origin: Rect, handle: HandleId, x: number, y: number, lockSquare: boolean): Rect {
    let left = origin.x;
    let top = origin.y;
    let right = origin.x + origin.width;
    let bottom = origin.y + origin.height;

    if (handle.includes("w")) left = clamp(x, 0, right - MIN_SELECTION_SIZE);
    if (handle.includes("e")) right = clamp(x, left + MIN_SELECTION_SIZE, s.width);
    if (handle.includes("n")) top = clamp(y, 0, bottom - MIN_SELECTION_SIZE);
    if (handle.includes("s")) bottom = clamp(y, top + MIN_SELECTION_SIZE, s.height);

    if (lockSquare && handle.length === 2) {
      const side = Math.max(right - left, bottom - top);
      if (handle.includes("w")) left = Math.max(0, right - side);
      else right = Math.min(s.width, left + side);
      if (handle.includes("n")) top = Math.max(0, bottom - side);
      else bottom = Math.min(s.height, top + side);
    }

    return {
      x: left,
      y: top,
      width: Math.max(MIN_SELECTION_SIZE, right - left),
      height: Math.max(MIN_SELECTION_SIZE, bottom - top),
    };
  }

  // Shottr-aligned keyboard shortcuts while capture overlay is focused
  cleanup(
    keymap.bind("escape", () => {
      closeCaptureSession();
    })
  );
  cleanup(
    keymap.bind("tab", () => {
      void handleCopyHex();
    })
  );
  cleanup(
    keymap.bind("l", () => {
      loupeEnabled.update((v) => !v);
    })
  );
  cleanup(
    keymap.bind("r", () => {
      toggleRulerMode();
    })
  );
  cleanup(
    keymap.bind("u", () => {
      if (!rulerActive()) return;
      const next: RulerUnitMode = rulerUnit() === "logical" ? "physical" : "logical";
      rulerUnit.set(next);
      showToast(
        next === "logical"
          ? "标尺单位：逻辑像素 (1x / CSS px)"
          : `标尺单位：物理像素 (${s.scaleFactor.toFixed(0)}x Retina px)`,
        1400
      );
    })
  );
  cleanup(
    keymap.bind("c", () => {
      if (rulerActive()) {
        void handleCopyRulerDimension();
      }
    })
  );
  cleanup(
    keymap.bind("[", () => {
      adjustRulerSensitivity(-1);
    })
  );
  cleanup(
    keymap.bind("]", () => {
      adjustRulerSensitivity(1);
    })
  );
  cleanup(
    keymap.bind("backspace", () => {
      if (rulerActive() && pinnedRulers().length > 0) {
        pinnedRulers.update((prev) => prev.slice(0, -1));
      }
    })
  );
  cleanup(
    keymap.bind("p", () => {
      if (rulerActive()) return;
      void handlePinSelection();
    })
  );
  cleanup(
    keymap.bind("e", () => {
      if (rulerActive()) return;
      void handleEditSelection();
    })
  );
  cleanup(
    keymap.bind("o", () => {
      if (rulerActive()) return;
      void handleOcrSelection();
    })
  );
  cleanup(
    keymap.bind("enter", () => {
      if (rulerActive()) {
        convertRulerToSelection();
        return;
      }
      void handleConfirmToPreviewCard();
    })
  );
  cleanup(
    keymap.bind("space", () => {
      if (rulerActive()) {
        convertRulerToSelection();
        return;
      }
      void handleConfirmToPreviewCard();
    })
  );
  cleanup(
    keymap.bind("mod+u", () => {
      void handleUploadSelection();
    })
  );
  cleanup(
    keymap.bind("mod+c", () => {
      void handleCopyImage();
    })
  );
  cleanup(
    keymap.bind("mod+s", () => {
      void handleSaveImage();
    })
  );
  cleanup(keymap.bind("left", () => nudgeSelection(-1, 0)));
  cleanup(keymap.bind("right", () => nudgeSelection(1, 0)));
  cleanup(keymap.bind("up", () => nudgeSelection(0, -1)));
  cleanup(keymap.bind("down", () => nudgeSelection(0, 1)));
  cleanup(keymap.bind("shift+left", () => nudgeSelection(-10, 0)));
  cleanup(keymap.bind("shift+right", () => nudgeSelection(10, 0)));
  cleanup(keymap.bind("shift+up", () => nudgeSelection(0, -10)));
  cleanup(keymap.bind("shift+down", () => nudgeSelection(0, 10)));
  cleanup(keymap.bind("a", () => nudgeSelection(-1, 0)));
  cleanup(keymap.bind("d", () => nudgeSelection(1, 0)));
  cleanup(keymap.bind("w", () => nudgeSelection(0, -1)));
  cleanup(keymap.bind("s", () => nudgeSelection(0, 1)));

  function handlePointerDown(x: number, y: number) {
    if (busyAction()) return;
    cursor.set({ x, y });
    updateLoupe(x, y);

    if (rulerActive()) {
      updateRuler(x, y, true);
      const live = rulerLive();
      if (live) {
        pinnedRulers.update((prev) => [...prev.slice(-11), live]);
      }
      return;
    }

    const r = selection();
    if (mode() === "selected" && r) {
      const h = hitTestHandle(r, x, y);
      if (h) {
        activeHandle = h;
        dragOriginRect = { ...r };
        dragStart = { x, y };
        mode.set("resizing");
        return;
      }
      if (pointInRect(r, x, y)) {
        dragOriginRect = { ...r };
        dragStart = { x, y };
        mode.set("moving");
        return;
      }
    }

    // Begin new drag selection (or click-to-snap window if released without dragging)
    dragStart = { x, y };
    dragMoved = false;
    mode.set("creating");
  }

  function handlePointerMove(x: number, y: number, shiftHeld: boolean) {
    cursor.set({ x, y });

    if (rulerActive()) {
      updateRuler(x, y);
      updateLoupe(x, y);
      return;
    }

    const curMode = mode();

    if (curMode === "hover") {
      hoveredWin.set(hitTestWindow(s.windows, x, y));
      updateLoupe(x, y);
      return;
    }

    if (curMode === "creating") {
      updateLoupe(x, y);
      const dist = Math.hypot(x - dragStart.x, y - dragStart.y);
      if (dist >= 4) {
        dragMoved = true;
      }
      if (dragMoved) {
        let tx = x;
        let ty = y;
        if (shiftHeld) {
          const dx = x - dragStart.x;
          const dy = y - dragStart.y;
          const side = Math.max(Math.abs(dx), Math.abs(dy));
          tx = dragStart.x + Math.sign(dx || 1) * side;
          ty = dragStart.y + Math.sign(dy || 1) * side;
        }
        selection.set(normalizeRect(dragStart.x, dragStart.y, tx, ty, s.width, s.height));
      }
      return;
    }

    if (curMode === "moving" && dragOriginRect) {
      const dx = x - dragStart.x;
      const dy = y - dragStart.y;
      selection.set({
        x: clamp(dragOriginRect.x + dx, 0, Math.max(0, s.width - dragOriginRect.width)),
        y: clamp(dragOriginRect.y + dy, 0, Math.max(0, s.height - dragOriginRect.height)),
        width: dragOriginRect.width,
        height: dragOriginRect.height,
      });
      return;
    }

    if (curMode === "resizing" && dragOriginRect && activeHandle) {
      updateLoupe(x, y);
      selection.set(applyResize(dragOriginRect, activeHandle, x, y, shiftHeld));
      return;
    }

    if (curMode === "selected") {
      const r = selection();
      if (r) {
        hoverHandle.set(hitTestHandle(r, x, y));
      }
    }
  }

  function handlePointerUp(x: number, y: number, altHeld: boolean) {
    if (rulerActive()) return;
    const curMode = mode();

    if (curMode === "creating") {
      if (!dragMoved) {
        // Click without dragging: snap to the window under cursor!
        const win = hoveredWin() ?? hitTestWindow(s.windows, x, y);
        if (win) {
          selection.set({ x: win.x, y: win.y, width: win.width, height: win.height });
          mode.set("selected");
          if (isOcrMode) {
            void handleOcrSelection();
          } else if (props.settings().autoConfirmCapture && !altHeld) {
            void handleConfirmToPreviewCard();
          }
          return;
        }
        selection.set(null);
        mode.set("hover");
        return;
      }

      const r = selection();
      if (r && r.width >= MIN_SELECTION_SIZE && r.height >= MIN_SELECTION_SIZE) {
        mode.set("selected");
        if (isOcrMode) {
          void handleOcrSelection();
        } else if (props.settings().autoConfirmCapture && !altHeld) {
          void handleConfirmToPreviewCard();
        }
      } else {
        selection.set(null);
        mode.set("hover");
      }
      return;
    }

    if (curMode === "moving" || curMode === "resizing") {
      dragOriginRect = null;
      activeHandle = null;
      mode.set("selected");
    }
  }

  function handleContextMenu() {
    if (rulerActive()) {
      if (pinnedRulers().length > 0) {
        pinnedRulers.update((prev) => prev.slice(0, -1));
      } else {
        toggleRulerMode();
      }
      return;
    }
    if (mode() === "selected") {
      selection.set(null);
      mode.set("hover");
    } else {
      closeCaptureSession();
    }
  }

  const activeCursor = (): ViewStyle["cursor"] => {
    const m = mode();
    if (m === "moving") return "grabbing";
    if (m === "resizing") return cursorForHandle(activeHandle);
    if (m === "selected") {
      const h = hoverHandle();
      if (h) return cursorForHandle(h);
      const c = cursor();
      const r = selection();
      if (c && r && pointInRect(r, c.x, c.y)) return "grab";
    }
    return "crosshair";
  };

  // Compute toolbar anchor cleanly clamped inside display bounds
  const toolbarPlacement = () => {
    const r = selection();
    if (!r || mode() !== "selected") return null;
    const barW = 568;
    const barH = 42;
    const gap = 10;
    const x = clamp(r.x + r.width - barW, 12, Math.max(12, s.width - barW - 12));
    let y = r.y + r.height + gap;
    if (y + barH > s.height - 12) {
      y = r.y - barH - gap;
    }
    if (y < 12) {
      y = Math.max(12, r.y + r.height - barH - 12);
    }
    return { x: Math.round(x), y: Math.round(y) };
  };

  function drawOverlay(cx: CanvasRenderingContext2D, size: CanvasSize) {
    cx.clearRect(0, 0, size.width, size.height);
    if (!frameReady()) return;

    const curMode = mode();
    const sel = selection();
    const hov = curMode === "hover" ? hoveredWin() : null;
    const cur = cursor();
    const sample = loupeSample();

    // Pixel Ruler mode: zero dim mask so 1px borders and soft shadows stay crystal clear
    if (rulerActive()) {
      const unit = rulerUnit();
      for (const pinned of pinnedRulers()) {
        drawRulerOverlay(
          cx,
          pinned,
          unit,
          "#0A84FF",
          "rgba(10, 132, 255, 0.06)",
          "rgba(10, 132, 255, 0.42)",
          size.width,
          size.height
        );
      }
      const live = rulerLive();
      if (live) {
        drawRulerOverlay(
          cx,
          live,
          unit,
          "#FF375F",
          "rgba(255, 55, 95, 0.06)",
          "rgba(255, 55, 95, 0.42)",
          size.width,
          size.height
        );
      }
      if (loupeEnabled() && cur && sample) {
        drawLoupe(cx, sample, cur.x, cur.y, size.width, size.height);
      }
      return;
    }

    const activeRect: Rect | null =
      sel && sel.width >= 1 && sel.height >= 1
        ? sel
        : hov
          ? { x: hov.x, y: hov.y, width: hov.width, height: hov.height }
          : null;

    // 1. Soft dark dim outside selection / hovered window
    drawDimMask(cx, size, activeRect, activeRect ? 0.44 : 0.28);

    // 2. Full-screen subtle crosshair guides while hovering
    if (curMode === "hover" && cur) {
      cx.save();
      cx.strokeStyle = "rgba(255, 255, 255, 0.35)";
      cx.lineWidth = 0.75;
      cx.beginPath();
      cx.moveTo(cur.x, 0);
      cx.lineTo(cur.x, size.height);
      cx.moveTo(0, cur.y);
      cx.lineTo(size.width, cur.y);
      cx.stroke();
      cx.restore();
    }

    // 3. Hovered window highlight ring
    if (curMode === "hover" && hov) {
      cx.save();
      cx.strokeStyle = accentColor;
      cx.lineWidth = 2.5;
      cx.strokeRect(hov.x + 1, hov.y + 1, Math.max(0, hov.width - 2), Math.max(0, hov.height - 2));
      cx.restore();

      const pw = Math.round(hov.width * s.scaleFactor);
      const ph = Math.round(hov.height * s.scaleFactor);
      const snapHint = isOcrMode ? "单击识别文字" : "单击吸附";
      const label = hov.appName
        ? `${hov.appName} · ${pw} × ${ph} px · ${snapHint}`
        : `${pw} × ${ph} px · ${snapHint}`;
      drawPillLabel(cx, label, hov.x, hov.y - 31, size.width, size.height);
    }

    // 4. Active selection border + 8 resize handles + pixel dimension pill
    if (sel && sel.width >= 1 && sel.height >= 1) {
      cx.save();
      // Subtle outer white hairline for contrast on dark backgrounds
      cx.strokeStyle = "rgba(255, 255, 255, 0.85)";
      cx.lineWidth = 2;
      cx.strokeRect(sel.x, sel.y, sel.width, sel.height);
      // Primary crisp accent inner stroke
      cx.strokeStyle = accentColor;
      cx.lineWidth = 1.25;
      cx.strokeRect(sel.x + 0.5, sel.y + 0.5, Math.max(0, sel.width - 1), Math.max(0, sel.height - 1));

      if (curMode === "selected") {
        for (const h of getHandlePoints(sel)) {
          cx.beginPath();
          cx.arc(h.x, h.y, HANDLE_RADIUS, 0, Math.PI * 2);
          cx.fillStyle = "#FFFFFF";
          cx.fill();
          cx.strokeStyle = accentColor;
          cx.lineWidth = 1.5;
          cx.stroke();
        }
      }
      cx.restore();

      const pw = Math.round(sel.width * s.scaleFactor);
      const ph = Math.round(sel.height * s.scaleFactor);
      const scaleTag = s.scaleFactor > 1.05 ? ` (${s.scaleFactor.toFixed(0)}x)` : "";
      drawPillLabel(
        cx,
        `${pw} × ${ph} px${scaleTag}`,
        sel.x,
        sel.y >= 34 ? sel.y - 31 : sel.y + 8,
        size.width,
        size.height
      );
    }

    // 5. Precision 15x15 magnifying loupe + live HEX color picker
    const showLoupe =
      loupeEnabled() &&
      cur !== null &&
      sample !== null &&
      (curMode === "hover" || curMode === "creating" || curMode === "resizing");
    if (showLoupe && cur && sample) {
      drawLoupe(cx, sample, cur.x, cur.y, size.width, size.height);
    }
  }

  return (
    <View
      style={{
        position: "relative",
        width: s.width,
        height: s.height,
        overflow: "hidden",
        backgroundColor: "transparent",
      }}
    >
      {/* Frozen native Retina frame — fadeDuration={0} + transparent root prevents any black flash while decoding */}
      <Image
        src={s.previewUri}
        fadeDuration={0}
        onLoad={() => frameReady.set(true)}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: s.width,
          height: s.height,
          objectFit: "fill",
        }}
      />

      {/* Interactive 2D GPU overlay canvas */}
      <Canvas
        draw={drawOverlay}
        onPress={(e) => {
          const r = selection();
          if (e.clickCount >= 2 && mode() === "selected" && r && pointInRect(r, e.position.x, e.position.y)) {
            void handleConfirmToPreviewCard();
          }
        }}
        onPressDown={(e) => handlePointerDown(e.position.x, e.position.y)}
        onMouseMove={(e) => handlePointerMove(e.position.x, e.position.y, e.modifiers.shift)}
        onMouseUp={(e) => handlePointerUp(e.position.x, e.position.y, e.modifiers.alt)}
        onContextMenu={handleContextMenu}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: s.width,
          height: s.height,
          cursor: activeCursor(),
        }}
      />

      {/* Bottom micro hint pill while hovering before selection */}
      <If when={frameReady() && mode() === "hover"}>
        <View
          style={{
            position: "absolute",
            bottom: 24,
            left: 0,
            right: 0,
            alignItems: "center",
            pointerEvents: "none",
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              paddingHorizontal: 14,
              paddingVertical: 7,
              borderRadius: 999,
              backgroundColor: "rgba(22, 23, 27, 0.84)",
              borderWidth: 0.75,
              borderColor: "rgba(255, 255, 255, 0.16)",
            }}
          >
            <Text style={{ fontSize: 12, color: "#FFFFFF", userSelect: "none" }}>
              {rulerActive()
                ? (() => {
                    const live = rulerLive();
                    const dimSummary = live
                      ? rulerUnit() === "physical"
                        ? `${live.pixelWidth} × ${live.pixelHeight} px`
                        : `${formatRulerNumber(live.width)} × ${formatRulerNumber(live.height)} pt${
                            s.scaleFactor > 1.05
                              ? ` (${live.pixelWidth}×${live.pixelHeight}px)`
                              : ""
                          }`
                      : "移动鼠标吸附边缘";
                    const pinTag =
                      pinnedRulers().length > 0 ? ` · 已固定 ${pinnedRulers().length} 处` : "";
                    return `像素标尺：${dimSummary}${pinTag} · 单击固定 · C 复制 · U 切 1x/2x · [ ] 灵敏度 · ↵ 框选此区 · R 退出`;
                  })()
                : isOcrMode
                  ? "OCR 模式：拖拽框选或单击窗口，松手即离线识别并复制文字 / 二维码 · Esc 取消"
                  : props.settings().autoConfirmCapture
                    ? "拖拽框选松手即悬浮预览 · 按住 Option/Alt 可停留微调 · R 像素标尺 · Tab 取色 · Esc 取消"
                    : "拖拽框选 · 单击吸附窗口 · R 像素标尺 · Tab 取色 · L 放大镜 · Esc 取消"}
            </Text>
          </View>
        </View>
      </If>

      {/* Transient toast (e.g. copied HEX color or validation message) */}
      <If when={toastMessage()}>
        {(msg) => (
          <View
            style={{
              position: "absolute",
              top: 28,
              left: 0,
              right: 0,
              alignItems: "center",
              pointerEvents: "none",
            }}
          >
            <View
              style={{
                paddingHorizontal: 14,
                paddingVertical: 7,
                borderRadius: 999,
                backgroundColor: "rgba(22, 23, 27, 0.90)",
                borderWidth: 0.75,
                borderColor: "rgba(255, 255, 255, 0.18)",
              }}
            >
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: "#FFFFFF", userSelect: "none" }}>
                {msg()}
              </Text>
            </View>
          </View>
        )}
      </If>

      {/* Floating Shottr-style capsule action toolbar */}
      <If when={toolbarPlacement()}>
        {(pos) => (
          <View
            style={{
              position: "absolute",
              left: pos().x,
              top: pos().y,
              height: 40,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 6,
              borderRadius: 999,
              backgroundColor: "rgba(252, 252, 254, 0.95)",
              borderWidth: 0.75,
              borderColor: "rgba(0, 0, 0, 0.12)",
              boxShadow: "0 6px 18px rgba(0, 0, 0, 0.24)",
            }}
          >
            <Button
              accessibilityLabel="确认并弹出悬浮预览卡"
              disabled={busyAction() !== null}
              onPress={() => void handleConfirmToPreviewCard()}
              style={{
                height: 28,
                paddingHorizontal: 11,
                borderRadius: 999,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                backgroundColor: "#0A84FF",
                cursor: "pointer",
              }}
              hoverStyle={{ backgroundColor: "#0071E3" }}
            >
              <NativeIcon name="check" size={12.5} color="#FFFFFF" />
              <Text style={{ fontSize: 12, fontWeight: "600", color: "#FFFFFF", userSelect: "none" }}>
                {busyAction() === "confirm" ? "生成中…" : "确认"}
              </Text>
            </Button>

            <Button
              accessibilityLabel="标注编辑"
              disabled={busyAction() !== null}
              onPress={() => void handleEditSelection()}
              style={{
                height: 28,
                paddingHorizontal: 9,
                borderRadius: 999,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: "#F1F3F4",
                cursor: "pointer",
              }}
              hoverStyle={{ backgroundColor: "#E4E7EB" }}
            >
              <NativeIcon name="edit" size={12.5} color="#3C4043" />
              <Text style={{ fontSize: 12, fontWeight: "500", color: "#3C4043", userSelect: "none" }}>
                标注
              </Text>
            </Button>

            <Button
              accessibilityLabel="识别文字或二维码"
              disabled={busyAction() !== null}
              onPress={() => void handleOcrSelection()}
              style={{
                height: 28,
                paddingHorizontal: 9,
                borderRadius: 999,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: "#F1F3F4",
                cursor: "pointer",
              }}
              hoverStyle={{ backgroundColor: "#E4E7EB" }}
            >
              <NativeIcon name="ocr" size={12.5} color="#3C4043" />
              <Text style={{ fontSize: 12, fontWeight: "500", color: "#3C4043", userSelect: "none" }}>
                OCR
              </Text>
            </Button>

            <Button
              accessibilityLabel="上传图床"
              disabled={busyAction() !== null}
              onPress={() => void handleUploadSelection()}
              style={{
                height: 28,
                paddingHorizontal: 10,
                borderRadius: 999,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: "#F1F3F4",
                cursor: "pointer",
              }}
              hoverStyle={{ backgroundColor: "#E4E7EB" }}
            >
              <NativeIcon name="upload" size={12.5} color="#3C4043" />
              <Text style={{ fontSize: 12, fontWeight: "500", color: "#3C4043", userSelect: "none" }}>
                {busyAction() === "upload" ? "上传中…" : "上传"}
              </Text>
            </Button>

            <Button
              accessibilityLabel="复制截图"
              disabled={busyAction() !== null}
              onPress={() => void handleCopyImage()}
              style={{
                height: 28,
                paddingHorizontal: 9,
                borderRadius: 999,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: "#F1F3F4",
                cursor: "pointer",
              }}
              hoverStyle={{ backgroundColor: "#E4E7EB" }}
            >
              <NativeIcon name="copy" size={12.5} color="#3C4043" />
              <Text style={{ fontSize: 12, fontWeight: "500", color: "#3C4043", userSelect: "none" }}>
                复制
              </Text>
            </Button>

            <Button
              accessibilityLabel="置顶贴图"
              disabled={busyAction() !== null}
              onPress={() => void handlePinSelection()}
              style={{
                height: 28,
                paddingHorizontal: 9,
                borderRadius: 999,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: "#F1F3F4",
                cursor: "pointer",
              }}
              hoverStyle={{ backgroundColor: "#E4E7EB" }}
            >
              <NativeIcon name="pin" size={12.5} color="#3C4043" />
              <Text style={{ fontSize: 12, fontWeight: "500", color: "#3C4043", userSelect: "none" }}>
                贴图
              </Text>
            </Button>

            <Button
              accessibilityLabel="另存为"
              disabled={busyAction() !== null}
              onPress={() => void handleSaveImage()}
              style={{
                height: 28,
                paddingHorizontal: 9,
                borderRadius: 999,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: "#F1F3F4",
                cursor: "pointer",
              }}
              hoverStyle={{ backgroundColor: "#E4E7EB" }}
            >
              <NativeIcon name="save" size={12.5} color="#3C4043" />
              <Text style={{ fontSize: 12, fontWeight: "500", color: "#3C4043", userSelect: "none" }}>
                保存
              </Text>
            </Button>

            <Button
              accessibilityLabel="取消截图"
              onPress={closeCaptureSession}
              style={{
                width: 28,
                height: 28,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
              }}
              hoverStyle={{ backgroundColor: "rgba(0, 0, 0, 0.08)" }}
            >
              <NativeIcon name="close" size={12.5} color="#5F6368" />
            </Button>
          </View>
        )}
      </If>
    </View>
  );
}

export function CaptureOverlayWindow(props: CaptureOverlayWindowProps) {
  return (
    <If when={activeCapture()}>
      {(sessionAccessor) => {
        const s = sessionAccessor();
        const intent = activeCaptureIntent();
        return (
          <Window
            id="rpic-capture-overlay"
            title="Rpic Capture"
            kind="panel"
            level="aboveDock"
            frame="none"
            transparent
            shadow={false}
            capture={false}
            taskbar={false}
            resizable={false}
            movable={false}
            focusable
            activate={false}
            pointerEvents="auto"
            workspaces="all"
            defaultPosition={{ x: s.x, y: s.y }}
            defaultSize={{ width: s.width, height: s.height }}
            closeOnEscape
            ref={(w) => {
              queueMicrotask(() => {
                w.setBounds({
                  origin: { x: s.x, y: s.y },
                  size: { width: s.width, height: s.height },
                });
                w.show();
                // `activate={false}` makes this a non-activating NSPanel: `focus()`
                // gives it the keyboard (so keymap shortcuts work) WITHOUT activating
                // the app / jumping back to Rpic's Space on macOS.
                w.focus();
              });
            }}
            onOpenChange={(e) => {
              if (!e.open) closeCaptureSession();
            }}
          >
            {() => (
              <CaptureOverlayContent
                session={s}
                intent={intent}
                activeProfileId={props.activeProfileId}
                activeProfileName={props.activeProfileName}
                settings={props.settings}
                onUploaded={props.onUploaded}
              />
            )}
          </Window>
        );
      }}
    </If>
  );
}
