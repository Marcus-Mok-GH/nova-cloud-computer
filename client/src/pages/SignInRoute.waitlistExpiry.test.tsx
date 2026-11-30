// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitlistEndMsLocal } from "@shared/waitlist";
import SignInRoute from "./SignInRoute";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/components/NovaLogo", () => ({
  default: () => <span data-testid="nova-logo" />,
}));
// The real sign-in page pulls in the whole tRPC/auth shell; this test is about
// which page the gate renders over time, so a marker stands in for it.
vi.mock("./SignIn", () => ({ default: () => <h1>Sign in to Nova.</h1> }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const showsSignIn = () =>
  container.textContent?.includes("Sign in to Nova.") ?? false;
const showsWaitlist = () =>
  container.textContent?.includes("Join the waitlist") ?? false;

describe("SignInRoute crossing the reopen date", () => {
  it("swaps the waitlist for the real sign-in when the device clock reaches local midnight", async () => {
    const end = waitlistEndMsLocal();
    vi.setSystemTime(new Date(end - 2_000));
    await act(async () => {
      root.render(<SignInRoute />);
    });
    expect(showsWaitlist()).toBe(true);

    // Still short of midnight: nothing changes, so the timer cannot be early.
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(showsWaitlist()).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(showsSignIn()).toBe(true);
    expect(showsWaitlist()).toBe(false);
  });

  it("re-checks on focus so a device that slept through the boundary wakes into the app", async () => {
    const end = waitlistEndMsLocal();
    vi.setSystemTime(new Date(end - 60_000));
    await act(async () => {
      root.render(<SignInRoute />);
    });
    expect(showsWaitlist()).toBe(true);

    vi.setSystemTime(new Date(end + 1_000));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(showsSignIn()).toBe(true);
  });
});
