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
 * URIs — the same convention chat/Telegram uploads already use (the file
 * preview and download paths decode them). Without this, any non-UTF-8 file
 * the editor or a sandbox command produced (e.g. an .xlsx workbook) was
 * silently dropped on sync-in, so the main agent and the workspace UI never
 * saw it. Text files keep their plain-text storage.
 */
const BINARY_DATA_URI = /^data:([^;,]+);base64,([\s\S]*)$/i;

/** Bytes to store in the durable text column: plain text when the file is
 * valid UTF-8, otherwise a base64 data URI tagged with the given MIME type. */
export function encodeWorkspaceFileContent(bytes: Uint8Array, mimeType: string): string {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return `data:${mimeType || "application/octet-stream"};base64,${Buffer.from(bytes).toString("base64")}`;
  }
}

/** Inverse of encodeWorkspaceFileContent: decodes a stored data URI back to
 * the exact bytes; plain text encodes as UTF-8. Never throws. */
export function decodeWorkspaceFileContent(content: string): Buffer {
  const match = BINARY_DATA_URI.exec(content);
  if (match) return Buffer.from(match[2], "base64");
  return Buffer.from(content, "utf8");
}

/** True when stored content is a base64 data URI (opaque binary bytes). */
export function isBinaryDataUri(content: string): boolean {
  return BINARY_DATA_URI.test(content);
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
    const content = decodeWorkspaceFileContent(file.content ?? "");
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
      // plainly; anything else stores as a base64 data URI (the upload
      // convention) so binary artifacts — spreadsheets, PDFs, images —
      // round-trip instead of being dropped. Folder resolution stays after
      // encoding so a skipped file leaves no phantom folders behind.
      const mimeType =
        typeof entry.mimeType === "string" && entry.mimeType
          ? entry.mimeType
          : "text/plain";
      const content = encodeWorkspaceFileContent(bytes, mimeType);
      const folderId = await ensureFolderPath(ownerId, folderName, computer);
      if (folderName && folderId === null) continue;
      const existing = computer.files.find(
        file =>
          file.name === name && (file.folderId ?? null) === (folderId ?? null)
      );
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
