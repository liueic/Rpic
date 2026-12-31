import { platform, Scroll, signal, Text, token, View, type JSX } from "nsh";
import { Button } from "nsh/base";
import { profileSubtitle, type StorageProfile } from "../api/rpicApi";
import { getPlatformPalette } from "../theme/platformTheme";
import { NativeIcon, type NativeIconName } from "../ui/NativeIcon";
import {
  hasActionableUpdate,
  updateDownloadPercent,
  updateState,
} from "../updater/appUpdater";
import {
  SIDEBAR_DEFAULT_WIDTH,
  setSidebarWidth,
  sidebarHidden,
  sidebarWidth,
} from "./sidebarState";

export type NavPage = "upload" | "gallery" | "cloud";
export type NavTab = NavPage;

interface NavItem {
  id: NavPage;
  label: string;
  icon: NativeIconName;
}

const NAV_ITEMS: NavItem[] = [
  { id: "upload", label: "上传", icon: "upload" },
  { id: "gallery", label: "相册", icon: "gallery" },
  { id: "cloud", label: "云端桶", icon: "folder" },
];

export interface AppShellProps {
  activeTab: () => NavPage;
  onSelectTab: (tab: NavPage) => void;
  itemCount: () => number;
  profiles: () => StorageProfile[];
  activeProfileId: () => string;
  onSelectProfileId: (id: string) => void;
  onOpenStorageManager: (profileId?: string, create?: boolean) => void;
  onOpenSettings?: (initialCategory?: "general" | "compress" | "links" | "service" | "data") => void;
  miniDropOpen?: () => boolean;
  onToggleMiniDrop?: () => void;
  children: () => JSX.Element;
}

const IS_MAC = platform.os === "macos";
const MAC_26_PLUS = IS_MAC && parseInt(String(platform.version), 10) >= 26;

/** Soft ambient color field extending beneath the floating glass sidebar so glass refracts real color. */
function AmbientLightBackdrop() {
  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        bottom: 0,
        width: 480,
        backgroundImage: getPlatformPalette().isDark
          ? "radial-gradient(circle at 16% 20%, rgba(10, 132, 255, 0.28) 0%, rgba(10, 132, 255, 0) 62%), radial-gradient(circle at 10% 78%, rgba(94, 92, 230, 0.24) 0%, rgba(94, 92, 230, 0) 60%)"
          : "radial-gradient(circle at 16% 18%, rgba(0, 122, 255, 0.20) 0%, rgba(0, 122, 255, 0) 62%), radial-gradient(circle at 10% 80%, rgba(110, 100, 255, 0.17) 0%, rgba(110, 100, 255, 0) 60%), radial-gradient(circle at 30% 52%, rgba(52, 199, 89, 0.12) 0%, rgba(52, 199, 89, 0) 55%)",
      }}
    />
  );
}

/**
 * Tahoe Liquid Glass workspace (WWDC25):
 * - Floating sidebar: true NSGlassEffectView (`glassEffect: "regular"`) with 22pt continuous
 *   radius floating inside an inset, no legacy NSVisualEffectView blocking it.
 * - Ambient light field extends beneath the glass island so glass has color to refract.
 */
