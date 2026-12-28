import { expect, open, test } from "nsh/test";

test("renders native shell, navigates main sections, and opens Settings window", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 980,
    height: 660,
    reducedMotion: true,
  });

  // Sidebar items exist and old chrome redundancy is gone
  expect(app.texts()).toContain("上传");
  expect(app.texts()).toContain("相册");
  expect(app.texts()).toContain("云端桶");
  expect(app.texts()).toContain("图床");
  expect(app.texts()).not.toContain("Rpic · Native Shell");
  expect(app.texts()).toContain("拖入图片或文件夹到此处");
  expect(app.texts()).toContain("链接格式");

  await app.press("相册");
  await app.wait(100);
  expect(app.texts()).toContain("相册");

  await app.press("云端桶");
  await app.wait(100);
  expect(app.texts()).toContain("云端桶");

  await app.press("图床");
  await app.wait(100);
  expect(app.texts()).toContain("存储位置");

  // Settings opens in its own macOS window
  await app.press("label:设置");
  expect(app.window("rpic-settings").state()?.visible).toBe(true);
  expect(app.texts()).toContain("服务与兼容");
  expect(app.windowIds()).toContain("rpic-settings");
});
