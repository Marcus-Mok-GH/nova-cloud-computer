import {
  createWorkspaceFileForUser,
  createWorkspaceFolderForUser,
  getWorkspaceComputer,
  updateWorkspaceFileForUser,
} from "../db";
import { requireWorkspaceOwner } from "./workspaceSecurity";
import { cleanPath, folderPathOf, safeRelativePath } from "./paths";
import { ensureE2BWorkspaceDir, E2B_WORKSPACE_DIR, type E2BSandboxLike } from "../e2b";

// Sync caps. These bound one batch sync's work; they must stay well above a
// realistic generated project (dozens of source files plus config). The old
// 48-file cap silently truncated larger workspaces in both directions - the
// editor could not see most files, and files it created never reached the
// durable store the main agent reads. 500 files / 1MB each is ample for
// user work while keeping a single sync bounded; anything beyond is logged
// by name instead of dropped silently.
export const MAX_SYNC_FILES = 500;
export const MAX_SYNC_FILE_BYTES = 1_000_000;
/** Path segments that are tooling artifacts, never user workspace files. */
const SYNC_EXCLUDED_SEGMENTS = new Set([".git", "node_modules"]);
/** Throws on invalid UTF-8, which is how non-text files are detected. */
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const INTERNAL_PATHS = new Set([".nova-task.py", "nova-manifest.json"]);

/**
 * Binary files round-trip through the text `content` column as base64 data
 * URIs. Without this, any non-UTF-8 file the editor or a sandbox command
 * produced (e.g. an .xlsx workbook) was silently dropped on sync-in, so the
 * main agent and the workspace UI never saw it. Text files keep their
 * plain-text storage.
 *
 * Sync-stored binaries carry an explicit `nova-binary,` marker segment so
 * they can never be confused with a text file that merely *starts* with a
 * literal `data:<mime>;base64,` string (which would otherwise decode to
 * garbage on the next restore). Chat/Telegram uploads store plain
 * `data:<mime>;base64,…` URIs (no marker); those are still recognized as
 * binary — the preview/download paths already treat them that way — but
 * sync never *produces* the unmarked form.
 */
const SYNC_BINARY_DATA_URI = /^data:([^;,]+);nova-binary;base64,([\s\S]*)$/i;
const LEGACY_BINARY_DATA_URI = /^data:([^;,]+);base64,([\s\S]*)$/i;

/** Extension → MIME inference for sync files whose listing entry omits a
 * MIME type, so a new binary is never mislabeled text/plain. */
const EXTENSION_MIME_TYPES: Record<string, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  mov: "video/quicktime",
  wasm: "application/wasm",
};

export function inferMimeTypeFromName(name: string): string {
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_MIME_TYPES[extension] ?? "application/octet-stream";
}

/** Bytes to store in the durable text column: plain text when the file is
 * valid UTF-8, otherwise a marked base64 data URI tagged with the MIME type.
 * Text that itself begins with either reserved data-URI prefix (legacy
 * unmarked or sync-marked) is stored marked too, so the round-trip is
 * always lossless. */
export function encodeWorkspaceFileContent(bytes: Uint8Array, mimeType: string): string {
  try {
    const text = utf8Decoder.decode(bytes);
    if (!LEGACY_BINARY_DATA_URI.test(text) && !SYNC_BINARY_DATA_URI.test(text))
      return text;
    return `data:${mimeType || "application/octet-stream"};nova-binary;base64,${Buffer.from(bytes).toString("base64")}`;
  } catch {
    return `data:${mimeType || "application/octet-stream"};nova-binary;base64,${Buffer.from(bytes).toString("base64")}`;
  }
}

/**
 * Inverse of encodeWorkspaceFileContent: decodes a stored binary data URI
 * back to the exact bytes; plain text encodes as UTF-8. Never throws.
 *
 * Sync-marked URIs always decode. Legacy unmarked upload URIs decode only
 * when the row's MIME type says the file is binary — a text file whose
 * literal content merely starts with `data:<mime>;base64,` must restore
 * verbatim, not decode into garbage. Callers restoring rows pass the
 * row's mimeType; with no MIME given, only marked URIs decode.
 */
