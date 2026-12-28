import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { RECOVERY_MESSAGE, REMOVAL_STAGE } from "./removal-state";
import { GAME_CLIENTS } from "../utils/game-process-context";
import { sameInstallDirectory } from "../utils/install-path";
import { verifyWindowsBinary } from "../utils/windows-binary";

import type { GameInstallPathDiagnostics } from "../../shared/types";

export class RemovalError extends Error {
  constructor(message: string, readonly deferPatch = false) {
    super(message);
  }
}

const changed = "설치 경로나 파일이 변경되었습니다. 삭제할 게임을 다시 확인해 주세요.";
const unsafe = "전용 게임 폴더를 확인할 수 없습니다. 설치 경로와 연결된 폴더를 확인해 주세요.";
const shared = "다른 게임이나 서비스와 설치 경로가 겹칩니다. 각 게임의 전용 폴더를 지정해 주세요.";

// Both titles use the same client and pack names. Never authorize removal by
// executable name alone, or by a substring in a parent (e.g. the prefix name).
function checkPath(folder: string, game: "POE1" | "POE2") {
  if (/(?:^|[\\/])steamapps[\\/]common(?:[\\/]|$)/i.test(folder))
    throw new RemovalError("Steam 라이브러리에 설치된 게임은 Steam에서 제거해 주세요.");
  const name = path.basename(folder);
  const matches = game === "POE1" ? /^(?:path ?of ?exile(?: ?1)?|poe1)$/i : /^(?:path ?of ?exile ?2|poe2)$/i;
  if (
    !path.isAbsolute(folder) ||
    (process.platform === "win32" && !/^[a-z]:\\[^:]+$/i.test(folder)) ||
    folder !== path.resolve(folder) ||
    /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(folder) ||
    !matches.test(name)
  ) throw new RemovalError(unsafe);
}

function ancestors(folder: string) {
  const result: string[] = [];
  for (let dir = folder; dir !== path.dirname(dir); dir = path.dirname(dir))
    result.push(dir);
  return result.reverse();
}

async function directoryId(dir: string) {
  const stat = await fs.lstat(dir, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino)
    throw new RemovalError(unsafe);
  return [stat.dev, stat.ino].join(":");
}

async function folderIdentity(folder: string) {
  // Refuse junctions in the path as well as a linked leaf directory.
  const ids = [];
  for (const dir of ancestors(folder)) ids.push(await directoryId(dir));
  return ids.join("/");
}

async function inspectFolders(folder: string, registryPath: string | null, game: "POE1" | "POE2") {
  // A drive alias may hide Steam ownership in either registration. Validate
  // both spellings and their real paths before trusting a shared directory ID.
  const paths = new Set([folder]);
  if (registryPath) paths.add(registryPath);
  for (const dir of [...paths]) {
    checkPath(dir, game);
    const real = await fs.realpath(dir);
    checkPath(real, game);
    paths.add(real);
  }
  const identities = await Promise.all([...paths].map(folderIdentity));
  if (new Set(identities.map(id => id.split("/").at(-1))).size !== 1)
    throw new RemovalError(changed);
  return { paths, identities };
}

async function checkOverlap(folder: string, other: string) {
  if (!path.isAbsolute(other)) throw new RemovalError(unsafe);
  // Compare directory identities too. In Proton the same library may appear
  // under both a drive letter and Z:\, even if their strings share no prefix.
  const parents = ancestors(folder);
  const others = ancestors(other);
  if (!others.length) throw new RemovalError(shared);
  for (const dir of parents)
    if (await sameInstallDirectory(dir, other)) throw new RemovalError(shared);
  for (const dir of others.slice(0, -1))
    if (await sameInstallDirectory(dir, folder)) throw new RemovalError(shared);
}

// Repair also handles generic clients, tools and replaceable libraries.
// That list cannot prove deletion ownership. Leave tools and root DLLs alone.
const packs = new Set(["content.ggpk", "content.ggpk.tmp", "content.ggpk.partial"]);
const directX = new Set(["d3d12core.dll", "d3d12sdklayers.dll"]);

