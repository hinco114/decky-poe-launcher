import { describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../../shared/config";
import {
  getFrameGenerationMode,
  toggleFrameGenerationMode,
} from "../../shared/frame-generation";
import { createFrameGenerationEnvironment } from "../game/frame-generation";

vi.mock("electron", () => ({ app: { getPath: vi.fn() } }));

describe("frame generation engine selection", () => {
  it("preserves legacy selection and gives explicit off precedence", () => {
    expect(
      getFrameGenerationMode({ frameGenerationMode: "", lsfgEnabled: true }),
    ).toBe("lsfg");
    expect(
      getFrameGenerationMode({ frameGenerationMode: "off", lsfgEnabled: true }),
    ).toBe("off");
  });

  it("switches exclusively and toggles the selected engine off", () => {
    expect(toggleFrameGenerationMode("lsfg", "mako")).toBe("mako");
    expect(toggleFrameGenerationMode("mako", "lsfg")).toBe("lsfg");
    expect(toggleFrameGenerationMode("lsfg", "lsfg")).toBe("off");
    expect(toggleFrameGenerationMode("mako", "mako")).toBe("off");
  });

  it.each(["off", "lsfg", "mako"] as const)(
    "enables only %s despite inherited wrappers",
    (mode) => {
      const original = {
        ENABLE_MAKO: "1",
        ENABLE_LSFGVK: "1",
        DISABLE_LSFG_OLD: "1",
        MAKO_PROFILE: "other",
        MAKO_ANTI_LAG: "1",
        LSFGVK_ENV: "1",
        LSFGVK_PROFILE: "old",
        PATH: "preserved",
      };
      const env = createFrameGenerationEnvironment(original, {
        ...DEFAULT_CONFIG,
        frameGenerationMode: mode,
      });
      expect(env.ENABLE_LSFGVK).toBeUndefined();
      expect(env.DISABLE_LSFG_OLD).toBeUndefined();
      expect(env.PATH).toBe("preserved");
      expect(env.LSFGVK_ENV).toBeUndefined();
      expect(env.DISABLE_LSFGVK).toBe(mode === "lsfg" ? undefined : "1");
      expect(env.ENABLE_MAKO).toBeUndefined();
      expect(env.DISABLE_MAKO).toBe(mode === "mako" ? undefined : "1");
      expect(env.MAKO_ANTI_LAG).toBeUndefined();
      expect(env.MAKO_PROFILE).toBeUndefined();
      expect(env.LSFGVK_PROFILE).toBeUndefined();
      expect(env.VKD3D_SWAPCHAIN_LATENCY_FRAMES).toBeUndefined();
      expect(original.MAKO_PROFILE).toBe("other");
    },
  );

  it("preserves caller overrides without forcing MAKO Anti-Lag", () => {
    const env = createFrameGenerationEnvironment(
      {
        DXVK_CONFIG: "dxgi.maxFrameLatency = 2",
        VKD3D_SWAPCHAIN_LATENCY_FRAMES: "3",
      },
      { ...DEFAULT_CONFIG, frameGenerationMode: "mako" },
    );

    expect(env.DXVK_CONFIG).toBe("dxgi.maxFrameLatency = 2");
    expect(env.VKD3D_SWAPCHAIN_LATENCY_FRAMES).toBe("3");
  });
});
it("uses the unsigned shortcut ID when Steam exposes only a signed 32-bit app ID", () => {
  const config = { ...DEFAULT_CONFIG, frameGenerationMode: "lsfg" as const };
  for (const key of ["SteamAppId", "STEAM_COMPAT_APP_ID"]) {
    const env = createFrameGenerationEnvironment(
      { [key]: "-1565788822" },
      config,
    );
    expect(env.SteamAppId).toBe("2729178474");
  }
});
it.each(["-1", "4294967295"])("skips reserved app ID %s and falls back to the compatibility ID", (sentinel) => {
  const env = createFrameGenerationEnvironment(
    { SteamAppId: sentinel, STEAM_COMPAT_APP_ID: "-2147483648" },
    { ...DEFAULT_CONFIG, frameGenerationMode: "mako" },
  );
  expect(env.SteamAppId).toBe("2147483648");
});
it("skips a reserved shortcut GameID without dropping a valid AppID", () => {
  const env = createFrameGenerationEnvironment(
    { SteamGameId: String((0xffffffffn << 32n) | 0x02000000n), SteamAppId: "-2" },
    { ...DEFAULT_CONFIG, frameGenerationMode: "lsfg" },
  );
  expect(env.SteamAppId).toBe("4294967294");
});
