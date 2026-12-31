import {
  cleanup,
  platform,
  signal,
  Text,
  token,
  View,
  type KeyEvent,
  type ViewRef,
} from "nsh";
import { Button } from "nsh/base";
import { getPlatformPalette } from "../theme/platformTheme";
import { NativeIcon } from "./NativeIcon";

/**
 * Shared flag set to `true` while any shortcut recorder pill is actively capturing keys.
 * `App.tsx` reads this signal to temporarily pause GlobalShortcut bindings so the user
 * can re-record an existing shortcut without accidentally firing it.
 */
export const isRecordingShortcut = signal(false);

const IS_MAC = platform.os === "macos";

const PURE_MODIFIER_KEYS = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "Super",
  "OS",
  "CapsLock",
  "AltGraph",
  "Fn",
  "FnLock",
]);

const PURE_MODIFIER_CODES = new Set([
  "ControlLeft",
  "ControlRight",
  "ShiftLeft",
  "ShiftRight",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
  "OSLeft",
  "OSRight",
  "CapsLock",
]);

const CODE_TO_KEY: Record<string, string> = {
  Space: "space",
  Enter: "enter",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  Insert: "insert",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Minus: "minus",
  Equal: "plus",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
};

const KEY_TO_CANONICAL: Record<string, string> = {
  " ": "space",
  space: "space",
  enter: "enter",
  return: "enter",
  tab: "tab",
  backspace: "backspace",
  delete: "delete",
  insert: "insert",
  home: "home",
  end: "end",
  pageup: "pageup",
  pagedown: "pagedown",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  "-": "minus",
  "=": "plus",
  "+": "plus",
};

function resolveMainKey(e: KeyEvent): string | null {
  if (PURE_MODIFIER_KEYS.has(e.key) || PURE_MODIFIER_CODES.has(e.code)) {
    return null;
  }

  // Prefer physical key code so macOS Option+KeyA resolves to "a" instead of "å".
  const code = e.code || "";
  if (code.startsWith("Key") && code.length === 4) {
    return code.slice(3).toLowerCase();
  }
  if (code.startsWith("Digit") && code.length === 6) {
    return code.slice(5);
  }
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) {
    return code.toLowerCase();
  }
  if (code in CODE_TO_KEY) {
    return CODE_TO_KEY[code];
  }

  const lower = (e.key || "").toLowerCase();
  if (!lower || lower === "unidentified" || lower === "dead") {
    return null;
  }
  if (lower in KEY_TO_CANONICAL) {
    return KEY_TO_CANONICAL[lower];
  }
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) {
    return lower;
  }
  if (lower.length === 1 && /^[a-z0-9\[\]\\;',./`]$/.test(lower)) {
    return lower;
  }
  return null;
}

function isFunctionKey(key: string): boolean {
  return /^f([1-9]|1[0-9]|2[0-4])$/.test(key);
}

export function formatShortcutDisplay(raw: string, isMac = IS_MAC): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const parts = trimmed
    .toLowerCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return "";

  let hasCtrl = false;
  let hasAlt = false;
  let hasShift = false;
  let hasCmd = false;
  let mainKey = "";

  for (const p of parts) {
    if (p === "ctrl" || p === "control") hasCtrl = true;
    else if (p === "alt" || p === "opt" || p === "option") hasAlt = true;
    else if (p === "shift") hasShift = true;
    else if (p === "cmd" || p === "command" || p === "meta" || p === "super" || p === "win") {
      hasCmd = true;
    } else if (p === "mod" || p === "cmdorctrl") {
      if (isMac) hasCmd = true;
      else hasCtrl = true;
    } else {
      mainKey = p;
    }
  }

  const keyDisplay = formatKeyToken(mainKey, isMac);

  if (isMac) {
    // Authentic Apple HIG modifier order: ⌃ ⌥ ⇧ ⌘ Key
    let out = "";
    if (hasCtrl) out += "⌃";
    if (hasAlt) out += "⌥";
    if (hasShift) out += "⇧";
    if (hasCmd) out += "⌘";
    out += keyDisplay;
    return out;
  }

  const tokens: string[] = [];
  if (hasCtrl) tokens.push("Ctrl");
  if (hasAlt) tokens.push("Alt");
  if (hasShift) tokens.push("Shift");
  if (hasCmd) tokens.push("Win");
  if (keyDisplay) tokens.push(keyDisplay);
  return tokens.join(" + ");
}

function formatKeyToken(key: string, isMac: boolean): string {
  if (!key) return "";
  switch (key) {
    case "space":
      return isMac ? "Space" : "Space";
    case "enter":
      return isMac ? "↩" : "Enter";
    case "tab":
      return isMac ? "⇥" : "Tab";
    case "backspace":
      return isMac ? "⌫" : "Backspace";
    case "delete":
      return isMac ? "⌦" : "Del";
    case "up":
      return "↑";
    case "down":
      return "↓";
    case "left":
      return "←";
    case "right":
      return "→";
    case "plus":
      return "=";
    case "minus":
      return "-";
    default:
      return key.toUpperCase();
  }
}

export interface NativeShortcutRecorderProps {
  value: string;
  placeholder?: string;
  accessibilityLabel?: string;
  onChange: (shortcut: string) => void;
}

