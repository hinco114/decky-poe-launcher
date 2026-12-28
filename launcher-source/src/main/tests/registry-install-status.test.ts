import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../../shared/config";
import { ACTIVE_GAMES, SERVICE_CHANNELS } from "../../shared/types";
import { eventBus } from "../events/EventBus";
import { EventType } from "../events/types";
import {
  checkInstallPathEdits,
  clearGameInstallPath,
  clearRemovedGamePaths,
  GAME_INSTALL_REGISTRY_MAP,
  getGameInstallPath,
  getGameInstallPathDiagnostics,
  getGameInstallationStatus,
  isGameInstalled,
  resolveGameInstallPath,
  resolveGameInstallPathConflict,
  setGameInstallPath,
  verifyGameInstallPath,
} from "../utils/registry";

import type { ChildProcess } from "node:child_process";

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  lstat: vi.fn(),
  stat: vi.fn(),
  realpath: vi.fn(),
  scan: vi.fn(),
  powershellExecute: vi.fn(),
  loggerLog: vi.fn(),
  loggerWarn: vi.fn(),
  contextProviderGet: vi.fn(),
  setConfigWithEvent: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  default: {
    execFile: mocks.execFile,
  },
  execFile: mocks.execFile,
}));

vi.mock("node:fs/promises", () => ({
  stat: mocks.stat,
  realpath: mocks.realpath,
  default: {
    lstat: mocks.lstat,
    stat: mocks.stat,
  },
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => "C:\\test\\app.exe"),
    isPackaged: false,
  },
}));

vi.mock("../utils/logger", () => ({
  logger: {
    log: mocks.loggerLog,
    warn: mocks.loggerWarn,
    error: vi.fn(),
  },
}));

vi.mock("../context-provider", () => ({
  ContextProvider: {
    get: mocks.contextProviderGet,
  },
}));
vi.mock("../events/EventBus", () => ({ eventBus: { emit: vi.fn() } }));

vi.mock("../utils/powershell", () => ({
  PowerShellManager: {
    getInstance: () => ({
      execute: mocks.powershellExecute,
    }),
  },
}));

vi.mock("../utils/config-utils", () => ({
  setConfigWithEvent: mocks.setConfigWithEvent,
}));
vi.mock("../utils/steamdeck-scan", () => ({
  scanSteamDeckGameInstallPath: mocks.scan,
}));

type RegQueryCallback = (
  error: (Error & { code?: number | string }) | null,
  stdout: string | Buffer,
  stderr: string | Buffer,
) => void;

type RegQueryImplementation = (
  command: string,
  args: string[],
  options: { windowsHide?: boolean; timeout?: number },
  callback: RegQueryCallback,
) => ChildProcess;

const mockRegQuery = (implementation: RegQueryImplementation) => {
  mocks.execFile.mockImplementation(implementation);
};

