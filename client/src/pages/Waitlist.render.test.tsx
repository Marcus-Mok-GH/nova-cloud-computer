import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Waitlist from "./Waitlist";
import SignInRoute from "./SignInRoute";
import { waitlistEndMsLocal } from "@shared/waitlist";

vi.mock("@/components/NovaLogo", () => ({
  default: () => <span data-testid="nova-logo" />,
}));
// The real sign-in page pulls in the whole tRPC/auth shell; the gate only has to
// decide which page is rendered, so a marker stands in for it here.
vi.mock("./SignIn", () => ({ default: () => <h1>Sign in to Nova.</h1> }));

afterEach(() => {
  vi.useRealTimers();
});

describe("Waitlist page", () => {
  it("promises one email when Nova returns and collects an address", () => {
    const markup = renderToStaticMarkup(<Waitlist />);
    expect(markup).toContain("Nova is back on 1 December.");
    expect(markup).toContain('type="email"');
    expect(markup).toContain("you@example.com");
    expect(markup).toContain("Join the waitlist");
    expect(markup).toContain("One email when we’re back.");
  });

  it("apologises for the disruption without promising credits", () => {
    // The note has to be where the inconvenience is actually being felt. Nova
    // no longer sells or grants balances, so the apology must not promise one.
    const markup = renderToStaticMarkup(<Waitlist />);
    expect(markup).toContain("We’re sorry for the disruption.");
    expect(markup).toContain("keeps its workspace, plan, and daily usage limit");
    expect(markup).not.toContain("$1.00");
    expect(markup).not.toContain("never expire");
  });

  it("never offers a way into the product during the outage", () => {
    const markup = renderToStaticMarkup(<Waitlist />);
    expect(markup).not.toContain("Sign in");
    expect(markup).not.toContain("Email me a sign-in code");
  });
});

describe("SignInRoute gate", () => {
  it("shows the waitlist while the window is open", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(waitlistEndMsLocal() - 60_000));
    expect(renderToStaticMarkup(<SignInRoute />)).toContain(
      "Join the waitlist"
    );
  });

  it("restores the real sign-in once Nova is back", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(waitlistEndMsLocal()));
    expect(renderToStaticMarkup(<SignInRoute />)).toContain("Sign in to Nova.");
  });
});
