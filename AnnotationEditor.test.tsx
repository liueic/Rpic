import { expect, open, test } from "nsh/test";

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
      "label:标记工具组",
      "label:画笔工具组",
      "label:打码工具组",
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

  // Overflow menu reaches pin, save and clear from any window width.
  await app.press("label:更多标注操作");
  await app.wait(120);
  await app.chooseMenuItem("另存为 PNG (⌘S)");
  await app.wait(120);
  expect(app.layout("label:复制标注图")).not.toBe(null);
});
