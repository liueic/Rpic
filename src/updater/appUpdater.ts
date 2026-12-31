import { Notifications, openUrl, signal } from "nsh";
import {
  checkForUpdate,
  downloadUpdate,
  installAndRestart,
  installOnQuit,
  shellInfo,
  type AppUpdate,
} from "nsh/updater";

export type UpdatePhase =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "scheduled-on-quit"
  | "installing"
  | "error";

export interface UpdateState {
  phase: UpdatePhase;
  update: AppUpdate | null;
  receivedBytes: number;
  totalBytes: number | null;
  error: string | null;
  lastCheckedAt: number | null;
  /** True when running via `nsh run` (unpackaged dev run where NSH updater is inactive). */
  isDevBuild: boolean;
  shellVersion: string | null;
  shellBuild: number | null;
}

const STARTUP_CHECK_DELAY_MS = 3_000;
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours while resident in tray
const PROGRESS_THROTTLE_MS = 80;

function readShellMeta(): { isDevBuild: boolean; version: string | null; build: number | null } {
  try {
    const info = shellInfo();
    const version = info.version ?? null;
    const build = info.build ?? null;
    return {
      isDevBuild: version === null,
      version,
      build,
    };
  } catch {
    return { isDevBuild: true, version: null, build: null };
  }
}

const initialShell = readShellMeta();

export const updateState = signal<UpdateState>({
  phase: "idle",
  update: null,
  receivedBytes: 0,
  totalBytes: null,
  error: null,
  lastCheckedAt: null,
  isDevBuild: initialShell.isDevBuild,
  shellVersion: initialShell.version,
  shellBuild: initialShell.build,
});

let activeAbortController: AbortController | null = null;
let lastNotifiedVersion: string | null = null;

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string; message?: string };
  return (
    e.name === "AbortError" ||
    e.code === "ABORT_ERR" ||
    String(e.message ?? "").toLowerCase().includes("abort")
  );
}

function formatUpdaterError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error:\s*/i, "").trim() || "未知错误";
}

/** Returns 0..100 integer percentage when total bytes are known, or null for indeterminate. */
export function updateDownloadPercent(state: UpdateState): number | null {
  if (!state.totalBytes || state.totalBytes <= 0) return null;
  const pct = Math.round((state.receivedBytes / state.totalBytes) * 100);
  return Math.max(0, Math.min(100, pct));
}

/** True when the UI should surface an active update badge (sidebar pill / tray menu). */
export function hasActionableUpdate(state: UpdateState): boolean {
  return (
    state.update !== null &&
    (state.phase === "available" ||
      state.phase === "downloading" ||
      state.phase === "downloaded" ||
      state.phase === "scheduled-on-quit" ||
      state.phase === "installing")
  );
}

/** Checks GitHub Releases via NSH's signed manifest (`latest.json` + `latest.json.sig`). */
export async function checkForAppUpdate(options?: {
  quiet?: boolean;
  notify?: boolean;
}): Promise<AppUpdate | null> {
  const quiet = Boolean(options?.quiet);
  const notify = Boolean(options?.notify);
  const cur = updateState();

  // Never interrupt an active download, staged install, or already-running check
  if (
    cur.phase === "checking" ||
    cur.phase === "downloading" ||
    cur.phase === "downloaded" ||
    cur.phase === "scheduled-on-quit" ||
    cur.phase === "installing"
  ) {
    return cur.update;
  }

  const shell = readShellMeta();
  if (shell.isDevBuild) {
    if (!quiet) {
      updateState.set({
        ...cur,
        isDevBuild: true,
        shellVersion: null,
        shellBuild: null,
        phase: "up-to-date",
        error: null,
        lastCheckedAt: Date.now(),
      });
    }
    return null;
  }

  if (!quiet) {
    updateState.set({
      ...cur,
      isDevBuild: false,
      shellVersion: shell.version,
      shellBuild: shell.build,
      phase: "checking",
      error: null,
    });
  }

  try {
    const found = await checkForUpdate({ locale: "zh" });
    const now = Date.now();
    if (found) {
      updateState.set({
        ...updateState(),
        isDevBuild: false,
        shellVersion: shell.version,
        shellBuild: shell.build,
        phase: "available",
        update: found,
        receivedBytes: 0,
        totalBytes: null,
        error: null,
        lastCheckedAt: now,
      });

      if (notify && lastNotifiedVersion !== found.version) {
        lastNotifiedVersion = found.version;
        try {
          await Notifications.show({
            id: `rpic-update-${found.version}`,
            title: `Rpic 发现新版本 v${found.version}`,
            body: found.canInstall
              ? "点击侧栏提示或打开「设置 → 备份与关于」一键下载更新"
              : "新版本已发布，可前往下载页面获取安装包",
          });
        } catch {
          // Ignore gracefully when notification permission is unavailable
        }
      }
      return found;
    }

    updateState.set({
      ...updateState(),
      isDevBuild: false,
      shellVersion: shell.version,
      shellBuild: shell.build,
      phase: quiet && cur.phase === "idle" ? "idle" : "up-to-date",
      update: null,
      receivedBytes: 0,
      totalBytes: null,
      error: null,
      lastCheckedAt: now,
    });
    return null;
  } catch (err) {
    if (!quiet) {
      updateState.set({
        ...updateState(),
        phase: "error",
        error: `检查更新失败：${formatUpdaterError(err)}`,
        lastCheckedAt: Date.now(),
      });
    }
    return null;
  }
}

