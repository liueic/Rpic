import { cleanup, effect, lifecycle, mount, Notifications, signal, type Signal } from "nsh";
import { Application, currentWindow, GlobalShortcut, Tray, Window, type WindowRef } from "nsh/desktop";
import {
  DEFAULT_SETTINGS,
  RpicApi,
  type AppSettings,
  type LinkFormat,
  type S3Profile,
  type TyporaServerStatus,
} from "./src/api/rpicApi";
import { AppShell, type NavTab } from "./src/shell/AppShell";
import { UploadPage, type UploadBatchSummary, type UploadTaskItem } from "./src/pages/UploadPage";
import { GalleryPage } from "./src/pages/GalleryPage";
import { StoragePage } from "./src/pages/StoragePage";
import { SettingsPage } from "./src/pages/SettingsPage";
import { usePlatformTheme } from "./src/theme/platformTheme";

const engineInfo = RpicApi.engineInfo();

function App(props: { settings: Signal<AppSettings> }) {
  usePlatformTheme();

  const win = currentWindow();
  const { settings } = props;
  const activeTab = signal<NavTab>("upload");
  const profiles = signal<S3Profile[]>([]);
  const activeProfileId = signal<string>("");
  const uploadTasks = signal<UploadTaskItem[]>([]);
  const galleryCount = signal<number>(0);
  const galleryRefreshToken = signal<number>(0);
  const typoraStatus = signal<TyporaServerStatus>(RpicApi.typoraServerStatus());

  let triggerPasteUpload: (() => Promise<void>) | null = null;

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

  async function loadInitialState() {
    await Promise.all([
      refreshProfiles(),
      refreshGalleryCount(),
      RpicApi.loadSettings()
        .then((s) => {
          const merged: AppSettings = {
            ...DEFAULT_SETTINGS,
            ...s,
            compress: { ...DEFAULT_SETTINGS.compress, ...s.compress },
          };
          settings.set(merged);
          return syncTypora(merged);
        })
        .catch((err) => console.error("Failed to load settings:", err)),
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

  function handleChangeLinkFormat(fmt: LinkFormat) {
    void handleUpdateSettings({ ...settings(), defaultLinkFormat: fmt });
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

  function invokeGlobalPasteUpload() {
    activeTab.set("upload");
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
        void refreshGalleryCount();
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
    Tray.set({
      tooltip: `Rpic — 轻量原生图床（已上传 ${count} 张）`,
      onClick: () => {
        win.show();
        win.focus();
      },
      menu: [
        {
          label: "打开 Rpic 主窗口",
          onSelect: () => {
            win.show();
            win.focus();
          },
        },
        {
          label: "粘贴剪贴板截图并上传",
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
      activeTab={activeTab}
      onSelectTab={(tab) => activeTab.set(tab)}
      itemCount={galleryCount}
    >
      {() => (
        <>
          <If when={activeTab() === "upload"}>
            <UploadPage
              profiles={profiles}
              activeProfileId={activeProfileId}
              onSelectProfileId={(id) => activeProfileId.set(id)}
              settings={settings}
              onChangeLinkFormat={handleChangeLinkFormat}
              tasks={uploadTasks}
              onSetTasks={(updater) => uploadTasks.update(updater)}
              onUploadComplete={handleUploadComplete}
              onNavigateStorage={() => activeTab.set("storage")}
              onNavigateSettings={() => activeTab.set("settings")}
              registerPasteHandler={(fn) => {
                triggerPasteUpload = fn;
              }}
            />
          </If>
          <If when={activeTab() === "gallery"}>
            <GalleryPage
              settings={settings}
              refreshToken={galleryRefreshToken}
              onCountChanged={refreshGalleryCount}
            />
          </If>
          <If when={activeTab() === "storage"}>
            <StoragePage profiles={profiles} onRefreshProfiles={refreshProfiles} />
          </If>
          <If when={activeTab() === "settings"}>
            <SettingsPage
              settings={settings}
              engineInfo={engineInfo}
              typoraStatus={typoraStatus}
              onUpdateSettings={handleUpdateSettings}
            />
          </If>
        </>
      )}
    </AppShell>
  );
}

function Root() {
  const settings = signal<AppSettings>(DEFAULT_SETTINGS);
  let mainWin: WindowRef | null = null;

  effect(() => {
    Application.setQuitMode(settings().closeToTray ? "explicit" : "platform");
  });

  return (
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
      {() => <App settings={settings} />}
    </Window>
  );
}

mount(() => <Root />);
