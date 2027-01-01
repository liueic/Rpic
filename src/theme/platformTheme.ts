import type { Backdrop } from "nsh/desktop";
import {
  accentColor,
  colorScheme,
  effect,
  platform,
  setColorScheme,
  setTheme,
  Storage,
  signal,
  type MacOSProps,
  type Theme,
  type ViewStyle,
} from "nsh";

export const isMacOS = platform.os === "macos";
export const isWindowsOS = platform.os === "windows";
export const isLinuxOS = platform.os === "linux";

/** Major macOS version (0 when unavailable, e.g. in headless tests). */
export const MACOS_MAJOR = parseInt(String(platform.version ?? "0"), 10) || 0;

/**
 * macOS 14–15: `glassEffect` / `glassTintColor` draw nothing (NSGlassEffectView
 * only exists on macOS 26+) and `backdropFilter` blurs within the window only.
 * Per NSH Liquid Glass guide, these versions need an explicit behind-window
 * `macos={{ backdrop }}` material instead. On macOS 26+ an explicit backdrop
 * must stay unset because it overrides `glassEffect`.
 */
export const PRE_LIQUID_MAC = isMacOS && MACOS_MAJOR > 0 && MACOS_MAJOR < 26;

/** macOS 26+ (Tahoe) with native Liquid Glass material. */
export const LIQUID_GLASS_MAC = isMacOS && (MACOS_MAJOR >= 26 || MACOS_MAJOR === 0);

export type GlassVariant = "regular" | "clear" | "regular interactive" | "clear interactive";

export interface GlassSurfaceOptions {
  variant?: GlassVariant;
  /** Blur radius for the CSS / within-window fallback. */
  blurPx?: number;
  /** Saturation boost of the fallback blur (macOS 14–15 wash). */
  saturate?: number;
  /** Tint passed to `glassTintColor` on Liquid Glass (macOS 26+ / Android 13+). */
  tint?: string;
  /** Wash used where no glass material exists: macOS 14–15, Windows, Linux. */
  fallbackBackground?: string;
  /** Hairline border + shadow applied on fallback surfaces only. */
  fallbackBorder?: { width?: number; color: string; shadow?: string };
}

/**
 * Single source of truth for glass / translucent chrome surfaces.
 *
 * - macOS 26+ (`LIQUID_GLASS_MAC`): native Liquid Glass via `glassEffect`
 *   (+ `glassTintColor`), transparent background, `backdropFilter` kept as the
 *   documented cross-platform fallback.
 * - macOS 14–15: no `glassEffect` (draws nothing there); uses
 *   `fallbackBackground` + explicit `macos={{ backdrop }}` behind-window
 *   vibrancy supplied by `glassMacosBackdrop`.
 * - Windows / Linux: opaque or near-opaque `fallbackBackground` + border, so
 *   legible text never relies on translucency without blur.
 */
/**
 * Style of the soft ambient color field drawn behind glass chrome so Liquid
 * Glass has real light/color to refract. Shared by main shell and secondary
 * window sidebars; render as an absolutely-positioned `<View style={...}>`.
 */
export function ambientLightFieldStyle(): ViewStyle {
  const dark = colorScheme() === "dark";
  return {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 480,
    backgroundImage: dark
      ? "radial-gradient(circle at 16% 20%, rgba(10, 132, 255, 0.28) 0%, rgba(10, 132, 255, 0) 62%), radial-gradient(circle at 10% 78%, rgba(94, 92, 230, 0.24) 0%, rgba(94, 92, 230, 0) 60%)"
      : "radial-gradient(circle at 16% 18%, rgba(0, 122, 255, 0.20) 0%, rgba(0, 122, 255, 0) 62%), radial-gradient(circle at 10% 80%, rgba(110, 100, 255, 0.17) 0%, rgba(110, 100, 255, 0) 60%), radial-gradient(circle at 30% 52%, rgba(52, 199, 89, 0.12) 0%, rgba(52, 199, 89, 0) 55%)",
  };
}

