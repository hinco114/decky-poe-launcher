import { randomUUID } from "node:crypto";

import { prepareFsrDisplayRestore, previewFsrDisplayRestore } from "./fsr-lite";
import { GAME_INSTALL_STATUS_CONTEXTS, reconcileGameInstallStatus } from "./GameInstallStatusReconciler";
import { isGameSetupActive, withInstallPathChange } from "./GameSetupInstaller";
import { checkRemovalRegistration, deleteInspectedFiles, type HeldFiles, inspectRemoval, RemovalError, stillRemoved } from "./removal-files";
import { checkRemovalProcesses, clearRemovedGameReservations, withRemovalReservationsPaused } from "./removal-reservations";
import { ContextProvider } from "../context-provider";
import { getAllGameStatuses, isLaunchBlockingStatus } from "../state/GameStatusStore";
import { clearRemovedGamePaths, getGameInstallPathDiagnostics } from "../utils/registry";
import { clearSteamDeckScanCache } from "../utils/steamdeck-scan";

import type { ActiveGame, GameRemovalPreview, GameRemovalResult, ServiceChannel } from "../../shared/types";
import type { AppContext } from "../events/types";

const busyMessage = "게임, 설치 프로그램 및 진행 중인 작업이 끝난 뒤 다시 시도해 주세요.";
const expired = "삭제 확인 시간이 지났거나 대상이 바뀌었습니다. 삭제할 게임을 다시 확인해 주세요.";

async function ensureStopped() {
  // Force a fresh snapshot on this user action only, including games started
  // outside this launcher. Failed enumeration is not an empty process list.
  const state = await checkRemovalProcesses();
  if (state === "unavailable")
    throw new RemovalError("게임 실행 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.", true);
  if (state !== "idle") throw new RemovalError(busyMessage, true);
}

function assertNoActiveGame() {
  if (getAllGameStatuses().some(({ status }) =>
    status === "stopping" || isLaunchBlockingStatus(status)))
    throw new RemovalError(busyMessage, true);
}

function readRegistrations() {
  return Promise.all(GAME_INSTALL_STATUS_CONTEXTS.map(
    ({ serviceId, gameId }) => getGameInstallPathDiagnostics(serviceId, gameId),
  ));
}

async function removalPlan(service: ServiceChannel, game: ActiveGame, held?: HeldFiles) {
  // Include writers started while the recovery links were being prepared.
  // Wine enumeration can take seconds. Do not use paths read before it.
  await ensureStopped();
  const registrations = await readRegistrations();
  const selected = registrations.find(d => d.serviceId === service && d.gameId === game);
  if (!selected) throw new RemovalError(expired);
  const files = await inspectRemoval(selected, registrations, held);
  assertNoActiveGame();
  return { selected, ...files };
}

function failure(error: unknown) {
  const message = error instanceof RemovalError ? error.message :
    "게임 파일에 접근하지 못했습니다. 저장 장치, 쓰기 권한 및 사용 중인 파일을 확인해 주세요.";
  return { ok: false as const, error: message };
}

// One short-lived, single-use confirmation. Never accept a file path from IPC
// or retain a directory listing while the user is playing.
export class GameRemoval {
  private pending?: {
    token: string; fingerprint: string; expires: number; owner: number;
    service: ServiceChannel; game: ActiveGame;
    fsrBackup?: { digest: string | null; enabled: boolean };
  };
  private checking = false;
  private removing = false;

  get committing() { return this.removing; }

  constructor(private readonly busy: () => boolean) {}

  private blocked = () => this.busy() || isGameSetupActive() ||
    getAllGameStatuses().some(({ status }) => status === "stopping");

  async preview(service: ServiceChannel, game: ActiveGame, owner: number): Promise<GameRemovalPreview> {
    if (this.checking || this.removing || this.blocked()) return { ok: false, error: busyMessage };
    this.pending = undefined;
    this.checking = true;
    try {
      // A read-only preview must not consume another game's scheduled patch.
      const plan = await removalPlan(service, game);
      // The global switch may have been turned off at a different install.
      // A verified local backup still needs its old DISPLAY baseline retired.
      const fsrBackup = service === "Kakao Games" && game === "POE2"
        ? {
          enabled: ContextProvider.get()?.getConfig("fsrLiteEnabled") === true,
          digest: await previewFsrDisplayRestore(plan.folder)
            .catch(() => { throw new RemovalError("FSR 복원 정보를 확인하지 못했습니다. 설치 폴더를 확인해 주세요."); }),
        }
        : undefined;
      if (this.blocked()) throw new RemovalError(busyMessage);
      const token = randomUUID();
      this.pending = { token, owner, service, game, fsrBackup, fingerprint: plan.fingerprint, expires: performance.now() + 120000 };
      return {
        ok: true, token, path: plan.folder, fileCount: plan.files.length,
        sharedPayloadKept: plan.sharedPayloadKept || undefined,
        sizeBytes: plan.files.reduce((bytes, file) => bytes + file.size, 0),
      };
    } catch (error) {
      const context = ContextProvider.get();
      if (context && !this.blocked())
        await reconcileGameInstallStatus(context, service, game, { reason: "game-removal-preview" })
          .catch(() => undefined);
      return failure(error);
    } finally {
      this.checking = false;
    }
  }

