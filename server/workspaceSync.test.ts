import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SYNC_FILE_BYTES,
  decodeWorkspaceFileContent,
  encodeWorkspaceFileContent,
  isBinaryDataUri,
  normalizeBinaryDataUri,
  persistE2BWorkspace,
  persistWorkspaceTextFile,
  restoreWorkspaceToE2B,
} from "./workspace/workspaceSync";
import { E2B_WORKSPACE_DIR } from "./e2b";

const state = vi.hoisted(() => ({
  files: [] as Array<{ id: number; name: string; folderId: number | null; content: string; mimeType: string }>,
  folders: [] as Array<{ id: number; name: string; parentId: number | null }>,
  nextFileId: 100,
  nextFolderId: 1,
}));

vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  getWorkspaceComputer: async () => ({ workspace: { id: 1 }, folders: state.folders, files: state.files }),
  getOrCreateWorkspace: async () => ({ id: 1, ownerId: 8 }),
  requireWorkspaceOwner: async () => undefined,
  createWorkspaceFolderForUser: async (ownerId: number, input: { name: string; parentId: number | null }) => {
    const folder = { id: state.nextFolderId++, name: input.name, parentId: input.parentId };
    return folder;
  },
  createWorkspaceFileForUser: async (ownerId: number, input: { name: string; content: string; mimeType: string; folderId: number | null }) => {
    const file = { id: state.nextFileId++, name: input.name, folderId: input.folderId, content: input.content, mimeType: input.mimeType };
    state.files.push(file);
    return file;
  },
  updateWorkspaceFileForUser: async (ownerId: number, id: number, input: { content: string; mimeType?: string; folderId?: number | null }) => {
    const file = state.files.find(f => f.id === id);
    if (!file) return undefined;
    file.content = input.content;
    if (input.mimeType !== undefined) file.mimeType = input.mimeType;
    if (input.folderId !== undefined) file.folderId = input.folderId;
    return file;
  },
}));

const sandbox = {
  files: {
    list: vi.fn(async () => [
      { path: `${E2B_WORKSPACE_DIR}/site/index.html`, type: "file" },
      { path: `${E2B_WORKSPACE_DIR}/.git/index`, type: "file" },
      { path: `${E2B_WORKSPACE_DIR}/assets/logo.bin`, type: "file" },
    ]),
    read: vi.fn(async (path: string) => {
      if (path.endsWith("index.html")) return new TextEncoder().encode("<h1>hello</h1>");
      if (path.endsWith("logo.bin")) return new Uint8Array([0x44, 0x49, 0x52, 0x43, 0x80, 0x81]);
      throw new Error(`unexpected read ${path}`);
    }),
  },
} as never;

beforeEach(() => {
  state.files = [];
  state.folders = [];
  state.nextFileId = 100;
  state.nextFolderId = 1;
});