async function fileInfo(file: string, expectedLinks = 1n) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== expectedLinks || !stat.ino)
    throw new RemovalError(unsafe);
  return {
    file,
    size: Number(stat.size),
    stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"),
  };
}

// Newer repair backups record the exact title/channel. This is useful
// contrary evidence if a folder was renamed or copied into the other game.
type Owner = Pick<GameInstallPathDiagnostics, "gameId" | "serviceId">;

async function checkBackupOwner(dir: string, selected: Owner) {
  await directoryId(dir);
  const file = path.join(dir, "backup-info.json");
  const stat = await fs.lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new RemovalError(unsafe);
  const metadata = JSON.parse(await fs.readFile(file, "utf8"));
  if (!metadata || typeof metadata !== "object") throw new RemovalError(unsafe);
  if (("gameId" in metadata || "serviceId" in metadata) &&
      (metadata.gameId !== selected.gameId || metadata.serviceId !== selected.serviceId))
    throw new RemovalError("패치 백업에 기록된 게임이나 서비스가 선택한 게임과 다릅니다.");
}

async function checkFsrOwner(file: string, selected: Owner) {
  if (selected.gameId === "POE2" && selected.serviceId === "Kakao Games") return;
  const conflict = "카카오 POE2용 FSR Lite 설치 기록이 있습니다. 게임과 설치 경로를 확인해 주세요.";
  if (selected.gameId === "POE1" || path.basename(file).toLowerCase() === "poe-fsr-lite")
    throw new RemovalError(conflict);
  // A file with this name alone need not be a launcher backup in a POE2
  // folder. Look for the manifest's ownership evidence without loading a
  // potentially large embedded DLL. If it is too large to check, stop.
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new RemovalError(unsafe);
  const raw = await fs.readFile(file, "utf8");
  if (!raw.trimStart().startsWith("{")) return;
  const manifest = JSON.parse(raw);
  if ("originalFiles" in manifest || "phase" in manifest) throw new RemovalError(conflict);
}

export type HeldFiles = ReadonlyMap<string, { before: string; after: string }>;

// Registration strings may match even though a different installation has
// appeared during backup cleanup. Check the original directory and aliases
// again before touching either user settings or path registrations.
export async function stillRemoved(plan: Awaited<ReturnType<typeof inspectRemoval>>, folderKept: boolean) {
  const paths = [plan.folder];
  if (plan.registryPath && plan.registryPath !== plan.folder) paths.push(plan.registryPath);
  for (const [index, folder] of paths.entries()) {
    if (!folderKept) {
      try {
        await fs.lstat(folder);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      }
      continue;
    }
    if (await folderIdentity(folder) !== plan.identities[index]) return false;
    const names = new Set((await fs.readdir(folder)).map(name => name.toLowerCase()));
    if (names.has(REMOVAL_STAGE) ||
        GAME_CLIENTS[plan.serviceId].some(name => names.has(name.toLowerCase())) ||
        plan.files.some(({file}) => path.dirname(file) === plan.folder && names.has(path.basename(file).toLowerCase())))
      return false;
  }
  return true;
}

async function registeredFolder(
  selected: GameInstallPathDiagnostics,
  registrations: GameInstallPathDiagnostics[],
) {
  const { config, registry, gameId, serviceId } = selected;
  if (registrations.some(d => d.registry.state === "read-failed" || d.config.state === "context-unavailable"))
    throw new RemovalError("등록된 게임 경로를 모두 읽지 못했습니다. 잠시 후 다시 시도해 주세요.");
  if (selected.hasPathConflict)
    throw new RemovalError("저장된 경로와 레지스트리 경로가 다릅니다. 먼저 사용할 경로를 확인해 주세요.");
  const folder = config.path || registry.path;
  if (!folder) throw new RemovalError(changed);
  const { paths, identities } = await inspectFolders(folder, registry.path, gameId);
  const [root] = identities;
  const otherPaths = new Set<string>();
  for (const entry of registrations) {
    if (entry.serviceId === serviceId && entry.gameId === gameId) continue;
    if (entry.config.path) otherPaths.add(entry.config.path);
    if (entry.registry.path) otherPaths.add(entry.registry.path);
  }
  for (const dir of paths)
    for (const other of otherPaths) await checkOverlap(dir, other);
  return { folder, root, identities };
}

