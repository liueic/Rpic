import { platform, signal, Text, token, View, type JSX } from "nsh";
import { Button } from "nsh/base";
import { getPlatformPalette } from "../theme/platformTheme";
import { NativeIcon, type NativeIconName } from "../ui/NativeIcon";
import {
  SIDEBAR_DEFAULT_WIDTH,
  setSidebarWidth,
  sidebarHidden,
  sidebarWidth,
} from "./sidebarState";

export type NavPage = "upload" | "gallery" | "cloud" | "storage";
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
  { id: "storage", label: "图床", icon: "cloud" },
];

export interface AppShellProps {
  activeTab: () => NavPage;
  onSelectTab: (tab: NavPage) => void;
  itemCount: () => number;
  onOpenSettings?: () => void;
  miniDropOpen?: () => boolean;
  onToggleMiniDrop?: () => void;
  children: () => JSX.Element;
}

/**
 * Native macOS sidebar workspace:
 * - Single-layer window glass (`backdrop="sidebar"` on transparent window).
 * - Resizable 1pt hairline divider (8pt drag hit target, double-click resets width).
 * - Hideable via View menu ⌃⌘S (visible by default per Apple HIG).
 */
export function AppShell(props: AppShellProps) {
  const isMac = platform.os === "macos";
  let dragAnchor: { x: number; width: number } | null = null;
  const isResizing = signal(false);

  return (
    <View
      style={{
        flex: 1,
        position: "relative",
        flexDirection: "row",
        backgroundColor: isMac ? "transparent" : token("background"),
      }}
    >
      <If when={!sidebarHidden()}>
        <View
          desktop={{ windowDrag: true }}
          style={{
            width: sidebarWidth(),
            flexShrink: 0,
            flexDirection: "column",
            paddingTop: isMac ? 54 : 16,
            paddingBottom: 12,
            paddingHorizontal: 10,
            backgroundColor: isMac ? "transparent" : token("sidebar"),
          }}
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
                      borderRadius: 7,
                      borderCurve: "continuous",
                      flexDirection: "row",
                      alignItems: "center",
                      paddingLeft: 10,
                      paddingRight: 10,
                      backgroundColor: isSelected() ? getPlatformPalette().navSelectedBg : "transparent",
                      cursor: "default",
                      transitionProperty: "background-color",
                      transitionDuration: "120ms",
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
                      style={{ marginRight: 10 }}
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

          <View style={{ flex: 1 }} />

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingLeft: 6,
            }}
          >
            <If when={props.onToggleMiniDrop}>
              {(toggleMiniDrop) => {
                const isOpen = () => Boolean(props.miniDropOpen?.());
                return (
                  <Button
                    selected={isOpen()}
                    accessibilityLabel={isOpen() ? "关闭悬浮上传窗" : "打开悬浮上传窗"}
                    onPress={toggleMiniDrop()}
                    style={{
                      width: 30,
                      height: 28,
                      borderRadius: 6,
                      borderCurve: "continuous",
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: isOpen() ? getPlatformPalette().dropActiveBg : "transparent",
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
                  onPress={openSettings()}
                  style={{
                    width: 30,
                    height: 28,
                    borderRadius: 6,
                    borderCurve: "continuous",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "default",
                  }}
                  hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
                >
                  <NativeIcon name="settings" size={14} color={token("muted-foreground")} />
                </Button>
              )}
            </If>
          </View>
        </View>
      </If>

      {/* Resizable split divider: 0.5pt visual line inside an 8pt hit target */}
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
          <View style={{ width: 0.5, flex: 1, backgroundColor: isResizing() ? token("primary") : token("border") }} />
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

      {/* Full-window capture layer while dragging the sidebar divider */}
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
