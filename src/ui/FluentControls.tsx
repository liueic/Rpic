import { createMotion, Text, token, View, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { Button, Input, Slider, Switch } from "nsh/base";
import { getFluentPalette } from "../theme/platformTheme";
import { FluentIcon, type FluentIconName } from "./FluentIcon";

export const FLUENT_EASE = "cubic-bezier(0.1, 0.9, 0.2, 1.0)" as const;

export type FluentButtonVariant = "accent" | "standard" | "subtle" | "danger";

export interface FluentButtonProps {
  variant?: FluentButtonVariant;
  icon?: FluentIconName;
  label?: string;
  disabled?: boolean;
  selected?: boolean;
  accessibilityLabel?: string;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}

function getButtonBaseStyle(variant: FluentButtonVariant): ViewStyle {
  const p = getFluentPalette();
  if (variant === "accent") {
    return {
      height: 32,
      paddingHorizontal: 14,
      borderRadius: 4,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
      backgroundColor: token("primary"),
      borderWidth: 1,
      borderTopColor: p.accentBevelTop,
      borderLeftColor: p.accentBevelTop,
      borderRightColor: p.accentBevelTop,
      borderBottomColor: p.accentBevelBottom,
      cursor: "pointer",
      transitionProperty: "background-color, opacity, transform",
      transitionDuration: "120ms",
      transitionTimingFunction: FLUENT_EASE,
    };
  }
  if (variant === "danger") {
    return {
      height: 32,
      paddingHorizontal: 12,
      borderRadius: 4,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
      backgroundColor: token("destructive"),
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.12)",
      cursor: "pointer",
      transitionProperty: "background-color, opacity, transform",
      transitionDuration: "120ms",
      transitionTimingFunction: FLUENT_EASE,
    };
  }
  if (variant === "subtle") {
    return {
      height: 32,
      paddingHorizontal: 10,
      borderRadius: 4,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
      backgroundColor: "transparent",
      cursor: "pointer",
      transitionProperty: "background-color, opacity, transform",
      transitionDuration: "120ms",
      transitionTimingFunction: FLUENT_EASE,
    };
  }
  return {
    height: 32,
    paddingHorizontal: 12,
    borderRadius: 4,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: p.controlBg,
    borderWidth: 1,
    borderColor: p.controlBorder,
    borderTopColor: p.controlBevelTop,
    borderBottomColor: p.controlBevelBottom,
    boxShadow: p.controlShadow,
    cursor: "pointer",
    transitionProperty: "background-color, border-color, opacity, transform",
    transitionDuration: "120ms",
    transitionTimingFunction: FLUENT_EASE,
  };
}

/**
 * Authentic WinUI 3 / Fluent 2 button with top-lit/bottom-bevel stroke and tactile press micro-scale.
 */
export function FluentButton(props: FluentButtonProps) {
  const variant = props.variant ?? "standard";
  const fgColor = () => {
    if (variant === "accent") return token("primary-foreground");
    if (variant === "danger") return "#ffffff";
    return token("foreground");
  };

  return (
    <Button
      disabled={props.disabled}
      selected={props.selected}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onPress={props.onPress}
      style={[getButtonBaseStyle(variant), props.style]}
      hoverStyle={
        variant === "accent" || variant === "danger"
          ? { opacity: 0.91 }
          : variant === "subtle"
            ? { backgroundColor: getFluentPalette().subtleHoverBg }
            : { backgroundColor: getFluentPalette().controlHoverBg }
      }
      activeStyle={
        variant === "accent" || variant === "danger"
          ? { opacity: 0.82, scale: 0.98 }
          : variant === "subtle"
            ? { backgroundColor: getFluentPalette().subtlePressedBg, scale: 0.97 }
            : {
                backgroundColor: getFluentPalette().controlPressedBg,
                borderBottomColor: getFluentPalette().controlBorder,
                scale: 0.98,
              }
      }
      disabledStyle={{ opacity: 0.45 }}
    >
      <If when={props.icon}>
        {(ic) => <FluentIcon name={ic()} size={13} color={fgColor()} />}
      </If>
      <If when={props.label}>
        {(lbl) => (
          <Text
            style={{
              fontSize: 13,
              fontWeight: variant === "accent" || variant === "danger" ? "600" : "400",
              color: fgColor(),
              userSelect: "none",
            }}
          >
            {lbl()}
          </Text>
        )}
      </If>
      {props.children}
    </Button>
  );
}

