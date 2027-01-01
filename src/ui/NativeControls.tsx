import {
  colorScheme,
  createMotion,
  Text,
  token,
  View,
  type ColorValue,
  type JSX,
  type StyleProp,
  type ViewStyle,
} from "nsh";
import { Button, Input, Slider, Switch } from "nsh/base";
import {
  getPlatformPalette,
  glassMacosBackdrop,
  glassSurfaceStyle,
  isMacOS,
  LIQUID_GLASS_MAC,
  PLATFORM_BEZIER,
  PLATFORM_EASE,
} from "../theme/platformTheme";
import { NativeIcon, type NativeIconName } from "./NativeIcon";

export { PLATFORM_EASE };

/**
 * Liquid Glass for interactive controls: bare native glass on macOS 26+,
 * solid system-like wash on older macOS (where glassEffect draws nothing
 * behind labels and an opaque-ish fallback is required for contrast).
 */
function interactiveGlassStyle(tint?: string): ViewStyle {
  const p = getPlatformPalette();
  if (!isMacOS) {
    return {
      backgroundColor: tint ? p.controlBg : "transparent",
      borderWidth: 0.5,
      borderColor: p.controlBorder,
    };
  }
  if (LIQUID_GLASS_MAC) {
    return {
      ...glassSurfaceStyle({ variant: "regular interactive", tint }),
      backgroundColor: "transparent",
      borderWidth: 0,
      boxShadow: "none",
    };
  }
  return {
    backgroundColor: tint ?? p.controlBg,
    borderWidth: 0.5,
    borderColor: p.controlBorder,
    boxShadow: p.controlShadow,
  };
}

export type NativeButtonVariant = "accent" | "standard" | "subtle" | "danger" | "glass";

export interface NativeButtonProps {
  variant?: NativeButtonVariant;
  icon?: NativeIconName;
  label?: string;
  pill?: boolean;
  disabled?: boolean;
  selected?: boolean;
  accessibilityLabel?: string;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}

function getButtonBaseStyle(variant: NativeButtonVariant, pill?: boolean): ViewStyle {
  const p = getPlatformPalette();
  const radius = pill ? p.radius.pill : p.radius.control;
  const curve = p.isMac ? { borderCurve: "continuous" as const } : {};
  const height = p.isMac ? 28 : 30;

  if (variant === "accent") {
    return {
      height,
      paddingHorizontal: p.isMac ? 13 : 14,
      borderRadius: radius,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 5,
      backgroundColor: token("primary"),
      borderWidth: 0,
      boxShadow: p.isMac ? "0 1px 2px rgba(0, 0, 0, 0.12)" : "none",
      cursor: "pointer",
      transitionProperty: "opacity, background-color, transform",
      transitionDuration: "130ms",
      transitionTimingFunction: PLATFORM_EASE,
      ...curve,
    };
  }

  if (variant === "danger") {
    return {
      height,
      paddingHorizontal: 12,
      borderRadius: radius,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
      backgroundColor: p.isMac ? p.dangerBg : token("destructive"),
      borderWidth: 0.5,
      borderColor: p.isMac ? p.dangerBorder : token("destructive"),
      cursor: "pointer",
      transitionProperty: "background-color, opacity, transform",
      transitionDuration: "130ms",
      transitionTimingFunction: PLATFORM_EASE,
      ...curve,
    };
  }

  if (variant === "glass") {
    return {
      height: p.isMac ? 28 : height,
      paddingHorizontal: 11,
      borderRadius: radius,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 5,
      cursor: "pointer",
      transitionProperty: "background-color, opacity, transform",
      transitionDuration: "130ms",
      transitionTimingFunction: PLATFORM_EASE,
      ...curve,
      ...interactiveGlassStyle(),
    };
  }

  if (variant === "subtle") {
    return {
      height,
      paddingHorizontal: 8,
      borderRadius: radius,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 5,
      backgroundColor: "transparent",
      borderWidth: 0,
      cursor: "pointer",
      transitionProperty: "background-color, opacity, transform",
      transitionDuration: "120ms",
      transitionTimingFunction: PLATFORM_EASE,
      ...curve,
    };
  }

  // standard
  return {
    height,
    paddingHorizontal: p.isMac ? 11 : 12,
    borderRadius: radius,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    backgroundColor: p.isMac ? p.controlBg : p.controlBg,
    borderWidth: 0.5,
    borderColor: token("input"),
    boxShadow: p.controlShadow,
    cursor: "pointer",
    transitionProperty: "background-color, border-color, opacity, transform",
    transitionDuration: "120ms",
    transitionTimingFunction: PLATFORM_EASE,
    ...curve,
  };
}

