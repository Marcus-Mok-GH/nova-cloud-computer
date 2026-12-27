// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageCitations } from "./workspaceChat";
import type { MessageCitation } from "@/lib/chatMessages";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/components/DashboardLayout", () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <main>{children}</main>
  ),
}));
vi.mock("@/lib/speech", () => ({
  speakMessage: vi.fn(),
  stopAllSpeech: vi.fn(),
  stripMarkdownForSpeech: (text: string) => text,
  TTS_START_EVENT: "tts-start",
  TTS_STOP_EVENT: "tts-stop",
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

let container: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  container = undefined;
  root = undefined;
});

async function mount(node: React.ReactNode) {
  // A test may mount twice (the empty-state case does): tear the previous
  // root down first so afterEach only ever has the live one to clean up.
  if (root) await act(async () => root?.unmount());
  container?.remove();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
}

const citations: MessageCitation[] = [
  { url: "https://nova.example/docs", title: "Nova docs" },
  { url: "https://exa.ai/blog", title: "" },
];

describe("MessageCitations", () => {
  it("renders nothing when the turn cited no page", async () => {
    await mount(<MessageCitations citations={[]} />);
    expect(container!.querySelector('[data-testid="message-citations"]')).toBeNull();
    await mount(<MessageCitations />);
    expect(container!.querySelector('[data-testid="message-citations"]')).toBeNull();
  });

  it("stays collapsed until the reader opens it", async () => {
    await mount(<MessageCitations citations={citations} />);
    const toggle = container!.querySelector("button")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Citations");
    expect(toggle.textContent).toContain("2");
    // The list is not in the DOM at all, so a long answer stays readable.
    expect(
      container!.querySelector('[data-testid="message-citations-list"]')
    ).toBeNull();

    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const list = container!.querySelector(
      '[data-testid="message-citations-list"]'
    )!;
    expect(list.querySelectorAll("li")).toHaveLength(2);
    expect(list.textContent).toContain("Nova docs");
    // A source with no title is shown by its host.
    expect(list.textContent).toContain("exa.ai");

    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("links each source out in a new tab", async () => {
    await mount(<MessageCitations citations={citations} />);
    await act(async () => {
      container!.querySelector("button")!.click();
    });
    const links = Array.from(
      container!.querySelectorAll<HTMLAnchorElement>(
        '[data-testid="message-citations-list"] a'
      )
    );
    expect(links.map(link => link.getAttribute("href"))).toEqual([
      "https://nova.example/docs",
      "https://exa.ai/blog",
    ]);
    for (const link of links) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noreferrer noopener");
    }
  });
});
