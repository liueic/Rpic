import { signal, Storage } from "nsh";

export const SIDEBAR_DEFAULT_WIDTH = 232;
export const SIDEBAR_MIN_WIDTH = 196;
export const SIDEBAR_MAX_WIDTH = 320;

export const sidebarWidth = signal(SIDEBAR_DEFAULT_WIDTH);
export const sidebarHidden = signal(false);
let loaded = false;

function clampWidth(w: number): number {
  return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, w)));
}

export function setSidebarWidth(w: number, persist = true): void {
  const next = clampWidth(w);
  sidebarWidth.set(next);
  if (persist) void Storage.setItem("rpic.sidebarWidth", String(next)).catch(() => {});
}

export function toggleSidebarHidden(): void {
  const next = !sidebarHidden();
  sidebarHidden.set(next);
  void Storage.setItem("rpic.sidebarHidden", next ? "1" : "0").catch(() => {});
}

export function initSidebarPrefs(): void {
  if (loaded) return;
  loaded = true;
  void Promise.all([
    Storage.getItem("rpic.sidebarWidth"),
    Storage.getItem("rpic.sidebarHidden"),
  ]).then(([w, h]) => {
    const parsed = w ? Number.parseInt(w, 10) : NaN;
    if (Number.isFinite(parsed)) sidebarWidth.set(clampWidth(parsed));
    if (h === "1" || h === "0") sidebarHidden.set(h === "1");
  }).catch(() => {});
}
