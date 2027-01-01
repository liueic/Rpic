import type { AnnotationOp } from "../api/rpicApi";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ResizeHandle = "p1" | "p2" | "nw" | "ne" | "se" | "sw";

export interface HandlePoint {
  id: ResizeHandle;
  x: number;
  y: number;
}

export type CropHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "move";

export function normalizeRect(x: number, y: number, width: number, height: number): Rect {
  return {
    x: width >= 0 ? x : x + width,
    y: height >= 0 ? y : y + height,
    width: Math.abs(width),
    height: Math.abs(height),
  };
}

function distPointToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function estimateTextBounds(op: Extract<AnnotationOp, { kind: "text" }>): Rect {
  const px = op.fontSize;
  const lineH = Math.round(px * 1.28);
  const lines = op.text.trim().split(/\r?\n/);
  let maxW = px * 1.5;
  for (const line of lines) {
    let w = 0;
    for (let i = 0; i < line.length; i += 1) {
      w += line.charCodeAt(i) > 255 ? px * 1.02 : px * 0.62;
    }
    if (w > maxW) maxW = w;
  }
  const totalH = Math.max(1, lines.length) * lineH;
  return {
    x: op.x - 4,
    y: op.y - 2,
    width: maxW + 10,
    height: totalH + 6,
  };
}

