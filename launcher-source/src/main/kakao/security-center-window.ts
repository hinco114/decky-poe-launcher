import {
  BrowserWindow,
  ipcMain,
  type BrowserWindowConstructorOptions,
  type WebContents,
  type WebPreferences,
} from "electron";

import { currentDocument } from "./navigation";
import { KAKAO_PARTITION } from "./session";
import { KAKAO_SECURITY_CENTER_URL } from "../../shared/kakao-url-policy";
import { isKakaoStarterUrl } from "../game/KakaoDirectLaunch";
import { safeLaunchError } from "../game/launch-preparation";
import { logger } from "../utils/logger";

export const SECURITY_CENTER_WINDOW_ARG = "--poe-security-center-window";

interface ExtendedWebContents extends WebContents {
  getWebPreferences?: () => WebPreferences & {
    additionalArguments?: string[];
  };
}

export interface KakaoSecurityCenterWindowManagerOptions {
  icon?: string;
  createWindow?: (options: BrowserWindowConstructorOptions) => BrowserWindow;
  onWindowClosed?: () => void;
  onStarterProtocol?: (win: BrowserWindow, url: string) => void;
}

export function isAllowedSecurityCenterPopupUrl(rawUrl: string): boolean {
  if (rawUrl === "" || rawUrl === "about:blank") return true;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isAbortedNavigationError(error: unknown): boolean {
  const err = error as { code?: unknown; errno?: unknown } | undefined;
  return err?.code === "ERR_ABORTED" || err?.code === -3 || err?.errno === -3;
}

export class KakaoSecurityCenterWindowManager {
  private rootWindow: BrowserWindow | null = null;
  private readonly windows = new Set<BrowserWindow>();
  private creatingRootWindowDepth = 0;
  private readonly pendingPopupTokens = new Set<symbol>();
  private readonly createWindow: (
    options: BrowserWindowConstructorOptions,
  ) => BrowserWindow;

  constructor(
    private readonly options: KakaoSecurityCenterWindowManagerOptions = {},
  ) {
    this.createWindow =
      options.createWindow ?? ((opts) => new BrowserWindow(opts));
  }

  open(): boolean {
    if (this.rootWindow && !this.rootWindow.isDestroyed()) {
      if (this.rootWindow.isMinimized()) this.rootWindow.restore();
      this.rootWindow.show();
      this.rootWindow.focus();
      this.rootWindow.moveTop?.();
      return true;
    }

    let win: BrowserWindow;
    this.creatingRootWindowDepth++;
    try {
      win = this.createWindow({
        width: 1024,
        height: 720,
        minWidth: 640,
        minHeight: 480,
        title: "카카오게임즈 보안센터",
        autoHideMenuBar: true,
        show: true,
        ...(this.options.icon ? { icon: this.options.icon } : {}),
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          partition: KAKAO_PARTITION,
          additionalArguments: [SECURITY_CENTER_WINDOW_ARG],
        },
      });
    } finally {
      this.creatingRootWindowDepth--;
    }

    this.rootWindow = win;
    this.registerWindow(win);
    win.show();
    win.focus();
    win.moveTop?.();

    void win.loadURL(KAKAO_SECURITY_CENTER_URL).catch((error) => {
      if (!win.isDestroyed() && !isAbortedNavigationError(error)) {
        logger.error(
          "[SecurityCenter] Failed to load URL:",
          safeLaunchError(error),
        );
      }
    });

    return true;
  }

  claimCreatedWindow(win: BrowserWindow): boolean {
    if (this.windows.has(win)) return true;

    if (this.creatingRootWindowDepth > 0) {
      this.registerWindow(win);
      return true;
    }

    const webContents = win.webContents as unknown as ExtendedWebContents;
    const webPrefs = webContents?.getWebPreferences?.();
    const hasMarker =
      Array.isArray(webPrefs?.additionalArguments) &&
      webPrefs.additionalArguments.includes(SECURITY_CENTER_WINDOW_ARG);
    const matchesPendingPopup =
      this.pendingPopupTokens.size > 0 &&
      webPrefs?.partition === KAKAO_PARTITION &&
      !webPrefs?.preload;

    if (hasMarker || matchesPendingPopup) {
      const firstToken = this.pendingPopupTokens.values().next().value;
      if (firstToken !== undefined) {
        this.pendingPopupTokens.delete(firstToken);
      }
      this.registerWindow(win);
      return true;
    }

    return false;
  }

  owns(win: BrowserWindow | null | undefined): boolean {
    return !!win && this.windows.has(win);
  }

  ownsId(windowId: number): boolean {
    for (const win of this.windows) {
      if (!win.isDestroyed() && win.id === windowId) return true;
    }
    return false;
  }

  findByWebContentsId(webContentsId: number): BrowserWindow | null {
    for (const win of this.windows) {
      if (
        !win.isDestroyed() &&
        !win.webContents.isDestroyed() &&
        win.webContents.id === webContentsId
      ) {
        return win;
      }
    }
    return null;
  }

  getWindow(): BrowserWindow | null {
    return this.rootWindow && !this.rootWindow.isDestroyed()
      ? this.rootWindow
      : null;
  }

  closeAll(): void {
    const targets = Array.from(this.windows);
    this.rootWindow = null;
    for (const win of targets) {
      if (win.isDestroyed()) continue;
      try {
        win.close();
      } catch (error) {
        logger.error(
          "[SecurityCenter] Failed to close window:",
          safeLaunchError(error),
        );
      }
    }
  }

  private registerWindow(win: BrowserWindow): void {
    if (this.windows.has(win)) return;
    this.windows.add(win);

    win.webContents.setWindowOpenHandler((details) => {
      if (isKakaoStarterUrl(details.url)) {
        this.options.onStarterProtocol?.(win, details.url);
        return { action: "deny" };
      }

      if (!isAllowedSecurityCenterPopupUrl(details.url)) {
        return { action: "deny" };
      }

      const token = Symbol("security-center-popup");
      this.pendingPopupTokens.add(token);
      const timer = setTimeout(() => {
        this.pendingPopupTokens.delete(token);
      }, 0);
      timer.unref?.();

      const hasExplicitSize = /\b(?:width|height)\s*=/i.test(
        details.features || "",
      );

      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          ...(!hasExplicitSize ? { width: 1024, height: 720 } : {}),
          minWidth: 480,
          minHeight: 400,
          autoHideMenuBar: true,
          show: true,
          ...(this.options.icon ? { icon: this.options.icon } : {}),
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            partition: KAKAO_PARTITION,
            additionalArguments: [SECURITY_CENTER_WINDOW_ARG],
          },
        },
      };
    });

    win.webContents.on("did-create-window", (popup) => {
      this.registerWindow(popup);
      if (!popup.isDestroyed()) {
        if (!popup.isVisible()) popup.show();
        popup.focus();
      }
    });

    win.on("closed", () => {
      this.windows.delete(win);
      if (this.rootWindow === win) {
        this.rootWindow = null;
      }
      this.options.onWindowClosed?.();
    });
  }
}

export function registerKakaoSecurityCenterIpc(options: {
  getMainWindow: () => BrowserWindow | null | undefined;
  canOpen: () => boolean;
  manager: Pick<KakaoSecurityCenterWindowManager, "open">;
}): void {
  ipcMain.handle("account:open-security-center", (event) => {
    const mainWin = options.getMainWindow();
    if (
      !mainWin ||
      mainWin.isDestroyed() ||
      event.sender !== mainWin.webContents ||
      !currentDocument(event)
    ) {
      return false;
    }
    if (!options.canOpen()) return false;
    return options.manager.open();
  });
}
