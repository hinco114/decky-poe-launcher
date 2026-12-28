import {
  getGameInstallStatusContextsForConfigChange,
  reconcileGameInstallStatus,
  shouldReconcileGameInstallStatusOnConfigChange,
} from "../../game/GameInstallStatusReconciler";
import {
  AppContext,
  EventHandler,
  ConfigChangeEvent,
  EventType,
} from "../types";

/**
 * Handler to check game installation status when configuration changes
 */
export const GameInstallCheckHandler: EventHandler<ConfigChangeEvent> = {
  id: "GameInstallCheckHandler",
  targetEvent: EventType.CONFIG_CHANGE,

  condition: (event) => shouldReconcileGameInstallStatusOnConfigChange(event),

  handle: async (event, context: AppContext) => {
    const targets = getGameInstallStatusContextsForConfigChange(event, context);
    const { removal } = event.payload;

    for (const { serviceId, gameId } of targets) {
      if (removal?.serviceId === serviceId && removal.gameId === gameId) continue;
      await reconcileGameInstallStatus(context, serviceId, gameId, {
        reason: `config-change:${event.payload.key}`,
      });
    }
  },
};
