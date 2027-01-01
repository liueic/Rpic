import {
  Canvas,
  cleanup,
  Clipboard,
  Image,
  keymap,
  Notifications,
  platform,
  signal,
  Text,
  token,
  View,
  windowSize,
  type CanvasRenderingContext2D,
  type CanvasSize,
} from "nsh";
import { Button, Input, MenuButton, Popover, type MenuButtonItem } from "nsh/base";
import { FileDialog, Window } from "nsh/desktop";
import { RpicApi, type AnnotationOp, type AppSettings } from "../api/rpicApi";
import type { UploadBatchSummary } from "../pages/UploadPage";
import { getPlatformPalette, glassMacosBackdrop, glassSurfaceStyle, usePlatformTheme } from "../theme/platformTheme";
import { NativeIcon, type NativeIconName } from "../ui/NativeIcon";
import {
  activeEditor,
  addPinItem,
  closeActiveEditor,
  type EditorItem,
} from "./captureState";
import {
  applyCropHandleDrag,
  getCropHandles,
  getOpBounds,
  getOpHandles,
  hitTestCropHandle,
  hitTestHandle,
  hitTestOp,
  normalizeRect,
  resizeOp,
  translateOp,
  translateOpsForCrop,
  type CropHandle,
  type Rect,
  type ResizeHandle,
} from "./annotationGeometry";

export interface AnnotationEditorWindowProps {
  activeProfileId: () => string;
  activeProfileName: () => string;
  settings: () => AppSettings;
  onUploaded: (summary?: UploadBatchSummary) => Promise<void>;
}

type ToolKind =
  | "select"
  | "arrow"
  | "rect"
  | "ellipse"
  | "highlighter"
  | "pen"
  | "text"
  | "step"
  | "erase"
  | "pixelate"
  | "blur"
  | "crop";

interface ToolDef {
  id: ToolKind;
  label: string;
  shortcut: string;
  icon: NativeIconName;
  dividerBefore?: boolean;
}

const TOOLS: ToolDef[] = [
  { id: "arrow", label: "箭头 (A)", shortcut: "a", icon: "arrow" },
  { id: "rect", label: "矩形 (R)", shortcut: "r", icon: "rect" },
  { id: "ellipse", label: "椭圆 (O)", shortcut: "o", icon: "ellipse" },
  { id: "highlighter", label: "荧光笔 (H)", shortcut: "h", icon: "highlighter" },
  { id: "pen", label: "画笔 (D)", shortcut: "d", icon: "edit" },
  { id: "text", label: "文字 (T)", shortcut: "t", icon: "text" },
  { id: "step", label: "序号 (N)", shortcut: "n", icon: "step" },
  { id: "erase", label: "擦除 (X)", shortcut: "x", icon: "eraser", dividerBefore: true },
  { id: "pixelate", label: "马赛克 (M)", shortcut: "m", icon: "mosaic" },
  { id: "blur", label: "模糊 (B)", shortcut: "b", icon: "blur" },
];

/** Grouped tool families per Apple HIG (collapse related tools into one menu button). */
interface ToolGroupDef {
  id: "shapes" | "strokes" | "redact";
  label: string;
  tools: ToolKind[];
}

const TOOL_GROUPS: ToolGroupDef[] = [
  { id: "shapes", label: "标记", tools: ["arrow", "rect", "ellipse", "text", "step"] },
  { id: "strokes", label: "画笔", tools: ["highlighter", "pen"] },
  { id: "redact", label: "打码", tools: ["erase", "pixelate", "blur"] },
];

function randomSeed(): number {
  return Math.floor(Math.random() * 0x1fffffffffffff) || 1;
}

const COLORS = [
  "#FF3B30",
  "#FF9500",
  "#FFCC00",
  "#34C759",
  "#0A84FF",
  "#1D1D1F",
];

type SizeLevel = "sm" | "md" | "lg";

const SIZE_PRESETS: { id: SizeLevel; label: string; dot: number; stroke: number; font: number; redact: number; stepR: number }[] = [
  { id: "sm", label: "细", dot: 5, stroke: 3, font: 18, redact: 12, stepR: 15 },
  { id: "md", label: "中", dot: 8, stroke: 5, font: 24, redact: 18, stepR: 20 },
  { id: "lg", label: "粗", dot: 11, stroke: 8, font: 34, redact: 28, stepR: 26 },
];

function TooltipPill(props: { text: string }) {
  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: "rgba(24, 24, 28, 0.92)",
        borderWidth: 0.5,
        borderColor: "rgba(255, 255, 255, 0.14)",
      }}
    >
      <Text style={{ fontSize: 11, fontWeight: "500", color: "#FFFFFF" }}>{props.text}</Text>
    </View>
  );
}

function drawCanvasOp(cx: CanvasRenderingContext2D, op: AnnotationOp, isDraft = false) {
  cx.save();
  switch (op.kind) {
    case "arrow": {
      const dx = op.x2 - op.x1;
      const dy = op.y2 - op.y1;
      const len = Math.hypot(dx, dy);
      if (len < 2) break;
      const sw = op.strokeWidth;
      const angle = Math.atan2(dy, dx);
      const headLen = Math.min(len * 0.6, Math.max(16, sw * 3.8));
      const headHalf = 0.44;
      const shaftEndX = op.x2 - headLen * 0.65 * Math.cos(angle);
      const shaftEndY = op.y2 - headLen * 0.65 * Math.sin(angle);

      cx.strokeStyle = op.color;
      cx.fillStyle = op.color;
      cx.lineWidth = sw;
      cx.lineCap = "round";
      cx.lineJoin = "round";
      cx.beginPath();
      cx.moveTo(op.x1, op.y1);
      cx.lineTo(shaftEndX, shaftEndY);
      cx.stroke();

      const lx = op.x2 - headLen * Math.cos(angle - headHalf);
      const ly = op.y2 - headLen * Math.sin(angle - headHalf);
      const rx = op.x2 - headLen * Math.cos(angle + headHalf);
      const ry = op.y2 - headLen * Math.sin(angle + headHalf);
      const nx = op.x2 - headLen * 0.72 * Math.cos(angle);
      const ny = op.y2 - headLen * 0.72 * Math.sin(angle);

      cx.beginPath();
      cx.moveTo(op.x2, op.y2);
      cx.lineTo(lx, ly);
      cx.lineTo(nx, ny);
      cx.lineTo(rx, ry);
      cx.closePath();
      cx.fill();
      break;
    }
    case "rect": {
      const left = op.width >= 0 ? op.x : op.x + op.width;
      const top = op.height >= 0 ? op.y : op.y + op.height;
      const w = Math.abs(op.width);
      const h = Math.abs(op.height);
      if (w < 1 || h < 1) break;
      const r = Math.min(op.radius ?? 8, Math.min(w, h) / 2);
      cx.strokeStyle = op.color;
      cx.lineWidth = op.strokeWidth;
      cx.lineJoin = "round";
      cx.beginPath();
      cx.roundRect(left, top, w, h, r);
      cx.stroke();
      break;
    }
    case "ellipse": {
      const left = op.width >= 0 ? op.x : op.x + op.width;
      const top = op.height >= 0 ? op.y : op.y + op.height;
      const w = Math.abs(op.width);
      const h = Math.abs(op.height);
      if (w < 1 || h < 1) break;
      cx.strokeStyle = op.color;
      cx.lineWidth = op.strokeWidth;
      cx.beginPath();
      cx.ellipse(left + w / 2, top + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      cx.stroke();
      break;
    }
    case "pen":
    case "highlighter": {
      if (op.points.length === 0) break;
      cx.strokeStyle = op.color;
      cx.lineWidth = op.strokeWidth;
      cx.lineCap = "round";
      cx.lineJoin = "round";
      cx.globalAlpha = op.kind === "highlighter" ? (op.opacity ?? 0.38) : 1;
      cx.beginPath();
      cx.moveTo(op.points[0][0], op.points[0][1]);
      if (op.points.length === 1) {
        cx.lineTo(op.points[0][0] + 0.5, op.points[0][1] + 0.5);
      } else {
        for (let i = 1; i < op.points.length; i += 1) {
          cx.lineTo(op.points[i][0], op.points[i][1]);
        }
      }
      cx.stroke();
      break;
    }
    case "step": {
      const r = op.radius ?? 20;
      cx.beginPath();
      cx.arc(op.x, op.y, r, 0, Math.PI * 2);
      cx.fillStyle = op.color;
      cx.fill();
      cx.strokeStyle = "rgba(255, 255, 255, 0.94)";
      cx.lineWidth = Math.max(2.5, r * 0.16);
      cx.stroke();

      cx.fillStyle = "#FFFFFF";
      cx.font = `700 ${Math.round(r * 1.15)}px -apple-system, BlinkMacSystemFont, sans-serif`;
      cx.textAlign = "center";
      cx.textBaseline = "middle";
      cx.fillText(String(op.number), op.x, op.y + 1);
      break;
    }
    case "text": {
      const trimmed = op.text.trim();
      if (!trimmed) break;
      const px = op.fontSize;
      const lineH = Math.round(px * 1.28);
      const shadowOff = Math.max(1, Math.round(px * 0.06));
      cx.font = `600 ${Math.round(px)}px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif`;
      cx.textBaseline = "top";
      cx.textAlign = "left";
      const lines = trimmed.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const ly = op.y + i * lineH;
        cx.fillStyle = "rgba(0, 0, 0, 0.55)";
        cx.fillText(lines[i], op.x + shadowOff, ly + shadowOff);
        cx.fillStyle = op.color;
        cx.fillText(lines[i], op.x, ly);
      }
      break;
    }
    case "pixelate":
    case "blur":
    case "erase": {
      // Finalized pixelate/blur/erase ops are rendered directly into the real backing PNG by Rust!
      // Only draw an interactive guide box while actively dragging.
      if (!isDraft) break;
      const left = op.width >= 0 ? op.x : op.x + op.width;
      const top = op.height >= 0 ? op.y : op.y + op.height;
      const w = Math.abs(op.width);
      const h = Math.abs(op.height);
      if (w < 2 || h < 2) break;

      if (op.kind === "erase") {
        if (op.color) {
          cx.fillStyle = op.color;
          cx.fillRect(left, top, w, h);
        } else {
          cx.fillStyle = "rgba(52, 199, 89, 0.16)";
          cx.fillRect(left, top, w, h);
        }
        cx.strokeStyle = op.color ? "#FFFFFF" : "#34C759";
        cx.lineWidth = 2;
        cx.strokeRect(left, top, w, h);
        break;
      }

      cx.fillStyle =
        op.kind === "pixelate" ? "rgba(10, 132, 255, 0.16)" : "rgba(94, 92, 230, 0.18)";
      cx.fillRect(left, top, w, h);

      if (op.kind === "pixelate") {
        const step = Math.max(12, op.blockSize ?? 18);
        cx.strokeStyle = "rgba(255, 255, 255, 0.35)";
        cx.lineWidth = 1;
        cx.beginPath();
        for (let gx = left + step; gx < left + w; gx += step) {
          cx.moveTo(gx, top);
          cx.lineTo(gx, top + h);
        }
        for (let gy = top + step; gy < top + h; gy += step) {
          cx.moveTo(left, gy);
          cx.lineTo(left + w, gy);
        }
        cx.stroke();
      }

      cx.strokeStyle = op.kind === "pixelate" ? "#0A84FF" : "#5E5CE6";
      cx.lineWidth = 2;
      cx.strokeRect(left, top, w, h);
      break;
    }
  }
  cx.restore();
}