export function getOpBounds(op: AnnotationOp): Rect {
  switch (op.kind) {
    case "arrow": {
      const pad = Math.max(10, op.strokeWidth * 1.5);
      const x0 = Math.min(op.x1, op.x2) - pad;
      const y0 = Math.min(op.y1, op.y2) - pad;
      const x1 = Math.max(op.x1, op.x2) + pad;
      const y1 = Math.max(op.y1, op.y2) + pad;
      return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    }
    case "rect":
    case "ellipse":
    case "pixelate":
    case "blur":
    case "erase":
      return normalizeRect(op.x, op.y, op.width, op.height);
    case "pen":
    case "highlighter": {
      if (op.points.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
      let minX = op.points[0][0];
      let minY = op.points[0][1];
      let maxX = minX;
      let maxY = minY;
      for (const [px, py] of op.points) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
      const pad = Math.max(6, op.strokeWidth * 0.55);
      return {
        x: minX - pad,
        y: minY - pad,
        width: Math.max(8, maxX - minX + pad * 2),
        height: Math.max(8, maxY - minY + pad * 2),
      };
    }
    case "step": {
      const r = op.radius ?? 20;
      return { x: op.x - r, y: op.y - r, width: r * 2, height: r * 2 };
    }
    case "text":
      return estimateTextBounds(op);
  }
}

export function getOpHandles(op: AnnotationOp): HandlePoint[] {
  switch (op.kind) {
    case "arrow":
      return [
        { id: "p1", x: op.x1, y: op.y1 },
        { id: "p2", x: op.x2, y: op.y2 },
      ];
    case "rect":
    case "ellipse":
    case "pixelate":
    case "blur":
    case "erase": {
      const r = normalizeRect(op.x, op.y, op.width, op.height);
      return [
        { id: "nw", x: r.x, y: r.y },
        { id: "ne", x: r.x + r.width, y: r.y },
        { id: "se", x: r.x + r.width, y: r.y + r.height },
        { id: "sw", x: r.x, y: r.y + r.height },
      ];
    }
    default:
      return [];
  }
}

export function hitTestHandle(
  op: AnnotationOp,
  ix: number,
  iy: number,
  tol: number
): ResizeHandle | null {
  let best: ResizeHandle | null = null;
  let bestDist = tol;
  for (const h of getOpHandles(op)) {
    const d = Math.hypot(ix - h.x, iy - h.y);
    if (d <= bestDist) {
      bestDist = d;
      best = h.id;
    }
  }
  return best;
}

function hitTestOpDirect(op: AnnotationOp, ix: number, iy: number, tol: number): boolean {
  switch (op.kind) {
    case "arrow":
      return distPointToSegment(ix, iy, op.x1, op.y1, op.x2, op.y2) <= Math.max(tol, op.strokeWidth * 1.3 + 4);
    case "pen":
    case "highlighter": {
      if (op.points.length === 0) return false;
      const th = Math.max(tol, op.strokeWidth * 0.65 + 4);
      if (op.points.length === 1) {
        return Math.hypot(ix - op.points[0][0], iy - op.points[0][1]) <= th;
      }
      for (let i = 1; i < op.points.length; i += 1) {
        const [x1, y1] = op.points[i - 1];
        const [x2, y2] = op.points[i];
        if (distPointToSegment(ix, iy, x1, y1, x2, y2) <= th) return true;
      }
      return false;
    }
    case "step": {
      const r = op.radius ?? 20;
      return Math.hypot(ix - op.x, iy - op.y) <= r + tol * 0.5;
    }
    case "text": {
      const b = estimateTextBounds(op);
      const pad = tol * 0.4;
      return (
        ix >= b.x - pad &&
        ix <= b.x + b.width + pad &&
        iy >= b.y - pad &&
        iy <= b.y + b.height + pad
      );
    }
    case "rect": {
      const r = normalizeRect(op.x, op.y, op.width, op.height);
      const th = Math.max(tol, op.strokeWidth * 0.8 + 4);
      const nearTop = distPointToSegment(ix, iy, r.x, r.y, r.x + r.width, r.y) <= th;
      const nearBottom =
        distPointToSegment(ix, iy, r.x, r.y + r.height, r.x + r.width, r.y + r.height) <= th;
      const nearLeft = distPointToSegment(ix, iy, r.x, r.y, r.x, r.y + r.height) <= th;
      const nearRight =
        distPointToSegment(ix, iy, r.x + r.width, r.y, r.x + r.width, r.y + r.height) <= th;
      return nearTop || nearBottom || nearLeft || nearRight;
    }
    case "ellipse": {
      const r = normalizeRect(op.x, op.y, op.width, op.height);
      const rx = Math.max(1, r.width / 2);
      const ry = Math.max(1, r.height / 2);
      const cx = r.x + rx;
      const cy = r.y + ry;
      const th = Math.max(tol, op.strokeWidth * 0.8 + 4);
      const normOuter =
        ((ix - cx) * (ix - cx)) / ((rx + th) * (rx + th)) +
        ((iy - cy) * (iy - cy)) / ((ry + th) * (ry + th));
      const innerRx = Math.max(0.5, rx - th);
      const innerRy = Math.max(0.5, ry - th);
      const normInner =
        ((ix - cx) * (ix - cx)) / (innerRx * innerRx) +
        ((iy - cy) * (iy - cy)) / (innerRy * innerRy);
      return normOuter <= 1 && (rx <= th || ry <= th || normInner >= 1);
    }
    case "pixelate":
    case "blur":
    case "erase": {
      const r = normalizeRect(op.x, op.y, op.width, op.height);
      const pad = tol * 0.35;
      return (
        ix >= r.x - pad &&
        ix <= r.x + r.width + pad &&
        iy >= r.y - pad &&
        iy <= r.y + r.height + pad
      );
    }
  }
}

/**
 * Hit-tests annotations in reverse z-order.
 * Pass 1 checks strokes, filled badges, text, and redactions directly so small items
 * inside a hollow rectangle/ellipse remain effortless to select.
 * Pass 2 falls back to clicking inside a hollow rectangle/ellipse interior.
 */
export function hitTestOp(ops: AnnotationOp[], ix: number, iy: number, tol: number): number {
  for (let i = ops.length - 1; i >= 0; i -= 1) {
    if (hitTestOpDirect(ops[i], ix, iy, tol)) return i;
  }
  for (let i = ops.length - 1; i >= 0; i -= 1) {
    const op = ops[i];
    if (op.kind === "rect" || op.kind === "ellipse") {
      const r = normalizeRect(op.x, op.y, op.width, op.height);
      if (ix >= r.x && ix <= r.x + r.width && iy >= r.y && iy <= r.y + r.height) {
        return i;
      }
    }
  }
  return -1;
}

export function translateOp(op: AnnotationOp, dx: number, dy: number): AnnotationOp {
  switch (op.kind) {
    case "arrow":
      return { ...op, x1: op.x1 + dx, y1: op.y1 + dy, x2: op.x2 + dx, y2: op.y2 + dy };
    case "rect":
    case "ellipse":
    case "pixelate":
    case "blur":
    case "erase":
      return { ...op, x: op.x + dx, y: op.y + dy };
    case "pen":
    case "highlighter":
      return { ...op, points: op.points.map(([px, py]) => [px + dx, py + dy]) };
    case "step":
    case "text":
      return { ...op, x: op.x + dx, y: op.y + dy };
  }
}

export function resizeOp(
  origOp: AnnotationOp,
  handle: ResizeHandle,
  ix: number,
  iy: number,
  shiftHeld: boolean
): AnnotationOp {
  if (origOp.kind === "arrow") {
    if (handle === "p1") {
      let x1 = ix;
      let y1 = iy;
      if (shiftHeld) {
        const dx = x1 - origOp.x2;
        const dy = y1 - origOp.y2;
        const len = Math.hypot(dx, dy);
        const snap = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        x1 = origOp.x2 + len * Math.cos(snap);
        y1 = origOp.y2 + len * Math.sin(snap);
      }
      return { ...origOp, x1, y1 };
    }
    if (handle === "p2") {
      let x2 = ix;
      let y2 = iy;
      if (shiftHeld) {
        const dx = x2 - origOp.x1;
        const dy = y2 - origOp.y1;
        const len = Math.hypot(dx, dy);
        const snap = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        x2 = origOp.x1 + len * Math.cos(snap);
        y2 = origOp.y1 + len * Math.sin(snap);
      }
      return { ...origOp, x2, y2 };
    }
    return origOp;
  }

  if (
    origOp.kind === "rect" ||
    origOp.kind === "ellipse" ||
    origOp.kind === "pixelate" ||
    origOp.kind === "blur" ||
    origOp.kind === "erase"
  ) {
    const r = normalizeRect(origOp.x, origOp.y, origOp.width, origOp.height);
    let anchorX = r.x;
    let anchorY = r.y;
    if (handle === "nw") {
      anchorX = r.x + r.width;
      anchorY = r.y + r.height;
    } else if (handle === "ne") {
      anchorX = r.x;
      anchorY = r.y + r.height;
    } else if (handle === "sw") {
      anchorX = r.x + r.width;
      anchorY = r.y;
    } else if (handle === "se") {
      anchorX = r.x;
      anchorY = r.y;
    }

    let w = ix - anchorX;
    let h = iy - anchorY;
    if (shiftHeld) {
      const side = Math.max(Math.abs(w), Math.abs(h));
      w = Math.sign(w || 1) * side;
      h = Math.sign(h || 1) * side;
    }
    const minSize = 8;
    if (Math.abs(w) < minSize) w = Math.sign(w || 1) * minSize;
    if (Math.abs(h) < minSize) h = Math.sign(h || 1) * minSize;

    const next = normalizeRect(anchorX, anchorY, w, h);
    return { ...origOp, x: next.x, y: next.y, width: next.width, height: next.height };
  }

  return origOp;
}

export function translateOpsForCrop(
  ops: AnnotationOp[],
  cropX: number,
  cropY: number,
  cropW: number,
  cropH: number
): AnnotationOp[] {
  const out: AnnotationOp[] = [];
  for (const op of ops) {
    const shifted = translateOp(op, -cropX, -cropY);
    const b = getOpBounds(shifted);
    const intersects =
      b.x + b.width > 0 && b.y + b.height > 0 && b.x < cropW && b.y < cropH;
    if (intersects) {
      out.push(shifted);
    }
  }
  return out;
}

export function getCropHandles(rect: Rect): { id: Exclude<CropHandle, "move">; x: number; y: number }[] {
  const mx = rect.x + rect.width / 2;
  const my = rect.y + rect.height / 2;
  return [
    { id: "nw", x: rect.x, y: rect.y },
    { id: "n", x: mx, y: rect.y },
    { id: "ne", x: rect.x + rect.width, y: rect.y },
    { id: "e", x: rect.x + rect.width, y: my },
    { id: "se", x: rect.x + rect.width, y: rect.y + rect.height },
    { id: "s", x: mx, y: rect.y + rect.height },
    { id: "sw", x: rect.x, y: rect.y + rect.height },
    { id: "w", x: rect.x, y: my },
  ];
}

export function hitTestCropHandle(
  rect: Rect,
  ix: number,
  iy: number,
  tol: number
): CropHandle | null {
  let best: CropHandle | null = null;
  let bestDist = tol;
  for (const h of getCropHandles(rect)) {
    const d = Math.hypot(ix - h.x, iy - h.y);
    if (d <= bestDist) {
      bestDist = d;
      best = h.id;
    }
  }
  if (best) return best;
  if (ix >= rect.x && ix <= rect.x + rect.width && iy >= rect.y && iy <= rect.y + rect.height) {
    return "move";
  }
  return null;
}

export function applyCropHandleDrag(
  start: Rect,
  handle: CropHandle,
  dx: number,
  dy: number,
  maxW: number,
  maxH: number
): Rect {
  const minDim = Math.min(24, maxW, maxH);
  if (handle === "move") {
    const nx = Math.max(0, Math.min(maxW - start.width, start.x + dx));
    const ny = Math.max(0, Math.min(maxH - start.height, start.y + dy));
    return { x: nx, y: ny, width: start.width, height: start.height };
  }

  let left = start.x;
  let top = start.y;
  let right = start.x + start.width;
  let bottom = start.y + start.height;

  if (handle.includes("w")) {
    left = Math.max(0, Math.min(right - minDim, start.x + dx));
  }
  if (handle.includes("e")) {
    right = Math.min(maxW, Math.max(left + minDim, start.x + start.width + dx));
  }
  if (handle.includes("n")) {
    top = Math.max(0, Math.min(bottom - minDim, start.y + dy));
  }
  if (handle.includes("s")) {
    bottom = Math.min(maxH, Math.max(top + minDim, start.y + start.height + dy));
  }

  return {
    x: left,
    y: top,
    width: Math.max(minDim, right - left),
    height: Math.max(minDim, bottom - top),
  };
}