/**
 * Shottr-style interactive shortcut recorder capsule:
 * Click to enter recording mode, press any modifier + key combination directly,
 * displays native macOS symbols (`⌃⌥⇧⌘`) with an inline `×` clear button.
 */
export function NativeShortcutRecorder(props: NativeShortcutRecorderProps) {
  const recording = signal(false);
  const warning = signal<string | null>(null);
  let pillRef: ViewRef | null = null;
  let warnTimer: ReturnType<typeof setTimeout> | null = null;

  function stopRecording() {
    if (recording()) {
      recording.set(false);
      isRecordingShortcut.set(false);
    }
  }

  function startRecording() {
    warning.set(null);
    recording.set(true);
    isRecordingShortcut.set(true);
    queueMicrotask(() => {
      try {
        pillRef?.focus();
      } catch {
        // Ignore in headless test environments
      }
    });
  }

  function flashWarning(msg: string) {
    warning.set(msg);
    if (warnTimer !== null) clearTimeout(warnTimer);
    warnTimer = setTimeout(() => {
      warning.set(null);
      warnTimer = null;
    }, 1800);
  }

  cleanup(() => {
    if (warnTimer !== null) {
      clearTimeout(warnTimer);
      warnTimer = null;
    }
    if (recording()) {
      isRecordingShortcut.set(false);
    }
  });

  function handleKeyDown(e: KeyEvent) {
    if (!recording() || e.repeat) return;

    const hasAnyMod = e.modifiers.control || e.modifiers.alt || e.modifiers.shift || e.modifiers.platform;

    if (e.key === "Escape" && !hasAnyMod) {
      stopRecording();
      return;
    }

    if ((e.key === "Backspace" || e.key === "Delete") && !hasAnyMod) {
      props.onChange("");
      stopRecording();
      return;
    }

    const mainKey = resolveMainKey(e);
    if (!mainKey) {
      return;
    }

    if (!hasAnyMod && !isFunctionKey(mainKey)) {
      flashWarning(IS_MAC ? "请搭配 ⌃ / ⌥ / ⇧ / ⌘ 组合键" : "请搭配 Ctrl / Alt / Shift 组合键");
      return;
    }

    const parts: string[] = [];
    if (e.modifiers.control) parts.push("ctrl");
    if (e.modifiers.alt) parts.push("alt");
    if (e.modifiers.shift) parts.push("shift");
    if (e.modifiers.platform) parts.push(IS_MAC ? "cmd" : "super");
    parts.push(mainKey);

    props.onChange(parts.join("+"));
    warning.set(null);
    stopRecording();
  }

  const displayValue = () => formatShortcutDisplay(props.value);
  const hasValue = () => displayValue().length > 0;

  return (
    <View style={{ alignItems: "flex-end", gap: 4 }}>
      <View
        ref={(node) => {
          pillRef = node;
        }}
        focusable
        captureKeys={recording() ? "all" : "none"}
        accessibilityLabel={props.accessibilityLabel ?? "录制快捷键"}
        onPress={() => {
          if (recording()) stopRecording();
          else startRecording();
        }}
        onBlur={stopRecording}
        onKeyDown={handleKeyDown}
        style={{
          height: 30,
          minWidth: 164,
          paddingLeft: 14,
          paddingRight: hasValue() && !recording() ? 8 : 14,
          borderRadius: 999,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          backgroundColor: recording()
            ? getPlatformPalette().dropActiveBg
            : token("card"),
          borderWidth: recording() ? 1.5 : 1,
          borderColor: recording() ? token("primary") : token("input"),
          cursor: "pointer",
        }}
        hoverStyle={{
          borderColor: recording() ? token("primary") : token("muted-foreground"),
        }}
      >
        <Text
          style={{
            flex: 1,
            textAlign: "center",
            fontSize: 12.5,
            fontWeight: recording() || hasValue() ? "500" : "400",
            letterSpacing: IS_MAC && hasValue() && !recording() ? 1.5 : 0.2,
            color: recording()
              ? token("primary")
              : hasValue()
                ? token("foreground")
                : token("muted-foreground"),
            userSelect: "none",
          }}
        >
          {recording()
            ? "请按下快捷键…"
            : hasValue()
              ? displayValue()
              : (props.placeholder ?? "录制快捷键")}
        </Text>

        <If when={hasValue() && !recording()}>
          <Button
            accessibilityLabel="清除快捷键"
            onPress={() => {
              props.onChange("");
              stopRecording();
            }}
            style={{
              width: 17,
              height: 17,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: getPlatformPalette().isDark
                ? "rgba(255, 255, 255, 0.16)"
                : "rgba(0, 0, 0, 0.22)",
              cursor: "pointer",
            }}
            hoverStyle={{
              backgroundColor: getPlatformPalette().isDark
                ? "rgba(255, 255, 255, 0.28)"
                : "rgba(0, 0, 0, 0.36)",
            }}
          >
            <NativeIcon name="close" size={9} color="#FFFFFF" />
          </Button>
        </If>
      </View>

      <If when={warning()}>
        {(msg) => (
          <Text style={{ fontSize: 11, color: token("destructive"), userSelect: "none" }}>
            {msg()}
          </Text>
        )}
      </If>
    </View>
  );
}