export function glassSurfaceStyle(options: GlassSurfaceOptions = {}): ViewStyle {
  const {
    variant = "regular",
    blurPx = 28,
    saturate,
    tint,
    fallbackBackground,
    fallbackBorder,
  } = options;

  const fallbackBlur = `blur(${blurPx}px)${saturate ? ` saturate(${saturate})` : ""}`;

  if (!isMacOS) {
    return {
      ...(fallbackBackground ? { backgroundColor: fallbackBackground } : {}),
      ...(fallbackBorder
        ? {
            borderWidth: fallbackBorder.width ?? 0.5,
            borderColor: fallbackBorder.color,
            ...(fallbackBorder.shadow ? { boxShadow: fallbackBorder.shadow } : {}),
          }
        : {}),
    };
  }

  if (PRE_LIQUID_MAC) {
    // glassEffect is unavailable before macOS 26; keep glass-like translucency
    // via explicit material + backdrop blur, never the native glass prop.
    return {
      ...(fallbackBackground ? { backgroundColor: fallbackBackground } : {}),
      backdropFilter: fallbackBlur,
      borderCurve: "continuous",
      ...(fallbackBorder
        ? {
            borderWidth: fallbackBorder.width ?? 0.5,
            borderColor: fallbackBorder.color,
            ...(fallbackBorder.shadow ? { boxShadow: fallbackBorder.shadow } : {}),
          }
        : {}),
    };
  }

  return {
    glassEffect: variant,
    ...(tint ? { glassTintColor: tint } : {}),
    backdropFilter: fallbackBlur,
    borderCurve: "continuous",
  };
}

/**
 * View-level behind-window vibrancy on macOS 14–15 only. Returns `undefined`
 * on macOS 26+ (where an explicit backdrop overrides `glassEffect`) and on
 * other platforms, so it can be passed straight to `macos={...}`.
 */
export function glassMacosBackdrop(): MacOSProps | undefined {
  if (!PRE_LIQUID_MAC) return undefined;
  return {
    backdrop: {
      material: "underWindowBackground",
      blending: "behindWindow",
      state: "active",
    },
  };
}

/**
 * Window-level material that matches the platform policy from frame one:
 * - macOS: `"none"` — the window stays transparent and view-level surfaces
 *   own the material (`glassEffect` on 26+, explicit `macos={{ backdrop }}`
 *   behind-window vibrancy on 14–15), since a window backdrop would override
 *   Liquid Glass on macOS 26+;
 * - Windows 11: `"sidebar"` for shell windows, `"window"` (Mica) for dialogs;
 * - Linux: `"none"` (opaque GTK surfaces).
 */
export function windowBackdrop(kind: "main" | "settings" | "storage"): Backdrop {
  // macOS: all windows stay material-free at the window layer so the sidebar
  // view's own `glassEffect` renders without a stacked NSVisualEffectView wash.
  if (isMacOS) return "none";
  if (isWindowsOS) return kind === "main" ? "sidebar" : "window";
  return "none";
}

export const PLATFORM_BEZIER: readonly [number, number, number, number] = isMacOS
  ? [0.22, 1.0, 0.36, 1.0]
  : [0.1, 0.9, 0.2, 1.0];

export const PLATFORM_EASE = isMacOS
  ? ("cubic-bezier(0.22, 1.0, 0.36, 1.0)" as const)
  : ("cubic-bezier(0.1, 0.9, 0.2, 1.0)" as const);

export interface PlatformRadii {
  /** Small tags, thumbnails, tiny badges */
  xs: number;
  /** Standard buttons, inputs, segmented items */
  control: number;
  /** Cards, list rows, drawers */
  card: number;
  /** Drop zone, modal panels, large surfaces */
  panel: number;
  /** Floating sidebar island & main canvas container */
  island: number;
  canvas: number;
  /** Full capsule / pill */
  pill: number;
}

