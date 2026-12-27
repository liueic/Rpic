import { expect, open, test } from "nsh/test";

test("renders full Rpic Fluent 2 app and navigates all 5 views", async () => {
  const app = await open("./App.tsx", {
    width: 1020,
    height: 680,
    reducedMotion: true,
  });

  expect(app.texts()).toContain("Rpic");
  expect(app.texts()).toContain("将图片拖拽到此处，或点击选择文件");

  await app.press("相册");
  expect(app.texts()).toContain("相册（Gallery）");

  await app.press("云端桶");
  expect(app.texts()).toContain("云端存储桶");

  await app.press("S3 图床");
  expect(app.texts()).toContain("S3 对象存储配置");
  await app.press("新建 S3 配置");
  expect(app.texts()).toContain("测试连接");

  await app.press("压缩与设置");
  expect(app.texts()).toContain("上传前图片压缩");
  expect(app.texts()).toContain("本地压缩试跑");
  expect(app.texts()).toContain("配置备份与 S3 相册云同步");

  await app.press("上传");
  expect(app.texts()).toContain("链接格式");
});
