import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearRememberedReferrer, rememberReferrerFromSearch, takeRememberedReferrer } from "./referralClaim";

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

  it("drops a stale mirror past the claim window", () => {
    rememberReferrerFromSearch("?ref=42");
    const stale = Date.now() + 48 * 60 * 60 * 1000 + 60 * 1000;
    expect(takeRememberedReferrer(stale)).toBeNull();
    // A fresh take (now, inside the window) still works.
    rememberReferrerFromSearch("?ref=42");
    expect(takeRememberedReferrer()).toBe(42);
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
