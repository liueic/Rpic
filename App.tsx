import { cleanup, effect, lifecycle, mount, Notifications, platform, signal, View, type Signal } from "nsh";
import { Application, currentWindow, GlobalShortcut, Menu, Tray, Window, type WindowRef } from "nsh/desktop";
import {
  applyUpdateNow,
  checkForAppUpdate,
  hasActionableUpdate,
  startAutoUpdatePolling,
  updateDownloadPercent,
  updateState,
} from "./src/updater/appUpdater";
import {
  DEFAULT_SETTINGS,
  DEFAULT_WATERMARK_OPTIONS,
  defaultOcrShortcut,
  RpicApi,
  type AppSettings,
  type LinkFormat,
  type StorageProfile,
  type TyporaServerStatus,
} from "./src/api/rpicApi";
import { AppShell, type NavPage } from "./src/shell/AppShell";
import { initSidebarPrefs, sidebarHidden, toggleSidebarHidden } from "./src/shell/sidebarState";
import { miniDropOpen } from "./src/shell/shellState";
import { MiniDropWindow } from "./src/shell/MiniDropWindow";
import { CaptureOverlayWindow } from "./src/capture/CaptureOverlayWindow";
import { CapturePreviewWindowsHost } from "./src/capture/CapturePreviewWindow";
import { AnnotationEditorWindow } from "./src/capture/AnnotationEditorWindow";
import { PinWindowsHost } from "./src/capture/PinWindow";
import { PermissionGuideWindow } from "./src/capture/PermissionGuideWindow";
import {
  triggerClipboardEdit,
  triggerFullscreenCapture,
  triggerRepeatCapture,
  triggerScreenCapture,
} from "./src/capture/captureState";
import { isRecordingShortcut } from "./src/ui/NativeShortcutRecorder";
import { UploadPage, type UploadBatchSummary, type UploadTaskItem } from "./src/pages/UploadPage";
import { GalleryPage } from "./src/pages/GalleryPage";
import { CloudBrowserPage } from "./src/pages/CloudBrowserPage";
import { StoragePage } from "./src/pages/StoragePage";
import { SettingsPage, type SettingsCategory } from "./src/pages/SettingsPage";
import {
  appearancePreference,
  initAppearancePreference,
  isMacOS,
  setAppearancePreference,
  usePlatformTheme,
  windowBackdrop,
} from "./src/theme/platformTheme";

const engineInfo = RpicApi.engineInfo();

interface AppProps {
  settings: Signal<AppSettings>;
  profiles: Signal<StorageProfile[]>;
  activeProfileId: Signal<string>;
  galleryCount: Signal<number>;
  galleryRefreshToken: Signal<number>;
  onRefreshGalleryCount: () => Promise<void>;
  onGallerySynced: () => Promise<void>;
  onUpdateSettings: (next: AppSettings) => Promise<void>;
  onUploadComplete: (summary?: UploadBatchSummary) => Promise<void>;
  onToggleMiniDrop: () => void;
  onStartCapture: () => void;
  onStartOcrCapture: () => void;
  onStartFullscreenCapture: () => void;
  onStartRepeatCapture: () => void;
  onStartClipboardEdit: () => void;
  onOpenSettings: (initialCategory?: SettingsCategory) => void;
  onOpenStorageManager: (profileId?: string, create?: boolean) => void;
}

