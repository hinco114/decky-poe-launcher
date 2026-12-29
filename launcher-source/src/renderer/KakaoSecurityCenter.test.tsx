import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import App from "./App";
import { GameStateProvider } from "./contexts/GameStateContext";
import { SETTINGS_CONFIG } from "./settings/settings-config";
import { DEFAULT_CONFIG } from "../shared/config";

import type { SettingButton, SettingChangeContext } from "./settings/types";
import type {
  AccountUpdateData,
  AppConfig,
  GameStatusState,
} from "../shared/types";

let root: Root;
let updateStatus: (status: GameStatusState) => void;
let notifyAccount: ((data: AccountUpdateData) => void) | undefined;
let accountSubscribeCount = 0;
const openKakaoSecurityCenter = vi.fn<() => Promise<boolean>>();
const logoutSession = vi.fn<() => Promise<boolean>>();

const button = (selector: string) =>
  document.querySelector<HTMLButtonElement>(selector)!;
const click = (element: HTMLElement) => act(async () => element.click());
const securityCenterButton = () =>
  Array.from(
    document.querySelectorAll<HTMLButtonElement>(".settings-content .setting-btn"),
  ).find((el) => el.textContent?.trim() === "보안센터 열기");
const accountButton = () =>
  document.querySelector<HTMLButtonElement>(".settings-content .setting-btn")!;

async function mount(
  serviceChannel: AppConfig["serviceChannel"] = "Kakao Games",
  cachedAccountId: string | undefined = "stale-cached-id",
) {
  const config: AppConfig = {
    ...DEFAULT_CONFIG,
    serviceChannel,
    activeGame: "POE2",
    showOnboarding: false,
    kakaoAccountId: cachedAccountId,
  };
  vi.stubGlobal(
    "electronAPI",
    new Proxy<Record<string, unknown>>(
      {
        isSteamDeck: async () => true,
        getConfig: async (key?: keyof AppConfig) =>
          key ? config[key] : config,
        setConfig: vi.fn(async () => undefined),
        triggerAccountValidation: vi.fn(),
        onAccountUpdate: (cb: (data: AccountUpdateData) => void) => {
          accountSubscribeCount++;
          notifyAccount = cb;
          return () => {
            if (notifyAccount === cb) notifyAccount = undefined;
          };
        },
        openKakaoSecurityCenter,
        logoutSession,
        onGameStatusUpdate: (cb: typeof updateStatus) => {
          updateStatus = cb;
          return () => {};
        },
        getGameStatus: async (gameId: string, serviceId: string) => ({
          gameId,
          serviceId,
          status: "idle",
        }),
        getNews: async () => [],
        getNewsCache: async () => [],
        font: {
          onFontUpdated: () => () => {},
          onDownloadProgress: () => () => {},
        },
        remoteVersion: { resolve: async () => null, onUpdated: () => () => {} },
      },
      {
        get(target, key: string) {
          return (
            target[key] ??
            (key.startsWith("on") ? () => () => {} : async () => null)
          );
        },
      },
    ),
  );

  await act(async () =>
    root.render(
      <GameStateProvider>
        <App />
      </GameStateProvider>,
    ),
  );
}

async function openAccountSettings() {
  await click(button(".settings-button"));
  await click(
    Array.from(
      document.querySelectorAll<HTMLButtonElement>(".sidebar-item"),
    ).find((el) => el.textContent?.includes("계정"))!,
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  notifyAccount = undefined;
  accountSubscribeCount = 0;
  openKakaoSecurityCenter.mockReset().mockResolvedValue(true);
  logoutSession.mockReset().mockResolvedValue(true);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("keeps the Security Center button disabled during checking even with cached account ID", async () => {
  await mount("Kakao Games", "stale-cached-id");
  await openAccountSettings();

  const kakaoSection = Array.from(
    document.querySelectorAll<HTMLElement>(".settings-section"),
  ).find((section) => section.textContent?.includes("Kakao 계정 연동"));
  expect(kakaoSection).toBeDefined();

  const btn = securityCenterButton()!;
  expect(btn).toBeDefined();
  expect(kakaoSection?.contains(btn)).toBe(true);
  expect(btn.tagName).toBe("BUTTON");
  expect(accountSubscribeCount).toBe(1);
  expect(btn.disabled).toBe(true);
  expect(btn.closest(".setting-item")?.classList.contains("is-disabled")).toBe(
    true,
  );
  expect(btn.title).toContain("확인");

  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();
});

it.each([
  ["login-required", { loginRequired: true }],
  ["error", {}],
  ["whitespace-only id", { id: "   " }],
] as const)(
  "keeps the Security Center button disabled when account status is %s",
  async (_label, payload) => {
    await mount();
    await openAccountSettings();

    const btn = securityCenterButton()!;
    await act(async () => notifyAccount?.(payload));
    expect(btn.disabled).toBe(true);
    expect(btn.title.length).toBeGreaterThan(0);

    await click(btn);
    expect(openKakaoSecurityCenter).not.toHaveBeenCalled();
  },
);

it("keeps the Security Center button disabled after the 12s validation timeout", async () => {
  vi.useFakeTimers();
  await mount();
  await openAccountSettings();

  const btn = securityCenterButton()!;
  expect(btn.disabled).toBe(true);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(12500);
  });

  expect(accountButton().textContent).toContain("다시 확인");
  expect(btn.disabled).toBe(true);
  expect(btn.title).toContain("확인");
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();
});

