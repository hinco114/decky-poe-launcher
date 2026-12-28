import * as fs from "node:fs/promises";
import * as path from "node:path";

import { app } from "electron";

import { fsrLiteOverrides } from "./fsr-lite";
import { ensurePluginProfile } from "./plugin-profile";
import { storageSuffix } from "./script-log";
import { getFrameGenerationMode } from "../../shared/frame-generation";
import { isWineEnvironment } from "../utils/wine";

import type { AppConfig } from "../../shared/types";

// AppData can be redirected to a mapped drive. Only C: has drive_c
// guaranteed by the prefix. Z: already exposes the host filesystem.
function hostFile(target: string, prefix: string | undefined) {
  if (!prefix?.startsWith("/") || !/^[A-Za-z]:\\/.test(target))
    throw new Error("게임 실행 스크립트의 Proton 경로를 확인하지 못했습니다.");
  const drive = target[0].toLowerCase();
  const suffix = target.slice(3).replace(/\\/g, "/");
  if (drive === "z") return "/" + suffix;
  const root = drive === "c" ? "drive_c" : "dosdevices/" + drive + ":";
  return prefix.replace(/\/$/, "") + "/pfx/" + root + "/" + suffix;
}

type Engine = "off" | "lsfg" | "mako";

// Decky indexes non-Steam games by the unsigned high word of a shortcut GameID.
function shortcutId(env: NodeJS.ProcessEnv) {
  const id = env.SteamGameId;
  if (id && /^\d{1,20}$/.test(id)) {
    const value = BigInt(id);
    const app = value >> 32n;
    if ((value & 0xffffffffn) === 0x02000000n && app >= 0x80000000n && app < 0xffffffffn)
      return String(app);
  }
  for (const raw of [env.SteamAppId, env.STEAM_COMPAT_APP_ID]) {
    if (!raw || !/^-?[1-9]\d{0,9}$/.test(raw)) continue;
    const value = Number(raw);
    // Steam's invalid ID is all ones in either signed or unsigned form.
    if (value >= -0x80000000 && value !== -1 && value < 0xffffffff) return String(value >>> 0);
  }
}

function pluginHome() {
  const base = process.env.POE_LAUNCHER_BASE ?? "";
  const linuxHome = process.env.HOME?.startsWith("/") ? process.env.HOME :
    base.startsWith("/") && base.endsWith("/Applications/POE2-Launcher")
      ? path.posix.dirname(path.posix.dirname(base)) : "";
  return linuxHome && "Z:" + linuxHome;
}

async function pluginCommand(mode: Exclude<Engine, "off">) {
  const home = pluginHome();
  const names = mode === "mako" ? [".local/bin/mako-run", ".local/bin/mako-launch"] : [".lsfg"];
  if (home) {
    for (const name of names) {
      const file = path.win32.join(home, name);
      const info = await fs.stat(file).catch(() => null);
      if (info?.isFile() && info.size !== 0) return file.slice(2).replace(/\\/g, "/");
    }
    // Decky LSFG-VK uses the global implicit layer with Steam AppID matching.
    // The .lsfg wrapper is optional and only needed for per-game workarounds.
    if (mode === "lsfg") {
      // Steam Linux Runtime 4 relocates the manifest into pressure-vessel
      // overrides, leaving the original manifest directory empty.
      for (const source of [".local/share/vulkan/implicit_layer.d/VkLayer_LSFGVK_frame_generation.json",
        ".local/lib/liblsfg-vk-layer.so"]) {
        const info = await fs.stat(path.win32.join(home, source)).catch(() => null);
        if (info?.isFile() && info.size !== 0) return undefined;
      }
    }
  }
  throw new Error((mode === "mako" ? "MAKO" : "LSFG-VK") +
    " 실행 파일을 찾지 못했습니다. Decky 플러그인에서 설치 상태와 POE2 Launcher 프로필을 확인하거나 해당 버튼을 끄세요.");
}

