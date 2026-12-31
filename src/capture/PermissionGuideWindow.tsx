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
    recheckMessage.set("已在系统设置中打开「录屏与系统录音」，勾选 Rpic 后点击下方重新检测。");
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
      "系统尚未报告已授权：若刚刚更新过 Rpic，请先取消勾选再重新开启 Rpic，必要时重启应用。"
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
              用于冻结屏幕、吸附窗口与精准取色（完全本地处理，不上传隐私）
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
              <Text style={{ fontSize: 11, fontWeight: "600", color: "#3C4043" }}>步骤 1</Text>
            </View>
            <Text style={{ flex: 1, fontSize: 13, lineHeight: 19, color: token("foreground") }}>
              点击下方按钮直达「系统设置 → 隐私与安全性 → 录屏与系统录音」，找到并开启 Rpic。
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
              <Text style={{ fontSize: 11, fontWeight: "600", color: "#3C4043" }}>步骤 2</Text>
            </View>
            <Text style={{ flex: 1, fontSize: 13, lineHeight: 19, color: token("foreground") }}>
              若刚升级过 Rpic 版本但开关已勾选，请先关闭再重新开启开关（自签名更新后 macOS 会重置授权签名）。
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
          justifyContent: "flex-end",
          gap: 8,
          paddingTop: 12,
          borderTopWidth: 0.5,
          borderTopColor: token("border"),
        }}
      >
        <Button
          accessibilityLabel="暂不授权"
          onPress={dismissPermissionGuide}
          style={{
            height: 32,
            paddingHorizontal: 14,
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
          defaultSize={{ width: 480, height: 320 }}
          minSize={{ width: 440, height: 290 }}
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
