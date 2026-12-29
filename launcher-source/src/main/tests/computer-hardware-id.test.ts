// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import {
  COMPUTER_HARDWARE_ID_KEY,
  COMPUTER_HARDWARE_ID_VALUE,
  LINUX_MACHINE_ID_PATHS,
  MACHINE_GUID_KEY,
  MACHINE_GUID_VALUE,
  ensureComputerHardwareId,
  hasNonEmptyComputerHardwareId,
  normalizeMachineGuid,
  normalizeMachineId,
  parseRegQueryValue,
  type ExecFileLike,
} from "../game/computer-hardware-id";

const SAMPLE_MACHINE_ID = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const SAMPLE_GUID = "{a1b2c3d4-e5f6-0718-293a-4b5c6d7e8f90}";
const FALLBACK_MACHINE_GUID = "11223344-5566-7788-99AA-BBCCDDEEFF00";
const FALLBACK_GUID = "{11223344-5566-7788-99aa-bbccddeeff00}";

function regFoundOutput(key: string, valueName: string, value: string): Buffer {
  return Buffer.from(`\r\n${key}\r\n    ${valueName}    REG_SZ    ${value}\r\n`, "utf8");
}

function makeExecFileMock(
  handler: (
    args: readonly string[],
    options: { windowsHide?: boolean; timeout?: number; encoding?: "buffer" },
  ) => {
    error?: (Error & { code?: number | string; stdout?: Buffer; stderr?: Buffer }) | null;
    stdout?: Buffer | string;
    stderr?: Buffer | string;
  },
) {
  return vi.fn<ExecFileLike>((_file, args, options, callback) => {
    const res = handler(args, options);
    callback(res.error ?? null, res.stdout ?? "", res.stderr ?? "");
  });
}

describe("computer-hardware-id helpers", () => {
  it("detects non-empty ComputerHardwareId values accurately", () => {
    expect(hasNonEmptyComputerHardwareId(undefined)).toBe(false);
    expect(hasNonEmptyComputerHardwareId(null)).toBe(false);
    expect(hasNonEmptyComputerHardwareId("")).toBe(false);
    expect(hasNonEmptyComputerHardwareId("   ")).toBe(false);
    expect(hasNonEmptyComputerHardwareId("{---}")).toBe(false);
    expect(hasNonEmptyComputerHardwareId(SAMPLE_GUID)).toBe(true);
  });

  it("normalizes valid 32-char machine-id and MachineGuid values and rejects invalid ones", () => {
    expect(normalizeMachineId(`  ${SAMPLE_MACHINE_ID}\n`)).toBe(SAMPLE_GUID);
    expect(normalizeMachineId("00000000000000000000000000000000")).toBeNull();
    expect(normalizeMachineId("a1b2c3d4-e5f6-0718-293a-4b5c6d7e8f90")).toBeNull();
    expect(normalizeMachineId("too-short")).toBeNull();

    expect(normalizeMachineGuid(FALLBACK_MACHINE_GUID)).toBe(FALLBACK_GUID);
    expect(normalizeMachineGuid(`{${FALLBACK_MACHINE_GUID}}`)).toBe(FALLBACK_GUID);
    expect(normalizeMachineGuid("00000000-0000-0000-0000-000000000000")).toBeNull();
    expect(normalizeMachineGuid("not-a-guid")).toBeNull();
  });

  it("parses reg query stdout including empty values", () => {
    expect(
      parseRegQueryValue(
        `\r\n${COMPUTER_HARDWARE_ID_KEY}\r\n    ${COMPUTER_HARDWARE_ID_VALUE}    REG_SZ    ${SAMPLE_GUID}\r\n`,
        COMPUTER_HARDWARE_ID_VALUE,
      ),
    ).toBe(SAMPLE_GUID);
    expect(
      parseRegQueryValue(
        `\r\n${COMPUTER_HARDWARE_ID_KEY}\r\n    ${COMPUTER_HARDWARE_ID_VALUE}    REG_SZ    \r\n`,
        COMPUTER_HARDWARE_ID_VALUE,
      ),
    ).toBe("");
    expect(parseRegQueryValue("", COMPUTER_HARDWARE_ID_VALUE)).toBeNull();
  });
});