  async remove(context: AppContext, service: ServiceChannel, game: ActiveGame,
    owner: number, token: unknown): Promise<GameRemovalResult> {
    const preview = this.pending;
    this.pending = undefined;
    if (!preview || preview.token !== token || preview.owner !== owner || preview.service !== service ||
        preview.game !== game)
      return { ok: false, error: expired };
    if (this.checking || this.removing || this.blocked()) return { ok: false, error: busyMessage };
    if (performance.now() > preview.expires) {
      await reconcileGameInstallStatus(context, service, game, { reason: "game-removal-expired" })
        .catch(() => undefined);
      return { ok: false, error: expired };
    }

    const confirmPlan = async (held?: HeldFiles) => {
      const plan = await removalPlan(service, game, held);
      if (preview.fingerprint !== plan.fingerprint || performance.now() > preview.expires)
        throw new RemovalError(expired);
      return plan;
    };
    this.removing = true;
    try {
      return await withRemovalReservationsPaused(context, () => withInstallPathChange(this.blocked, async () => {
        const warnings: string[] = [];
        let folderKept: boolean | undefined;
        try {
          const plan = await confirmPlan();
          const backup = preview.fsrBackup;
          if (backup && backup.enabled !== (context.getConfig("fsrLiteEnabled") === true))
            throw new RemovalError(expired);
          const restoreDisplay = backup
            ? await prepareFsrDisplayRestore(
              plan.folder, context.getConfig("frameGenerationMode") === "mako", backup.digest, backup.enabled,
            ).catch(() => { throw new RemovalError("FSR 복원 정보를 확인하지 못했습니다. 설치 폴더를 확인한 뒤 다시 시도해 주세요."); })
            : undefined;
          const result = await deleteInspectedFiles(plan, {
            validate: confirmPlan,
            validateRegistration: async () => {
              // A separate installer could start during unlink. Check once
              // more while rollback is possible, never on a gameplay timer.
              await ensureStopped();
              await checkRemovalRegistration(plan, await readRegistrations());
              if (performance.now() > preview.expires) throw new RemovalError(expired);
            },
            checkIdle: assertNoActiveGame,
            commit: () => {
              if (!clearRemovedGameReservations(context, service, game))
                throw new RemovalError("패치 예약을 저장하지 못해 삭제를 취소했습니다. 저장 공간과 권한을 확인해 주세요.");
            },
          });
          folderKept = result.folderKept;
          if (result.retainedStage)
            warnings.push("일부 파일이 설치 폴더의 " + result.retainedStage + " 폴더에 남아 있습니다.");
          const unchanged = () => stillRemoved(plan, !!result.folderKept).catch(() => false);
          const safe = !result.recoveryPending && await unchanged();
          if (restoreDisplay && safe)
            await restoreDisplay().catch(() => warnings.push("기존 FSR 그래픽 설정을 복원하지 못했습니다. 게임 설정을 확인해 주세요."));
          clearSteamDeckScanCache();
          if (result.recoveryPending)
            warnings.push("복구 폴더를 확인할 수 있도록 설치 경로를 유지했습니다. 재설치 전에 남은 파일을 확인해 주세요.");
          else if (!safe)
            warnings.push("설치 폴더가 변경되었거나 상태를 확인할 수 없어 기존 경로를 유지했습니다. 경로를 다시 확인해 주세요.");
          else if (!await clearRemovedGamePaths(service, game, plan.selected, unchanged).catch(() => false))
            warnings.push("일부 경로 정보를 정리하지 못했습니다. 등록된 경로를 확인해 주세요.");
        } finally {
          // A failed recheck can itself mean the installed game was moved.
          await reconcileGameInstallStatus(context, service, game, { reason: "game-removal" })
            .catch(() => warnings.push("설치 상태를 다시 확인해 주세요."));
        }
        return { ok: true as const, folderKept, warning: warnings.join(" ") || undefined };
      }), { serviceId: service, gameId: game });
    } catch (error) {
      return failure(error);
    } finally {
      this.removing = false;
    }
  }
}
