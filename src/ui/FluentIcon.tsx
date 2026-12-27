import { platform, Text, token, type TextStyle } from "nsh";

export type FluentIconName =
  | "menu"
  | "upload"
  | "gallery"
  | "cloud"
  | "settings"
  | "copy"
  | "check"
  | "paste"
  | "folder"
  | "delete"
  | "sun"
  | "moon"
  | "image"
  | "compress"
  | "info"
  | "chevronRight"
  | "link"
  | "download"
  | "add"
  | "star"
  | "starFill"
  | "refresh"
  | "search"
  | "open"
  | "close"
  | "warning"
  | "edit"
  | "key"
  | "globe"
  | "save"
  | "plug";

/**
 * Windows 11 Segoe Fluent Icons codepoints (pre-installed on Windows 11,
 * falls back cleanly to Segoe MDL2 Assets on Windows 10).
 */
const WIN_GLYPHS: Record<FluentIconName, string> = {
  menu: "\uE700",         // GlobalNavButton
  upload: "\uE898",       // Upload
  gallery: "\uEB9F",      // Photo2
  cloud: "\uE753",        // Cloud
  settings: "\uE713",     // Settings
  copy: "\uE8C8",         // Copy
  check: "\uE73E",        // CheckMark
  paste: "\uE77F",        // Paste
  folder: "\uE8E5",       // OpenFile
  delete: "\uE74D",       // Delete
  sun: "\uE706",          // Brightness
  moon: "\uE708",         // QuietHours
  image: "\uE91B",        // Picture
  compress: "\uE799",     // ResizeTouchSmaller
  info: "\uE946",         // Info
  chevronRight: "\uE76C", // ChevronRight
  link: "\uE71B",         // Link
  download: "\uE896",     // Download
  add: "\uE710",          // Add
  star: "\uE734",         // FavoriteStar
  starFill: "\uE735",     // FavoriteStarFill
  refresh: "\uE72C",      // Refresh
  search: "\uE721",       // Search
  open: "\uE8A7",         // OpenInNewWindow
  close: "\uE711",        // Cancel
  warning: "\uE7BA",      // Warning
  edit: "\uE70F",         // Edit
  key: "\uE8D7",          // Permissions / Key
  globe: "\uE774",        // Globe
  save: "\uE74E",         // Save
  plug: "\uE839",         // Network / PlugConnected
};

const FALLBACK_GLYPHS: Record<FluentIconName, string> = {
  menu: "☰",
  upload: "↑",
  gallery: "▦",
  cloud: "☁",
  settings: "⚙",
  copy: "⧉",
  check: "✓",
  paste: "📋",
  folder: "📁",
  delete: "✕",
  sun: "☀",
  moon: "☾",
  image: "🖼",
  compress: "⊟",
  info: "ⓘ",
  chevronRight: "›",
  link: "🔗",
  download: "↓",
  add: "+",
  star: "☆",
  starFill: "★",
  refresh: "↻",
  search: "⌕",
  open: "↗",
  close: "✕",
  warning: "⚠",
  edit: "✎",
  key: "🔑",
  globe: "🌐",
  save: "💾",
  plug: "⚡",
};

export interface FluentIconProps {
  name: FluentIconName;
  size?: number;
  color?: string;
  style?: TextStyle;
}

export function FluentIcon(props: FluentIconProps) {
  const isWindows = platform.os === "windows";
  const glyph = isWindows ? WIN_GLYPHS[props.name] : FALLBACK_GLYPHS[props.name];

  return (
    <Text
      style={[
        {
          fontFamily: isWindows ? "'Segoe Fluent Icons', 'Segoe MDL2 Assets'" : undefined,
          fontSize: props.size ?? 15,
          lineHeight: (props.size ?? 15) + 2,
          color: props.color ?? token("foreground"),
          textAlign: "center",
          userSelect: "none",
        },
        props.style,
      ]}
    >
      {glyph}
    </Text>
  );
}
