/** How the library screen shows the images: the thumbnail grid, or one large image with a strip. */
export type DisplayMode = "grid" | "image";

export const DISPLAY_MODES: readonly DisplayMode[] = ["grid", "image"];

export const DEFAULT_DISPLAY_MODE: DisplayMode = "grid";

// The mode the user chose last, for the run of the application only (never written to disk): a
// library screen that is opened again (a new session, say) starts in it.
let remembered: DisplayMode = DEFAULT_DISPLAY_MODE;

export function rememberedDisplayMode(): DisplayMode {
  return remembered;
}

export function rememberDisplayMode(mode: DisplayMode): void {
  remembered = mode;
}

/** Back to the default mode (tests, so that one does not leak into the next). */
export function forgetDisplayMode(): void {
  remembered = DEFAULT_DISPLAY_MODE;
}
