import { afterEach, describe, expect, it } from "vitest";
import {
  getNeonAuthBaseUrls,
  getProxiedRequestOrigin,
  isNeonAuthFailoverResponse,
  isSameOriginProxiedRequest,
  markNeonAuthHopUnavailable,
  neonAuthHopUnavailableUntil,
  orderNeonAuthHops,
  resetNeonAuthHopMemoForTests,
} from "./[...path]";

const VARS = [
  "NEON_AUTH_BASE_URL",
  "NEON_AUTH_BACKUP_BASE_URL",
  "NEON_AUTH_BACKUP2_BASE_URL",
  "NEON_AUTH_BACKUP3_BASE_URL",
  "NEON_AUTH_BACKUP4_BASE_URL",
  "NEON_AUTH_BACKUP5_BASE_URL",
];

describe("getNeonAuthBaseUrls", () => {
  afterEach(() => {
    for (const name of VARS) delete process.env[name];
  });

  it("walks primary -> backup -> backup2 -> backup3 ...", () => {
    process.env.NEON_AUTH_BASE_URL = "https://p.example";
    process.env.NEON_AUTH_BACKUP_BASE_URL = "https://b.example";
    process.env.NEON_AUTH_BACKUP2_BASE_URL = "https://b2.example";
    process.env.NEON_AUTH_BACKUP3_BASE_URL = "https://b3.example";
    process.env.NEON_AUTH_BACKUP4_BASE_URL = "https://b4.example";
    process.env.NEON_AUTH_BACKUP5_BASE_URL = "https://b5.example";
    expect(getNeonAuthBaseUrls()).toEqual([
      "https://p.example",
      "https://b.example",
      "https://b2.example",
      "https://b3.example",
      "https://b4.example",
      "https://b5.example",
    ]);
  });

  it("ignores empty or duplicate entries", () => {
    process.env.NEON_AUTH_BASE_URL = "https://p.example";
    process.env.NEON_AUTH_BACKUP_BASE_URL = "https://p.example";
    process.env.NEON_AUTH_BACKUP2_BASE_URL = "https://b2.example/";
    expect(getNeonAuthBaseUrls()).toEqual(["https://p.example", "https://b2.example"]);
  });

  it("returns nothing without a primary", () => {
    process.env.NEON_AUTH_BACKUP2_BASE_URL = "https://b2.example";
    expect(getNeonAuthBaseUrls()).toEqual([]);
  });
});

describe("isNeonAuthFailoverResponse", () => {
  it("treats quota-shaped refusals as failover-worthy", () => {
    const quotaBody =
      '{"message":"Your account or project has exceeded the quota. Upgrade your plan to increase limits.","code":"GENERIC_QUOTA_EXCEEDED"}';
    expect(isNeonAuthFailoverResponse(402, quotaBody)).toBe(true);
    expect(isNeonAuthFailoverResponse(503, "{}")).toBe(false);
    expect(isNeonAuthFailoverResponse(401, quotaBody)).toBe(false);
    expect(isNeonAuthFailoverResponse(404, "not found")).toBe(false);
  });
});

describe("getProxiedRequestOrigin", () => {
  it("reconstructs the browser-facing origin from Vercel's forwarded headers", () => {
    expect(
      getProxiedRequestOrigin({
        headers: { host: "nova-cloud-computer.vercel.app", "x-forwarded-proto": "https" },
      } as any),
    ).toBe("https://nova-cloud-computer.vercel.app");
  });

  it("defaults to https when the platform omits the protocol", () => {
    expect(getProxiedRequestOrigin({ headers: { host: "nova.example" } } as any)).toBe("https://nova.example");
  });

  it("returns null without a host header", () => {
    expect(getProxiedRequestOrigin({ headers: {} } as any)).toBeNull();
  });
});

describe("isSameOriginProxiedRequest", () => {
  const req = (headers: Record<string, string>) => ({ headers } as any);

  it("accepts the deployment's own Origin", () => {
    expect(
      isSameOriginProxiedRequest(
        req({ host: "nova.example", "x-forwarded-proto": "https", origin: "https://nova.example" }),
      ),
    ).toBe(true);
  });

  it("accepts a same-origin Referer when the browser omits Origin", () => {
    expect(
      isSameOriginProxiedRequest(
        req({ host: "nova.example", "x-forwarded-proto": "https", referer: "https://nova.example/sign-in" }),
      ),
    ).toBe(true);
  });

  it("refuses a cross-site Origin", () => {
    expect(
      isSameOriginProxiedRequest(
        req({ host: "nova.example", "x-forwarded-proto": "https", origin: "https://evil.example" }),
      ),
    ).toBe(false);
  });

  it("refuses scheme downgrades even on the same host", () => {
    expect(
      isSameOriginProxiedRequest(req({ host: "nova.example", "x-forwarded-proto": "https", origin: "http://nova.example" })),
    ).toBe(false);
  });

  it("refuses the literal null Origin and requests with no claim at all", () => {
    expect(isSameOriginProxiedRequest(req({ host: "nova.example", origin: "null" }))).toBe(false);
    expect(isSameOriginProxiedRequest(req({ host: "nova.example" }))).toBe(false);
  });
});

describe("orderNeonAuthHops", () => {
  afterEach(() => {
    resetNeonAuthHopMemoForTests();
  });

  it("sends known-dead hops to the back, preserving chain order", () => {
    const urls = ["https://p.example", "https://b1.example", "https://b2.example"];
    markNeonAuthHopUnavailable("https://p.example", 1_000);
    markNeonAuthHopUnavailable("https://b1.example", 1_000);
    expect(orderNeonAuthHops(urls, 2_000)).toEqual([
      "https://b2.example",
      "https://p.example",
      "https://b1.example",
    ]);
  });

  it("walks everything in chain order when every hop is marked dead", () => {
    const urls = ["https://p.example", "https://b1.example"];
    markNeonAuthHopUnavailable("https://p.example", 1_000);
    markNeonAuthHopUnavailable("https://b1.example", 1_000);
    expect(orderNeonAuthHops(urls, 2_000)).toEqual(urls);
  });

  it("lets a hop back into rotation once the dead mark expires", () => {
    markNeonAuthHopUnavailable("https://p.example", 0);
    expect(neonAuthHopUnavailableUntil("https://p.example")).toBe(15 * 60 * 1000);
    const urls = ["https://p.example", "https://b.example"];
    // Just before expiry the dead hop still trails a live one...
    expect(orderNeonAuthHops(urls, 15 * 60 * 1000 - 1)).toEqual([
      "https://b.example",
      "https://p.example",
    ]);
    // ...and at expiry it is back in chain order.
    expect(orderNeonAuthHops(urls, 15 * 60 * 1000)).toEqual(urls);
  });
});
