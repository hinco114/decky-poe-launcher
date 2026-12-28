import { RemovalError } from "./removal-files";
import { setConfigWithEvent } from "../utils/config-utils";
import { GAME_CLIENTS } from "../utils/game-process-context";
import { getProcessesInfo } from "../utils/process";

import type { ActiveGame, AppConfig, ServiceChannel } from "../../shared/types";
import type { AppContext } from "../events/types";
import type { PatchReservationService } from "../services/PatchReservationService";

const scheduler = (context: AppContext) =>
  context.serviceManager?.get<PatchReservationService>("PatchReservationService");

// Removal requires every client to have stopped. A due patch checks just its
// own installers and shared writers, independently of any past removal error.
export async function checkRemovalProcesses(patchGame?: ActiveGame) {
  const unavailable = [{ pid: -1, name: "", path: "" }];
  try {
    const names = ["PackCheck.exe", "Client.exe"];
    if (!patchGame) names.push(...GAME_CLIENTS["Kakao Games"], ...GAME_CLIENTS.GGG);
    if (patchGame !== "POE1") names.push("POE2_Launcher.exe", "PathOfExile2_Setup.exe");
    if (patchGame !== "POE2") names.push("POE_Launcher.exe", "PathOfExile_Setup.exe");
    const running = await getProcessesInfo(names, [], unavailable, true);
    if (running === unavailable) return "unavailable";
    if (patchGame)
      return running.some(p => names.some(name => name.toLowerCase() === p.name.toLowerCase()))
        ? "running" : "idle";
    return running.length ? "running" : "idle";
  } catch {
    return "unavailable";
  }
}

// Finish the setup transaction before draining the queue. If recovery is
// incomplete or an installer was seen, isolate only that target first.
export async function withRemovalReservationsPaused<T>(
  context: AppContext,
  remove: () => Promise<T>,
  target?: { serviceId: ServiceChannel; gameId: ActiveGame },
): Promise<T> {
  const service = scheduler(context);
  const resume = service?.pauseForRemoval();
  try {
    return await remove();
  } catch (error) {
    if (target && error instanceof RemovalError && error.deferPatch &&
        service?.deferRemovedGame(target.serviceId, target.gameId) === false)
      throw new RemovalError(error.message +
        " 패치 예약 보류를 저장하지 못했습니다. 런처를 다시 열기 전에 예약을 취소해 주세요.", true);
    throw error;
  } finally {
    await resume?.();
  }
}

export function clearRemovedGameReservations(
  context: AppContext,
  service: ServiceChannel,
  game: ActiveGame,
): boolean {
  // Rotation retries and the currently armed expectation have no disk entry.
  try {
    const reservations = (context.getConfig() as AppConfig).patchReservations ?? [];
    const remaining = reservations.filter(
      item => item.gameId !== game || item.serviceId !== service,
    );
    if (remaining.length !== reservations.length)
      setConfigWithEvent("patchReservations", remaining);
    scheduler(context)?.cancelRemovedGame(service, game);
    return true;
  } catch {
    return false;
  }
}