function isRedactionOp(
  o: AnnotationOp
): o is Extract<AnnotationOp, { kind: "pixelate" | "blur" | "erase" }> {
  return o.kind === "pixelate" || o.kind === "blur" || o.kind === "erase";
}

function hasRedactionOps(ops: AnnotationOp[]): boolean {
  return ops.some(isRedactionOp);
}

function redactionSignature(imagePath: string, ops: AnnotationOp[]): string {
  return `${imagePath}|${JSON.stringify(ops.filter(isRedactionOp))}`;
}

interface EditorImageState {
  path: string;
  fileUri: string;
  pixelWidth: number;
  pixelHeight: number;
  logicalWidth: number;
  logicalHeight: number;
}

interface EditorStateSnapshot {
  ops: AnnotationOp[];
  image: EditorImageState;
}

function drawSelectionOverlay(
  cx: CanvasRenderingContext2D,
  op: AnnotationOp,
  scale: number,
  isTransformingRedaction: boolean
) {
  const inv = 1 / Math.max(0.1, scale);
  cx.save();

  const b = getOpBounds(op);
  // Show a crisp selection box (and clear dashed fill when selecting/moving redaction blocks)
  if (isRedactionOp(op)) {
    cx.fillStyle = isTransformingRedaction
      ? "rgba(10, 132, 255, 0.22)"
      : "rgba(10, 132, 255, 0.10)";
    cx.fillRect(b.x, b.y, b.width, b.height);
    cx.setLineDash([6 * inv, 4 * inv]);
    cx.strokeStyle = "#0A84FF";
    cx.lineWidth = 1.6 * inv;
    cx.strokeRect(b.x, b.y, b.width, b.height);
    cx.setLineDash([]);
  } else {
    cx.setLineDash([5 * inv, 4 * inv]);
    cx.strokeStyle = "rgba(10, 132, 255, 0.9)";
    cx.lineWidth = 1.25 * inv;
    cx.strokeRect(b.x, b.y, b.width, b.height);
    cx.setLineDash([]);
  }

  // Draw tactile circular handles for arrows & resizable shapes/redactions
  const handles = getOpHandles(op);
  const r = 5.5 * inv;
  for (const h of handles) {
    cx.beginPath();
    cx.arc(h.x, h.y, r, 0, Math.PI * 2);
    cx.fillStyle = "#FFFFFF";
    cx.fill();
    cx.strokeStyle = "#0A84FF";
    cx.lineWidth = 2 * inv;
    cx.stroke();
  }
  cx.restore();
}

function drawCropOverlay(
  cx: CanvasRenderingContext2D,
  rect: Rect,
  imgW: number,
  imgH: number,
  scale: number
) {
  const inv = 1 / Math.max(0.1, scale);
  cx.save();

  // Dim outside the crop rect cleanly (4 surrounding rectangles)
  cx.fillStyle = "rgba(0, 0, 0, 0.54)";
  cx.fillRect(0, 0, imgW, rect.y);
  cx.fillRect(0, rect.y + rect.height, imgW, Math.max(0, imgH - (rect.y + rect.height)));
  cx.fillRect(0, rect.y, rect.x, rect.height);
  cx.fillRect(rect.x + rect.width, rect.y, Math.max(0, imgW - (rect.x + rect.width)), rect.height);

  // Subtle rule-of-thirds guides
  cx.strokeStyle = "rgba(255, 255, 255, 0.34)";
  cx.lineWidth = 1 * inv;
  cx.beginPath();
  for (const frac of [1 / 3, 2 / 3]) {
    const gx = rect.x + rect.width * frac;
    const gy = rect.y + rect.height * frac;
    cx.moveTo(gx, rect.y);
    cx.lineTo(gx, rect.y + rect.height);
    cx.moveTo(rect.x, gy);
    cx.lineTo(rect.x + rect.width, gy);
  }
  cx.stroke();

  // Crisp white border
  cx.strokeStyle = "#FFFFFF";
  cx.lineWidth = 1.8 * inv;
  cx.strokeRect(rect.x, rect.y, rect.width, rect.height);

  // 8 tactile resize handles
  const handles = getCropHandles(rect);
  const hr = 5.5 * inv;
  for (const h of handles) {
    cx.beginPath();
    cx.arc(h.x, h.y, hr, 0, Math.PI * 2);
    cx.fillStyle = "#FFFFFF";
    cx.fill();
    cx.strokeStyle = "#0A84FF";
    cx.lineWidth = 1.8 * inv;
    cx.stroke();
  }

  // Dimension badge inside top-left of crop frame
  const badgeText = `${Math.round(rect.width)} × ${Math.round(rect.height)} px`;
  const fontSize = Math.round(11.5 * inv);
  cx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
  const tw = cx.measureText(badgeText).width;
  const padX = 8 * inv;
  const padY = 4 * inv;
  const bw = tw + padX * 2;
  const bh = fontSize + padY * 2;
  const bx = Math.min(imgW - bw - 6 * inv, Math.max(6 * inv, rect.x + 8 * inv));
  const by = rect.y + 8 * inv + bh < imgH ? rect.y + 8 * inv : Math.max(6 * inv, rect.y - bh - 6 * inv);
  cx.fillStyle = "rgba(22, 23, 27, 0.84)";
  cx.beginPath();
  cx.roundRect(bx, by, bw, bh, 6 * inv);
  cx.fill();
  cx.fillStyle = "#FFFFFF";
  cx.textBaseline = "middle";
  cx.textAlign = "left";
  cx.fillText(badgeText, bx + padX, by + bh * 0.52);

  cx.restore();
}

