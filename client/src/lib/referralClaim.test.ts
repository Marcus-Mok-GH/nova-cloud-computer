import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRememberedReferrer,
  peekRememberedReferrer,
  REFERRAL_MIRROR_TTL_MS,
  rememberReferrerFromSearch,
  takeRememberedReferrer,
} from "./referralClaim";

/** A tiny in-memory Storage stand-in (the page never runs in node, so the
 * module's `globalThis.localStorage` guard must find this stub). */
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
  vi.stubGlobal("localStorage", createStorage());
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

  it("lives in localStorage, not sessionStorage: tab closes and cookie clears cannot drop it", () => {
    // A closed tab wipes sessionStorage; deleting the site's cookies wipes
    // cookies. The mirror must survive both - so it is written to
    // localStorage, and the module must not touch sessionStorage at all.
    const sessionStub = createStorage();
    vi.stubGlobal("sessionStorage", sessionStub);
    rememberReferrerFromSearch("?ref=42");
    expect((globalThis.localStorage as ReturnType<typeof createStorage>).setItem).toHaveBeenCalled();
    expect(sessionStub.setItem).not.toHaveBeenCalled();
    // Simulate the tab closing: a new sessionStorage is empty, and the
    // browser's cookie deletion removes nothing from localStorage.
    vi.stubGlobal("sessionStorage", createStorage());
    expect(peekRememberedReferrer()).toBe(42);
  });

  it("drops a mirror past the 7-day hygiene cap", () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    rememberReferrerFromSearch("?ref=42");
    // Just inside the cap: still honored (the server still gates the claim
    // on the 48h account window; this is only a storage-hygiene drop).
    vi.setSystemTime(t0 + REFERRAL_MIRROR_TTL_MS - 60_000);
    expect(peekRememberedReferrer()).toBe(42);
    // Past the cap: dropped from storage.
    vi.setSystemTime(t0 + REFERRAL_MIRROR_TTL_MS + 60_000);
    expect(peekRememberedReferrer()).toBeNull();
    vi.useRealTimers();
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

  it("no-ops when storage is unavailable", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(() => {
      rememberReferrerFromSearch("?ref=5");
      takeRememberedReferrer();
      clearRememberedReferrer();
    }).not.toThrow();
    expect(takeRememberedReferrer()).toBeNull();
  });
});