/** Downloads the detected update with live progress and HTTP Range resume support. */
export async function startUpdateDownload(): Promise<void> {
  const cur = updateState();
  const target = cur.update;
  if (!target) return;

  if (!target.canInstall) {
    try {
      await openUrl(target.url);
    } catch (err) {
      updateState.set({
        ...updateState(),
        phase: "error",
        error: `无法打开下载链接：${formatUpdaterError(err)}`,
      });
    }
    return;
  }

  if (cur.phase === "downloading" || cur.phase === "installing") return;

  const controller = new AbortController();
  activeAbortController = controller;

  updateState.set({
    ...cur,
    phase: "downloading",
    receivedBytes: 0,
    totalBytes: cur.totalBytes,
    error: null,
  });

  let lastEmit = 0;
  try {
    await downloadUpdate(
      (progress) => {
        const now = Date.now();
        const done =
          progress.total != null &&
          progress.total > 0 &&
          progress.received >= progress.total;
        if (done || now - lastEmit >= PROGRESS_THROTTLE_MS) {
          lastEmit = now;
          updateState.update((prev) => ({
            ...prev,
            phase: "downloading",
            receivedBytes: progress.received,
            totalBytes: progress.total ?? prev.totalBytes,
          }));
        }
      },
      { signal: controller.signal }
    );

    if (activeAbortController === controller) {
      activeAbortController = null;
    }

    updateState.update((prev) => ({
      ...prev,
      phase: "downloaded",
      receivedBytes: prev.totalBytes ?? prev.receivedBytes,
      error: null,
    }));
  } catch (err) {
    if (activeAbortController === controller) {
      activeAbortController = null;
    }
    if (isAbortError(err)) {
      updateState.update((prev) => ({
        ...prev,
        phase: prev.update ? "available" : "idle",
        receivedBytes: 0,
        error: null,
      }));
      return;
    }
    updateState.update((prev) => ({
      ...prev,
      phase: "error",
      error: `下载或校验更新失败：${formatUpdaterError(err)}`,
    }));
  }
}

/** Aborts an in-progress update download and deletes the partial temp file. */
export function cancelUpdateDownload(): void {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
}

/** Replaces the installed app bundle on disk with the verified download and restarts immediately. */
export async function applyUpdateNow(): Promise<void> {
  const cur = updateState();
  if (cur.phase !== "downloaded" && cur.phase !== "scheduled-on-quit") return;

  updateState.set({ ...cur, phase: "installing", error: null });
  try {
    await installAndRestart();
  } catch (err) {
    updateState.update((prev) => ({
      ...prev,
      phase: "downloaded",
      error: `重启安装失败：${formatUpdaterError(err)}`,
    }));
  }
}

/** Unpacks and verifies the update now so it swaps cleanly into place when the user next quits. */
export async function applyUpdateOnQuit(): Promise<void> {
  const cur = updateState();
  if (cur.phase !== "downloaded") return;

  try {
    await installOnQuit();
    updateState.update((prev) => ({
      ...prev,
      phase: "scheduled-on-quit",
      error: null,
    }));
  } catch (err) {
    updateState.update((prev) => ({
      ...prev,
      phase: "downloaded",
      error: `安排退出时更新失败：${formatUpdaterError(err)}`,
    }));
  }
}

/**
 * Starts startup (3s delay) + periodic (every 4h) quiet background update checks.
 * Returns a disposer suitable for NSH's `cleanup(...)`.
 */
export function startAutoUpdatePolling(getNotifyEnabled: () => boolean): () => void {
  let stopped = false;

  const startupTimer = setTimeout(() => {
    if (stopped) return;
    void checkForAppUpdate({ quiet: true, notify: getNotifyEnabled() });
  }, STARTUP_CHECK_DELAY_MS);

  const intervalTimer = setInterval(() => {
    if (stopped) return;
    void checkForAppUpdate({ quiet: true, notify: getNotifyEnabled() });
  }, PERIODIC_CHECK_INTERVAL_MS);

  return () => {
    stopped = true;
    clearTimeout(startupTimer);
    clearInterval(intervalTimer);
  };
}