it("enables the button only when verified, shows toasts, and prevents duplicate clicks while opening", async () => {
  await mount();
  await openAccountSettings();

  const btn = securityCenterButton()!;
  expect(btn.disabled).toBe(true);

  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  expect(btn.disabled).toBe(false);
  expect(btn.getAttribute("title")).toBeNull();

  let resolveOpen!: (value: boolean) => void;
  openKakaoSecurityCenter.mockImplementationOnce(
    () => new Promise<boolean>((resolve) => { resolveOpen = resolve; }),
  );
  await act(async () => {
    btn.click();
    btn.click();
  });
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(1);
  expect(btn.disabled).toBe(true);

  await act(async () => resolveOpen(true));
  expect(btn.disabled).toBe(false);
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain(
    "보안센터 창을 열었습니다",
  );

  openKakaoSecurityCenter.mockResolvedValueOnce(false);
  await click(btn);
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(2);
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain(
    "진행 중인 인증이나 로그아웃이 끝난 뒤",
  );

  openKakaoSecurityCenter.mockRejectedValueOnce(new Error("ipc error"));
  await click(btn);
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(3);
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain(
    "요청에 실패했습니다",
  );
});

it("disables the button immediately after logout confirmation and on account reset event", async () => {
  await mount();
  await openAccountSettings();

  const btn = securityCenterButton()!;
  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  expect(btn.disabled).toBe(false);

  await act(async () => notifyAccount?.({ id: null as unknown as string, loginRequired: true }));
  expect(btn.disabled).toBe(true);
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();

  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  expect(btn.disabled).toBe(false);
  await click(accountButton());
  await click(button(".btn-confirm-primary"));
  expect(logoutSession).toHaveBeenCalledOnce();
  expect(btn.disabled).toBe(true);
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();
});

it("disables the button during authenticating and requires fresh verification after returning to idle", async () => {
  await mount();
  await openAccountSettings();

  const btn = securityCenterButton()!;
  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  expect(btn.disabled).toBe(false);

  await act(async () =>
    updateStatus({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "authenticating",
    }),
  );
  expect(btn.disabled).toBe(true);
  expect(btn.title).toContain("실행 준비");
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();

  await act(async () =>
    updateStatus({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "idle",
    }),
  );
  expect(btn.disabled).toBe(true);
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();

  await act(async () => notifyAccount?.({ id: "kakao-user" }));
  expect(btn.disabled).toBe(false);
  await click(btn);
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(1);
});

it("defensively returns early from onClickListener unless account status is verified", async () => {
  await mount();
  const accountCat = SETTINGS_CONFIG.find((cat) => cat.id === "account")!;
  const kakaoSection = accountCat.sections.find(
    (sec) => sec.id === "acc_kakao",
  )!;
  const item = kakaoSection.items.find(
    (entry) => entry.id === "kakaoSecurityCenter",
  ) as SettingButton;

  const baseContext = {
    reload: vi.fn(),
    showToast: vi.fn(),
    addDescription: vi.fn(),
    resetDescription: vi.fn(),
    setLabel: vi.fn(),
    setDisabled: vi.fn(),
    setVisible: vi.fn(),
    showConfirm: vi.fn(),
    setValue: vi.fn(),
    setButtonText: vi.fn(),
    setVariant: vi.fn(),
    setOptions: vi.fn(),
    getButtonText: () => "보안센터 열기",
    getVariant: () => "default" as const,
  } satisfies Omit<SettingChangeContext, "getAccountStatus">;

  for (const status of ["checking", "login-required", "error"] as const) {
    await item.onClickListener!({
      ...baseContext,
      getAccountStatus: () => status,
    });
  }
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();

  await item.onClickListener!({
    ...baseContext,
    getAccountStatus: () => "verified",
  });
  expect(openKakaoSecurityCenter).toHaveBeenCalledOnce();
});
