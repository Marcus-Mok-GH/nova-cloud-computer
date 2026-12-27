/**
 * The workspace agent's file tool family: create/read/edit/rename/move/
 * delete. Called by the executor for the corresponding tool names, with the
 * per-call context built there.
 */
import {
  createWorkspaceFileForUser,
  deleteWorkspaceFileForUser,
  updateWorkspaceFileForUser,
} from "../db";
import { preparePublishedHtml } from "../htmlPublish";
import { isHtmlFileName } from "../novaBadge";
import { folderPathOf, workspaceRelativePathOf } from "../workspace/paths";
import { isCodeFileName, isSubstantialCode, unifiedDiff } from "../workspace/workspaceEdits";
import { decodeWorkspaceFileContent, isBinaryDataUri, normalizeBinaryDataUri } from "../workspace/workspaceSync";
import {
  fileNotFoundResult,
  folderNotFound,
  nameTakenAtLevel,
  resolveFile,
  resolveFolder,
} from "./resolve";
import {
  type ToolCtx,
  type ToolExecution,
  SPECIALIST_DOWN_BLOCK_RESULT,
} from "./types";

export async function toolCreateFile(ctx: ToolCtx): Promise<ToolExecution> {
  const { computer, args, str, folderRows, mirror, gate, ownerId } = ctx;
  const name = str(args.name);
  if (!name) return { ok: false, result: "A file name is required." };
  // Root-level names bypass the database unique constraint (NULL
  // folderId rows never collide in Postgres), so the guard lives here:
  // one file per name at the same level, case-insensitive like folders.
  const targetFolder =
    args.folder !== undefined
      ? resolveFolder(computer, args.folder)
      : undefined;
  if (args.folder !== undefined && !targetFolder)
    return folderNotFound(args.folder);
  if (
    nameTakenAtLevel(
      computer.files,
      name,
      file => file.folderId ?? null,
      targetFolder?.id ?? null
    )
  ) {
    return {
      ok: false,
      result: `A file named ${name} already exists in that location${targetFolder ? "" : " (workspace root)"}. Edit the existing file instead, or delete it first.`,
    };
  }
  if (
    gate?.blocked &&
    isCodeFileName(name) &&
    isSubstantialCode(str(args.content))
  ) {
    return {
      ok: false,
      result: SPECIALIST_DOWN_BLOCK_RESULT,
      action: {
        kind: "tool",
        name: `create_file: ${name}`,
        operation: "failed",
      },
    };
  }
  const rawContent = str(args.content);
  const content = isHtmlFileName(name) ? preparePublishedHtml(rawContent) : rawContent;
  const created = await createWorkspaceFileForUser(ownerId, {
    name,
    content,
    folderId: targetFolder?.id ?? null,
  });
  if (!created)
    return {
      ok: false,
      result: `Could not create the file - a file named ${name} may already exist.`,
    };
  const createdPath = workspaceRelativePathOf(
    folderRows,
    created.name,
    created.folderId ?? null
  );
  if (createdPath)
    await mirror({ kind: "write_file", path: createdPath, content });
  return {
    ok: true,
    result: `Created ${created.name} (id ${created.id}).`,
    action: { kind: "file", name: created.name, operation: "created" },
  };
}

/**
 * True when a stored row is opaque binary payload, not readable text.
 *
 * The one exception: literal text that merely *starts* with a data-URI
 * prefix is escaped into the sync-marked form by
 * encodeWorkspaceFileContent on a text-MIME row. That is readable text
 * (decoded back to its literal form by toolReadFile), so it must not be
 * blocked. Everything else encoded stays blocked regardless of MIME —
 * including legacy unmarked upload URIs, which chat uploads save with
 * their browser MIME (a text/csv attachment is still opaque base64).
 */
function isStoredBinaryFile(file: { content?: string | null; mimeType?: string | null }): boolean {
  const content = String(file.content ?? "");
  if (!isBinaryDataUri(content)) return false;
  const mimeType = String(file.mimeType ?? "").toLowerCase();
  const isTextMime = mimeType.startsWith("text/");
  const isSyncMarked = /^data:[^;,]+;nova-binary;base64,/i.test(content);
  return !(isTextMime && isSyncMarked);
}

