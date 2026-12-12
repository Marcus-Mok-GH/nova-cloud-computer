import { beforeEach, describe, expect, it, vi } from "vitest";

const workspaceFiles = vi.hoisted(() => ({
  createWorkspaceFileForUser: vi.fn<
    (
      ownerId: number,
      input: { name: string; content?: string; mimeType?: string; folderId?: number | null }
    ) =>
      Promise<{
        id: number;
        name: string;
        content: string;
        mimeType: string;
        folderId: number | null;
      } | undefined>
  >(
    async (_ownerId: number, input: { name: string; content?: string; mimeType?: string }) => ({
      id: 1234,
      name: input.name,
      content: input.content ?? "",
      mimeType: input.mimeType ?? "text/plain",
      folderId: null,
    })
  ),
}));
vi.mock("../db/workspaceFiles", () => workspaceFiles);

import { buildQrOptions, qrCodeFileName, toolGenerateQr } from "./qr";

type Ctx = Parameters<typeof toolGenerateQr>[0];

function makeCtx(args: Record<string, unknown> = {}, channel: "telegram" | "web" = "web"): Ctx {
  return {
    ownerId: 7,
    computer: { folders: [], files: [] },
    folderRows: [],
    args,
    str: (value: unknown) => String(value ?? ""),
    mirror: vi.fn(async () => undefined),
    channel,
    callId: "call-1",
  } as unknown as Ctx;
}

beforeEach(() => {
  // Clear call history AND restore the default implementation: a case that
  // pokes the save path (e.g. the save-fail test) must not leak into the
  // next one.
  workspaceFiles.createWorkspaceFileForUser.mockClear();
  workspaceFiles.createWorkspaceFileForUser.mockImplementation(
    async (_ownerId: number, input: { name: string; content?: string; mimeType?: string }) => ({
      id: 1234,
      name: input.name,
      content: input.content ?? "",
      mimeType: input.mimeType ?? "text/plain",
      folderId: null,
    })
  );
});

describe("buildQrOptions", () => {
  it("uses safe defaults when the model passes nothing", () => {
    expect(buildQrOptions({})).toEqual({
      width: 512,
      margin: 2,
      errorCorrectionLevel: "M",
      color: { dark: "#000000", light: "#ffffff" },
    });
  });

  it("clamps size and margin into the scannable ranges", () => {
    expect(buildQrOptions({ size: 40, margin: 99 }).width).toBe(128);
    expect(buildQrOptions({ size: 99999, margin: 99 }).width).toBe(2048);
    expect(buildQrOptions({ size: 40, margin: 99 }).margin).toBe(10);
    // Zero and negative sizes clamp to the smallest code, not the default.
    expect(buildQrOptions({ size: 0 }).width).toBe(128);
    expect(buildQrOptions({ size: -40 }).width).toBe(128);
  });

  it("accepts string-sized args and case-insensitive error correction", () => {
    expect(buildQrOptions({ size: "768", margin: "4" }).width).toBe(768);
    expect(buildQrOptions({ error_correction: "h" }).errorCorrectionLevel).toBe("H");
    // Unknown levels fall back to the default rather than crashing the encode.
    expect(buildQrOptions({ error_correction: "X" }).errorCorrectionLevel).toBe("M");
  });

  it("normalizes hex colors and falls back on garbage", () => {
    const opts = buildQrOptions({ dark_color: "1f2937", light_color: "#FFEE00" });
    expect(opts.color).toEqual({ dark: "#1f2937", light: "#ffee00" });
    expect(buildQrOptions({ dark_color: "not-a-color" }).color.dark).toBe("#000000");
    expect(buildQrOptions({ light_color: "" }).color.light).toBe("#ffffff");
  });
});

describe("qrCodeFileName", () => {
  it("slugs the content so Files says what the code encodes", () => {
    const name = qrCodeFileName("https://github.com/Marcus-Mok-GH", 1767000000000);
    expect(name).toMatch(/^qr-github\.com-Marcus-Mok-GH-20251229092000-[a-z0-9]+\.png$/i);
  });

  it("never collides: two names for the same content differ", () => {
    const a = qrCodeFileName("https://nova.app", 1767000000000);
    const b = qrCodeFileName("https://nova.app", 1767000000000);
    expect(a).not.toBe(b);
  });

  it("survives content with no slug-able characters", () => {
    expect(qrCodeFileName("!!!", 1767000000000)).toMatch(/^qr-code-/);
  });
});

describe("toolGenerateQr", () => {
  it("encodes the content and saves a scannable PNG to the workspace", async () => {
    const ctx = makeCtx({ content: "https://nova.app/invite/abc" });
    const execution = await toolGenerateQr(ctx);

    expect(execution.ok).toBe(true);
    expect(execution.generatedImage).toMatch(/^data:image\/png;base64,/);
    expect(execution.action).toEqual({
      kind: "image",
      name: expect.stringMatching(/^qr-nova\.app-invite-abc-/),
      operation: "created",
    });
    const saved = workspaceFiles.createWorkspaceFileForUser.mock.calls[0][1];
    expect(saved.mimeType).toBe("image/png");
    expect(saved.content).toBe(execution.generatedImage);
    // The live sandbox mirrors the durable write.
    expect(ctx.mirror).toHaveBeenCalledWith({
      kind: "write_file",
      path: saved.name,
      content: execution.generatedImage,
    });
  });

  it("refuses empty content", async () => {
    const execution = await toolGenerateQr(makeCtx({ content: "   " }));
    expect(execution.ok).toBe(false);
    expect(execution.result).toMatch(/required/i);
    expect(workspaceFiles.createWorkspaceFileForUser).not.toHaveBeenCalled();
  });

  it("refuses content that is too dense to scan reliably", async () => {
    const execution = await toolGenerateQr(makeCtx({ content: "x".repeat(2_001) }));
    expect(execution.ok).toBe(false);
    expect(execution.result).toMatch(/2000/);
    expect(workspaceFiles.createWorkspaceFileForUser).not.toHaveBeenCalled();
  });

  it("still shows the code when the workspace save fails", async () => {
    workspaceFiles.createWorkspaceFileForUser.mockResolvedValue(undefined);
    const execution = await toolGenerateQr(makeCtx({ content: "https://nova.app" }));
    expect(execution.ok).toBe(false);
    expect(execution.generatedImage).toMatch(/^data:image\/png;base64,/);
    expect(execution.action?.operation).toBe("failed");
  });

  it("still shows the code when the save throws", async () => {
    workspaceFiles.createWorkspaceFileForUser.mockRejectedValue(new Error("db down"));
    const execution = await toolGenerateQr(makeCtx({ content: "https://nova.app" }));
    expect(execution.ok).toBe(false);
    expect(execution.generatedImage).toMatch(/^data:image\/png;base64,/);
    expect(execution.action?.operation).toBe("failed");
  });

  it("encodes the content exactly as given (edge whitespace intact)", async () => {
    const execution = await toolGenerateQr(
      makeCtx({ content: " https://nova.app/invite \n" })
    );
    expect(execution.ok).toBe(true);
    expect(execution.generatedImage).toMatch(/^data:image\/png;base64,/);
  });

  it("tells Telegram users to open the web app for the picture", async () => {
    const web = await toolGenerateQr(makeCtx({ content: "https://nova.app" }));
    expect(web.result).toMatch(/scan it straight from the screen/i);
    const telegram = await toolGenerateQr(
      makeCtx({ content: "https://nova.app" }, "telegram")
    );
    expect(telegram.result).toMatch(/cannot be delivered over Telegram/i);
  });
});
