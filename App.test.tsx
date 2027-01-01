import { expect, open, test } from "nsh/test";

test("renders Tahoe glass shell, navigates sections, and opens Settings & Storage windows", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 980,
    height: 660,
    reducedMotion: true,
  });

  expect(app.texts()).toContain("上传");
  expect(app.texts()).toContain("相册");
  expect(app.texts()).toContain("云端桶");
  expect(app.texts()).toContain("管理图床配置…");
  expect(app.texts()).toContain("链接格式");
  expect(app.texts()).toContain("自定义");
  expect(app.texts().some((t) => t.includes("发现新版本"))).toBe(false);

  await app.press("相册");
  await app.wait(100);
  expect(app.texts()).toContain("相册");

  await app.press("云端桶");
  await app.wait(100);
  expect(app.texts()).toContain("云端桶");

  await app.press("上传");
  await app.wait(100);

  // Open Settings window via gear and verify capture shortcut recorder + inline updater UI
  await app.press("label:设置");
  expect(app.window("rpic-settings").state()?.visible).toBe(true);
  expect(app.texts()).toContain("区域截图");
  expect(app.texts()).toContain("服务与兼容");
  await app.press("label:设置分类：备份与关于");
  await app.wait(100);
  expect(app.texts()).toContain("软件更新");
  expect(app.texts()).toContain("检查更新");
  await app.window("rpic-settings").pressClose();

  // Open Storage manager via sidebar button
  await app.press("label:管理全部图床配置");
  expect(app.window("rpic-storage").state()?.visible).toBe(true);
  expect(app.texts()).toContain("导入 PicList");
});

test("upload toolbar never overlaps across narrow, medium, and wide window widths", async () => {
  for (const w of [640, 880, 1020]) {
    const app = await open("./App.tsx", { width: w, height: 680, reducedMotion: true });
    await app.wait(200);
    const labels = ["Markdown", "URL", "HTML", "UBB", "自定义"];
    const rects = labels.map((l) => app.layout(`text:${l}`));
    const linkLabel = app.layout("text:链接格式")!;
    const leftStatus =
      app.layout("text:未配置图床") ??
      app.layout("text:AVIF · Q80") ??
      app.layout("text:WebP · Q80");
    const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
      a.x < b.x + b.width - 1 && a.x + a.width > b.x + 1 &&
      a.y < b.y + b.height - 1 && a.y + a.height > b.y + 1;

    for (let i = 0; i < labels.length; i++) {
      const r = rects[i];
      expect(r).not.toBe(null);
      expect(r!.x + r!.width <= w - 12).toBe(true);
    }
    if (leftStatus) {
      expect(overlaps(leftStatus, linkLabel)).toBe(false);
    }
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        expect(overlaps(rects[i]!, rects[j]!)).toBe(false);
      }
    }
  }
});

test("keeps page state across tab switches and deep-links settings without remounting", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 980,
    height: 660,
    reducedMotion: true,
  });
  await app.wait(120);

  // Type a gallery search, switch away and back: the kept-alive page must still hold it.
  await app.press("相册");
  await app.wait(120);
  const searchSelector = "label:搜索文件名或路径…";
  await app.type(searchSelector, "persist-me");
  await app.wait(80);
  expect(app.value(searchSelector)).toBe("persist-me");

  await app.press("上传");
  await app.wait(80);
  await app.press("相册");
  await app.wait(80);
  expect(app.value(searchSelector)).toBe("persist-me");

  // Settings shows the requested category when opened through a page deep-link.
  await app.press("上传");
  await app.wait(80);
  await app.press("label:压缩设置");
  expect(app.window("rpic-settings").state()?.visible).toBe(true);
  expect(app.texts()).toContain("压缩");
  await app.window("rpic-settings").pressClose();

  // Reopening the Storage window keeps a single window and applies the new selection.
  await app.press("label:管理全部图床配置");
  expect(app.window("rpic-storage").state()?.visible).toBe(true);
  await app.window("rpic-storage").pressClose();
  await app.press("label:管理全部图床配置");
  expect(app.window("rpic-storage").state()?.visible).toBe(true);
  await app.window("rpic-storage").pressClose();

  // MiniDrop toggles at runtime through the transient shell signal (no settings write required).
  await app.press("label:打开悬浮上传窗");
  expect(app.window("rpic-mini-drop").state()?.visible).toBe(true);
  await app.press("label:关闭悬浮上传窗");
  expect(Boolean(app.window("rpic-mini-drop").state()?.visible)).toBe(false);
});
