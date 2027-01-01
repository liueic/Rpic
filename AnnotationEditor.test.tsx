import { expect, open, test } from "nsh/test";
import type { AnnotationOp } from "./src/api/rpicApi";
import {
  applyCropHandleDrag,
  hitTestCropHandle,
  hitTestHandle,
  hitTestOp,
  resizeOp,
  translateOp,
  translateOpsForCrop,
} from "./src/capture/annotationGeometry";

test("Apple HIG collapsed annotation toolbar stays single-row and fits narrow/medium/wide windows", async () => {
  for (const w of [760, 900, 1120]) {
    const app = await open("./scripts/test-fixtures/AnnotationEditorHarness.tsx", {
      platform: "macos",
      width: w,
      height: 680,
      reducedMotion: true,
    });
    await app.wait(250);

    const labels = [
      "label:选择对象",
      "label:标记工具组",
      "label:画笔工具组",
      "label:打码工具组",
      "label:二次裁边",
      "label:颜色与粗细",
      "label:更多标注操作",
      "label:复制标注图",
      "label:上传图床",
    ];
    const rects = labels.map((l) => ({ l, r: app.layout(l) }));
    const toolbarTop = Math.min(...rects.map((x) => x.r!.y));
    for (const { l, r } of rects) {
      expect(r).not.toBe(null);
      expect(r!.x >= 0).toBe(true);
      expect(r!.x + r!.width <= w - 4).toBe(true);
      expect(Math.abs(r!.y - toolbarTop) <= 1).toBe(true);
    }
    // Old flat tools (e.g. Ellipse) should not clutter the collapsed toolbar.
    expect(app.layout("label:椭圆 (O)")).toBe(null);
  }

  // Style inspector popover opens with larger swatches and size presets.
  const app = await open("./scripts/test-fixtures/AnnotationEditorHarness.tsx", {
    platform: "macos",
    width: 900,
    height: 680,
    reducedMotion: true,
  });
  await app.wait(250);
  await app.press("label:颜色与粗细");
  await app.wait(250);
  expect(app.layout("label:颜色 #FF9500")).not.toBe(null);
  await app.press("label:颜色 #FF9500");
  await app.press("label:粗细 粗");
  await app.wait(80);

  // Selecting a tool from the system group menu updates the trigger icon and keeps all controls visible.
  await app.press("label:标记工具组");
  await app.wait(120);
  await app.chooseMenuItem("矩形 (R)");
  await app.wait(120);
  expect(app.texts()).toContain("复制");
  expect(app.layout("label:上传图床")).not.toBe(null);

  // Secondary crop toggles floating confirm/cancel bar cleanly.
  await app.press("label:二次裁边");
  await app.wait(120);
  expect(app.layout("label:应用裁剪")).not.toBe(null);
  expect(app.layout("label:取消裁剪")).not.toBe(null);
  await app.press("label:取消裁剪");
  await app.wait(120);
  expect(app.layout("label:应用裁剪")).toBe(null);

  // Overflow menu reaches pin, save and clear from any window width.
  await app.press("label:更多标注操作");
  await app.wait(120);
  await app.chooseMenuItem("另存为 PNG (⌘S)");
  await app.wait(120);
  expect(app.layout("label:复制标注图")).not.toBe(null);
});

test("annotation geometry hit-testing, moving, resizing, and crop translation", () => {
  const ops: AnnotationOp[] = [
    { kind: "rect", x: 50, y: 50, width: 200, height: 150, color: "#FF3B30", strokeWidth: 4 },
    { kind: "arrow", x1: 80, y1: 100, x2: 180, y2: 100, color: "#0A84FF", strokeWidth: 4 },
    { kind: "text", x: 90, y: 140, text: "API Key", color: "#1D1D1F", fontSize: 24 },
    { kind: "erase", x: 300, y: 220, width: 80, height: 40, color: null },
  ];

  // Arrow inside rect is hit before the hollow rect's interior
  expect(hitTestOp(ops, 130, 100, 10)).toBe(1);
  // Clicking text hits text op
  expect(hitTestOp(ops, 110, 152, 10)).toBe(2);
  // Clicking redaction block hits erase op
  expect(hitTestOp(ops, 340, 240, 10)).toBe(3);
  // Clicking rect border hits rect
  expect(hitTestOp(ops, 50, 125, 10)).toBe(0);
  // Empty canvas returns -1
  expect(hitTestOp(ops, 10, 10, 8)).toBe(-1);

  // Handle hit-test & resize on arrow endpoint
  expect(hitTestHandle(ops[1], 180, 100, 12)).toBe("p2");
  const resizedArrow = resizeOp(ops[1], "p2", 220, 140, false);
  expect(resizedArrow.kind === "arrow" && resizedArrow.x2 === 220 && resizedArrow.y2 === 140).toBe(true);

  // Translate moves all coordinates cleanly
  const movedRect = translateOp(ops[0], 25, -10);
  expect(movedRect.kind === "rect" && movedRect.x === 75 && movedRect.y === 40).toBe(true);

  // Crop translation shifts ops and drops ops completely outside crop bounds
  const shifted = translateOpsForCrop(ops, 40, 40, 220, 170);
  expect(shifted.length).toBe(3); // erase at (300, 220) is outside [40..260, 40..210]
  expect(shifted[0].kind === "rect" && shifted[0].x === 10 && shifted[0].y === 10).toBe(true);

  // Crop handle drag clamps inside image bounds
  const baseCrop = { x: 100, y: 100, width: 200, height: 120 };
  expect(hitTestCropHandle(baseCrop, 100, 100, 12)).toBe("nw");
  expect(hitTestCropHandle(baseCrop, 200, 160, 12)).toBe("move");
  const dragged = applyCropHandleDrag(baseCrop, "nw", 40, 20, 500, 400);
  expect(dragged).toEqual({ x: 140, y: 120, width: 160, height: 100 });
});
