/** Maximum bytes delivered by a single recording range request. */
export const MAX_RECORDING_CHUNK_BYTES = 1024 * 1024;

/** Only opaque UUIDs may address recordings; paths never cross the API. */
export function isBrowserRecordingId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value
    )
  );
}