export function AppShell(props: AppShellProps) {
  let dragAnchor: { x: number; width: number } | null = null;
  const isResizing = signal(false);

  return (
    <View
      style={{
        flex: 1,
        position: "relative",
        flexDirection: "row",
        backgroundColor: token("background"),
      }}
    >
      <If when={IS_MAC && !sidebarHidden()}>
        <AmbientLightBackdrop />
      </If>

      <If when={!sidebarHidden()}>
        <View
          desktop={{ windowDrag: true }}
          style={[
            {
              width: sidebarWidth(),
              flexShrink: 0,
              flexDirection: "column",
              paddingTop: IS_MAC ? 52 : 14,
              paddingHorizontal: 10,
              paddingBottom: 8,
              backgroundColor: IS_MAC ? "transparent" : token("sidebar"),
            },
            IS_MAC && MAC_26_PLUS
              ? { glassEffect: "regular", backdropFilter: "blur(28px)" }
              : IS_MAC
                ? {
                    backgroundColor: getPlatformPalette().isDark
                      ? "rgba(40, 40, 46, 0.86)"
                      : "rgba(240, 243, 250, 0.86)",
                    backdropFilter: "blur(28px) saturate(1.5)",
                  }
                : {},
          ]}
        >
          <View style={{ gap: 3 }}>
            <Each of={NAV_ITEMS} key={(item) => item.id}>
              {(item) => {
                const isSelected = () => props.activeTab() === item().id;
                return (
                  <Button
                    selected={isSelected()}
                    accessibilityLabel={item().label}
                    onPress={() => props.onSelectTab(item().id)}
                    style={{
                      height: 32,
                      borderRadius: 8,
                      borderCurve: "continuous",
                      flexDirection: "row",
                      alignItems: "center",
                      paddingLeft: 10,
                      paddingRight: 10,
                      backgroundColor: isSelected()
                        ? getPlatformPalette().navSelectedBg
                        : "transparent",
                      cursor: "default",
                    }}
                    hoverStyle={{
                      backgroundColor: isSelected()
                        ? getPlatformPalette().navSelectedBg
                        : getPlatformPalette().subtleHoverBg,
                    }}
                  >
                    <NativeIcon
                      name={item().icon}
                      size={16}
                      weight={isSelected() ? "semibold" : "medium"}
                      color={token("primary")}
                      style={{ marginRight: 9 }}
                    />
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 13,
                        fontWeight: isSelected() ? "600" : "400",
                        color: token("foreground"),
                        userSelect: "none",
                      }}
                    >
                      {item().label}
                    </Text>
                    <If when={item().id === "gallery" && props.itemCount() > 0}>
                      <Text
                        style={{
                          fontSize: 11.5,
                          color: token("muted-foreground"),
                          userSelect: "none",
                        }}
                      >
                        {String(props.itemCount())}
                      </Text>
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>

          {/* Storage group in main sidebar */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              marginTop: 18,
              marginBottom: 5,
              paddingLeft: 10,
              paddingRight: 4,
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: "600",
                color: token("muted-foreground"),
                letterSpacing: 0.3,
                userSelect: "none",
              }}
            >
              图床
            </Text>
            <Button
              accessibilityLabel="新建图床"
              onPress={() => props.onOpenStorageManager(undefined, true)}
              style={{
                width: 22,
                height: 22,
                borderRadius: 5,
                alignItems: "center",
                justifyContent: "center",
                cursor: "default",
              }}
              hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
            >
              <NativeIcon name="add" size={12} color={token("muted-foreground")} />
            </Button>
          </View>

          <Scroll style={{ flex: 1, minHeight: 0 }} contentStyle={{ gap: 2 }}>
            <Each of={props.profiles()} key={(p) => p.id}>
              {(prof) => {
                const isActive = () =>
                  props.activeProfileId() === prof().id ||
                  (!props.activeProfileId() && prof().isDefault);
                return (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      height: 34,
                      borderRadius: 7,
                      borderCurve: "continuous",
                      backgroundColor: isActive()
                        ? getPlatformPalette().dropActiveBg
                        : "transparent",
                    }}
                    hoverStyle={{
                      backgroundColor: isActive()
                        ? getPlatformPalette().dropActiveBg
                        : getPlatformPalette().subtleHoverBg,
                    }}
                  >
                    <Button
                      selected={isActive()}
                      accessibilityLabel={`图床：${prof().name}`}
                      onPress={() => props.onSelectProfileId(prof().id)}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        height: 34,
                        flexDirection: "row",
                        alignItems: "center",
                        paddingLeft: 9,
                        paddingRight: 4,
                        cursor: "default",
                      }}
                    >
                      <NativeIcon
                        name="cloud"
                        size={14}
                        color={isActive() ? token("primary") : token("muted-foreground")}
                      />
                      <View style={{ flex: 1, minWidth: 0, marginLeft: 8 }}>
                        <Text
                          style={{
                            fontSize: 12.5,
                            fontWeight: isActive() ? "500" : "400",
                            color: token("foreground"),
                            numberOfLines: 1,
                          }}
                        >
                          {prof().name}
                        </Text>
                        <Text
                          style={{
                            fontSize: 10,
                            color: token("muted-foreground"),
                            numberOfLines: 1,
                          }}
                        >
                          {profileSubtitle(prof())}
                        </Text>
                      </View>
                    </Button>
                    <Button
                      accessibilityLabel={`管理 ${prof().name}`}
                      onPress={() => props.onOpenStorageManager(prof().id, false)}
                      style={{
                        width: 26,
                        height: 26,
                        borderRadius: 5,
                        alignItems: "center",
                        justifyContent: "center",
                        cursor: "default",
                      }}
                      hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
                    >
                      <NativeIcon name="settings" size={11} color={token("muted-foreground")} />
                    </Button>
                  </View>
                );
              }}
            </Each>

            <Button
              accessibilityLabel="管理全部图床配置"
              onPress={() => props.onOpenStorageManager()}
              style={{
                height: 28,
                marginTop: 2,
                borderRadius: 6,
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: 10,
                gap: 6,
                cursor: "default",
              }}
              hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
            >
              <NativeIcon name="settings" size={12} color={token("muted-foreground")} />
              <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>
                管理图床配置…
              </Text>
            </Button>
          </Scroll>

          {/* Subtle in-app update pill above sidebar footer when a new version is available */}
          <If when={() => hasActionableUpdate(updateState()) && updateState().update !== null}>
            {() => {
              const upd = () => updateState();
              const ver = () => upd().update?.version ?? "";
              const pct = () => updateDownloadPercent(upd());
              const isReady = () =>
                upd().phase === "downloaded" || upd().phase === "scheduled-on-quit";
              const label = () => {
                switch (upd().phase) {
                  case "downloading":
                    return pct() !== null
                      ? `下载更新 v${ver()} · ${pct()}%`
                      : `正在下载 v${ver()}…`;
                  case "downloaded":
                    return `v${ver()} 已就绪 · 点击更新`;
                  case "scheduled-on-quit":
                    return `退出时更新至 v${ver()}`;
                  case "installing":
                    return `正在安装 v${ver()}…`;
                  default:
                    return `发现新版本 v${ver()}`;
                }
              };
              return (
                <Button
                  accessibilityLabel={label()}
                  onPress={() => props.onOpenSettings?.("data")}
                  style={{
                    marginTop: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 7,
                    borderRadius: 10,
                    borderCurve: "continuous",
                    backgroundColor: getPlatformPalette().dropActiveBg,
                    borderWidth: 0.5,
                    borderColor: token("border"),
                    gap: 5,
                    cursor: "pointer",
                  }}
                  hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: isReady()
                          ? getPlatformPalette().successFg
                          : token("primary"),
                        flexShrink: 0,
                      }}
                    />
                    <Text
                      style={{
                        fontSize: 11.5,
                        fontWeight: "500",
                        color: token("foreground"),
                        numberOfLines: 1,
                        flex: 1,
                      }}
                    >
                      {label()}
                    </Text>
                  </View>
                  <If when={upd().phase === "downloading"}>
                    <View
                      style={{
                        height: 3,
                        borderRadius: 1.5,
                        backgroundColor: token("border"),
                        overflow: "hidden",
                      }}
                    >
                      <View
                        style={{
                          height: 3,
                          borderRadius: 1.5,
                          width: `${pct() ?? 20}%`,
                          backgroundColor: token("primary"),
                        }}
                      />
                    </View>
                  </If>
                </Button>
              );
            }}
          </If>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 6,
              paddingTop: 6,
            }}
          >
            <Text
              style={{
                fontSize: 10.5,
                color: token("muted-foreground"),
                userSelect: "none",
              }}
            >
              {props.profiles().length} 个图床
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              <If when={props.onToggleMiniDrop}>
                {(toggleMiniDrop) => {
                  const isOpen = () => Boolean(props.miniDropOpen?.());
                  return (
                    <Button
                      selected={isOpen()}
                      accessibilityLabel={isOpen() ? "关闭悬浮上传窗" : "打开悬浮上传窗"}
                      onPress={toggleMiniDrop()}
                      style={{
                        width: 28,
                        height: 26,
                        borderRadius: 6,
                        borderCurve: "continuous",
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: isOpen()
                          ? getPlatformPalette().dropActiveBg
                          : "transparent",
                        cursor: "default",
                      }}
                      hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
                    >
                      <NativeIcon
                        name="pip"
                        size={14}
                        color={isOpen() ? token("primary") : token("muted-foreground")}
                      />
                    </Button>
                  );
                }}
              </If>
              <If when={props.onOpenSettings}>
                {(openSettings) => (
                  <Button
                    accessibilityLabel="设置"
                    onPress={() => openSettings()()}
                    style={{
                      width: 28,
                      height: 26,
                      borderRadius: 6,
                      borderCurve: "continuous",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "default",
                    }}
                    hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
                  >
                    <View style={{ position: "relative" }}>
                      <NativeIcon
                        name="settings"
                        size={14}
                        color={token("muted-foreground")}
                      />
                      <If when={hasActionableUpdate(updateState())}>
                        <View
                          style={{
                            position: "absolute",
                            top: -2,
                            right: -3,
                            width: 5.5,
                            height: 5.5,
                            borderRadius: 3,
                            backgroundColor: token("primary"),
                          }}
                        />
                      </If>
                    </View>
                  </Button>
                )}
              </If>
            </View>
          </View>
        </View>
      </If>

      {/* Resizable 0.5pt divider */}
      <If when={!sidebarHidden()}>
        <View
          desktop={{ windowDrag: false }}
          accessibilityLabel="调整侧边栏宽度"
          onPressDown={(e) => {
            dragAnchor = { x: e.pagePosition.x, width: sidebarWidth() };
            isResizing.set(true);
          }}
          onPress={(e) => {
            if (e.clickCount >= 2) {
              setSidebarWidth(SIDEBAR_DEFAULT_WIDTH, true);
            }
          }}
          style={{
            width: 8,
            marginLeft: -4,
            marginRight: -4,
            zIndex: 20,
            cursor: "col-resize",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: 0.5,
              flex: 1,
              backgroundColor: isResizing() ? token("primary") : "transparent",
            }}
          />
        </View>
      </If>

      <View
        desktop={{ windowDrag: false }}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          backgroundColor: token("background"),
        }}
      >
        {props.children()}
      </View>

      <If when={isResizing()}>
        <View
          onMouseMove={(e) => {
            if (!dragAnchor) return;
            setSidebarWidth(dragAnchor.width + (e.pagePosition.x - dragAnchor.x), true);
          }}
          onMouseUp={(e) => {
            if (dragAnchor) {
              setSidebarWidth(dragAnchor.width + (e.pagePosition.x - dragAnchor.x), true);
            }
            dragAnchor = null;
            isResizing.set(false);
          }}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            zIndex: 999,
            cursor: "col-resize",
          }}
        />
      </If>
    </View>
  );
}