/**
 * Fluent 2 Settings / Surface Card with subtle elevation stroke and smooth transitions.
 */
export function FluentCard(props: { style?: StyleProp<ViewStyle>; children?: JSX.Element }) {
  const p = getFluentPalette();
  return (
    <View
      style={[
        {
          borderRadius: 6,
          backgroundColor: p.cardBg,
          borderWidth: 1,
          borderColor: p.cardBorder,
          boxShadow: p.cardShadow,
          transitionProperty: "background-color, border-color",
          transitionDuration: "150ms",
          transitionTimingFunction: FLUENT_EASE,
        },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}

/**
 * WinUI 3 `TextBox`: crisp bottom accent focus border & subtle control bevel.
 */
export function FluentTextBox(props: {
  label?: string;
  hint?: string;
  value: string;
  placeholder?: string;
  masked?: boolean;
  onChange: (value: string) => void;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View style={[{ gap: 4 }, props.style]}>
      <If when={props.label}>
        {(lbl) => (
          <Text style={{ fontSize: 12, fontWeight: "600", color: token("foreground") }}>
            {lbl()}
          </Text>
        )}
      </If>
      <Input
        value={props.value}
        placeholder={props.placeholder}
        masked={props.masked}
        onChange={(e) => props.onChange(e.value)}
        style={{
          height: 32,
          paddingHorizontal: 10,
          borderRadius: 4,
          fontSize: 13,
          color: token("foreground"),
          placeholderColor: token("muted-foreground"),
          backgroundColor: getFluentPalette().controlBg,
          borderWidth: 1,
          borderColor: getFluentPalette().controlBorder,
          borderBottomWidth: 1.5,
          borderBottomColor: getFluentPalette().controlBevelBottom,
          transitionProperty: "background-color, border-color",
          transitionDuration: "120ms",
          transitionTimingFunction: FLUENT_EASE,
        }}
        focusStyle={{
          backgroundColor: getFluentPalette().cardHoverBg,
          borderBottomWidth: 2,
          borderBottomColor: token("primary"),
        }}
      />
      <If when={props.hint}>
        {(h) => <Text style={{ fontSize: 11, color: token("muted-foreground") }}>{h()}</Text>}
      </If>
    </View>
  );
}

/**
 * WinUI 3 Settings Card Row with authentic stretching-thumb ToggleSwitch.
 */
export function FluentToggleRow(props: {
  icon?: FluentIconName;
  title: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <FluentCard
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 14,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 14, flex: 1, minWidth: 0 }}>
        <If when={props.icon}>
          {(ic) => <FluentIcon name={ic()} size={17} color={token("foreground")} style={{ width: 20 }} />}
        </If>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ fontSize: 13, fontWeight: "500", color: token("foreground") }}>
            {props.title}
          </Text>
          <If when={props.description}>
            {(desc) => (
              <Text style={{ fontSize: 12, color: token("muted-foreground") }}>{desc()}</Text>
            )}
          </If>
        </View>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Text style={{ fontSize: 12, color: token("muted-foreground"), userSelect: "none" }}>
          {props.checked ? "开" : "关"}
        </Text>
        <Switch
          checked={props.checked}
          accessibilityLabel={props.title}
          onChange={(e) => props.onChange(e.checked)}
          style={{ flexDirection: "row", alignItems: "center", cursor: "pointer" }}
          trackStyle={{
            width: 40,
            height: 20,
            borderRadius: 10,
            paddingHorizontal: 3,
            justifyContent: "center",
            backgroundColor: props.checked ? token("primary") : "transparent",
            borderWidth: 1,
            borderColor: props.checked ? token("primary") : token("muted-foreground"),
            transitionProperty: "background-color, border-color",
            transitionDuration: "140ms",
            transitionTimingFunction: FLUENT_EASE,
          }}
          thumbClass="size-3 rounded-full transition-transform checked:translate-x-5 active:scale-x-125"
          thumbStyle={{
            backgroundColor: props.checked ? token("primary-foreground") : token("muted-foreground"),
          }}
        />
      </View>
    </FluentCard>
  );
}

/**
 * WinUI 3 Slider Row (used for Compression Quality & AVIF Speed).
 */