function EditorContent(props: {
  item: EditorItem;
  activeProfileId: () => string;
  activeProfileName: () => string;
  settings: () => AppSettings;
  onUploaded: (summary?: UploadBatchSummary) => Promise<void>;
}) {
  usePlatformTheme();

  const item = props.item;
  const dprScale = Math.max(1, item.pixelWidth / Math.max(1, item.logicalWidth));

  const curImage = signal<EditorImageState>({
    path: item.path,
    fileUri: item.fileUri,
    pixelWidth: item.pixelWidth,
    pixelHeight: item.pixelHeight,
    logicalWidth: item.logicalWidth,
    logicalHeight: item.logicalHeight,
  });

  const activeTool = signal<ToolKind>("arrow");
  const activeColor = signal<string>(COLORS[0]);
  const activeSize = signal<SizeLevel>("md");

  const ops = signal<AnnotationOp[]>([]);
  const undoStack = signal<EditorStateSnapshot[]>([]);
  const redoStack = signal<EditorStateSnapshot[]>([]);
  const draftOp = signal<AnnotationOp | null>(null);
  const selectedIndex = signal<number | null>(null);
  const nextStepNumber = signal(1);

  // Secondary crop state (in current image pixel space)
  const cropRect = signal<Rect | null>(null);

  const stageSize = signal({ width: 880, height: 560 });
  // Double-buffered backing image slots so updating Mosaic/Blur or Crop never flashes black while decoding
  const slotA = signal<string>(item.fileUri);
  const slotB = signal<string>("");
  const frontSlot = signal<0 | 1>(0);
  let slotAPath: string | null = null;
  let slotBPath: string | null = null;
  let pendingSwapSlot: 0 | 1 | null = null;
  let lastRedactSig = redactionSignature(item.path, []);
  let redactSeq = 0;
  const createdCropFiles = new Set<string>();

  // Inline text input overlay coordinates (supports both creating new text and editing existing text)
  const textDraft = signal<{
    imgX: number;
    imgY: number;
    viewX: number;
    viewY: number;
    value: string;
    editingIndex: number | null;
  } | null>(null);

  const busyAction = signal<"copy" | "save" | "pin" | "upload" | "redact" | "crop" | null>(null);
  const toast = signal<string | null>(null);
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  let isDrawing = false;
  let dragStartImg = { x: 0, y: 0 };

  // Selection move / resize drag session
  let selectDrag:
    | {
        mode: "move" | "resize";
        index: number;
        handle?: ResizeHandle;
        startImg: { x: number; y: number };
        origOp: AnnotationOp;
        preDragSnapshot: EditorStateSnapshot;
        moved: boolean;
      }
    | null = null;
  const isTransformingRedaction = signal(false);

  // Double-click tracker for inline text editing
  let lastSelectClickTime = 0;
  let lastSelectClickIdx = -1;

  // Crop drag session
  let cropDrag:
    | {
        mode: CropHandle | "create";
        startImg: { x: number; y: number };
        startRect: Rect;
      }
    | null = null;

  cleanup(() => {
    if (toastTimer !== null) clearTimeout(toastTimer);
    if (slotAPath) {
      RpicApi.removePinTempFile(slotAPath);
      slotAPath = null;
    }
    if (slotBPath) {
      RpicApi.removePinTempFile(slotBPath);
      slotBPath = null;
    }
    for (const p of createdCropFiles) {
      if (p !== item.path) {
        RpicApi.removePinTempFile(p);
      }
    }
    createdCropFiles.clear();
  });

  function showToast(msg: string, ms = 1800) {
    toast.set(msg);
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.set(null);
      toastTimer = null;
    }, ms);
  }

  function sizeSpec() {
    return SIZE_PRESETS.find((s) => s.id === activeSize()) ?? SIZE_PRESETS[1];
  }

  function computeFit() {
    const st = stageSize();
    const img = curImage();
    const availW = Math.max(120, st.width - 48);
    const availH = Math.max(120, st.height - 48);
    const scale = Math.min(availW / img.pixelWidth, availH / img.pixelHeight, 1.0);
    return {
      scale,
      displayW: Math.max(1, Math.round(img.pixelWidth * scale)),
      displayH: Math.max(1, Math.round(img.pixelHeight * scale)),
    };
  }

  function takeSnapshot(): EditorStateSnapshot {
    return {
      ops: ops().map((o) =>
        o.kind === "pen" || o.kind === "highlighter"
          ? { ...o, points: o.points.map(([x, y]) => [x, y] as [number, number]) }
          : { ...o }
      ),
      image: { ...curImage() },
    };
  }

  function commitChange(nextOps: AnnotationOp[], nextImage?: EditorImageState, preSnapshot?: EditorStateSnapshot) {
    const snap = preSnapshot ?? takeSnapshot();
    undoStack.update((prev) => [...prev, snap]);
    redoStack.set([]);
    if (nextImage) {
      curImage.set(nextImage);
    }
    ops.set(nextOps);
    recomputeStepCounter(nextOps);
    void syncRedactionBacking(nextOps, nextImage ?? curImage());
  }

  function stageBackingImage(nextUri: string, tempPath: string | null) {
    const currentFront = frontSlot();
    const backSlot: 0 | 1 = currentFront === 0 ? 1 : 0;

    // Clean any previously abandoned temp file in the back slot before overwriting it
    if (backSlot === 0) {
      if (slotAPath && slotAPath !== tempPath) {
        RpicApi.removePinTempFile(slotAPath);
      }
      slotAPath = tempPath;
      pendingSwapSlot = 0;
      slotA.set(nextUri);
    } else {
      if (slotBPath && slotBPath !== tempPath) {
        RpicApi.removePinTempFile(slotBPath);
      }
      slotBPath = tempPath;
      pendingSwapSlot = 1;
      slotB.set(nextUri);
    }
  }

  function handleSlotLoaded(slot: 0 | 1) {
    if (pendingSwapSlot !== slot) return;
    pendingSwapSlot = null;
    frontSlot.set(slot);
    // Old front slot is now hidden behind the freshly decoded image; free its temp file safely
    if (slot === 0 && slotBPath) {
      RpicApi.removePinTempFile(slotBPath);
      slotBPath = null;
    } else if (slot === 1 && slotAPath) {
      RpicApi.removePinTempFile(slotAPath);
      slotAPath = null;
    }
  }

  async function syncRedactionBacking(nextOps: AnnotationOp[], imgOverride?: EditorImageState) {
    const img = imgOverride ?? curImage();
    const sig = redactionSignature(img.path, nextOps);
    if (sig === lastRedactSig) return;
    lastRedactSig = sig;
    const seq = ++redactSeq;

    if (!hasRedactionOps(nextOps)) {
      stageBackingImage(img.fileUri, null);
      return;
    }

    try {
      const rendered = await RpicApi.renderAnnotatedPreview(img.path, nextOps);
      if (seq !== redactSeq) {
        RpicApi.removePinTempFile(rendered.path);
        return;
      }
      stageBackingImage(rendered.fileUri, rendered.path);
    } catch (err) {
      showToast(`预览渲染失败：${String(err).replace(/^Error:\s*/i, "")}`, 2400);
    }
  }

  function pushOp(op: AnnotationOp) {
    const next = [...ops(), op];
    commitChange(next);
  }

  function recomputeStepCounter(list: AnnotationOp[]) {
    let maxStep = 0;
    for (const o of list) {
      if (o.kind === "step" && o.number > maxStep) maxStep = o.number;
    }
    nextStepNumber.set(maxStep + 1);
  }

  function handleUndo() {
    if (textDraft()) {
      textDraft.set(null);
      return;
    }
    const stack = undoStack();
    if (stack.length === 0) return;
    const current = takeSnapshot();
    const prev = stack[stack.length - 1];
    undoStack.set(stack.slice(0, -1));
    redoStack.update((r) => [...r, current]);
    selectedIndex.set(null);
    if (activeTool() === "crop") {
      cropRect.set({ x: 0, y: 0, width: prev.image.pixelWidth, height: prev.image.pixelHeight });
    }
    curImage.set(prev.image);
    ops.set(prev.ops);
    recomputeStepCounter(prev.ops);
    void syncRedactionBacking(prev.ops, prev.image);
  }

  function handleRedo() {
    const rList = redoStack();
    if (rList.length === 0) return;
    const current = takeSnapshot();
    const restored = rList[rList.length - 1];
    redoStack.set(rList.slice(0, -1));
    undoStack.update((u) => [...u, current]);
    selectedIndex.set(null);
    if (activeTool() === "crop") {
      cropRect.set({
        x: 0,
        y: 0,
        width: restored.image.pixelWidth,
        height: restored.image.pixelHeight,
      });
    }
    curImage.set(restored.image);
    ops.set(restored.ops);
    recomputeStepCounter(restored.ops);
    void syncRedactionBacking(restored.ops, restored.image);
  }

  function handleClearAll() {
    if (ops().length === 0) return;
    selectedIndex.set(null);
    commitChange([]);
  }

  function handleDeleteSelected() {
    const idx = selectedIndex();
    if (idx === null) return;
    const list = ops();
    if (idx < 0 || idx >= list.length) {
      selectedIndex.set(null);
      return;
    }
    const next = [...list.slice(0, idx), ...list.slice(idx + 1)];
    selectedIndex.set(null);
    commitChange(next);
  }

  function applyColorChoice(color: string) {
    activeColor.set(color);
    const idx = selectedIndex();
    if (idx === null || activeTool() !== "select") return;
    const list = ops();
    const target = list[idx];
    if (!target || isRedactionOp(target)) return;
    if (target.color === color) return;
    const updated: AnnotationOp = { ...target, color };
    const next = [...list];
    next[idx] = updated;
    commitChange(next);
  }

  function applySizeChoice(size: SizeLevel) {
    activeSize.set(size);
    const idx = selectedIndex();
    if (idx === null || activeTool() !== "select") return;
    const list = ops();
    const target = list[idx];
    if (!target) return;
    const spec = SIZE_PRESETS.find((s) => s.id === size) ?? SIZE_PRESETS[1];
    let updated: AnnotationOp | null = null;
    switch (target.kind) {
      case "arrow":
      case "rect":
      case "ellipse":
      case "pen":
        updated = { ...target, strokeWidth: Math.round(spec.stroke * dprScale) };
        break;
      case "highlighter":
        updated = { ...target, strokeWidth: Math.round(spec.stroke * 3.6 * dprScale) };
        break;
      case "text":
        updated = { ...target, fontSize: Math.round(spec.font * dprScale) };
        break;
      case "step":
        updated = { ...target, radius: Math.round(spec.stepR * dprScale) };
        break;
      case "pixelate":
        updated = { ...target, blockSize: Math.round(spec.redact * dprScale) };
        break;
      case "blur":
        updated = { ...target, radius: Math.round(spec.redact * dprScale) };
        break;
      default:
        break;
    }
    if (!updated) return;
    const next = [...list];
    next[idx] = updated;
    commitChange(next);
  }

  function enterCropMode() {
    commitTextDraft();
    selectedIndex.set(null);
    const img = curImage();
    activeTool.set("crop");
    cropRect.set({ x: 0, y: 0, width: img.pixelWidth, height: img.pixelHeight });
  }

  function cancelCropMode() {
    cropRect.set(null);
    cropDrag = null;
    if (activeTool() === "crop") {
      activeTool.set("select");
    }
  }

  async function applyCrop() {
    const rect = cropRect();
    if (!rect || busyAction()) return;
    const img = curImage();
    const cx = Math.max(0, Math.min(img.pixelWidth - 4, Math.round(rect.x)));
    const cy = Math.max(0, Math.min(img.pixelHeight - 4, Math.round(rect.y)));
    const cw = Math.max(4, Math.min(img.pixelWidth - cx, Math.round(rect.width)));
    const ch = Math.max(4, Math.min(img.pixelHeight - cy, Math.round(rect.height)));

    // No-op if the crop covers the entire image unchanged
    if (cx === 0 && cy === 0 && cw === img.pixelWidth && ch === img.pixelHeight) {
      cancelCropMode();
      return;
    }

    busyAction.set("crop");
    try {
      const preSnap = takeSnapshot();
      const cropped = await RpicApi.cropImageFile(img.path, cx, cy, cw, ch);
      createdCropFiles.add(cropped.path);
      const nextImg: EditorImageState = {
        path: cropped.path,
        fileUri: cropped.fileUri,
        pixelWidth: cropped.pixelWidth,
        pixelHeight: cropped.pixelHeight,
        logicalWidth: Math.max(1, cropped.pixelWidth / dprScale),
        logicalHeight: Math.max(1, cropped.pixelHeight / dprScale),
      };
      const shiftedOps = translateOpsForCrop(ops(), cx, cy, cropped.pixelWidth, cropped.pixelHeight);
      cropRect.set(null);
      cropDrag = null;
      selectedIndex.set(null);
      activeTool.set("select");
      commitChange(shiftedOps, nextImg, preSnap);
      showToast(`已裁边至 ${cropped.pixelWidth} × ${cropped.pixelHeight} px · ⌘Z 可撤回`, 2200);
    } catch (err) {
      showToast(`裁边失败：${String(err).replace(/^Error:\s*/i, "")}`, 2600);
    } finally {
      busyAction.set(null);
    }
  }

  async function handleSmartRedact() {
    if (busyAction()) return;
    commitTextDraft();
    if (activeTool() === "crop") cancelCropMode();
    busyAction.set("redact");
    showToast("正在使用 Apple Vision 识别敏感信息与人脸…", 8000);
    try {
      const img = curImage();
      const report = await RpicApi.visionDetectSensitive(img.path, {
        secrets: true,
        contacts: true,
        network: true,
        faces: true,
        barcodes: true,
      });
      if (!report.supported) {
        showToast("当前系统暂不支持本地智能隐私识别（macOS 原生支持）", 2800);
        return;
      }
      if (report.regions.length === 0) {
        showToast(`未检测到敏感密钥、联系方式、人脸或二维码 (${report.durationMs}ms)`, 2400);
        return;
      }

      // Follow user's chosen redaction tool; otherwise apply 0-bit seamless erase for
      // high-sensitivity secrets/IDs/cards and hardened Gaussian blur for faces/contacts/QR.
      const tool = activeTool();
      const spec = sizeSpec();
      const added: AnnotationOp[] = report.regions.map((r) => {
        if (tool === "pixelate") {
          return {
            kind: "pixelate",
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
            blockSize: Math.round(spec.redact * dprScale),
            seed: randomSeed(),
          };
        }
        if (tool === "blur") {
          return {
            kind: "blur",
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
            radius: Math.round(spec.redact * dprScale),
            seed: randomSeed(),
          };
        }
        const isHighSensitivity =
          tool === "erase" ||
          r.category === "secret" ||
          r.category === "idCard" ||
          r.category === "bankCard";
        if (isHighSensitivity) {
          return {
            kind: "erase",
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
            color: null,
          };
        }
        return {
          kind: "blur",
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
          radius: Math.round(spec.redact * dprScale),
          seed: randomSeed(),
        };
      });

      const next = [...ops(), ...added];
      commitChange(next);

      // Build concise Chinese breakdown summary (e.g. "密钥/Token ×2 · 邮箱 ×1")
      const counts = new Map<string, number>();
      for (const r of report.regions) {
        counts.set(r.label, (counts.get(r.label) ?? 0) + 1);
      }
      const breakdown = Array.from(counts.entries())
        .map(([label, n]) => `${label}×${n}`)
        .join(" · ");
      showToast(
        `已自动打码 ${report.regions.length} 处（${breakdown}，${report.durationMs}ms）· ⌘Z 可撤销`,
        3600
      );
    } catch (err) {
      showToast(`智能打码失败：${String(err).replace(/^Error:\s*/i, "")}`, 2800);
    } finally {
      busyAction.set(null);
    }
  }

  function openTextEditOverlay(idx: number) {
    const list = ops();
    const target = list[idx];
    if (!target || target.kind !== "text") return;
    const { scale, displayW, displayH } = computeFit();
    selectedIndex.set(idx);
    textDraft.set({
      imgX: target.x,
      imgY: target.y,
      viewX: Math.max(8, Math.min(displayW - 180, target.x * scale)),
      viewY: Math.max(8, Math.min(displayH - 40, target.y * scale)),
      value: target.text,
      editingIndex: idx,
    });
  }

  function commitTextDraft() {
    const td = textDraft();
    if (!td) return;
    const trimmed = td.value.trim();
    textDraft.set(null);

    if (td.editingIndex !== null) {
      const list = ops();
      const existing = list[td.editingIndex];
      if (!existing || existing.kind !== "text") return;
      if (!trimmed) {
        const next = [...list.slice(0, td.editingIndex), ...list.slice(td.editingIndex + 1)];
        selectedIndex.set(null);
        commitChange(next);
        return;
      }
      if (trimmed === existing.text) return;
      const next = [...list];
      next[td.editingIndex] = { ...existing, text: trimmed };
      commitChange(next);
      return;
    }

    if (!trimmed) return;
    pushOp({
      kind: "text",
      x: td.imgX,
      y: td.imgY,
      text: trimmed,
      color: activeColor(),
      fontSize: Math.round(sizeSpec().font * dprScale),
    });
  }

  async function handleCopy() {
    if (busyAction()) return;
    commitTextDraft();
    busyAction.set("copy");
    try {
      const { pixelWidth, pixelHeight } = await RpicApi.exportAnnotatedToClipboard(
        curImage().path,
        ops()
      );
      closeActiveEditor();
      if (props.settings().enableNotifications) {
        try {
          await Notifications.show({
            id: `rpic-ed-copy-${Date.now()}`,
            title: "已复制标注截图到剪贴板",
            body: `${pixelWidth} × ${pixelHeight} px`,
          });
        } catch {
          // ignore
        }
      }
    } catch (err) {
      showToast(`复制失败：${String(err).replace(/^Error:\s*/i, "")}`, 2600);
    } finally {
      busyAction.set(null);
    }
  }

  async function handleSave() {
    if (busyAction()) return;
    commitTextDraft();
    busyAction.set("save");
    try {
      const now = new Date();
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(
        now.getDate()
      ).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(
        now.getMinutes()
      ).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
      const dest = await FileDialog.saveFile({
        title: "保存标注截图",
        fileName: `Rpic-annotated-${stamp}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!dest) return;
      const saved = await RpicApi.exportAnnotatedToFile(curImage().path, ops(), dest);
      showToast(`已保存 (${saved.pixelWidth} × ${saved.pixelHeight} px)`);
    } catch (err) {
      showToast(`保存失败：${String(err).replace(/^Error:\s*/i, "")}`, 2600);
    } finally {
      busyAction.set(null);
    }
  }

  async function handlePin() {
    if (busyAction()) return;
    commitTextDraft();
    busyAction.set("pin");
    try {
      const img = curImage();
      const saved = await RpicApi.exportAnnotatedToFile(img.path, ops(), "");
      addPinItem({
        id: `pin-ed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        path: saved.path,
        fileUri: saved.fileUri,
        pixelWidth: saved.pixelWidth,
        pixelHeight: saved.pixelHeight,
        logicalWidth: img.logicalWidth,
        logicalHeight: img.logicalHeight,
        originX: item.originX,
        originY: item.originY,
        createdAt: Date.now(),
      });
      closeActiveEditor();
    } catch (err) {
      showToast(`贴图失败：${String(err).replace(/^Error:\s*/i, "")}`, 2600);
    } finally {
      busyAction.set(null);
    }
  }

  async function handleUpload() {
    if (busyAction()) return;
    commitTextDraft();
    const profileId = props.activeProfileId();
    if (!profileId) {
      showToast("尚未配置图床，请先在主窗口添加图床配置", 2800);
      return;
    }
    busyAction.set("upload");
    showToast("正在合成并上传图床…", 12000);
    try {
      const fmt = props.settings().defaultLinkFormat;
      const customTpl = props.settings().customLinkTemplate;
      const outcome = await RpicApi.exportAnnotatedAndUpload(
        curImage().path,
        ops(),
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
      closeActiveEditor();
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

  function handleEscape() {
    if (textDraft()) {
      textDraft.set(null);
      return;
    }
    if (activeTool() === "crop") {
      cancelCropMode();
      return;
    }
    if (selectedIndex() !== null) {
      selectedIndex.set(null);
      return;
    }
    closeActiveEditor();
  }

  // Keyboard shortcuts (disabled for single-letter keys while typing into text callout)
  cleanup(keymap.bind("mod+z", handleUndo, { when: "notEditing" }));
  cleanup(keymap.bind("mod+shift+z", handleRedo, { when: "notEditing" }));
  cleanup(keymap.bind("mod+c", () => void handleCopy(), { when: "notEditing" }));
  cleanup(keymap.bind("mod+s", () => void handleSave(), { when: "notEditing" }));
  cleanup(keymap.bind("mod+u", () => void handleUpload(), { when: "notEditing" }));
  cleanup(keymap.bind("p", () => void handlePin(), { when: "notEditing" }));
  cleanup(keymap.bind("v", () => selectTool("select"), { when: "notEditing" }));
  cleanup(keymap.bind("c", () => enterCropMode(), { when: "notEditing" }));
  cleanup(keymap.bind("backspace", handleDeleteSelected, { when: "notEditing" }));
  cleanup(keymap.bind("delete", handleDeleteSelected, { when: "notEditing" }));
  cleanup(
    keymap.bind(
      "enter",
      () => {
        if (activeTool() === "crop" && cropRect()) {
          void applyCrop();
        }
      },
      { when: "notEditing" }
    )
  );
  cleanup(keymap.bind("escape", handleEscape, { when: "notEditing" }));
  for (const t of TOOLS) {
    cleanup(
      keymap.bind(
        t.shortcut,
        () => selectTool(t.id),
        { when: "notEditing" }
      )
    );
  }

  function handleCanvasDown(vx: number, vy: number) {
    if (busyAction()) return;
    const img = curImage();
    const { scale, displayW, displayH } = computeFit();
    const ix = Math.max(0, Math.min(img.pixelWidth, vx / scale));
    const iy = Math.max(0, Math.min(img.pixelHeight, vy / scale));
    const tool = activeTool();
    const spec = sizeSpec();
    const hitTol = 11 / Math.max(0.15, scale);

    if (tool === "crop") {
      const curCrop = cropRect();
      if (curCrop) {
        const handle = hitTestCropHandle(curCrop, ix, iy, 13 / Math.max(0.15, scale));
        if (handle) {
          cropDrag = {
            mode: handle,
            startImg: { x: ix, y: iy },
            startRect: { ...curCrop },
          };
          return;
        }
      }
      const fresh: Rect = { x: ix, y: iy, width: 0, height: 0 };
      cropRect.set(fresh);
      cropDrag = {
        mode: "create",
        startImg: { x: ix, y: iy },
        startRect: fresh,
      };
      return;
    }

    if (tool === "select") {
      commitTextDraft();
      const list = ops();
      const curSel = selectedIndex();
      // 1) Check resize handles on currently selected object first
      if (curSel !== null && curSel >= 0 && curSel < list.length) {
        const selOp = list[curSel];
        const handle = hitTestHandle(selOp, ix, iy, 13 / Math.max(0.15, scale));
        if (handle) {
          selectDrag = {
            mode: "resize",
            index: curSel,
            handle,
            startImg: { x: ix, y: iy },
            origOp:
              selOp.kind === "pen" || selOp.kind === "highlighter"
                ? { ...selOp, points: selOp.points.map(([x, y]) => [x, y] as [number, number]) }
                : { ...selOp },
            preDragSnapshot: takeSnapshot(),
            moved: false,
          };
          isTransformingRedaction.set(isRedactionOp(selOp));
          return;
        }
      }

      // 2) Hit-test all annotations top-to-bottom
      const hitIdx = hitTestOp(list, ix, iy, hitTol);
      if (hitIdx < 0) {
        selectedIndex.set(null);
        lastSelectClickIdx = -1;
        return;
      }

      const now = Date.now();
      const hitOp = list[hitIdx];
      selectedIndex.set(hitIdx);

      // Double-click on an existing text annotation opens inline editing in place
      if (hitOp.kind === "text" && hitIdx === lastSelectClickIdx && now - lastSelectClickTime < 380) {
        lastSelectClickIdx = -1;
        lastSelectClickTime = 0;
        openTextEditOverlay(hitIdx);
        return;
      }
      lastSelectClickIdx = hitIdx;
      lastSelectClickTime = now;

      selectDrag = {
        mode: "move",
        index: hitIdx,
        startImg: { x: ix, y: iy },
        origOp:
          hitOp.kind === "pen" || hitOp.kind === "highlighter"
            ? { ...hitOp, points: hitOp.points.map(([x, y]) => [x, y] as [number, number]) }
            : { ...hitOp },
        preDragSnapshot: takeSnapshot(),
        moved: false,
      };
      isTransformingRedaction.set(isRedactionOp(hitOp));
      return;
    }

    if (tool === "text") {
      commitTextDraft();
      // Clicking an existing text object while in Text tool edits it directly instead of overlapping!
      const existingIdx = hitTestOp(ops(), ix, iy, hitTol);
      if (existingIdx >= 0 && ops()[existingIdx].kind === "text") {
        openTextEditOverlay(existingIdx);
        return;
      }
      selectedIndex.set(null);
      textDraft.set({
        imgX: ix,
        imgY: iy,
        viewX: Math.max(8, Math.min(displayW - 180, vx)),
        viewY: Math.max(8, Math.min(displayH - 40, vy)),
        value: "",
        editingIndex: null,
      });
      return;
    }

    commitTextDraft();
    selectedIndex.set(null);

    if (tool === "step") {
      const n = nextStepNumber();
      nextStepNumber.set(n + 1);
      pushOp({
        kind: "step",
        x: ix,
        y: iy,
        number: n,
        color: activeColor(),
        radius: Math.round(spec.stepR * dprScale),
      });
      return;
    }

    isDrawing = true;
    dragStartImg = { x: ix, y: iy };

    const sw = Math.round(spec.stroke * dprScale);
    if (tool === "arrow") {
      draftOp.set({ kind: "arrow", x1: ix, y1: iy, x2: ix, y2: iy, color: activeColor(), strokeWidth: sw });
    } else if (tool === "rect") {
      draftOp.set({ kind: "rect", x: ix, y: iy, width: 0, height: 0, color: activeColor(), strokeWidth: sw, radius: Math.round(6 * dprScale) });
    } else if (tool === "ellipse") {
      draftOp.set({ kind: "ellipse", x: ix, y: iy, width: 0, height: 0, color: activeColor(), strokeWidth: sw });
    } else if (tool === "pen") {
      draftOp.set({ kind: "pen", points: [[ix, iy]], color: activeColor(), strokeWidth: sw });
    } else if (tool === "highlighter") {
      draftOp.set({
        kind: "highlighter",
        points: [[ix, iy]],
        color: activeColor(),
        strokeWidth: Math.round(spec.stroke * 3.6 * dprScale),
        opacity: 0.38,
      });
    } else if (tool === "pixelate") {
      draftOp.set({
        kind: "pixelate",
        x: ix,
        y: iy,
        width: 0,
        height: 0,
        blockSize: Math.round(spec.redact * dprScale),
        seed: randomSeed(),
      });
    } else if (tool === "blur") {
      draftOp.set({
        kind: "blur",
        x: ix,
        y: iy,
        width: 0,
        height: 0,
        radius: Math.round(spec.redact * dprScale),
        seed: randomSeed(),
      });
    } else if (tool === "erase") {
      draftOp.set({
        kind: "erase",
        x: ix,
        y: iy,
        width: 0,
        height: 0,
        color: null,
      });
    }
  }

  function handleCanvasMove(vx: number, vy: number, shiftHeld: boolean) {
    const img = curImage();
    const { scale } = computeFit();
    let ix = Math.max(0, Math.min(img.pixelWidth, vx / scale));
    let iy = Math.max(0, Math.min(img.pixelHeight, vy / scale));

    if (cropDrag) {
      if (cropDrag.mode === "create") {
        const next = normalizeRect(
          cropDrag.startImg.x,
          cropDrag.startImg.y,
          ix - cropDrag.startImg.x,
          iy - cropDrag.startImg.y
        );
        cropRect.set(next);
      } else {
        const dx = ix - cropDrag.startImg.x;
        const dy = iy - cropDrag.startImg.y;
        cropRect.set(
          applyCropHandleDrag(
            cropDrag.startRect,
            cropDrag.mode,
            dx,
            dy,
            img.pixelWidth,
            img.pixelHeight
          )
        );
      }
      return;
    }

    if (selectDrag) {
      const dx = ix - selectDrag.startImg.x;
      const dy = iy - selectDrag.startImg.y;
      if (!selectDrag.moved && Math.hypot(dx, dy) < 2) return;
      selectDrag.moved = true;
      const list = ops();
      if (selectDrag.index < 0 || selectDrag.index >= list.length) return;
      const updated =
        selectDrag.mode === "move"
          ? translateOp(selectDrag.origOp, dx, dy)
          : resizeOp(selectDrag.origOp, selectDrag.handle!, ix, iy, shiftHeld);
      const next = [...list];
      next[selectDrag.index] = updated;
      ops.set(next);
      return;
    }

    if (!isDrawing) return;
    const cur = draftOp();
    if (!cur) return;

    if (cur.kind === "arrow") {
      if (shiftHeld) {
        const dx = ix - dragStartImg.x;
        const dy = iy - dragStartImg.y;
        const len = Math.hypot(dx, dy);
        const snapAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        ix = dragStartImg.x + len * Math.cos(snapAngle);
        iy = dragStartImg.y + len * Math.sin(snapAngle);
      }
      draftOp.set({ ...cur, x2: ix, y2: iy });
      return;
    }

    if (
      cur.kind === "rect" ||
      cur.kind === "ellipse" ||
      cur.kind === "pixelate" ||
      cur.kind === "blur" ||
      cur.kind === "erase"
    ) {
      let w = ix - dragStartImg.x;
      let h = iy - dragStartImg.y;
      if (shiftHeld) {
        const side = Math.max(Math.abs(w), Math.abs(h));
        w = Math.sign(w || 1) * side;
        h = Math.sign(h || 1) * side;
      }
      draftOp.set({ ...cur, width: w, height: h });
      return;
    }

    if (cur.kind === "pen" || cur.kind === "highlighter") {
      if (shiftHeld && cur.kind === "highlighter") {
        // Straight horizontal/vertical highlight line when Shift is held
        const dx = Math.abs(ix - dragStartImg.x);
        const dy = Math.abs(iy - dragStartImg.y);
        const end: [number, number] =
          dx >= dy ? [ix, dragStartImg.y] : [dragStartImg.x, iy];
        draftOp.set({ ...cur, points: [[dragStartImg.x, dragStartImg.y], end] });
        return;
      }
      const last = cur.points[cur.points.length - 1];
      if (!last || Math.hypot(ix - last[0], iy - last[1]) >= 2.5) {
        draftOp.set({ ...cur, points: [...cur.points, [ix, iy]] });
      }
    }
  }

  function handleCanvasUp() {
    if (cropDrag) {
      const wasCreate = cropDrag.mode === "create";
      cropDrag = null;
      const cur = cropRect();
      if (wasCreate && cur && (cur.width < 16 || cur.height < 16)) {
        const img = curImage();
        cropRect.set({ x: 0, y: 0, width: img.pixelWidth, height: img.pixelHeight });
      }
      return;
    }

    if (selectDrag) {
      const finishedDrag = selectDrag;
      selectDrag = null;
      isTransformingRedaction.set(false);
      if (finishedDrag.moved) {
        undoStack.update((u) => [...u, finishedDrag.preDragSnapshot]);
        redoStack.set([]);
        if (isRedactionOp(finishedDrag.origOp)) {
          void syncRedactionBacking(ops());
        }
      }
      return;
    }

    if (!isDrawing) return;
    isDrawing = false;
    const finished = draftOp();
    draftOp.set(null);
    if (!finished) return;

    // Ignore accidental tiny zero-size clicks
    if (finished.kind === "arrow") {
      if (Math.hypot(finished.x2 - finished.x1, finished.y2 - finished.y1) < 6) return;
    } else if (
      finished.kind === "rect" ||
      finished.kind === "ellipse" ||
      finished.kind === "pixelate" ||
      finished.kind === "blur" ||
      finished.kind === "erase"
    ) {
      if (Math.abs(finished.width) < 6 || Math.abs(finished.height) < 6) return;
    }

    pushOp(finished);
  }

  function drawAnnotations(cx: CanvasRenderingContext2D, size: CanvasSize) {
    cx.clearRect(0, 0, size.width, size.height);
    const { scale } = computeFit();
    const list = ops();
    const editingIdx = textDraft()?.editingIndex ?? null;
    const selIdx = selectedIndex();

    cx.save();
    cx.scale(scale, scale);

    for (let i = 0; i < list.length; i += 1) {
      if (editingIdx === i) continue;
      drawCanvasOp(cx, list[i], false);
    }
    const draft = draftOp();
    if (draft) {
      drawCanvasOp(cx, draft, true);
    }

    // Selection bounding box & resize handles
    if (selIdx !== null && selIdx >= 0 && selIdx < list.length && activeTool() === "select") {
      drawSelectionOverlay(cx, list[selIdx], scale, isTransformingRedaction());
    }

    // Secondary crop overlay & handles
    const cr = cropRect();
    if (activeTool() === "crop" && cr) {
      const img = curImage();
      drawCropOverlay(cx, cr, img.pixelWidth, img.pixelHeight, scale);
    }
    cx.restore();
  }

  const isDark = () => getPlatformPalette().isDark;
  const isMac = platform.os === "macos";

  // Undo/redo stay inline down to 760pt; below that they fold into the overflow menu.
  const showInlineUndoRedo = () => windowSize().width >= 860;

  function toolLabel(id: ToolKind): string {
    return TOOLS.find((t) => t.id === id)?.label ?? id;
  }

  function toolShortcut(id: ToolKind): string {
    return TOOLS.find((t) => t.id === id)?.shortcut.toUpperCase() ?? "";
  }

  /** Active tool inside a family, or the family's first tool when none is active. */
  function groupActiveTool(g: ToolGroupDef): ToolDef {
    const active = activeTool();
    const found = g.tools.includes(active)
      ? TOOLS.find((t) => t.id === active)
      : TOOLS.find((t) => t.id === g.tools[0]);
    return found ?? TOOLS[0];
  }

  function selectTool(t: ToolKind) {
    commitTextDraft();
    if (t === "crop") {
      enterCropMode();
      return;
    }
    if (activeTool() === "crop") {
      cropRect.set(null);
      cropDrag = null;
    }
    if (t !== "select") {
      selectedIndex.set(null);
    }
    activeTool.set(t);
  }

  function toolGroupItems(g: ToolGroupDef): MenuButtonItem[] {
    const items: MenuButtonItem[] = g.tools.map((id) => ({
      id: `tool:${id}`,
      label: `${toolLabel(id).replace(/ \([^)]*\)$/, "")} (${toolShortcut(id)})`,
      checked: activeTool() === id,
    }));
    if (g.id === "redact" && platform.os === "macos") {
      items.push({
        id: "sec-smart",
        label: "",
        inline: true,
        items: [
          {
            id: "action:smartRedact",
            label: busyAction() === "redact" ? "识别中…" : "智能打码",
            disabled: busyAction() !== null,
          },
        ],
      });
    }
    return items;
  }

  function handleToolGroupSelect(e: { id: string }) {
    if (e.id.startsWith("tool:")) {
      const t = e.id.slice(5) as ToolKind;
      selectTool(t);
    } else if (e.id === "action:smartRedact") {
      void handleSmartRedact();
    }
  }

  function toolGroupButton(g: ToolGroupDef) {
    const current = groupActiveTool(g);
    const inGroup = () => g.tools.includes(activeTool());
    const isRedactBusy = g.id === "redact" && busyAction() === "redact";
    return (
      <MenuButton
        accessibilityLabel={`${g.label}工具组`}
        tooltip={<TooltipPill text={`${g.label}：${current.label}`} />}
        items={toolGroupItems(g)}
        onSelect={handleToolGroupSelect}
        style={{
          height: 30,
          borderRadius: 8,
          borderCurve: "continuous",
          cursor: "pointer",
        }}
      >
        <View
          style={{
            height: 30,
            paddingHorizontal: 8,
            borderRadius: 8,
            borderCurve: "continuous",
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            backgroundColor: inGroup() ? "rgba(10, 132, 255, 0.14)" : "transparent",
          }}
        >
          <If
            when={!isRedactBusy}
            else={<NativeIcon name="sparkles" size={14} weight="semibold" color="#5E5CE6" />}
          >
            <NativeIcon
              name={current.icon}
              size={15}
              weight={inGroup() ? "semibold" : "regular"}
              color={inGroup() ? "#0A84FF" : token("foreground")}
            />
          </If>
          <NativeIcon
            name="chevronDown"
            size={9}
            weight="semibold"
            color={inGroup() ? "#0A84FF" : token("muted-foreground")}
          />
        </View>
      </MenuButton>
    );
  }

  function overflowMenuItems(): MenuButtonItem[] {
    const items: MenuButtonItem[] = [];
    if (!showInlineUndoRedo()) {
      items.push(
        { id: "action:undo", label: "撤销 (⌘Z)", disabled: undoStack().length === 0 },
        { id: "action:redo", label: "重做 (⌘⇧Z)", disabled: redoStack().length === 0 }
      );
    }
    if (selectedIndex() !== null) {
      items.push({ id: "action:deleteSelected", label: "删除选中标注 (⌫)", destructive: true });
    }
    if (platform.os === "macos") {
      items.push({
        id: "action:smartRedact",
        label: busyAction() === "redact" ? "正在识别隐私信息…" : "智能识别隐私打码",
        disabled: busyAction() !== null,
      });
    }
    items.push(
      { id: "action:pin", label: "转为贴图 (P)", disabled: busyAction() !== null },
      { id: "action:save", label: "另存为 PNG (⌘S)", disabled: busyAction() !== null },
      {
        id: "sec-clear",
        label: "",
        inline: true,
        items: [{ id: "action:clear", label: "清空全部标注", disabled: ops().length === 0, destructive: true }],
      }
    );
    return items;
  }

  function handleOverflowSelect(e: { id: string }) {
    switch (e.id) {
      case "action:undo":
        handleUndo();
        break;
      case "action:redo":
        handleRedo();
        break;
      case "action:deleteSelected":
        handleDeleteSelected();
        break;
      case "action:smartRedact":
        void handleSmartRedact();
        break;
      case "action:pin":
        void handlePin();
        break;
      case "action:save":
        void handleSave();
        break;
      case "action:clear":
        handleClearAll();
        break;
    }
  }

  function styleInspectorPopover() {
    const sizeLabel = () => SIZE_PRESETS.find((s) => s.id === activeSize())?.label ?? "中";
    const currentDot = () => sizeSpec().dot;
    return (
      <Popover
        placement="bottom"
        align="center"
        offset={8}
        popupStyle={{
          borderRadius: 14,
          borderCurve: "continuous",
          overflow: "hidden",
        }}
        trigger={
          <Button
            accessibilityLabel="颜色与粗细"
            tooltip={<TooltipPill text="颜色与线条粗细" />}
            style={{
              height: 30,
              paddingHorizontal: 10,
              borderRadius: 999,
              flexDirection: "row",
              alignItems: "center",
              gap: 7,
              backgroundColor: isDark() ? "rgba(255,255,255,0.06)" : "#F1F3F4",
              cursor: "pointer",
            }}
          >
            {/* Color well */}
            <View
              style={{
                width: 16,
                height: 16,
                borderRadius: 4,
                borderCurve: "continuous",
                backgroundColor: activeColor(),
                borderWidth: 1,
                borderColor: "rgba(0,0,0,0.18)",
              }}
            />
            {/* Stroke size indicator */}
            <View
              style={{
                width: 18,
                height: 18,
                borderRadius: 9,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: isDark() ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.05)",
              }}
            >
              <View
                style={{
                  width: currentDot(),
                  height: currentDot(),
                  borderRadius: 999,
                  backgroundColor: token("foreground"),
                }}
              />
            </View>
            <NativeIcon name="chevronDown" size={9} weight="semibold" color={token("muted-foreground")} />
          </Button>
        }
      >
        <View
          macos={glassMacosBackdrop()}
          style={[
            {
              width: 236,
              padding: 12,
              gap: 10,
              backgroundColor: isDark() ? "rgba(44, 44, 48, 0.94)" : "rgba(250, 250, 252, 0.96)",
            },
            glassSurfaceStyle({ variant: "regular", blurPx: 24 }),
          ]}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: token("muted-foreground") }}>颜色</Text>
            <Text style={{ fontSize: 11, color: token("muted-foreground") }}>{sizeLabel()}</Text>
          </View>

          {/* Larger, easy-to-hit swatches inside the inspector */}
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 6 }}>
            <Each of={COLORS} key={(c) => c}>
              {(c) => {
                const selected = () => activeColor() === c();
                return (
                  <Button
                    accessibilityLabel={`颜色 ${c()}`}
                    onPress={() => applyColorChoice(c())}
                    style={{
                      width: 30,
                      height: 30,
                      borderRadius: 999,
                      alignItems: "center",
                      justifyContent: "center",
                      borderWidth: selected() ? 2 : 0,
                      borderColor: "#0A84FF",
                      cursor: "pointer",
                    }}
                  >
                    <View
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 999,
                        backgroundColor: c(),
                        borderWidth: 0.5,
                        borderColor: "rgba(0,0,0,0.2)",
                      }}
                    />
                  </Button>
                );
              }}
            </Each>
          </View>

          <View style={{ height: 0.5, backgroundColor: token("border") }} />

          <Text style={{ fontSize: 11.5, fontWeight: "600", color: token("muted-foreground") }}>线条与字号</Text>
          <View
            style={{
              flexDirection: "row",
              gap: 4,
              padding: 3,
              borderRadius: 9,
              backgroundColor: isDark() ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)",
            }}
          >
            <Each of={SIZE_PRESETS} key={(s) => s.id}>
              {(s) => {
                const selected = () => activeSize() === s().id;
                return (
                  <Button
                    accessibilityLabel={`粗细 ${s().label}`}
                    onPress={() => applySizeChoice(s().id)}
                    style={{
                      flex: 1,
                      height: 28,
                      borderRadius: 7,
                      borderCurve: "continuous",
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 5,
                      backgroundColor: selected() ? token("card") : "transparent",
                      cursor: "pointer",
                    }}
                  >
                    <View
                      style={{
                        width: s().dot,
                        height: s().dot,
                        borderRadius: 999,
                        backgroundColor: selected() ? "#0A84FF" : token("muted-foreground"),
                      }}
                    />
                    <Text
                      style={{
                        fontSize: 11.5,
                        fontWeight: "500",
                        color: selected() ? token("foreground") : token("muted-foreground"),
                      }}
                    >
                      {s().label}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>
      </Popover>
    );
  }

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: isDark() ? "#1C1C1E" : "#F3F4F6",
        flexDirection: "column",
      }}
    >
      {/* Apple HIG Toolbar: three leading tool-family groups, one center style inspector
          popover, trailing primary actions with an overflow menu. Always a single row. */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: 52,
          paddingLeft: isMac ? 78 : 14,
          paddingRight: 14,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          backgroundColor: token("card"),
          borderBottomWidth: 0.5,
          borderBottomColor: token("border"),
        }}
      >
        {/* Leading group: Select + 3 collapsed tool-family menus + Secondary Crop */}
        <View
          desktop={{ windowDrag: false }}
          style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}
        >
          <Button
            accessibilityLabel="选择对象"
            tooltip={<TooltipPill text="选择 / 拖动 / 改字 / 删除 (V)" />}
            onPress={() => selectTool("select")}
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              borderCurve: "continuous",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor:
                activeTool() === "select" ? "rgba(10, 132, 255, 0.14)" : "transparent",
              cursor: "pointer",
            }}
            hoverStyle={{
              backgroundColor:
                activeTool() === "select"
                  ? "rgba(10, 132, 255, 0.18)"
                  : getPlatformPalette().subtleHoverBg,
            }}
          >
            <NativeIcon
              name="select"
              size={14.5}
              weight={activeTool() === "select" ? "semibold" : "regular"}
              color={activeTool() === "select" ? "#0A84FF" : token("foreground")}
            />
          </Button>
          {toolGroupButton(TOOL_GROUPS[0])}
          {toolGroupButton(TOOL_GROUPS[1])}
          {toolGroupButton(TOOL_GROUPS[2])}
          <Button
            accessibilityLabel="二次裁边"
            tooltip={<TooltipPill text="二次裁边 (C)" />}
            disabled={busyAction() !== null}
            onPress={() => {
              if (activeTool() === "crop") {
                cancelCropMode();
              } else {
                enterCropMode();
              }
            }}
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              borderCurve: "continuous",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor:
                activeTool() === "crop" ? "rgba(10, 132, 255, 0.14)" : "transparent",
              cursor: "pointer",
            }}
            hoverStyle={{
              backgroundColor:
                activeTool() === "crop"
                  ? "rgba(10, 132, 255, 0.18)"
                  : getPlatformPalette().subtleHoverBg,
            }}
          >
            <NativeIcon
              name="crop"
              size={15}
              weight={activeTool() === "crop" ? "semibold" : "regular"}
              color={activeTool() === "crop" ? "#0A84FF" : token("foreground")}
            />
          </Button>
        </View>

        {/* Center group: style inspector popover (color well + stroke size) */}
        <View
          desktop={{ windowDrag: false }}
          style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}
        >
          {styleInspectorPopover()}
        </View>

        {/* Trailing group: undo/redo + overflow menu + primary Copy / Upload */}
        <View
          desktop={{ windowDrag: false }}
          style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}
        >
          <If when={showInlineUndoRedo()}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              <Button
                accessibilityLabel="撤销"
                tooltip={<TooltipPill text="撤销 (⌘Z)" />}
                disabled={undoStack().length === 0}
                onPress={handleUndo}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: undoStack().length === 0 ? 0.35 : 1,
                  cursor: "pointer",
                }}
                hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
              >
                <NativeIcon name="undo" size={14} color={token("foreground")} />
              </Button>
              <Button
                accessibilityLabel="重做"
                tooltip={<TooltipPill text="重做 (⌘⇧Z)" />}
                disabled={redoStack().length === 0}
                onPress={handleRedo}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: redoStack().length === 0 ? 0.35 : 1,
                  cursor: "pointer",
                }}
                hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
              >
                <NativeIcon name="redo" size={14} color={token("foreground")} />
              </Button>
            </View>
          </If>

          <MenuButton
            accessibilityLabel="更多标注操作"
            tooltip={<TooltipPill text="更多操作" />}
            items={overflowMenuItems()}
            onSelect={handleOverflowSelect}
            style={{
              width: 28,
              height: 28,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
          >
            <View
              style={{
                width: 28,
                height: 28,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: isDark() ? "rgba(255,255,255,0.08)" : "#F1F3F4",
              }}
            >
              <NativeIcon name="more" size={14} color={isDark() ? "#F2F2F7" : "#3C4043"} />
            </View>
          </MenuButton>

          <Button
            accessibilityLabel="复制标注图"
            tooltip={<TooltipPill text="复制并关闭 (⌘C)" />}
            disabled={busyAction() !== null}
            onPress={() => void handleCopy()}
            style={{
              height: 28,
              paddingHorizontal: 11,
              borderRadius: 999,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              backgroundColor: isDark() ? "rgba(255,255,255,0.10)" : "#F1F3F4",
              cursor: "pointer",
            }}
            hoverStyle={{ backgroundColor: isDark() ? "rgba(255,255,255,0.16)" : "#E4E7EB" }}
          >
            <NativeIcon name="copy" size={12.5} color={isDark() ? "#F2F2F7" : "#3C4043"} />
            <Text style={{ fontSize: 12, fontWeight: "500", color: isDark() ? "#F2F2F7" : "#3C4043", userSelect: "none" }}>
              复制
            </Text>
          </Button>

          <Button
            accessibilityLabel="上传图床"
            tooltip={<TooltipPill text="压缩并上传图床 (⌘U)" />}
            disabled={busyAction() !== null}
            onPress={() => void handleUpload()}
            style={{
              height: 28,
              paddingHorizontal: 12,
              borderRadius: 999,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              backgroundColor: "#0A84FF",
              cursor: "pointer",
            }}
            hoverStyle={{ backgroundColor: "#0071E3" }}
          >
            <NativeIcon name="upload" size={12.5} color="#FFFFFF" />
            <Text style={{ fontSize: 12, fontWeight: "600", color: "#FFFFFF", userSelect: "none" }}>
              {busyAction() === "upload" ? "上传中…" : "上传"}
            </Text>
          </Button>
        </View>
      </View>

      {/* Main interactive canvas stage */}
      <View
        onLayout={(e) => {
          if (e.bounds.size.width > 0 && e.bounds.size.height > 0) {
            stageSize.set({ width: e.bounds.size.width, height: e.bounds.size.height });
          }
        }}
        style={{
          flex: 1,
          position: "relative",
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
        }}
      >
        {() => {
          const fit = computeFit();
          return (
            <View
              style={{
                position: "relative",
                width: fit.displayW,
                height: fit.displayH,
                borderRadius: 6,
                overflow: "hidden",
                boxShadow: "0 10px 30px rgba(0, 0, 0, 0.18)",
                backgroundColor: "transparent",
              }}
            >
              {/* Persistent current base image as zero-flash floor */}
              <Image
                src={curImage().fileUri}
                fadeDuration={0}
                style={{
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: fit.displayW,
                  height: fit.displayH,
                  objectFit: "fill",
                  zIndex: 0,
                }}
              />
              {/* Double-buffered slot A */}
              <If when={slotA().length > 0}>
                <Image
                  src={slotA()}
                  fadeDuration={0}
                  onLoad={() => handleSlotLoaded(0)}
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: fit.displayW,
                    height: fit.displayH,
                    objectFit: "fill",
                    zIndex: frontSlot() === 0 ? 2 : 1,
                  }}
                />
              </If>
              {/* Double-buffered slot B */}
              <If when={slotB().length > 0}>
                <Image
                  src={slotB()}
                  fadeDuration={0}
                  onLoad={() => handleSlotLoaded(1)}
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: fit.displayW,
                    height: fit.displayH,
                    objectFit: "fill",
                    zIndex: frontSlot() === 1 ? 2 : 1,
                  }}
                />
              </If>
              <Canvas
                draw={drawAnnotations}
                onPressDown={(e) => handleCanvasDown(e.position.x, e.position.y)}
                onMouseMove={(e) => handleCanvasMove(e.position.x, e.position.y, e.modifiers.shift)}
                onMouseUp={handleCanvasUp}
                onContextMenu={handleUndo}
                style={{
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: fit.displayW,
                  height: fit.displayH,
                  zIndex: 3,
                  cursor:
                    activeTool() === "text"
                      ? "text"
                      : activeTool() === "select"
                        ? "default"
                        : "crosshair",
                }}
              />

              {/* Inline text input popover when clicking with Text tool */}
              <If when={textDraft()}>
                {(td) => (
                  <View
                    style={{
                      position: "absolute",
                      left: td().viewX,
                      top: td().viewY,
                      zIndex: 10,
                      minWidth: 168,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 8,
                      backgroundColor: "rgba(255, 255, 255, 0.96)",
                      borderWidth: 1.5,
                      borderColor: "#0A84FF",
                      boxShadow: "0 4px 14px rgba(0, 0, 0, 0.18)",
                    }}
                  >
                    <Input
                      autoFocus
                      value={td().value}
                      placeholder="输入标注文字，回车确认"
                      onChange={(e) => {
                        const cur = textDraft();
                        if (cur) textDraft.set({ ...cur, value: e.value });
                      }}
                      onSubmit={commitTextDraft}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") textDraft.set(null);
                      }}
                      style={{
                        flex: 1,
                        minWidth: 120,
                        fontSize: 13,
                        fontWeight: "600",
                        color: activeColor(),
                        backgroundColor: "transparent",
                      }}
                    />
                    <Button
                      accessibilityLabel="确认文字"
                      onPress={commitTextDraft}
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 999,
                        backgroundColor: "#0A84FF",
                        alignItems: "center",
                        justifyContent: "center",
                        cursor: "pointer",
                      }}
                    >
                      <NativeIcon name="check" size={11} color="#FFFFFF" />
                    </Button>
                  </View>
                )}
              </If>
            </View>
          );
        }}

        {/* Floating Secondary Crop action pill */}
        <If when={activeTool() === "crop" && cropRect() !== null}>
          <View
            style={{
              position: "absolute",
              bottom: 34,
              left: 0,
              right: 0,
              alignItems: "center",
              zIndex: 12,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 999,
                backgroundColor: isDark() ? "rgba(32, 33, 38, 0.94)" : "rgba(255, 255, 255, 0.96)",
                borderWidth: 1,
                borderColor: isDark() ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.10)",
                boxShadow: "0 8px 24px rgba(0, 0, 0, 0.22)",
              }}
            >
              <Button
                accessibilityLabel="取消裁剪"
                disabled={busyAction() !== null}
                onPress={cancelCropMode}
                style={{
                  height: 28,
                  paddingHorizontal: 12,
                  borderRadius: 999,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: isDark() ? "rgba(255,255,255,0.10)" : "#F1F3F4",
                  cursor: "pointer",
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: "500",
                    color: isDark() ? "#F2F2F7" : "#3C4043",
                    userSelect: "none",
                  }}
                >
                  取消 (Esc)
                </Text>
              </Button>
              <Button
                accessibilityLabel="应用裁剪"
                disabled={busyAction() !== null}
                onPress={() => void applyCrop()}
                style={{
                  height: 28,
                  paddingHorizontal: 14,
                  borderRadius: 999,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  backgroundColor: "#0A84FF",
                  cursor: "pointer",
                }}
                hoverStyle={{ backgroundColor: "#0071E3" }}
              >
                <NativeIcon name="check" size={12} weight="semibold" color="#FFFFFF" />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: "600",
                    color: "#FFFFFF",
                    userSelect: "none",
                  }}
                >
                  {busyAction() === "crop" ? "裁剪中…" : "应用裁剪 (↵)"}
                </Text>
              </Button>
            </View>
          </View>
        </If>

        {/* Status footer hint */}
        <View
          style={{
            position: "absolute",
            bottom: 10,
            left: 0,
            right: 0,
            alignItems: "center",
            pointerEvents: "none",
          }}
        >
          <Text
            style={{
              fontSize: 11,
              color: token("muted-foreground"),
              userSelect: "none",
            }}
          >
            {activeTool() === "crop"
              ? "拖动边角或框选裁边区域 · 回车应用 · Esc 取消"
              : activeTool() === "select" && selectedIndex() !== null
                ? "已选中标注 · 拖动移动或调整手柄 · 双击文字修改 · ⌫ 删除"
                : `${curImage().pixelWidth} × ${curImage().pixelHeight} px · ${ops().length} 项标注 · V 选对象 · C 裁边 · ⌘Z 撤销`}
          </Text>
        </View>

        <If when={toast()}>
          {(msg) => (
            <View
              style={{
                position: "absolute",
                top: 16,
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
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: "500", color: "#FFFFFF", userSelect: "none" }}>
                  {msg()}
                </Text>
              </View>
            </View>
          )}
        </If>
      </View>
    </View>
  );
}

export function AnnotationEditorWindow(props: AnnotationEditorWindowProps) {
  return (
    <If when={activeEditor()}>
      {(itemAccessor) => {
        const item = itemAccessor();
        const winW = Math.max(880, Math.min(1240, Math.round(item.logicalWidth + 100)));
        const winH = Math.max(540, Math.min(780, Math.round(item.logicalHeight + 130)));
        return (
          <Window
            id="rpic-annotation-editor"
            title="标注截图"
            defaultSize={{ width: winW, height: winH }}
            minSize={{ width: 760, height: 480 }}
            defaultPosition="center"
            titleBar={{
              style: "hidden",
              height: platform.os === "macos" ? 52 : 44,
              controlsOffset: platform.os === "macos" ? { x: 16, y: 18 } : undefined,
              controls: "system",
            }}
            closeOnPress
            onOpenChange={(e) => {
              if (!e.open) closeActiveEditor();
            }}
          >
            {() => (
              <EditorContent
                item={item}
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
