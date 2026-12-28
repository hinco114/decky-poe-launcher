import type { GameInstallPathDiagnostics } from "../../shared/types";

export function needsPathRecheck({ config, registry }: GameInstallPathDiagnostics) {
  return config.state === "context-unavailable" || registry.state === "read-failed" ||
    [config, registry].some((path) =>
      path.recoveryPending || path.recoveryCheckFailed || path.verification === "unknown",
    );
}
