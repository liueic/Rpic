import { Text, token, View, type JSX } from "nsh";
import { Button } from "nsh/base";
import { NativeIcon, type NativeIconName } from "./NativeIcon";

export const PAGE_HORIZONTAL_INSET = 28;
export const PAGE_TOP_INSET = 20;

/**
 * Shared page chrome so Upload / Gallery / Cloud all share identical header & margins.
 * Left inset aligns directly under the window content area's standard 28pt margin.
 */
export function PageScaffold(props: {
  title: string;
  subtitle?: string;
  trailing?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <View
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        paddingTop: PAGE_TOP_INSET,
        paddingHorizontal: PAGE_HORIZONTAL_INSET,
        paddingBottom: 18,
        backgroundColor: token("background"),
      }}
    >
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: 32,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <View
          desktop={{ windowDrag: true }}
          style={{
            flexDirection: "row",
            alignItems: "baseline",
            gap: 8,
            flex: 1,
            minWidth: 0,
          }}
        >
          <Text
            desktop={{ windowDrag: true }}
            style={{
              fontSize: 20,
              fontWeight: "700",
              color: token("foreground"),
              userSelect: "none",
            }}
          >
            {props.title}
          </Text>
          <If when={props.subtitle}>
            {(sub) => (
              <Text style={{ fontSize: 12, color: token("muted-foreground"), numberOfLines: 1 }}>
                {sub()}
              </Text>
            )}
          </If>
        </View>
        {props.trailing}
      </View>
      <View style={{ height: 14 }} />
      {props.children}
    </View>
  );
}

/**
 * macOS ContentUnavailableView-equivalent: one consistent icon, title, description, action layout
 * across Upload / Gallery / Cloud / Storage windows.
 */
export function NativeEmptyState(props: {
  icon: NativeIconName;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}) {
  return (
    <View
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: 24,
        paddingBottom: 56,
        gap: 10,
      }}
    >
      <NativeIcon name={props.icon} size={40} color={token("muted-foreground")} />
      <Text
        style={{
          fontSize: 16,
          fontWeight: "600",
          color: token("foreground"),
          textAlign: "center",
          marginTop: 2,
        }}
      >
        {props.title}
      </Text>
      <Text
        style={{
          fontSize: 13,
          color: token("muted-foreground"),
          textAlign: "center",
          maxWidth: 420,
          lineHeight: 19,
        }}
      >
        {props.description}
      </Text>
      <If when={props.actionLabel && props.onAction}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 8 }}>
          <Button
            accessibilityLabel={props.actionLabel}
            onPress={() => props.onAction?.()}
            style={{
              height: 28,
              paddingHorizontal: 14,
              borderRadius: 7,
              borderCurve: "continuous",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: token("primary"),
              cursor: "default",
            }}
            hoverStyle={{ opacity: 0.9 }}
          >
            <Text style={{ fontSize: 13, fontWeight: "500", color: "#ffffff" }}>
              {props.actionLabel}
            </Text>
          </Button>
        </View>
      </If>
    </View>
  );
}
