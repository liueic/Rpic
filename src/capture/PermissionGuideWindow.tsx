import { openUrl, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import { RpicApi, type ScreenPermissionStatus } from "../api/rpicApi";
import { usePlatformTheme } from "../theme/platformTheme";
import { NativeButton } from "../ui/NativeControls";
import { NativeIcon } from "../ui/NativeIcon";
import {
  dismissPermissionGuide,
  permissionGuide,
  triggerScreenCapture,
} from "./captureState";

function PermissionGuideContent(props: {
  status: ScreenPermissionStatus;
  enableNotifications: () => boolean;
}) {
  usePlatformTheme();
  const recheckMessage = signal<string | null>(null);

  function handleOpenSystemSettings() {
    if (props.status.settingsUrl) {
      void openUrl(props.status.settingsUrl);
    }
    recheckMessage.set(
      "已打开「录屏与系统录音」：首次使用直接开启 Rpic；若是升级新版后无效，请先选中 Rpic 点左下角「−」删除，再点「+」重新添加并重启 Rpic。"
    );
  }

  function handleResetStaleCache() {
    const res = RpicApi.resetScreenPermissionCache();
    if (!res.ok) {
      recheckMessage.set(
        `自动重置失败（${res.error ?? "未知错误"}），请手动在系统设置中选中 Rpic 点左下角「−」删除后再用「+」添加。`
      );
      return;
    }
    RpicApi.requestScreenPermission();
    if (props.status.settingsUrl) {
      void openUrl(props.status.settingsUrl);
    }
    recheckMessage.set(
      "已清除旧版签名记录并打开系统设置：请在「录屏与系统录音」中勾选或点「+」添加 Rpic，随后重启应用即可生效。"
    );
  }

  function handleRecheck() {
    const latest = RpicApi.checkScreenPermission();
    if (latest.granted) {
      dismissPermissionGuide();
      queueMicrotask(() => {
        void triggerScreenCapture({ enableNotifications: props.enableNotifications() });
      });
      return;
    }
    recheckMessage.set(
      "系统仍未授权：若刚更新过 Rpic，请点「清除旧版记录」（或在系统设置中选中 Rpic 点左下角「−」删掉后用「+」重加），再重启 Rpic。"
    );
  }

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: token("background"),
        paddingHorizontal: 26,
        paddingTop: 32,
        paddingBottom: 22,
        justifyContent: "space-between",
      }}
    >
      <View style={{ gap: 14 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View
            style={{
              width: 40,
              height: 40,
              borderRadius: 12,
              borderCurve: "continuous",
              backgroundColor: "rgba(10, 132, 255, 0.12)",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <NativeIcon name="shield" size={20} color={token("primary")} />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ fontSize: 16, fontWeight: "600", color: token("foreground") }}>
              需要「屏幕录制」权限
            </Text>
            <Text style={{ fontSize: 12.5, color: token("muted-foreground") }}>
              用于冻结屏幕、吸附窗口、像素标尺与本地 OCR（完全离线，不上传隐私）
            </Text>
          </View>
        </View>

        <View
          style={{
            gap: 10,
            paddingTop: 6,
            paddingBottom: 4,
            borderTopWidth: 0.5,
            borderTopColor: token("border"),
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: "#F1F3F4",
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: "#3C4043" }}>首次授权</Text>
            </View>
            <Text style={{ flex: 1, fontSize: 13, lineHeight: 19, color: token("foreground") }}>
              点击「打开系统设置」前往「隐私与安全性 → 录屏与系统录音」，开启 Rpic 开关后重启应用。
            </Text>
          </View>

          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: "#F1F3F4",
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: "#3C4043" }}>更新失效</Text>
            </View>
            <Text style={{ flex: 1, fontSize: 13, lineHeight: 19, color: token("foreground") }}>
              升级版本后若开关已勾选仍无法截图，仅拨动开关不会刷新签名哈希。请先点「清除旧版记录」（或选中 Rpic 点左下角「−」彻底移除），再点「+」重新添加 Rpic 并重启。
            </Text>
          </View>
        </View>

        <If when={recheckMessage()}>
          {(msg) => (
            <View
              style={{
                paddingHorizontal: 12,
                paddingVertical: 9,
                borderRadius: 10,
                backgroundColor: "rgba(10, 132, 255, 0.08)",
              }}
            >
              <Text style={{ fontSize: 12, lineHeight: 17, color: token("foreground") }}>
                {msg()}
              </Text>
            </View>
          )}
        </If>
      </View>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingTop: 12,
          borderTopWidth: 0.5,
          borderTopColor: token("border"),
        }}
      >
        <If when={props.status.platform === "macos"} else={<View />}>
          <NativeButton
            variant="standard"
            label="清除旧版记录"
            onPress={handleResetStaleCache}
          />
        </If>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Button
            accessibilityLabel="暂不授权"
            onPress={dismissPermissionGuide}
            style={{
              height: 32,
              paddingHorizontal: 12,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
            hoverStyle={{ backgroundColor: "rgba(0, 0, 0, 0.05)" }}
          >
            <Text style={{ fontSize: 12.5, color: token("muted-foreground") }}>稍后再说</Text>
          </Button>

          <NativeButton
            variant="standard"
            label="重新检测"
            onPress={handleRecheck}
          />

          <NativeButton
            variant="accent"
            label="打开系统设置"
            onPress={handleOpenSystemSettings}
          />
        </View>
      </View>
    </View>
  );
}

export function PermissionGuideWindow(props: { enableNotifications: () => boolean }) {
  return (
    <If when={permissionGuide()}>
      {(statusAccessor) => (
        <Window
          id="rpic-capture-permission"
          title="屏幕录制权限引导"
          kind="dialog"
          defaultSize={{ width: 520, height: 356 }}
          minSize={{ width: 480, height: 330 }}
          defaultPosition="center"
          resizable={false}
          closeOnPress
          closeOnEscape
          onOpenChange={(e) => {
            if (!e.open) dismissPermissionGuide();
          }}
        >
          {() => (
            <PermissionGuideContent
              status={statusAccessor()}
              enableNotifications={props.enableNotifications}
            />
          )}
        </Window>
      )}
    </If>
  );
}
