import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import App from "./App";
import { DEFAULT_CONFIG } from "../shared/config";
import { GameStateProvider } from "./contexts/GameStateContext";

import type { AppConfig, GameStatusState } from "../shared/types";

let root: Root;
let updateStatus: (status: GameStatusState) => void;
const openKakaoSecurityCenter = vi.fn<() => Promise<boolean>>();

const button = (selector: string) =>
  document.querySelector<HTMLButtonElement>(selector)!;
const click = (element: HTMLElement) => act(async () => element.click());
const securityCenterButton = () =>
  Array.from(
    document.querySelectorAll<HTMLButtonElement>(".settings-content .setting-btn"),
  ).find((el) => el.textContent?.trim() === "보안센터 열기");

async function mount(serviceChannel: AppConfig["serviceChannel"] = "Kakao Games") {
  const config: AppConfig = {
    ...DEFAULT_CONFIG,
    serviceChannel,
    activeGame: "POE2",
    showOnboarding: false,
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
        openKakaoSecurityCenter,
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
  openKakaoSecurityCenter.mockReset().mockResolvedValue(true);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("renders the Security Center button under Kakao account settings and shows result toasts", async () => {
  await mount();
  await openAccountSettings();

  const kakaoSection = Array.from(
    document.querySelectorAll<HTMLElement>(".settings-section"),
  ).find((section) => section.textContent?.includes("Kakao 계정 연동"));
  expect(kakaoSection).toBeDefined();

  const btn = securityCenterButton();
  expect(btn).toBeDefined();
  expect(kakaoSection?.contains(btn!)).toBe(true);
  expect(btn!.tagName).toBe("BUTTON");
  expect(btn!.disabled).toBe(false);

  openKakaoSecurityCenter.mockResolvedValueOnce(true);
  await click(btn!);
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(1);
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain(
    "보안센터 창을 열었습니다",
  );

  openKakaoSecurityCenter.mockResolvedValueOnce(false);
  await click(btn!);
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(2);
  expect(document.querySelector(".shared-toast.visible")?.textContent).toContain(
    "진행 중인 인증이나 로그아웃이 끝난 뒤",
  );
});

it("disables the Security Center button while Kakao authentication is active and re-enables on idle", async () => {
  await mount();
  await openAccountSettings();

  const btn = securityCenterButton()!;
  expect(btn.disabled).toBe(false);

  await act(async () =>
    updateStatus({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "authenticating",
    }),
  );
  expect(btn.disabled).toBe(true);
  await click(btn);
  expect(openKakaoSecurityCenter).not.toHaveBeenCalled();

  await act(async () =>
    updateStatus({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "idle",
    }),
  );
  expect(btn.disabled).toBe(false);
  await click(btn);
  expect(openKakaoSecurityCenter).toHaveBeenCalledTimes(1);
});
