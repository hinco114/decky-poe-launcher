import { LogWatcher } from "./LogWatcher";
import { PatchReservationService } from "./PatchReservationService";
import { ProcessWatcher } from "./ProcessWatcher";
import { serviceManager } from "./ServiceManager";
import { themeCacheManager } from "./ThemeCacheManager";
import { UpdateSchedulerService } from "./UpdateSchedulerService";

import type { AppContext } from "../events/types";

export function registerCoreServices(appContext: AppContext) {
  serviceManager.register(themeCacheManager);
  serviceManager.register(new ProcessWatcher(appContext));
  serviceManager.register(new LogWatcher(appContext));
  // A crash can leave a recovery marker before a reservation hold is saved.
  // Do not let overdue timers launch while installation states still default to idle.
  serviceManager.register(new PatchReservationService(appContext, true));
  serviceManager.register(new UpdateSchedulerService(appContext));
}

export async function initializeCoreServices(appContext: AppContext) {
  registerCoreServices(appContext);
  await serviceManager.initAll();

  return {
    processWatcher: getProcessWatcher(),
  };
}

export function getProcessWatcher() {
  return serviceManager.get<ProcessWatcher>("ProcessWatcher");
}

export function getPatchReservationService() {
  return serviceManager.get<PatchReservationService>("PatchReservationService");
}
