import { signal } from "nsh";

/**
 * Transient runtime shell state. Floating windows such as the MiniDrop uploader are
 * toggled at runtime without writing settings JSON to SQLite on every toggle.
 * Their initial value may be seeded once from persisted settings on startup.
 */
export const miniDropOpen = signal(false);
