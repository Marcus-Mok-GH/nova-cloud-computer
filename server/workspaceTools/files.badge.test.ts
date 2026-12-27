// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ created: [] as Array<{ name: string; content: string }>, updated: [] as string[] }));

vi.mock("../db", () => ({
  createWorkspaceFileForUser: vi.fn(async (_owner: number, input: { name: string; content: string }) => {
    state.created.push({ name: input.name, content: input.content });
    return { id: 1, name: input.name, folderId: null };
  }),
  deleteWorkspaceFileForUser: vi.fn(async () => true),
  updateWorkspaceFileForUser: vi.fn(async (_owner: number, _id: number, input: { content?: string }) => {
    if (input.content) state.updated.push(input.content);
    return { id: 1, name: "site.html", folderId: null };
  }),
}));

import { toolCreateFile, toolEditFile, toolPreviewFile, toolReadFile } from "./files";
import type { ToolCtx } from "./types";

function ctx(args: Record<string, unknown>, existingContent = ""): ToolCtx {
  return {
    args,
    str: (value: unknown) => (typeof value === "string" ? value.trim() : ""),
    ownerId: 1,
    computer: {
      files: [{ id: 1, name: "site.html", content: existingContent, folderId: null }],
      folders: [],
    },
    folderRows: [],
    mirror: vi.fn(async () => undefined),
  } as unknown as ToolCtx;
}

describe("workspace file previews", () => {
  it("returns text content and its workspace-relative path", async () => {
    const result = await toolPreviewFile({
      ...ctx({ file: "docs/notes.md" }),
      computer: {
        files: [{ id: 2, name: "notes.md", folderId: 7, mimeType: "text/markdown", content: "hello" }],
        folders: [{ id: 7, name: "docs", parentId: null }],
      },
      folderRows: [{ id: 7, name: "docs", parentId: null }],
    } as unknown as ToolCtx);
    expect(result.ok).toBe(true);
    expect(result.preview).toEqual({ fileId: 2, name: "notes.md", path: "docs/notes.md", mimeType: "text/markdown", content: "hello", truncated: false });
  });

  it("supports raster images stored as data URIs", async () => {
    const result = await toolPreviewFile({
      ...ctx({ file: "photo.png" }),
      computer: {
        files: [{ id: 2, name: "photo.png", folderId: null, mimeType: "image/png", content: "data:image/png;base64,AAAA" }],
        folders: [],
      },
    } as unknown as ToolCtx);
    expect(result.ok).toBe(true);
    expect(result.preview?.content).toBe("data:image/png;base64,AAAA");
    expect(result.preview?.fileId).toBe(2);
  });

  it("rejects non-image binary data URIs instead of showing base64 as text", async () => {
    const result = await toolPreviewFile({
      ...ctx({ file: "report.pdf" }),
      computer: {
        files: [{ id: 2, name: "report.pdf", folderId: null, mimeType: "application/pdf", content: "data:application/pdf;base64,JVBERi0=" }],
        folders: [],
      },
    } as unknown as ToolCtx);
    expect(result.ok).toBe(false);
    expect(result.preview).toBeUndefined();
    expect(result.result).not.toContain("JVBERi0=");
  });

  it("rejects oversize images instead of slicing their data URI", async () => {
    const result = await toolPreviewFile({
      ...ctx({ file: "photo.png" }),
      computer: {
        files: [{ id: 2, name: "photo.png", folderId: null, mimeType: "image/png", content: `data:image/png;base64,${"A".repeat(5_500_000)}` }],
        folders: [],
      },
    } as unknown as ToolCtx);
    expect(result.ok).toBe(false);
    expect(result.preview).toBeUndefined();
    expect(result.result).toContain("not truncated or modified");
  });

  it("does not claim a preview panel is ready in Telegram", async () => {
    const result = await toolPreviewFile({
      ...ctx({ file: "site.html" }),
      channel: "telegram",
    } as unknown as ToolCtx);
    expect(result.ok).toBe(false);
    expect(result.result).toContain("only available in Nova's web app");
  });
});

