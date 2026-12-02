import { describe, expect, it } from "vitest";
import { isDisposableEmail } from "./disposableEmail";

describe("isDisposableEmail", () => {
  it("flags known temporary providers, including subdomains", () => {
    expect(isDisposableEmail("b4f05b@tenmin.app")).toBe(true);
    expect(isDisposableEmail("eng04d32e18b@niceground.shop")).toBe(true);
    expect(isDisposableEmail("someone@mail.temp-mail.org")).toBe(true);
    expect(isDisposableEmail("y94k3a@sharklasers.com")).toBe(true);
    expect(isDisposableEmail("user@mailinator.com")).toBe(true);
  });

  it("is case-insensitive and trims the address", () => {
    expect(isDisposableEmail("  User@TENMIN.APP  ")).toBe(true);
  });

  it("accepts ordinary lasting addresses", () => {
    expect(isDisposableEmail("mokmarcus068@gmail.com")).toBe(false);
    expect(isDisposableEmail("waleed.wit@gmail.com")).toBe(false);
    expect(isDisposableEmail("marcus@example.com")).toBe(false);
  });

  it("does not flag missing or malformed values", () => {
    expect(isDisposableEmail(null)).toBe(false);
    expect(isDisposableEmail(undefined)).toBe(false);
    expect(isDisposableEmail("")).toBe(false);
    expect(isDisposableEmail("not-an-email")).toBe(false);
  });
});
