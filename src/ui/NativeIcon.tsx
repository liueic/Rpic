import {
  Image,
  platform,
  Text,
  token,
  View,
  type ColorValue,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "nsh";
import { RpicApi } from "../api/rpicApi";

export type NativeIconName =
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
  | "sliders"
  | "info"
  | "chevronRight"
  | "chevronLeft"
  | "chevronDown"
  | "more"
  | "link"
  | "download"
  | "add"
  | "star"
  | "starFill"
  | "refresh"
  | "search"
  | "open"
  | "pip"
  | "close"
  | "warning"
  | "edit"
  | "key"
  | "globe"
  | "save"
  | "plug"
  | "capture"
  | "pin"
  | "eyedropper"
  | "shield"
  | "arrow"
  | "rect"
  | "ellipse"
  | "highlighter"
  | "text"
  | "step"
  | "mosaic"
  | "blur"
  | "undo"
  | "redo"
  | "ocr"
  | "sparkles"
  | "eraser"
  | "solidMask"
  | "select"
  | "crop";

/**
 * Windows 11 Segoe Fluent Icons codepoints (falls back cleanly to Segoe MDL2 Assets on Windows 10).
 */
const WIN_GLYPHS: Record<NativeIconName, string> = {
  menu: "\uE700",
  upload: "\uE898",
  gallery: "\uEB9F",
  cloud: "\uE753",
  settings: "\uE713",
  copy: "\uE8C8",
  check: "\uE73E",
  paste: "\uE77F",
  folder: "\uE8E5",
  delete: "\uE74D",
  sun: "\uE706",
  moon: "\uE708",
  image: "\uE91B",
  compress: "\uE799",
  sliders: "\uE9E9",
  info: "\uE946",
  chevronRight: "\uE76C",
  chevronDown: "\uE70D",
  more: "\uE712",
  chevronLeft: "\uE76B",
  link: "\uE71B",
  download: "\uE896",
  add: "\uE710",
  star: "\uE734",
  starFill: "\uE735",
  refresh: "\uE72C",
  search: "\uE721",
  open: "\uE8A7",
  pip: "\uE8A7",
  close: "\uE711",
  warning: "\uE7BA",
  edit: "\uE70F",
  key: "\uE8D7",
  globe: "\uE774",
  save: "\uE74E",
  plug: "\uE839",
  capture: "\uE7A8",
  pin: "\uE718",
  eyedropper: "\uEF3C",
  shield: "\uEA18",
  arrow: "\uE72A",
  rect: "\uE739",
  ellipse: "\uEA3A",
  highlighter: "\uE7E6",
  text: "\uE8D2",
  step: "\uF146",
  mosaic: "\uF0E2",
  blur: "\uE790",
  undo: "\uE7A7",
  redo: "\uE7A6",
  ocr: "\uE8C1",
  sparkles: "\uE734",
  eraser: "\uE75C",
  solidMask: "\uE73B",
  select: "\uE8B0",
  crop: "\uE7A8",
};

/**
 * Authentic Apple SF Symbols names (rendered natively via AppKit `NSImage` in `rpic-native`
 * on macOS, recolored dynamically via NSH's `tintColor`).
 */
export const MAC_SF_SYMBOLS: Record<NativeIconName, string> = {
  menu: "sidebar.left",
  upload: "arrow.up.circle",
  gallery: "photo.on.rectangle.angled",
  cloud: "cloud",
  settings: "gearshape",
  copy: "doc.on.doc",
  check: "checkmark",
  paste: "doc.on.clipboard",
  folder: "folder",
  delete: "trash",
  sun: "sun.max",
  moon: "moon",
  image: "photo",
  compress: "arrow.down.right.and.arrow.up.left",
  sliders: "slider.horizontal.3",
  info: "info.circle",
  chevronRight: "chevron.right",
  chevronDown: "chevron.down",
  more: "ellipsis",
  chevronLeft: "chevron.left",
  link: "link",
  download: "arrow.down.circle",
  add: "plus",
  star: "star",
  starFill: "star.fill",
  refresh: "arrow.clockwise",
  search: "magnifyingglass",
  open: "arrow.up.right.square",
  pip: "macwindow.on.rectangle",
  close: "xmark",
  warning: "exclamationmark.triangle",
  edit: "pencil",
  key: "key",
  globe: "globe",
  save: "square.and.arrow.down",
  plug: "bolt",
  capture: "viewfinder",
  pin: "pin",
  eyedropper: "eyedropper",
  shield: "lock.shield",
  arrow: "arrow.up.right",
  rect: "rectangle",
  ellipse: "circle",
  highlighter: "highlighter",
  text: "textformat",
  step: "1.circle",
  mosaic: "square.grid.3x3",
  blur: "drop.halffull",
  undo: "arrow.uturn.backward",
  redo: "arrow.uturn.forward",
  ocr: "text.viewfinder",
  sparkles: "sparkles",
  eraser: "eraser",
  solidMask: "rectangle.fill",
  select: "cursorarrow",
  crop: "crop",
};

/**
 * Crisp monochrome inline SVG inner elements (24x24 viewBox, stroke-based) used on Linux
 * and as a zero-failure fallback whenever an SF Symbol is unavailable.
 */
const SVG_PATHS: Record<NativeIconName, string> = {
  menu: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/>',
  upload: '<circle cx="12" cy="12" r="9"/><path d="M12 16V8m0 0l-3 3m3-3l3 3"/>',
  gallery: '<rect x="3" y="5" width="14" height="13" rx="2"/><path d="M7 14l3-3 3 3 2-2 2 2"/><path d="M9 5V4a1 1 0 011-1h9a2 2 0 012 2v9a1 1 0 01-1 1h-1"/>',
  cloud: '<path d="M17.5 18H7a4 4 0 01-.6-7.95A5.5 5.5 0 0117 9a4.5 4.5 0 01.5 9z"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09a1.65 1.65 0 001.51-1 1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V5a2 2 0 012-2h8a2 2 0 012 2v1"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  paste: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4h6a1 1 0 00-1-2h-4a1 1 0 00-1 2z"/><line x1="9" y1="11" x2="15" y2="11"/><line x1="9" y1="15" x2="13" y2="15"/>',
  folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/>',
  delete: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6m5 0V4a1 1 0 011-1h2a1 1 0 011 1v2"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32l1.41-1.41"/>',
  moon: '<path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="M21 16l-5-5-6 6-2-2-5 5"/>',
  compress: '<polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/>',
  sliders: '<line x1="4" y1="7" x2="20" y2="7"/><circle cx="9" cy="7" r="2.2"/><line x1="4" y1="17" x2="20" y2="17"/><circle cx="15" cy="17" r="2.2"/>',
  info: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="11"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  chevronRight: '<polyline points="9 18 15 12 9 6"/>',
  chevronDown: '<polyline points="6 9 12 15 18 9"/>',
  more: '<circle cx="5" cy="12" r="1.3" fill="#000"/><circle cx="12" cy="12" r="1.3" fill="#000"/><circle cx="19" cy="12" r="1.3" fill="#000"/>',
  chevronLeft: '<polyline points="15 18 9 12 15 6"/>',
  link: '<path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/>',
  download: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8m0 0l-3-3m3 3l3-3"/>',
  add: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  starFill: '<polygon fill="#000" points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  refresh: '<path d="M21 12a9 9 0 11-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>',
  search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  open: '<path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
  pip: '<rect x="3" y="4" width="18" height="16" rx="2"/><rect x="11" y="11" width="8" height="7" rx="1.2"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  warning: '<path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9m-3 3l3 3"/>',
  globe: '<circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a14 14 0 010 18M12 3a14 14 0 000 18"/>',
  save: '<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  plug: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  capture: '<path d="M4 8V6a2 2 0 012-2h2M16 4h2a2 2 0 012 2v2M20 16v2a2 2 0 01-2 2h-2M8 20H6a2 2 0 01-2-2v-2"/><circle cx="12" cy="12" r="3"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 01-1.11 1.79l-1.78.9A2 2 0 005 15.24V16a1 1 0 001 1h12a1 1 0 001-1v-.76a2 2 0 00-1.11-1.79l-1.78-.9A2 2 0 0115 10.76V7a1 1 0 011-1 2 2 0 000-4H8a2 2 0 000 4 1 1 0 011 1z"/>',
  eyedropper: '<path d="M19 5l-3-3-3 3 3 3 3-3z"/><path d="M13 5L4 14v4h4l9-9"/><line x1="3" y1="21" x2="7" y2="17"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  arrow: '<line x1="5" y1="19" x2="19" y2="5"/><polyline points="10 5 19 5 19 14"/>',
  rect: '<rect x="4" y="5" width="16" height="14" rx="2.5"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="8.5" ry="6.5"/>',
  highlighter: '<path d="M15 4l5 5-9 9H6v-5l9-9z"/><line x1="4" y1="20" x2="20" y2="20"/>',
  text: '<polyline points="4 7 4 4 20 4 20 7"/><line x1="12" y1="4" x2="12" y2="20"/><line x1="8" y1="20" x2="16" y2="20"/>',
  step: '<circle cx="12" cy="12" r="9"/><path d="M11 9l1.5-1.5V16"/>',
  mosaic: '<rect x="4" y="4" width="6" height="6"/><rect x="14" y="4" width="6" height="6"/><rect x="4" y="14" width="6" height="6"/><rect x="14" y="14" width="6" height="6"/><rect x="9" y="9" width="6" height="6"/>',
  blur: '<path d="M12 3s6 6.8 6 11a6 6 0 11-12 0c0-4.2 6-11 6-11z"/>',
  undo: '<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 00-4-4H4"/>',
  redo: '<polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 014-4h12"/>',
  ocr: '<path d="M4 8V6a2 2 0 012-2h2M16 4h2a2 2 0 012 2v2M20 16v2a2 2 0 01-2 2h-2M8 20H6a2 2 0 01-2-2v-2"/><path d="M9 15l3-7 3 7M10.2 12.6h3.6"/>',
  sparkles: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/>',
  eraser: '<path d="M20 20H7L3 16a2 2 0 010-2.83L13.17 3a2 2 0 012.83 0l5 5a2 2 0 010 2.83L12 20"/>',
  solidMask: '<rect x="3" y="5" width="18" height="14" rx="2.5" fill="#000"/>',
  select: '<path d="M5 3l12 9-5.2 1.2L9 19 5 3z"/>',
  crop: '<path d="M6 2v14a2 2 0 002 2h14"/><path d="M18 22V8a2 2 0 00-2-2H2"/>',
};

const resolvedUriCache = new Map<string, string>();

function getSvgFallbackUri(name: NativeIconName): string {
  const key = `svg:${name}`;
  const hit = resolvedUriCache.get(key);
  if (hit) return hit;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">${SVG_PATHS[name]}</svg>`;
  const uri = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  resolvedUriCache.set(key, uri);
  return uri;
}

function getMacIconUri(name: NativeIconName, size: number, weight: "regular" | "medium" | "semibold"): string {
  const ptSize = Math.max(10, Math.round(size));
  const key = `sf:${name}:${ptSize}:${weight}`;
  const hit = resolvedUriCache.get(key);
  if (hit !== undefined) return hit;
  const sfUri = RpicApi.sfSymbolUri(MAC_SF_SYMBOLS[name], ptSize, weight);
  const resolved = sfUri || getSvgFallbackUri(name);
  resolvedUriCache.set(key, resolved);
  return resolved;
}

export interface NativeIconProps {
  name: NativeIconName;
  size?: number;
  color?: ColorValue;
  weight?: "regular" | "medium" | "semibold";
  style?: StyleProp<ViewStyle & TextStyle>;
}

/**
 * Platform-native monochrome icon:
 * - macOS:   Real Apple SF Symbols rendered natively via AppKit (`rpic-native`) + `tintColor`.
 *            Falls back cleanly to crisp monochrome inline SVG if a symbol is unavailable.
 * - Windows: Segoe Fluent Icons (with Segoe MDL2 Assets fallback on Windows 10).
 * - Linux:   Crisp monochrome inline SVG template recolored via `tintColor`.
 */
export function NativeIcon(props: NativeIconProps) {
  const isWindows = platform.os === "windows";
  const isMac = platform.os === "macos";
  const sz = props.size ?? 15;
  const tint = () => props.color ?? token("foreground");

  if (isWindows) {
    return (
      <Text
        style={[
          {
            fontFamily: "'Segoe Fluent Icons', 'Segoe MDL2 Assets'",
            fontSize: sz,
            lineHeight: sz + 2,
            color: tint(),
            textAlign: "center",
            userSelect: "none",
          },
          props.style,
        ]}
      >
        {WIN_GLYPHS[props.name]}
      </Text>
    );
  }

  const uri = isMac
    ? getMacIconUri(props.name, sz, props.weight ?? "medium")
    : getSvgFallbackUri(props.name);

  return (
    <View
      style={[
        {
          width: sz,
          height: sz,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        },
        props.style,
      ]}
    >
      <Image
        src={uri}
        style={{
          width: sz,
          height: sz,
          objectFit: "contain",
          tintColor: tint(),
        }}
      />
    </View>
  );
}