describe("binary file guards", () => {
  const literalTextRow = {
    id: 3,
    name: "snippet.txt",
    folderId: null,
    mimeType: "text/plain",
    // encodeWorkspaceFileContent escapes literal data-URI text into the
    // marked form; on a text/plain row it is still readable text.
    content: "data:text/plain;nova-binary;base64,ZGF0YTp0ZXh0L3BsYWluO2Jhc2U2NCxhR1ZzYkc4PQ==",
  };

  it("lets literal data-URI text on a text/plain row be read as text", async () => {
    const result = await toolReadFile({
      ...ctx({ file: "snippet.txt" }),
      computer: { files: [literalTextRow], folders: [] },
    } as unknown as ToolCtx);
    expect(result.ok).toBe(true);
    // The escaped form decodes back to the file's literal text content.
    expect(result.result).toContain("data:text/plain;base64,aGVsbG8=");
    expect(result.result).not.toContain("nova-binary");
  });

  it("lets literal data-URI text on a text/plain row be edited as text", async () => {
    state.updated.length = 0;
    const result = await toolEditFile({
      ...ctx({ file: "snippet.txt", content: "edited text" }),
      computer: { files: [literalTextRow], folders: [] },
    } as unknown as ToolCtx);
    expect(result.ok).toBe(true);
    expect(state.updated[0]).toBe("edited text");
  });

  it("still blocks reading and editing a real binary row", async () => {
    const binaryRow = {
      id: 4,
      name: "report.xlsx",
      folderId: null,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      content: "data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;nova-binary;base64,UEsDBA==",
    };
    const read = await toolReadFile({
      ...ctx({ file: "report.xlsx" }),
      computer: { files: [binaryRow], folders: [] },
    } as unknown as ToolCtx);
    expect(read.ok).toBe(false);
    expect(read.result).toContain("binary file");
    const edit = await toolEditFile({
      ...ctx({ file: "report.xlsx", content: "overwrite" }),
      computer: { files: [binaryRow], folders: [] },
    } as unknown as ToolCtx);
    expect(edit.ok).toBe(false);
    expect(edit.result).toContain("cannot be edited as text");
  });

  it("still blocks legacy unmarked uploads even on text-MIME rows", async () => {
    // Chat uploads save `data:<browser mime>;base64,…` with that MIME kept,
    // so a text/csv attachment is opaque base64 despite its text MIME.
    const uploadRow = {
      id: 5,
      name: "data.csv",
      folderId: null,
      mimeType: "text/csv",
      content: "data:text/csv;base64,YSwxCjIsMg==",
    };
    const read = await toolReadFile({
      ...ctx({ file: "data.csv" }),
      computer: { files: [uploadRow], folders: [] },
    } as unknown as ToolCtx);
    expect(read.ok).toBe(false);
    expect(read.result).toContain("binary file");
    const edit = await toolEditFile({
      ...ctx({ file: "data.csv", content: "overwrite" }),
      computer: { files: [uploadRow], folders: [] },
    } as unknown as ToolCtx);
    expect(edit.ok).toBe(false);
    expect(edit.result).toContain("cannot be edited as text");
  });
});

describe("HTML workspace files", () => {
  it("injects the badge when the agent creates a page", async () => {
    const result = await toolCreateFile(ctx({ name: "index.html", content: "<html><body>Hi</body></html>" }));
    expect(result.ok).toBe(true);
    expect(state.created[0].content).toContain("Made with Nova");
    expect(state.created[0].content).toContain("https://nova-cloud-computer.vercel.app");
  });

  it("keeps the badge when the agent edits a page", async () => {
    state.updated.length = 0;
    const result = await toolEditFile(ctx({ file: "site.html", content: "<html><body>Updated</body></html>" }));
    expect(result.ok).toBe(true);
    expect(state.updated[0]).toContain("Made with Nova");
  });

  it("does not badge non-HTML files", async () => {
    await toolCreateFile(ctx({ name: "notes.txt", content: "<html><body>Hi</body></html>" }));
    expect(state.created.at(-1)!.content).not.toContain("Made with Nova");
  });
});