export function createFrameGenerationEnvironment(
  inherited: NodeJS.ProcessEnv,
  config: AppConfig,
): NodeJS.ProcessEnv {
  const env = { ...inherited };
  env.WINEDLLOVERRIDES = fsrLiteOverrides(
    inherited.WINEDLLOVERRIDES,
    config.activeGame === "POE2" && config.fsrLiteEnabled === true,
  );
  for (const key of Object.keys(env)) {
    if (/^(?:ENABLE_|DISABLE_)?(?:LSFG|MAKO)/i.test(key)) {
      delete env[key];
    }
  }
  env.DISABLE_LSFG = "1";
  env.DISABLE_LSFGVK = "1";
  env.DISABLE_LSFGVK_EXPERIMENTAL = "1";
  env.DISABLE_MAKO = "1";
  env.DISABLE_MAKO_SPATIAL_SCALING = "1";
  const mode = getFrameGenerationMode(config);
  if (mode === "lsfg") {
    delete env.DISABLE_LSFG;
    delete env.DISABLE_LSFGVK;
    delete env.DISABLE_LSFGVK_EXPERIMENTAL;
  } else if (mode === "mako") {
    delete env.DISABLE_MAKO;
    delete env.DISABLE_MAKO_SPATIAL_SCALING;
  }
  delete env.ENABLE_GAMESCOPE_WSI;
  if (mode !== "off") {
    const id = shortcutId(inherited);
    if (id) env.SteamAppId = id;
  }
  return env;
}

export async function prepareFrameGeneration(
  config: AppConfig,
  executablePath: string,
  isolatePatch = false,
): Promise<{
  env: NodeJS.ProcessEnv;
  helper?: string;
  engine?: Engine;
  workingDirectory?: string;
}> {
  if (!isWineEnvironment()) return { env: { ...process.env } };
  const env = createFrameGenerationEnvironment(process.env, config);
  if (isolatePatch && config.activeGame === "POE2" && config.fsrLiteEnabled === true) {
    // Scope the override to this Proton child and its generated Linux helper.
    // The next launch rebuilds both from scratch, including after cancellation.
    env.WINEDLLOVERRIDES = env.WINEDLLOVERRIDES!.replace(/dxgi=n,b$/, "dxgi=b");
  }
  const mode = getFrameGenerationMode(config);
  const launch = await prepareUnixHelper(env, executablePath, config.activeGame, mode);
  return { ...launch, engine: mode };
}