export interface PlatformPalette {
  os: "macos" | "windows" | "linux";
  isMac: boolean;
  isWindows: boolean;
  isDark: boolean;
  borderCurve: "continuous" | "circular";
  radius: PlatformRadii;
  /** Restrained translucent main content canvas fill */
  layerBg: string;
  layerBorder: string;
  layerShadow: string;
  /** Floating island sidebar & toolbar glass surface */
  glassIslandBg: string;
  glassToolbarBg: string;
  glassBorder: string;
  glassRimTop: string;
  glassShadow: string;
  /** Standard card surface */
  cardBg: string;
  cardHoverBg: string;
  cardBorder: string;
  cardShadow: string;
  /** Control surfaces (Button / Input / Segmented thumb) */
  controlBg: string;
  controlHoverBg: string;
  controlPressedBg: string;
  controlBorder: string;
  controlBevelTop: string;
  controlBevelBottom: string;
  controlShadow: string;
  /** Active segmented thumb */
  segmentTrackBg: string;
  segmentThumbBg: string;
  segmentThumbBorder: string;
  segmentThumbShadow: string;
  /** Focus ring for inputs (used on macOS instead of WinUI bottom border) */
  focusRingColor: string;
  /** Accent button bevels / rim */
  accentBevelTop: string;
  accentBevelBottom: string;
  /** Navigation item active / hover */
  navSelectedBg: string;
  navSelectedBorder: string;
  navSelectedShadow: string;
  /** Subtle interactive surfaces */
  subtleHoverBg: string;
  subtlePressedBg: string;
  /** Highlights & semantic pills */
  dropActiveBg: string;
  badgeBg: string;
  successFg: string;
  successBg: string;
  dangerBg: string;
  dangerBorder: string;
  warningBg: string;
  warningFg: string;
  /** Native switch track & thumb */
  switchOffBg: string;
  switchOffBorder: string;
  switchThumbOff: string;
  switchThumbOn: string;
  /** Slider track */
  sliderTrackBg: string;
  /** MiniDrop floating glass */
  miniDropBg: string;
  miniDropCardBg: string;
}

const MAC_RADII: PlatformRadii = {
  xs: 5,
  control: 6,
  card: 10,
  panel: 12,
  island: 0,
  canvas: 0,
  pill: 999,
};

const WIN_RADII: PlatformRadii = {
  xs: 4,
  control: 4,
  card: 6,
  panel: 8,
  island: 8,
  canvas: 8,
  pill: 999,
};

const LINUX_RADII: PlatformRadii = {
  xs: 6,
  control: 8,
  card: 12,
  panel: 14,
  island: 12,
  canvas: 12,
  pill: 999,
};

/**
 * Reactive platform-native elevation, corner curvature, and Liquid Glass palette
 * synced automatically with Light/Dark mode.
 *
 * - macOS:   Direction A Tahoe Liquid Glass (floating island sidebar + glass toolbar pills
 *            + restrained translucent content canvas for crisp thumbnail & text legibility).
 * - Windows: Authentic WinUI 3 / Fluent 2 elevation & 3D bevels over Mica Alt.
 * - Linux:   GTK 4 / Libadwaita crisp layered surfaces.
 */
