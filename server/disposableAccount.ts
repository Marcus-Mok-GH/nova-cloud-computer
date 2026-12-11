/**
 * Temporary-email account policy.
 *
 * New identities on a known throwaway mailbox never get a Nova user row.
 * Existing rows stay signed in so we can flag them: no daily credits, no
 * hosted VM. They are prompted to attach their own machine instead.
 */
import { classifyEmailRisk } from "@shared/accountRisk";
import { isDisposableEmail } from "@shared/disposableEmail";
import { getUserIdentityForUser } from "./db/users";

export const DISPOSABLE_SIGNUP_MESSAGE =
  "Nova does not accept temporary or disposable email addresses. Use a lasting address.";

export const DUMMY_SIGNUP_MESSAGE =
  "That email address looks like an automated or throwaway account. Use a personal, lasting address to join Nova.";

export const HOSTED_VM_BLOCKED_MESSAGE =
  "Hosted virtual machines are not available on temporary-email accounts. Connect your own machine over SSH from Settings → Connections, or use another connection there.";

/** True when this is a first-time sign-in whose address is a throwaway
 * mailbox or a bulk/template handle the account-risk classifier rejects. */
export function shouldRejectNewSignup(
  existingUser: { id: number } | null | undefined,
  email: string | null | undefined
): boolean {
  return !existingUser && classifyEmailRisk(email).reject;
}

/** The user-facing refusal for a rejected first-time sign-in. */
export function newSignupRejectionMessage(email: string | null | undefined): string {
  const { reject, reasons } = classifyEmailRisk(email);
  if (!reject) return DISPOSABLE_SIGNUP_MESSAGE;
  return reasons.includes("disposable_mailbox") ? DISPOSABLE_SIGNUP_MESSAGE : DUMMY_SIGNUP_MESSAGE;
}

/** True when the stored account email is a known throwaway mailbox. */
export async function isDisposableEmailUser(ownerId: number): Promise<boolean> {
  const identity = await getUserIdentityForUser(ownerId);
  return isDisposableEmail(identity.email);
}

/**
 * Throws the hosted-VM refusal for a throwaway account. Shared by the VM
 * start path and the terminal, because both hand out Nova-hosted compute -
 * a flagged account may still attach its own machine instead.
 */
export async function assertHostedVmAllowed(ownerId: number): Promise<void> {
  if (await isDisposableEmailUser(ownerId)) {
    throw new DisposableAccountError(HOSTED_VM_BLOCKED_MESSAGE);
  }
}

/** The account is usable, but its throwaway address bars Nova-hosted compute. */
export class DisposableAccountError extends Error {
  constructor(message: string = HOSTED_VM_BLOCKED_MESSAGE) {
    super(message);
    this.name = "DisposableAccountError";
  }
}
