/**
 * The user's shared location label: a coarse, human-readable place name
 * ("Lisbon, Portugal") they explicitly accepted in Settings. Only this label
 * is saved (server-side, migration 0079) and sent with chat messages so the
 * agent's prompt can carry local context. The server-side saved setting is
 * the consent record of truth - the agent resolves it fresh at execution
 * time - so this cache is only a convenience copy for the send path.
 *
 * The cache is scoped to the authenticated account: an origin-wide key would
 * leak one account's label into the next account signed into the same
 * browser profile. Settings writes it through `setSharedLocationLabel`
 * whenever the server-side value changes (including clearing it on opt-out),
 * and `reconcileSharedLocationLabel` drops a stale copy when the server
 * value no longer matches. Logout clears every account's copy.
 */

const STORAGE_KEY_PREFIX = "nova.locationLabel";
const LEGACY_STORAGE_KEY = "nova.locationLabel";
const REVERSE_GEOCODE_TIMEOUT_MS = 8_000;

function storageKeyFor(userId?: number | null): string | null {
  return userId != null ? `${STORAGE_KEY_PREFIX}_user_${userId}` : null;
}

/** The label the given account accepted on this device, or null when off. */
export function getSharedLocationLabel(userId?: number | null): string | null {
  if (typeof window === "undefined") return null;
  const key = storageKeyFor(userId);
  if (!key) return null;
  try {
    const value = window.localStorage.getItem(key)?.trim();
    return value ? value.slice(0, 120) : null;
  } catch {
    return null;
  }
}

/**
 * Records (or, with null/empty, clears) the accepted label for the given
 * account on this device. Without an account id nothing is stored: an
 * unscoped copy is exactly the cross-account leak this cache must avoid.
 */
export function setSharedLocationLabel(
  label: string | null,
  userId?: number | null
): void {
  if (typeof window === "undefined") return;
  const key = storageKeyFor(userId);
  if (!key) return;
  try {
    const trimmed = label?.trim().slice(0, 120) ?? "";
    if (trimmed) window.localStorage.setItem(key, trimmed);
    else window.localStorage.removeItem(key);
  } catch {
    // Storage can be unavailable (private mode, quota); sharing simply
    // stays off on this device until Settings saves again.
  }
}

/**
 * Aligns this device's cached copy with the server-side setting: when the
 * server value differs (revoked on another device, edited elsewhere), the
 * cache follows the server. Called when Settings loads so a stale label from
 * another device stops being sent from here.
 */
export function reconcileSharedLocationLabel(
  serverLabel: string | null,
  userId?: number | null
): void {
  setSharedLocationLabel(serverLabel, userId);
}

/** Clears every account's cached label and the pre-scoping legacy key. */
export function clearSharedLocationLabels(): void {
  if (typeof window === "undefined") return;
  try {
    const stale: string[] = [];
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      if (key && key.startsWith(STORAGE_KEY_PREFIX)) stale.push(key);
    }
    stale.push(LEGACY_STORAGE_KEY);
    for (const key of stale) window.localStorage.removeItem(key);
  } catch {
    // Storage can be unavailable; there is nothing readable to clear.
  }
}

/**
 * Resolves the browser's current position to a coarse place label via a
 * reverse-geocode lookup. Coordinates are rounded to ~1 km before they are
 * sent to OpenStreetMap's Nominatim service (the Settings copy discloses
 * this), are used only for that one lookup, and are never returned or
 * stored. The fetch has its own deadline covering the response body, so a
 * stalled lookup resolves null instead of leaving the caller hanging.
 * Resolves null when geolocation is unavailable, denied, timed out, or the
 * lookup yields no place name - callers fall back to manual entry.
 */
export function detectLocationLabel(): Promise<string | null> {
  return new Promise(resolve => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      resolve(null);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async position => {
        // ~1 km rounding: enough for a city-level label, far less precise
        // than the raw fix the browser handed us.
        const latitude = Math.round(position.coords.latitude * 100) / 100;
        const longitude = Math.round(position.coords.longitude * 100) / 100;
        const controller = new AbortController();
        const timer = window.setTimeout(
          () => controller.abort(),
          REVERSE_GEOCODE_TIMEOUT_MS
        );
        try {
          const response = await fetch(
            `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}&zoom=10&addressdetails=1`,
            { headers: { Accept: "application/json" }, signal: controller.signal }
          );
          if (!response.ok) {
            resolve(null);
            return;
          }
          const data = (await response.json()) as {
            address?: {
              city?: string;
              town?: string;
              village?: string;
              state?: string;
              country?: string;
            };
            display_name?: string;
          };
          const place =
            data.address?.city ??
            data.address?.town ??
            data.address?.village ??
            data.address?.state;
          const country = data.address?.country;
          const label = [place, country].filter(Boolean).join(", ");
          resolve(label || data.display_name?.split(", ").slice(0, 2).join(", ") || null);
        } catch {
          resolve(null);
        } finally {
          window.clearTimeout(timer);
        }
      },
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 300_000 }
    );
  });
}
