import * as childProcess from "node:child_process";
import * as fsPromises from "node:fs/promises";

import { logger } from "../utils/logger";

export const COMPUTER_HARDWARE_ID_KEY =
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\SystemInformation";
export const COMPUTER_HARDWARE_ID_VALUE = "ComputerHardwareId";
export const MACHINE_GUID_KEY = "HKLM\\Software\\Microsoft\\Cryptography";
export const MACHINE_GUID_VALUE = "MachineGuid";
export const LINUX_MACHINE_ID_PATHS = [
  "Z:\\run\\host\\etc\\machine-id",
  "Z:\\etc\\machine-id",
  "Z:\\var\\lib\\dbus\\machine-id",
] as const;

const REG_TIMEOUT_MS = 5000;
const HEX_32_PATTERN = /^[0-9a-fA-F]{32}$/;
const ALL_ZERO_HEX = "00000000000000000000000000000000";
const REG_QUERY_FATAL_PATTERN =
  /access is denied|액세스가 거부|unable to access|invalid syntax|잘못된 구문/i;

type ExecFileError = Error & {
  code?: number | string;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
};

type ExecFileCallback = (
  error: ExecFileError | null,
  stdout: string | Buffer,
  stderr: string | Buffer,
) => void;

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: {
    windowsHide?: boolean;
    timeout?: number;
    encoding?: "buffer";
  },
  callback: ExecFileCallback,
) => unknown;

export interface EnsureComputerHardwareIdDeps {
  platform?: NodeJS.Platform;
  execFile?: ExecFileLike;
  readFile?: (filePath: string, encoding: "utf8") => Promise<string>;
  warn?: (message: string) => void;
  log?: (message: string) => void;
}

export type EnsureComputerHardwareIdResult =
  | { status: "skipped-platform" }
  | { status: "preserved" }
  | { status: "query-failed" }
  | { status: "no-source" }
  | { status: "write-failed" }
  | { status: "written"; source: "machine-id" | "machine-guid"; value: string };

type RegQueryResult =
  | { state: "found"; value: string }
  | { state: "missing" }
  | { state: "failed"; error: string };

function formatGuid(hex32: string): string {
  const lower = hex32.toLowerCase();
  return `{${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20, 32)}}`;
}

export function hasNonEmptyComputerHardwareId(
  value: string | null | undefined,
): boolean {
  return !!value && value.replace(/[{}\-\s]/g, "").length > 0;
}

export function normalizeMachineId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!HEX_32_PATTERN.test(trimmed)) return null;
  if (trimmed.toLowerCase() === ALL_ZERO_HEX) return null;
  return formatGuid(trimmed);
}

export function normalizeMachineGuid(raw: string): string | null {
  const cleaned = raw.trim().replace(/[{}-]/g, "");
  if (!HEX_32_PATTERN.test(cleaned)) return null;
  if (cleaned.toLowerCase() === ALL_ZERO_HEX) return null;
  return formatGuid(cleaned);
}

function toOutputString(value: string | Buffer | undefined): string {
  if (!Buffer.isBuffer(value)) return value ?? "";
  const utf8 = value.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("euc-kr", { fatal: true }).decode(value);
  } catch {
    return utf8;
  }
}

export function parseRegQueryValue(
  stdout: string,
  valueName: string,
): string | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    const match = line.match(/^(.*?)\s+REG_(\w+)(?:\s+(.*))?$/i);
    if (!match) continue;
    if (match[1].toLowerCase() === valueName.toLowerCase()) {
      return (match[3] ?? "").trim();
    }
  }
  return null;
}

