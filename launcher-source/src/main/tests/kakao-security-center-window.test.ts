import {
  BrowserWindow,
  ipcMain,
  type BrowserWindowConstructorOptions,
  type HandlerDetails,
  type IpcMainInvokeEvent,
} from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { KAKAO_SECURITY_CENTER_URL } from "../../shared/kakao-url-policy";
import { InactiveWindowVisibilityHandler } from "../events/handlers/InactiveWindowVisibilityHandler";
import { EventType, type AppContext, type ConfigChangeEvent } from "../events/types";
import {
  KakaoSecurityCenterWindowManager,
  SECURITY_CENTER_WINDOW_ARG,
  isAllowedSecurityCenterPopupUrl,
  registerKakaoSecurityCenterIpc,
} from "../kakao/security-center-window";
import { KAKAO_PARTITION } from "../kakao/session";

vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  ipcMain: {
    handle: vi.fn(),
  },
}));

vi.mock("../game/KakaoDirectLaunch", () => ({
  isKakaoStarterUrl: (url: string) =>
    /^(kakaogamesstarter|daumgamestarter):\/\//i.test(url),
}));

vi.mock("../utils/logger", () => ({
  logger: {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

type OpenHandler = (details: HandlerDetails) => Electron.WindowOpenHandlerResponse;

interface MockWindow {
  id: number;
  title: string;
  destroyed: boolean;
  minimized: boolean;
  visible: boolean;
  openHandler?: OpenHandler;
  windowListeners: Map<string, Array<(...args: unknown[]) => void>>;
  wcListeners: Map<string, Array<(...args: unknown[]) => void>>;
  webContents: {
    id: number;
    mainFrame: object;
    isDestroyed: () => boolean;
    getWebPreferences: () => Record<string, unknown>;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    emit: (event: string, ...args: unknown[]) => void;
  };
  isDestroyed: () => boolean;
  isMinimized: () => boolean;
  isVisible: () => boolean;
  restore: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  moveTop: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn<() => void>>;
  loadURL: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  emit: (event: string, ...args: unknown[]) => void;
}

function createMockWindow(
  id: number,
  webPrefs: Record<string, unknown> = {},
): MockWindow {
  const windowListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>();

  const win: MockWindow = {
    id,
    title: "",
    destroyed: false,
    minimized: false,
    visible: false,
    windowListeners,
    wcListeners,
    webContents: {
      id: id + 100,
      mainFrame: {},
      isDestroyed: () => win.destroyed,
      getWebPreferences: () => webPrefs,
      setWindowOpenHandler: vi.fn((handler: OpenHandler) => {
        win.openHandler = handler;
      }),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const list = wcListeners.get(event) ?? [];
        list.push(listener);
        wcListeners.set(event, list);
      }),
      emit: (event: string, ...args: unknown[]) => {
        for (const listener of wcListeners.get(event) ?? []) {
          listener(...args);
        }
      },
    },
    isDestroyed: () => win.destroyed,
    isMinimized: () => win.minimized,
    isVisible: () => win.visible,
    restore: vi.fn(() => {
      win.minimized = false;
    }),
    show: vi.fn(() => {
      win.visible = true;
    }),
    showInactive: vi.fn(() => {
      win.visible = true;
    }),
    focus: vi.fn(),
    moveTop: vi.fn(),
    hide: vi.fn(() => {
      win.visible = false;
    }),
    close: vi.fn(() => {
      win.destroyed = true;
      win.emit("closed");
    }),
    loadURL: vi.fn(async () => undefined),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = windowListeners.get(event) ?? [];
      list.push(listener);
      windowListeners.set(event, list);
    }),
    emit: (event: string, ...args: unknown[]) => {
      for (const listener of windowListeners.get(event) ?? []) {
        listener(...args);
      }
    },
  };

  return win;
}

const getHandler = (channel: string) => {
  const call = vi
    .mocked(ipcMain.handle)
    .mock.calls.find(([registered]) => registered === channel);
  if (!call) {
    throw new Error(`IPC handler not registered: ${channel}`);
  }
  return call[1];
};

describe("KakaoSecurityCenterWindowManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("allows only http, https, empty, and about:blank popup URLs", () => {
    expect(isAllowedSecurityCenterPopupUrl("")).toBe(true);
    expect(isAllowedSecurityCenterPopupUrl("about:blank")).toBe(true);
    expect(
      isAllowedSecurityCenterPopupUrl("https://security-center.kakaogames.com/verify"),
    ).toBe(true);
    expect(isAllowedSecurityCenterPopupUrl("http://example.com/auth")).toBe(true);
    expect(isAllowedSecurityCenterPopupUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedSecurityCenterPopupUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedSecurityCenterPopupUrl("ftp://example.com")).toBe(false);
  });

  it("validates sender, main frame, main window lifecycle, and canOpen in IPC handler", () => {
    const mainWin = createMockWindow(1);
    const otherWin = createMockWindow(2);
    const open = vi.fn(() => true);
    let currentMain: MockWindow | null = mainWin;
    let allowOpen = true;

    registerKakaoSecurityCenterIpc({
      getMainWindow: () => currentMain as unknown as BrowserWindow | null,
      canOpen: () => allowOpen,
      manager: { open },
    });

    const handler = getHandler("account:open-security-center");
    const validEvent = {
      sender: mainWin.webContents,
      senderFrame: mainWin.webContents.mainFrame,
    } as unknown as IpcMainInvokeEvent;

    currentMain = null;
    expect(handler(validEvent)).toBe(false);

    currentMain = mainWin;
    mainWin.destroyed = true;
    expect(handler(validEvent)).toBe(false);
    mainWin.destroyed = false;

    expect(
      handler({
        sender: otherWin.webContents,
        senderFrame: otherWin.webContents.mainFrame,
      } as unknown as IpcMainInvokeEvent),
    ).toBe(false);

    expect(
      handler({
        sender: mainWin.webContents,
        senderFrame: {},
      } as unknown as IpcMainInvokeEvent),
    ).toBe(false);

    allowOpen = false;
    expect(handler(validEvent)).toBe(false);
    expect(open).not.toHaveBeenCalled();

    allowOpen = true;
    expect(handler(validEvent)).toBe(true);
    expect(open).toHaveBeenCalledOnce();
  });

  it("opens a standalone visible Kakao-partitioned window without preload and handles load errors", async () => {
    const createdOptions: BrowserWindowConstructorOptions[] = [];
    const onWindowClosed = vi.fn();
    let created: MockWindow | undefined;

    const manager = new KakaoSecurityCenterWindowManager({
      icon: "/tmp/icon.ico",
      onWindowClosed,
      createWindow: (opts) => {
        createdOptions.push(opts);
        const win = createMockWindow(10, (opts.webPreferences ?? {}) as Record<string, unknown>);
        created = win;
        win.loadURL.mockRejectedValueOnce(
          Object.assign(new Error("aborted"), { code: "ERR_ABORTED" }),
        );
        // Simulate synchronous Electron browser-window-created during construction.
        expect(manager.claimCreatedWindow(win as unknown as BrowserWindow)).toBe(true);
        return win as unknown as BrowserWindow;
      },
    });

    expect(manager.open()).toBe(true);
    expect(created).toBeDefined();
    expect(createdOptions).toHaveLength(1);
    expect(createdOptions[0]).toMatchObject({
      show: true,
      autoHideMenuBar: true,
      icon: "/tmp/icon.ico",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: KAKAO_PARTITION,
        additionalArguments: [SECURITY_CENTER_WINDOW_ARG],
      },
    });
    expect(createdOptions[0].webPreferences?.preload).toBeUndefined();
    expect(created!.show).toHaveBeenCalledOnce();
    expect(created!.focus).toHaveBeenCalledOnce();
    expect(created!.moveTop).toHaveBeenCalledOnce();
    expect(created!.loadURL).toHaveBeenCalledExactlyOnceWith(KAKAO_SECURITY_CENTER_URL);
    expect(created!.webContents.setWindowOpenHandler).toHaveBeenCalledOnce();
    expect(manager.owns(created as unknown as BrowserWindow)).toBe(true);
    expect(manager.ownsId(10)).toBe(true);

    await Promise.resolve();

    created!.close();
    expect(onWindowClosed).toHaveBeenCalledOnce();
    expect(manager.getWindow()).toBeNull();
    expect(manager.ownsId(10)).toBe(false);

    // Reopening after close creates a fresh window and handles generic rejection gracefully.
    const second = createMockWindow(11);
    second.loadURL.mockRejectedValueOnce(new Error("network failed"));
    const reopenedManager = new KakaoSecurityCenterWindowManager({
      createWindow: () => second as unknown as BrowserWindow,
    });
    expect(reopenedManager.open()).toBe(true);
    await Promise.resolve();
    expect(reopenedManager.getWindow()).toBe(second);
  });

  it("reuses and restores an existing window instead of creating duplicates", () => {
    const created = createMockWindow(20);
    const createWindow = vi.fn(() => created as unknown as BrowserWindow);
    const manager = new KakaoSecurityCenterWindowManager({ createWindow });

    manager.open();
    created.show.mockClear();
    created.focus.mockClear();
    created.moveTop.mockClear();
    created.loadURL.mockClear();

    expect(manager.open()).toBe(true);
    expect(createWindow).toHaveBeenCalledOnce();
    expect(created.restore).not.toHaveBeenCalled();
    expect(created.show).toHaveBeenCalledOnce();
    expect(created.focus).toHaveBeenCalledOnce();
    expect(created.moveTop).toHaveBeenCalledOnce();
    expect(created.loadURL).not.toHaveBeenCalled();

    created.minimized = true;
    expect(manager.open()).toBe(true);
    expect(created.restore).toHaveBeenCalledOnce();
    expect(createWindow).toHaveBeenCalledOnce();
  });

  it("handles popups securely, claims fallback windows, and rejects automation popups", () => {
    const rootWin = createMockWindow(30);
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => rootWin as unknown as BrowserWindow,
    });
    manager.open();

    expect(
      rootWin.openHandler?.({ url: "file:///etc/passwd", features: "" } as HandlerDetails),
    ).toEqual({ action: "deny" });
    expect(
      rootWin.openHandler?.({ url: "javascript:alert(1)", features: "" } as HandlerDetails),
    ).toEqual({ action: "deny" });
    expect(
      rootWin.openHandler?.({ url: "ftp://example.com", features: "" } as HandlerDetails),
    ).toEqual({ action: "deny" });

    const defaultSized = rootWin.openHandler?.({
      url: "https://security-center.kakaogames.com/verify",
      features: "",
    } as HandlerDetails);
    expect(defaultSized).toMatchObject({
      action: "allow",
      overrideBrowserWindowOptions: {
        width: 1024,
        height: 720,
        show: true,
        autoHideMenuBar: true,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          partition: KAKAO_PARTITION,
          additionalArguments: [SECURITY_CENTER_WINDOW_ARG],
        },
      },
    });
    if (defaultSized?.action === "allow") {
      expect(defaultSized.overrideBrowserWindowOptions?.webPreferences?.preload).toBeUndefined();
    }

    const explicitSized = rootWin.openHandler?.({
      url: "",
      features: "width=500,height=650",
    } as HandlerDetails);
    expect(explicitSized?.action).toBe("allow");
    if (explicitSized?.action === "allow") {
      expect(explicitSized.overrideBrowserWindowOptions?.width).toBeUndefined();
      expect(explicitSized.overrideBrowserWindowOptions?.height).toBeUndefined();
    }

    const aboutBlankPopup = rootWin.openHandler?.({
      url: "about:blank",
      features: "",
    } as HandlerDetails);
    expect(aboutBlankPopup?.action).toBe("allow");

    // Automation popup with kakao preload must never be claimed even while popup tokens exist.
    const automationPopup = createMockWindow(31, {
      partition: KAKAO_PARTITION,
      preload: "/app/dist-electron/kakao/preload.js",
    });
    expect(manager.claimCreatedWindow(automationPopup as unknown as BrowserWindow)).toBe(false);

    // Marker-based claim.
    const markedPopup = createMockWindow(32, {
      partition: KAKAO_PARTITION,
      additionalArguments: [SECURITY_CENTER_WINDOW_ARG],
    });
    expect(manager.claimCreatedWindow(markedPopup as unknown as BrowserWindow)).toBe(true);
    expect(manager.owns(markedPopup as unknown as BrowserWindow)).toBe(true);
    expect(manager.ownsId(32)).toBe(true);

    // Fallback claim without additionalArguments while pendingPopupTokens is non-empty.
    const fallbackPopup = createMockWindow(33, {
      partition: KAKAO_PARTITION,
    });
    expect(manager.claimCreatedWindow(fallbackPopup as unknown as BrowserWindow)).toBe(true);
    expect(manager.ownsId(33)).toBe(true);

    // Nested popup attached through did-create-window gets recursive handler & focus.
    const nestedPopup = createMockWindow(34, {
      partition: KAKAO_PARTITION,
      additionalArguments: [SECURITY_CENTER_WINDOW_ARG],
    });
    markedPopup.webContents.emit("did-create-window", nestedPopup);
    expect(manager.owns(nestedPopup as unknown as BrowserWindow)).toBe(true);
    expect(nestedPopup.show).toHaveBeenCalledOnce();
    expect(nestedPopup.focus).toHaveBeenCalledOnce();
    expect(nestedPopup.webContents.setWindowOpenHandler).toHaveBeenCalledOnce();
  });

  it("closes root and all popups on closeAll even when one close throws", () => {
    const rootWin = createMockWindow(40);
    const popup = createMockWindow(41, {
      partition: KAKAO_PARTITION,
      additionalArguments: [SECURITY_CENTER_WINDOW_ARG],
    });
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => rootWin as unknown as BrowserWindow,
    });
    manager.open();
    rootWin.webContents.emit("did-create-window", popup);

    rootWin.close.mockImplementationOnce(() => {
      throw new Error("already closing");
    });

    manager.closeAll();
    expect(rootWin.close).toHaveBeenCalledOnce();
    expect(popup.close).toHaveBeenCalledOnce();
    expect(manager.getWindow()).toBeNull();
  });

  it("finds live windows by webContents id and routes starter protocol window.open calls to callback", () => {
    const rootWin = createMockWindow(50);
    const popup = createMockWindow(51, {
      partition: KAKAO_PARTITION,
      additionalArguments: [SECURITY_CENTER_WINDOW_ARG],
    });
    const onStarterProtocol = vi.fn();
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => rootWin as unknown as BrowserWindow,
      onStarterProtocol,
    });

    manager.open();
    rootWin.webContents.emit("did-create-window", popup);

    expect(manager.findByWebContentsId(rootWin.webContents.id)).toBe(rootWin);
    expect(manager.findByWebContentsId(popup.webContents.id)).toBe(popup);
    expect(manager.findByWebContentsId(9999)).toBeNull();

    const starterUrl = "KakaogamesStarter://pcregisterV2|live|PC|token|0";
    expect(
      rootWin.openHandler?.({ url: starterUrl, features: "" } as HandlerDetails),
    ).toEqual({ action: "deny" });
    expect(
      popup.openHandler?.({ url: starterUrl, features: "" } as HandlerDetails),
    ).toEqual({ action: "deny" });
    expect(onStarterProtocol).toHaveBeenNthCalledWith(1, rootWin, starterUrl);
    expect(onStarterProtocol).toHaveBeenNthCalledWith(2, popup, starterUrl);

    popup.destroyed = true;
    expect(manager.findByWebContentsId(popup.webContents.id)).toBeNull();
  });

  it("prevents InactiveWindowVisibilityHandler from hiding security center windows", async () => {
    const mainWin = createMockWindow(1);
    const securityWin = createMockWindow(2);
    const automationWin = createMockWindow(3);
    securityWin.visible = true;
    automationWin.visible = true;

    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue(
      [mainWin, securityWin, automationWin] as unknown as BrowserWindow[],
    );

    const context = {
      mainWindow: mainWin,
      debugWindow: null,
      isForcedVisible: () => false,
      isSecurityCenterWindow: (id: number) => id === securityWin.id,
    } as unknown as AppContext;

    const event: ConfigChangeEvent = {
      type: EventType.CONFIG_CHANGE,
      payload: {
        key: "show_inactive_windows",
        oldValue: true,
        newValue: false,
      },
    };

    await InactiveWindowVisibilityHandler.handle(event, context);

    expect(securityWin.hide).not.toHaveBeenCalled();
    expect(automationWin.hide).toHaveBeenCalledOnce();
  });
});