describe("registry install status", () => {
  beforeEach(() => {
    mocks.execFile.mockReset();
    mocks.lstat.mockReset().mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    mocks.stat.mockReset();
    mocks.realpath.mockReset();
    mocks.scan.mockReset().mockResolvedValue(null);
    mocks.powershellExecute.mockReset();
    mocks.loggerLog.mockClear();
    mocks.loggerWarn.mockClear();
    mocks.contextProviderGet.mockReset();
    mocks.setConfigWithEvent.mockReset();
    mocks.contextProviderGet.mockReturnValue(null);
    mocks.powershellExecute.mockResolvedValue({
      stdout: "",
      stderr: "",
      code: 0,
    });
  });

  it("falls back to reg.exe when the PowerShell session cannot start", async () => {
    const installPath = String.raw`C:\Games\Path of Exile 2`;
    mocks.powershellExecute.mockRejectedValue(new Error("spawn EPERM"));
    mockRegQuery((_command, args, _options, callback) => {
      expect(args).toEqual([
        "query",
        "HKCU\\Software\\DaumGames\\POE2",
        "/v",
        "InstallPath",
      ]);
      callback(
        null,
        `
HKEY_CURRENT_USER\\Software\\DaumGames\\POE2
    InstallPath    REG_SZ    ${installPath}
`,
        "",
      );
      return {} as ChildProcess;
    });
    mocks.stat.mockResolvedValue({ isFile: () => true });

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("installed");
    await expect(isGameInstalled("Kakao Games", "POE2")).resolves.toBe(true);

    expect(mocks.stat).toHaveBeenCalledWith(
      `${installPath}\\PathOfExile_KG.exe`,
    );
  });

  it("keeps GGG install verification on PathOfExile.exe", async () => {
    const installPath = String.raw`C:\Games\Path of Exile 2`;
    mocks.powershellExecute.mockResolvedValue({
      stdout: installPath,
      stderr: "",
      code: 0,
    });
    mocks.stat.mockResolvedValue({ isFile: () => true });

    await expect(getGameInstallationStatus("GGG", "POE2")).resolves.toBe(
      "installed",
    );

    expect(mocks.stat).toHaveBeenCalledWith(`${installPath}\\PathOfExile.exe`);
  });

  it("returns unknown instead of uninstalled when registry access fails", async () => {
    mocks.powershellExecute.mockRejectedValue(new Error("spawn EPERM"));
    mockRegQuery((_command, _args, _options, callback) => {
      callback(
        Object.assign(new Error("spawn EPERM"), { code: "EPERM" }),
        "",
        "spawn EPERM",
      );
      return {} as ChildProcess;
    });

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("unknown");
    await expect(isGameInstalled("Kakao Games", "POE2")).resolves.toBe(false);

    expect(mocks.stat).not.toHaveBeenCalled();
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining("registry=read-failed"),
    );
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining("error=PowerShell threw"),
    );
  });

  describe("registry fallback without PowerShell", () => {
    const missing = "ERROR: The system was unable to find the specified registry key or value.";
    const header = "HKEY_CURRENT_USER\\Software\\DaumGames\\POE2";
    const failure = Object.assign(new Error("reg.exe failed"), { code: 1 });
    const registry = async () => (await getGameInstallPathDiagnostics("Kakao Games", "POE2")).registry;
    beforeEach(() => {
      mocks.powershellExecute.mockRejectedValue(new Error("no PowerShell"));
    });

    it.each([
      ["", "ERROR: Access is denied."],
      ["reg: Unable to access or create the specified registry key", ""],
      ["", "오류: 액세스가 거부되었습니다."],
      ["", ""],
      ["", "unrecognized error"],
      ["ERROR: Missing key", "ERROR: Access is denied."],
    ])("does not infer absence from exit 1 with %j / %j", async (stdout, stderr) => {
      mockRegQuery((_command, _args, _options, callback) => {
        callback(failure, stdout, stderr);
        return {} as ChildProcess;
      });
      expect(await registry()).toMatchObject({ state: "read-failed", path: null });
      expect(mocks.execFile).toHaveBeenCalledOnce();
      expect(await getGameInstallationStatus("Kakao Games", "POE2")).toBe("unknown");
    });

    it.each(["", header, "bad reply", "Other REG_SZ D:\\Game", "InstallPath REG_BINARY 01"])(
      "rejects malformed successful /v responses %j", async output => {
        mockRegQuery((_command, _args, _options, callback) => {
          callback(null, output, "");
          return {} as ChildProcess;
        });
        expect((await registry()).state).toBe("read-failed");
      },
    );

    it.each([
      ["", missing],
      ["", "ERROR: Missing key"],
      ["reg: Unable to find the specified registry key\r\n", ""],
      ["reg: 지정한 레지스트리 키를 찾을 수 없습니다", ""],
      // The same Wine response encoded as CP949 on a redirected pipe.
      [Buffer.from("7265673a20c1f6c1a4c7d120b7b9c1f6bdbac6aeb8ae20c5b0b8a620c3a3c0bb20bcf620bef8bdc0b4cfb4d9", "hex"), ""],
    ])("accepts an explicit missing key in %j / %j", async (stdout, stderr) => {
      mockRegQuery((_command, _args, _options, callback) => {
        callback(failure, stdout, stderr);
        return {} as ChildProcess;
      });
      expect((await registry()).state).toBe("key-missing");
    });

    it.each([
      ["reg: Unable to find the specified registry value", "", "value-missing"],
      ["reg: 지정한 레지스트리 값을 찾을 수 없습니다.", "\r\n", "value-missing"],
      ["reg: 지정한 레지스트리 값을 찾을 수 없습니다", header + "\\Options", "value-missing"],
      ["reg: Unable to find the specified registry value", header + "\\", "read-failed"],
      ["reg: Unable to find the specified registry value", header + "Other\\Options", "read-failed"],
      ["reg: Unable to find the specified registry value", header + "\\Options\ninvalid", "read-failed"],
      ["reg: Unable to find the specified registry value", header + "\n InstallPath REG_SZ D:\\New", "found"],
      ["reg: Unable to find the specified registry key", "", "read-failed"],
      [missing, "", "read-failed"],
    ])("distinguishes empty Wine keys after %j followed by %j", async (message, listing, state) => {
      mockRegQuery((_command, args, _options, callback) => {
        if (args.includes("/v")) callback(failure, message, "");
        else callback(null, listing, "");
        return {} as ChildProcess;
      });
      expect((await registry()).state).toBe(state);
    });

    it.each([
      ["", "ERROR: Access is denied.", "read-failed"],
      ["", "reg: Unable to find the specified registry value", "read-failed"],
      ["unexpected", "", "read-failed"],
      [header + "\n Other REG_SZ D:\\Other", "", "value-missing"],
      [header + "\n InstallPath REG_SZ D:\\New", "", "found"],
    ])("validates the key listing after a missing value %j / %j", async (stdout, stderr, state) => {
      mockRegQuery((_command, args, _options, callback) => {
        if (args.includes("/v")) callback(failure, "", missing);
        else callback(stderr ? failure : null, stdout, stderr);
        return {} as ChildProcess;
      });
      expect((await registry()).state).toBe(state);
    });
  });

  it("returns uninstalled when the registry value is absent", async () => {
    mocks.powershellExecute.mockResolvedValue({
      stdout: "__REG_VALUE_MISSING__",
      stderr: "",
      code: 0,
    });

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("uninstalled");

    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.stat).not.toHaveBeenCalled();
    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("registry=value-missing"),
    );
  });

  it("logs a key-missing diagnostic when the install registry key is absent", async () => {
    mocks.powershellExecute.mockResolvedValue({
      stdout: "__REG_KEY_MISSING__",
      stderr: "",
      code: 0,
    });

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("uninstalled");

    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("registry=key-missing"),
    );
  });

  it.each(["Kakao Games", "GGG"] as const)(
    "does not save the other game's client folder for %s",
    async (service) => {
      mocks.contextProviderGet.mockReturnValue(
        createContext({
          ...DEFAULT_CONFIG.gameInstallPaths,
          [service]: { POE1: "D:\\Games\\Shared", POE2: "" },
        }),
      );
      mocks.stat.mockResolvedValue({ isFile: () => true, size: 100 });
      const result = await setGameInstallPath(service, "POE2", "d:/games/../Games/SHARED/");
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("POE1") });
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    },
  );

  it("rejects an alias of POE1 during POE2 selection and skips it on a registry fallback", async () => {
    const first = "D:\\Shared";
    const alias = "Z:\\mnt\\External\\Shared";
    const second = "D:\\Other";
    const paths = { ...DEFAULT_CONFIG.gameInstallPaths, "Kakao Games": { POE1: first, POE2: "" } };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.stat.mockImplementation(async (path: string) => {
      if (path.endsWith(".exe")) return { isFile: () => true, size: 128 };
      return { isDirectory: () => true, dev: 8n, ino: path === second ? 1235n : 1234n };
    });
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: alias, stderr: "" });
    const result = await setGameInstallPath("Kakao Games", "POE2", alias);
    expect(result).toMatchObject({ok: false, error: expect.stringContaining("POE1")});
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    mocks.scan.mockResolvedValue(second);
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBe(second);
  });

  it("treats two paths to the same game's folder as one in diagnostics", async () => {
    const paths = { ...DEFAULT_CONFIG.gameInstallPaths, GGG: { POE1: "", POE2: "C:\\Games\\Second" } };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.stat.mockImplementation(async (file: string) => file.endsWith(".exe")
      ? { isFile: () => true, size: 64 }
      : { isDirectory: () => true, dev: 42n, ino: 1234567890123456789n });
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "D:\\Second", stderr: "" });
    const diag = await getGameInstallPathDiagnostics("GGG", "POE2");
    expect(diag.hasPathConflict).toBe(false);
  });

  it("does not commit an outdated verification when the sibling gains the selected path mid-check", async () => {
    const slots = { POE1: "D:\\One", POE2: "" };
    const picked = "D:\\Two";
    mocks.contextProviderGet.mockReturnValue(
      createContext({ ...DEFAULT_CONFIG.gameInstallPaths, GGG: slots }),
    );
    mocks.stat.mockImplementation(async (file: string) => {
      if (file.endsWith(".exe")) return { isFile: () => true, size: 64 };
      if (file === slots.POE1) slots.POE1 = picked;
      return { isDirectory: () => true, dev: 8n, ino: file === picked ? 22n : 11n };
    });
    expect((await setGameInstallPath("GGG", "POE2", picked)).ok).toBe(false);
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it.each(["Kakao Games", "GGG"] as const)(
    "never caches a shared directory twice when %s discovers both games concurrently",
    async (service) => {
      const paths = {
        "Kakao Games": { POE1: "", POE2: "" },
        GGG: { POE1: "", POE2: "" },
      };
      mocks.contextProviderGet.mockReturnValue(createContext(paths));
      mocks.setConfigWithEvent.mockImplementation((_key, value) => Object.assign(paths, value));
      mocks.powershellExecute
        .mockResolvedValueOnce({ code: 0, stdout: "D:\\Shared", stderr: "" })
        .mockResolvedValueOnce({ code: 0, stdout: "Z:\\mnt\\Shared", stderr: "" });
      mocks.stat.mockImplementation(async (file: string) => file.endsWith(".exe")
        ? { isFile: () => true, size: 64 }
        : { isDirectory: () => true, dev: 8n, ino: 100n });
      const results = await Promise.all([
        resolveGameInstallPath(service, "POE1"),
        resolveGameInstallPath(service, "POE2"),
      ]);
      expect(results.filter((item) => item.path)).toHaveLength(1);
      expect(results.find((item) => !item.path)?.verifyError).toContain("POE");
      expect(Object.values(paths[service]).filter(Boolean)).toHaveLength(1);
      expect(mocks.setConfigWithEvent).toHaveBeenCalledOnce();
    },
  );

  it("keeps both concurrently discovered paths if their directories differ", async () => {
    const paths = {
      "Kakao Games": { POE1: "", POE2: "" },
      GGG: { POE1: "", POE2: "" },
    };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.setConfigWithEvent.mockImplementation((_key, value) => Object.assign(paths, value));
    mocks.powershellExecute
      .mockResolvedValueOnce({ code: 0, stdout: "D:\\One", stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "D:\\Two", stderr: "" });
    mocks.stat.mockImplementation(async (file: string) => file.endsWith(".exe")
      ? { isFile: () => true, size: 64 }
      : { isDirectory: () => true, dev: 8n, ino: file.endsWith("One") ? 1n : 2n });
    expect(await Promise.all([
      getGameInstallPath("Kakao Games", "POE1"),
      getGameInstallPath("Kakao Games", "POE2"),
    ])).toEqual(["D:\\One", "D:\\Two"]);
    expect(paths["Kakao Games"]).toEqual({ POE1: "D:\\One", POE2: "D:\\Two" });
  });

  it("does not save a manual choice claimed by the other game just after verification", async () => {
    const slots = { POE1: "", POE2: "" };
    mocks.contextProviderGet.mockReturnValue(
      createContext({ ...DEFAULT_CONFIG.gameInstallPaths, GGG: slots }),
    );
    mocks.stat.mockResolvedValueOnce({
      isFile: () => {
        queueMicrotask(() => { slots.POE1 = "D:\\Shared"; });
        return true;
      },
      size: 64,
    });
    expect(await setGameInstallPath("GGG", "POE2", "D:\\Shared")).toMatchObject({
      ok: false,
      verification: "unknown",
    });
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("falls back to canonical paths when the filesystem provides zero IDs", async () => {
    const slots = { POE1: "D:\\First", POE2: "C:\\Second" };
    mocks.contextProviderGet.mockReturnValue(
      createContext({ ...DEFAULT_CONFIG.gameInstallPaths, GGG: slots }),
    );
    mocks.stat.mockImplementation(async (file: string) => file.endsWith(".exe")
      ? { isFile: () => true, size: 64 }
      : { isDirectory: () => true, dev: 0n, ino: 0n });
    mocks.realpath.mockImplementation(async (file: string) => file);
    expect(await getGameInstallPath("GGG", "POE2")).toBe(slots.POE2);
    mocks.realpath.mockResolvedValue("Z:\\same");
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "__REG_VALUE_MISSING__", stderr: "" });
    expect(await getGameInstallPath("GGG", "POE2")).toBeNull();
  });

  it("does not confuse equal file numbers on separate volumes or an offline sibling", async () => {
    const slots = { POE1: "D:\\First", POE2: "C:\\Second" };
    mocks.contextProviderGet.mockReturnValue(
      createContext({ ...DEFAULT_CONFIG.gameInstallPaths, GGG: slots }),
    );
    mocks.stat.mockImplementation(async (file: string) => {
      if (file.endsWith(".exe")) return { isFile: () => true, size: 64 };
      if (file.startsWith("E:")) throw Object.assign(new Error("offline"), {code: "ENOENT"});
      return { isDirectory: () => true, dev: file.startsWith("C:") ? 17n : 18n, ino: 412n };
    });
    expect(await getGameInstallPath("GGG","POE2")).toBe(slots.POE2);
    slots.POE1 = "E:\\Disconnected";
    expect(await getGameInstallPath("GGG","POE2")).toBe(slots.POE2);
  });

  it("blocks old duplicate game paths for run and repair until a distinct folder is selected", async () => {
    const slots = { POE1: "D:\\Games\\One", POE2: "D:\\Games\\ONE\\" };
    mocks.contextProviderGet.mockReturnValue(
      createContext({ ...DEFAULT_CONFIG.gameInstallPaths, "Kakao Games": slots }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 100 });
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: slots.POE1, stderr: "" });
    expect(await getGameInstallationStatus("Kakao Games", "POE2")).toBe("unknown");
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBeNull();
    expect((await getGameInstallPathDiagnostics("Kakao Games", "POE2")).config.error).toContain("POE1");
    expect((await resolveGameInstallPathConflict("Kakao Games", "POE2", "sync-registry")).ok).toBe(false);
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    slots.POE2 = "D:\\Games\\Two";
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBe(slots.POE2);
  });

  it("skips a stale registry result pointing at POE2 and discovers the real POE1 folder", async () => {
    const paths = { ...DEFAULT_CONFIG.gameInstallPaths, "Kakao Games": { POE1: "", POE2: "C:\\Two" } };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "C:\\Two", stderr: "" });
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 100 });
    mocks.scan.mockResolvedValue("C:\\One");
    expect(await getGameInstallPath("Kakao Games", "POE1")).toBe("C:\\One");
    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith("gameInstallPaths", {
      ...paths, "Kakao Games": { POE1: "C:\\One", POE2: "C:\\Two" },
    });
  });

  it.each(["config", "registry"])("blocks %s recovery across restarts until the files are restored", async source => {
    const folder = "C:\\Games\\POE2";
    const paths = { "Kakao Games": { POE1: "", POE2: source === "config" ? folder : "" },
      GGG: { POE1: "", POE2: "" } };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.powershellExecute.mockResolvedValue({
      code: 0, stdout: source === "config" ? "__REG_KEY_MISSING__" : folder, stderr: "",
    });
    mocks.lstat.mockResolvedValue({ isDirectory: () => true });
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 1024 });
    const diagnostic = await getGameInstallPathDiagnostics("Kakao Games", "POE2");
    expect(diagnostic[source as "config" | "registry"]).toMatchObject({ verification: "unknown", recoveryPending: true });
    expect(await getGameInstallationStatus("Kakao Games", "POE2")).toBe("unknown");
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBeNull();
    expect(mocks.scan).not.toHaveBeenCalled();
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    mocks.lstat.mockRejectedValue(Object.assign(new Error("cleared"), { code: "ENOENT" }));
    expect(await getGameInstallationStatus("Kakao Games", "POE2")).toBe("installed");
  });

  it.each(["config", "registry"] as const)("keeps a %s registration with an unreadable recovery marker", async source => {
    const folder = "D:\\Games\\POE2";
    const paths = { "Kakao Games": { POE1: "", POE2: source === "config" ? folder : "" },
      GGG: { POE1: "", POE2: "" } };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.powershellExecute.mockResolvedValue({
      code: 0, stdout: source === "config" ? "__REG_KEY_MISSING__" : folder, stderr: "",
    });
    mocks.scan.mockResolvedValue("E:\\Games\\POE2");
    mocks.lstat.mockRejectedValue(Object.assign(new Error("PRIVATE"), { code: "EACCES" }));
    const diag = await getGameInstallPathDiagnostics("Kakao Games", "POE2");
    expect(diag[source]).toMatchObject({ verification: "unknown", recoveryCheckFailed: true });
    expect(diag[source].error).not.toContain("PRIVATE");
    expect(diag[source].recoveryPending).toBeUndefined();
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBeNull();
    expect(mocks.scan).not.toHaveBeenCalled();
    expect((await clearGameInstallPath("Kakao Games", "POE2", source)).ok).toBe(false);
    mocks.lstat.mockResolvedValue({ isDirectory: () => true });
    expect((await clearGameInstallPath("Kakao Games", "POE2", source)).ok).toBe(false);
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    expect(mocks.powershellExecute.mock.calls.some(([s]) => s.includes("Remove-ItemProperty"))).toBe(false);
  });

  it.each(["config", "registry"] as const)("does not select another prefix if %s recovery starts during a scan", async source => {
    const folder = "D:\\Games\\POE2";
    const other = "E:\\Games\\POE2";
    const paths = { "Kakao Games": { POE1: "", POE2: source === "config" ? folder : "" },
      GGG: { POE1: "", POE2: "" } };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.powershellExecute.mockResolvedValue({
      code: 0, stdout: source === "config" ? "__REG_KEY_MISSING__" : folder, stderr: "",
    });
    const missing = () => { throw Object.assign(new Error("missing"), {code: "ENOENT"}); };
    mocks.stat.mockImplementation(async file => file.startsWith(other) ? { isFile: () => true, size: 32 } : missing());
    mocks.scan.mockImplementationOnce(async () => {
      mocks.lstat.mockImplementation(async file => file.startsWith(folder) ? {} : missing());
      return other;
    });
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBeNull();
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("does not certify an old config if the selection changes during a slow registry query", async () => {
    const paths = { "Kakao Games": { POE1: "", POE2: "D:\\Games\\POE2" }, GGG: { POE1: "", POE2: "" }};
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 64 });
    mocks.powershellExecute.mockImplementation(async () => {
      paths["Kakao Games"].POE2 = "E:\\POE2";
      return { code: 0, stdout: "__REG_KEY_MISSING__", stderr: "" };
    });
    await expect(getGameInstallPathDiagnostics("Kakao Games", "POE2")).rejects.toThrow("경로");
  });

  it("prevents bulk configuration changes from erasing a recovery reference", async () => {
    const previous = { GGG: { POE2: "D:\\POE2" } };
    mocks.lstat.mockResolvedValue({});
    await expect(checkInstallPathEdits(previous, undefined)).rejects.toThrow(".poe-remove-recovery");
    await expect(checkInstallPathEdits(previous, {GGG: {POE2: "C:\\POE2"}})).rejects.toThrow(".poe-remove-recovery");
    await expect(checkInstallPathEdits(previous, {GGG: {...previous.GGG, POE1: "D:\\POE1"}})).resolves.toBeUndefined();
    expect(mocks.lstat).toHaveBeenCalledTimes(2);
  });

  it("refuses manual replacement of a path that still holds recovery links", async () => {
    const folder = "D:\\Games\\POE2";
    mocks.contextProviderGet.mockReturnValue(createContext({
      "Kakao Games": { POE1: "", POE2: folder }, GGG: { POE1: "", POE2: "" },
    }));
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "__REG_KEY_MISSING__", stderr: "" });
    mocks.lstat.mockImplementation(async file => {
      if (file.startsWith(folder)) return {};
      throw Object.assign(new Error("missing"), {code: "ENOENT"});
    });
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 64 });
    expect(await setGameInstallPath("Kakao Games", "POE2", "E:\\POE2"))
      .toMatchObject({ ok: false, error: expect.stringContaining(".poe-remove-recovery") });
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("uses a configured install path before checking the registry", async () => {
    const installPath = String.raw`C:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: installPath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });

    await expect(getGameInstallPath("Kakao Games", "POE2")).resolves.toBe(
      installPath,
    );

    expect(mocks.powershellExecute).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("does not overwrite a newer manual choice when a registry lookup finishes late", async () => {
    const paths = {
      "Kakao Games": { POE1: "", POE2: "" },
      GGG: { POE1: "", POE2: "" },
    };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.powershellExecute.mockImplementationOnce(async () => {
      paths["Kakao Games"].POE2 = "E:\\Manual";
      return { code: 0, stdout: "C:\\Old", stderr: "" };
    });
    mocks.stat.mockResolvedValue({ isFile: () => true });
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBe("E:\\Manual");
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("does not use a path cleared while its executable was being verified", async () => {
    const paths = {
      "Kakao Games": { POE1: "D:\\Old", POE2: "" },
      GGG: { POE1: "", POE2: "" },
    };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.stat.mockImplementationOnce(async () => {
      paths["Kakao Games"].POE1 = "";
      return { isFile: () => true };
    });
    expect(await getGameInstallPath("Kakao Games", "POE1")).toBeNull();
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("rejects paths relative to the current or drive working directory", async () => {
    mocks.stat.mockResolvedValue({ isFile: () => true });
    for (const value of ["   ", ".", "D:", "D:POE2", "..\\POE2"]) {
      const result = await setGameInstallPath("Kakao Games", "POE2", value);
      expect(result).toMatchObject({ ok: false, verification: "not-checked" });
    }
    expect(mocks.stat).not.toHaveBeenCalled();
  });

  it.each(["Kakao Games", "GGG"] as const)(
    "does not classify an interrupted zero-byte %s client as installed or absent",
    async (service) => {
      mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "C:\\POE2", stderr: "" });
      mocks.stat.mockResolvedValue({ isFile: () => true, size: 0 });
      expect(await resolveGameInstallPath(service, "POE2")).toMatchObject({
        path: null,
        verifyError: expect.any(String),
      });
      expect(await getGameInstallationStatus(service, "POE2")).toBe("unknown");
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    },
  );

  it("selects the nonempty x64 client after a failed standard client update", async () => {
    mocks.stat
      .mockResolvedValueOnce({ isFile: () => true, size: 0 })
      .mockResolvedValueOnce({ isFile: () => true, size: 400 });
    expect(await verifyGameInstallPath("Kakao Games", "C:\\Game")).toEqual({
      status: "valid",
      executablePath: "C:\\Game\\PathOfExile_x64_KG.exe",
    });
  });

  it("does not resolve drive-relative paths left in older config or the registry", async () => {
    mocks.contextProviderGet.mockReturnValue(createContext({
      "Kakao Games": { POE1: "", POE2: "D:POE2" },
      GGG: { POE1: "", POE2: "" },
    }));
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 400 });
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "\\Games", stderr: "" });
    expect(await resolveGameInstallPath("Kakao Games", "POE2")).toMatchObject({
      path: null,
      verifyError: expect.any(String),
    });
    expect(mocks.stat).not.toHaveBeenCalled();
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("separates missing client files from an unreadable registry installation", async () => {
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "C:\\POE2", stderr: "" });
    mocks.stat.mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
    expect(await resolveGameInstallPath("Kakao Games", "POE2")).toMatchObject({
      path: null, verifyError: "denied",
    });
    mocks.stat.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    expect(await getGameInstallationStatus("Kakao Games", "POE2")).toBe("uninstalled");
  });

  it("preserves drive roots when normalizing an install folder", async () => {
    mocks.contextProviderGet.mockReturnValue(createContext(DEFAULT_CONFIG.gameInstallPaths));
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "__REG_VALUE_MISSING__", stderr: "" });
    expect(await setGameInstallPath("Kakao Games", "POE2", "D:\\")).toMatchObject({
      ok: true,
      path: "D:\\",
    });
  });

  it("falls back to registry and caches the path when the configured path is empty", async () => {
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: "",
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute.mockResolvedValue({
      stdout: registryPath,
      stderr: "",
      code: 0,
    });

    await expect(getGameInstallPath("Kakao Games", "POE2")).resolves.toBe(
      registryPath,
    );

    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith("gameInstallPaths", {
      "Kakao Games": {
        POE1: "",
        POE2: registryPath,
      },
      GGG: {
        POE1: "",
        POE2: "",
      },
    });
  });

  it("falls back to registry without overwriting when a configured path conflicts", async () => {
    const stalePath = String.raw`C:\Old\Path of Exile 2`;
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: stalePath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockImplementation(async (targetPath: string) => {
      if (targetPath.startsWith(stalePath + "\\")) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }

      return { isFile: () => true };
    });
    mocks.powershellExecute.mockResolvedValue({
      stdout: registryPath,
      stderr: "",
      code: 0,
    });

    await expect(getGameInstallPath("Kakao Games", "POE2")).resolves.toBe(
      registryPath,
    );

    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("does not replace a saved external folder with another prefix when the drive is disconnected", async () => {
    mocks.contextProviderGet.mockReturnValue(createContext({
      "Kakao Games": { POE1: "", POE2: "E:\\POE2" },
      GGG: { POE1: "", POE2: "" },
    }));
    mocks.stat.mockImplementation(async (file: string) => {
      if (file.startsWith("E:")) throw Object.assign(new Error("offline"), { code: "ENOENT" });
      return { isFile: () => true, size: 400 };
    });
    mocks.scan.mockResolvedValue("C:\\POE2");
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBe("C:\\POE2");
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 400 });
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBe("E:\\POE2");
  });

  it("returns diagnostics for conflicting configured and registry paths", async () => {
    const stalePath = String.raw`C:\Old\Path of Exile 2`;
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: stalePath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockImplementation(async (targetPath: string) => {
      if (targetPath.startsWith(stalePath + "\\")) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }

      return { isFile: () => true };
    });
    mocks.powershellExecute.mockResolvedValue({
      stdout: registryPath,
      stderr: "",
      code: 0,
    });

    const diagnostics = await getGameInstallPathDiagnostics(
      "Kakao Games",
      "POE2",
    );

    expect(diagnostics.hasPathConflict).toBe(true);
    expect(diagnostics.recommendedSource).toBe("registry");
    expect(diagnostics.executableName).toBe("PathOfExile_KG.exe 또는 PathOfExile_x64_KG.exe");
    expect(diagnostics.config.path).toBe(stalePath);
    expect(diagnostics.config.verification).toBe("missing");
    expect(diagnostics.registry.path).toBe(registryPath);
    expect(diagnostics.registry.verification).toBe("valid");
    expect(diagnostics.registry.registryValueName).toBe("InstallPath");
    expect(diagnostics.isPathConflictAcknowledged).toBe(false);
  });

  it("acknowledges a launcher-config-only conflict for the current path pair", async () => {
    const configPath = String.raw`C:\Games\Path of Exile 2`;
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: configPath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute.mockResolvedValue({
      stdout: registryPath,
      stderr: "",
      code: 0,
    });

    const result = await resolveGameInstallPathConflict(
      "Kakao Games",
      "POE2",
      "launcher-config-only",
    );

    expect(result.ok).toBe(true);
    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith(
      "gameInstallPathConflictResolutions",
      {
        "Kakao Games": {
          POE1: null,
          POE2: {
            configPath,
            registryPath,
            resolvedAt: expect.any(Number),
          },
        },
        GGG: {
          POE1: null,
          POE2: null,
        },
      },
    );
  });

  it("marks diagnostics as acknowledged when the saved conflict pair matches", async () => {
    const configPath = String.raw`C:\Games\Path of Exile 2`;
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext(
        {
          "Kakao Games": {
            POE1: "",
            POE2: configPath,
          },
          GGG: {
            POE1: "",
            POE2: "",
          },
        },
        {
          "Kakao Games": {
            POE1: null,
            POE2: {
              configPath,
              registryPath,
              resolvedAt: 123,
            },
          },
          GGG: {
            POE1: null,
            POE2: null,
          },
        },
      ),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute.mockResolvedValue({
      stdout: registryPath,
      stderr: "",
      code: 0,
    });

    const diagnostics = await getGameInstallPathDiagnostics(
      "Kakao Games",
      "POE2",
    );

    expect(diagnostics.hasPathConflict).toBe(true);
    expect(diagnostics.isPathConflictAcknowledged).toBe(true);
  });

  it.each(["marker", "registration", "permission"])("preserves a late %s change during registry sync", async reason => {
    const paths = { "Kakao Games": { POE1: "", POE2: "D:\\POE2" }, GGG: { POE1: "", POE2: "" }};
    const registered = "E:\\POE2";
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    let checks = 0;
    mocks.stat.mockImplementation(async file => {
      if (file === "D:\\POE2\\PathOfExile_KG.exe") checks++;
      return { isFile: () => true, size: 64 };
    });
    mocks.lstat.mockImplementation(async file => {
      if (file.startsWith(registered) && checks >= 2) {
        if (reason === "marker") return {};
        if (reason === "permission") throw Object.assign(new Error("PRIVATE"), {code: "EACCES"});
      }
      throw Object.assign(new Error("missing"), {code: "ENOENT"});
    });
    mocks.powershellExecute.mockImplementation(async () => ({
      code: 0, stderr: "", stdout: reason === "registration" && checks >= 2 ? "F:\\POE2" : registered,
    }));
    const result = await resolveGameInstallPathConflict("Kakao Games", "POE2", "sync-registry");
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(result.ok).toBe(false);
    expect(mocks.powershellExecute.mock.calls.some(([s]) => s.includes("New-ItemProperty"))).toBe(false);
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("updates the registry install path from the launcher config path", async () => {
    const configPath = String.raw`C:\Games\Path of Exile 2`;
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: configPath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute
      .mockResolvedValueOnce({ stdout: registryPath, stderr: "", code: 0 })
      .mockResolvedValueOnce({
        stdout: registryPath,
        stderr: "",
        code: 0,
      })
      .mockResolvedValueOnce({
        stdout: "",
        stderr: "",
        code: 0,
      })
      .mockResolvedValueOnce({
        stdout: configPath,
        stderr: "",
        code: 0,
      });

    const result = await resolveGameInstallPathConflict(
      "Kakao Games",
      "POE2",
      "sync-registry",
    );

    expect(result.ok).toBe(true);
    expect(mocks.powershellExecute).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining("New-ItemProperty"),
      false,
    );
    expect(mocks.powershellExecute).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining(configPath),
      false,
    );
    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith(
      "gameInstallPathConflictResolutions",
      {
        "Kakao Games": {
          POE1: null,
          POE2: null,
        },
        GGG: {
          POE1: null,
          POE2: null,
        },
      },
    );
  });

  it("saves a manually selected install path only after executable verification", async () => {
    const installPath = String.raw`E:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: "",
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute.mockResolvedValue({
      stdout: "__REG_VALUE_MISSING__",
      stderr: "",
      code: 0,
    });

    const result = await setGameInstallPath("Kakao Games", "POE2", installPath);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("Expected install path save to succeed");
    }

    expect(result.path).toBe(installPath);
    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith("gameInstallPaths", {
      "Kakao Games": {
        POE1: "",
        POE2: installPath,
      },
      GGG: {
        POE1: "",
        POE2: "",
      },
    });
  });

  it.each(["POE1", "POE2"] as const)("accepts an x64-only Kakao %s install", async (game) => {
    const folder = "E:\\My Games\\Custom";
    const exe = folder + "\\PathOfExile_x64_KG.exe";
    mocks.powershellExecute.mockResolvedValue({ stdout: folder, stderr: "", code: 0 });
    mocks.stat.mockImplementation(async (file: string) => {
      if (file === exe) return { isFile: () => true };
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    expect(await getGameInstallationStatus("Kakao Games", game)).toBe("installed");
    const diag = await getGameInstallPathDiagnostics("Kakao Games", game);
    expect(diag.registry.executablePath).toBe(exe);
    expect(diag.registry.verification).toBe("valid");
  });

  it("rejects a manually selected Kakao folder without either game executable", async () => {
    const installPath = String.raw`E:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: "",
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockRejectedValue(
      Object.assign(new Error("missing"), { code: "ENOENT" }),
    );

    const result = await setGameInstallPath("Kakao Games", "POE2", installPath);

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("Expected install path save to fail");
    }

    expect(result.verification).toBe("missing");
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("clears a saved launcher install path for a service/game pair", async () => {
    const installPath = String.raw`E:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: installPath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.powershellExecute.mockResolvedValue({
      stdout: "__REG_VALUE_MISSING__",
      stderr: "",
      code: 0,
    });

    const result = await clearGameInstallPath("Kakao Games", "POE2", "config");

    expect(result.ok).toBe(true);
    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith("gameInstallPaths", {
      "Kakao Games": {
        POE1: "",
        POE2: "",
      },
      GGG: {
        POE1: "",
        POE2: "",
      },
    });
  });

  it("deletes a registry install path value", async () => {
    const installPath = String.raw`E:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: installPath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.powershellExecute
      .mockResolvedValueOnce({ stdout: installPath, stderr: "", code: 0 })
      .mockResolvedValueOnce({
        stdout: "__REG_VALUE_REMOVED__",
        stderr: "",
        code: 0,
      })
      .mockResolvedValue({
        stdout: "__REG_VALUE_MISSING__",
        stderr: "",
        code: 0,
      });

    const result = await clearGameInstallPath(
      "Kakao Games",
      "POE2",
      "registry",
    );

    expect(result.ok).toBe(true);
    expect(mocks.powershellExecute).toHaveBeenCalledWith(
      expect.stringContaining("Remove-ItemProperty"),
      false,
    );
  });

  describe("clearRemovedGamePaths", () => {
    const service = "Kakao Games";
    const title = "POE2";
    const configPath = "D:\\Games\\Path of Exile 2";
    const registryPath = "Z:\\mnt\\Games\\Path of Exile 2";
    const saved = { configPath, registryPath, resolvedAt: 123 };
    const snapshot = {
      serviceId: service,
      gameId: title,
      executableName: "PathOfExile_KG.exe",
      config: { source: "config", path: configPath, verification: "valid", state: "found" },
      registry: {
        source: "registry", path: registryPath, verification: "valid", state: "found",
        registryPath: GAME_INSTALL_REGISTRY_MAP[service][title].path,
        registryValueName: "InstallPath",
      },
      hasPathConflict: false,
      isPathConflictAcknowledged: false,
      recommendedSource: null,
    } as const;
    const paths = {
      [service]: { POE1: "D:/Other/", POE2: configPath },
      GGG: { POE1: "", POE2: "G:\\Games\\Path of Exile 2" },
    };
    const resolutions = {
      [service]: { POE1: saved, POE2: saved },
      GGG: { POE1: null, POE2: saved },
    };
    const read = (stdout: string) => ({ stdout, code: 0, stderr: "" });
    const remove = () => clearRemovedGamePaths(service, title, snapshot);
    beforeEach(() => {
      paths[service].POE2 = configPath;
      mocks.contextProviderGet.mockReturnValue(createContext(paths, resolutions));
      mocks.powershellExecute.mockResolvedValue(read(registryPath));
    });

    it("keeps both registrations if a new installation appears during the last registry read", async () => {
      const check = vi.fn().mockResolvedValue(false);
      expect(await clearRemovedGamePaths(service, title, snapshot, check)).toBe(false);
      expect(check).toHaveBeenCalledOnce();
      expect(mocks.powershellExecute).toHaveBeenCalledOnce();
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    });

    it("clears only the removed title, comparing each drive alias to its own snapshot", async () => {
      paths[service].POE2 = "d:/Games/Path of Exile 2/";
      mocks.powershellExecute
        .mockResolvedValueOnce(read("z:/mnt/Games/Path of Exile 2/"))
        .mockResolvedValueOnce(read("__REG_VALUE_REMOVED__"));
      expect(await remove()).toBe(true);
      const script = mocks.powershellExecute.mock.calls[1][0];
      expect(script).toContain("DaumGames\\POE2");
      expect(script).toContain("Remove-ItemProperty");
      expect(mocks.powershellExecute.mock.invocationCallOrder[1])
        .toBeLessThan(mocks.setConfigWithEvent.mock.invocationCallOrder[0]);
      expect(mocks.setConfigWithEvent.mock.calls).toEqual([
        ["gameInstallPaths", { ...paths, [service]: { ...paths[service], POE2: "" } },
          { serviceId: service, gameId: title }],
        ["gameInstallPathConflictResolutions", { ...resolutions, [service]: { POE1: saved, POE2: null } }],
      ]);
      expect(mocks.stat).not.toHaveBeenCalled();
      expect(mocks.scan).not.toHaveBeenCalled();
    });

    it("never deletes a replacement or a new registry value after a config-only removal", async () => {
      mocks.powershellExecute.mockResolvedValue(read(configPath));
      expect(await remove()).toBe(false);
      expect(await clearRemovedGamePaths(service, title, {
        ...snapshot, registry: { ...snapshot.registry, state: "value-missing", path: null },
      })).toBe(false);
      expect(mocks.powershellExecute).toHaveBeenCalledTimes(2);
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    });

    it("skips a missing registry slot and clears only the saved path and resolution", async () => {
      mocks.powershellExecute.mockResolvedValue(read("__REG_VALUE_MISSING__"));
      expect(await clearRemovedGamePaths(service, title, {
        ...snapshot, registry: { ...snapshot.registry, state: "value-missing", path: null },
      })).toBe(true);
      expect(mocks.powershellExecute).toHaveBeenCalledTimes(1);
      expect(mocks.setConfigWithEvent).toHaveBeenCalledTimes(2);
    });

    it("preserves a config edit during registry deletion and reports partial cleanup", async () => {
      mocks.powershellExecute
        .mockResolvedValueOnce(read(registryPath))
        .mockImplementationOnce(async () => {
          paths[service].POE2 = registryPath;
          return read("__REG_VALUE_REMOVED__");
        });
      expect(await remove()).toBe(false);
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    });

    it("stops if PowerShell reports no deletion and never retries without the guard", async () => {
      mocks.powershellExecute
        .mockResolvedValueOnce(read(registryPath))
        .mockResolvedValueOnce(read(""));
      expect(await remove()).toBe(false);
      expect(mocks.execFile).not.toHaveBeenCalled();
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    });

    it("reports a failed config write and preserves the conflict resolution", async () => {
      mocks.powershellExecute
        .mockResolvedValueOnce(read(registryPath))
        .mockResolvedValueOnce(read("__REG_VALUE_REMOVED__"));
      mocks.setConfigWithEvent.mockImplementationOnce(() => { throw new Error("ENOSPC"); });
      expect(await remove()).toBe(false);
      expect(mocks.setConfigWithEvent).toHaveBeenCalledTimes(1);
      expect(mocks.setConfigWithEvent).toHaveBeenCalledWith("gameInstallPaths", expect.anything(),
        { serviceId: service, gameId: title });
    });

    it("deletes only the matching registry value on Wine when config was empty", async () => {
      paths[service].POE2 = "";
      mocks.powershellExecute.mockRejectedValue(new Error("no PowerShell"));
      mockRegQuery((_command, _args, _options, callback) => {
        callback(null, "InstallPath REG_SZ " + registryPath, "");
        return {} as ChildProcess;
      });
      expect(await clearRemovedGamePaths(service, title, {
        ...snapshot, config: { ...snapshot.config, state: "empty", path: null },
      })).toBe(true);
      expect(mocks.execFile.mock.calls.map((call) => call[1]).filter((args) => args[0] === "delete"))
        .toEqual([["delete", "HKCU\\Software\\DaumGames\\POE2", "/v", "InstallPath", "/f"]]);
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalledWith("gameInstallPaths", expect.anything());
    });

    it("keeps new files registered if they appear while Wine reads the same path again", async () => {
      mocks.powershellExecute.mockRejectedValue(new Error("no PowerShell"));
      const commands: string[] = [];
      mockRegQuery((_command, args, _options, callback) => {
        commands.push(args[0]);
        callback(null, "InstallPath REG_SZ " + registryPath, "");
        return {} as ChildProcess;
      });
      const unchanged = async () => commands.length < 2;
      expect(await clearRemovedGamePaths(service, title, snapshot, unchanged)).toBe(false);
      expect(commands).toEqual(["query", "query"]);
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    });

    it("does not remove a replacement detected by the Wine fallback's last query", async () => {
      mocks.powershellExecute.mockRejectedValue(new Error("no PowerShell"));
      const commands: string[] = [];
      mockRegQuery((_command, args, _options, callback) => {
        commands.push(args[0]);
        const path = commands.length === 1 ? registryPath : configPath;
        callback(null, "InstallPath REG_SZ " + path, "");
        return {} as ChildProcess;
      });
      expect(await remove()).toBe(false);
      expect(commands).toEqual(["query", "query"]);
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    });

    it("rejects mismatched or conflicting snapshots without a registry operation", async () => {
      expect(await clearRemovedGamePaths(service, "POE1", snapshot)).toBe(false);
      expect(await clearRemovedGamePaths(service, title, { ...snapshot, hasPathConflict: true })).toBe(false);
      expect(await clearRemovedGamePaths(service, title, {
        ...snapshot, registry: { ...snapshot.registry, registryPath: GAME_INSTALL_REGISTRY_MAP[service].POE1.path },
      })).toBe(false);
      expect(mocks.powershellExecute).not.toHaveBeenCalled();
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    });

    it.each(["", "__REG_VALUE_FOUND__", "__REG_KEY_MISSING__\nAccess denied"])(
      "preserves the saved path on an incomplete PowerShell read %j", async output => {
        mocks.powershellExecute.mockResolvedValue(read(output));
        expect(await clearRemovedGamePaths(service, title, {
          ...snapshot, registry: { ...snapshot.registry, state: "value-missing", path: null },
        })).toBe(false);
        expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
      },
    );

    it("preserves the config-only snapshot if Wine cannot verify absence", async () => {
      mocks.powershellExecute.mockRejectedValue(new Error("no PowerShell"));
      mockRegQuery((_command, _args, _options, callback) => {
        callback(Object.assign(new Error("denied"), { code: "1" }), "", "ERROR: Access is denied.");
        return {} as ChildProcess;
      });
      expect(await clearRemovedGamePaths(service, title, {
        ...snapshot, registry: { ...snapshot.registry, state: "key-missing", path: null },
      })).toBe(false);
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
      expect(mocks.execFile).toHaveBeenCalledOnce();
    });
  });

  it("logs both configured path and registry diagnostics when both fail", async () => {
    const stalePath = String.raw`C:\Old\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: stalePath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockRejectedValue(
      Object.assign(new Error("missing"), { code: "ENOENT" }),
    );
    mocks.powershellExecute.mockResolvedValue({
      stdout: "__REG_VALUE_MISSING__",
      stderr: "",
      code: 0,
    });

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("uninstalled");

    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("config=path-invalid"),
    );
    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("registry=value-missing"),
    );
  });

  it("returns uninstalled when a Kakao registry path does not contain PathOfExile_KG.exe", async () => {
    const installPath = String.raw`C:\Games\Path of Exile 2`;
    mocks.powershellExecute.mockResolvedValue({
      stdout: installPath,
      stderr: "",
      code: 0,
    });
    mocks.stat.mockRejectedValue(
      Object.assign(new Error("missing"), { code: "ENOENT" }),
    );

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("uninstalled");

    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("registry=path-invalid"),
    );
    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("PathOfExile_KG.exe missing"),
    );
  });

  it.each(["idle", "uninstalled", "install_check_blocked"])(
    "publishes %s for an explicit recovery recheck only", async (expected) => {
      const context = createContext({
        ...DEFAULT_CONFIG.gameInstallPaths,
        "Kakao Games": { POE1: "", POE2: "C:\\Games\\POE2" },
      });
      mocks.contextProviderGet.mockReturnValue(context);
      mocks.powershellExecute.mockResolvedValue({ stdout: "__REG_KEY_MISSING__", code: 0, stderr: "" });
      mocks.lstat.mockResolvedValue({});
      vi.mocked(eventBus.emit).mockClear();
      const original = await getGameInstallPathDiagnostics("Kakao Games", "POE2");
      expect(original.config.recoveryPending).toBe(true);
      expect(eventBus.emit).not.toHaveBeenCalled();
      const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
      if (expected !== "install_check_blocked") mocks.lstat.mockRejectedValue(missing);
      if (expected === "idle") mocks.stat.mockResolvedValue({ isFile: () => true, size: 100 });
      else mocks.stat.mockRejectedValue(missing);
      await getGameInstallPathDiagnostics("Kakao Games", "POE2", true);
      expect(eventBus.emit).toHaveBeenCalledExactlyOnceWith(
        EventType.GAME_STATUS_CHANGE, context,
        expect.objectContaining({ gameId: "POE2", serviceId: "Kakao Games", status: expected }),
      );
    },
  );

  it("defines registry and cached config slots for every supported service/game", () => {
    expect(Object.keys(GAME_INSTALL_REGISTRY_MAP).sort()).toEqual(
      [...SERVICE_CHANNELS].sort(),
    );
    expect(Object.keys(DEFAULT_CONFIG.gameInstallPaths).sort()).toEqual(
      [...SERVICE_CHANNELS].sort(),
    );
    expect(
      Object.keys(DEFAULT_CONFIG.gameInstallPathConflictResolutions).sort(),
    ).toEqual([...SERVICE_CHANNELS].sort());

    for (const serviceId of SERVICE_CHANNELS) {
      expect(Object.keys(GAME_INSTALL_REGISTRY_MAP[serviceId]).sort()).toEqual(
        [...ACTIVE_GAMES].sort(),
      );
      expect(
        Object.keys(DEFAULT_CONFIG.gameInstallPaths[serviceId]).sort(),
      ).toEqual([...ACTIVE_GAMES].sort());
      expect(
        Object.keys(
          DEFAULT_CONFIG.gameInstallPathConflictResolutions[serviceId],
        ).sort(),
      ).toEqual([...ACTIVE_GAMES].sort());

      for (const gameId of ACTIVE_GAMES) {
        const registryInfo = GAME_INSTALL_REGISTRY_MAP[serviceId][gameId];

        expect(
          registryInfo.path,
          `${serviceId}/${gameId} registry path is required`,
        ).not.toBe("");
        expect(
          registryInfo.key,
          `${serviceId}/${gameId} registry value name is required`,
        ).not.toBe("");
        expect(DEFAULT_CONFIG.gameInstallPaths[serviceId][gameId]).toBe("");
        expect(
          DEFAULT_CONFIG.gameInstallPathConflictResolutions[serviceId][gameId],
        ).toBeNull();
      }
    }
  });
});

function createContext(
  gameInstallPaths: {
    "Kakao Games": { POE1: string; POE2: string };
    GGG: { POE1: string; POE2: string };
  },
  gameInstallPathConflictResolutions = DEFAULT_CONFIG.gameInstallPathConflictResolutions,
) {
  return {
    getConfig: () => ({
      gameInstallPaths,
      gameInstallPathConflictResolutions,
    }),
  };
}