describe("persistE2BWorkspace", () => {
  it("imports website files while skipping git internals, and stores binary content as a base64 data URI", async () => {
    const imported = await persistE2BWorkspace(8, sandbox);
    expect(imported).toBe(2);
    expect(state.files).toHaveLength(2);
    expect(state.files[0].name).toBe("index.html");
    expect(state.files[0].content).toBe("<h1>hello</h1>");
    const binary = state.files.find(f => f.name === "logo.bin");
    expect(binary).toBeDefined();
    expect(isBinaryDataUri(binary!.content)).toBe(true);
    expect(decodeWorkspaceFileContent(binary!.content, binary!.mimeType)).toEqual(
      Buffer.from([0x44, 0x49, 0x52, 0x43, 0x80, 0x81])
    );
    // A new plain-text file with no listing MIME stays text/plain — the
    // extension-inference fallback must not relabel it octet-stream.
    expect(state.files[0].mimeType).toBe("text/plain");
    expect(state.folders.map(f => f.name)).toEqual(["site", "assets"]);
  });

  it("does not let one unreadable file abort the rest of the import", async () => {
    sandbox.files.read = vi.fn(async (path: string) => {
      if (path.endsWith("index.html")) return new TextEncoder().encode("<h1>hello</h1>");
      if (path.endsWith("logo.bin")) throw new Error("file vanished mid-sync");
      throw new Error(`unexpected read ${path}`);
    }) as never;
    const imported = await persistE2BWorkspace(8, sandbox);
    expect(imported).toBe(1);
    expect(state.files.map(f => f.name)).toEqual(["index.html"]);
  });

  it("syncs dotfiles the workspace legitimately owns but still excludes internal trees", async () => {
    const envSandbox = {
      files: {
        list: vi.fn(async () => [
          { path: `${E2B_WORKSPACE_DIR}/index.html`, type: "file" },
          { path: `${E2B_WORKSPACE_DIR}/.env`, type: "file" },
          { path: `${E2B_WORKSPACE_DIR}/.gitignore`, type: "file" },
          { path: `${E2B_WORKSPACE_DIR}/.git/config`, type: "file" },
          { path: `${E2B_WORKSPACE_DIR}/node_modules/pkg/index.js`, type: "file" },
        ]),
        read: vi.fn(async (path: string) =>
          new TextEncoder().encode(`content of ${path.split("/").pop()}`)
        ),
      },
    } as never;
    const imported = await persistE2BWorkspace(8, envSandbox);
    expect(imported).toBe(3);
    expect(state.files.map(f => f.name)).toEqual([
      "index.html",
      ".env",
      ".gitignore",
    ]);
  });

  it("skips files over the size cap without losing the rest", async () => {
    const bigSandbox = {
      files: {
        list: vi.fn(async () => [
          { path: `${E2B_WORKSPACE_DIR}/huge.txt`, type: "file" },
          { path: `${E2B_WORKSPACE_DIR}/small.txt`, type: "file" },
        ]),
        read: vi.fn(async (path: string) => {
          if (path.endsWith("huge.txt"))
            return new Uint8Array(MAX_SYNC_FILE_BYTES + 1).fill(97);
          return new TextEncoder().encode("small");
        }),
      },
    } as never;
    const imported = await persistE2BWorkspace(8, bigSandbox);
    expect(imported).toBe(1);
    expect(state.files.map(f => f.name)).toEqual(["small.txt"]);
  });

  it("round-trips a binary workbook through the durable store without corruption", async () => {
    // e.g. an .xlsx produced by a sandbox command: invalid UTF-8, so it must
    // store as a data URI and restore back to the exact bytes.
    const workbook = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x80, 0xff, 0x00]);
    const xlsxSandbox = {
      files: {
        list: vi.fn(async () => [
          { path: `${E2B_WORKSPACE_DIR}/report.xlsx`, type: "file", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
        ]),
        read: vi.fn(async () => workbook),
        write: vi.fn(async () => undefined),
      },
      commands: { run: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })) },
    } as never;
    expect(await persistE2BWorkspace(8, xlsxSandbox)).toBe(1);
    expect(state.files[0].name).toBe("report.xlsx");
    expect(state.files[0].content).toContain("data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;nova-binary;base64,");
    expect(decodeWorkspaceFileContent(state.files[0].content, state.files[0].mimeType)).toEqual(Buffer.from(workbook));
    // Restore writes the decoded bytes, not the stored base64 text.
    const written: Array<{ path: string; bytes: unknown }> = [];
    (xlsxSandbox as never as { files: { write: unknown } }).files.write = async (path: string, bytes: unknown) => {
      written.push({ path, bytes });
    };
    await restoreWorkspaceToE2B(8, xlsxSandbox);
    expect(written).toHaveLength(1);
    expect(Buffer.from(written[0].bytes as Uint8Array)).toEqual(Buffer.from(workbook));
  });

  it("preserves an existing binary MIME type when the listing entry omits one", async () => {
    // Regression: an E2B listing without mimeType used to relabel the row
    // text/plain, breaking preview/download for the workbook.
    const workbook = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x80, 0xff]);
    state.files.push({
      id: 7,
      name: "report.xlsx",
      folderId: null,
      content: "stale",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const noMimeSandbox = {
      files: {
        list: vi.fn(async () => [
          { path: `${E2B_WORKSPACE_DIR}/report.xlsx`, type: "file" },
        ]),
        read: vi.fn(async () => workbook),
      },
    } as never;
    expect(await persistE2BWorkspace(8, noMimeSandbox)).toBe(1);
    expect(state.files[0].mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    expect(decodeWorkspaceFileContent(state.files[0].content, state.files[0].mimeType)).toEqual(
      Buffer.from(workbook)
    );
  });

  it("infers a binary MIME type from the file name for new files without one", async () => {
    const workbook = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x80, 0xff]);
    const noMimeSandbox = {
      files: {
        list: vi.fn(async () => [
          { path: `${E2B_WORKSPACE_DIR}/fresh.xlsx`, type: "file" },
        ]),
        read: vi.fn(async () => workbook),
      },
    } as never;
    expect(await persistE2BWorkspace(8, noMimeSandbox)).toBe(1);
    expect(state.files[0].mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    expect(state.files[0].content).toContain(";nova-binary;base64,");
  });

  it("labels unknown-extension binary bytes octet-stream, never text/plain", async () => {
    // Codex finding: a .bin with invalid UTF-8 and no listed MIME must not
    // land in the text/plain fallback — the row MIME drives the binary
    // guards downstream.
    const blob = new Uint8Array([0x00, 0xff, 0x80, 0x01]);
    const binSandbox = {
      files: {
        list: vi.fn(async () => [
          { path: `${E2B_WORKSPACE_DIR}/payload.bin`, type: "file" },
        ]),
        read: vi.fn(async () => blob),
      },
    } as never;
    expect(await persistE2BWorkspace(8, binSandbox)).toBe(1);
    expect(state.files[0].mimeType).toBe("application/octet-stream");
    expect(state.files[0].content).toContain(";nova-binary;base64,");
  });

  it("encodes plain text as itself and detects data URIs", () => {
    expect(encodeWorkspaceFileContent(new TextEncoder().encode("hello"), "text/plain")).toBe("hello");
    expect(isBinaryDataUri("hello")).toBe(false);
    expect(isBinaryDataUri("data:text/plain;base64,aGVsbG8=")).toBe(true);
    expect(decodeWorkspaceFileContent("hello").toString("utf8")).toBe("hello");
  });

  it("round-trips literal text that begins with a data-URI prefix without corruption", async () => {
    // A text file whose content merely starts with `data:<mime>;base64,`
    // must store and restore as that literal text, never decode to garbage.
    const literal = "data:text/plain;base64,aGVsbG8=";
    const stored = encodeWorkspaceFileContent(
      new TextEncoder().encode(literal),
      "text/plain"
    );
    expect(stored).toContain(";nova-binary;base64,");
    expect(decodeWorkspaceFileContent(stored, "text/plain").toString("utf8")).toBe(literal);
    // Even stored plainly (pre-marker rows), a text/plain row restores verbatim.
    expect(decodeWorkspaceFileContent(literal, "text/plain").toString("utf8")).toBe(literal);
    // A legacy unmarked upload on a binary row still decodes to exact bytes.
    expect(
      decodeWorkspaceFileContent("data:image/png;base64,aGk=", "image/png")
    ).toEqual(Buffer.from("hi"));
  });

  it("round-trips literal text that begins with the marked prefix without corruption", () => {
    // Capy finding: a text file containing the marked prefix itself must be
    // escaped on encode, or the next restore would decode it to garbage.
    const literal = "data:text/plain;nova-binary;base64,aGVsbG8=";
    const stored = encodeWorkspaceFileContent(
      new TextEncoder().encode(literal),
      "text/plain"
    );
    expect(stored).toContain(";nova-binary;base64,");
    expect(decodeWorkspaceFileContent(stored, "text/plain").toString("utf8")).toBe(literal);
  });

  it("normalizes marked binaries to the plain form consumers understand", () => {
    // Capy finding: Telegram delivery, previews, and site publishing parse
    // only the plain form — normalization is the read-time bridge.
    expect(
      normalizeBinaryDataUri("data:image/png;nova-binary;base64,aGk=")
    ).toBe("data:image/png;base64,aGk=");
    expect(normalizeBinaryDataUri("data:image/png;base64,aGk=")).toBe(
      "data:image/png;base64,aGk="
    );
    expect(normalizeBinaryDataUri("plain text")).toBe("plain text");
  });
});

describe("persistWorkspaceTextFile", () => {
  it("writes a new file through to the durable store so main-agent reads see it immediately", async () => {
    const ok = await persistWorkspaceTextFile(8, "site/app.js", "console.log(1)");
    expect(ok).toBe(true);
    expect(state.files.map(f => f.name)).toEqual(["app.js"]);
    expect(state.folders.map(f => f.name)).toEqual(["site"]);
  });

  it("updates the existing file in place and refuses internal or unsafe paths", async () => {
    state.files.push({
      id: 42,
      name: "app.js",
      folderId: null,
      content: "old",
      mimeType: "text/javascript",
    });
    expect(await persistWorkspaceTextFile(8, "app.js", "new")).toBe(true);
    expect(state.files[0].content).toBe("new");
    expect(await persistWorkspaceTextFile(8, ".git/index", "x")).toBe(false);
    expect(await persistWorkspaceTextFile(8, "../escape.txt", "x")).toBe(false);
    expect(state.files).toHaveLength(1);
  });
});