export function FluentSliderRow(props: {
  icon?: FluentIconName;
  title: string;
  description?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  valueLabel: string;
  onChange: (value: number) => void;
}) {
  return (
    <FluentCard style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 14, flex: 1 }}>
          <If when={props.icon}>
            {(ic) => <FluentIcon name={ic()} size={17} color={token("foreground")} style={{ width: 20 }} />}
          </If>
          <View style={{ gap: 2 }}>
            <Text style={{ fontSize: 13, fontWeight: "500", color: token("foreground") }}>
              {props.title}
            </Text>
            <If when={props.description}>
              {(desc) => (
                <Text style={{ fontSize: 12, color: token("muted-foreground") }}>{desc()}</Text>
              )}
            </If>
          </View>
        </View>
        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 3,
            borderRadius: 4,
            backgroundColor: getFluentPalette().badgeBg,
          }}
        >
          <Text style={{ fontSize: 12, fontWeight: "600", color: token("primary") }}>
            {props.valueLabel}
          </Text>
        </View>
      </View>

      <Slider
        value={props.value}
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        accessibilityLabel={props.title}
        onChange={(e) => {
          const val = Array.isArray(e.value) ? e.value[0] : e.value;
          props.onChange(Math.round(val));
        }}
        trackClass="h-6 justify-center"
        indicatorStyle={{
          height: 4,
          borderRadius: 2,
          backgroundColor: getFluentPalette().badgeBg,
        }}
        rangeStyle={{
          height: 4,
          borderRadius: 2,
          backgroundColor: token("primary"),
        }}
        thumbClass="size-4 rounded-full hover:scale-110 active:scale-95 transition-transform"
        thumbStyle={{
          backgroundColor: token("primary"),
          borderWidth: 3,
          borderColor: token("card"),
          boxShadow: "0 1px 4px rgba(0,0,0,0.28)",
        }}
      />
    </FluentCard>
  );
}

/**
 * Fluent 2 InfoBar for inline success / error / info feedback.
 */
export function FluentInfoBar(props: {
  kind: "info" | "success" | "error";
  message: string;
  onDismiss?: () => void;
}) {
  const bg = () => {
    if (props.kind === "success") return getFluentPalette().successBg;
    if (props.kind === "error") return "rgba(196, 43, 28, 0.14)";
    return getFluentPalette().badgeBg;
  };
  const fg = () => {
    if (props.kind === "success") return getFluentPalette().successFg;
    if (props.kind === "error") return token("destructive");
    return token("foreground");
  };
  const icon = (): FluentIconName => {
    if (props.kind === "success") return "check";
    if (props.kind === "error") return "warning";
    return "info";
  };

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 12,
        paddingVertical: 9,
        borderRadius: 6,
        backgroundColor: bg(),
        borderWidth: 1,
        borderColor: getFluentPalette().cardBorder,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
        <FluentIcon name={icon()} size={14} color={fg()} />
        <Text style={{ fontSize: 12, color: fg(), flex: 1 }}>{props.message}</Text>
      </View>
      <If when={props.onDismiss}>
        {(dismiss) => (
          <Button
            onPress={dismiss()}
            style={{ width: 24, height: 24, borderRadius: 4, alignItems: "center", justifyContent: "center" }}
            hoverStyle={{ backgroundColor: getFluentPalette().subtleHoverBg }}
          >
            <FluentIcon name="close" size={11} color={fg()} />
          </Button>
        )}
      </If>
    </View>
  );
}

export function FluentSectionTitle(props: { title: string }) {
  return (
    <Text
      style={{
        fontSize: 13,
        fontWeight: "600",
        color: token("foreground"),
        marginTop: 4,
      }}
    >
      {props.title}
    </Text>
  );
}

/**
 * WinUI 3 `EntranceNavigationTransitionInfo` wrapper:
 * Smoothly slides content up 12pt + fades in on mount with Fluent 2 Fast-Out-Slow-In easing.
 */
export function FluentPageEnter(props: { style?: StyleProp<ViewStyle>; children?: JSX.Element }) {
  const motion = createMotion({
    enter: {
      keyframes: {
        opacity: [0, 1],
        translateY: [12, 0],
      },
      duration: 210,
      easing: [0.1, 0.9, 0.2, 1.0],
    },
  });

  return (
    <View style={[{ flex: 1, minHeight: 0 }, motion.style, props.style]}>
      {props.children}
    </View>
  );
}
