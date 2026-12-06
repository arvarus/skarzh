import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DISPLAY_MODE,
  DISPLAY_MODES,
  forgetDisplayMode,
  rememberDisplayMode,
  rememberedDisplayMode,
} from "./display-mode";

afterEach(forgetDisplayMode);

describe("the remembered display mode", () => {
  it("is the grid until a mode is chosen", () => {
    expect(DEFAULT_DISPLAY_MODE).toBe("grid");
    expect(rememberedDisplayMode()).toBe("grid");
  });

  it("keeps the last mode chosen, in memory, until it is forgotten", () => {
    rememberDisplayMode("image");
    expect(rememberedDisplayMode()).toBe("image");
    rememberDisplayMode("grid");
    expect(rememberedDisplayMode()).toBe("grid");
    rememberDisplayMode("image");
    forgetDisplayMode();
    expect(rememberedDisplayMode()).toBe("grid");
  });

  it("lists the two modes", () => {
    expect(DISPLAY_MODES).toEqual(["grid", "image"]);
  });
});