function computePlatformPalette(): PlatformPalette {
  const dark = colorScheme() === "dark";

  if (isMacOS) {
    const base = {
      os: "macos" as const,
      isMac: true as const,
      isWindows: false as const,
      borderCurve: "continuous" as const,
      radius: MAC_RADII,
      glassIslandBg: "transparent",
      glassShadow: "none",
      cardShadow: "none",
      focusRingColor: dark ? "rgba(10, 132, 255, 0.38)" : "rgba(0, 122, 255, 0.28)",
      accentBevelTop: "rgba(255, 255, 255, 0.20)",
      accentBevelBottom: "rgba(0, 0, 0, 0.14)",
      navSelectedBorder: "transparent",
      navSelectedShadow: "none",
      successFg: dark ? "#32d74b" : "#248a3d",
      warningFg: dark ? "#ffd60a" : "#b25000",
      switchThumbOff: "#ffffff",
      switchThumbOn: "#ffffff",
      miniDropCardBg: dark ? "rgba(255, 255, 255, 0.07)" : "rgba(255, 255, 255, 0.55)",
    };

    if (dark) {
      return {
        ...base,
        isDark: true,
        layerBg: "#1e1e20",
        layerBorder: "rgba(255, 255, 255, 0.08)",
        layerShadow: "none",
        glassToolbarBg: "rgba(255, 255, 255, 0.06)",
        glassBorder: "rgba(255, 255, 255, 0.10)",
        glassRimTop: "rgba(255, 255, 255, 0.12)",
        cardBg: "#2a2a2e",
        cardHoverBg: "#323237",
        cardBorder: "rgba(255, 255, 255, 0.075)",
        controlBg: "rgba(255, 255, 255, 0.085)",
        controlHoverBg: "rgba(255, 255, 255, 0.13)",
        controlPressedBg: "rgba(255, 255, 255, 0.06)",
        controlBorder: "rgba(255, 255, 255, 0.11)",
        controlBevelTop: "rgba(255, 255, 255, 0.11)",
        controlBevelBottom: "rgba(255, 255, 255, 0.11)",
        controlShadow: "0 1px 1px rgba(0, 0, 0, 0.18)",
        segmentTrackBg: "rgba(255, 255, 255, 0.085)",
        segmentThumbBg: "#5b5b62",
        segmentThumbBorder: "rgba(255, 255, 255, 0.08)",
        segmentThumbShadow: "0 1px 3px rgba(0, 0, 0, 0.30)",
        navSelectedBg: "rgba(255, 255, 255, 0.11)",
        subtleHoverBg: "rgba(255, 255, 255, 0.065)",
        subtlePressedBg: "rgba(255, 255, 255, 0.04)",
        dropActiveBg: "rgba(10, 132, 255, 0.16)",
        badgeBg: "rgba(255, 255, 255, 0.08)",
        successBg: "rgba(50, 215, 75, 0.14)",
        dangerBg: "rgba(255, 69, 58, 0.14)",
        dangerBorder: "rgba(255, 69, 58, 0.38)",
        warningBg: "rgba(255, 214, 10, 0.14)",
        switchOffBg: "rgba(255, 255, 255, 0.20)",
        switchOffBorder: "rgba(255, 255, 255, 0.08)",
        sliderTrackBg: "rgba(255, 255, 255, 0.16)",
        miniDropBg: "rgba(40, 40, 44, 0.45)",
      };
    }

    return {
      ...base,
      isDark: false,
      layerBg: "#f4f4f6",
      layerBorder: "rgba(0, 0, 0, 0.08)",
      layerShadow: "none",
      glassToolbarBg: "rgba(255, 255, 255, 0.45)",
      glassBorder: "rgba(0, 0, 0, 0.08)",
      glassRimTop: "rgba(255, 255, 255, 0.55)",
      cardBg: "#ffffff",
      cardHoverBg: "#fafafc",
      cardBorder: "rgba(0, 0, 0, 0.075)",
      controlBg: "#ffffff",
      controlHoverBg: "#f6f6f8",
      controlPressedBg: "#ececef",
      controlBorder: "rgba(0, 0, 0, 0.12)",
      controlBevelTop: "rgba(0, 0, 0, 0.10)",
      controlBevelBottom: "rgba(0, 0, 0, 0.10)",
      controlShadow: "0 1px 1px rgba(0, 0, 0, 0.05)",
      segmentTrackBg: "rgba(0, 0, 0, 0.065)",
      segmentThumbBg: "#ffffff",
      segmentThumbBorder: "rgba(0, 0, 0, 0.06)",
      segmentThumbShadow: "0 1px 3px rgba(0, 0, 0, 0.12), 0 0 0 0.5px rgba(0, 0, 0, 0.04)",
      navSelectedBg: "rgba(0, 0, 0, 0.075)",
      subtleHoverBg: "rgba(0, 0, 0, 0.045)",
      subtlePressedBg: "rgba(0, 0, 0, 0.075)",
      dropActiveBg: "rgba(0, 122, 255, 0.10)",
      badgeBg: "rgba(0, 0, 0, 0.05)",
      successBg: "rgba(52, 199, 89, 0.12)",
      dangerBg: "rgba(255, 59, 48, 0.10)",
      dangerBorder: "rgba(255, 59, 48, 0.30)",
      warningBg: "rgba(255, 149, 0, 0.12)",
      switchOffBg: "rgba(120, 120, 128, 0.26)",
      switchOffBorder: "rgba(0, 0, 0, 0.04)",
      sliderTrackBg: "rgba(0, 0, 0, 0.14)",
      miniDropBg: "rgba(255, 255, 255, 0.35)",
    };
  }

  const radii = isLinuxOS ? LINUX_RADII : WIN_RADII;
  const curve = isLinuxOS ? "continuous" : "circular";
  if (dark) {
    return {
      os: isLinuxOS ? "linux" : "windows",
      isMac: false,
      isWindows: isWindowsOS,
      isDark: true,
      borderCurve: curve,
      radius: radii,
      layerBg: "rgba(44, 44, 44, 0.52)",
      layerBorder: "rgba(255, 255, 255, 0.065)",
      layerShadow: "0 0 0 rgba(0, 0, 0, 0)",
      glassIslandBg: "transparent",
      glassToolbarBg: "transparent",
      glassBorder: "rgba(255, 255, 255, 0.065)",
      glassRimTop: "rgba(255, 255, 255, 0.065)",
      glassShadow: "0 0 0 rgba(0, 0, 0, 0)",
      cardBg: "rgba(255, 255, 255, 0.052)",
      cardHoverBg: "rgba(255, 255, 255, 0.078)",
      cardBorder: "rgba(255, 255, 255, 0.075)",
      cardShadow: "0 2px 6px rgba(0, 0, 0, 0.16)",
      controlBg: "rgba(255, 255, 255, 0.062)",
      controlHoverBg: "rgba(255, 255, 255, 0.088)",
      controlPressedBg: "rgba(255, 255, 255, 0.036)",
      controlBorder: "rgba(255, 255, 255, 0.07)",
      controlBevelTop: "rgba(255, 255, 255, 0.115)",
      controlBevelBottom: "rgba(255, 255, 255, 0.065)",
      controlShadow: "0 1px 2px rgba(0, 0, 0, 0.18)",
      segmentTrackBg: "rgba(255, 255, 255, 0.075)",
      segmentThumbBg: "rgba(255, 255, 255, 0.085)",
      segmentThumbBorder: "rgba(255, 255, 255, 0.075)",
      segmentThumbShadow: "0 1px 2px rgba(0, 0, 0, 0.18)",
      focusRingColor: "rgba(96, 205, 255, 0.35)",
      accentBevelTop: "rgba(255, 255, 255, 0.14)",
      accentBevelBottom: "rgba(0, 0, 0, 0.28)",
      navSelectedBg: "rgba(255, 255, 255, 0.06)",
      navSelectedBorder: "transparent",
      navSelectedShadow: "0 0 0 rgba(0, 0, 0, 0)",
      subtleHoverBg: "rgba(255, 255, 255, 0.06)",
      subtlePressedBg: "rgba(255, 255, 255, 0.04)",
      dropActiveBg: "rgba(76, 194, 255, 0.11)",
      badgeBg: "rgba(255, 255, 255, 0.075)",
      successFg: "#6ccb5f",
      successBg: "rgba(108, 203, 95, 0.14)",
      dangerBg: "rgba(196, 43, 28, 0.16)",
      dangerBorder: "rgba(255, 153, 164, 0.5)",
      warningBg: "rgba(245, 158, 11, 0.2)",
      warningFg: "#fcd34d",
      switchOffBg: "transparent",
      switchOffBorder: "#c8c8c8",
      switchThumbOff: "#c8c8c8",
      switchThumbOn: "#000000",
      sliderTrackBg: "rgba(255, 255, 255, 0.12)",
      miniDropBg: "rgba(44, 44, 44, 0.58)",
      miniDropCardBg: "rgba(255, 255, 255, 0.055)",
    };
  }

  return {
    os: isLinuxOS ? "linux" : "windows",
    isMac: false,
    isWindows: isWindowsOS,
    isDark: false,
    borderCurve: curve,
    radius: radii,
    layerBg: "rgba(255, 255, 255, 0.56)",
    layerBorder: "rgba(0, 0, 0, 0.065)",
    layerShadow: "0 0 0 rgba(0, 0, 0, 0)",
    glassIslandBg: "transparent",
    glassToolbarBg: "transparent",
    glassBorder: "rgba(0, 0, 0, 0.065)",
    glassRimTop: "rgba(0, 0, 0, 0.065)",
    glassShadow: "0 0 0 rgba(0, 0, 0, 0)",
    cardBg: "rgba(255, 255, 255, 0.74)",
    cardHoverBg: "rgba(255, 255, 255, 0.92)",
    cardBorder: "rgba(0, 0, 0, 0.06)",
    cardShadow: "0 1px 3px rgba(0, 0, 0, 0.035)",
    controlBg: "rgba(255, 255, 255, 0.72)",
    controlHoverBg: "rgba(249, 249, 249, 0.85)",
    controlPressedBg: "rgba(245, 245, 245, 0.5)",
    controlBorder: "rgba(0, 0, 0, 0.06)",
    controlBevelTop: "rgba(0, 0, 0, 0.055)",
    controlBevelBottom: "rgba(0, 0, 0, 0.16)",
    controlShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
    segmentTrackBg: "rgba(0, 0, 0, 0.05)",
    segmentThumbBg: "rgba(255, 255, 255, 0.86)",
    segmentThumbBorder: "rgba(0, 0, 0, 0.06)",
    segmentThumbShadow: "0 1px 2px rgba(0, 0, 0, 0.05)",
    focusRingColor: "rgba(0, 103, 192, 0.25)",
    accentBevelTop: "rgba(255, 255, 255, 0.18)",
    accentBevelBottom: "rgba(0, 0, 0, 0.25)",
    navSelectedBg: "rgba(0, 0, 0, 0.042)",
    navSelectedBorder: "transparent",
    navSelectedShadow: "0 0 0 rgba(0, 0, 0, 0)",
    subtleHoverBg: "rgba(0, 0, 0, 0.042)",
    subtlePressedBg: "rgba(0, 0, 0, 0.028)",
    dropActiveBg: "rgba(0, 103, 192, 0.075)",
    badgeBg: "rgba(0, 0, 0, 0.05)",
    successFg: "#0f7b0f",
    successBg: "rgba(15, 123, 15, 0.1)",
    dangerBg: "rgba(196, 43, 28, 0.12)",
    dangerBorder: "rgba(196, 43, 28, 0.55)",
    warningBg: "rgba(180, 83, 9, 0.14)",
    warningFg: "#b45309",
    switchOffBg: "transparent",
    switchOffBorder: "#5d5d5d",
    switchThumbOff: "#5d5d5d",
    switchThumbOn: "#ffffff",
    sliderTrackBg: "rgba(0, 0, 0, 0.12)",
    miniDropBg: "rgba(255, 255, 255, 0.62)",
    miniDropCardBg: "rgba(255, 255, 255, 0.78)",
  };
}

