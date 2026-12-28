// @vitest-environment node
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { windowsBinaryFixture } from "./windows-binary-fixture";
import { inspectRemoval } from "../game/removal-files";

import type { ActiveGame, GameInstallPathDiagnostics, ServiceChannel } from "../../shared/types";

// Model a mapped drive without needing a Steam installation or junction rights.
const aliases = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, realpath: (dir: string) => aliases.get(dir) ?? actual.realpath(dir) };
});

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "poe-identity-"));
});
afterEach(async () => {
  aliases.clear();
  await fs.rm(root, { recursive: true, force: true });
});

async function install(gameId: ActiveGame = "POE2", serviceId: ServiceChannel = "Kakao Games") {
  const folder = join(root, gameId);
  const executableName = serviceId === "GGG" ? "PathOfExile.exe" : "PathOfExile_KG.exe";
  await fs.mkdir(folder);
  await fs.writeFile(join(folder, executableName), windowsBinaryFixture());
  await fs.writeFile(join(folder, "Content.ggpk"), "game");
  const selected: GameInstallPathDiagnostics = {
    serviceId, gameId, executableName,
    config: { source: "config", state: "found", path: folder, verification: "valid" },
    registry: { source: "registry", state: "key-missing", path: null, verification: "not-checked",
      registryPath: "", registryValueName: "" },
    hasPathConflict: false, isPathConflictAcknowledged: false, recommendedSource: null,
  };
  return { folder, selected, inspect: () => inspectRemoval(selected, [selected]) };
}

it.each(["PathOfExile.exe", "PATHOFEXILE_x64.EXE"])(
  "limits a mixed Kakao install to its own clients and launcher when %s is present", async generic => {
    const { folder, inspect } = await install();
    await fs.mkdir(join(folder, "D3D12"));
    await fs.writeFile(join(folder, "D3D12", "D3D12Core.dll"), "shared");
    await fs.writeFile(join(folder, "nvngx_dlss.dll"), "user replacement");
    await fs.writeFile(join(folder, "Content.ggpk.tmp"), "shared");
    await fs.writeFile(join(folder, "POE2_Launcher.exe"), windowsBinaryFixture());
    const original = await inspect();
    await fs.writeFile(join(folder, generic), windowsBinaryFixture());
    const mixed = await inspect();
    expect(mixed.fingerprint).not.toBe(original.fingerprint);
    expect(mixed.sharedPayloadKept).toBe(true);
    expect(mixed.dx).toBeUndefined();
    expect(mixed.files.map(f => basename(f.file)).sort()).toEqual(["POE2_Launcher.exe", "PathOfExile_KG.exe"]);
  },
);

it.each(["Kakao Games", "GGG"] as const)("preserves unverified tools and DLLs in standalone %s", async service => {
  const { folder, inspect, selected } = await install("POE1", service);
  for (const file of ["nvngx_dlss.dll", "fmod.dll", "sl.common.dll", "Client.exe", "PackCheck.exe"])
    await fs.writeFile(join(folder, file), windowsBinaryFixture());
  const plan = await inspect();
  expect(plan.sharedPayloadKept).toBe(false);
  expect(plan.files.map(f => basename(f.file)).sort()).toEqual(["Content.ggpk", selected.executableName]);
});

it.each(["config", "registry", "real"] as const)("rejects a Steam path visible only in %s", async source => {
  const { selected, folder, inspect } = await install();
  const steam = join(root, "SteamApps", "COMMON", "POE2");
  if (source === "real") aliases.set(folder, steam);
  else {
    Object.assign(selected.registry, { path: folder, state: "found", verification: "valid" });
    selected[source].path = steam;
    aliases.set(steam, folder);
  }
  await expect(inspect()).rejects.toThrow("Steam");
});

it("rechecks the physical directory even if diagnostics previously found an alias", async () => {
  const { selected, inspect } = await install();
  const other = join(root, "moved", "POE2");
  await fs.mkdir(other, { recursive: true });
  Object.assign(selected.registry, { path: other, state: "found", verification: "valid" });
  await expect(inspect()).rejects.toThrow("변경");
});

it.each([
  ["POE1", "Kakao Games"], ["POE1", "GGG"], ["POE2", "GGG"],
] as const)("blocks Kakao POE2 FSR traces for %s on %s", async (game, service) => {
  const { folder, inspect } = await install(game, service);
  await fs.writeFile(join(folder, ".POE-FSR-Lite.json"), JSON.stringify({ phase: "enabled", originalFiles: {} }));
  await expect(inspect()).rejects.toThrow("FSR Lite");
});

it("keeps FSR originals out of a Kakao POE2 plan", async () => {
  const { folder, inspect } = await install();
  await fs.writeFile(join(folder, ".poe-fsr-lite.json"), JSON.stringify({ originalFiles: {} }));
  await fs.mkdir(join(folder, "POE-FSR-Lite"));
  expect((await inspect()).files.map(f => basename(f.file)).sort()).toEqual(["Content.ggpk", "PathOfExile_KG.exe"]);
});
