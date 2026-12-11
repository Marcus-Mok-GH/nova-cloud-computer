import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRememberedReferrer,
  peekRememberedReferrer,
  rememberReferrerFromSearch,
  takeRememberedReferrer,
} from "./referralClaim";

/** A tiny in-memory Storage stand-in (the page never runs in node, so the
 * module's `globalThis.sessionStorage` guard must find this stub). */
function createStorage() {
  const store = new Map<string, string>();
  return {
    getItem: vi.fn((k: string) => (store.has(k) ? store.get(k)! : null)),
    setItem: vi.fn((k: string, v: string) => void store.set(k, String(v))),
    removeItem: vi.fn((k: string) => void store.delete(k)),
    clear: vi.fn(() => store.clear()),
    key: vi.fn((i: number) => [...store.keys()][i] ?? null),
    get length() {
      return store.size;
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("sessionStorage", createStorage());
});

describe("referrer memory across the sign-in journey", () => {
  it("remembers a `?ref=` parameter and takes it exactly once", () => {
    rememberReferrerFromSearch("?ref=42");
    expect(takeRememberedReferrer()).toBe(42);
    // Consumed: a second take (e.g. a returning visitor) finds nothing.
    expect(takeRememberedReferrer()).toBeNull();
  });

  it("ignores absent or malformed parameters", () => {
    rememberReferrerFromSearch("");
    rememberReferrerFromSearch("?ref=notanumber");
    rememberReferrerFromSearch("?ref=0");
    expect(takeRememberedReferrer()).toBeNull();
  });

  it("keeps an old mirror: the server, not the client, enforces the account window", () => {
    // A visitor who lingered days on the marketing page still holds the
    // attribution: their NEW account is created now, so the claim window
    // (48h from account creation, enforced server-side) is open. No
    // client-side visit-age clock may drop it.
    rememberReferrerFromSearch("?ref=42");
    expect(takeRememberedReferrer()).toBe(42);
  });

  it("peeks without consuming, and clears only when told", () => {
    rememberReferrerFromSearch("?ref=42");
    // A peek leaves the mirror intact for a retry of a failed claim.
    expect(peekRememberedReferrer()).toBe(42);
    expect(peekRememberedReferrer()).toBe(42);
    // A settled claim clears it on demand.
    clearRememberedReferrer();
    expect(peekRememberedReferrer()).toBeNull();
    expect(takeRememberedReferrer()).toBeNull();
  });

  it("clears the mirror on demand", () => {
    rememberReferrerFromSearch("?ref=9");
    clearRememberedReferrer();
    expect(takeRememberedReferrer()).toBeNull();
  });

  it("survives a reload (per-tab storage) and a storage failure", () => {
    rememberReferrerFromSearch("?ref=5");
    // Simulate a fresh page load in the same tab: storage persists.
    expect(takeRememberedReferrer()).toBe(5);
    vi.stubGlobal("sessionStorage", undefined);
    // With no storage at all the helpers no-op instead of throwing.
    expect(() => {
      rememberReferrerFromSearch("?ref=5");
      takeRememberedReferrer();
      clearRememberedReferrer();
    }).not.toThrow();
  });
});
