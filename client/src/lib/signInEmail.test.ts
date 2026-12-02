import { describe, expect, it } from "vitest";
import {
  EMAIL_INPUT_NAME,
  friendlyOtpSendError,
  isValidSignInEmail,
  readSubmittedEmail,
  signInEmailError,
} from "./signInEmail";

function formWithEmail(value: string | null) {
  const form = new FormData();
  if (value !== null) form.append(EMAIL_INPUT_NAME, value);
  return form;
}

describe("readSubmittedEmail", () => {
  it("reads and trims the live input value", () => {
    expect(readSubmittedEmail(formWithEmail("  user@example.com \n"))).toBe(
      "user@example.com"
    );
  });

  it("returns an empty string when the field is missing", () => {
    expect(readSubmittedEmail(new FormData())).toBe("");
  });
});

describe("isValidSignInEmail", () => {
  // Returning flagged accounts must still be able to request a code: only the
  // server can tell a first-time sign-up from an existing row, and refusing the
  // domain here locked those accounts out of their own workspace for good.
  it("accepts temporary domains so flagged accounts can still sign in", () => {
    expect(isValidSignInEmail("novaverify1789469673@uberip.com")).toBe(true);
    expect(isValidSignInEmail("someone@mail.temp-mail.org")).toBe(true);
    expect(isValidSignInEmail("b4f05b@tenmin.app")).toBe(true);
  });

  it("accepts ordinary addresses", () => {
    expect(isValidSignInEmail("marcus@example.com")).toBe(true);
  });

  it("rejects values that cannot carry an OTP", () => {
    expect(isValidSignInEmail("")).toBe(false);
    expect(isValidSignInEmail("notanemail")).toBe(false);
    expect(isValidSignInEmail("user@")).toBe(false);
    expect(isValidSignInEmail("@example.com")).toBe(false);
    expect(isValidSignInEmail("user @example.com")).toBe(false);
  });
});

describe("friendlyOtpSendError", () => {
  it("turns the generic invalid-email dead end into an actionable message", () => {
    expect(friendlyOtpSendError("Invalid email address format", "fallback")).toBe(
      "Nova's sign-in service could not send a code to that address. Double-check the email or try a different one."
    );
  });

  it("keeps other upstream messages intact", () => {
    expect(friendlyOtpSendError("Too many requests. Try later.", "fallback")).toBe(
      "Too many requests. Try later."
    );
  });

  it("falls back when no message is available", () => {
    expect(friendlyOtpSendError(undefined, "Nova could not send that sign-in code.")).toBe(
      "Nova could not send that sign-in code."
    );
  });
});

describe("signInEmailError", () => {
  it("asks for a real address when the value is not an email", () => {
    expect(signInEmailError("notanemail")).toMatch(/valid email/i);
  });

  it("does not refuse a throwaway domain - the server decides on sign-up", () => {
    expect(signInEmailError("b4f05b@tenmin.app")).toBeNull();
  });

  it("returns null for a lasting address", () => {
    expect(signInEmailError("marcus@example.com")).toBeNull();
  });
});
