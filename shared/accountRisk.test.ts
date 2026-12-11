import { describe, expect, it } from "vitest";
import { classifyEmailRisk } from "./accountRisk";

describe("classifyEmailRisk", () => {
  it("rejects known throwaway mailboxes", () => {
    const risk = classifyEmailRisk("someone@mailinator.com");
    expect(risk.reject).toBe(true);
    expect(risk.reasons).toContain("disposable_mailbox");
  });

  it("rejects template handles no person would use", () => {
    for (const email of ["user1234@gmail.com", "bot77@gmail.com", "test5@gmail.com", "guest@gmail.com", "dummy999@proton.me"]) {
      const risk = classifyEmailRisk(email);
      expect(risk.reject, email).toBe(true);
      expect(risk.reasons).toContain("generic_handle");
    }
  });

  it("passes ordinary, lasting addresses clean", () => {
    for (const email of ["mokmarcus068@gmail.com", "marcus@example.com", "waleed.wit@gmail.com"]) {
      const risk = classifyEmailRisk(email);
      expect(risk.reject, email).toBe(false);
      expect(risk.reasons, email).toEqual([]);
    }
  });

  it("flags bulk-farm shapes without rejecting sign-in", () => {
    // A short word glued to five-or-more digits is the mass-signup signature:
    // the address may still sign in, but its owner draws no referral bonus.
    const digitSuffixed = classifyEmailRisk("nova123456@gmail.com");
    expect(digitSuffixed.reject).toBe(false);
    expect(digitSuffixed.reasons).toContain("digit_suffixed");

    // A typed name plus a 4-digit year is a normal, lasting handle.
    expect(classifyEmailRisk("marcus2026@gmail.com").reasons).toEqual([]);
  });

  it("flags long random local parts", () => {
    const risk = classifyEmailRisk("xk9m2q7vbn4wz1@gmail.com");
    expect(risk.reject).toBe(false);
    expect(risk.reasons).toContain("random_local");
  });

  it("flags digit-heavy and sequential locals", () => {
    expect(classifyEmailRisk("a12345678@gmail.com").reasons).toContain("digit_heavy");
    expect(classifyEmailRisk("test12345@gmail.com").reasons).toContain("sequential_digits");
  });

  it("is case-insensitive, trims, and never flags missing values", () => {
    expect(classifyEmailRisk("  USER1234@GMAIL.COM  ").reject).toBe(true);
    expect(classifyEmailRisk(null)).toEqual({ reject: false, reasons: [] });
    expect(classifyEmailRisk(undefined)).toEqual({ reject: false, reasons: [] });
    expect(classifyEmailRisk("")).toEqual({ reject: false, reasons: [] });
    expect(classifyEmailRisk("not-an-email")).toEqual({ reject: false, reasons: [] });
  });
});
