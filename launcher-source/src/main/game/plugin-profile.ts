import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { parse, stringify } from "smol-toml";

type Mode = "mako" | "lsfg";
type Snapshot = { file: string; after: string | undefined };
type Change = Snapshot & { before: string | undefined; after: string };
const processes = ["PathOfExile_KG.exe", "PathOfExile_x64_KG.exe"];
const label = "POE2 Launcher";

async function read(file: string) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw new Error("unsupported profile file");
    const bytes = await fs.readFile(file);
    if (!isUtf8(bytes)) throw new Error("invalid profile encoding");
    return bytes.toString("utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

async function replace(
  { file, before, after }: Change,
  dependencies: readonly Snapshot[] = [],
) {
  if (Buffer.byteLength(after) > 1024 * 1024)
    throw new Error("oversized plugin settings");
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await fs.writeFile(tmp, after, { flag: "wx", mode: 0o600 });
    // Decky can rewrite an earlier sidecar while we stage the final TOML.
    for (const saved of dependencies) {
      if ((await read(saved.file)) !== saved.after)
        throw new Error("plugin settings changed");
    }
    if ((await read(file)) !== before)
      throw new Error("plugin settings changed");
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

// Steam GameIDs exceed JS's safe integer range. Preserve the original numeric
// token even when it belongs to an unrelated game in a shared JSON file.
function keepLargeIds(
  _key: string,
  value: unknown,
  context?: { source?: string },
) {
  if (typeof value !== "number" || Math.abs(value) <= Number.MAX_SAFE_INTEGER)
    return value;
  const source = context?.source;
  if (!source || !("rawJSON" in JSON) || typeof JSON.rawJSON !== "function")
    throw new Error("unsupported large numeric plugin setting");
  const raw = JSON.rawJSON(source);
  return { toString: () => source, toJSON: () => raw };
}

async function sidecar(file: string) {
  const before = await read(file);
  const data =
    before === undefined
      ? { version: 1, profiles: {} }
      : JSON.parse(before, keepLargeIds);
  if (
    data?.version !== 1 ||
    !data.profiles ||
    typeof data.profiles !== "object" ||
    Array.isArray(data.profiles)
  )
    throw new Error("unsupported plugin metadata");
  return { file, before, data };
}

// Serialize overlapping startup requests, including a retry after cancellation.
// No timers or profile data are retained once preparation finishes.
const pending = new Map<string, Promise<string | undefined>>();
export async function ensurePluginProfile(dir: string, mode: Mode, id: string) {
  const task = (pending.get(dir) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => prepareProfile(dir, mode, id));
  pending.set(dir, task);
  try {
    return await task;
  } finally {
    if (pending.get(dir) === task) pending.delete(dir);
  }
}

// Run once before handing off to Proton. Never regenerate Decky's wrapper or
// rewrite a profile when the plugin already owns the game's identity.
async function prepareProfile(dir: string, mode: Mode, id: string) {
  if (!/^[1-9]\d{0,9}$/.test(id) || Number(id) >= 0xffffffff) return;
  const file = join(dir, "conf.toml");
  const before = await read(file);
  if (before === undefined) return;
  // Preserve TOML 1.0 vs 1 and integers larger than Number.MAX_SAFE_INTEGER.
  const config = parse(before, { integersAsBigInt: true });
  if (config.version !== 2n) return;
  const profiles = config.profile === undefined ? [] : config.profile;
  if (!Array.isArray(profiles)) return;
  const names = new Set<string>();
  const mako = mode === "mako";
  const meta = mako
    ? await sidecar(join(dir, "profile-metadata.json"))
    : undefined;
  const ids = new Set([id, String(Number(id) | 0)]);
  let source: object | undefined;
  let otherShortcut = false;
  let bound: string | undefined;
  let manual = false;
  for (const row of profiles) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    const name = "name" in row ? row.name : mako ? "mako" : "";
    if (typeof name !== "string" || names.has(name)) return;
    names.add(name);
    const match = "active_in" in row ? row.active_in : [];
    const entries = (Array.isArray(match) ? match : [match]).flatMap((value) =>
      String(value)
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    );
    if (!mako && entries.some((item) => ids.has(item))) return;
    if (name === (mako ? "mako" : "") && (mako || !entries.length))
      source = row;
    if (!mako) continue;

    const owner = String(meta?.data.profiles[name]?.steam_app_id ?? "").trim();
    const matchesExe = entries.some((item) =>
      processes.some((exe) => exe.toLowerCase() === item.toLowerCase()),
    );
    if (ids.has(owner)) bound = name;
    else if (owner && matchesExe) otherShortcut = true;
    else if (!owner && (matchesExe || entries.some((item) => ids.has(item))))
      manual = true;
  }
  // Only disambiguate identical executable names across separate Steam shortcuts.
  // For normal launches Decky stays in control of profile selection.
  if (bound) return otherShortcut ? bound : undefined;
  if (manual) return;
  // LSFG-VK 2 can save only [global] or named games. Missing fields
  // inherit the engine defaults, never copy a different game's options.
  if (!source && (mako || !config.global || typeof config.global !== "object"))
    return;

  const changes: Change[] = [];
  const wrapper = mako
    ? await sidecar(join(dir, "profile-wrapper-settings.json"))
    : undefined;
  // A process exit after the JSON renames can leave a Steam binding with
  // no TOML row. Resume only our own recognizable, unambiguous binding.
  const snapshots: Snapshot[] = [];
  let name = label;
  if (meta && wrapper) {
    const incomplete = Object.entries(meta.data.profiles).filter(
      ([key, entry]) =>
        !names.has(key) &&
        /^POE2 Launcher(?:-[2-9]|-[1-9]\d+)?$/.test(key) &&
        entry &&
        typeof entry === "object" &&
        "kind" in entry &&
        entry.kind === "game" &&
        "steam_app_id" in entry &&
        ids.has(String(entry.steam_app_id)) &&
        "captured_processes" in entry &&
        JSON.stringify(entry.captured_processes) === JSON.stringify(processes),
    );
    if (incomplete.length > 1) throw new Error("ambiguous MAKO bindings");
    if (incomplete.length === 1) {
      name = incomplete[0][0];
      snapshots.push({ file: meta.file, after: meta.before });
    } else {
      for (const extra of [meta, wrapper])
        Object.keys(extra.data.profiles).forEach((key) => names.add(key));
      for (let i = 2; names.has(name); i++) name = label + "-" + i;
      meta.data.profiles[name] = {
        display_name: name,
        kind: "game",
        steam_app_id: id,
        captured_processes: processes,
      };
      changes.push({
        file: meta.file,
        before: meta.before,
        after: JSON.stringify(meta.data, null, 2) + "\n",
      });
    }
    if (
      wrapper.data.profiles.mako &&
      !Object.hasOwn(wrapper.data.profiles, name)
    ) {
      wrapper.data.profiles[name] = wrapper.data.profiles.mako;
      changes.push({
        file: wrapper.file,
        before: wrapper.before,
        after: JSON.stringify(wrapper.data, null, 2) + "\n",
      });
    } else {
      snapshots.push({ file: wrapper.file, after: wrapper.before });
    }
  } else {
    for (let i = 2; names.has(name); i++)
      name = label + " (" + id + "-" + i + ")";
  }
  const clone = {
    ...source,
    name,
    active_in: mako ? processes : [id],
  };
  // TOML cannot mix profile = [...] with [[profile]]. A nested array asks
  // the serializer for an inline table, preserving types and escaped strings.
  const inline = /^[ \t]*(?:profile|"profile"|'profile')[ \t]*=[ \t]*\[/m;
  let after: string;
  if (
    config.profile !== undefined &&
    inline.test(before) &&
    !/^[ \t]*\[\[[ \t]*(?:profile|"profile"|'profile')[ \t]*\]\]/m.test(before)
  ) {
    const array = stringify({ profile: [[clone]] }, { numbersAsFloat: true });
    const item = array.slice(array.indexOf("{"), array.lastIndexOf("}") + 1);
    after = before.replace(inline, (opening) => opening + item + ",");
    const check = parse(after, { integersAsBigInt: true });
    // A declaration lookalike could occur in a comment or multiline string.
    if (
      !Array.isArray(check.profile) ||
      check.profile.length !== profiles.length + 1
    )
      throw new Error("invalid inline profile insert");
    check.profile.shift();
    if (!isDeepStrictEqual(check, config))
      throw new Error("invalid inline profile insert");
  } else {
    after =
      before + "\n" + stringify({ profile: [clone] }, { numbersAsFloat: true });
    const check = parse(after, { integersAsBigInt: true });
    if (
      !Array.isArray(check.profile) ||
      check.profile.length !== profiles.length + 1
    )
      throw new Error("invalid profile append");
  }
  changes.push({ file, before, after });

  // Commit the renderer config last. Roll back only our own unchanged writes.
  const done: Change[] = [];
  try {
    for (const change of changes) {
      await replace(change, [...snapshots, ...done]);
      done.push(change);
    }
  } catch (e) {
    for (const change of done.reverse()) {
      try {
        if ((await read(change.file)) !== change.after) continue;
        if (change.before === undefined) await fs.unlink(change.file);
        else
          await replace({
            ...change,
            before: change.after,
            after: change.before,
          });
      } catch {
        /* concurrent edits take precedence */
      }
    }
    throw e;
  }
  return otherShortcut ? name : undefined;
}
