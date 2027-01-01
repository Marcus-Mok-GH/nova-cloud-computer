import {
  isBrowserRecordingId,
  MAX_RECORDING_CHUNK_BYTES,
} from "@shared/browserRecording";
import { getNeonAccessToken } from "./neonAuth";

// Blob playback buffers the entire recording before playback starts.
export const MAX_RECORDING_BLOB_BYTES = 32 * 1024 * 1024;
export class RecordingPlaybackError extends Error {}

/** Retry native media failures with header-only auth and bounded range reads. */
export async function fetchBrowserRecording(
  id: string,
  signal: AbortSignal
): Promise<Blob> {
  if (!isBrowserRecordingId(id))
    throw new RecordingPlaybackError("Invalid recording ID.");
  const token = await getNeonAccessToken();
  signal.throwIfAborted();
  if (!token)
    throw new RecordingPlaybackError(
      "The browser recording could not be loaded. Please sign in again."
    );
  const parts: BlobPart[] = [];
  let offset = 0;
  let total: number | undefined;
  do {
    signal.throwIfAborted();
    const requestedEnd =
      Math.min(offset + MAX_RECORDING_CHUNK_BYTES, total ?? Infinity) - 1;
    const response = await fetch(
      "/api/browser/recording/" + encodeURIComponent(id),
      {
        headers: {
          Authorization: "Bearer " + token,
          Range: "bytes=" + offset + "-" + requestedEnd,
        },
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        signal,
      }
    );
    const invalidRange = () =>
      new RecordingPlaybackError(
        "The browser recording returned an invalid byte range."
      );
    const contentRange = response.headers.get("Content-Range") ?? "";
    const match = /^bytes ([0-9]+)-([0-9]+)\/([0-9]+)$/.exec(contentRange);
    const start = Number(match?.[1]);
    const end = Number(match?.[2]);
    const size = Number(match?.[3]);
    try {
      if (response.status !== 206) {
        if (response.status === 416) throw invalidRange();
        throw new RecordingPlaybackError(
          "The browser recording could not be loaded."
        );
      }
      if (
        !match ||
        match[0] !== contentRange ||
        ![start, end, size].every(Number.isSafeInteger) ||
        start !== offset ||
        size <= 0 ||
        end !== Math.min(requestedEnd, size - 1) ||
        end < start ||
        (total !== undefined && size !== total)
      )
        throw invalidRange();
      if (size > MAX_RECORDING_BLOB_BYTES) {
        throw new RecordingPlaybackError(
          "This recording exceeds the 32 MiB limit for authenticated playback."
        );
      }
      const length = end - start + 1;
      if (
        response.headers.get("Content-Length") !== String(length) ||
        response.headers.get("Content-Type")?.split(";")[0].trim() !==
          "video/mp4" ||
        !response.body
      )
        throw invalidRange();
      total = size;
      // Read incrementally so a bad response cannot allocate an unbounded body.
      const reader = response.body.getReader();
      try {
        const bytes = new Uint8Array(length);
        let received = 0;
        while (true) {
          signal.throwIfAborted();
          const { done, value } = await reader.read();
          signal.throwIfAborted();
          if (done) break;
          if (received + value.byteLength > length) throw invalidRange();
          bytes.set(value, received);
          received += value.byteLength;
        }
        if (received !== length) throw invalidRange();
        parts.push(bytes);
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      offset = end + 1;
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
  } while (offset < total!);
  signal.throwIfAborted();
  return new Blob(parts, { type: "video/mp4" });
}
