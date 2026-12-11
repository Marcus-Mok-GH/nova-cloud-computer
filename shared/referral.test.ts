import { describe, expect, it } from "vitest";
import {
  buildReferralLink,
  MAX_REFERRALS_PER_ACCOUNT,
  parseReferrerIdFromSearch,
  REFERRAL_BONUS_SHARE,
  referralBonusUnits,
} from "./referral";

describe("referralBonusUnits", () => {
  it("grants half of the daily limit", () => {
    expect(referralBonusUnits(5000)).toBe(2500);
    expect(referralBonusUnits(10000)).toBe(5000);
    expect(referralBonusUnits(1)).toBe(1);
  });

  it("grants nothing to an unlimited account or a zero allowance", () => {
    expect(referralBonusUnits(null)).toBe(0);
    expect(referralBonusUnits(0)).toBe(0);
  });

  it("rounds the half share", () => {
    expect(referralBonusUnits(101)).toBe(51);
    expect(REFERRAL_BONUS_SHARE).toBe(0.5);
  });
});

describe("buildReferralLink", () => {
  it("puts the owner id in the `ref` query of the app origin", () => {
    expect(buildReferralLink("https://nova.example", 42)).toBe("https://nova.example/?ref=42");
  });

  it("strips a trailing slash from the origin", () => {
    expect(buildReferralLink("https://nova.example/", 7)).toBe("https://nova.example/?ref=7");
  });
});

describe("parseReferrerIdFromSearch", () => {
  it("reads a positive integer referrer id", () => {
    expect(parseReferrerIdFromSearch("?ref=42")).toBe(42);
    expect(parseReferrerIdFromSearch("ref=7")).toBe(7);
    expect(parseReferrerIdFromSearch("?other=1&ref=9")).toBe(9);
  });

  it("degrades to null for malformed or absent values, never to an error", () => {
    expect(parseReferrerIdFromSearch("?ref=notanumber")).toBeNull();
    expect(parseReferrerIdFromSearch("?ref=0")).toBeNull();
    expect(parseReferrerIdFromSearch("?ref=-3")).toBeNull();
    expect(parseReferrerIdFromSearch("?ref=4.5")).toBeNull();
    expect(parseReferrerIdFromSearch("?ref=9999999999")).toBeNull();
    expect(parseReferrerIdFromSearch("")).toBeNull();
    expect(parseReferrerIdFromSearch(null)).toBeNull();
    expect(parseReferrerIdFromSearch(undefined)).toBeNull();
  });
});

describe("slot cap", () => {
  it("allows five referrals at a time", () => {
    expect(MAX_REFERRALS_PER_ACCOUNT).toBe(5);
  });
});
