import { describe, expect, it, vi } from "vitest";

const { getUserIdentityForUser } = vi.hoisted(() => ({
  getUserIdentityForUser: vi.fn(
    async (): Promise<{ username: string | null; name: string | null; email: string | null }> => ({
      username: null,
      name: null,
      email: "marcus@example.com",
    })
  ),
}));

vi.mock("./db/users", () => ({ getUserIdentityForUser }));

const { assertHostedVmAllowed, DisposableAccountError, isDisposableEmailUser, newSignupRejectionMessage, shouldRejectNewSignup, DISPOSABLE_SIGNUP_MESSAGE, DUMMY_SIGNUP_MESSAGE } = await import(
  "./disposableAccount"
);

describe("shouldRejectNewSignup", () => {
  it("rejects a first-time identity on a throwaway mailbox", () => {
    expect(shouldRejectNewSignup(null, "b4f05b@tenmin.app")).toBe(true);
  });

  it("lets an existing account keep signing in even on a throwaway mailbox", () => {
    expect(shouldRejectNewSignup({ id: 14 }, "b4f05b@tenmin.app")).toBe(false);
  });

  it("lets a new lasting address through", () => {
    expect(shouldRejectNewSignup(null, "marcus@example.com")).toBe(false);
  });

  it("rejects a first-time identity on a template/bulk handle", () => {
    // A dummy-account farm signs up as `user<digits>`: that is not a
    // personal address, so no row is created for it.
    for (const email of ["user1234@gmail.com", "bot77@proton.me", "test5@outlook.com"]) {
      expect(shouldRejectNewSignup(null, email), email).toBe(true);
    }
  });

  it("still lets an existing account on a template handle keep signing in", () => {
    expect(shouldRejectNewSignup({ id: 9 }, "user1234@gmail.com")).toBe(false);
  });
});

describe("newSignupRejectionMessage", () => {
  it("uses the throwaway-mailbox refusal for a disposable address", () => {
    expect(newSignupRejectionMessage("b4f05b@tenmin.app")).toBe(DISPOSABLE_SIGNUP_MESSAGE);
  });

  it("uses the dummy-account refusal for a template handle", () => {
    expect(newSignupRejectionMessage("user1234@gmail.com")).toBe(DUMMY_SIGNUP_MESSAGE);
  });

  it("falls back to the disposable message for an address that is not rejected", () => {
    expect(newSignupRejectionMessage("marcus@example.com")).toBe(DISPOSABLE_SIGNUP_MESSAGE);
  });
});

describe("isDisposableEmailUser", () => {
  it("flags an account whose stored email is throwaway", async () => {
    getUserIdentityForUser.mockResolvedValueOnce({
      username: null,
      name: "temp",
      email: "eng04d32e18b@niceground.shop",
    });
    await expect(isDisposableEmailUser(11)).resolves.toBe(true);
  });

  it("does not flag a lasting address", async () => {
    getUserIdentityForUser.mockResolvedValueOnce({
      username: null,
      name: "Marcus",
      email: "mokmarcus068@gmail.com",
    });
    await expect(isDisposableEmailUser(1)).resolves.toBe(false);
  });
});

describe("assertHostedVmAllowed", () => {
  it("refuses Nova-hosted compute for a throwaway account", async () => {
    getUserIdentityForUser.mockResolvedValue({
      username: null,
      name: "temp",
      email: "b4f05b@tenmin.app",
    });
    await expect(assertHostedVmAllowed(14)).rejects.toBeInstanceOf(
      DisposableAccountError
    );
    await expect(assertHostedVmAllowed(14)).rejects.toThrow(/Connect your own machine/);
  });

  it("lets a lasting address start hosted compute", async () => {
    getUserIdentityForUser.mockResolvedValue({
      username: null,
      name: "Marcus",
      email: "mokmarcus068@gmail.com",
    });
    await expect(assertHostedVmAllowed(1)).resolves.toBeUndefined();
  });
});