// Once executables have been unlinked only the registration paths and
// physical directories should be compared. The recovery links still exist.
export async function checkRemovalRegistration(
  plan: Awaited<ReturnType<typeof inspectRemoval>>,
  registrations: GameInstallPathDiagnostics[],
) {
  const current = registrations.find(d => d.serviceId === plan.serviceId && d.gameId === plan.gameId);
  if (!current || current.config.path !== plan.configPath || current.registry.path !== plan.registryPath)
    throw new RemovalError(changed);
  const { identities } = await registeredFolder(current, registrations);
  if (identities.length !== plan.identities.length || identities.some((id, i) => plan.identities[i] !== id))
    throw new RemovalError(changed);
}

export async function inspectRemoval(
  selected: GameInstallPathDiagnostics,
  registrations: GameInstallPathDiagnostics[],
  held?: HeldFiles,
) {
  const { config, registry, gameId, serviceId } = selected;
  for (const source of [config, registry]) {
    if (!source.path || source.verification === "valid") continue;
    if (source.recoveryPending) {
      if (held) continue;
      throw new RemovalError(RECOVERY_MESSAGE, true);
    }
    throw new RemovalError("설치된 게임 실행 파일을 확인할 수 없습니다. 게임 경로를 다시 확인해 주세요.");
  }
  const { folder, root, identities } = await registeredFolder(selected, registrations);

  const entries = (await fs.readdir(folder)).sort();
  if (entries.some(name => /^\.poe-remove-/i.test(name) && !(held && name === REMOVAL_STAGE)))
    throw new RemovalError("이전 삭제 작업의 임시 폴더(.poe-remove-)가 남아 있습니다. 복구할 파일이 있는지 먼저 확인해 주세요.", true);
  // Re-run the complete ownership check after staging. Only our own, verified
  // second links are allowed, and only the ctime change we observed is expected.
  async function inspectFile(file: string) {
    const link = held?.get(file);
    const info = await fileInfo(file, link ? 2n : 1n);
    if (!link) return info;
    if (info.stamp !== link.after) throw new RemovalError(changed);
    return { ...info, stamp: link.before };
  }
  const clients = GAME_CLIENTS[serviceId].map(name => name.toLowerCase());
  // Kakao can ship a generic client too. With both present we cannot
  // establish exclusive ownership of the pack or shared runtime.
  const mixed = serviceId === "Kakao Games" && entries.some(entry =>
    GAME_CLIENTS.GGG.some(client => client.toLowerCase() === entry.toLowerCase()));
  const sharedPayloadKept = mixed && entries.some(entry => packs.has(entry.toLowerCase()));
  const names = new Set(clients);
  const helper = gameId === "POE1" ? "poe_launcher.exe" : "poe2_launcher.exe";
  if (serviceId === "Kakao Games") names.add(helper);
  const files = [];
  const clientPaths = new Set<string>();
  let dx: { dir: string; id: string } | undefined;
  for (const entry of entries) {
    const name = entry.toLowerCase();
    if (
      (/^(?:poe2?_launcher|kakaogamesstarter|pathofexile(?:_x64)?_steam)\.exe$/.test(name) && !names.has(name)) ||
      (serviceId === "GGG" && /^pathofexile(?:_x64)?_kg\.exe$/.test(name))
    ) throw new RemovalError(shared);
    const file = path.join(folder, entry);
    if (name === ".patch_backups") {
      await checkBackupOwner(file, selected);
    } else if (name === ".poe-fsr-lite.json" || name === "poe-fsr-lite") {
      await checkFsrOwner(file, selected);
    } else if (name === "d3d12" && !mixed) {
      if (dx) throw new RemovalError(unsafe);
      dx = { dir: file, id: await directoryId(file) };
      for (const library of (await fs.readdir(file)).sort()) {
        if (directX.has(library.toLowerCase()))
          files.push(await inspectFile(path.join(file, library)));
      }
    } else if ((!mixed && packs.has(name)) || names.has(name)) {
      const info = await inspectFile(file);
      if (clients.includes(name)) {
        try {
          await verifyWindowsBinary(file, info.size);
        } catch {
          throw new RemovalError("게임 실행 파일 형식을 확인할 수 없어 삭제를 중단했습니다.");
        }
        clientPaths.add(file);
      }
      files.push(info);
    }
  }
  if (!clientPaths.size) throw new RemovalError(unsafe);
  // Probe executable locks first. On failure restore the payload before
  // restoring the executable, so a partial restore cannot appear installed.
  files.sort((a, b) => Number(clientPaths.has(a.file)) - Number(clientPaths.has(b.file)));
  const rootNames = entries.filter(entry => entry !== REMOVAL_STAGE);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([serviceId, gameId, config.path, registry.path, identities, rootNames, sharedPayloadKept, dx, files]))
    .digest("hex");
  return { folder, root, dx, files, clientPaths, fingerprint, sharedPayloadKept, rootNames, identities,
    serviceId, gameId, configPath: config.path, registryPath: registry.path };
}