export function decodeWorkspaceFileContent(
  content: string,
  mimeType?: string | null
): Buffer {
  const marked = SYNC_BINARY_DATA_URI.exec(content);
  if (marked) return Buffer.from(marked[2], "base64");
  const isBinaryMime =
    mimeType != null &&
    mimeType !== "" &&
    mimeType !== "text/plain" &&
    !mimeType.startsWith("text/");
  if (isBinaryMime) {
    const legacy = LEGACY_BINARY_DATA_URI.exec(content);
    if (legacy) return Buffer.from(legacy[2], "base64");
  }
  return Buffer.from(content, "utf8");
}

/** True when stored content is binary data-URI payload (opaque bytes):
 * either sync-marked, or a legacy unmarked upload URI. */
export function isBinaryDataUri(content: string): boolean {
  return SYNC_BINARY_DATA_URI.test(content) || LEGACY_BINARY_DATA_URI.test(content);
}

/**
 * Consumer-facing form of stored binary content: a sync-marked URI is
 * rewritten to the plain `data:<mime>;base64,…` form every downstream parser
 * (Telegram delivery, inline previews, site publishing) already understands.
 * Anything else — plain text, legacy upload URIs — passes through unchanged.
 * The stored representation is never rewritten; this is a read-time view.
 */
export function normalizeBinaryDataUri(content: string): string {
  const marked = SYNC_BINARY_DATA_URI.exec(content);
  if (!marked) return content;
  return `data:${marked[1]};base64,${marked[2]}`;
}

function workspaceFilePath(
  file: { name: string; folderId: number | null },
  folders: Array<{ id: number; name: string; parentId: number | null }>
) {
  const parent = folderPathOf(folders, file.folderId);
  return parent ? `${parent}/${file.name}` : file.name;
}

function workspaceRelativePath(value: string) {
  const raw = cleanPath(value);
  const relativePrefix = E2B_WORKSPACE_DIR.slice(1);
  if (raw.startsWith(`${relativePrefix}/`))
    return raw.slice(relativePrefix.length + 1);
  if (raw.startsWith(`${E2B_WORKSPACE_DIR}/`))
    return raw.slice(E2B_WORKSPACE_DIR.length + 1);
  return null;
}

async function createE2BFolders(sandbox: E2BSandboxLike, destination: string) {
  const parent = destination.slice(0, destination.lastIndexOf("/"));
  if (!parent) return;
  const parts = parent.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current += `/${part}`;
    if (sandbox.files.makeDir)
      await sandbox.files.makeDir(current).catch(() => undefined);
  }
}

/** Push the Neon Postgres workspace contents into the live E2B filesystem. */
export async function restoreWorkspaceToE2B(
  ownerId: number,
  sandbox: E2BSandboxLike
) {
  const computer = await getWorkspaceComputer(ownerId);
  await requireWorkspaceOwner(ownerId, computer.workspace.id);
  await ensureE2BWorkspaceDir(sandbox);
  await sandbox.commands.run(
    `find ${JSON.stringify(E2B_WORKSPACE_DIR)} -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +`,
    { cwd: E2B_WORKSPACE_DIR, timeoutMs: 30_000 }
  );
  let uploaded = 0;
  for (const file of computer.files.slice(0, MAX_SYNC_FILES)) {
    // Data-URI (binary) content decodes back to the exact bytes; plain text
    // restores as UTF-8. Writing stored base64 verbatim as UTF-8 would
    // corrupt every binary file on its way into the sandbox.
    const content = decodeWorkspaceFileContent(
      file.content ?? "",
      file.mimeType
    );
    const relative = safeRelativePath(
      workspaceFilePath(file, computer.folders)
    );
    if (!relative) continue;
    const destination = `${E2B_WORKSPACE_DIR}/${relative}`;
    await createE2BFolders(sandbox, destination);
    await sandbox.files.write(destination, content);
    uploaded += 1;
  }
  return uploaded;
}