export async function toolReadFile(ctx: ToolCtx): Promise<ToolExecution> {
  const { computer, args } = ctx;
  const file = resolveFile(computer, args.file);
  if (!file)
    return { ok: false, result: fileNotFoundResult(computer, args.file) };
  const stored = String(file.content ?? "");
  // Binary files are stored as base64 data URIs (the upload convention);
  // dumping that as text would hand the model opaque base64 instead of the
  // file. Point at the sandbox instead, where the real bytes live.
  if (isStoredBinaryFile(file))
    return {
      ok: false,
      result: `Content of ${file.name} (id ${file.id}): this is a binary file stored as encoded data, so it has no readable text content here. Use run_bash (or the editor) in the workspace sandbox to inspect or process it - the real bytes are on the sandbox filesystem at the same path.`,
    };
  // Escaped literal text (sync-marked on a text row) decodes back to the
  // file's actual text content before returning it.
  const readable = isBinaryDataUri(stored)
    ? decodeWorkspaceFileContent(stored, file.mimeType).toString("utf8")
    : stored;
  return {
    ok: true,
    result: `Content of ${file.name} (id ${file.id}):\n${readable.slice(0, 20000)}`,
  };
}

/** Read-only user-facing preview. Content is capped before it is persisted. */
export async function toolPreviewFile(ctx: ToolCtx): Promise<ToolExecution> {
  const { computer, args, folderRows } = ctx;
  const file = resolveFile(computer, args.file);
  if (!file)
    return { ok: false, result: fileNotFoundResult(computer, args.file) };
  if (ctx.channel === "telegram")
    return {
      ok: false,
      result:
        "The file preview panel is only available in Nova's web app. Use present_file to send this file in Telegram instead.",
    };
  const path =
    workspaceRelativePathOf(folderRows, file.name, file.folderId ?? null) ??
    file.name;
  const mimeType = String(file.mimeType || "text/plain").toLowerCase();
  // Sync-marked binaries normalize to the plain data-URI form the preview
  // (and its client validator) understands; stored content is untouched.
  const raw = normalizeBinaryDataUri(String(file.content ?? ""));
  const dataUri = /^data:([^;,]+);base64,/i.exec(raw);
  const dataMimeType = dataUri?.[1]?.toLowerCase();
  const supportedImageData =
    dataMimeType !== undefined &&
    /^image\/(?:png|jpeg|gif|webp)$/i.test(dataMimeType);
  if (/^data:/i.test(raw) && !supportedImageData)
    return {
      ok: false,
      result: `Cannot preview ${file.name}: binary data URIs are not supported by the inline preview. Use a suitable file tool instead.`,
    };
  if (mimeType.startsWith("image/") && !supportedImageData)
    return {
      ok: false,
      result: `Cannot preview ${file.name}: its stored image data is not a supported PNG, JPEG, GIF, or WebP data URI.`,
    };
  const isImage = supportedImageData;
  if (isImage && raw.length > 5_500_000)
    return {
      ok: false,
      result: `Cannot preview ${file.name}: its image data is too large for the inline preview. The image was not truncated or modified.`,
    };
  if (
    !isImage &&
    !/^(?:text\/|application\/(?:json|xml|javascript|x-javascript|yaml|x-yaml|toml|sql|x-sh|graphql)(?:$|\+))/i.test(mimeType)
  )
    return {
      ok: false,
      result: `Cannot preview ${file.name}: ${mimeType} is a binary or unsupported document type.`,
    };
  const contentLimit = isImage ? 5_500_000 : 40_000;
  const content = isImage ? raw : raw.slice(0, contentLimit);
  const truncated = !isImage && raw.length > contentLimit;
  return {
    ok: true,
    result: `Preview ready: ${path}${truncated ? " (content truncated in preview)" : ""}.`,
    preview: {
      fileId: file.id,
      name: file.name,
      path,
      mimeType: dataMimeType ?? mimeType,
      content,
      truncated,
    },
  };
}

export async function toolEditFile(ctx: ToolCtx): Promise<ToolExecution> {
  const { computer, args, str, folderRows, mirror, gate, ownerId } = ctx;
  const file = resolveFile(computer, args.file, { strict: true });
  if (!file)
    return { ok: false, result: fileNotFoundResult(computer, args.file) };
  const rawContent = typeof args.content === "string" ? args.content : "";
  const content = isHtmlFileName(file.name) ? preparePublishedHtml(rawContent) : rawContent;
  const previousContent = String(file.content ?? "");
  // A text edit would overwrite opaque binary bytes with the model's text
  // (and mirror that text into the sandbox, corrupting the real file).
  // Binary files are modified with sandbox commands instead. Escaped
  // literal text on a text-MIME row stays editable as text.
  if (isStoredBinaryFile(file))
    return {
      ok: false,
      result: `${file.name} is a binary file, so it cannot be edited as text here - that would destroy its contents. Use run_bash (or delegate to the editor) in the workspace sandbox to modify it instead.`,
      action: {
        kind: "tool",
        name: `edit_file: ${file.name}`,
        operation: "failed",
      },
    };
  if (
    gate?.blocked &&
    isCodeFileName(file.name) &&
    isSubstantialCode(content)
  ) {
    return {
      ok: false,
      result: SPECIALIST_DOWN_BLOCK_RESULT,
      action: {
        kind: "tool",
        name: `edit_file: ${file.name}`,
        operation: "failed",
      },
    };
  }
  const updated = await updateWorkspaceFileForUser(ownerId, file.id, {
    content,
  });
  if (!updated)
    return { ok: false, result: `Could not edit ${file.name}.` };
  const editedPath = workspaceRelativePathOf(
    folderRows,
    file.name,
    file.folderId ?? null
  );
  if (editedPath)
    await mirror({ kind: "write_file", path: editedPath, content });
  return {
    ok: true,
    result: `Updated ${file.name} (id ${file.id}).`,
    action: { kind: "file", name: file.name, operation: "updated" },
    // The dropdown shows what actually changed; an unchanged write has
    // no diff worth surfacing.
    diff: unifiedDiff(previousContent, content) || undefined,
  };
}

