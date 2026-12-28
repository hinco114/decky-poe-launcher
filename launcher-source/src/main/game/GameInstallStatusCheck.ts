import { eventBus } from "../events/EventBus";
import { EventType } from "../events/types";
import { getGameStatus, shouldPreserveRuntimeGameStatus } from "../state/GameStatusStore";
import { GAME_CLIENTS, processMatchesGameContext } from "../utils/game-process-context";
import { logger } from "../utils/logger";

import type { AppConfig } from "../../shared/types";
import type { AppContext, GameStatusChangeEvent } from "../events/types";
import type { PatchReservationService } from "../services/PatchReservationService";
import type { GameInstallationStatus } from "../utils/registry";

const mapInstallationStatusToRunStatus = (
  installationStatus: GameInstallationStatus,
) =>
  installationStatus === "uninstalled"
    ? "uninstalled"
    : installationStatus === "unknown"
      ? "install_check_blocked"
      : "idle";

const getInstallCheckErrorPayload = (
  installationStatus: GameInstallationStatus,
) =>
  installationStatus === "unknown"
    ? { errorCode: "INSTALL_CHECK_UNKNOWN" }
    : {};

const isGameProcessRunning = (
  context: AppContext,
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
) => {
  const watcher = context.processWatcher;
  if (!watcher) return false;
  if (serviceId === "Kakao Games" &&
      watcher.isProcessRunning(gameId === "POE2" ? "POE2_Launcher.exe" : "POE_Launcher.exe")) {
    return true;
  }
  return GAME_CLIENTS[serviceId].some((name) =>
    watcher.isProcessRunning(name, (info) => processMatchesGameContext(info, { gameId, serviceId })),
  );
};

const emitGameStatus = async (
  context: AppContext,
  payload: GameStatusChangeEvent["payload"],
) => {
  await eventBus.emit<GameStatusChangeEvent>(
    EventType.GAME_STATUS_CHANGE,
    context,
    payload,
  );
};

// One token per supported game and service. A newer check supersedes an
// in-flight result (for example after the installer exits or a path is edited).
const latestChecks = new Map<string, symbol>();

// Startup, config changes and a user's manual recheck must share the same
// in-flight checks. Inject the resolver to avoid a runtime registry cycle.
export const checkGameInstallStatus = async (
  readStatus: (service: AppConfig["serviceChannel"], game: AppConfig["activeGame"]) => Promise<GameInstallationStatus>,
  context: AppContext,
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  options: { reason?: string } = {},
) => {
  const label = `${gameId} (${serviceId})`;
  const check = Symbol();
  latestChecks.set(label, check);
  const reason = options.reason ? `; reason=${options.reason}` : "";

  const currentStatus = getGameStatus(gameId, serviceId);
  // The process watcher owns the short handoff between patcher and client.
  if (currentStatus.status === "stopping" || shouldPreserveRuntimeGameStatus(currentStatus)) {
    logger.log(
      `[GameInstallStatus] Preserving active runtime status for ${label}: ${currentStatus.status}${reason}`,
    );
    return;
  }

  if (isGameProcessRunning(context, serviceId, gameId)) {
    logger.log(
      `[GameInstallStatus] Game ${label} is currently running. Emitting running status${reason}.`,
    );
    await emitGameStatus(context, { gameId, serviceId, status: "running" });
    return;
  }

  logger.log(
    `[GameInstallStatus] Checking installation for ${label}${reason}.`,
  );
  let installationStatus: GameInstallationStatus;
  try {
    installationStatus = await readStatus(serviceId, gameId);
  } catch {
    // The startup scan is sequential. A failed drive or config write for one
    // title must not abort the scan or offer to reinstall an existing game.
    if (latestChecks.get(label) !== check) return;
    logger.warn(`[GameInstallStatus] Failed to verify ${label}${reason}`);
    installationStatus = "unknown";
  }
  if (latestChecks.get(label) !== check) return;

  const latestStatus = getGameStatus(gameId, serviceId);
  if (latestStatus.status === "stopping" || shouldPreserveRuntimeGameStatus(latestStatus)) {
    logger.log(
      `[GameInstallStatus] Preserving active runtime status after install check for ${label}: ${latestStatus.status}${reason}`,
    );
    return;
  }

  // Only consult the watcher's in-memory map. A process may have appeared
  // during slow drive I/O before its status event reached the cache.
  if (isGameProcessRunning(context, serviceId, gameId)) {
    await emitGameStatus(context, { gameId, serviceId, status: "running" });
    return;
  }

  await emitGameStatus(context, {
    gameId,
    serviceId,
    status: mapInstallationStatusToRunStatus(installationStatus),
    ...getInstallCheckErrorPayload(installationStatus),
  });
  if (installationStatus === "installed")
    await context.serviceManager?.get<PatchReservationService>("PatchReservationService")
      ?.resumeAfterInstallCheck(serviceId, gameId, () => latestChecks.get(label) === check);
};
