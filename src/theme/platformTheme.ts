import { accentColor, colorScheme, effect, platform, setTheme, type Theme } from "nsh";

export interface FluentPalette {
  /** Elevated content canvas fill over Mica/Mica Alt (`LayerFillColorDefault`) */
  layerBg: string;
  layerBorder: string;
  /** Standard Card (`CardBackgroundFillColorDefault`) */
  cardBg: string;
  cardHoverBg: string;
  cardBorder: string;
  cardShadow: string;
  /** WinUI 3 Standard Control (Button / ComboBox / Input) with 3D bevel */
  controlBg: string;
  controlHoverBg: string;
  controlPressedBg: string;
  controlBorder: string;
  controlBevelTop: string;
  controlBevelBottom: string;
  controlShadow: string;
  /** Accent Button bevels */
  accentBevelTop: string;
  accentBevelBottom: string;
  /** Subtle interactive surfaces (NavItem / Icon buttons) */
  subtleHoverBg: string;
  subtlePressedBg: string;
  /** Segmented control / DropZone highlight tint */
  dropActiveBg: string;
  badgeBg: string;
  successFg: string;
  successBg: string;
}

/**
 * Reactive WinUI 3 / Fluent 2 elevation & bevel palette synced with Light/Dark mode.
 * Reads `colorScheme()` so any style function or component calling it updates automatically.
 */
export function getFluentPalette(): FluentPalette {
  const dark = colorScheme() === "dark";
  if (dark) {
    return {
      layerBg: "rgba(44, 44, 44, 0.52)",
      layerBorder: "rgba(255, 255, 255, 0.065)",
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
      accentBevelTop: "rgba(255, 255, 255, 0.14)",
      accentBevelBottom: "rgba(0, 0, 0, 0.28)",
      subtleHoverBg: "rgba(255, 255, 255, 0.06)",
      subtlePressedBg: "rgba(255, 255, 255, 0.04)",
      dropActiveBg: "rgba(76, 194, 255, 0.11)",
      badgeBg: "rgba(255, 255, 255, 0.075)",
      successFg: "#6ccb5f",
      successBg: "rgba(108, 203, 95, 0.14)",
    };
  }
  return {
    layerBg: "rgba(255, 255, 255, 0.56)",
    layerBorder: "rgba(0, 0, 0, 0.065)",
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
    accentBevelTop: "rgba(255, 255, 255, 0.18)",
    accentBevelBottom: "rgba(0, 0, 0, 0.25)",
    subtleHoverBg: "rgba(0, 0, 0, 0.042)",
    subtlePressedBg: "rgba(0, 0, 0, 0.028)",
    dropActiveBg: "rgba(0, 103, 192, 0.075)",
    badgeBg: "rgba(0, 0, 0, 0.05)",
    successFg: "#0f7b0f",
    successBg: "rgba(15, 123, 15, 0.1)",
  };
}

/**
 * Builds platform-native design tokens:
 * - Windows: Fluent 2 (4px spacing grid, Mica translucency, Segoe UI Variable, system accent)
 * - macOS:   Apple HIG (SF Pro, vibrant sidebar, system accent)
 * - Linux:   GTK 4 / Libadwaita-inspired crisp opaque surfaces
 */
function buildPlatformTheme(sysAccent: string | null, isDark: boolean): Theme {
  if (platform.os === "macos") {
    const primaryLight = sysAccent ?? "#007aff";
    const primaryDark = sysAccent ?? "#0a84ff";
    return {
      cssVars: {
        theme: {
          radius: "0.625rem",
          "font-sans": "-apple-system, 'SF Pro Text', 'PingFang SC', sans-serif",
        },
        light: {
          background: "#f5f5f7",
          foreground: "#1d1d1f",
          card: "#ffffff",
          "card-foreground": "#1d1d1f",
          popover: "#ffffff",
          "popover-foreground": "#1d1d1f",
          primary: primaryLight,
          "primary-foreground": "#ffffff",
          secondary: "#f0f0f2",
          "secondary-foreground": "#1d1d1f",
          muted: "#e8e8ed",
          "muted-foreground": "#6e6e73",
          accent: "#e5e5ea",
          "accent-foreground": "#1d1d1f",
          destructive: "#ff3b30",
          border: "#d2d2d7",
          input: "#d2d2d7",
          ring: primaryLight,
          sidebar: "transparent",
          "sidebar-foreground": "#1d1d1f",
          "sidebar-primary": primaryLight,
          "sidebar-primary-foreground": "#ffffff",
          "sidebar-accent": "rgba(0, 0, 0, 0.06)",
          "sidebar-accent-foreground": "#1d1d1f",
          "sidebar-border": "rgba(0, 0, 0, 0.08)",
          "sidebar-ring": primaryLight,
        },
        dark: {
          background: "#1e1e1e",
          foreground: "#f5f5f7",
          card: "#28282a",
          "card-foreground": "#f5f5f7",
          popover: "#2c2c2e",
          "popover-foreground": "#f5f5f7",
          primary: primaryDark,
          "primary-foreground": "#ffffff",
          secondary: "#2c2c2e",
          "secondary-foreground": "#f5f5f7",
          muted: "#3a3a3c",
          "muted-foreground": "#98989d",
          accent: "#3a3a3c",
          "accent-foreground": "#f5f5f7",
          destructive: "#ff453a",
          border: "#38383a",
          input: "#48484a",
          ring: primaryDark,
          sidebar: "transparent",
          "sidebar-foreground": "#f5f5f7",
          "sidebar-primary": primaryDark,
          "sidebar-primary-foreground": "#ffffff",
          "sidebar-accent": "rgba(255, 255, 255, 0.09)",
          "sidebar-accent-foreground": "#f5f5f7",
          "sidebar-border": "rgba(255, 255, 255, 0.08)",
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
  // Let real Windows 11 Mica Alt show through the shell, while surfaces use Fluent 2 Layer fills.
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
