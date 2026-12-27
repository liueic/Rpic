import { effect, mount, signal } from "nsh";
import { Application, currentWindow, Tray, Window } from "nsh/desktop";
import {
  DEFAULT_SETTINGS,
  RpicApi,
  type AppSettings,
  type LinkFormat,
  type S3Profile,
  type TyporaServerStatus,
} from "./src/api/rpicApi";
import { AppShell, type NavTab } from "./src/shell/AppShell";
import { UploadPage, type UploadTaskItem } from "./src/pages/UploadPage";
import { GalleryPage } from "./src/pages/GalleryPage";
import { StoragePage } from "./src/pages/StoragePage";
import { SettingsPage } from "./src/pages/SettingsPage";
import { usePlatformTheme } from "./src/theme/platformTheme";

const engineInfo = RpicApi.engineInfo();

function App() {
  usePlatformTheme();

  const win = currentWindow();
  const activeTab = signal<NavTab>("upload");
  const profiles = signal<S3Profile[]>([]);
  const activeProfileId = signal<string>("");
  const settings = signal<AppSettings>(DEFAULT_SETTINGS);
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
          settings.set(s);
          return syncTypora(s);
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

  async function handleUploadComplete() {
    await refreshGalleryCount();
    galleryRefreshToken.update((n) => n + 1);
  }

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
            activeTab.set("upload");
            win.show();
            win.focus();
            if (triggerPasteUpload) void triggerPasteUpload();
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

mount(() => (
  <Window
    id="main"
    title="Rpic"
    backdrop="sidebar"
    titleBar={{ style: "hidden", height: 44, controls: "system" }}
    defaultSize={{ width: 1020, height: 680 }}
    minSize={{ width: 800, height: 540 }}
    restoreBounds
  >
    {App}
  </Window>
));
