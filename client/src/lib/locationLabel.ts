/**
 * The user's shared location label: a coarse, human-readable place name
 * ("Lisbon, Portugal") they explicitly accepted in Settings. Raw GPS
 * coordinates never leave the device's geolocation call and are never
 * stored - only this label is saved (server-side, migration 0079) and sent
 * with chat messages so the agent's prompt can carry local context.
 *
 * The label lives in localStorage so the chat hook can attach it to every
 * send without a settings round-trip; Settings writes it through
 * `setSharedLocationLabel` whenever the server-side value changes, and
 * clears it when the user opts out.
 */

const STORAGE_KEY = "nova.locationLabel";

/** The label the user accepted, or null when location sharing is off. */
export function getSharedLocationLabel(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(STORAGE_KEY)?.trim();
    return value ? value.slice(0, 120) : null;
  } catch {
    return null;
  }
}

/** Records (or, with null/empty, clears) the accepted label on this device. */
export function setSharedLocationLabel(label: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const trimmed = label?.trim().slice(0, 120) ?? "";
    if (trimmed) window.localStorage.setItem(STORAGE_KEY, trimmed);
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be unavailable (private mode, quota); sharing simply
    // stays off on this device until Settings saves again.
  }
}

/**
 * Resolves the browser's current position to a coarse place label via a
 * reverse-geocode lookup. Resolves null when geolocation is unavailable,
 * denied, or the lookup yields no place name - callers fall back to asking
 * the user to type their location instead. Coordinates are used only for
 * this one lookup and are never returned or stored.
 */
export function detectLocationLabel(): Promise<string | null> {
  return new Promise(resolve => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      resolve(null);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async position => {
        const { latitude, longitude } = position.coords;
        try {
          const response = await fetch(
            `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}&zoom=10&addressdetails=1`,
            { headers: { Accept: "application/json" } }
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
        }
      },
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 300_000 }
    );
  });
}
