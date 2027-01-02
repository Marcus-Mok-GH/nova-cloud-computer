// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const setAgentDoneFavicon = vi.hoisted(() => vi.fn());

vi.mock("@/lib/agentDoneFavicon", async importOriginal => {
  const actual =
    await importOriginal<typeof import("@/lib/agentDoneFavicon")>();
  return { ...actual, setAgentDoneFavicon };
});

import { useAgentDoneTabBadge } from "./useAgentDoneTabBadge";

function Probe({
  chatId,
  isWorking,
}: {
  chatId: string | undefined;
  isWorking: boolean;
}) {
  useAgentDoneTabBadge({ chatId, isWorking });
  return null;
}

describe("useAgentDoneTabBadge", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let favicon: HTMLLinkElement;

  beforeAll(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
  });

  function setVisibility(state: DocumentVisibilityState) {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
  }

  async function render(props: {
    chatId: string | undefined;
    isWorking: boolean;
  }) {
    await act(async () => {
      root.render(<Probe {...props} />);
    });
  }

  async function flush() {
    await act(async () => {});
  }

  beforeEach(() => {
    setAgentDoneFavicon.mockReset();
    setAgentDoneFavicon.mockImplementation(async link => {
      if (!link) return;
      link.setAttribute("data-nova-agent-done-favicon", "1");
      link.href = "data:image/png;base64,BADGE";
    });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    setVisibility("visible");

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    favicon = document.createElement("link");
    favicon.id = "app-favicon";
    favicon.rel = "icon";
    favicon.href = "/favicon-light.png";
    document.head.appendChild(favicon);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    favicon.remove();
    vi.restoreAllMocks();
  });

  it("does not badge a completion the reader saw, and does not resurface it later", async () => {
    await render({ chatId: "chat-1", isWorking: true });
    await render({ chatId: "chat-1", isWorking: false });
    await flush();

    expect(setAgentDoneFavicon).not.toHaveBeenCalled();

    setVisibility("hidden");
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();

    expect(setAgentDoneFavicon).not.toHaveBeenCalled();
  });

  it("badges a hidden completion, clears it on return, and does not reshow it", async () => {
    setVisibility("hidden");
    vi.mocked(document.hasFocus).mockReturnValue(false);

    await render({ chatId: "chat-1", isWorking: true });
    await flush();
    expect(setAgentDoneFavicon).not.toHaveBeenCalled();

    await render({ chatId: "chat-1", isWorking: false });
    await flush();

    expect(setAgentDoneFavicon).toHaveBeenCalledTimes(1);

    setVisibility("visible");
    vi.mocked(document.hasFocus).mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();

    expect(favicon.getAttribute("data-nova-agent-done-favicon")).toBeNull();

    setVisibility("hidden");
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();

    expect(setAgentDoneFavicon).toHaveBeenCalledTimes(1);
  });

  it("clears the favicon and completion state on unmount", async () => {
    setVisibility("hidden");
    vi.mocked(document.hasFocus).mockReturnValue(false);

    await render({ chatId: "chat-1", isWorking: true });
    await render({ chatId: "chat-1", isWorking: false });
    await flush();
    expect(setAgentDoneFavicon).toHaveBeenCalledTimes(1);

    const original = favicon.href;
    await act(async () => {
      root.unmount();
    });

    expect(favicon.getAttribute("data-nova-agent-done-favicon")).toBeNull();
    expect(favicon.href).toBe(original);
  });
});