export async function toolRenameFile(ctx: ToolCtx): Promise<ToolExecution> {
  const { computer, args, str, folderRows, mirror, ownerId } = ctx;
  const file = resolveFile(computer, args.file, { strict: true });
  const newName = str(args.new_name);
  if (!file)
    return { ok: false, result: fileNotFoundResult(computer, args.file) };
  if (!newName)
    return { ok: false, result: "A new file name is required." };
  // Same root-level constraint as create_file: renames onto an existing
  // name never hit the database guard when the folder is NULL.
  if (
    nameTakenAtLevel(
      computer.files,
      newName,
      other => other.folderId ?? null,
      file.folderId ?? null,
      file.id
    )
  )
    return {
      ok: false,
      result: `A file named ${newName} already exists in that location. Pick a different name, or delete the other file first.`,
    };
  const updated = await updateWorkspaceFileForUser(ownerId, file.id, {
    name: newName,
  });
  if (!updated)
    return {
      ok: false,
      result: `Could not rename ${file.name} - ${newName} may already exist.`,
    };
  const renameFrom = workspaceRelativePathOf(
    folderRows,
    file.name,
    file.folderId ?? null
  );
  const renameTo = workspaceRelativePathOf(
    folderRows,
    newName,
    file.folderId ?? null
  );
  if (renameFrom && renameTo)
    await mirror({ kind: "move_path", from: renameFrom, to: renameTo });
  return {
    ok: true,
    result: `Renamed ${file.name} to ${updated.name}.`,
    action: { kind: "file", name: updated.name, operation: "renamed" },
  };
}

export async function toolMoveFile(ctx: ToolCtx): Promise<ToolExecution> {
  const { computer, args, str, folderRows, mirror, ownerId } = ctx;
  const file = resolveFile(computer, args.file, { strict: true });
  const folder = resolveFolder(computer, args.folder);
  if (!file)
    return { ok: false, result: fileNotFoundResult(computer, args.file) };
  if (!folder) return folderNotFound(args.folder);
  if (
    nameTakenAtLevel(
      computer.files,
      file.name,
      other => other.folderId ?? null,
      folder.id,
      file.id
    )
  )
    return {
      ok: false,
      result: `A file named ${file.name} already exists in ${folder.name}. Rename one of them first, or delete the other file.`,
    };
  const updated = await updateWorkspaceFileForUser(ownerId, file.id, {
    folderId: folder.id,
  });
  if (!updated)
    return { ok: false, result: `Could not move ${file.name}.` };
  const moveFrom = workspaceRelativePathOf(
    folderRows,
    file.name,
    file.folderId ?? null
  );
  const parentPath = folderPathOf(folderRows, folder.id);
  const moveTo =
    moveFrom && parentPath
      ? `${parentPath}/${moveFrom.split("/").pop()}`
      : null;
  if (moveFrom && moveTo)
    await mirror({ kind: "move_path", from: moveFrom, to: moveTo });
  return {
    ok: true,
    result: `Moved ${file.name} into ${folder.name}.`,
    action: { kind: "file", name: file.name, operation: "moved" },
  };
}

export async function toolDeleteFile(ctx: ToolCtx): Promise<ToolExecution> {
  const { computer, args, folderRows, mirror, ownerId } = ctx;
  const file = resolveFile(computer, args.file, { strict: true });
  if (!file)
    return { ok: false, result: fileNotFoundResult(computer, args.file) };
  if (!(await deleteWorkspaceFileForUser(ownerId, file.id)))
    return { ok: false, result: `Could not delete ${file.name}.` };
  const deletedPath = workspaceRelativePathOf(
    folderRows,
    file.name,
    file.folderId ?? null
  );
  if (deletedPath) await mirror({ kind: "delete_file", path: deletedPath });
  return {
    ok: true,
    result: `Deleted ${file.name}.`,
    action: { kind: "file", name: file.name, operation: "deleted" },
  };
}
