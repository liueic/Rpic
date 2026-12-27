import {
  colorScheme,
  createAnimatedValue,
  effect,
  LayoutAnimation,
  platform,
  setColorScheme,
  signal,
  Text,
  token,
  View,
  type JSX,
} from "nsh";
import { Button } from "nsh/base";
import { titleBar } from "nsh/desktop";
import { getFluentPalette } from "../theme/platformTheme";
import { FluentIcon, type FluentIconName } from "../ui/FluentIcon";

export type NavPage = "upload" | "gallery" | "cloud" | "storage" | "settings";
export type NavTab = NavPage;

interface NavItem {
  id: NavPage;
  label: string;
  icon: FluentIconName;
}

const NAV_ITEMS: NavItem[] = [
  { id: "upload", label: "上传", icon: "upload" },
  { id: "gallery", label: "相册", icon: "gallery" },
  { id: "cloud", label: "云端桶", icon: "folder" },
  { id: "storage", label: "S3 图床", icon: "cloud" },
  { id: "settings", label: "压缩与设置", icon: "settings" },
];

const NAV_ROW_HEIGHT = 36;
const NAV_ROW_GAP = 4;
const PILL_HEIGHT = 16;
const FLUENT_EASE = "cubic-bezier(0.1, 0.9, 0.2, 1.0)" as const;

function calcPillY(tab: NavPage): number {
  const idx = Math.max(0, NAV_ITEMS.findIndex((i) => i.id === tab));
  return idx * (NAV_ROW_HEIGHT + NAV_ROW_GAP) + (NAV_ROW_HEIGHT - PILL_HEIGHT) / 2;
}

export interface AppShellProps {
  activeTab: () => NavPage;
  onSelectTab: (tab: NavPage) => void;
  itemCount: () => number;
  miniDropOpen?: () => boolean;
  onToggleMiniDrop?: () => void;
  children: () => JSX.Element;
}

/**
 * Multi-OS Native Shell:
 * - Windows: Authentic WinUI 3 / Fluent 2 NavigationView over Mica Alt,
 *   Segoe Fluent Icons, spring-gliding 3px accent selection pill, and smooth pane collapse.
 * - macOS:   Native traffic lights integrated in translucent sidebar + unified header.
 * - Linux:   GTK 4 / Libadwaita crisp split sidebar + header.
 */
