/**
 * Email handling for the sign-in OTP flow.
 *
 * Reading the email straight from the form at submit time matters: autofill,
 * password managers, and IME input can update the input element without
 * React's onChange ever firing. Submitting that stale React state sent an
 * empty or partial email upstream, and Neon's generic INVALID_EMAIL reply
 * surfaced as the misleading "Invalid email address format" dead end even
 * though the address on screen was perfectly valid.
 */

export const EMAIL_INPUT_NAME = "email";

/**
 * Shown when a NEW sign-up arrives on a throwaway mailbox or a bulk/template
 * handle the server's account-risk classifier rejects. Existing accounts on
 * those addresses stay signed in, so this is only ever the answer to a
 * first-time sign-in.
 */
export const disposableSignInMessage =
  "Nova does not accept this email address for new accounts - temporary mailboxes and automated or throwaway handles are not allowed. Use a personal, lasting address.";

/**
 * Matches a normal, deliverable-looking address. Deliberately permissive
 * about the domain: this form cannot tell a new sign-up from a returning
 * flagged account, and refusing the address here would lock existing
 * temporary-email accounts out of their own workspace. The server decides -
 * it refuses only a first-time identity and keeps existing rows signed in.
 */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Reads the email from the submitted form, trimmed of stray whitespace. */
export function readSubmittedEmail(form: FormData) {
  const value = form.get(EMAIL_INPUT_NAME);
  return (typeof value === "string" ? value : "").trim();
}

/** Whether the submitted value looks like a usable email address. */
export function isValidSignInEmail(email: string) {
  return EMAIL_PATTERN.test(email);
}

/**
 * The refusal to show on the sign-in form, or null when the address is fine
 * to send an OTP to. Format only: the throwaway-domain refusal belongs to the
 * server, which can see whether the address already owns a Nova row.
 */
export function signInEmailError(email: string): string | null {
  if (!EMAIL_PATTERN.test(email)) {
    return "Please enter a valid email address, like you@example.com.";
  }
  return null;
}

/**
 * Neon maps several upstream failures (rejected domains, provider hiccups)
 * to the generic INVALID_EMAIL error, which the SDK renders as
 * "Invalid email address format". Since the value was already validated
 * locally, relay something actionable instead.
 */
export function friendlyOtpSendError(
  message: string | undefined,
  fallback: string
) {
  if (!message) return fallback;
  if (/invalid email/i.test(message)) {
    return "Nova's sign-in service could not send a code to that address. Double-check the email or try a different one.";
  }
  return message;
}