function App(props: AppProps) {
  usePlatformTheme();

  const win = currentWindow();
  const { settings, profiles, activeProfileId, galleryCount, galleryRefreshToken } = props;
  const activePage = signal<NavPage>("upload");
  const uploadTasks = signal<UploadTaskItem[]>([]);

  let triggerPasteUpload: (() => Promise<void>) | null = null;

  function handleChangeLinkFormat(fmt: LinkFormat) {
    void props.onUpdateSettings({ ...settings(), defaultLinkFormat: fmt });
  }

  function invokeGlobalPasteUpload() {
    activePage.set("upload");
    queueMicrotask(() => {
      if (triggerPasteUpload) {
        void triggerPasteUpload();
      }
    });
  }

  // Reopen app window when OS requests reopen (Dock click / second instance)
  cleanup(
    Application.on("reopen", () => {
      win.show();
      win.focus();
    })
  );

  // Typora auto-sync: refresh gallery count & grid whenever window returns to active
  let prevLifecycle = lifecycle();
  effect(() => {
    const state = lifecycle();
    const becameActive = state === "active" && prevLifecycle !== "active";
    prevLifecycle = state;
    if (becameActive) {
      queueMicrotask(() => {
        void props.onRefreshGalleryCount();
        galleryRefreshToken.update((n) => n + 1);
      });
    }
  });

  // Helper to bind a reactive global hotkey that automatically pauses while recording
  function useGlobalHotkey(getShortcut: () => string, onTrigger: () => void) {
    effect(() => {
      if (isRecordingShortcut()) return;
      const shortcut = getShortcut().trim();
      if (!shortcut || shortcut.endsWith("+")) return;

      let active = true;
      let registered = false;

      try {
        void GlobalShortcut.register(shortcut, () => {
          if (!active) return;
          onTrigger();
        })
          .then((ok) => {
            if (!active && ok) {
              try {
                GlobalShortcut.unregister(shortcut);
              } catch {
                // ignore cleanup error
              }
            } else {
              registered = ok;
            }
          })
          .catch(() => {
            // Ignore invalid keystroke or unavailable platform shortcut
          });
      } catch {
        // Ignore synchronous keystroke validation error
      }

      return () => {
        active = false;
        if (registered) {
          try {
            GlobalShortcut.unregister(shortcut);
          } catch {
            // ignore cleanup error
          }
        }
      };
    });
  }

  // Shottr-aligned global hotkey suite
  useGlobalHotkey(() => settings().globalShortcut, invokeGlobalPasteUpload);
  useGlobalHotkey(() => settings().captureShortcut ?? "alt+shift+a", props.onStartCapture);
  useGlobalHotkey(() => settings().ocrShortcut || defaultOcrShortcut(), props.onStartOcrCapture);
  useGlobalHotkey(() => settings().fullscreenShortcut ?? "", props.onStartFullscreenCapture);
  useGlobalHotkey(() => settings().repeatShortcut ?? "", props.onStartRepeatCapture);
  useGlobalHotkey(() => settings().clipboardEditShortcut ?? "", props.onStartClipboardEdit);

  // Native desktop System Tray integration
  effect(() => {
    const count = galleryCount();
    const miniDropVisible = miniDropOpen();
    const upd = updateState();
    const showUpdateItem = hasActionableUpdate(upd) && upd.update !== null;
    const updVer = upd.update?.version ?? "";
    const updPct = updateDownloadPercent(upd);

    const updateMenuEntry = showUpdateItem
      ? [
          {
            label:
              upd.phase === "downloaded"
                ? `立即重启并更新至 v${updVer}`
                : upd.phase === "scheduled-on-quit"
                  ? `退出时更新至 v${updVer}（立即重启）`
                  : upd.phase === "downloading"
                    ? `正在下载更新 v${updVer}${updPct !== null ? ` (${updPct}%)` : "…"}`
                    : `发现新版本 v${updVer}…`,
            symbol: platform.os === "macos" ? "arrow.down.circle" : undefined,
            onSelect: () => {
              if (upd.phase === "downloaded" || upd.phase === "scheduled-on-quit") {
                void applyUpdateNow();
              } else {
                win.show();
                win.focus();
                props.onOpenSettings("data");
              }
            },
          },
          { type: "separator" as const },
        ]
      : [];

    Tray.set({
      tooltip: showUpdateItem
        ? `Rpic — 发现新版本 v${updVer}（已上传 ${count} 张）`
        : `Rpic — 轻量原生图床（已上传 ${count} 张）`,
      onClick: () => {
        win.show();
        win.focus();
      },
      menu: [
        ...updateMenuEntry,
        {
          label: "区域截图",
          symbol: platform.os === "macos" ? "viewfinder" : undefined,
          onSelect: () => {
            props.onStartCapture();
          },
        },
        {
          label: "极速文字 / 二维码识别 (OCR)",
          symbol: platform.os === "macos" ? "text.viewfinder" : undefined,
          onSelect: () => {
            props.onStartOcrCapture();
          },
        },
        {
          label: "全屏截图",
          symbol: platform.os === "macos" ? "rectangle.inset.filled" : undefined,
          onSelect: () => {
            props.onStartFullscreenCapture();
          },
        },
        {
          label: "重复上次选区",
          symbol: platform.os === "macos" ? "arrow.clockwise" : undefined,
          onSelect: () => {
            props.onStartRepeatCapture();
          },
        },
        {
          label: "标注剪贴板图片",
          symbol: platform.os === "macos" ? "pencil.and.outline" : undefined,
          onSelect: () => {
            props.onStartClipboardEdit();
          },
        },
        { type: "separator" },
        {
          label: "打开主窗口",
          symbol: platform.os === "macos" ? "macwindow" : undefined,
          onSelect: () => {
            win.show();
            win.focus();
          },
        },
        {
          label: "悬浮上传窗",
          symbol: platform.os === "macos" ? "macwindow.on.rectangle" : undefined,
          checked: miniDropVisible,
          onSelect: () => {
            props.onToggleMiniDrop();
          },
        },
        {
          label: "粘贴并上传剪贴板",
          symbol: platform.os === "macos" ? "doc.on.clipboard" : undefined,
          onSelect: () => {
            win.show();
            win.focus();
            invokeGlobalPasteUpload();
          },
        },
        { type: "separator" },
        {
          label: "退出 Rpic",
          symbol: platform.os === "macos" ? "power" : undefined,
          onSelect: () => Application.quit(),
        },
      ],
    });
  });

  return (
    <AppShell
      activeTab={activePage}
      onSelectTab={(tab) => activePage.set(tab)}
      itemCount={galleryCount}
      miniDropOpen={miniDropOpen}
      onToggleMiniDrop={props.onToggleMiniDrop}
      onOpenSettings={props.onOpenSettings}
      profiles={profiles}
      activeProfileId={activeProfileId}
      onSelectProfileId={(id) => activeProfileId.set(id)}
      onOpenStorageManager={props.onOpenStorageManager}
    >
      {() => (
        <>
          {/* Pages stay mounted (hidden with display:none) so tab switches keep scroll,
              filters, selection and gallery paging instead of discarding them. */}
          <View
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: activePage() === "upload" ? "flex" : "none",
            }}
          >
            <UploadPage
              profiles={profiles}
              activeProfileId={activeProfileId}
              onSelectProfileId={(id) => activeProfileId.set(id)}
              settings={settings}
              active={() => activePage() === "upload"}
              onChangeLinkFormat={handleChangeLinkFormat}
              tasks={uploadTasks}
              onSetTasks={(updater) => uploadTasks.update(updater)}
              onUploadComplete={props.onUploadComplete}
              onNavigateStorage={() => props.onOpenStorageManager()}
              onNavigateSettings={() => props.onOpenSettings("compress")}
              onStartCapture={props.onStartCapture}
              registerPasteHandler={(fn) => {
                triggerPasteUpload = fn;
              }}
            />
          </View>
          <View
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: activePage() === "gallery" ? "flex" : "none",
            }}
          >
            <GalleryPage
              settings={settings}
              refreshToken={galleryRefreshToken}
              active={() => activePage() === "gallery"}
              onCountChanged={props.onRefreshGalleryCount}
            />
          </View>
          <View
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: activePage() === "cloud" ? "flex" : "none",
            }}
          >
            <CloudBrowserPage
              profiles={profiles}
              activeProfileId={activeProfileId}
              onSelectProfileId={(id) => activeProfileId.set(id)}
              settings={settings}
              active={() => activePage() === "cloud"}
              onGallerySynced={props.onGallerySynced}
              onNavigateStorage={() => props.onOpenStorageManager()}
            />
          </View>
        </>
      )}
    </AppShell>
  );
}