function queryRegistryValue(
  execFileFn: ExecFileLike,
  regKey: string,
  valueName: string,
): Promise<RegQueryResult> {
  return new Promise<RegQueryResult>((resolve) => {
    try {
      execFileFn(
        "reg.exe",
        ["query", regKey, "/v", valueName],
        { windowsHide: true, timeout: REG_TIMEOUT_MS, encoding: "buffer" },
        (error, stdout, stderr) => {
          const failure = error as ExecFileError | null;
          const output = toOutputString(stdout || failure?.stdout).trim();
          const diagnostic = toOutputString(stderr || failure?.stderr).trim();
          if (failure || diagnostic) {
            const combined = [output, diagnostic].filter(Boolean).join("\n");
            if (
              String(failure?.code) === "1" &&
              !REG_QUERY_FATAL_PATTERN.test(combined)
            ) {
              resolve({ state: "missing" });
            } else {
              resolve({
                state: "failed",
                error: diagnostic || failure?.message || "reg query failed",
              });
            }
            return;
          }
          if (output.includes("\0") || output.includes("\uFFFD")) {
            resolve({ state: "failed", error: "Unreadable reg.exe output" });
            return;
          }
          const value = parseRegQueryValue(output, valueName);
          if (value === null) {
            resolve({ state: "missing" });
            return;
          }
          resolve({ state: "found", value });
        },
      );
    } catch (error) {
      resolve({
        state: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

function writeRegistrySz(
  execFileFn: ExecFileLike,
  regKey: string,
  valueName: string,
  value: string,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      execFileFn(
        "reg.exe",
        ["add", regKey, "/v", valueName, "/t", "REG_SZ", "/d", value, "/f"],
        { windowsHide: true, timeout: REG_TIMEOUT_MS },
        (error) => resolve(!error),
      );
    } catch {
      resolve(false);
    }
  });
}

export async function ensureComputerHardwareId(
  deps: EnsureComputerHardwareIdDeps = {},
): Promise<EnsureComputerHardwareIdResult> {
  const warn = deps.warn ?? ((message: string) => logger.warn(message));
  const log = deps.log ?? ((message: string) => logger.log(message));

  try {
    const platform = deps.platform ?? process.platform;
    if (platform !== "win32") {
      return { status: "skipped-platform" };
    }

    const execFileFn =
      deps.execFile ?? (childProcess.execFile as unknown as ExecFileLike);
    if (typeof execFileFn !== "function") {
      warn(
        "[ComputerHardwareId] execFile unavailable; skipping registry check.",
      );
      return { status: "query-failed" };
    }

    const readFileFn =
      deps.readFile ??
      ((filePath: string, encoding: "utf8") =>
        fsPromises.readFile(filePath, encoding));

    const current = await queryRegistryValue(
      execFileFn,
      COMPUTER_HARDWARE_ID_KEY,
      COMPUTER_HARDWARE_ID_VALUE,
    );
    if (current.state === "failed") {
      warn(
        "[ComputerHardwareId] Failed to query ComputerHardwareId; leaving registry unchanged.",
      );
      return { status: "query-failed" };
    }
    if (
      current.state === "found" &&
      hasNonEmptyComputerHardwareId(current.value)
    ) {
      return { status: "preserved" };
    }

    let candidate: string | null = null;
    let source: "machine-id" | "machine-guid" | null = null;

    for (const candidatePath of LINUX_MACHINE_ID_PATHS) {
      try {
        const raw = await readFileFn(candidatePath, "utf8");
        const normalized = normalizeMachineId(raw);
        if (normalized) {
          candidate = normalized;
          source = "machine-id";
          break;
        }
      } catch {
        // Continue to next candidate path.
      }
    }

    if (!candidate) {
      const guidResult = await queryRegistryValue(
        execFileFn,
        MACHINE_GUID_KEY,
        MACHINE_GUID_VALUE,
      );
      if (guidResult.state === "found") {
        const normalized = normalizeMachineGuid(guidResult.value);
        if (normalized) {
          candidate = normalized;
          source = "machine-guid";
        }
      }
    }

    if (!candidate || !source) {
      warn(
        "[ComputerHardwareId] No valid machine-id or MachineGuid found; continuing without writing.",
      );
      return { status: "no-source" };
    }

    const wrote = await writeRegistrySz(
      execFileFn,
      COMPUTER_HARDWARE_ID_KEY,
      COMPUTER_HARDWARE_ID_VALUE,
      candidate,
    );
    if (!wrote) {
      warn(
        "[ComputerHardwareId] Failed to write ComputerHardwareId; continuing without blocking starter.",
      );
      return { status: "write-failed" };
    }

    log(`[ComputerHardwareId] Populated missing ComputerHardwareId from ${source}.`);
    return { status: "written", source, value: candidate };
  } catch {
    warn(
      "[ComputerHardwareId] Unexpected error while ensuring ComputerHardwareId; continuing.",
    );
    return { status: "query-failed" };
  }
}