/**
 * Helper for native Apple Liquid Glass surfaces on macOS 26+ with `backdropFilter` blur fallback.
 * Returns an empty object on Windows / Linux so native Mica / GTK surfaces remain clean.
 */
let cachedProxy: PlatformPalette | null = null;

/**
 * Live-reactive palette. Reading `getPlatformPalette().cardBg` inside a `style={{}}`
 * expression subscribes the current render/style evaluation to `colorScheme()`,
 * because the value is resolved lazily on every property access.
 */
export function getPlatformPalette(): PlatformPalette {
  if (!cachedProxy) {
    cachedProxy = new Proxy({} as PlatformPalette, {
      get(_target, prop: keyof PlatformPalette) {
        return computePlatformPalette()[prop];
      },
    });
  }
  return cachedProxy;
}

export type AppearancePreference = "system" | "light" | "dark";
export const appearancePreference = signal<AppearancePreference>("system");
let appearanceLoaded = false;

export function applyAppearancePreference(pref: AppearancePreference): void {
  appearancePreference.set(pref);
  setColorScheme(pref);
}

export function setAppearancePreference(pref: AppearancePreference): void {
  applyAppearancePreference(pref);
  void Storage.setItem("rpic.appearance", pref).catch(() => {});
}

export function initAppearancePreference(): void {
  if (appearanceLoaded) return;
  appearanceLoaded = true;
  void Storage.getItem("rpic.appearance").then((saved) => {
    if (saved === "light" || saved === "dark" || saved === "system") {
      applyAppearancePreference(saved);
    }
  }).catch(() => {});
}