describe("ensureComputerHardwareId", () => {
  it("skips on non-win32 platforms without touching registry or files", async () => {
    const execFile = vi.fn<ExecFileLike>();
    const readFile = vi.fn(async () => SAMPLE_MACHINE_ID);

    const result = await ensureComputerHardwareId({
      platform: "linux",
      execFile,
      readFile,
    });

    expect(result).toEqual({ status: "skipped-platform" });
    expect(execFile).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it("preserves an existing non-empty ComputerHardwareId without running reg add", async () => {
    const execFile = makeExecFileMock((args) => {
      expect(args).toEqual(["query", COMPUTER_HARDWARE_ID_KEY, "/v", COMPUTER_HARDWARE_ID_VALUE]);
      return {
        stdout: regFoundOutput(COMPUTER_HARDWARE_ID_KEY, COMPUTER_HARDWARE_ID_VALUE, SAMPLE_GUID),
      };
    });
    const readFile = vi.fn(async () => FALLBACK_MACHINE_GUID);

    const result = await ensureComputerHardwareId({
      platform: "win32",
      execFile,
      readFile,
    });

    expect(result).toEqual({ status: "preserved" });
    expect(execFile).toHaveBeenCalledOnce();
    expect(readFile).not.toHaveBeenCalled();
  });

  it.each([
    [
      "missing key/value (English Windows)",
      {
        error: Object.assign(new Error("exit 1"), {
          code: 1,
          stderr: Buffer.from("ERROR: The system was unable to find the specified registry key or value."),
        }),
      },
    ],
    [
      "missing value (Korean Wine CP949)",
      {
        error: Object.assign(new Error("exit 1"), {
          code: 1,
          // "reg: 지정한 레지스트리 값을 찾을 수 없습니다" in CP949 bytes
          stderr: Buffer.from([
            0x72, 0x65, 0x67, 0x3a, 0x20, 0xc1, 0xf6, 0xc1, 0xa4, 0xc7, 0xd1, 0x20,
            0xb7, 0xb9, 0xc1, 0xf6, 0xbd, 0xba, 0xc6, 0xae, 0xb8, 0xae, 0x20, 0xb0,
            0xaa, 0xc0, 0xbb, 0x20, 0xc3, 0xa3, 0xc0, 0xbb, 0x20, 0xbc, 0xf6, 0x20,
            0xbe, 0xf8, 0xbd, 0xc0, 0xb4, 0xcf, 0xb4, 0xd9,
          ]),
        }),
      },
    ],
    [
      "missing value (English Wine)",
      {
        error: Object.assign(new Error("exit 1"), {
          code: 1,
          stderr: Buffer.from("reg: Unable to find the specified registry value"),
        }),
      },
    ],
    [
      "empty string value",
      { stdout: regFoundOutput(COMPUTER_HARDWARE_ID_KEY, COMPUTER_HARDWARE_ID_VALUE, "") },
    ],
    [
      "braces and hyphens only",
      { stdout: regFoundOutput(COMPUTER_HARDWARE_ID_KEY, COMPUTER_HARDWARE_ID_VALUE, "{---}") },
    ],
  ])(
    "writes normalized Z:\\run\\host\\etc\\machine-id when ComputerHardwareId is %s",
    async (_label, queryResponse) => {
      const execFile = makeExecFileMock((args) => {
        if (args[0] === "query") return queryResponse;
        return { stdout: "The operation completed successfully." };
      });
      const readFile = vi.fn(async (filePath: string) => {
        if (filePath === LINUX_MACHINE_ID_PATHS[0]) return `  ${SAMPLE_MACHINE_ID}\n`;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });
      const warn = vi.fn();
      const log = vi.fn();

      const result = await ensureComputerHardwareId({
        platform: "win32",
        execFile,
        readFile,
        warn,
        log,
      });

      expect(result).toEqual({
        status: "written",
        source: "machine-id",
        value: SAMPLE_GUID,
      });
      expect(readFile).toHaveBeenCalledExactlyOnceWith(LINUX_MACHINE_ID_PATHS[0], "utf8");
      expect(execFile).toHaveBeenNthCalledWith(
        2,
        "reg.exe",
        [
          "add",
          COMPUTER_HARDWARE_ID_KEY,
          "/v",
          COMPUTER_HARDWARE_ID_VALUE,
          "/t",
          "REG_SZ",
          "/d",
          SAMPLE_GUID,
          "/f",
        ],
        { windowsHide: true, timeout: 5000 },
        expect.any(Function),
      );
      expect(warn).not.toHaveBeenCalled();
      const logs = JSON.stringify([warn.mock.calls, log.mock.calls]);
      expect(logs).not.toContain(SAMPLE_MACHINE_ID.toLowerCase());
      expect(logs).not.toContain(SAMPLE_GUID);
    },
  );

  it("falls back through Z:\\etc\\machine-id and Z:\\var\\lib\\dbus\\machine-id", async () => {
    const readOrder: string[] = [];
    const execFile = makeExecFileMock((args) => {
      if (args[0] === "query") {
        return {
          error: Object.assign(new Error("missing"), {
            code: 1,
            stderr: Buffer.from("reg: Unable to find the specified registry value"),
          }),
        };
      }
      return {};
    });

    const resultFromEtc = await ensureComputerHardwareId({
      platform: "win32",
      execFile,
      readFile: async (filePath) => {
        readOrder.push(filePath);
        if (filePath === LINUX_MACHINE_ID_PATHS[1]) return SAMPLE_MACHINE_ID;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });
    expect(resultFromEtc).toEqual({
      status: "written",
      source: "machine-id",
      value: SAMPLE_GUID,
    });
    expect(readOrder).toEqual([LINUX_MACHINE_ID_PATHS[0], LINUX_MACHINE_ID_PATHS[1]]);

    readOrder.length = 0;
    const resultFromDbus = await ensureComputerHardwareId({
      platform: "win32",
      execFile,
      readFile: async (filePath) => {
        readOrder.push(filePath);
        if (filePath === LINUX_MACHINE_ID_PATHS[2]) return `${SAMPLE_MACHINE_ID}\r\n`;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });
    expect(resultFromDbus).toEqual({
      status: "written",
      source: "machine-id",
      value: SAMPLE_GUID,
    });
    expect(readOrder).toEqual([...LINUX_MACHINE_ID_PATHS]);
  });

  it("falls back to HKLM\\Software\\Microsoft\\Cryptography\\MachineGuid when machine-ids are invalid or all-zero", async () => {
    const execFile = makeExecFileMock((args) => {
      if (args[0] === "query" && args[1] === COMPUTER_HARDWARE_ID_KEY) {
        return { stdout: regFoundOutput(COMPUTER_HARDWARE_ID_KEY, COMPUTER_HARDWARE_ID_VALUE, "") };
      }
      if (args[0] === "query" && args[1] === MACHINE_GUID_KEY) {
        return { stdout: regFoundOutput(MACHINE_GUID_KEY, MACHINE_GUID_VALUE, FALLBACK_MACHINE_GUID) };
      }
      return {};
    });
    const warn = vi.fn();
    const log = vi.fn();

    const result = await ensureComputerHardwareId({
      platform: "win32",
      execFile,
      readFile: async (filePath) => {
        if (filePath === LINUX_MACHINE_ID_PATHS[0]) return "00000000000000000000000000000000";
        if (filePath === LINUX_MACHINE_ID_PATHS[1]) return "invalid-format";
        return "1234";
      },
      warn,
      log,
    });

    expect(result).toEqual({
      status: "written",
      source: "machine-guid",
      value: FALLBACK_GUID,
    });
    expect(execFile).toHaveBeenNthCalledWith(
      3,
      "reg.exe",
      [
        "add",
        COMPUTER_HARDWARE_ID_KEY,
        "/v",
        COMPUTER_HARDWARE_ID_VALUE,
        "/t",
        "REG_SZ",
        "/d",
        FALLBACK_GUID,
        "/f",
      ],
      { windowsHide: true, timeout: 5000 },
      expect.any(Function),
    );
    const logs = JSON.stringify([warn.mock.calls, log.mock.calls]);
    expect(logs).not.toContain(FALLBACK_MACHINE_GUID.toLowerCase());
    expect(logs).not.toContain(FALLBACK_GUID);
  });

  it("does not write when initial reg query fails with access denied or timeout", async () => {
    const execFile = makeExecFileMock(() => ({
      error: Object.assign(new Error("denied"), {
        code: 1,
        stderr: Buffer.from("ERROR: Access is denied."),
      }),
    }));
    const warn = vi.fn();

    const result = await ensureComputerHardwareId({
      platform: "win32",
      execFile,
      readFile: async () => SAMPLE_MACHINE_ID,
      warn,
    });

    expect(result).toEqual({ status: "query-failed" });
    expect(execFile).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("fails safely with warning when no valid source exists or reg add fails", async () => {
    const warnNoSource = vi.fn();
    const execNoSource = makeExecFileMock((args) => {
      if (args[1] === MACHINE_GUID_KEY) {
        return {
          stdout: regFoundOutput(
            MACHINE_GUID_KEY,
            MACHINE_GUID_VALUE,
            "00000000-0000-0000-0000-000000000000",
          ),
        };
      }
      return {
        error: Object.assign(new Error("missing"), {
          code: 1,
          stderr: Buffer.from("reg: Unable to find the specified registry value"),
        }),
      };
    });

    await expect(
      ensureComputerHardwareId({
        platform: "win32",
        execFile: execNoSource,
        readFile: async () => {
          throw new Error("unreadable");
        },
        warn: warnNoSource,
      }),
    ).resolves.toEqual({ status: "no-source" });
    expect(warnNoSource).toHaveBeenCalledOnce();

    const warnWriteFail = vi.fn();
    const execWriteFail = makeExecFileMock((args) => {
      if (args[0] === "query") {
        return {
          error: Object.assign(new Error("missing"), {
            code: 1,
            stderr: Buffer.from("reg: Unable to find the specified registry value"),
          }),
        };
      }
      return { error: Object.assign(new Error("write denied"), { code: 1 }) };
    });

    await expect(
      ensureComputerHardwareId({
        platform: "win32",
        execFile: execWriteFail,
        readFile: async () => SAMPLE_MACHINE_ID,
        warn: warnWriteFail,
      }),
    ).resolves.toEqual({ status: "write-failed" });
    expect(warnWriteFail).toHaveBeenCalledOnce();
  });
});
