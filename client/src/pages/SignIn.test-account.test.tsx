// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SignIn from "./SignIn";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  invalidate: vi.fn(),
  fetchUser: vi.fn(),
  setLocation: vi.fn(),
  clearPendingSignIn: vi.fn(),
  rememberPendingSignIn: vi.fn(),
  updateLastActiveTimestamp: vi.fn(),
  sendVerificationOtp: vi.fn(),
  neonAvailable: true,
}));
vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({ isAuthenticated: false, loading: false }),
  updateLastActiveTimestamp: mocks.updateLastActiveTimestamp,
}));
vi.mock("@/lib/neonAuth", () => ({
  get neonAuth() {
    return mocks.neonAvailable
      ? { emailOtp: { sendVerificationOtp: mocks.sendVerificationOtp } }
      : null;
  },
  exchangeNeonVerifierAndGetJwt: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      auth: { me: { invalidate: mocks.invalidate, fetch: mocks.fetchUser } },
    }),
    referral: { claim: { useMutation: () => ({ mutateAsync: vi.fn() }) } },
  },
}));
vi.mock("@/lib/pendingSignIn", () => ({
  readPendingSignIn: () => null,
  rememberPendingSignIn: mocks.rememberPendingSignIn,
  clearPendingSignIn: mocks.clearPendingSignIn,
}));
vi.mock("wouter", () => ({
  useLocation: () => ["/sign-in", mocks.setLocation],
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/components/ui/input-otp", () => ({
  InputOTP: () => <input aria-label="Verification code" />,
  InputOTPGroup: () => null,
  InputOTPSlot: () => null,
}));

let container: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.resetAllMocks();
  mocks.neonAvailable = true;
  mocks.fetch.mockResolvedValue({ ok: true });
  mocks.fetchUser.mockResolvedValue({ id: 42 });
  mocks.sendVerificationOtp.mockResolvedValue({});
  vi.stubGlobal("fetch", mocks.fetch);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<SignIn />));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function submit(value: string, bypassBrowserValidation = false) {
  const input = container.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    if (bypassBrowserValidation) {
      container
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        );
    } else {
      container
        .querySelector<HTMLButtonElement>('button[type="submit"]')!
        .click();
    }
  });
}

describe("test-account sign-in", () => {
  it.each(["johndoe1007", "  johndoe1007  "])(
    "signs in %j from the existing button without OTP",
    async handle => {
      await submit(handle);
      expect(mocks.fetch).toHaveBeenCalledOnce();
      expect(mocks.fetch).toHaveBeenCalledWith("/api/test-account/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ handle: "johndoe1007" }),
      });
      expect(mocks.invalidate).toHaveBeenCalledOnce();
      expect(mocks.fetchUser).toHaveBeenCalledOnce();
      expect(mocks.clearPendingSignIn).toHaveBeenCalledOnce();
      expect(mocks.updateLastActiveTimestamp).toHaveBeenCalledWith(42);
      expect(mocks.setLocation).toHaveBeenCalledWith("/app");
      expect(mocks.sendVerificationOtp).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Check your email.");
    }
  );
  it("works when Neon Auth is unavailable", async () => {
    mocks.neonAvailable = false;
    await submit("johndoe1007");
    expect(mocks.setLocation).toHaveBeenCalledWith("/app");
    expect(mocks.sendVerificationOtp).not.toHaveBeenCalled();
  });
  it("shows the server error for a 400 response and stays on the first step", async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: "Test account is unavailable. Please try again.",
      }),
    });
    await submit("johndoe1007");
    expect(container.textContent).toContain(
      "Test account is unavailable. Please try again."
    );
    expect(mocks.invalidate).not.toHaveBeenCalled();
    expect(mocks.setLocation).not.toHaveBeenCalled();
    expect(mocks.sendVerificationOtp).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLButtonElement>('button[type="submit"]')!
        .disabled
    ).toBe(false);
  });
  it("uses a fallback when the error response is not JSON", async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      json: async () => {
        throw new Error("Invalid JSON");
      },
    });
    await submit("johndoe1007");
    expect(container.textContent).toContain(
      "Nova could not sign in the test account. Please try again."
    );
    expect(mocks.setLocation).not.toHaveBeenCalled();
  });
  it("reports a missing session without navigating", async () => {
    mocks.fetchUser.mockResolvedValue(null);
    await submit("johndoe1007");
    expect(container.textContent).toContain(
      "Signed in, but Nova could not load your account session. Please try again."
    );
    expect(mocks.clearPendingSignIn).not.toHaveBeenCalled();
    expect(mocks.setLocation).not.toHaveBeenCalled();
  });
  it("handles a network error and enables another attempt", async () => {
    mocks.fetch.mockRejectedValue(new Error("Network unavailable"));
    await submit("johndoe1007");
    expect(container.textContent).toContain("Network unavailable");
    expect(mocks.setLocation).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLButtonElement>('button[type="submit"]')!
        .disabled
    ).toBe(false);
  });
  it("keeps a different-case handle on the normal email validation path", async () => {
    await submit("JOHNDOE1007", true);
    expect(container.textContent).toContain(
      "Please enter a valid email address, like you@example.com."
    );
    expect(container.querySelector("form")!.noValidate).toBe(false);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.sendVerificationOtp).not.toHaveBeenCalled();
    expect(mocks.setLocation).not.toHaveBeenCalled();
  });
  it("still sends an OTP for a normal email", async () => {
    await submit("visitor@example.com");
    expect(mocks.sendVerificationOtp).toHaveBeenCalledOnce();
    expect(mocks.sendVerificationOtp).toHaveBeenCalledWith({
      email: "visitor@example.com",
      type: "sign-in",
    });
    expect(mocks.rememberPendingSignIn).toHaveBeenCalledWith(
      "visitor@example.com"
    );
    expect(container.textContent).toContain("Check your email.");
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.setLocation).not.toHaveBeenCalled();
  });
});
