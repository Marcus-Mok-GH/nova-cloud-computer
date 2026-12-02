/**
 * Temporary / disposable mailbox detection.
 *
 * Nova refuses new sign-ups from these domains and flags existing accounts
 * so they cannot draw daily credits or create hosted VMs. Matching is by
 * registrable domain, so mail.temp-mail.org is caught as temp-mail.org.
 */

const DISPOSABLE_DOMAINS = new Set([
  "0-mail.com",
  "10minutemail.com",
  "10minutemail.net",
  "1secmail.com",
  "discard.email",
  "dispostable.com",
  "emailondeck.com",
  "fakeinbox.com",
  "getnada.com",
  "guerillamail.com",
  "guerrillamail.com",
  "guerrillamail.org",
  "inboxkitten.com",
  "mail.tm",
  "mailinator.com",
  "mailinator.net",
  "mailnesia.com",
  "mailtemp.net",
  "maildrop.cc",
  "mintemail.com",
  "mohmal.com",
  "niceground.shop",
  "sharklasers.com",
  "temp-mail.io",
  "temp-mail.org",
  "tempmail.com",
  "tempmailo.com",
  "tenmin.app",
  "throwaway.email",
  "trash-mail.com",
  "trashmail.com",
  "tmpmail.org",
  "uberip.com",
  "yopmail.com",
  "yopmail.fr",
]);

function registrableDomain(email: string): string | null {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf("@");
  if (at < 1 || at === trimmed.length - 1) return null;
  const host = trimmed.slice(at + 1).toLowerCase();
  if (!host.includes(".")) return null;
  return host;
}

/** True when the address is issued by a known throwaway mailbox provider. */
export function isDisposableEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const host = registrableDomain(email);
  if (!host) return false;
  const labels = host.split(".");
  for (let i = 0; i < labels.length - 1; i += 1) {
    if (DISPOSABLE_DOMAINS.has(labels.slice(i).join("."))) return true;
  }
  return false;
}
