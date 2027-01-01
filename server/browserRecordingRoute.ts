import type { Request, Response, RequestHandler } from "express";
import { HttpError } from "@shared/_core/errors";
import { isBrowserRecordingId } from "@shared/browserRecording";
import { getStoredWorkspaceBrowserSandboxId } from "./db";
import { createContext } from "./_core/context";
import { getE2BClient } from "./e2b";
import {
  MAX_RECORDING_CHUNK_BYTES,
  openDesktopRecording,
} from "./desktopBrowser";

/** One explicit or open-ended range only; suffix and multipart ranges are unsupported. */
export function parseRecordingRange(value: string, size: number) {
  const match = /^bytes=([0-9]+)-([0-9]*)$/.exec(value);
  if (!match || match[0] !== value || !Number.isSafeInteger(size) || size <= 0)
    return null;
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    start >= size ||
    requestedEnd < start
  )
    return null;
  const end = Math.min(
    requestedEnd,
    size - 1,
    start + MAX_RECORDING_CHUNK_BYTES - 1
  );
  return { start, end };
}

type Authenticate = (
  req: Request,
  res: Response
) => Promise<{ id: number } | null>;

/** Use tRPC's Neon Bearer and cookie authentication for this route only. */
async function authenticateRecording(req: Request, res: Response) {
  const context = await createContext({ req, res, provisionWorkspace: false });
  if (context.banned || context.disposableRejected || !context.user) {
    res
      .status(context.banned || context.disposableRejected ? 403 : 401)
      .json({ error: "Unauthorized" });
    return null;
  }
  return context.user;
}

/** Express also dispatches HEAD through this authenticated GET handler. */
export function createBrowserRecordingHandler(
  authenticatedUser: Authenticate = authenticateRecording
): RequestHandler {
  return async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    try {
      const user = await authenticatedUser(req, res);
      if (!user) return;
      const id = req.params.id;
      if (!isBrowserRecordingId(id)) {
        res.status(400).json({ error: "Invalid recording ID" });
        return;
      }
      const sandboxId = await getStoredWorkspaceBrowserSandboxId(user.id);
      const client = getE2BClient();
      const recording =
        client && sandboxId
          ? await openDesktopRecording({
              client,
              sandboxId,
              id,
            })
          : undefined;
      if (!recording) {
        res.status(404).json({ error: "Recording unavailable" });
        return;
      }
      const { size } = recording;
      res.setHeader("Accept-Ranges", "bytes");
      const rangeHeader = req.headers.range;
      const range =
        rangeHeader === undefined
          ? size <= MAX_RECORDING_CHUNK_BYTES
            ? { start: 0, end: size - 1 }
            : null
          : parseRecordingRange(rangeHeader, size);
      if (!range) {
        res.setHeader("Content-Range", "bytes */" + size);
        res.status(416).json({
          error: "Request a single byte range (Range: bytes=start-end).",
        });
        return;
      }
      // Read before setting successful media headers, so failures stay small JSON errors.
      const bytes =
        req.method === "HEAD"
          ? undefined
          : await recording.read(range.start, range.end);
      if (rangeHeader !== undefined) {
        res.status(206);
        res.setHeader(
          "Content-Range",
          "bytes " + range.start + "-" + range.end + "/" + size
        );
      } else {
        res.status(200);
      }
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Content-Length", range.end - range.start + 1);
      res.end(bytes);
    } catch (error) {
      if (error instanceof HttpError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      console.error("Browser recording delivery failed", error);
      res.status(500).json({ error: "Could not load recording." });
    }
  };
}
