import { mount, signal } from "nsh";
import { DEFAULT_SETTINGS, type AppSettings } from "../../src/api/rpicApi";
import { AnnotationEditorWindow } from "../../src/capture/AnnotationEditorWindow";
import { activeEditor } from "../../src/capture/captureState";

// Pre-mount a representative editor session so tests can exercise the real toolbar layout
// without needing macOS Screen Recording permission.
activeEditor.set({
  id: "test-editor-session",
  path: "test-assets/01-photo-sdr.png",
  fileUri: new URL("../../test-assets/01-photo-sdr.png", import.meta.url).href,
  pixelWidth: 1200,
  pixelHeight: 800,
  logicalWidth: 400,
  logicalHeight: 300,
  originX: 0,
  originY: 0,
});

const settings = signal<AppSettings>(DEFAULT_SETTINGS);

mount(() => (
  <AnnotationEditorWindow
    activeProfileId={() => "profile-1"}
    activeProfileName={() => "Test"}
    settings={settings}
    onUploaded={async () => {}}
  />
));