async function resolveProton(env: NodeJS.ProcessEnv) {
  const candidates = new Set<string>();
  if (env.POE_PROTON_PATH?.startsWith("/")) candidates.add(env.POE_PROTON_PATH);
  const pinned = env.POE_PROTON_PINNED === "1";
  if (!pinned) {
    for (const directory of (env.STEAM_COMPAT_TOOL_PATHS ?? "").split(":")) {
      if (directory.startsWith("/")) candidates.add(path.posix.join(directory, "proton"));
    }
  }
  for (const candidate of candidates) {
    try {
      const file = await fs.stat("Z:" + candidate.replace(/\//g, "\\"));
      if (file.isFile() && file.size !== 0) return candidate;
    } catch {
      // A tool may have moved to another Steam library since installation.
    }
  }
  if (pinned) throw new Error(
    "런처와 같은 Proton을 찾지 못했습니다. Steam 호환 설정에서 설치된 Proton을 선택하거나 강제 지정을 해제하고 런처를 다시 실행하세요.",
  );
  throw new Error(
    "Proton 실행 파일을 찾지 못했습니다. Decky에서 런처 설치/복구를 누른 뒤 Steam 라이브러리의 POE2 Launcher로 실행해 주세요.",
  );
}

export async function prepareUnixHelper(
  env: NodeJS.ProcessEnv,
  executablePath: string,
  game: AppConfig["activeGame"],
  mode: Engine = "off",
) {
  env.POE_PROTON_PATH = await resolveProton(env);
  const directory = path.join(app.getPath("userData"), "frame-generation");
  const target = path.join(directory, "launch.sh");
  const prefix = env.STEAM_COMPAT_DATA_PATH ?? "";
  const helper = hostFile(target, prefix);
  const gameDirectory = path.win32.dirname(executablePath);
  if (!/^[A-Za-z]:\\/.test(gameDirectory)) {
    throw new Error("게임 작업 폴더의 Linux 경로를 확인하지 못했습니다.");
  }
  const workingDirectory = hostFile(gameDirectory, prefix);
  const plugin = mode === "off" ? undefined : await pluginCommand(mode);
  const id = shortcutId(env);
  const home = pluginHome();
  let disambiguatedProfile: string | undefined;
  if (mode !== "off" && id && home) {
    const dir = path.win32.join(home, ".config", mode === "mako" ? "mako-render" : "lsfg-vk");
    try {
      disambiguatedProfile = await ensurePluginProfile(dir, mode, id);
    } catch {
      console.warn("[FrameGeneration] Could not prepare " + mode + " profile; keeping plugin settings");
    }
  }
  const exports = Object.entries(env)
    .filter(
      ([key]) =>
        /^(?:DISABLE_LSFG|DISABLE_LSFGVK|DISABLE_LSFGVK_EXPERIMENTAL|DISABLE_MAKO|DISABLE_MAKO_SPATIAL_SCALING|POE_PROTON_PATH|WINEDLLOVERRIDES)$/.test(key) ||
        (env.POE_PROTON_PINNED === "1" && key === "STEAM_COMPAT_DATA_PATH") ||
        (mode !== "off" && key === "SteamAppId" && shortcutId(env) === env[key]),
    )
    .map(
      ([key, value]) =>
        `export ${key}='${String(value).replace(/'/g, "'\\''")}'`,
    );
  const base = env.POE_LAUNCHER_BASE ?? "";
  const restorePages = env.POE_LAUNCHER_THP_DISABLED === "1" &&
    base.startsWith("/") && !base.includes("\n");
  const command = (plugin ? '"$plugin" ' : "") + '"${POE_PROTON_PATH:?}" run "$@"';
  const script = [
    "#!/bin/bash",
    "set -e",
    'cd -- "$1"',
    "shift",
    "unset ENABLE_GAMESCOPE_WSI",
    // Enumerate names only. Multiline environment values are not assignments.
    'for key in "${!LSFG@}" "${!ENABLE_LSFG@}" "${!DISABLE_LSFG@}" "${!MAKO@}" "${!ENABLE_MAKO@}" "${!DISABLE_MAKO@}"; do',
    '  unset -v "$key"',
    "done",
    ...exports,
    ...(mode === "mako" && disambiguatedProfile && !/[\r\n\0]/.test(disambiguatedProfile)
      ? [`export MAKO_PROFILE='${disambiguatedProfile.replace(/'/g, "'\\''")}'`]
      : []),
    ...(plugin ? [
      `plugin='${plugin.replace(/'/g, "'\\''")}'`,
      '[[ -x "$plugin" ]] || { echo "Frame generation wrapper unavailable" >&2; exit 126; }',
    ] : []),
    `storage="$0${storageSuffix(game)}"`,
    '  (tmp=$(mktemp "$storage.XXXXXX") && (findmnt -n -o FSTYPE -T . || stat -f -c %T .) > "$tmp" && mv -fT -- "$tmp" "$storage") 2>/dev/null || true',
    ...(restorePages
      ? [
          `memory_helper='${base.replace(/'/g, "'\\''")}/launcher/resources/launch_memory.py'`,
          'if [[ -f "$memory_helper" && -x /usr/bin/python3 ]]; then',
          '  export POE_LAUNCHER_THP_DISABLED=1',
          '  exec /usr/bin/python3 -I -S "$memory_helper" game ' + command,
          'fi',
          'unset POE_LAUNCHER_THP_DISABLED',
        ]
      : []),
    'exec ' + command,
    "",
  ].join("\n");
  await fs.mkdir(directory, { recursive: true });
  try {
    await fs.writeFile(target + ".tmp", script, "utf8");
    await fs.rename(target + ".tmp", target);
  } catch (error) {
    await fs.rm(target + ".tmp", { force: true }).catch(() => {});
    throw error;
  }
  return { env, helper, workingDirectory };
}