/** @deprecated Use `glassSurfaceStyle` (single source of truth for glass chrome). */
export function getGlassSurfaceStyle(
  variant: GlassVariant = "regular",
  blurPx = 28
): ViewStyle {
  return glassSurfaceStyle({ variant, blurPx });
}

/**
 * Builds platform-native design tokens:
 * - macOS:   Apple HIG / Tahoe Liquid Glass (SF Pro, transparent window shell for native vibrancy,
 *            restrained translucent surfaces, system accent)
 * - Windows: Fluent 2 (4px spacing grid, Mica translucency, Segoe UI Variable, system accent)
 * - Linux:   GTK 4 / Libadwaita crisp opaque surfaces
 */
function buildPlatformTheme(sysAccent: string | null, isDark: boolean): Theme {
  if (platform.os === "macos") {
    const primaryLight = sysAccent ?? "#007aff";
    const primaryDark = sysAccent ?? "#0a84ff";
    return {
      cssVars: {
        theme: {
          radius: "0.5rem",
          "font-sans": "-apple-system, 'SF Pro Text', 'PingFang SC', sans-serif",
        },
        light: {
          background: "#f4f4f6",
          foreground: "#1d1d1f",
          card: "#ffffff",
          "card-foreground": "#1d1d1f",
          popover: "#f6f6f8",
          "popover-foreground": "#1d1d1f",
          primary: primaryLight,
          "primary-foreground": "#ffffff",
          secondary: "#ececef",
          "secondary-foreground": "#1d1d1f",
          muted: "#e9e9ed",
          "muted-foreground": "#6e6e73",
          accent: "rgba(0, 0, 0, 0.06)",
          "accent-foreground": "#1d1d1f",
          destructive: "#d70015",
          border: "rgba(0, 0, 0, 0.09)",
          input: "rgba(0, 0, 0, 0.14)",
          ring: primaryLight,
          sidebar: "transparent",
          "sidebar-foreground": "#1d1d1f",
          "sidebar-primary": primaryLight,
          "sidebar-primary-foreground": "#ffffff",
          "sidebar-accent": "rgba(0, 0, 0, 0.06)",
          "sidebar-accent-foreground": "#1d1d1f",
          "sidebar-border": "rgba(0, 0, 0, 0.07)",
          "sidebar-ring": primaryLight,
        },
        dark: {
          background: "#1e1e20",
          foreground: "#f5f5f7",
          card: "#2a2a2e",
          "card-foreground": "#f5f5f7",
          popover: "#2c2c30",
          "popover-foreground": "#f5f5f7",
          primary: primaryDark,
          "primary-foreground": "#ffffff",
          secondary: "#323237",
          "secondary-foreground": "#f5f5f7",
          muted: "#323237",
          "muted-foreground": "#98989f",
          accent: "rgba(255, 255, 255, 0.10)",
          "accent-foreground": "#f5f5f7",
          destructive: "#ff453a",
          border: "rgba(255, 255, 255, 0.10)",
          input: "rgba(255, 255, 255, 0.16)",
          ring: primaryDark,
          sidebar: "transparent",
          "sidebar-foreground": "#f5f5f7",
          "sidebar-primary": primaryDark,
          "sidebar-primary-foreground": "#ffffff",
          "sidebar-accent": "rgba(255, 255, 255, 0.11)",
          "sidebar-accent-foreground": "#f5f5f7",
          "sidebar-border": "rgba(255, 255, 255, 0.11)",
          "sidebar-ring": primaryDark,
        },
      },
    };
  }

  if (platform.os === "linux") {
    const primary = sysAccent ?? "#3584e4";
    return {
      cssVars: {
        theme: {
          radius: "0.75rem",
          "font-sans": "'Cantarell', 'Noto Sans CJK SC', system-ui, sans-serif",
        },
        light: {
          background: "#fafafa",
          foreground: "#2e3436",
          card: "#ffffff",
          "card-foreground": "#2e3436",
          popover: "#ffffff",
          "popover-foreground": "#2e3436",
          primary,
          "primary-foreground": "#ffffff",
          secondary: "#f0f0f0",
          "secondary-foreground": "#2e3436",
          muted: "#ebebeb",
          "muted-foreground": "#5e5c64",
          accent: "#e5e5e5",
          "accent-foreground": "#2e3436",
          destructive: "#e01b24",
          border: "#dcdcdc",
          input: "#cccccc",
          ring: primary,
          sidebar: "#f2f2f2",
          "sidebar-foreground": "#2e3436",
          "sidebar-primary": primary,
          "sidebar-primary-foreground": "#ffffff",
          "sidebar-accent": "#e4e4e4",
          "sidebar-accent-foreground": "#2e3436",
          "sidebar-border": "#dcdcdc",
          "sidebar-ring": primary,
        },
        dark: {
          background: "#242424",
          foreground: "#ffffff",
          card: "#303030",
          "card-foreground": "#ffffff",
          popover: "#363636",
          "popover-foreground": "#ffffff",
          primary,
          "primary-foreground": "#ffffff",
          secondary: "#363636",
          "secondary-foreground": "#ffffff",
          muted: "#3c3c3c",
          "muted-foreground": "#b8b8b8",
          accent: "#3f3f3f",
          "accent-foreground": "#ffffff",
          destructive: "#ff7b63",
          border: "#424242",
          input: "#4d4d4d",
          ring: primary,
          sidebar: "#2a2a2a",
          "sidebar-foreground": "#ffffff",
          "sidebar-primary": primary,
          "sidebar-primary-foreground": "#ffffff",
          "sidebar-accent": "#3a3a3a",
          "sidebar-accent-foreground": "#ffffff",
          "sidebar-border": "#3c3c3c",
          "sidebar-ring": primary,
        },
      },
    };
  }

  // Windows Fluent 2 Design System (WinUI 3):
  const primaryLight = sysAccent ?? "#0067c0";
  const primaryDark = sysAccent ?? "#60cdff";
  const primaryFgDark = isDark ? "#000000" : "#ffffff";

  return {
    cssVars: {
      theme: {
        radius: "0.375rem",
        "font-sans": "'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', sans-serif",
      },
      light: {
        background: "rgba(255, 255, 255, 0.56)",
        foreground: "#1b1b1b",
        card: "rgba(255, 255, 255, 0.74)",
        "card-foreground": "#1b1b1b",
        popover: "#fcfcfc",
        "popover-foreground": "#1b1b1b",
        primary: primaryLight,
        "primary-foreground": "#ffffff",
        secondary: "rgba(255, 255, 255, 0.72)",
        "secondary-foreground": "#1b1b1b",
        muted: "rgba(0, 0, 0, 0.042)",
        "muted-foreground": "#5d5d5d",
        accent: "rgba(0, 0, 0, 0.042)",
        "accent-foreground": "#1b1b1b",
        destructive: "#c42b1c",
        border: "rgba(0, 0, 0, 0.065)",
        input: "rgba(0, 0, 0, 0.16)",
        ring: primaryLight,
        sidebar: "transparent",
        "sidebar-foreground": "#1b1b1b",
        "sidebar-primary": primaryLight,
        "sidebar-primary-foreground": "#ffffff",
        "sidebar-accent": "rgba(0, 0, 0, 0.042)",
        "sidebar-accent-foreground": "#1b1b1b",
        "sidebar-border": "rgba(0, 0, 0, 0.06)",
        "sidebar-ring": primaryLight,
      },
      dark: {
        background: "rgba(44, 44, 44, 0.52)",
        foreground: "#ffffff",
        card: "rgba(255, 255, 255, 0.052)",
        "card-foreground": "#ffffff",
        popover: "#2c2c2c",
        "popover-foreground": "#ffffff",
        primary: primaryDark,
        "primary-foreground": primaryFgDark,
        secondary: "rgba(255, 255, 255, 0.062)",
        "secondary-foreground": "#ffffff",
        muted: "rgba(255, 255, 255, 0.055)",
        "muted-foreground": "#c8c8c8",
        accent: "rgba(255, 255, 255, 0.065)",
        "accent-foreground": "#ffffff",
        destructive: "#ff99a4",
        border: "rgba(255, 255, 255, 0.075)",
        input: "rgba(255, 255, 255, 0.16)",
        ring: primaryDark,
        sidebar: "transparent",
        "sidebar-foreground": "#ffffff",
        "sidebar-primary": primaryDark,
        "sidebar-primary-foreground": primaryFgDark,
        "sidebar-accent": "rgba(255, 255, 255, 0.06)",
        "sidebar-accent-foreground": "#ffffff",
        "sidebar-border": "rgba(255, 255, 255, 0.065)",
        "sidebar-ring": primaryDark,
      },
    },
  };
}

/** Reactive hook: syncs Rpic's theme with OS platform, Light/Dark scheme, and system accent color. */
export function usePlatformTheme() {
  effect(() => {
    const sysAccent = accentColor();
    const dark = colorScheme() === "dark";
    const nextTheme = buildPlatformTheme(sysAccent, dark);
    queueMicrotask(() => {
      setTheme(nextTheme);
    });
  });
}
