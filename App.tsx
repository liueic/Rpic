import { cleanup, effect, lifecycle, mount, Notifications, signal, type Signal } from "nsh";
import { Application, currentWindow, GlobalShortcut, Tray, Window, type WindowRef } from "nsh/desktop";
import {
  DEFAULT_SETTINGS,
  DEFAULT_WATERMARK_OPTIONS,
  RpicApi,
  type AppSettings,
  type LinkFormat,
  type S3Profile,
  type TyporaServerStatus,
} from "./src/api/rpicApi";
import { AppShell, type NavPage } from "./src/shell/AppShell";
import { MiniDropWindow } from "./src/shell/MiniDropWindow";
import { UploadPage, type UploadBatchSummary, type UploadTaskItem } from "./src/pages/UploadPage";
import { GalleryPage } from "./src/pages/GalleryPage";
import { CloudBrowserPage } from "./src/pages/CloudBrowserPage";
import { StoragePage } from "./src/pages/StoragePage";
import { SettingsPage } from "./src/pages/SettingsPage";
import { usePlatformTheme } from "./src/theme/platformTheme";

const engineInfo = RpicApi.engineInfo();

interface AppProps {
  settings: Signal<AppSettings>;
  profiles: Signal<S3Profile[]>;
  activeProfileId: Signal<string>;
  galleryCount: Signal<number>;
  galleryRefreshToken: Signal<number>;
  typoraStatus: Signal<TyporaServerStatus>;
  onRefreshProfiles: () => Promise<void>;
  onRefreshGalleryCount: () => Promise<void>;
  onGallerySynced: () => Promise<void>;
  onDataSynced: () => Promise<void>;
  onUpdateSettings: (next: AppSettings) => Promise<void>;
  onUploadComplete: (summary?: UploadBatchSummary) => Promise<void>;
  onToggleMiniDrop: () => void;
}

function App(props: AppProps) {
  usePlatformTheme();

  const win = currentWindow();
  const {
    settings,
    profiles,
    activeProfileId,
    galleryCount,
    galleryRefreshToken,
    typoraStatus,
  } = props;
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

  // Global hotkey registration for pasting & uploading screenshots from anywhere
  effect(() => {
    const shortcut = settings().globalShortcut.trim();
    if (!shortcut || shortcut.endsWith("+")) return;

    let active = true;
    let registered = false;

    try {
      void GlobalShortcut.register(shortcut, () => {
        if (!active) return;
        invokeGlobalPasteUpload();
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
      // Ignore synchronous keystroke validation error while user is typing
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

  // Native desktop System Tray integration
  effect(() => {
    const count = galleryCount();
    const miniDropOpen = Boolean(settings().showMiniDropWindow);
    Tray.set({
      tooltip: `Rpic — 轻量原生图床（已上传 ${count} 张）`,
      onClick: () => {
        win.show();
        win.focus();
      },
      menu: [
        {
          label: "打开主窗口",
          onSelect: () => {
            win.show();
            win.focus();
          },
        },
        {
          label: "悬浮上传窗",
          checked: miniDropOpen,
          onSelect: () => {
            props.onToggleMiniDrop();
          },
        },
        {
          label: "粘贴并上传剪贴板",
          onSelect: () => {
            win.show();
            win.focus();
            invokeGlobalPasteUpload();
          },
        },
        { type: "separator" },
        {
          label: "退出 Rpic",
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
      miniDropOpen={() => Boolean(settings().showMiniDropWindow)}
      onToggleMiniDrop={props.onToggleMiniDrop}
    >
      {() => (
        <>
          <If when={activePage() === "upload"}>
            <UploadPage
              profiles={profiles}
              activeProfileId={activeProfileId}
              onSelectProfileId={(id) => activeProfileId.set(id)}
              settings={settings}
              onChangeLinkFormat={handleChangeLinkFormat}
              tasks={uploadTasks}
              onSetTasks={(updater) => uploadTasks.update(updater)}
              onUploadComplete={props.onUploadComplete}
              onNavigateStorage={() => activePage.set("storage")}
              onNavigateSettings={() => activePage.set("settings")}
              registerPasteHandler={(fn) => {
                triggerPasteUpload = fn;
              }}
            />
          </If>
          <If when={activePage() === "gallery"}>
            <GalleryPage
              settings={settings}
              refreshToken={galleryRefreshToken}
              onCountChanged={props.onRefreshGalleryCount}
            />
          </If>
          <If when={activePage() === "cloud"}>
            <CloudBrowserPage
              profiles={profiles}
              activeProfileId={activeProfileId}
              onSelectProfileId={(id) => activeProfileId.set(id)}
              settings={settings}
              onGallerySynced={props.onGallerySynced}
              onNavigateStorage={() => activePage.set("storage")}
            />
          </If>
          <If when={activePage() === "storage"}>
            <StoragePage profiles={profiles} onRefreshProfiles={props.onRefreshProfiles} />
          </If>
          <If when={activePage() === "settings"}>
            <SettingsPage
              settings={settings}
              engineInfo={engineInfo}
              typoraStatus={typoraStatus}
              onUpdateSettings={props.onUpdateSettings}
              onDataSynced={props.onDataSynced}
            />
          </If>
        </>
      )}
    </AppShell>
  );
}

function Root() {
  const settings = signal<AppSettings>(DEFAULT_SETTINGS);
  const profiles = signal<S3Profile[]>([]);
  const activeProfileId = signal<string>("");
  const galleryCount = signal<number>(0);
  const galleryRefreshToken = signal<number>(0);
  const typoraStatus = signal<TyporaServerStatus>(RpicApi.typoraServerStatus());

  let mainWin: WindowRef | null = null;
  let didApplyStartupMinimize = false;
  let lastLaunchAtLogin: boolean | null = null;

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
    await Promise.all([
      refreshProfiles(),
      refreshGalleryCount(),
      loadSettingsState(true),
    ]);
  }

  void loadInitialState();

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
    const cur = settings();
    void handleUpdateSettings({
      ...cur,
      showMiniDropWindow: !Boolean(cur.showMiniDropWindow),
    });
  }

  function handleCloseMiniDrop() {
    const cur = settings();
    if (!cur.showMiniDropWindow) return;
    void handleUpdateSettings({
      ...cur,
      showMiniDropWindow: false,
    });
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

  return (
    <>
      <Window
        id="main"
        title="Rpic"
        backdrop="sidebar"
        titleBar={{ style: "hidden", height: 44, controls: "system" }}
        defaultSize={{ width: 1020, height: 680 }}
        minSize={{ width: 800, height: 540 }}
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
            typoraStatus={typoraStatus}
            onRefreshProfiles={refreshProfiles}
            onRefreshGalleryCount={refreshGalleryCount}
            onGallerySynced={handleGallerySynced}
            onDataSynced={handleDataSynced}
            onUpdateSettings={handleUpdateSettings}
            onUploadComplete={handleUploadComplete}
            onToggleMiniDrop={handleToggleMiniDrop}
          />
        )}
      </Window>
      <MiniDropWindow
        visible={() => Boolean(settings().showMiniDropWindow)}
        activeProfileId={activeProfileId}
        activeProfileName={activeProfileName}
        settings={settings}
        onUploaded={handleUploadComplete}
        onClose={handleCloseMiniDrop}
      />
    </>
  );
}

mount(() => <Root />);