export function AppShell(props: AppShellProps) {
  const collapsed = signal(false);
  const isWindows = platform.os === "windows";
  const isMac = platform.os === "macos";

  // Signature WinUI 3 connected spring animation for the 3px vertical accent indicator pill
  const pillY = createAnimatedValue(calcPillY(props.activeTab()));

  effect(() => {
    const targetY = calcPillY(props.activeTab());
    void pillY.spring(targetY, { stiffness: 520, damping: 36, mass: 0.9 });
  });

  function toggleSidebar() {
    LayoutAnimation.configureNext({
      duration: 210,
      update: { type: "bezier", bezier: [0.1, 0.9, 0.2, 1.0] },
    });
    collapsed.update((v) => !v);
  }

  return (
    <View style={{ flex: 1, flexDirection: "column", backgroundColor: "transparent" }}>
      {/* Custom Title Bar (drags window; reserves exact inset for native OS caption buttons) */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: Math.max(titleBar().height, 44),
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingLeft: isMac ? Math.max(titleBar().left + 12, 82) : 8,
          paddingRight: isWindows ? Math.max(titleBar().right + 8, 144) : 16,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Button
            desktop={{ windowDrag: false }}
            accessibilityLabel="切换侧边栏"
            onPress={toggleSidebar}
            style={{
              width: 36,
              height: 32,
              borderRadius: 4,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              transitionProperty: "background-color, transform",
              transitionDuration: "120ms",
              transitionTimingFunction: FLUENT_EASE,
            }}
            hoverStyle={{ backgroundColor: getFluentPalette().subtleHoverBg }}
            activeStyle={{ backgroundColor: getFluentPalette().subtlePressedBg, scale: 0.94 }}
          >
            <FluentIcon name="menu" size={14} color={token("foreground")} />
          </Button>

          <View
            style={{
              width: 20,
              height: 20,
              borderRadius: 5,
              backgroundColor: token("primary"),
              alignItems: "center",
              justifyContent: "center",
              boxShadow: "0 1px 3px rgba(0, 0, 0, 0.16)",
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: "700",
                color: token("primary-foreground"),
                userSelect: "none",
              }}
            >
              R
            </Text>
          </View>
          <Text
            style={{
              fontSize: 12,
              fontWeight: "600",
              color: token("foreground"),
              userSelect: "none",
            }}
          >
            Rpic
          </Text>
        </View>

        <View desktop={{ windowDrag: false }} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Button
            accessibilityLabel="切换明暗主题"
            onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")}
            style={{
              height: 30,
              paddingHorizontal: 10,
              borderRadius: 4,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              cursor: "pointer",
              transitionProperty: "background-color, transform",
              transitionDuration: "120ms",
              transitionTimingFunction: FLUENT_EASE,
            }}
            hoverStyle={{ backgroundColor: getFluentPalette().subtleHoverBg }}
            activeStyle={{ backgroundColor: getFluentPalette().subtlePressedBg, scale: 0.96 }}
          >
            <FluentIcon
              name={colorScheme() === "dark" ? "sun" : "moon"}
              size={13}
              color={token("muted-foreground")}
            />
            <Text style={{ fontSize: 12, color: token("muted-foreground"), userSelect: "none" }}>
              {colorScheme() === "dark" ? "浅色" : "深色"}
            </Text>
          </Button>
        </View>
      </View>

      {/* Main Split Workspace: NavigationView Pane + Elevated Fluent 2 Layer */}
      <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
        {/* Left NavigationView (Windows Fluent 2) / Source List (macOS) */}
        <View
          macos={
            isMac
              ? { backdrop: { material: "sidebar", blending: "behindWindow", state: "followsWindowActiveState" } }
              : undefined
          }
          style={{
            width: collapsed() ? 52 : 216,
            paddingHorizontal: 6,
            paddingTop: 4,
            paddingBottom: 12,
            backgroundColor: token("sidebar"),
          }}
        >
          {/* Relative wrapper for NavItems + spring-gliding 3px accent indicator */}
          <View style={{ position: "relative", gap: NAV_ROW_GAP }}>
            <If when={isWindows}>
              <View
                style={{
                  pointerEvents: "none",
                  position: "absolute",
                  left: 1,
                  top: 0,
                  width: 3,
                  height: PILL_HEIGHT,
                  borderRadius: 2,
                  backgroundColor: token("primary"),
                  zIndex: 2,
                  transform: [{ translateY: pillY }],
                }}
              />
            </If>

            <Each of={NAV_ITEMS} key={(item) => item.id}>
              {(item) => {
                const isSelected = () => props.activeTab() === item().id;
                return (
                  <Button
                    selected={isSelected()}
                    onPress={() => props.onSelectTab(item().id)}
                    style={{
                      height: NAV_ROW_HEIGHT,
                      borderRadius: isWindows ? 4 : 7,
                      flexDirection: "row",
                      alignItems: "center",
                      paddingLeft: 12,
                      paddingRight: 10,
                      backgroundColor: isSelected() ? getFluentPalette().subtleHoverBg : "transparent",
                      cursor: "pointer",
                      transitionProperty: "background-color, transform",
                      transitionDuration: "120ms",
                      transitionTimingFunction: FLUENT_EASE,
                    }}
                    hoverStyle={{ backgroundColor: getFluentPalette().subtleHoverBg }}
                    activeStyle={{ backgroundColor: getFluentPalette().subtlePressedBg, scale: 0.985 }}
                  >
                    <FluentIcon
                      name={item().icon}
                      size={15}
                      color={isSelected() ? token("primary") : token("foreground")}
                      style={{ width: 18 }}
                    />
                    <If when={!collapsed()}>
                      <View
                        style={{
                          flex: 1,
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          marginLeft: 12,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 13,
                            fontWeight: isSelected() ? "600" : "400",
                            color: token("sidebar-foreground"),
                            userSelect: "none",
                          }}
                        >
                          {item().label}
                        </Text>
                        <If when={item().id === "gallery" && props.itemCount() > 0}>
                          <View
                            style={{
                              minWidth: 20,
                              height: 18,
                              paddingHorizontal: 6,
                              borderRadius: 999,
                              backgroundColor: token("primary"),
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 10,
                                fontWeight: "600",
                                color: token("primary-foreground"),
                                userSelect: "none",
                              }}
                            >
                              {String(props.itemCount())}
                            </Text>
                          </View>
                        </If>
                      </View>
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>

          <View style={{ flex: 1 }} />

          <If when={props.onToggleMiniDrop}>
            {(toggleMiniDrop) => {
              const isOpen = () => Boolean(props.miniDropOpen?.());
              return (
                <Button
                  selected={isOpen()}
                  accessibilityLabel={isOpen() ? "关闭悬浮窗" : "悬浮上传窗"}
                  onPress={toggleMiniDrop()}
                  style={{
                    marginHorizontal: collapsed() ? 0 : 4,
                    marginBottom: 8,
                    height: 32,
                    borderRadius: isWindows ? 4 : 7,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: collapsed() ? "center" : "flex-start",
                    paddingHorizontal: collapsed() ? 0 : 10,
                    gap: 8,
                    backgroundColor: isOpen()
                      ? getFluentPalette().dropActiveBg
                      : getFluentPalette().controlBg,
                    borderWidth: 1,
                    borderColor: isOpen() ? token("primary") : getFluentPalette().controlBorder,
                    boxShadow: getFluentPalette().controlShadow,
                    cursor: "pointer",
                    transitionProperty: "background-color, border-color, transform",
                    transitionDuration: "120ms",
                    transitionTimingFunction: FLUENT_EASE,
                  }}
                  hoverStyle={{
                    backgroundColor: isOpen()
                      ? getFluentPalette().dropActiveBg
                      : getFluentPalette().controlHoverBg,
                  }}
                  activeStyle={{ scale: 0.98 }}
                >
                  <FluentIcon
                    name="open"
                    size={13}
                    color={isOpen() ? token("primary") : token("foreground")}
                  />
                  <If when={!collapsed()}>
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: isOpen() ? "600" : "500",
                        color: isOpen() ? token("primary") : token("foreground"),
                        userSelect: "none",
                      }}
                    >
                      {isOpen() ? "关闭悬浮窗" : "悬浮上传窗"}
                    </Text>
                  </If>
                </Button>
              );
            }}
          </If>

          <If when={!collapsed()}>
            <View
              style={{
                marginHorizontal: 4,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 6,
                backgroundColor: getFluentPalette().cardBg,
                borderWidth: 1,
                borderColor: getFluentPalette().cardBorder,
                gap: 2,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: token("foreground") }}>
                Rpic · Native Shell
              </Text>
              <Text style={{ fontSize: 11, color: token("muted-foreground") }}>
                {isWindows ? "WinUI 3 / Fluent 2 · Mica" : isMac ? "AppKit · Vibrancy" : "GTK 4 Native"}
              </Text>
            </View>
          </If>
        </View>

        {/* Fluent 2 Elevated Content Layer (`LayerFillColorDefault`) */}
        <View
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            backgroundColor: getFluentPalette().layerBg,
            borderTopLeftRadius: isWindows ? 8 : 0,
            borderTopWidth: 1,
            borderLeftWidth: 1,
            borderColor: getFluentPalette().layerBorder,
            overflow: "hidden",
          }}
        >
          {props.children()}
        </View>
      </View>
    </View>
  );
}
