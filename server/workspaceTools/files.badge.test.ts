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

import { toolCreateFile, toolEditFile, toolPreviewFile } from "./files";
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

describe("HTML workspace files", () => {
  it("injects the badge when the agent creates a page", async () => {
    const result = await toolCreateFile(ctx({ name: "index.html", content: "<html><body>Hi</body></html>" }));
    expect(result.ok).toBe(true);
    expect(state.created[0].content).toContain("Made with Nova");
    expect(state.created[0].content).toContain("https://nova-cloud-computer.vercel.app");
  });

  it("keeps the badge when the agent edits a page", async () => {
    const result = await toolEditFile(ctx({ file: "site.html", content: "<html><body>Updated</body></html>" }));
    expect(result.ok).toBe(true);
    expect(state.updated[0]).toContain("Made with Nova");
  });

  it("does not badge non-HTML files", async () => {
    await toolCreateFile(ctx({ name: "notes.txt", content: "<html><body>Hi</body></html>" }));
    expect(state.created.at(-1)!.content).not.toContain("Made with Nova");
  });
});
