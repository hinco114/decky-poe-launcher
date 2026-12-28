// An exclusive directory doubles as a persistent recovery marker, including
// when the launcher is restarted with a partially restored installation.
export const REMOVAL_STAGE = ".poe-remove-recovery";
export const RECOVERY_MESSAGE =
  "삭제 복구 폴더(.poe-remove-recovery)가 남아 있습니다. 게임 파일을 복구한 뒤 다시 확인해 주세요.";
export const RECOVERY_CHECK_FAILED =
  "삭제 복구 폴더의 상태를 확인하지 못했습니다. 저장 장치와 접근 권한을 확인한 뒤 다시 시도해 주세요.";