async function ensureFolderPath(
  ownerId: number,
  path: string,
  computer: Awaited<ReturnType<typeof getWorkspaceComputer>>
) {
  if (!path) return null;
  const segments = cleanPath(path).split("/").filter(Boolean);
  let parentId: number | null = null;
  for (const segment of segments) {
    let folder = computer.folders.find(
      item => item.name === segment && item.parentId === parentId
    );
    if (!folder) {
      folder = await createWorkspaceFolderForUser(ownerId, {
        name: segment,
        parentId,
      });
      if (!folder) return null;
      computer.folders.push(folder);
    }
    parentId = folder.id;
  }
  return parentId;
}

/** Import files created/changed inside E2B back into Neon Postgres (the durable object store). */
export async function persistE2BWorkspace(
  ownerId: number,
  sandbox: E2BSandboxLike
) {
  const computer = await getWorkspaceComputer(ownerId);
  await requireWorkspaceOwner(ownerId, computer.workspace.id);
  const entries = await sandbox.files.list(E2B_WORKSPACE_DIR, { depth: 50 });
  const eligible = entries
    .filter(
      (entry: any) =>
        entry.type !== "dir" &&
        !entry.isDir &&
        !entry.isDirectory &&
        entry.type !== "symlink" &&
        entry.type !== "link" &&
        !entry.isSymlink &&
        !entry.symlink
    )
    .filter((entry: any) => {
      const relative = workspaceRelativePath(
        String(entry.path ?? entry.name ?? "")
      );
      if (!relative) return false;
      if (relative.startsWith("input/")) return false;
      if (relative.startsWith("output/")) return false;
      // .git/ holds binary index/object files that cannot round-trip through
      // the text-only workspace_files.content column - a single DIRC insert
      // used to abort the whole sync and blank out completed sites - and
      // node_modules/ is regenerable tooling bulk that would crowd real
      // files out of the sync cap. Other dot-paths (.env, .gitignore,
      // .github/workflows/…) are ordinary user files and must sync.
      if (
        relative
          .split("/")
          .some(segment => SYNC_EXCLUDED_SEGMENTS.has(segment))
      ) {
        return false;
      }
      return !INTERNAL_PATHS.has(relative.split("/").pop() ?? "");
    });
  // Files beyond the cap are named in the log below rather than dropped
  // silently - a truncated sync must be diagnosable from the server log.
  const skippedForCap = Math.max(0, eligible.length - MAX_SYNC_FILES);
  if (skippedForCap > 0) {
    console.warn(
      `[Sandbox] sync cap reached: ${MAX_SYNC_FILES} files imported, ${skippedForCap} eligible file(s) beyond the cap were not imported.`
    );
  }
  const files = eligible.slice(0, MAX_SYNC_FILES);
  const skippedOversized: string[] = [];

  let imported = 0;
  for (const entry of files) {
    const relative = workspaceRelativePath(
      String(entry.path ?? entry.name ?? "")
    );
    if (!relative) continue;
    const safe = safeRelativePath(relative);
    if (!safe) continue;
    const parts = safe.split("/");
    const name = parts.pop();
    if (!name) continue;
    const folderName = parts.join("/");
    try {
      const bytes = await sandbox.files.read(entry.path, { format: "bytes" });
      if (!(bytes instanceof Uint8Array)) continue;
      if (bytes.byteLength > MAX_SYNC_FILE_BYTES) {
        skippedOversized.push(relative);
        continue;
      }
      // The durable store keeps file content as text: valid UTF-8 stores
      // plainly; anything else stores as a marked base64 data URI so binary
      // artifacts — spreadsheets, PDFs, images — round-trip instead of being
      // dropped. Folder resolution stays after encoding so a skipped file
      // leaves no phantom folders behind.
      const folderId = await ensureFolderPath(ownerId, folderName, computer);
      if (folderName && folderId === null) continue;
      const existing = computer.files.find(
        file =>
          file.name === name && (file.folderId ?? null) === (folderId ?? null)
      );
      // MIME precedence: the listing entry's type, then the existing durable
      // row's type (never overwrite a correct type with a fallback), then
      // inference from the file name. A listing entry without a MIME type
      // must not relabel a binary workbook as text/plain. The final fallback
      // depends on the bytes themselves: invalid UTF-8 is binary by
      // definition and gets application/octet-stream (never text/plain,
      // which would mislabel it and defeat the binary guards downstream);
      // valid UTF-8 keeps text/plain unless the extension says otherwise
      // (a known-binary extension with valid UTF-8 content still stores as
      // plain text, lossless either way).
      const listedMimeType =
        typeof entry.mimeType === "string" && entry.mimeType
          ? entry.mimeType
          : undefined;
      const inferredMimeType = inferMimeTypeFromName(name);
      let bytesAreValidUtf8 = true;
      try {
        utf8Decoder.decode(bytes);
      } catch {
        bytesAreValidUtf8 = false;
      }
      const mimeType =
        listedMimeType ??
        (existing?.mimeType && existing.mimeType !== "text/plain"
          ? existing.mimeType
          : undefined) ??
        (inferredMimeType !== "application/octet-stream"
          ? inferredMimeType
          : bytesAreValidUtf8
            ? "text/plain"
            : "application/octet-stream");
      const content = encodeWorkspaceFileContent(bytes, mimeType);
      let saved = existing;
      if (saved) {
        if (saved.content !== content || saved.mimeType !== mimeType) {
          const updated = await updateWorkspaceFileForUser(ownerId, saved.id, {
            content,
            mimeType,
            folderId,
          });
          if (updated) {
            saved = updated;
          }
        }
      } else {
        saved =
          (await createWorkspaceFileForUser(ownerId, {
            name,
            content,
            mimeType,
            folderId,
          })) ?? undefined;
      }
      if (!saved) continue;
      imported += 1;
    } catch (error) {
      // One unreadable or unsavable file must not zero out the rest of the
      // import - the user's completed work lives in the other files.
      console.error(
        `[Sandbox] sync skipped file ${relative}:`,
        error instanceof Error ? error.message : error
      );
    }
  }

  if (skippedOversized.length > 0) {
    console.warn(
      `[Sandbox] sync skipped ${skippedOversized.length} oversized file(s) (>${MAX_SYNC_FILE_BYTES} bytes): ${skippedOversized
        .slice(0, 10)
        .join(", ")}${skippedOversized.length > 10 ? ", …" : ""}`
    );
  }
  return imported;
}