// A hard link retains the data without copying a multi-GiB pack. Keep one
// until *every* original name has been unlinked. Never replace another file
// during rollback, or recursively delete the staging directory.
export async function deleteInspectedFiles(
  plan: Awaited<ReturnType<typeof inspectRemoval>>,
  transaction: {
    validate: (held: HeldFiles) => Promise<unknown>;
    validateRegistration: () => Promise<void>;
    checkIdle: () => void;
    commit: () => void;
  },
) {
  const { folder, root, files, dx } = plan;
  if (await folderIdentity(folder) !== root) throw new RemovalError(changed);
  const stage = path.join(folder, REMOVAL_STAGE);
  try {
    await fs.mkdir(stage); // Exclusive acquisition. Never reuse another operation's files.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new RemovalError(RECOVERY_MESSAGE, true);
    throw error;
  }
  const stageId = await directoryId(stage);
  const held = new Map<string, { before: string; after: string }>();
  const copies: { file: string; backup: string; identity: string; removed: boolean }[] = [];
  const stable = (stamp: string) => stamp.slice(0, stamp.lastIndexOf(":")); // exclude ctime
  const inode = (stamp: string) => stamp.split(":", 2).join(":");
  async function checkDirs(file?: string) {
    if (await folderIdentity(folder) !== root || await directoryId(stage) !== stageId ||
        (file && dx && path.dirname(file) === dx.dir && await directoryId(dx.dir) !== dx.id))
      throw new RemovalError(changed);
  }
  async function release(rollback: boolean) {
    let complete = true;
    let missingPayload = false;
    for (const { file, backup, identity, removed } of copies) {
      let restored = false;
      try {
        await checkDirs(rollback ? file : undefined);
        const current = (await fileInfo(backup, removed ? 1n : 2n)).stamp;
        if (rollback) {
          // An in-place edit affects both names. Keep the new content and
          // release our own redundant link even when size or mtime changed.
          if (inode(current) !== inode(identity)) throw new RemovalError(changed);
          if (removed) {
            // Leave the client recoverable alongside missing data, rather
            // than advertising an incomplete installation as ready to run.
            if (missingPayload && plan.clientPaths.has(file)) {
              complete = false;
              continue;
            }
            await fs.link(backup, file); // fails if a replacement appeared
          }
          if (inode((await fileInfo(file, 2n)).stamp) !== inode(identity))
            throw new RemovalError(changed);
          restored = true;
        } else if (stable(current) !== identity) {
          throw new RemovalError(changed);
        }
        await fs.unlink(backup);
      } catch {
        complete = false;
        if (rollback && !restored && !plan.clientPaths.has(file)) missingPayload = true;
      }
    }
    // Never clear the persistent marker on an incomplete rollback, even
    // when a different program has already moved the last recovery link.
    if (!complete) return false;
    for (let attempt = 0; ; attempt++) {
      try {
        if (attempt) {
          // The rollback was complete before the transient lock. A writer
          // could replace an original while we wait to retry the empty rmdir.
          for (const { file, identity } of copies) {
            await checkDirs(file);
            if (stable((await fileInfo(file)).stamp) !== identity) return false;
          }
        }
        await checkDirs();
        await fs.rmdir(stage); // succeeds only for an empty directory
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!rollback || attempt >= 2 || (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES"))
          return false;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  }
  try {
    for (const { file, stamp } of files) {
      await checkDirs(file);
      if ((await fileInfo(file)).stamp !== stamp) throw new RemovalError(changed);
      const backup = path.join(stage, path.basename(file) + ".hold");
      try {
        await fs.link(file, backup);
      } catch {
        throw new RemovalError("복구용 하드 링크를 만들지 못해 삭제를 중단했습니다. 파일 시스템과 쓰기 권한을 확인해 주세요.");
      }
      copies.push({ file, backup, identity: stable(stamp), removed: false });
      const after = (await fileInfo(backup, 2n)).stamp;
      if (stable(after) !== stable(stamp)) throw new RemovalError(changed);
      held.set(file, { before: stamp, after });
    }
    await transaction.validate(held);
    const expected = new Set([...plan.rootNames, REMOVAL_STAGE]);
    async function checkOwnership() {
      await checkDirs();
      const entries = await fs.readdir(folder);
      if (entries.length !== expected.size || entries.some(name => !expected.has(name)))
        throw new RemovalError(changed);
      for (const name of entries) {
        const key = name.toLowerCase();
        if (key === ".patch_backups") await checkBackupOwner(path.join(folder, name), plan);
        if (key === ".poe-fsr-lite.json" || key === "poe-fsr-lite")
          await checkFsrOwner(path.join(folder, name), plan);
      }
    }
    for (const item of [...copies].reverse()) {
      if (!plan.clientPaths.has(item.file)) await checkOwnership();
      await checkDirs(item.file);
      const stamp = held.get(item.file)?.after;
      if ((await fileInfo(item.backup, 2n)).stamp !== stamp ||
          (await fileInfo(item.file, 2n)).stamp !== stamp)
        throw new RemovalError(changed);
      transaction.checkIdle(); // In-memory events only, no process scans.
      await fs.unlink(item.file);
      item.removed = true;
      if (path.dirname(item.file) === folder) expected.delete(path.basename(item.file));
    }
    await transaction.validateRegistration();
    // A patcher outside our setup lock could have recreated one of the names.
    // Keep the saved original and never overwrite the newly created file.
    for (const { file, backup, identity } of copies) {
      await checkDirs(file);
      if (stable((await fileInfo(backup)).stamp) !== identity) throw new RemovalError(changed);
      const replacement = await fs.lstat(file).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (replacement) throw new RemovalError(changed);
    }
    await checkOwnership();
    // A failed reservation write must remain recoverable too.
    transaction.checkIdle();
    transaction.commit();
  } catch (error) {
    if (!await release(true))
      throw new RemovalError("일부 파일을 복구하거나 정리하지 못했습니다. 설치 폴더의 " +
        path.basename(stage) + " 폴더를 보존하고 파일을 확인해 주세요.", true);
    if (error instanceof RemovalError) throw error;
    throw new RemovalError("일부 파일에 접근할 수 없어 삭제를 취소했습니다. 사용 중인 파일과 권한을 확인해 주세요.");
  }
  if (!await release(false)) {
    // A committed uninstall can leave a locked backup. Separate those files
    // from an interrupted rollback, without replacing any existing archive.
    const retainedStage = ".poe-remove-retained-" + randomUUID();
    try {
      await checkDirs();
      await fs.rename(stage, path.join(folder, retainedStage));
      return { folderKept: true, retainedStage };
    } catch {
      // Keep the registration too, so discovery can see the recovery marker.
      return { folderKept: true, retainedStage: REMOVAL_STAGE, recoveryPending: true };
    }
  }
  // Only prune empty directories. Anything added or not recognized stays.
  try {
    if (await folderIdentity(folder) !== root) return { folderKept: true };
    if (dx && await directoryId(dx.dir) === dx.id) await fs.rmdir(dx.dir);
    await fs.rmdir(folder);
    return {};
  } catch {
    // Do not treat a retained directory as a failed game removal.
    return { folderKept: true };
  }
}