export function NativeButton(props: NativeButtonProps) {
  const variant = props.variant ?? "standard";
  const fgColor = () => {
    if (variant === "accent") {
      return LIQUID_GLASS_MAC ? "#ffffff" : token("primary-foreground");
    }
    if (variant === "danger") {
      return getPlatformPalette().isMac ? token("destructive") : "#ffffff";
    }
    return token("foreground");
  };

  return (
    <Button
      disabled={props.disabled}
      selected={props.selected}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onPress={props.onPress}
      style={[getButtonBaseStyle(variant, props.pill), props.style]}
      hoverStyle={
        variant === "accent" || variant === "danger"
          ? { opacity: 0.9 }
          : { backgroundColor: getPlatformPalette().subtleHoverBg }
      }
      activeStyle={
        variant === "accent" || variant === "danger"
          ? { opacity: 0.8, scale: 0.98 }
          : {
              backgroundColor: getPlatformPalette().subtlePressedBg,
              scale: 0.985,
            }
      }
      disabledStyle={{ opacity: 0.4 }}
    >
      <If when={props.icon}>
        {(ic) => <NativeIcon name={ic()} size={13} color={fgColor()} />}
      </If>
      <If when={props.label}>
        {(lbl) => (
          <Text
            style={{
              fontSize: isMacOS ? 12.5 : 13,
              fontWeight: variant === "accent" || variant === "danger" ? "600" : "500",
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
 * Content-layer surface. On macOS this is deliberately an opaque standard surface
 * (no Liquid Glass, no drop shadow) so glass remains reserved for chrome & overlays.
 */
export function NativeCard(props: {
  glass?: "regular" | "clear";
  style?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}) {
  const p = getPlatformPalette();
  const glassProps = props.glass && p.isMac ? glassMacosBackdrop() : undefined;
  return (
    <View
      macos={glassProps}
      style={[
        props.glass && p.isMac
          ? {
              borderRadius: p.radius.card,
              borderCurve: p.borderCurve,
              ...glassSurfaceStyle({
                variant: props.glass,
                blurPx: 24,
                fallbackBackground: p.glassToolbarBg,
                fallbackBorder: { width: 0.5, color: token("border") },
              }),
              ...(LIQUID_GLASS_MAC
                ? { backgroundColor: "transparent", borderWidth: 0, boxShadow: "none" }
                : {}),
            }
          : {
              borderRadius: p.radius.card,
              borderCurve: p.borderCurve,
              backgroundColor: token("card"),
              borderWidth: p.isMac ? 0.5 : 1,
              borderColor: token("border"),
            },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}

/**
 * macOS inset-grouped list container: a single card with 0.5pt hairline dividers
 * between all child rows (including conditional rows), without card-in-card nesting.
 */
export function NativeGroup(props: {
  style?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}) {
  return (
    <View
      style={[
        {
          backgroundColor: token("border"),
          borderRadius: getPlatformPalette().radius.card,
          borderCurve: getPlatformPalette().borderCurve,
          borderWidth: 0.5,
          borderColor: token("border"),
          overflow: "hidden",
          gap: 0.5,
        },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}

export function NativeGroupRow(props: {
  title: string;
  description?: string;
  icon?: NativeIconName;
  trailing?: JSX.Element;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const body = (
    <View
      style={[
        {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 13,
          paddingVertical: 9,
          minHeight: 38,
          backgroundColor: token("card"),
          gap: 12,
        },
        props.style,
      ]}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
        <If when={props.icon}>
          {(ic) => (
            <NativeIcon name={ic()} size={15} color={isMacOS ? token("primary") : token("foreground")} />
          )}
        </If>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text style={{ fontSize: 13, color: token("foreground") }}>{props.title}</Text>
          <If when={props.description}>
            {(desc) => (
              <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>{desc()}</Text>
            )}
          </If>
        </View>
      </View>
      {props.trailing}
    </View>
  );

  if (props.onPress) {
    return (
      <Button
        onPress={props.onPress}
        style={{ cursor: "pointer", backgroundColor: token("card") }}
        hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
      >
        {body}
      </Button>
    );
  }
  return body;
}

export function NativeSeparator(props: { inset?: number }) {
  return (
    <View
      style={{
        height: 0.5,
        marginLeft: props.inset ?? 0,
        backgroundColor: token("border"),
      }}
    />
  );
}

export function NativeTextBox(props: {
  label?: string;
  hint?: string;
  value: string;
  placeholder?: string;
  masked?: boolean;
  onChange: (value: string) => void;
  labelWidth?: number;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
}) {
  const field = (
    <View style={{ flex: 1, minWidth: 0 }}>
      <Input
        value={props.value}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel ?? props.placeholder}
        masked={props.masked}
        onChange={(e) => props.onChange(e.value)}
        style={{
          height: 24,
          paddingHorizontal: 8,
          borderRadius: getPlatformPalette().radius.control,
          borderCurve: "continuous",
          fontSize: 13,
          color: token("foreground"),
          placeholderColor: token("muted-foreground"),
          backgroundColor: isMacOS ? token("card") : getPlatformPalette().controlBg,
          borderWidth: 1,
          borderColor: token("input"),
        }}
        focusStyle={{
          borderColor: token("primary"),
          boxShadow: `0 0 0 3px ${getPlatformPalette().focusRingColor}`,
        }}
      />
      <If when={props.hint}>
        {(h) => (
          <Text style={{ fontSize: 11, color: token("muted-foreground"), marginTop: 4 }}>{h()}</Text>
        )}
      </If>
    </View>
  );

  if (props.labelWidth && props.label) {
    return (
      <View
        style={[
          {
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 10,
            paddingVertical: 2,
          },
          props.style,
        ]}
      >
        <Text
          style={{
            width: props.labelWidth,
            fontSize: 13,
            color: token("foreground"),
            textAlign: "right",
            marginTop: 4,
            flexShrink: 0,
            userSelect: "none",
          }}
        >
          {props.label}
        </Text>
        {field}
      </View>
    );
  }

  return (
    <View style={[{ gap: 5 }, props.style]}>
      <If when={props.label}>
        {(lbl) => (
          <Text style={{ fontSize: 12, fontWeight: "500", color: token("muted-foreground") }}>
            {lbl()}
          </Text>
        )}
      </If>
      <Input
        value={props.value}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel ?? props.placeholder}
        masked={props.masked}
        onChange={(e) => props.onChange(e.value)}
        style={{
          height: 24,
          paddingHorizontal: 8,
          borderRadius: getPlatformPalette().radius.control,
          borderCurve: "continuous",
          fontSize: 13,
          color: token("foreground"),
          placeholderColor: token("muted-foreground"),
          backgroundColor: isMacOS ? token("card") : getPlatformPalette().controlBg,
          borderWidth: 1,
          borderColor: token("input"),
        }}
        focusStyle={{
          borderColor: token("primary"),
          boxShadow: `0 0 0 3px ${getPlatformPalette().focusRingColor}`,
        }}
      />
      <If when={props.hint}>
        {(h) => <Text style={{ fontSize: 11, color: token("muted-foreground") }}>{h()}</Text>}
      </If>
    </View>
  );
}

export function NativeSwitch(props: {
  checked: boolean;
  accessibilityLabel?: string;
  onChange: (checked: boolean) => void;
}) {
  if (isMacOS) {
    return (
      <Switch
        checked={props.checked}
        accessibilityLabel={props.accessibilityLabel}
        onChange={(e) => props.onChange(e.checked)}
        style={{ flexDirection: "row", alignItems: "center", cursor: "pointer" }}
        trackStyle={{
          width: 34,
          height: 20,
          borderRadius: 10,
          paddingHorizontal: 2,
          justifyContent: "center",
          backgroundColor: props.checked ? token("primary") : getPlatformPalette().switchOffBg,
          borderWidth: 0,
          transitionProperty: "background-color",
          transitionDuration: "160ms",
          transitionTimingFunction: PLATFORM_EASE,
        }}
        thumbClass="size-[16px] rounded-full transition-transform checked:translate-x-3.5 active:scale-95"
        thumbStyle={{
          backgroundColor: "#ffffff",
          boxShadow: "0 1px 2px rgba(0, 0, 0, 0.25), 0 0 0 0.5px rgba(0,0,0,0.06)",
        }}
      />
    );
  }

  return (
    <Switch
      checked={props.checked}
      accessibilityLabel={props.accessibilityLabel}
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
      }}
      thumbClass="size-3 rounded-full transition-transform checked:translate-x-5 active:scale-x-125"
      thumbStyle={{
        backgroundColor: props.checked ? token("primary-foreground") : token("muted-foreground"),
      }}
    />
  );
}

export function NativeToggleRow(props: {
  icon?: NativeIconName;
  title: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 13,
        paddingVertical: 9,
        minHeight: 42,
        gap: 12,
        backgroundColor: token("card"),
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
        <If when={props.icon}>
          {(ic) => (
            <NativeIcon name={ic()} size={15} color={isMacOS ? token("primary") : token("foreground")} />
          )}
        </If>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text style={{ fontSize: 13, color: token("foreground") }}>{props.title}</Text>
          <If when={props.description}>
            {(desc) => (
              <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>{desc()}</Text>
            )}
          </If>
        </View>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <If when={!isMacOS}>
          <Text style={{ fontSize: 12, color: token("muted-foreground"), userSelect: "none" }}>
            {props.checked ? "开" : "关"}
          </Text>
        </If>
        <NativeSwitch
          checked={props.checked}
          accessibilityLabel={props.title}
          onChange={props.onChange}
        />
      </View>
    </View>
  );
}

export function NativeSlider(props: {
  value: number;
  min: number;
  max: number;
  step?: number;
  accessibilityLabel?: string;
  onChange: (value: number) => void;
}) {
  return (
    <Slider
      value={props.value}
      min={props.min}
      max={props.max}
      step={props.step ?? 1}
      accessibilityLabel={props.accessibilityLabel}
      onChange={(e) => {
        const val = Array.isArray(e.value) ? e.value[0] : e.value;
        props.onChange(Math.round(val));
      }}
      trackClass="h-5 justify-center"
      indicatorStyle={{
        height: 4,
        borderRadius: 2,
        backgroundColor: getPlatformPalette().sliderTrackBg,
      }}
      rangeStyle={{
        height: 4,
        borderRadius: 2,
        backgroundColor: token("primary"),
      }}
      thumbClass="size-4 rounded-full hover:scale-105 active:scale-95 transition-transform"
      thumbStyle={{
        backgroundColor: "#ffffff",
        borderWidth: 0.5,
        borderColor: "rgba(0, 0, 0, 0.14)",
        boxShadow: "0 1px 4px rgba(0, 0, 0, 0.22)",
      }}
    />
  );
}

export function NativeSliderRow(props: {
  icon?: NativeIconName;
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
    <View style={{ paddingHorizontal: 13, paddingVertical: 10, gap: 8, backgroundColor: token("card") }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <View style={{ gap: 1, flex: 1, minWidth: 0 }}>
          <Text style={{ fontSize: 13, color: token("foreground") }}>{props.title}</Text>
          <If when={props.description}>
            {(desc) => (
              <Text style={{ fontSize: 11.5, color: token("muted-foreground") }}>{desc()}</Text>
            )}
          </If>
        </View>
        <Text style={{ fontSize: 12, fontWeight: "500", color: token("muted-foreground"), minWidth: 40, textAlign: "right" }}>
          {props.valueLabel}
        </Text>
      </View>

      <NativeSlider
        value={props.value}
        min={props.min}
        max={props.max}
        step={props.step}
        accessibilityLabel={props.title}
        onChange={props.onChange}
      />
    </View>
  );
}

export function NativeChip(props: {
  label: string;
  active?: boolean;
  dotColor?: string;
  compact?: boolean;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const isActive = () => Boolean(props.active);
  return (
    <Button
      selected={isActive()}
      onPress={props.onPress}
      style={[
        {
          height: props.compact ? 22 : 26,
          paddingHorizontal: props.compact ? 9 : 11,
          borderRadius: getPlatformPalette().radius.control,
          borderCurve: "continuous",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          backgroundColor: isActive() ? token("primary") : getPlatformPalette().controlBg,
          borderWidth: 0.5,
          borderColor: isActive() ? token("primary") : token("input"),
          cursor: "pointer",
          transitionProperty: "background-color, border-color",
          transitionDuration: "120ms",
          transitionTimingFunction: PLATFORM_EASE,
        },
        props.style,
      ]}
      hoverStyle={
        isActive() ? { opacity: 0.9 } : { backgroundColor: getPlatformPalette().subtleHoverBg }
      }
    >
      <If when={props.dotColor}>
        {(dot) => (
          <View
            style={{
              width: 10,
              height: 10,
              borderRadius: 5,
              backgroundColor: dot(),
              borderWidth: 1,
              borderColor: "rgba(128,128,128,0.45)",
            }}
          />
        )}
      </If>
      <Text
        style={{
          fontSize: props.compact ? 11 : 12,
          fontWeight: isActive() ? "600" : "400",
          color: isActive() ? token("primary-foreground") : token("foreground"),
          userSelect: "none",
        }}
      >
        {props.label}
      </Text>
    </Button>
  );
}

export function NativeBadge(props: {
  label: string;
  tone?: "neutral" | "success" | "accent" | "warning" | "danger";
  outlined?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const bg = (): string => {
    const p = getPlatformPalette();
    if (props.tone === "success") return p.successBg;
    if (props.tone === "accent") return p.dropActiveBg;
    if (props.tone === "warning") return p.warningBg;
    if (props.tone === "danger") return p.dangerBg;
    return p.badgeBg;
  };
  const fg = (): ColorValue => {
    const p = getPlatformPalette();
    if (props.tone === "success") return p.successFg;
    if (props.tone === "accent") return token("primary");
    if (props.tone === "warning") return p.warningFg;
    if (props.tone === "danger") return token("destructive");
    return token("muted-foreground");
  };
  return (
    <View
      style={[
        {
          paddingHorizontal: 6,
          paddingVertical: 1.5,
          borderRadius: 4,
          backgroundColor: bg(),
          borderWidth: props.outlined ? 0.5 : 0,
          borderColor: fg(),
          alignSelf: "flex-start",
        },
        props.style,
      ]}
    >
      <Text style={{ fontSize: 10.5, fontWeight: "500", color: fg(), userSelect: "none" }}>
        {props.label}
      </Text>
    </View>
  );
}

/**
 * macOS NSSegmentedControl-style control: equal-width segments, rounded rect track,
 * elevated white/light thumb on macOS (no capsule pills, no icon+label clutter).
 */
export function NativeSegmentedControl<T extends string>(props: {
  options: { id: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  equalWidth?: boolean;
  segmentWidth?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const equal = props.equalWidth ?? true;
  // Estimate comfortable intrinsic segment width so flex:1 segments never wrap labels
  // or collapse the whole track's intrinsic size under Taffy flex-basis:0%.
  const segW = props.segmentWidth ?? 76;
  const naturalWidth =
    segW * props.options.length + Math.max(0, props.options.length - 1) + 4;
  return (
    <View
      style={[
        {
          flexDirection: "row",
          width: naturalWidth,
          flexShrink: 0,
          gap: 1,
          padding: 2,
          borderRadius: 7,
          borderCurve: "continuous",
          backgroundColor: getPlatformPalette().segmentTrackBg,
          borderWidth: 0,
        },
        props.style,
      ]}
    >
      <Each of={props.options} key={(opt) => opt.id}>
        {(opt) => {
          const active = () => props.value === opt().id;
          return (
            <Button
              selected={active()}
              onPress={() => props.onChange(opt().id)}
              style={{
                boxSizing: "border-box",
                width: segW,
                flexGrow: 1,
                flexShrink: 1,
                minWidth: 0,
                height: 24,
                paddingHorizontal: 4,
                borderRadius: 5.5,
                borderCurve: "continuous",
                backgroundColor: active() ? getPlatformPalette().segmentThumbBg : "transparent",
                boxShadow: active() ? getPlatformPalette().segmentThumbShadow : "none",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                transitionProperty: "background-color, box-shadow",
                transitionDuration: "120ms",
                transitionTimingFunction: PLATFORM_EASE,
              }}
              hoverStyle={
                active() ? undefined : { backgroundColor: getPlatformPalette().subtleHoverBg }
              }
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: active() ? "600" : "400",
                  color: token("foreground"),
                  numberOfLines: 1,
                  textAlign: "center",
                  userSelect: "none",
                }}
              >
                {opt().label}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

export function NativeInfoBar(props: {
  kind: "info" | "success" | "error";
  message: string;
  onDismiss?: () => void;
}) {
  const p = getPlatformPalette();
  const bg = () => {
    if (props.kind === "success") return p.successBg;
    if (props.kind === "error") return p.dangerBg;
    return p.badgeBg;
  };
  const fg = () => {
    if (props.kind === "success") return p.successFg;
    if (props.kind === "error") return token("destructive");
    return token("foreground");
  };
  const icon = (): NativeIconName => {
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
        paddingHorizontal: 11,
        paddingVertical: 7,
        borderRadius: getPlatformPalette().radius.control,
        borderCurve: "continuous",
        backgroundColor: bg(),
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
        <NativeIcon name={icon()} size={13} color={fg()} />
        <Text style={{ fontSize: 12, color: fg(), flex: 1, minWidth: 0 }}>{props.message}</Text>
      </View>
      <If when={props.onDismiss}>
        {(dismiss) => (
          <Button
            onPress={dismiss()}
            accessibilityLabel="关闭提示"
            style={{
              width: 20,
              height: 20,
              borderRadius: 4,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
            hoverStyle={{ backgroundColor: p.subtleHoverBg }}
          >
            <NativeIcon name="close" size={10} color={fg()} />
          </Button>
        )}
      </If>
    </View>
  );
}

export function NativeSectionTitle(props: { title: string; style?: StyleProp<ViewStyle> }) {
  return (
    <Text
      style={[
        {
          fontSize: 11.5,
          fontWeight: "600",
          color: token("muted-foreground"),
          marginLeft: 2,
          marginBottom: 5,
          marginTop: 8,
        },
        props.style,
      ]}
    >
      {props.title}
    </Text>
  );
}

export function NativePageEnter(props: { style?: StyleProp<ViewStyle>; children?: JSX.Element }) {
  const motion = createMotion({
    enter: {
      keyframes: {
        opacity: [0, 1],
        translateY: [6, 0],
      },
      duration: 180,
      easing: [PLATFORM_BEZIER[0], PLATFORM_BEZIER[1], PLATFORM_BEZIER[2], PLATFORM_BEZIER[3]],
    },
  });

  return (
    <View style={[{ flex: 1, minHeight: 0, minWidth: 0 }, motion.style, props.style]}>
      {props.children}
    </View>
  );
}

/**
 * Button designed to live INSIDE a Liquid Glass toolbar capsule group.
 * No own background, border, or shadow — the enclosing glass supplies the material.
 */
export function NativeToolbarButton(props: {
  label?: string;
  icon?: NativeIconName;
  onPress?: () => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  iconOnly?: boolean;
  prominent?: boolean;
  tooltip?: string;
}) {
  const fg = () =>
    props.prominent ? "#ffffff" : props.disabled ? token("muted-foreground") : token("foreground");
  const iconOnly = props.iconOnly ?? !props.label;
  return (
    <Button
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onPress={props.onPress}
      style={{
        height: 28,
        width: iconOnly ? 28 : undefined,
        minWidth: iconOnly ? 28 : undefined,
        paddingHorizontal: iconOnly ? 0 : 11,
        borderRadius: 14,
        borderCurve: "continuous",
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 5,
        backgroundColor: "transparent",
        cursor: "default",
      }}
      hoverStyle={{ backgroundColor: getPlatformPalette().subtleHoverBg }}
      activeStyle={{ backgroundColor: getPlatformPalette().subtlePressedBg }}
    >
      <If when={props.icon}>
        {(ic) => <NativeIcon name={ic()} size={14} color={fg()} />}
      </If>
      <If when={props.label}>
        {(lbl) => (
          <Text style={{ fontSize: 13, fontWeight: "400", color: fg(), userSelect: "none" }}>
            {lbl()}
          </Text>
        )}
      </If>
    </Button>
  );
}

/**
 * Floating Liquid Glass toolbar capsule group: one glass surface per logical group
 * (Apple HIG / WWDC25 item grouping). Segmented control inside is naked on glass.
 */
export function NativeToolbarGroup(props: {
  variant?: "regular" | "accent";
  children?: JSX.Element;
  style?: StyleProp<ViewStyle>;
}) {
  const isAccent = props.variant === "accent";
  const mac26 = LIQUID_GLASS_MAC;
  return (
    <View
      macos={mac26 ? undefined : glassMacosBackdrop()}
      style={[
        {
          boxSizing: "border-box",
          flexDirection: "row",
          alignItems: "center",
          padding: 2,
          height: 32,
          borderRadius: 16,
          borderCurve: "circular",
          backgroundColor: mac26
            ? "transparent"
            : isAccent
              ? token("primary")
              : getPlatformPalette().controlBg,
          borderWidth: mac26 || isAccent ? 0 : 0.5,
          borderColor: token("input"),
          boxShadow: mac26 ? "none" : "0 1px 3px rgba(0,0,0,0.08)",
          ...(mac26
            ? glassSurfaceStyle({
                variant: "regular interactive",
                tint: isAccent ? token("primary") : undefined,
              })
            : {}),
        },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}