function Root() {
  const settings = signal<AppSettings>(DEFAULT_SETTINGS);
  const profiles = signal<StorageProfile[]>([]);
  const activeProfileId = signal<string>("");
  const galleryCount = signal<number>(0);
  const galleryRefreshToken = signal<number>(0);
  const typoraStatus = signal<TyporaServerStatus>(RpicApi.typoraServerStatus());

  let mainWin: WindowRef | null = null;
  let didApplyStartupMinimize = false;
  let lastLaunchAtLogin: boolean | null = null;
  let didSeedMiniDrop = false;

  const activeProfileName = () => {
    const list = profiles();
    if (list.length === 0) return "";
    const explicit = list.find((p) => p.id === activeProfileId());
    const resolved = explicit ?? list.find((p) => p.isDefault) ?? list[0];
    return resolved ? resolved.name : "";
  };

  async function refreshProfiles() {
    try {
      const list = await RpicApi.listProfiles();
      profiles.set(list);
      const cur = activeProfileId();
      if (!cur || !list.some((p) => p.id === cur)) {
        const def = list.find((p) => p.isDefault) ?? list[0];
        activeProfileId.set(def ? def.id : "");
      }
    } catch (err) {
      console.error("Failed to load profiles:", err);
    }
  }

  async function refreshGalleryCount() {
    try {
      const count = await RpicApi.galleryCount();
      galleryCount.set(count);
    } catch (err) {
      console.error("Failed to load gallery count:", err);
    }
  }

  async function syncTypora(s: AppSettings) {
    try {
      const st = await RpicApi.syncTyporaServer(s.typoraServerEnabled, s.typoraServerPort || 36677);
      typoraStatus.set(st);
    } catch (err) {
      console.error("Typora server sync failed:", err);
      typoraStatus.set(RpicApi.typoraServerStatus());
    }
  }

  async function loadSettingsState(isStartup = false) {
    try {
      const s = await RpicApi.loadSettings();
      const merged: AppSettings = {
        ...DEFAULT_SETTINGS,
        ...s,
        compress: {
          ...DEFAULT_SETTINGS.compress,
          ...s.compress,
          watermark: {
            ...DEFAULT_WATERMARK_OPTIONS,
            ...(s.compress?.watermark ?? {}),
          },
        },
      };
      settings.set(merged);
      if (!didSeedMiniDrop) {
        didSeedMiniDrop = true;
        if (merged.showMiniDropWindow) miniDropOpen.set(true);
      }
      await syncTypora(merged);

      if (isStartup && !didApplyStartupMinimize) {
        didApplyStartupMinimize = true;
        if (merged.startMinimizedToTray) {
          queueMicrotask(() => {
            try {
              const targetWin = mainWin ?? Window.get("main");
              targetWin?.hide();
            } catch {
              // Ignore in headless test or unsupported environments
            }
          });
        }
      }
    } catch (err) {
      console.error("Failed to load settings:", err);
    }
  }

  async function loadInitialState() {
    // Sweep orphaned >24h capture temp PNGs on startup in background
    void RpicApi.cleanupCaptureTempFiles(86400);
    await Promise.all([
      refreshProfiles(),
      refreshGalleryCount(),
      loadSettingsState(true),
    ]);
  }

  let stopUpdatePolling: (() => void) | null = null;
  cleanup(() => {
    stopUpdatePolling?.();
    stopUpdatePolling = null;
  });

  void loadInitialState().then(() => {
    stopUpdatePolling = startAutoUpdatePolling(() => settings().enableNotifications);
  });

  async function handleUpdateSettings(next: AppSettings) {
    const prev = settings();
    settings.set(next);
    try {
      await RpicApi.saveSettings(next);
      if (
        prev.typoraServerEnabled !== next.typoraServerEnabled ||
        prev.typoraServerPort !== next.typoraServerPort
      ) {
        await syncTypora(next);
      }
    } catch (err) {
      console.error("Failed to save settings:", err);
    }
  }

  async function handleGallerySynced() {
    await refreshGalleryCount();
    galleryRefreshToken.update((n) => n + 1);
  }

  async function handleDataSynced() {
    await Promise.all([
      refreshProfiles(),
      refreshGalleryCount(),
      loadSettingsState(false),
    ]);
    galleryRefreshToken.update((n) => n + 1);
  }

  async function handleUploadComplete(summary?: UploadBatchSummary) {
    await refreshGalleryCount();
    galleryRefreshToken.update((n) => n + 1);

    if (settings().enableNotifications && summary && summary.succeededCount > 0) {
      const dedupNote =
        summary.deduplicatedCount > 0 ? `（含 ${summary.deduplicatedCount} 张秒传复用）` : "";
      const copyNote = summary.autoCopied
        ? `，${summary.linkFormat.toUpperCase()} 外链已复制`
        : "";
      const title =
        summary.succeededCount === 1 && summary.firstItemName
          ? `上传成功：${summary.firstItemName}`
          : `已上传 ${summary.succeededCount}/${summary.totalCount} 张图片`;
      const body = `目标「${summary.profileName}」${dedupNote}${copyNote}`;
      try {
        await Notifications.show({
          id: `rpic-upload-${Date.now()}`,
          title,
          body,
        });
      } catch {
        // Ignore gracefully when notification permission or capability is unavailable
      }
    }
  }

  function handleToggleMiniDrop() {
    miniDropOpen.update((open) => !open);
  }

  function handleCloseMiniDrop() {
    miniDropOpen.set(false);
  }

  function handleStartCapture() {
    void triggerScreenCapture({
      enableNotifications: settings().enableNotifications,
      intent: "standard",
    });
  }

  function handleStartOcrCapture() {
    void triggerScreenCapture({
      enableNotifications: settings().enableNotifications,
      intent: "ocr",
    });
  }

  function handleStartFullscreenCapture() {
    void triggerFullscreenCapture({ enableNotifications: settings().enableNotifications });
  }

  function handleStartRepeatCapture() {
    void triggerRepeatCapture({ enableNotifications: settings().enableNotifications });
  }

  function handleStartClipboardEdit() {
    void triggerClipboardEdit({ enableNotifications: settings().enableNotifications });
  }

  effect(() => {
    Application.setQuitMode(settings().closeToTray ? "explicit" : "platform");
  });

  // Sync OS launch-at-login whenever the user toggles launchAtLogin
  effect(() => {
    const enabled = Boolean(settings().launchAtLogin);
    if (lastLaunchAtLogin === null) {
      lastLaunchAtLogin = enabled;
      return;
    }
    if (lastLaunchAtLogin === enabled) return;
    lastLaunchAtLogin = enabled;
    try {
      void Application.setLaunchAtLogin(enabled).catch(() => {
        // Ignore in headless test or unsupported environments
      });
    } catch {
      // Ignore synchronous error in unsupported environments
    }
  });

  const settingsOpen = signal(false);
  const settingsCategory = signal<SettingsCategory>("general");
  const storageWindowOpen = signal(false);
  const storageTargetId = signal<string>("");
  const storageCreateMode = signal(false);
  /** Bumped on every open request so the mounted StoragePage can react without remounting. */
  const storageRequestToken = signal(0);

  function openStorageManager(profileId?: string, create?: boolean) {
    storageTargetId.set(profileId ?? "");
    storageCreateMode.set(Boolean(create));
    storageRequestToken.update((n) => n + 1);
    const existing = Window.get("rpic-storage");
    if (existing) {
      existing.show();
      existing.focus();
      return;
    }
    storageWindowOpen.set(true);
  }

  function openSettingsWindow(initialCategory?: SettingsCategory) {
    if (initialCategory) settingsCategory.set(initialCategory);
    const existing = Window.get("rpic-settings");
    if (existing) {
      existing.show();
      existing.focus();
      return;
    }
    settingsOpen.set(true);
  }

  initAppearancePreference();
  initSidebarPrefs();

  // Native macOS menu bar: Appearance menu (Follow System / Light / Dark) and Settings... (⌘,)
  effect(() => {
    const pref = appearancePreference();
    const upd = updateState();
    const hasUpd = hasActionableUpdate(upd) && upd.update !== null;
    const menus = [
      {
        label: "文件",
        submenu: [
          {
            label: "区域截图",
            onSelect: handleStartCapture,
          },
          {
            label: "极速 OCR / 二维码识别",
            onSelect: handleStartOcrCapture,
          },
          {
            label: "全屏截图",
            onSelect: handleStartFullscreenCapture,
          },
          {
            label: "重复上次选区",
            onSelect: handleStartRepeatCapture,
          },
          {
            label: "标注剪贴板图片",
            onSelect: handleStartClipboardEdit,
          },
          { type: "separator" as const },
          {
            label: "打开主窗口",
            shortcut: "mod+0",
            onSelect: () => {
              const main = Window.get("main");
              main?.show();
              main?.focus();
            },
          },
          {
            label: "设置…",
            shortcut: "mod+,",
            onSelect: () => openSettingsWindow(),
          },
          {
            label: hasUpd ? `发现新版本 v${upd.update!.version}…` : "检查更新…",
            onSelect: () => {
              openSettingsWindow("data");
              if (!hasUpd) {
                void checkForAppUpdate({ quiet: false });
              }
            },
          },
        ],
      },
      {
        label: "显示",
        submenu: [
          {
            label: "跟随系统",
            checked: pref === "system",
            onSelect: () => setAppearancePreference("system"),
          },
          {
            label: "浅色",
            checked: pref === "light",
            onSelect: () => setAppearancePreference("light"),
          },
          {
            label: "深色",
            checked: pref === "dark",
            onSelect: () => setAppearancePreference("dark"),
          },
          { type: "separator" as const },
          {
            label: sidebarHidden() ? "显示侧栏" : "隐藏侧栏",
            shortcut: "ctrl+cmd+s",
            checked: !sidebarHidden(),
            onSelect: toggleSidebarHidden,
          },
          { type: "separator" as const },
          { role: "toggleFullScreen" as const },
        ],
      },
    ];
    Menu.setApplicationMenu(menus);
  });

  return (
    <>
      <Window
        id="main"
        title="Rpic"
        transparent={isMacOS}
        backdrop={windowBackdrop("main")}
        titleBar={{
          style: "hidden",
          height: platform.os === "macos" ? 28 : 44,
          controlsOffset: platform.os === "macos" ? { x: 16, y: 16 } : undefined,
          controls: "system",
        }}
        defaultSize={{ width: 980, height: 660 }}
        minSize={{ width: 760, height: 520 }}
        restoreBounds
        closeOnPress={!settings().closeToTray}
        ref={(w) => {
          mainWin = w;
        }}
        onClosePress={() => {
          if (settings().closeToTray) {
            (mainWin ?? Window.get("main"))?.hide();
          }
        }}
      >
        {() => (
          <App
            settings={settings}
            profiles={profiles}
            activeProfileId={activeProfileId}
            galleryCount={galleryCount}
            galleryRefreshToken={galleryRefreshToken}
            onRefreshGalleryCount={refreshGalleryCount}
            onGallerySynced={handleGallerySynced}
            onUpdateSettings={handleUpdateSettings}
            onUploadComplete={handleUploadComplete}
            onToggleMiniDrop={handleToggleMiniDrop}
            onStartCapture={handleStartCapture}
            onStartOcrCapture={handleStartOcrCapture}
            onStartFullscreenCapture={handleStartFullscreenCapture}
            onStartRepeatCapture={handleStartRepeatCapture}
            onStartClipboardEdit={handleStartClipboardEdit}
            onOpenSettings={openSettingsWindow}
            onOpenStorageManager={openStorageManager}
          />
        )}
      </Window>
      <If when={settingsOpen()}>
        <Window
          id="rpic-settings"
          title="设置"
          defaultSize={{ width: 780, height: 560 }}
          minSize={{ width: 680, height: 460 }}
          defaultPosition="center"
          transparent={isMacOS}
          backdrop={windowBackdrop("settings")}
          titleBar={{
            style: "hidden",
            height: 28,
            controlsOffset: platform.os === "macos" ? { x: 16, y: 16 } : undefined,
            controls: "system",
          }}
          closeOnPress
          onOpenChange={(e) => {
            if (!e.open) settingsOpen.set(false);
          }}
        >
          {() => {
            usePlatformTheme();
            return (
              <SettingsPage
                settings={settings}
                engineInfo={engineInfo}
                typoraStatus={typoraStatus}
                category={settingsCategory}
                onCategoryChange={(next) => settingsCategory.set(next)}
                onUpdateSettings={handleUpdateSettings}
                onDataSynced={handleDataSynced}
              />
            );
          }}
        </Window>
      </If>
      <If when={storageWindowOpen()}>
        <Window
          id="rpic-storage"
          title="图床配置"
          defaultSize={{ width: 720, height: 600 }}
          minSize={{ width: 620, height: 480 }}
          defaultPosition="center"
          transparent={isMacOS}
          backdrop={windowBackdrop("storage")}
          titleBar={{
            style: "hidden",
            height: 28,
            controlsOffset: platform.os === "macos" ? { x: 16, y: 16 } : undefined,
            controls: "system",
          }}
          closeOnPress
          onOpenChange={(e) => {
            if (!e.open) storageWindowOpen.set(false);
          }}
        >
          {() => {
            usePlatformTheme();
            return (
              <StoragePage
                profiles={profiles}
                onRefreshProfiles={refreshProfiles}
                initialProfileId={storageTargetId}
                initialCreate={storageCreateMode}
                requestToken={storageRequestToken}
              />
            );
          }}
        </Window>
      </If>
      <MiniDropWindow
        visible={miniDropOpen}
        activeProfileId={activeProfileId}
        activeProfileName={activeProfileName}
        settings={settings}
        onUploaded={handleUploadComplete}
        onClose={handleCloseMiniDrop}
      />
      <CaptureOverlayWindow
        activeProfileId={activeProfileId}
        activeProfileName={activeProfileName}
        settings={settings}
        onUploaded={handleUploadComplete}
      />
      <CapturePreviewWindowsHost
        activeProfileId={activeProfileId}
        activeProfileName={activeProfileName}
        settings={settings}
        onUploaded={handleUploadComplete}
      />
      <AnnotationEditorWindow
        activeProfileId={activeProfileId}
        activeProfileName={activeProfileName}
        settings={settings}
        onUploaded={handleUploadComplete}
      />
      <PinWindowsHost
        activeProfileId={activeProfileId}
        activeProfileName={activeProfileName}
        settings={settings}
        onUploaded={handleUploadComplete}
      />
      <PermissionGuideWindow enableNotifications={() => settings().enableNotifications} />
    </>
  );
}

mount(() => <Root />);