/**
 * Persists one text file written inside the sandbox straight into the
 * durable store (the write-through path the editor specialist uses: every
 * write_file lands in both stores as it happens, so the main agent and the
 * workspace UI see the editor's files immediately and a killed slice loses
 * nothing it already wrote). Returns false for paths that must never be
 * user files (.git/, node_modules/) or when the save fails; never throws.
 */
export async function persistWorkspaceTextFile(
  ownerId: number,
  relativePath: string,
  content: string
): Promise<boolean> {
  const safe = safeRelativePath(relativePath);
  if (!safe) return false;
  if (safe.split("/").some(segment => SYNC_EXCLUDED_SEGMENTS.has(segment)))
    return false;
  if (INTERNAL_PATHS.has(safe.split("/").pop() ?? "")) return false;
  try {
    const computer = await getWorkspaceComputer(ownerId);
    await requireWorkspaceOwner(ownerId, computer.workspace.id);
    const parts = safe.split("/");
    const name = parts.pop();
    if (!name) return false;
    const folderName = parts.join("/");
    const folderId = await ensureFolderPath(ownerId, folderName, computer);
    if (folderName && folderId === null) return false;
    const existing = computer.files.find(
      file =>
        file.name === name && (file.folderId ?? null) === (folderId ?? null)
    );
    if (existing) {
      if (existing.content === content) return true;
      const updated = await updateWorkspaceFileForUser(ownerId, existing.id, {
        content,
        mimeType: existing.mimeType ?? "text/plain",
        folderId,
      });
      return Boolean(updated);
    }
    const created = await createWorkspaceFileForUser(ownerId, {
      name,
      content,
      mimeType: "text/plain",
      folderId,
    });
    return Boolean(created);
  } catch (error) {
    console.error(
      `[Sandbox] write-through persist skipped file ${relativePath}:`,
      error instanceof Error ? error.message : error
    );
    return false;
  }
}
