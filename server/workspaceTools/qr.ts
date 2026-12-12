/**
 * The generate_qr agent tool: encode a string or URL into a scannable QR
 * code, save it to the workspace as a PNG, and hand it back inline so the
 * web chat renders it next to the file action.
 *
 * Pure encoding - no provider call and no image-quota slot: unlike
 * generate_image (a picture model), this one is deterministic and always
 * works. The PNG lands in the workspace like any generated image, so the
 * user can download or re-scan it later from Files.
 */
import { toDataURL } from "qrcode";
import { createWorkspaceFileForUser } from "../db/workspaceFiles";
import { workspaceRelativePathOf } from "../workspace/paths";
import { type ToolCtx, type ToolExecution } from "./types";

const DEFAULT_SIZE = 512;
const MIN_SIZE = 128;
const MAX_SIZE = 2048;
const DEFAULT_MARGIN = 2;
const MAX_MARGIN = 10;
/** Above this the code gets too dense to scan reliably off a phone camera. */
const MAX_CONTENT_LENGTH = 2_000;
const ERROR_CORRECTION_LEVELS = new Set(["L", "M", "Q", "H"]);

/** A safe, sortable, near-unique workspace file name for a QR code, e.g.
 * `qr-github.com-20261211090000-a1b2c.png` - the content becomes part of
 * the name so Files still says what the code encodes. */
export function qrCodeFileName(content: string, atMs = Date.now()): string {
  const stamp = new Date(atMs).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const suffix = Math.random().toString(36).slice(2, 7);
  const base =
    content
      .replace(/https?:\/\//i, "")
      .replace(/\s+/g, "-")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 40) || "code";
  return `qr-${base}-${stamp}-${suffix}.png`;
}

/** Normalizes the model's optional rendering args into qrcode options. */
export function buildQrOptions(args: Record<string, unknown>): {
  width: number;
  margin: number;
  errorCorrectionLevel: "L" | "M" | "Q" | "H";
  color: { dark: string; light: string };
} {
  const sizeRaw = Number(args.size);
  // Missing/NaN -> the default size. Anything else (including zero and
  // negatives) is clamped into the scannable range, so a tiny or bogus size
  // still yields the smallest useful code.
  const width = !Number.isFinite(sizeRaw)
    ? DEFAULT_SIZE
    : Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.round(sizeRaw)));
  const marginRaw = Number(args.margin);
  const margin = Number.isFinite(marginRaw)
    ? Math.min(MAX_MARGIN, Math.max(0, Math.round(marginRaw)))
    : DEFAULT_MARGIN;
  const eccArg = String(args.error_correction ?? "").toUpperCase();
  const errorCorrectionLevel = ERROR_CORRECTION_LEVELS.has(eccArg)
    ? (eccArg as "L" | "M" | "Q" | "H")
    : "M";
  const normalizeColor = (value: unknown, fallback: string) => {
    const raw = String(value ?? "")
      .trim()
      .replace(/^#/, "")
      .toLowerCase();
    if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/.test(raw)) return fallback;
    return `#${raw}`;
  };
  return {
    width,
    margin,
    errorCorrectionLevel,
    color: {
      dark: normalizeColor(args.dark_color, "#000000"),
      light: normalizeColor(args.light_color, "#ffffff"),
    },
  };
}

function failed(name: string, result: string): ToolExecution {
  return {
    ok: false,
    result,
    detail: result,
    action: { kind: "image", name, operation: "failed" },
  };
}

export async function toolGenerateQr(ctx: ToolCtx): Promise<ToolExecution> {
  const { args, ownerId } = ctx;
  // A QR payload is data, not display text: encode it exactly as given, so
  // deliberate leading/trailing whitespace and newlines survive. The shared
  // `str` helper trims, which is why this reads the raw argument.
  const content =
    typeof args.content === "string"
      ? args.content
      : args.content == null
        ? ""
        : String(args.content);
  if (!content.trim())
    return failed("generate_qr", "The text or URL to encode is required.");
  if (content.length > MAX_CONTENT_LENGTH)
    return failed(
      "generate_qr",
      `The content is ${content.length} characters - a QR code stays reliably scannable up to about ${MAX_CONTENT_LENGTH}. Shorten it or split it across two codes.`
    );

  const options = buildQrOptions(args);
  let dataUri: string;
  try {
    dataUri = await toDataURL(content, {
      width: options.width,
      margin: options.margin,
      errorCorrectionLevel: options.errorCorrectionLevel,
      color: options.color,
    });
  } catch {
    return failed(
      "generate_qr",
      "The content could not be encoded into a QR code. Check that it is plain text or a well-formed URL, then try again."
    );
  }

  const name = qrCodeFileName(content);
  let saved: Awaited<ReturnType<typeof createWorkspaceFileForUser>>;
  try {
    saved = await createWorkspaceFileForUser(ownerId, {
      name,
      content: dataUri,
      mimeType: "image/png",
    });
  } catch {
    // A thrown save (DB down, etc.) must not swallow the code that already
    // exists - surface it in the chat like the collision case below.
    return {
      ok: false,
      result:
        "The QR code was generated but could not be saved to the workspace - tell the user it is shown in the chat but is not among their files.",
      action: { kind: "image", name, operation: "failed" },
      generatedImage: dataUri,
    };
  }
  if (!saved)
    return {
      ok: false,
      result:
        "The QR code was generated but could not be saved to the workspace - tell the user it is shown in the chat but is not among their files.",
      action: { kind: "image", name, operation: "failed" },
      // The code still exists; show it rather than losing it.
      generatedImage: dataUri,
    };

  // Keep a live sandbox in step when this run already woke one; with no
  // machine running the durable store stays authoritative until the next
  // wake syncs it in, exactly like every other durable-only write.
  const relativePath = workspaceRelativePathOf(
    ctx.folderRows,
    saved.name,
    saved.folderId ?? null
  );
  if (relativePath)
    await ctx.mirror({ kind: "write_file", path: relativePath, content: dataUri });

  return {
    ok: true,
    result:
      `Created a QR code for "${content.length > 80 ? content.slice(0, 80) + "…" : content}" and saved it to the workspace as "${saved.name}" (file id ${saved.id}). ` +
      (ctx.channel === "telegram"
        ? "Pictures cannot be delivered over Telegram - tell the user to open the Nova web app or Files to see it."
        : "It is shown in the chat; tell the user they can scan it straight from the screen or open it any time from Files.") +
      " Do not paste its contents back into the conversation.",
    action: { kind: "image", name: saved.name, operation: "created" },
    generatedImage: dataUri,
  };
}
