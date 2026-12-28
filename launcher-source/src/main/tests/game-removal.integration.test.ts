// @vitest-environment node
import { writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { windowsBinaryFixture } from "./windows-binary-fixture";
import { GameRemoval } from "../game/GameRemoval";
import { isGameSetupActive, withInstallPathChange } from "../game/GameSetupInstaller";
import { deleteInspectedFiles, inspectRemoval } from "../game/removal-files";
import { REMOVAL_STAGE } from "../game/removal-state";

import type { ActiveGame, GameInstallPathDiagnostics, ServiceChannel } from "../../shared/types";
import type { AppContext } from "../events/types";

const mocks = vi.hoisted(() => ({
  diagnose: vi.fn(), clearPaths: vi.fn(), running: vi.fn(), statuses: vi.fn(),
  reconcile: vi.fn(), scan: vi.fn(), busy: vi.fn(),
  refuse: vi.fn(), refuseLink: vi.fn(), save: vi.fn(), afterUnlink: vi.fn(), refuseArchive: vi.fn(),
  beforeRmdir: vi.fn(), afterRmdir: vi.fn(),
}));
vi.mock("node:fs/promises", async importOriginal => {
  const real = await importOriginal<typeof fs>();
  return {
    ...real,
    rmdir: async (folder: string) => {
      await mocks.beforeRmdir(folder);
      await real.rmdir(folder);
      await mocks.afterRmdir(folder);
    },
    link: async (src: string, dest: string) => {
      if (mocks.refuseLink(src, dest)) throw new Error("link unavailable");
      await real.link(src, dest);
    },
    unlink: async (file: string) => {
      if (mocks.refuse(file)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      await real.unlink(file);
      await mocks.afterUnlink(file);
    },
    rename: async (src: string, dest: string) => {
      if (mocks.refuseArchive(src)) throw new Error("archive unavailable");
      await real.rename(src, dest);
    },
  };
});
vi.mock("electron", () => ({ app: {} }));
vi.mock("../utils/logger", () => ({ logger: {} }));
vi.mock("../utils/config-utils", () => ({ setConfigWithEvent: mocks.save }));
vi.mock("../context-provider", () => ({ ContextProvider: { get: () => context } }));
vi.mock("../game/failure-report", () => ({}));
vi.mock("../utils/registry", () => ({
  getGameInstallPathDiagnostics: mocks.diagnose, clearRemovedGamePaths: mocks.clearPaths,
}));
vi.mock("../utils/process", () => ({ getProcessesInfo: mocks.running }));
vi.mock("../state/GameStatusStore", () => ({
  getAllGameStatuses: mocks.statuses,
  isLaunchBlockingStatus: (status: string) => status === "running",
}));
vi.mock("../utils/steamdeck-scan", () => ({ clearSteamDeckScanCache: mocks.scan }));
vi.mock("../game/GameInstallStatusReconciler", () => ({
  GAME_INSTALL_STATUS_CONTEXTS: ["Kakao Games", "GGG"].flatMap(serviceId =>
    ["POE1", "POE2"].map(gameId => ({ serviceId, gameId }))),
  reconcileGameInstallStatus: mocks.reconcile,
}));

const kakao = "Kakao Games";
const client = "PathOfExile_KG.exe";
const pack = "Content.ggpk";
const context = { getConfig: () => ({ patchReservations: [] }) } as unknown as AppContext;
const owner = 42;
let root: string;
let one: string;
let two: string;
let removal: GameRemoval;
let installations: GameInstallPathDiagnostics[];

function registration(serviceId: ServiceChannel, gameId: ActiveGame, folder: string | null): GameInstallPathDiagnostics {
  return {
    serviceId, gameId, executableName: client,
    config: { source: "config", state: folder ? "found" : "empty", path: folder,
      verification: folder ? "valid" : "not-checked" },
    registry: { source: "registry", state: "key-missing", path: null, verification: "not-checked",
      registryPath: "", registryValueName: "" },
    hasPathConflict: false, isPathConflictAcknowledged: false, recommendedSource: null,
  };
}

async function install(folder: string, exe = client) {
  await fs.mkdir(join(folder, "D3D12"), { recursive: true });
  await fs.writeFile(join(folder, "D3D12", "D3D12Core.dll"), "abc");
  await fs.writeFile(join(folder, exe), windowsBinaryFixture());
  await fs.writeFile(join(folder, pack), "data");
}

beforeEach(async () => {
  vi.resetAllMocks();
  root = await fs.mkdtemp(join(tmpdir(), "poe-removal-"));
  one = join(root, "Path of Exile");
  two = join(root, "Path of Exile2");
  await install(one);
  await install(two);
  installations = [registration(kakao, "POE1", one), registration(kakao, "POE2", two)];
  mocks.diagnose.mockImplementation(async (service, title) =>
    installations.find(d => d.serviceId === service && d.gameId === title) ?? registration(service, title, null));
  mocks.clearPaths.mockResolvedValue(true);
  mocks.running.mockResolvedValue([]);
  mocks.statuses.mockReturnValue([]);
  mocks.reconcile.mockResolvedValue(undefined);
  removal = new GameRemoval(mocks.busy);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function review(game: ActiveGame = "POE2", service: ServiceChannel = kakao) {
  const preview = await removal.preview(service, game, owner);
  if (!preview.ok) throw new Error(preview.error);
  return preview;
}

it.each(["POE1", "POE2"] as const)("removes only %s, preserving its sibling and common starter", async game => {
  const [folder, other] = game === "POE1" ? [one, two] : [two, one];
  const starter = join(root, "KakaogamesStarter.exe");
  await fs.writeFile(starter, "shared");
  const preview = await review(game);
  expect(preview).toMatchObject({ path: folder, sizeBytes: 1031, fileCount: 3 });
  expect(await fs.readFile(join(folder, pack), "utf8")).toBe("data");
  expect(mocks.clearPaths).not.toHaveBeenCalled();
  expect(await removal.remove(context, kakao, game, owner, preview.token)).toEqual({ ok: true });
  expect(await fs.readdir(root)).not.toContain(game === "POE1" ? "Path of Exile" : "Path of Exile2");
  expect(await fs.readFile(starter, "utf8")).toBe("shared");
  expect(await fs.readFile(join(other, pack), "utf8")).toBe("data");
  expect(await fs.readFile(join(other, client))).toEqual(windowsBinaryFixture());
  expect(mocks.clearPaths).toHaveBeenCalledExactlyOnceWith(kakao, game, expect.objectContaining({ gameId: game }), expect.any(Function));
  expect(mocks.scan).toHaveBeenCalled();
  expect(mocks.reconcile).toHaveBeenCalledWith(context, kakao, game, { reason: "game-removal" });
  expect(isGameSetupActive()).toBe(false);
});

it("handles registry-only GGG installations and leaves unknown files and FSR backups in place", async () => {
  const folder = join(root, "GGG", "POE2");
  await install(folder, "PathOfExile_x64.exe");
  const d = registration("GGG", "POE2", null);
  Object.assign(d.registry, { path: folder, state: "found", verification: "valid" });
  installations.push(d);
  const keep = ["notes.txt", "dxgi.dll", ".poe-fsr-lite.json", "D3D12/notes.txt"];
  for (const name of keep) await fs.writeFile(join(folder, name), "keep");
  const preview = await review("POE2", "GGG");
  expect(preview.fileCount).toBe(3);
  expect(await removal.remove(context, "GGG", "POE2", owner, preview.token))
    .toMatchObject({ ok: true, folderKept: true, warning: undefined });
  for (const name of keep) expect(await fs.readFile(join(folder, name), "utf8")).toBe("keep");
  expect(await fs.readdir(folder)).not.toContain(pack);
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
});

it.each(["game", "owner", "stale", "expired", "files", "folder", "busy", "process", "process check"] as const)(
  "consumes invalid confirmation without modifying files (%s)", async reason => {
    const preview = await review();
    if (reason === "busy") mocks.busy.mockReturnValue(true);
    if (reason === "stale") await review("POE1");
    if (reason === "expired") vi.spyOn(performance, "now").mockReturnValue(performance.now() + 121000);
    if (reason === "files") await fs.writeFile(join(two, pack), "updated");
    if (reason === "folder") {
      await fs.rename(two, join(root, "old"));
      await install(two);
    }
    if (reason === "process") mocks.running.mockResolvedValue([{ name: client }]);
    if (reason === "process check") mocks.running.mockImplementation(async (_names, _known, failure) => failure);
    const result = await removal.remove(context, kakao, reason === "game" ? "POE1" : "POE2",
      reason === "owner" ? 77 : owner, preview.token);
    expect(result.ok).toBe(false);
    expect((await removal.remove(context, kakao, "POE2", owner, preview.token)).ok).toBe(false);
    expect(await fs.readdir(two)).toEqual(expect.arrayContaining([client, pack]));
    expect(await fs.readdir(one)).toEqual(expect.arrayContaining([client, pack]));
    expect(mocks.clearPaths).not.toHaveBeenCalled();
    expect(isGameSetupActive()).toBe(false);
  },
);

it.each(["root", "ambiguous", "wrong title", "conflict", "other channel", "nested", "moved",
  "linked", "linked subfolder", "hard link", "bad client", "other launcher", "registry unavailable"] as const)(
  "refuses unsafe installation (%s)", async reason => {
    const selected = installations[1];
    if (reason === "root") selected.config.path = parse(root).root;
    if (reason === "ambiguous") { await install(root); selected.config.path = root; }
    if (reason === "wrong title") { selected.config.path = one; installations.shift(); }
    if (reason === "conflict") selected.hasPathConflict = true;
    if (reason === "other channel") installations.push(registration("GGG", "POE1", two));
    if (reason === "nested") installations[0].config.path = join(two, "POE1");
    if (reason === "moved") installations[0].config.path = root;
    if (reason === "linked") {
      const alias = join(root, "POE2");
      await fs.symlink(two, alias, "junction");
      selected.config.path = alias;
    }
    if (reason === "linked subfolder") {
      await fs.rename(join(two, "D3D12"), join(two, "old"));
      await fs.symlink(join(one, "D3D12"), join(two, "D3D12"), "junction");
    }
    if (reason === "hard link") await fs.link(join(two, pack), join(root, "other"));
    if (reason === "bad client") await fs.writeFile(join(two, client), "wrong");
    if (reason === "other launcher") await fs.writeFile(join(two, "POE_Launcher.exe"), "other");
    if (reason === "registry unavailable") installations[0].registry.state = "read-failed";
    expect((await removal.preview(kakao, "POE2", owner)).ok).toBe(false);
    expect(mocks.clearPaths).not.toHaveBeenCalled();
    expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
  },
);

it("protects a renamed game and other services using the recorded patch owner", async () => {
  const dir = join(two, ".patch_backups");
  await fs.mkdir(dir);
  const file = join(dir, "backup-info.json");
  const backup = (gameId: ActiveGame, serviceId: ServiceChannel) =>
    fs.writeFile(file, JSON.stringify({ gameId, serviceId, files: [] }));
  await backup("POE1", kakao);
  expect((await removal.preview(kakao, "POE2", owner)).ok).toBe(false);
  await backup("POE2", kakao);
  const { token } = await review();
  await backup("POE2", "GGG");
  expect((await removal.remove(context, kakao, "POE2", owner, token)).ok).toBe(false);
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
  expect(mocks.clearPaths).not.toHaveBeenCalled();
});

it.each(["preview", "expired"])("refreshes the home status when the client moves during %s", async stage => {
  const preview = stage === "expired" ? await review() : undefined;
  await fs.rename(join(two, client), join(two, "moved.exe"));
  if (preview) vi.spyOn(performance, "now").mockReturnValue(performance.now() + 121000);
  const result = preview
    ? await removal.remove(context, kakao, "POE2", owner, preview.token)
    : await removal.preview(kakao, "POE2", owner);
  expect(result.ok).toBe(false);
  expect(mocks.reconcile).toHaveBeenCalledExactlyOnceWith(context, kakao, "POE2", expect.anything());
  expect(mocks.clearPaths).not.toHaveBeenCalled();
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
});

it("defers Steam library uninstall to Steam even if a standalone client was added", async () => {
  const folder = join(root, "SteamApps", "common", "Path of Exile 2");
  await install(folder);
  installations[1].config.path = folder;
  expect(await removal.preview(kakao, "POE2", owner)).toMatchObject({
    ok: false, error: expect.stringContaining("Steam"),
  });
});

it("respects the setup lock and stopping state and consumes one of two simultaneous clicks", async () => {
  await withInstallPathChange(() => false, async () => {
    expect((await removal.preview(kakao, "POE1", owner)).ok).toBe(false);
  });
  mocks.statuses.mockReturnValueOnce([{ status: "stopping" }]);
  expect((await removal.preview(kakao, "POE1", owner)).ok).toBe(false);
  expect(mocks.diagnose).not.toHaveBeenCalled();
  const { token } = await review();
  mocks.running.mockImplementation(async () => {
    expect(isGameSetupActive()).toBe(true);
    return [];
  });
  const commit = () => removal.remove(context, kakao, "POE2", owner, token);
  expect((await Promise.all([commit(), commit()])).map(r => r.ok)).toEqual([true, false]);
  expect(mocks.clearPaths).toHaveBeenCalledTimes(1);
});

it("does not follow a folder replacement after inspecting the file list", async () => {
  const plan = await inspectRemoval(installations[1], installations);
  await fs.rename(two, join(root, "old"));
  await fs.symlink(one, two, "junction");
  await expect(deleteInspectedFiles(plan, {
    validate: vi.fn(), validateRegistration: vi.fn(), checkIdle: vi.fn(), commit: vi.fn(),
  })).rejects.toThrow();
  expect(await fs.readFile(join(one, pack), "utf8")).toBe("data");
});

it("rechecks a launch event arriving during the final process scan", async () => {
  const first = await review();
  mocks.running.mockImplementationOnce(async () => {
    mocks.statuses.mockReturnValue([{ status: "running" }]);
    return [];
  });
  expect((await removal.remove(context, kakao, "POE2", owner, first.token)).ok).toBe(false);
  expect(mocks.clearPaths).not.toHaveBeenCalled();
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
});

it("invalidates all files if any target changed during the process check", async () => {
  const first = await review();
  mocks.running.mockImplementationOnce(async () => {
    await fs.writeFile(join(two, "D3D12", "D3D12Core.dll"), "modified");
    return [];
  });
  expect((await removal.remove(context, kakao, "POE2", owner, first.token)).ok).toBe(false);
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
  expect(mocks.clearPaths).not.toHaveBeenCalled();
});

it("keeps the client and registration on partial I/O failure and allows another attempt", async () => {
  const first = await review();
  mocks.refuse.mockReturnValueOnce(false).mockReturnValueOnce(true);
  expect(await removal.remove(context, kakao, "POE2", owner, first.token))
    .toMatchObject({ ok: false, error: expect.stringContaining("일부") });
  expect(mocks.clearPaths).not.toHaveBeenCalled();
  expect(mocks.reconcile).toHaveBeenCalledOnce();
  expect(await fs.readFile(join(two, client))).toEqual(windowsBinaryFixture());
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
  expect(await fs.readFile(join(two, "D3D12", "D3D12Core.dll"), "utf8")).toBe("abc");
  expect((await fs.readdir(two)).some(name => name.startsWith(".poe-remove-"))).toBe(false);
  const next = await review();
  mocks.clearPaths.mockResolvedValue(false);
  expect(await removal.remove(context, kakao, "POE2", owner, next.token))
    .toMatchObject({ ok: true, warning: expect.stringContaining("경로") });
});

it.each(["POE1", "POE2"] as const)("reads %s registrations after process enumeration", async title => {
  const { token } = await review();
  mocks.running.mockImplementationOnce(async () => {
    const entry = installations.find(d => d.gameId === title)!;
    Object.assign(entry.registry, { path: title === "POE1" ? two : one, state: "found", verification: "valid" });
    return [];
  });
  expect((await removal.remove(context, kakao, "POE2", owner, token)).ok).toBe(false);
  expect(mocks.refuse).not.toHaveBeenCalled();
  expect(mocks.clearPaths).not.toHaveBeenCalled();
  expect(mocks.reconcile).toHaveBeenCalledOnce();
});

it("does not take the install lock during preview, or allow a concurrent confirmation", async () => {
  mocks.running.mockImplementationOnce(async () => {
    expect(isGameSetupActive()).toBe(false);
    expect(removal.committing).toBe(false);
    expect((await removal.preview(kakao, "POE1", owner)).ok).toBe(false);
    return [];
  });
  const { token } = await review();
  const result = removal.remove(context, kakao, "POE2", owner, token);
  expect(removal.committing).toBe(true);
  expect((await result).ok).toBe(true);
  expect(removal.committing).toBe(false);
  // Preview, confirm, prepared links, and final pre-commit check only.
  expect(mocks.running).toHaveBeenCalledTimes(4);
});

it.each(["client", "pack", "D3D12", "link", "save"] as const)(
  "rolls back all files when access fails at %s", async cause => {
    const { token } = await review();
    const folder = join(two, "D3D12");
    const points = { client: join(two, client), pack: join(two, pack), D3D12: join(folder, "D3D12Core.dll") };
    if (cause === "link") mocks.refuseLink.mockReturnValueOnce(false).mockReturnValueOnce(true);
    else if (cause === "save") mocks.save.mockImplementation(() => { throw new Error("disk full"); });
    else mocks.refuse.mockImplementation(file => file === points[cause]);
    const current = { getConfig: () => ({ patchReservations: [{ gameId: "POE2", serviceId: kakao }] }) };
    const result = await removal.remove(current as unknown as AppContext, kakao, "POE2", owner, token);
    expect(result.ok).toBe(false);
    expect(removal.committing).toBe(false);
    expect(mocks.clearPaths).not.toHaveBeenCalled();
    if (cause === "save") expect(mocks.save).toHaveBeenCalledWith("patchReservations", []);
    else expect(mocks.save).not.toHaveBeenCalled();
    expect(await fs.readFile(points.pack, "utf8")).toBe("data");
    expect(await fs.readFile(points.D3D12, "utf8")).toBe("abc");
    expect(await fs.readFile(points.client)).toEqual(windowsBinaryFixture());
    expect((await fs.readdir(two)).sort()).toEqual([pack, "D3D12", client].sort());
    expect((await review()).fileCount).toBe(3);
  },
);

it.each(["path", "edit", "mixed", "running", "expiry"])(
  "rechecks registration, ownership and status after staging (%s)", async cause => {
    const { token } = await review();
    const read = mocks.diagnose.getMockImplementation()!;
    let injected = false;
    mocks.diagnose.mockImplementation(async (service, title) => {
      if (!injected && mocks.refuseLink.mock.calls.length === 3) {
        injected = true;
        if (cause === "path") installations[0].config.path = two;
        if (cause === "edit") await fs.writeFile(join(two, pack), "new contents");
        if (cause === "mixed") await fs.writeFile(join(two, "PathOfExile.exe"), windowsBinaryFixture());
        if (cause === "running") mocks.statuses.mockReturnValue([{ status: "running" }]);
        if (cause === "expiry") vi.spyOn(performance, "now").mockReturnValue(performance.now() + 121000);
      }
      return read(service, title);
    });
    const result = await removal.remove(context, kakao, "POE2", owner, token);
    expect(injected).toBe(true);
    expect(result.ok).toBe(false);
    expect(mocks.clearPaths).not.toHaveBeenCalled();
    expect(await fs.readFile(join(two, pack), "utf8")).toBe(cause === "edit" ? "new contents" : "data");
    expect((await fs.stat(join(two, pack))).nlink).toBe(1);
    expect((await fs.readdir(two)).some(n => n.startsWith(".poe-remove-"))).toBe(false);
    expect(await fs.readFile(join(two, client))).toEqual(windowsBinaryFixture());
    if (cause === "edit") expect((await review()).ok).toBe(true);
  },
);

it("preserves the recoverable link when rollback cannot recreate an original name", async () => {
  const { token } = await review();
  mocks.refuse.mockImplementation(file => file === join(two, pack));
  mocks.refuseLink.mockImplementation((_src, dest) => dest === join(two, client));
  expect(await removal.remove(context, kakao, "POE2", owner, token))
    .toMatchObject({ ok: false, error: expect.stringContaining(".poe-remove-") });
  const stage = (await fs.readdir(two)).find(n => n.startsWith(".poe-remove-"))!;
  expect(await fs.readFile(join(two, stage, client + ".hold"))).toEqual(windowsBinaryFixture());
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
  expect(mocks.clearPaths).not.toHaveBeenCalled();
  expect((await removal.preview(kakao, "POE2", owner)).ok).toBe(false);
});

it("rolls back if the watcher detects another launch between file operations", async () => {
  const { token } = await review();
  mocks.refuse.mockImplementationOnce(() => {
    mocks.statuses.mockReturnValue([{ status: "running" }]);
    return false;
  });
  expect((await removal.remove(context, kakao, "POE2", owner, token)).ok).toBe(false);
  expect(mocks.running).toHaveBeenCalledTimes(3);
  expect(mocks.clearPaths).not.toHaveBeenCalled();
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
  expect(await fs.readFile(join(two, client))).toEqual(windowsBinaryFixture());
});

it.each([true, false])("never overwrites a concurrent replacement (I/O error %s)", async locked => {
  const { token } = await review();
  mocks.refuse.mockImplementation(file => {
    if (file !== join(two, pack)) return false;
    writeFileSync(join(two, client), "replacement", { flag: "wx" });
    return locked;
  });
  expect(await removal.remove(context, kakao, "POE2", owner, token))
    .toMatchObject({ ok: false, error: expect.stringContaining(".poe-remove-") });
  const stage = (await fs.readdir(two)).find(n => n.startsWith(".poe-remove-"))!;
  expect(await fs.readFile(join(two, client), "utf8")).toBe("replacement");
  expect(await fs.readFile(join(two, stage, client + ".hold"))).toEqual(windowsBinaryFixture());
  expect(mocks.clearPaths).not.toHaveBeenCalled();
});

it("keeps the client with the recovery pack if restoring the pack itself fails", async () => {
  const { token } = await review();
  mocks.refuseLink.mockImplementation((_src, dest) => dest === join(two, pack));
  mocks.save.mockImplementation(() => { throw new Error("disk full"); });
  const current = { getConfig: () => ({ patchReservations: [{ gameId: "POE2", serviceId: kakao }] }) };
  expect(await removal.remove(current as unknown as AppContext, kakao, "POE2", owner, token))
    .toMatchObject({ ok: false, error: expect.stringContaining(".poe-remove-") });
  const files = await fs.readdir(two);
  const stage = files.find(n => n.startsWith(".poe-remove-"))!;
  expect(files).not.toContain(client);
  expect(await fs.readFile(join(two, stage, client + ".hold"))).toEqual(windowsBinaryFixture());
  expect(await fs.readFile(join(two, stage, pack + ".hold"), "utf8")).toBe("data");
  expect(mocks.clearPaths).not.toHaveBeenCalled();
  expect(mocks.reconcile).toHaveBeenCalledOnce();
});

it.each(["PathOfExile.exe", "PathOfExile_x64_KG.exe", "PathOfExile_Steam.exe", "POE_Launcher.exe"])(
  "protects the pack if %s appears after the first unlink", async extra => {
    const { token } = await review();
    mocks.afterUnlink.mockImplementationOnce(async file => {
      expect(file).toBe(join(two, client));
      await fs.writeFile(join(two, extra), windowsBinaryFixture(), { flag: "wx" });
    });
    expect((await removal.remove(context, kakao, "POE2", owner, token)).ok).toBe(false);
    expect(mocks.refuse).not.toHaveBeenCalledWith(join(two, pack));
    expect(await fs.readFile(join(two, extra))).toEqual(windowsBinaryFixture());
    expect(await fs.readFile(join(two, client))).toEqual(windowsBinaryFixture());
    expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
    expect(mocks.clearPaths).not.toHaveBeenCalled();
  },
);

it.each(["sibling", "selected", "read-failed", "client", "backup"] as const)(
  "revalidates the last file and registrations before giving up recovery links (%s)", async cause => {
    const { token } = await review();
    mocks.afterUnlink.mockImplementation(async file => {
      if (file !== join(two, pack)) return;
      if (cause === "sibling") installations[0].config.path = two;
      if (cause === "selected") installations[1].config.path = join(root, "new", "POE2");
      if (cause === "read-failed") installations[0].registry.state = "read-failed";
      if (cause === "client") await fs.writeFile(join(two, "PathOfExile.exe"), windowsBinaryFixture());
      if (cause === "backup") await fs.writeFile(join(two, REMOVAL_STAGE, pack + ".hold"), "updated");
    });
    const current = { getConfig: () => ({ patchReservations: [{ gameId: "POE2", serviceId: kakao }] }) };
    const result = await removal.remove(current as unknown as AppContext, kakao, "POE2", owner, token);
    expect(result.ok).toBe(false);
    expect(await fs.readFile(join(two, pack), "utf8")).toBe(cause === "backup" ? "updated" : "data");
    expect(await fs.readFile(join(two, client))).toEqual(windowsBinaryFixture());
    expect(mocks.clearPaths).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  },
);

it.each(["PathOfExile2_Setup.exe", "PackCheck.exe", "unavailable"])(
  "stops when the post-link process scan detects %s", async writer => {
    const { token } = await review();
    mocks.running.mockImplementation(async (names, _known, failure) => {
      if (!mocks.refuseLink.mock.calls.length) return [];
      if (writer === "unavailable") return failure;
      return names.includes(writer) ? [{ name: writer, pid: 42 }] : [];
    });
    expect((await removal.remove(context, kakao, "POE2", owner, token)).ok).toBe(false);
    expect(mocks.refuse).not.toHaveBeenCalledWith(join(two, client));
    expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
    expect((await fs.readdir(two))).not.toContain(REMOVAL_STAGE);
    expect(mocks.clearPaths).not.toHaveBeenCalled();
  },
);

it("restores all game data if a writer starts after unlink but before finalization", async () => {
  const { token } = await review();
  mocks.afterUnlink.mockImplementation(async file => {
    if (file === join(two, pack)) mocks.running.mockResolvedValue([{ name: "PackCheck.exe", pid: 42 }]);
  });
  expect((await removal.remove(context, kakao, "POE2", owner, token)).ok).toBe(false);
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
  expect(await fs.readFile(join(two, client))).toEqual(windowsBinaryFixture());
  expect(await fs.readdir(two)).not.toContain(REMOVAL_STAGE);
  expect(mocks.clearPaths).not.toHaveBeenCalled();
});

it("keeps the executable in recovery when another program moves a linked pack", async () => {
  const { token } = await review();
  mocks.afterUnlink.mockImplementationOnce(async () => {
    await fs.rename(join(two, pack), join(two, pack + ".old"));
  });
  expect(await removal.remove(context, kakao, "POE2", owner, token))
    .toMatchObject({ ok: false, error: expect.stringContaining(REMOVAL_STAGE) });
  expect(await fs.readdir(two)).not.toContain(client);
  expect(await fs.readFile(join(two, REMOVAL_STAGE, client + ".hold"))).toEqual(windowsBinaryFixture());
  expect(await fs.readFile(join(two, pack + ".old"), "utf8")).toBe("data");
  expect(mocks.clearPaths).not.toHaveBeenCalled();
});

it.each(["empty folder", "retained folder"])("preserves a replacement in the same %s during cleanup", async kind => {
  const { token } = await review();
  const replacement = async () => {
    await install(two, "PathOfExile_x64_KG.exe");
    await fs.writeFile(join(two, pack), "new install");
  };
  if (kind === "empty folder") {
    mocks.afterRmdir.mockImplementation(async dir => { if (dir === two) await replacement(); });
  } else {
    mocks.afterUnlink.mockImplementation(async file => {
      if (file === join(two, REMOVAL_STAGE, pack + ".hold")) await replacement();
    });
  }
  expect(await removal.remove(context, kakao, "POE2", owner, token))
    .toMatchObject({ ok: true, warning: expect.stringContaining("경로를 유지") });
  expect(mocks.clearPaths).not.toHaveBeenCalled();
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("new install");
});

it.each(["transient", "persistent", "foreign file"])("only retries empty rollback cleanup on a %s lock", async mode => {
  const { token } = await review();
  const stage = join(two, REMOVAL_STAGE);
  mocks.refuse.mockImplementation(file => file === join(two, client));
  const busy = () => { throw Object.assign(new Error("busy"), {code: "EBUSY"}); };
  if (mode === "persistent") mocks.beforeRmdir.mockImplementation(busy);
  else mocks.beforeRmdir.mockImplementationOnce(async () => {
    if (mode === "foreign file") await fs.writeFile(join(stage, "other"), "preserve");
    busy();
  });
  expect((await removal.remove(context, kakao, "POE2", owner, token)).ok).toBe(false);
  expect(mocks.beforeRmdir).toHaveBeenCalledTimes(mode === "persistent" ? 3 : 2);
  expect((await fs.readdir(two)).includes(REMOVAL_STAGE)).toBe(mode !== "transient");
  if (mode === "foreign file") expect(await fs.readFile(join(stage, "other"), "utf8")).toBe("preserve");
  expect(await fs.readFile(join(two, client))).toEqual(windowsBinaryFixture());
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("data");
  expect(mocks.clearPaths).not.toHaveBeenCalled();
});

it("does not clear the rollback marker if an original changes during an empty-directory retry", async () => {
  const { token } = await review();
  mocks.refuse.mockImplementation(file => file === join(two, client));
  mocks.beforeRmdir.mockImplementationOnce(async () => {
    await fs.rename(join(two, pack), join(two, "replaced.ggpk"));
    await fs.writeFile(join(two, pack), "replacement");
    throw Object.assign(new Error("busy"), {code: "EBUSY"});
  });
  expect(await removal.remove(context, kakao, "POE2", owner, token))
    .toMatchObject({ ok: false, error: expect.stringContaining(REMOVAL_STAGE) });
  expect(await fs.readdir(two)).toContain(REMOVAL_STAGE);
  expect(await fs.readFile(join(two, pack), "utf8")).toBe("replacement");
  expect(await fs.readFile(join(two, "replaced.ggpk"), "utf8")).toBe("data");
});

it("preserves the registration if committed backups cannot be moved out of recovery", async () => {
  const { token } = await review();
  mocks.refuse.mockImplementation(file => file.endsWith(pack + ".hold"));
  mocks.refuseArchive.mockImplementation(file => file === join(two, REMOVAL_STAGE));
  expect(await removal.remove(context, kakao, "POE2", owner, token))
    .toMatchObject({ ok: true, folderKept: true, warning: expect.stringContaining("설치 경로를 유지") });
  expect(mocks.clearPaths).not.toHaveBeenCalled();
  expect(await fs.readFile(join(two, REMOVAL_STAGE, pack + ".hold"), "utf8")).toBe("data");
});

it("reports a retained stage if only final cleanup fails and never removes leftovers on a retry", async () => {
  const { token } = await review();
  mocks.refuse.mockImplementation(file => file.endsWith(pack + ".hold"));
  expect(await removal.remove(context, kakao, "POE2", owner, token))
    .toMatchObject({ ok: true, folderKept: true, warning: expect.stringContaining(".poe-remove-") });
  expect(mocks.clearPaths).toHaveBeenCalledOnce();
  const stage = (await fs.readdir(two)).find(n => n.startsWith(".poe-remove-"))!;
  await install(two);
  expect(stage).toMatch(/^\.poe-remove-retained-/);
  expect(await removal.preview(kakao, "POE2", owner))
    .toMatchObject({ ok: false, error: expect.stringContaining(".poe-remove-") });
  expect(await fs.readFile(join(two, stage, pack + ".hold"), "utf8")).toBe("data");
});
