import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import {
  CodeTaskToolActivity,
  DiffText,
  EditFileDetail,
  EditFileToolActivity,
  FilePreviewToolActivity,
  GeneratedImageDetail,
  GeneratedImageToolActivity,
  LiveActivityCard,
  ResearchToolActivity,
  SolveEquationDetail,
  SolveEquationToolActivity,
  ThinkerDetail,
  ThinkerPromptHeader,
  ThinkerToolActivity,
  ThinkingToolActivity,
  ToolActivityLine,
  ToolActivityPanel,
  ToolHistoryToggle,
  ToolRunGroup,
  VmTaskToolActivity,
  isPanelToolActivity,
  toolChipContainerClass,
  toolLineText,
} from "./toolActivityLine";
import type { ToolActivity } from "./chatMessages";

const useStatus = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ composio: { status: { invalidate: vi.fn() } } }),
    composio: {
      status: { useQuery: useStatus },
      connect: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
  },
}));

describe("ConnectorsRequestToolActivity", () => {
  const request: ToolActivity = {
    id: "c1",
    name: "request_connector_connection",
    state: "completed",
    args: {},
    connectorsRequest: { toolkits: ["gmail"], reason: "Need inbox access" },
  };
  const render = () => renderToStaticMarkup(<ToolActivityPanel activity={request} />);

  it("offers to connect Gmail and explains why", () => {
    useStatus.mockReturnValueOnce({ data: { toolkits: {} } });
    expect(isPanelToolActivity(request.name)).toBe(true);
    const markup = render();
    expect(markup).toContain('data-testid="connector-request-panel"');
    expect(markup).toContain("Nova needs account access");
    expect(markup).toContain("Need inbox access");
    expect(markup).toContain("Connect Gmail</button>");
  });

  it("shows a chip for active accounts", () => {
    const gmail = { connected: true, status: "active" };
    useStatus.mockReturnValueOnce({ data: { toolkits: { gmail } } });
    const markup = render();
    expect(markup).toContain("Connected");
    expect(markup).not.toContain("<button");
  });

  it.each([
    { connected: true, status: "active", needsReauth: true },
    { connected: false, status: "expired" },
  ])("offers to reconnect when authorization lapses %j", gmail => {
    useStatus.mockReturnValueOnce({ data: { toolkits: { gmail } } });
    expect(render()).toContain("Reconnect Gmail</button>");
  });

  it.each([
    ["toolkit", { data: { toolkits: { gmail: { connected: false, status: "error" } } } }],
    ["query", { isError: true, data: undefined }],
  ] as const)("offers a retry when the %s status lookup fails", (_, status) => {
    useStatus.mockReturnValueOnce(status);
    const markup = render();
    expect(markup).toContain("Couldn&#x27;t check the connection status.");
    expect(markup).toContain("Retry</button>");
    expect(markup).not.toContain("Connect Gmail</button>");
  });

  it("waits for status before offering authorization", () => {
    useStatus.mockReturnValueOnce({ isLoading: true });
    const markup = render();
    expect(markup).toContain("Checking connection status…");
    expect(markup).not.toContain("<button");
  });
});

const activity = (
  name: string,
  argumentsJson: string,
  state: ToolActivity["state"] = "completed"
): ToolActivity => ({
  id: "t1",
  name,
  state,
  args: { arguments: argumentsJson },
});

describe("FilePreviewToolActivity", () => {
  it("renders the filename and text contents in the preview panel", () => {
    const markup = renderToStaticMarkup(<FilePreviewToolActivity activity={{
      ...activity("preview_file", '{"file":"docs/notes.md"}'),
      preview: { name: "notes.md", path: "docs/notes.md", mimeType: "text/markdown", content: "# Hello", truncated: false },
    }} />);
    expect(markup).toContain("notes.md");
    expect(markup).toContain("# Hello");
    expect(markup).toContain("file-preview-panel");
  });
});

describe("toolLineText", () => {
  it("labels preview_file calls as expandable panels", () => {
    expect(toolLineText(activity("preview_file", '{"file":"docs/notes.md"}'))).toBe("Preview File docs/notes.md");
    expect(isPanelToolActivity("preview_file")).toBe(true);
  });

  it("formats read/edit/delete file one-liners", () => {
    expect(toolLineText(activity("read_file", '{"file":"notes.txt"}'))).toBe(
      "Read File notes.txt"
    );
    expect(toolLineText(activity("edit_file", '{"file":"a.md"}'))).toBe(
      "Edit File a.md"
    );
    expect(toolLineText(activity("delete_file", '{"file":"old.log"}'))).toBe(
      "Delete File old.log"
    );
  });

  it("labels the ultraplan plan tools", () => {
    expect(toolLineText(activity("create_plan", '{"content":"# Plan"}'))).toBe(
      "Create Plan"
    );
    expect(toolLineText(activity("edit_plan", '{"content":"# Plan"}'))).toBe(
      "Edit Plan"
    );
  });

  it("labels the follow-up suggestion call", () => {
    expect(
      toolLineText(activity("follow_up", '{"follow_ups":["Deploy the site"]}'))
    ).toBe("Suggested Follow-ups");
  });

  it("formats folder and rename/move one-liners", () => {
    expect(toolLineText(activity("create_folder", '{"name":"Projects"}'))).toBe(
      "Create Folder Projects"
    );
    expect(
      toolLineText(
        activity("rename_file", '{"file":"a.txt","new_name":"b.txt"}')
      )
    ).toBe("Rename File a.txt → b.txt");
    expect(
      toolLineText(activity("move_file", '{"file":"a.txt","folder":"Archive"}'))
    ).toBe("Move File a.txt → Archive");
    expect(
      toolLineText(
        activity("move_folder", '{"folder":"Drafts","parent":"Archive"}')
      )
    ).toBe("Move Folder Drafts → Archive");
  });

  it("formats workspace and telegram/vm one-liners", () => {
    expect(toolLineText(activity("list_workspace", "{}"))).toBe("List Files");
    expect(
      toolLineText(activity("send_telegram_message", '{"text":"hello world"}'))
    ).toBe("Send Telegram Message: hello world");
    expect(
      toolLineText(activity("run_vm_task", '{"task":"install deps"}'))
    ).toBe("Subagent: install deps");
    expect(toolLineText(activity("run_vm_task", "{}"))).toBe("Subagent");
  });

  it("formats editor one-liners with the task, including legacy code_task rows", () => {
    expect(
      toolLineText(activity("editor", '{"task":"write a debounce helper"}'))
    ).toBe("Editor: write a debounce helper");
    expect(toolLineText(activity("editor", "{}"))).toBe("Editor");
    expect(
      toolLineText(activity("code_task", '{"task":"write a debounce helper"}'))
    ).toBe("Editor: write a debounce helper");
    expect(toolLineText(activity("code_task", "{}"))).toBe("Editor");
  });

  it("formats solve_equation one-liners with the expression", () => {
    expect(
      toolLineText(
        activity("solve_equation", '{"equation":"20 - (5*2 + 2*(2/3))"}')
      )
    ).toBe("Solve: 20 - (5*2 + 2*(2/3))");
    expect(toolLineText(activity("solve_equation", "{}"))).toBe("Solve");
    expect(
      toolLineText(
        activity("solve_equation", '{"equation":"' + "x".repeat(200) + '"}')
      )
    ).toBe(`Solve: ${"x".repeat(59)}…`);
  });

  it("formats browse one-liners with the command", () => {
    expect(
      toolLineText(activity("browse", '{"command":"open https://example.com"}'))
    ).toBe("Browse: open https://example.com");
    expect(toolLineText(activity("browse", '{"command":"screenshot"}'))).toBe(
      "Browse: screenshot"
    );
    expect(
      toolLineText(activity("browse", '{"command":"click 420 260"}'))
    ).toBe("Browse: click 420 260");
    expect(toolLineText(activity("browse", "{}"))).toBe("Browse");
  });

  it("falls back gracefully on unknown names and malformed args", () => {
    expect(toolLineText(activity("mystery_tool", '{"x":1}'))).toBe(
      "Mystery Tool"
    );
    expect(toolLineText(activity("read_file", '{"file":"notes.txt"'))).toBe(
      "Read File"
    );
    expect(
      toolLineText({ id: "t2", name: "read_file", state: "running", args: {} })
    ).toBe("Read File");
  });

  it("labels internal and memory tools in plain English, never snake_case", () => {
    expect(toolLineText(activity("wake_sandbox", "{}"))).toBe("Wake Workspace");
    expect(toolLineText(activity("read_memory", '{"id":7}'))).toBe(
      "Read Memory"
    );
    expect(
      toolLineText(activity("search_memories", '{"query":"past decisions"}'))
    ).toBe("Search Memories: past decisions");
    expect(toolLineText(activity("read_skill", '{"name":"pdf"}'))).toBe(
      "Read Skill pdf"
    );
  });

  it("previews long shell commands by program instead of dumping code", () => {
    expect(
      toolLineText(
        activity(
          "run_command",
          '{"command":"python3 -c \\"from pathlib import Path; h=Path(\\"index.html\\")\\" "}'
        )
      )
    ).toBe("Run Command: python3");
    expect(
      toolLineText(
        activity(
          "run_command",
          '{"command":"node -e \\"const fs=require(\\u0027fs\\u0027);const babel=require(\\u0027@babel/core\\u0027)\\""}'
        )
      )
    ).toBe("Run Command: node");
    // Short commands still read in full.
    expect(toolLineText(activity("run_bash", '{"command":"npm test"}'))).toBe(
      "Run Command: npm test"
    );
  });

  it("labels connector fallbacks with their operation", () => {
    expect(
      toolLineText(
        activity(
          "github",
          '{"operation":"search_repositories","repo":"octocat/Hello"}'
        )
      )
    ).toBe("Github: search repositories");
  });

  it("formats research_web one-liners with the topic", () => {
    expect(
      toolLineText(
        activity(
          "research_web",
          '{"topic":"solid-state vs sodium-ion","difficulty":"deep"}'
        )
      )
    ).toBe("Deep Research: solid-state vs sodium-ion");
    expect(toolLineText(activity("research_web", "{}"))).toBe("Deep Research");
    expect(
      toolLineText(
        activity("research_web", '{"topic":"' + "x".repeat(200) + '"}')
      )
    ).toBe(`Deep Research: ${"x".repeat(59)}…`);
  });

  it("formats thinker one-liners with the question", () => {
    expect(
      toolLineText(
        activity(
          "thinker",
          '{"question":"should we add a cache?","context":"500 rps"}'
        )
      )
    ).toBe("Thinker: should we add a cache?");
    expect(toolLineText(activity("thinker", "{}"))).toBe("Thinker");
    expect(
      toolLineText(
        activity("thinker", '{"question":"' + "x".repeat(200) + '"}')
      )
    ).toBe(`Thinker: ${"x".repeat(59)}…`);
  });

  it("truncates long telegram/vm text", () => {
    const long = "x".repeat(200);
    const line = toolLineText(
      activity("send_telegram_message", `{"text":"${long}"}`)
    );
    expect(line.length).toBeLessThanOrEqual(
      "Send Telegram Message: ".length + 60
    );
  });

  it("formats the editor specialist's own tool calls", () => {
    expect(toolLineText(activity("list_files", "{}"))).toBe("List Files");
    expect(toolLineText(activity("write_file", '{"path":"index.html"}'))).toBe(
      "Write File index.html"
    );
    expect(toolLineText(activity("read_file", '{"path":"src/main.py"}'))).toBe(
      "Read File src/main.py"
    );
    expect(
      toolLineText(activity("run_command", '{"command":"npm test"}'))
    ).toBe("Run Command: npm test");
    expect(toolLineText(activity("run_command", "{}"))).toBe("Run Command");
  });

  it("labels presentation tools in plain English", () => {
    expect(
      toolLineText(activity("generate_presentation", '{"title":"Q3 plan"}'))
    ).toBe("Generate Presentation Q3 plan");
    expect(
      toolLineText(activity("edit_presentation", '{"operations":[]}'))
    ).toBe("Edit Presentation");
    expect(
      toolLineText(activity("export_presentation", '{"formats":["pdf"]}'))
    ).toBe("Export Presentation");
  });
});

describe("EditFileToolActivity", () => {
  const edit = (state: ToolActivity["state"], diff?: string): ToolActivity => ({
    id: "e1",
    name: "edit_file",
    state,
    args: { arguments: '{"file":"notes.md","content":"Hello, updated!"}' },
    ...(diff ? { diff } : {}),
  });

  it("tints added lines green, removed lines red, and the hunk header muted", () => {
    const html = renderToStaticMarkup(
      React.createElement(DiffText, {
        diff: "@@ -1,1 +1,1 @@\n-Hello\n+Hello, updated!",
      })
    );
    expect(html).toContain("edit-file-diff");
    expect(html).toContain("-Hello");
    expect(html).toContain("+Hello, updated!");
    expect(html).toContain("text-emerald-600");
    expect(html).toContain("text-red-600");
    expect(html).toContain("@@ -1,1 +1,1 @@");
  });

  it("starts open while running with the live note, not the diff", () => {
    const html = renderToStaticMarkup(
      React.createElement(EditFileToolActivity, {
        activity: edit("running"),
      })
    );
    expect(html).toContain("edit-file-detail-panel");
    expect(html).toContain("The edit is being applied…");
    expect(html).toContain("Edit File notes.md");
  });

  it("renders open once completed, with the diff visible", () => {
    const html = renderToStaticMarkup(
      React.createElement(EditFileToolActivity, {
        activity: edit(
          "completed",
          "@@ -1,1 +1,1 @@\n-Hello\n+Hello, updated!"
        ),
      })
    );
    expect(html).toContain("edit-file-detail-panel"); // open by default
    expect(html).toContain("+Hello, updated!");
    expect(html).toContain("Edit File notes.md");
    expect(html).toContain('aria-expanded="true"');
  });

  it("says there was no change when the edit wrote the same content back", () => {
    const html = renderToStaticMarkup(
      React.createElement(EditFileDetail, { activity: edit("completed") })
    );
    expect(html).toContain("No changes");
  });

  it("shows the real failure reason when the edit failed", () => {
    const html = renderToStaticMarkup(
      React.createElement(EditFileDetail, {
        activity: {
          id: "e2",
          name: "edit_file",
          state: "failed",
          args: { arguments: '{"file":"a.ts"}' },
          detail: "Could not edit a.ts.",
        },
      })
    );
    expect(html).toContain("Could not edit a.ts.");
    expect(html).toContain("text-red-600");
  });

  it("renders through the shared panel dispatch so persisted rows stay panels", () => {
    expect(isPanelToolActivity("edit_file")).toBe(true);
    const html = renderToStaticMarkup(
      React.createElement(ToolActivityPanel, {
        activity: edit("running"),
      })
    );
    expect(html).toContain('data-testid="edit-file-tool-activity"');
  });
});

describe("ResearchToolActivity", () => {
  const research = (
    state: ToolActivity["state"],
    detail?: string
  ): ToolActivity => ({
    id: "r1",
    name: "research_web",
    state,
    args: { arguments: '{"topic":"python versions","difficulty":"deep-lite"}' },
    detail,
  });

  it("starts open while running and streams the live progress note", () => {
    const html = renderToStaticMarkup(
      React.createElement(ResearchToolActivity, {
        activity: research(
          "running",
          "Exa deep research (deep) is reading the live web - 20s elapsed…"
        ),
      })
    );
    expect(html).toContain("research-detail-panel");
    expect(html).toContain("20s elapsed");
    expect(html).toContain("Deep Research: python versions");
  });

  it("renders open once completed, with the report visible", () => {
    const completed = research(
      "completed",
      "The report says Python 3.14.7 is latest.\n\nAll sources consulted by the researcher:\n1. python.org - https://python.org"
    );
    const html = renderToStaticMarkup(
      React.createElement(ResearchToolActivity, { activity: completed })
    );
    expect(html).toContain("research-detail-panel"); // open by default
    expect(html).toContain("The report says Python 3.14.7 is latest.");
    expect(html).toContain("Deep Research: python versions");
    expect(html).toContain('aria-expanded="true"');
  });

  it("falls back to the starting note while running without progress yet", () => {
    const html = renderToStaticMarkup(
      React.createElement(ResearchToolActivity, {
        activity: research("running"),
      })
    );
    expect(html).toContain("Surfing the web, far and wide...");
    // The brief shows the topic Nova handed over, as plain text.
    expect(html).toContain('data-testid="delegation-brief"');
    expect(html).not.toContain("Nova asked");
    expect(html).toContain("python versions");
  });
});

describe("ThinkerToolActivity", () => {
  const thinker = (
    state: ToolActivity["state"],
    detail?: string,
    progressLog?: string[]
  ): ToolActivity => ({
    id: "th1",
    name: "thinker",
    state,
    args: {
      arguments: '{"question":"Should we add a cache?","context":"500 rps"}',
    },
    detail,
    ...(progressLog ? { progressLog } : {}),
  });

  it("starts open while running and streams the live progress notes", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkerToolActivity, {
        activity: thinker("running", undefined, [
          "The thinker sub-agent is reasoning through the question…",
          "The thinker sub-agent is still reasoning - 30s elapsed…",
        ]),
      })
    );
    expect(html).toContain("thinker-detail-panel");
    expect(html).toContain("30s elapsed");
    expect(html).toContain("Thinker: Should we add a cache?");
  });

  it("falls back to the starting note while running without progress yet", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkerToolActivity, {
        activity: thinker("running"),
      })
    );
    expect(html).toContain("reasoning through the question");
  });

  it("streams the thinker's live reasoning and output text while it runs", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkerToolActivity, {
        activity: thinker(
          "running",
          "Weighing the cache options…\n\nYes - add a short TTL."
        ),
      })
    );
    expect(html).toContain('data-testid="thinker-live-stream"');
    expect(html).toContain("Weighing the cache options…");
    expect(html).toContain("Yes - add a short TTL.");
    // The question still heads the panel above the live text.
    expect(html).toContain("Should we add a cache?");
  });

  it("shows the brief and context as plain text in the panel", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkerToolActivity, {
        activity: thinker("running"),
      })
    );
    // The brief owns the question now, with no label above it.
    expect(html).not.toContain("Nova asked");
    expect(html).toContain("Should we add a cache?");
    expect(html).not.toContain("Context Nova supplied");
    expect(html).toContain("500 rps");
    // A short context needs no expand toggle.
    expect(html).not.toContain("Show more");
  });

  it("clamps a long context behind a Show more toggle", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkerPromptHeader, {
        question: "Should we add a cache?",
        context: "x".repeat(400),
      })
    );
    expect(html).toContain("line-clamp-3");
    expect(html).toContain("Show more");
    expect(html).toContain('aria-expanded="false"');
  });

  it("omits the context strip when no context was supplied", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkerPromptHeader, {
        question: "Is this plan sound?",
        context: "",
      })
    );
    // The question lives in the brief, not this strip.
    expect(html).not.toContain("Is this plan sound?");
    expect(html).not.toContain("Context Nova supplied");
  });

  it("renders no header at all when neither the question nor the context survived", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkerToolActivity, {
        activity: {
          id: "th-empty",
          name: "thinker",
          state: "running",
          args: {},
        },
      })
    );
    expect(html).not.toContain("Question");
    expect(html).not.toContain("Context");
  });

  it("renders open once completed, with the analysis visible", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkerToolActivity, {
        activity: thinker(
          "completed",
          "## Findings\n\nYes - add a short TTL cache."
        ),
      })
    );
    expect(html).toContain("thinker-detail-panel"); // open by default
    expect(html).toContain("Yes - add a short TTL cache.");
    expect(html).toContain("Thinker: Should we add a cache?");
    expect(html).toContain('aria-expanded="true"');
  });

  it("shows the full analysis rendered as markdown when expanded", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkerDetail, {
        activity: thinker(
          "completed",
          "## Findings\n\nYes - add a short TTL cache."
        ),
      })
    );
    expect(html).toContain("Findings");
    expect(html).toContain("Yes - add a short TTL cache.");
  });

  it("shows the real failure reason when the thinker went down", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkerDetail, {
        activity: thinker(
          "failed",
          "The thinker sub-agent is not configured on this workspace."
        ),
      })
    );
    expect(html).toContain("not configured on this workspace");
    expect(html).toContain("text-red-600");
  });

  it("renders through the shared panel dispatch so persisted rows stay panels", () => {
    expect(isPanelToolActivity("thinker")).toBe(true);
    const html = renderToStaticMarkup(
      React.createElement(ToolActivityPanel, {
        activity: thinker("running"),
      })
    );
    expect(html).toContain('data-testid="thinker-tool-activity"');
  });
});

describe("panel width containment on narrow screens", () => {
  it("keeps the research detail panel from stretching past its container when the report has a long unbroken code line", () => {
    const research: ToolActivity = {
      id: "r2",
      name: "research_web",
      state: "running", // running starts the panel open so the detail markup renders
      args: { arguments: '{"topic":"long line test"}' },
      detail: "```\n" + "x".repeat(500) + "\n```",
    };
    const html = renderToStaticMarkup(
      React.createElement(ResearchToolActivity, { activity: research })
    );
    // The panel must clip/scroll its own overflow (min-w-0 + overflow-x-hidden)
    // instead of letting a long unbroken line force the panel - and the whole
    // chat bubble - wider than the screen.
    expect(html).toMatch(
      /research-detail-panel"[^>]*class="[^"]*min-w-0[^"]*overflow-x-hidden/
    );
  });
});

describe("CodeTaskToolActivity", () => {
  const codeTask = (
    state: ToolActivity["state"],
    detail?: string
  ): ToolActivity => ({
    id: "c1",
    name: "editor",
    state,
    args: {
      arguments:
        '{"task":"write a traffic-jam game in HTML","language":"HTML"}',
    },
    detail,
  });

  it("starts open while running and shows the full task with the live progress note", () => {
    const html = renderToStaticMarkup(
      React.createElement(CodeTaskToolActivity, {
        activity: codeTask(
          "running",
          "The editor is working on your task - 30s elapsed…"
        ),
      })
    );
    expect(html).toContain("code-task-detail-panel");
    expect(html).toContain("write a traffic-jam game in HTML");
    expect(html).toContain("30s elapsed");
    expect(html).toContain("Editor: write a traffic-jam game in HTML");
  });

  it("renders open once completed, with the code visible", () => {
    const html = renderToStaticMarkup(
      React.createElement(CodeTaskToolActivity, {
        activity: codeTask(
          "completed",
          "<!DOCTYPE html>\n<html><body>game</body></html>"
        ),
      })
    );
    expect(html).toContain("code-task-detail-panel"); // open by default
    expect(html).not.toContain("What Editor returned");
    expect(html).toContain("Editor: write a traffic-jam game in HTML");
    expect(html).toContain('aria-expanded="true"');
  });

  it("shows the specialist failure reason when the task failed", () => {
    const html = renderToStaticMarkup(
      React.createElement(CodeTaskToolActivity, {
        activity: codeTask(
          "failed",
          "The coding specialist failed: NIM is down."
        ),
      })
    );
    expect(html).toContain("code-task-detail-panel"); // open by default
    expect(html).toContain("NIM is down.");
  });

  const editorStep = (
    id: string,
    name: string,
    args: string,
    state: ToolActivity["state"] = "completed"
  ): ToolActivity => ({
    id,
    name,
    state,
    args: { arguments: args },
    owner: "coding-specialist",
  });

  it("lists the tool calls the editor made above its result", () => {
    const html = renderToStaticMarkup(
      React.createElement(CodeTaskToolActivity, {
        activity: codeTask(
          "completed",
          "<!DOCTYPE html>\n<html><body>game</body></html>"
        ),
        editorSteps: [
          editorStep("es1", "list_files", "{}"),
          editorStep("es2", "write_file", '{"path":"index.html"}'),
          editorStep("es3", "run_command", '{"command":"npm test"}'),
        ],
      })
    );
    expect(html).toContain('data-testid="editor-steps"');
    expect(html).toContain("List Files");
    expect(html).toContain("Write File index.html");
    expect(html).toContain("Run Command: npm test");
    // The steps sit above the returned code, inside the same panel. (The
    // header line also carries the task text, so compare within the panel.)
    const panel = html.slice(html.indexOf("code-task-detail-panel"));
    expect(panel.indexOf("Write File index.html")).toBeLessThan(
      panel.indexOf("&lt;body&gt;game&lt;/body&gt;")
    );
  });

  it("shows the steps gathered so far while the editor still runs", () => {
    const html = renderToStaticMarkup(
      React.createElement(CodeTaskToolActivity, {
        activity: codeTask(
          "running",
          "The editor is working on your task - 30s elapsed…"
        ),
        editorSteps: [
          editorStep("es1", "write_file", '{"path":"index.html"}'),
          editorStep(
            "es2",
            "run_command",
            '{"command":"npm test"}',
            "running"
          ),
        ],
      })
    );
    expect(html).toContain('data-testid="editor-steps"');
    expect(html).toContain("Write File index.html");
    expect(html).toContain("Run Command: npm test");
    expect(html).toContain("30s elapsed");
  });

  it("gathers the editor's following steps into its panel in a run", () => {
    const html = renderToStaticMarkup(
      React.createElement(ToolRunGroup, {
        activities: [
          codeTask("completed", "console.log(1)"),
          editorStep("es1", "list_files", "{}"),
          editorStep("es2", "write_file", '{"path":"index.html"}'),
          editorStep("es3", "run_command", '{"command":"npm test"}'),
          activity("read_file", '{"file":"b.txt"}', "completed"),
        ],
      })
    );
    // Nova's own step after the delegation stays a plain row.
    expect(html).toContain("Read File b.txt");
    // The editor's calls render once, inside its panel.
    expect(html).toContain('data-testid="editor-steps"');
    expect(html).toContain("Write File index.html");
    expect(html).toContain("Run Command: npm test");
    expect(html).toContain("console.log(1)");
    expect(html).not.toContain('data-testid="owner-block"');
    expect(html).not.toContain('data-testid="tool-owner-badge"');
  });

  it("keeps a failed editor step inside its panel instead of pinning it separately", () => {
    const html = renderToStaticMarkup(
      React.createElement(ToolRunGroup, {
        activities: [
          activity("read_file", '{"file":"notes.txt"}', "completed"),
          codeTask("completed", "<html>game</html>"),
          editorStep("es1", "list_files", "{}"),
          editorStep("es2", "write_file", '{"path":"index.html"}'),
          editorStep("es3", "run_command", '{"command":"npm test"}', "failed"),
        ],
      })
    );
    // The failed step belongs to the Editor delegation, so the run does not
    // split it out into its own "Didn’t work" section.
    expect(html).not.toContain("Didn’t work");
    expect(html).toContain('data-testid="editor-steps"');
    expect(html).toContain("Run Command: npm test");
    expect(html).toContain("&lt;html&gt;game&lt;/html&gt;");
    // The failed step renders exactly once, inside the panel. (Count the
    // visible label spans, not the title attributes that repeat the text.)
    expect(html.split(">Run Command: npm test<").length - 1).toBe(1);
  });

  it("gathers ownerless steps namespaced under the editor call id (rows persisted before the owner stamp)", () => {
    // The server stamps owner:"coding-specialist" on new steps, but rows
    // persisted earlier carry no owner - their ids are still
    // `<editor call id>:<step id>`, which is how they group.
    const legacyStep = (
      id: string,
      name: string,
      args: string
    ): ToolActivity => ({
      id,
      name,
      state: "completed",
      args: { arguments: args },
    });
    const html = renderToStaticMarkup(
      React.createElement(ToolRunGroup, {
        activities: [
          codeTask("completed", "console.log(1)"),
          legacyStep("c1:step-1", "write_file", '{"path":"index.html"}'),
          legacyStep("c1:step-2", "run_command", '{"command":"npm test"}'),
          activity("read_file", '{"file":"b.txt"}', "completed"),
        ],
      })
    );
    expect(html).toContain('data-testid="editor-steps"');
    expect(html).toContain("Write File index.html");
    expect(html).toContain("Run Command: npm test");
    expect(html).toContain("console.log(1)");
    // Nova's own step after the delegation stays a plain row outside.
    expect(html).toContain("Read File b.txt");
  });

  it("keeps the editor steps when the settled panel has no result detail left", () => {
    // The summary fallback must not swallow the steps: grouping already
    // removed them from the outer rows, so the panel is their only home.
    const html = renderToStaticMarkup(
      React.createElement(CodeTaskToolActivity, {
        activity: { ...codeTask("completed"), summary: "Wrote the game." },
        editorSteps: [
          editorStep("es1", "write_file", '{"path":"index.html"}'),
          editorStep("es2", "run_command", '{"command":"npm test"}'),
        ],
      })
    );
    expect(html).toContain('data-testid="editor-steps"');
    expect(html).toContain("Write File index.html");
    expect(html).toContain("Run Command: npm test");
    expect(html).toContain("Wrote the game.");
  });

  it("keeps each editor command's full text expandable instead of only the program name", () => {
    // The one-liner previews a long command by program ("python3"); the
    // step row must still offer the full command - open while the
    // command runs, behind its chevron once it settles - as
    // PlainToolActivity did before the steps moved into the panel.
    const longCommand =
      'python3 -c "from pathlib import Path; Path(\'index.html\').write_text(\'x\')"';
    const step = (state: ToolActivity["state"]): ToolActivity => ({
      ...editorStep("es1", "run_command", JSON.stringify({ command: longCommand }), state),
      detail: "wrote index.html",
    });
    const runningHtml = renderToStaticMarkup(
      React.createElement(CodeTaskToolActivity, {
        activity: codeTask("running"),
        editorSteps: [step("running")],
      })
    );
    // While it runs the full command and output are visible.
    expect(runningHtml).toContain('data-testid="plain-tool-activity"');
    expect(runningHtml).toContain("Run Command: python3");
    expect(runningHtml).toContain("from pathlib import Path");
    expect(runningHtml).toContain("wrote index.html");

    const settledHtml = renderToStaticMarkup(
      React.createElement(CodeTaskToolActivity, {
        activity: codeTask("completed", "console.log(1)"),
        editorSteps: [step("completed")],
      })
    );
    // Once settled the step collapses to its one-liner, but the row
    // stays expandable (chevron, aria-expanded=false) so the full
    // command remains one tap away instead of being lost entirely.
    expect(settledHtml).toContain('data-testid="plain-tool-activity"');
    expect(settledHtml).toContain('aria-expanded="false"');
    expect(settledHtml).not.toContain("from pathlib import Path");
  });

  it("bounds an expanded delegation brief so it scrolls instead of pushing the result out of the panel", () => {
    // The brief header is shrink-0 inside a max-height frame: without an
    // internal bound, expanding a long brief clips the panel body and
    // the Show less toggle itself. The markup must carry the bound.
    const longTask = "x".repeat(400);
    const html = renderToStaticMarkup(
      React.createElement(CodeTaskToolActivity, {
        activity: {
          id: "c1",
          name: "editor",
          state: "running",
          args: { arguments: JSON.stringify({ task: longTask }) },
        },
      })
    );
    expect(html).toContain('data-testid="delegation-brief"');
    expect(html).toContain("line-clamp-3");
    expect(html).toContain("Show more");
    // The brief text sits in a bounded scroll region, so expanding it
    // scrolls internally instead of growing the shrink-0 header.
    expect(html).toContain("max-h-48");
    expect(html).toContain("overflow-y-auto");
  });

  it("survives malformed arguments without crashing", () => {
    const broken: ToolActivity = {
      id: "c2",
      name: "editor",
      state: "completed",
      args: { arguments: '{"task":"unclosed' },
      detail: "console.log(1)",
    };
    const html = renderToStaticMarkup(
      React.createElement(CodeTaskToolActivity, { activity: broken })
    );
    expect(html).toContain('data-testid="code-task-tool-activity"');
    expect(html).toContain("Editor"); // header falls back to the bare tool name
    expect(html).toContain('aria-expanded="true"');
  });
});

describe("SolveEquationToolActivity", () => {
  const solve = (
    state: ToolActivity["state"],
    detail?: string
  ): ToolActivity => ({
    id: "s1",
    name: "solve_equation",
    state,
    args: { arguments: '{"equation":"20 - (5*2 + 2*(2/3))"}' },
    detail,
  });

  it("starts open while running with a live evaluating note", () => {
    const html = renderToStaticMarkup(
      React.createElement(SolveEquationToolActivity, {
        activity: solve("running"),
      })
    );
    expect(html).toContain("solve-equation-detail-panel");
    expect(html).toContain("Evaluating");
    expect(html).toContain("Solve: 20 - (5*2 + 2*(2/3))");
  });

  it("renders open once completed, showing input and output", () => {
    const html = renderToStaticMarkup(
      React.createElement(SolveEquationToolActivity, {
        activity: solve("completed", "20 - (5*2 + 2*(2/3)) = 8.3333"),
      })
    );
    expect(html).toContain("solve-equation-detail-panel"); // open by default
    expect(html).toContain("= 8.3333");
    expect(html).toContain("Solve: 20 - (5*2 + 2*(2/3))");
    expect(html).toContain('aria-expanded="true"');
  });

  it("shows the expression as Input and the answer as Output when expanded", () => {
    const html = renderToStaticMarkup(
      React.createElement(SolveEquationDetail, {
        activity: solve("completed", "20 - (5*2 + 2*(2/3)) = 8.3333"),
        equation: "20 - (5*2 + 2*(2/3))",
      })
    );
    expect(html).toContain("Input");
    expect(html).toContain("20 - (5*2 + 2*(2/3))");
    expect(html).toContain("Output");
    expect(html).toContain("= 8.3333");
  });

  it("shows the real error text as the Output when the solve failed", () => {
    const html = renderToStaticMarkup(
      React.createElement(SolveEquationDetail, {
        activity: solve(
          "failed",
          "Could not evaluate '20 +': Unexpected part of the expression."
        ),
        equation: "20 +",
      })
    );
    // renderToStaticMarkup escapes apostrophes as &#x27;, so match around them.
    expect(html).toContain("Could not evaluate");
    expect(html).toContain("Unexpected part of the expression.");
    expect(html).toContain("text-red-600");
  });

  it("falls back to the summary when the result is no longer persisted", () => {
    const html = renderToStaticMarkup(
      React.createElement(SolveEquationDetail, {
        activity: { ...solve("completed"), summary: "Solved: 20 - 11.33." },
        equation: "",
      })
    );
    expect(html).toContain("Solved: 20 - 11.33.");
  });

  it("survives malformed arguments without crashing", () => {
    const broken: ToolActivity = {
      id: "s2",
      name: "solve_equation",
      state: "completed",
      args: { arguments: '{"equation":"unclosed' },
      detail: "20 - 11.33 = 8.67",
    };
    const html = renderToStaticMarkup(
      React.createElement(SolveEquationToolActivity, { activity: broken })
    );
    expect(html).toContain('data-testid="solve-equation-tool-activity"');
    expect(html).toContain("Solve");
    expect(html).toContain('aria-expanded="true"');
  });
});

describe("ToolActivityLine", () => {
  it("renders a compact single line with the one-liner text", () => {
    const html = renderToStaticMarkup(
      React.createElement(ToolActivityLine, {
        activity: activity("read_file", '{"file":"notes.txt"}'),
      })
    );
    expect(html).toContain("Read File notes.txt");
    expect(html).toContain('data-testid="tool-activity-line"');
    expect(html).not.toContain("<details");
    expect(html).not.toContain("Tool activity");
  });

  it("marks failed tools and flags running ones", () => {
    const failed = renderToStaticMarkup(
      React.createElement(ToolActivityLine, {
        activity: activity("create_file", '{"name":"dup.txt"}', "failed"),
      })
    );
    // A failure is a quiet cross in the settled tone, not a red row.
    expect(failed).toContain("text-muted-foreground");
    expect(failed).not.toContain("(failed)");
    expect(failed).not.toContain("text-red-600");
    const running = renderToStaticMarkup(
      React.createElement(ToolActivityLine, {
        activity: activity("create_file", '{"name":"dup.txt"}', "running"),
      })
    );
    expect(running).not.toContain("animate-spin");
    // The branded breath blob is the running indicator - never a dashed ring.
    expect(running).toContain('data-testid="working-animation"');
    expect(running).not.toContain("circle-dashed");
    const completed = renderToStaticMarkup(
      React.createElement(ToolActivityLine, {
        activity: activity("create_file", '{"name":"dup.txt"}', "completed"),
      })
    );
    expect(completed).not.toContain('data-testid="working-animation"');
  });

  it("gives a running tool the bright reply-text color instead of the muted resting tone", () => {
    const running = renderToStaticMarkup(
      React.createElement(ToolActivityLine, {
        activity: activity("create_file", '{"name":"dup.txt"}', "running"),
      })
    );
    expect(running).toContain("text-foreground");
    expect(running).not.toContain("text-muted-foreground");
    const completed = renderToStaticMarkup(
      React.createElement(ToolActivityLine, {
        activity: activity("create_file", '{"name":"dup.txt"}', "completed"),
      })
    );
    expect(completed).toContain("text-muted-foreground");
  });

  it("marks a failed step with a quiet cross instead of a red error", () => {
    const failed = renderToStaticMarkup(
      React.createElement(ToolActivityLine, {
        activity: {
          ...activity("run_command", '{"command":"npm test"}', "failed"),
          summary: "Command failed: npm test",
          detail: "Error: module not found\n    at main.js",
        },
      })
    );
    expect(failed).toContain("Run Command: npm test");
    // The outcome is the icon alone: no "(failed)", no reason, no red.
    expect(failed).not.toContain("(failed)");
    expect(failed).not.toContain("module not found");
    expect(failed).not.toContain('data-testid="tool-activity-failure-reason"');
    expect(failed).not.toContain("text-red-600");
    expect(failed).toContain("text-muted-foreground");
  });

  it("shows the full command while a command step runs, folded once it settles", () => {
    const command =
      '{"command":"python3 -c \\"from pathlib import Path; print(Path(1))\\""}';
    const running = renderToStaticMarkup(
      React.createElement(LiveActivityCard, {
        activities: [{ ...activity("run_command", command, "running"), id: "cmd-1" }],
        working: true,
      })
    );
    // Open while it runs, so the live command is readable without a tap.
    expect(running).toContain("Run Command: python3");
    expect(running).toContain("from pathlib import Path");

    const settled = renderToStaticMarkup(
      React.createElement(LiveActivityCard, {
        activities: [{ ...activity("run_command", command, "completed"), id: "cmd-1" }],
        working: false,
      })
    );
    // Once the result lands the step collapses to its one-liner.
    expect(settled).toContain("Run Command: python3");
    expect(settled).not.toContain("from pathlib import Path");
  });
});

describe("toolChipContainerClass", () => {
  it("gives a running tool a clearly visible card in both variants, not the near-invisible resting tone", () => {
    const running = activity("code_task", '{"task":"x"}', "running");
    const settled = activity("code_task", '{"task":"x"}', "completed");
    for (const variant of ["line", "panel"] as const) {
      const runningClass = toolChipContainerClass(running, variant);
      const settledClass = toolChipContainerClass(settled, variant);
      // The resting style keeps the original near-transparent dark-mode tone;
      // running must be visibly stronger so it does not blend into the page.
      expect(settledClass).toContain("dark:bg-white/[0.04]");
      expect(runningClass).toContain("dark:bg-white/[0.10]");
      expect(runningClass).not.toContain("dark:bg-white/[0.04]");
      expect(runningClass).toContain("border-foreground/[0.18]");
    }
  });

  it("keeps the line/panel-specific layout classes for each variant", () => {
    const running = activity("code_task", '{"task":"x"}', "running");
    expect(toolChipContainerClass(running, "line")).toContain(
      "items-center gap-1"
    );
    expect(toolChipContainerClass(running, "panel")).toContain("flex-col");
  });
});

describe("sub-agent progress log streaming", () => {
  it("renders every streamed progress line while a code task runs", () => {
    const running: ToolActivity = {
      id: "t1",
      name: "editor",
      state: "running",
      args: { arguments: '{"task":"Build the dashboard"}' },
      detail: "The specialist is running: npm test",
      progressLog: [
        "The coding specialist is taking over the task - reading the workspace on its own...",
        "The specialist is listing the workspace files...",
        "The specialist wrote src/dashboard.tsx...",
        "The specialist is running: npm test",
      ],
    };
    const html = renderToStaticMarkup(
      <CodeTaskToolActivity activity={running} />
    );
    expect(html).toContain("The specialist wrote src/dashboard.tsx...");
    expect(html).toContain("The coding specialist is taking over the task");
    expect(html).toContain("npm test");
    // The panel still shows the task it was handed.
    expect(html).toContain("Build the dashboard");
  });

  it("renders every streamed progress line while research runs", () => {
    const running: ToolActivity = {
      id: "t2",
      name: "research_web",
      state: "running",
      args: { arguments: '{"topic":"GLM pool congestion"}' },
      detail: "Writing the report...",
      progressLog: [
        "Surfing the web, far and wide...",
        'Searched the live web - found 3 new sources (e.g. "GLM status")',
        "Evidence gathered from 3 sources - writing the report...",
      ],
    };
    const html = renderToStaticMarkup(
      <ResearchToolActivity activity={running} />
    );
    expect(html).toContain("Surfing the web, far and wide...");
    expect(html).toContain("found 3 new sources");
    expect(html).toContain("Evidence gathered from 3 sources");
  });

  it("falls back to the single detail line when no log has streamed yet", () => {
    const running: ToolActivity = {
      id: "t3",
      name: "research_web",
      state: "running",
      args: { arguments: '{"topic":"q"}' },
      detail: "Surfing the web, far and wide...",
    };
    const html = renderToStaticMarkup(
      <ResearchToolActivity activity={running} />
    );
    expect(html).toContain("Surfing the web, far and wide...");
  });
});

describe("LiveActivityCard", () => {
  const step = (id: string, state: ToolActivity["state"]): ToolActivity => ({
    id,
    name: "read_file",
    state,
    args: { arguments: `{"file":"${id}.txt"}` },
  });

  it("shows only the current step in the stage, with earlier steps behind the collapsed history toggle", () => {
    const html = renderToStaticMarkup(
      React.createElement(LiveActivityCard, {
        activities: [step("t-1", "completed"), step("t-2", "running")],
        working: true,
      })
    );
    expect(html).toContain('data-testid="live-activity-card"');
    expect(html).toContain('data-testid="single-tool-stage"');
    expect(html).toContain('data-testid="tool-history-toggle"');
    expect(html).toContain("Working now");
    expect(html).toContain("2 steps");
    // The running call takes the stage; the settled one waits in history.
    expect(html).toContain("Read File t-2.txt");
    expect(html).not.toContain("Read File t-1.txt");
    // The tally counts every call made so far, the one on stage included.
    expect(html).toContain("2 files read");
  });

  it("keeps a long run to one visible step plus its history tally", () => {
    const activities = [
      step("t-1", "completed"),
      step("t-2", "completed"),
      step("t-3", "completed"),
      step("t-4", "completed"),
      step("t-5", "running"),
    ];
    const html = renderToStaticMarkup(
      React.createElement(LiveActivityCard, { activities, working: true })
    );
    expect(html).toContain("5 files read");
    expect(html).toContain("Read File t-5.txt");
    expect(html).not.toContain("Read File t-1.txt");
    expect(html).not.toContain("Read File t-4.txt");
    expect(html).toContain("5 steps");
  });

  it("counts failed steps in the stage label and the history tally", () => {
    const html = renderToStaticMarkup(
      React.createElement(LiveActivityCard, {
        activities: [step("t-1", "failed"), step("t-2", "completed")],
        working: false,
      })
    );
    expect(html).toContain("Finished with problems");
    expect(html).toContain("2 steps");
    expect(html).toContain("1 failed");
    // The final call stays in the stage; the failed one sits in history.
    expect(html).toContain("Read File t-2.txt");
  });

  it("names the current step while working, so progress is not just a spinner", () => {
    const html = renderToStaticMarkup(
      React.createElement(LiveActivityCard, {
        activities: [step("t-1", "completed"), step("t-2", "running")],
        working: true,
      })
    );
    expect(html).toContain("Working now");
    expect(html).toContain("Read File t-2.txt");
    expect(html).toContain('data-testid="working-animation"');
  });

  it("shows the history toggle from the first call on, tallying it while it runs", () => {
    const html = renderToStaticMarkup(
      React.createElement(LiveActivityCard, {
        activities: [step("t-1", "running")],
        working: true,
      })
    );
    expect(html).toContain('data-testid="tool-history-toggle"');
    expect(html).toContain("1 file read");
    expect(html).toContain("Read File t-1.txt");
  });

  it("keeps the history toggle for a finished one-call run, reading Worked for …", () => {
    const html = renderToStaticMarkup(
      React.createElement(LiveActivityCard, {
        activities: [step("t-1", "completed")],
        working: false,
        durationSec: 23,
      })
    );
    expect(html).toContain('data-testid="tool-history-toggle"');
    expect(html).toContain("Worked for 23 secs");
    expect(html).toContain("Read File t-1.txt");
  });

  it("reads Worked for … once finished, with the full tally counts behind it", () => {
    const html = renderToStaticMarkup(
      React.createElement(LiveActivityCard, {
        activities: [step("t-1", "completed"), step("t-2", "completed")],
        working: false,
        durationSec: 65,
      })
    );
    expect(html).toContain("Worked for 1 min and 5 secs");
    // The toggle label itself is the elapsed time; the expanded tally
    // (server-rendered here only as the toggle's label source) counts all.
    expect(html).toContain('data-testid="tool-history-toggle-label"');
  });
});

describe("formatWorkedFor", () => {
  it("formats elapsed seconds as mins and secs", async () => {
    const { formatWorkedFor } = await import("./toolActivityLine");
    expect(formatWorkedFor(0)).toBe("Worked for 0 secs");
    expect(formatWorkedFor(1)).toBe("Worked for 1 sec");
    expect(formatWorkedFor(23)).toBe("Worked for 23 secs");
    expect(formatWorkedFor(60)).toBe("Worked for 1 min");
    expect(formatWorkedFor(120)).toBe("Worked for 2 mins");
    expect(formatWorkedFor(65)).toBe("Worked for 1 min and 5 secs");
    expect(formatWorkedFor(61)).toBe("Worked for 1 min and 1 sec");
  });
});

describe("ToolRunGroup", () => {
  const run = (id: string, state: ToolActivity["state"]): ToolActivity => ({
    id,
    name: "read_file",
    state,
    args: { arguments: `{"file":"${id}.txt"}` },
  });

  it("opens a settled stretch of tool rows by default under one outcome headline", () => {
    const html = renderToStaticMarkup(
      React.createElement(ToolRunGroup, {
        activities: [run("t-1", "completed"), run("t-2", "completed")],
      })
    );
    expect(html).toContain('data-testid="tool-run-group"');
    expect(html).toContain("Finished · 2 steps");
    expect(html).not.toContain("Used 2 tools");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-testid="tool-run-group-detail"');
    expect(html).toContain("Read File t-1.txt");
    // A settled run carries no working animation at all.
    expect(html).not.toContain('data-testid="working-animation"');
  });

  it("starts open when one of the tools is still running so refreshes keep showing live progress", () => {
    const html = renderToStaticMarkup(
      React.createElement(ToolRunGroup, {
        activities: [run("t-1", "completed"), run("t-2", "running")],
      })
    );
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-testid="tool-run-group-detail"');
    expect(html).toContain("Read File t-2.txt");
    // The running group headline carries the branded blob, not a dashed ring.
    expect(html).toContain('data-testid="working-animation"');
  });

  it("uses the singular for a single step and surfaces failures in the summary", () => {
    const single = renderToStaticMarkup(
      React.createElement(ToolRunGroup, { activities: [run("t-1", "failed")] })
    );
    expect(single).toContain("1 step · 1 failed");
    expect(single).toContain("1 failed");
  });

  it("shows only recent steps plus pinned failures when a long run opens, not a 30-row wall", () => {
    const activities = Array.from({ length: 30 }, (_, index) =>
      run(
        `t-${index + 1}`,
        index === 0 ? "failed" : index === 29 ? "running" : "completed"
      )
    );
    const html = renderToStaticMarkup(
      React.createElement(ToolRunGroup, { activities })
    );
    expect(html).toContain('data-testid="tool-run-group-detail"');
    expect(html).toContain("Working now");
    // Failures are pinned first even though the failed step is the oldest.
    expect(html).toContain("Didn’t work");
    expect(html).toContain("Read File t-1.txt");
    // Only the five most recent steps are listed; the rest hide behind the toggle.
    expect(html).toContain("earlier step");
    expect(html).not.toContain("Read File t-10.txt");
    expect(html).toContain("Read File t-30.txt");
    // The shape of the run is summarized in one line.
    expect(html).toContain("30 files read");
    expect(html).toMatch(
      /tool-run-group-summary"[^>]*class="[^"]*whitespace-normal[^"]*break-words/
    );
    expect(html).not.toMatch(/tool-run-group-summary"[^>]*class="[^"]*truncate/);
  });

  it("summarizes a run into a headline, counts and categories", async () => {
    const { summarizeActivities } = await import("./toolActivityLine");
    const summary = summarizeActivities([
      run("t-1", "completed"),
      {
        ...run("t-2", "completed"),
        name: "write_file",
        args: { arguments: '{"path":"a.txt"}' },
      },
      {
        ...run("t-3", "failed"),
        name: "run_command",
        args: { arguments: '{"command":"npm test"}' },
      },
      run("t-4", "running"),
    ]);
    expect(summary.total).toBe(4);
    expect(summary.failed).toBe(1);
    expect(summary.running).toBe(1);
    expect(summary.current?.id).toBe("t-4");
    expect(summary.headline).toContain("Working now");
    expect(summary.categories).toContain("files read");
    expect(summary.categories).toContain("file written");
  });

  it("summarizes reasoning blocks without a count", async () => {
    const { summarizeActivities } = await import("./toolActivityLine");
    const summary = summarizeActivities([
      activity("thinking", "{}"),
      activity("thinking", "{}"),
    ]);
    expect(summary.categories).toBe("thinking");
    expect(summary.categories).not.toMatch(/\d+ thinks?/);
  });

  it("groups all subagent types as delegated times", async () => {
    const { summarizeActivities } = await import("./toolActivityLine");
    const summary = summarizeActivities([
      activity("run_vm_task", "{}"),
      activity("editor", "{}"),
      activity("code_task", "{}"),
      activity("research_web", "{}"),
      activity("thinker", "{}"),
    ]);
    expect(summary.categories).toBe("delegated 5 times");
  });

  it("counts only successful direct URL navigations as browsed pages", async () => {
    const { summarizeActivities } = await import("./toolActivityLine");
    const summary = summarizeActivities([
      activity("browse", '{"command":"open https://example.com"}'),
      activity("browse", '{"command":"open http://example.org/path"}'),
      activity("browse", '{"command":"open example.net/about"}'),
      activity("browse", '{"command":"open notes.md"}'),
      activity("browse", '{"command":"click 420 260"}'),
      activity("browse", '{"command":"wait 500"}'),
      activity("browse", '{"command":"screenshot"}'),
      activity("browse", '{"command":"open https://failed.example"}', "failed"),
    ]);
    expect(summary.categories).toBe("Browsed 3 pages");
  });

  it("keeps history summaries and finished tallies wrapping instead of clipping on narrow screens", () => {
    const html = renderToStaticMarkup(
      React.createElement(ToolHistoryToggle, {
        previous: [run("t-1", "completed")],
        tallyFrom: [
          run("t-1", "completed"),
          run("t-2", "completed"),
          run("t-3", "completed"),
          run("t-4", "completed"),
        ],
        done: true,
        durationSec: 61,
      })
    );
    expect(html).toMatch(/tool-history-toggle-label"[^>]*class="[^"]*whitespace-normal[^"]*break-words/);
  });

  it("omits browser actions from categories when none directly open a URL", async () => {
    const { summarizeActivities } = await import("./toolActivityLine");
    const summary = summarizeActivities([
      activity("browse", '{"command":"click 420 260"}'),
      activity("browse", '{"command":"wait 500"}'),
    ]);
    expect(summary.categories).toBe("");
  });
});

describe("panel detail fallbacks", () => {
  it("renders an element fallback without nesting a paragraph inside a paragraph", () => {
    const thinking: ToolActivity = {
      id: "th1",
      name: "thinking",
      state: "running",
      args: {},
    };
    const html = renderToStaticMarkup(
      React.createElement(ThinkingToolActivity, { activity: thinking })
    );
    expect(html).toContain("The model is thinking…");
    // While running, the working animation replaces the old dashed spinner.
    expect(html).toContain('data-testid="working-animation"');
    // No <p> directly inside another <p>; the lookahead keeps the svg's
    // <path> elements from counting as one.
    expect(html).not.toMatch(/<p(?![a-zA-Z])[^>]*>\s*<p(?![a-zA-Z])/);
  });

  it("keeps the muted paragraph wrapper for a text fallback", () => {
    const expired: ToolActivity = {
      id: "th2",
      name: "thinker",
      state: "completed",
      args: {},
      summary: "The analysis expired.",
    };
    const html = renderToStaticMarkup(
      React.createElement(ThinkerDetail, { activity: expired })
    );
    expect(html).toContain("The analysis expired.");
    expect(html).toContain("text-xs text-muted-foreground");
  });
});

describe("generate_image activity", () => {
  const IMAGE = "data:image/png;base64,iVBORw0KGgo=";
  const generation = (
    state: ToolActivity["state"],
    extra: Partial<ToolActivity> = {}
  ): ToolActivity => ({
    id: "g1",
    name: "generate_image",
    state,
    args: {
      arguments: '{"prompt":"a red fox in snow","aspect_ratio":"landscape"}',
    },
    ...extra,
  });

  it("labels the one-liner and counts it in run summaries", () => {
    expect(
      toolLineText(generation("completed", { image: IMAGE }))
    ).toBe("Generate Image");
    expect(isPanelToolActivity("generate_image")).toBe(true);
  });

  it("shows the prompt header and the generated picture, staying open once settled", () => {
    const html = renderToStaticMarkup(
      React.createElement(GeneratedImageToolActivity, {
        activity: generation("completed", { image: IMAGE }),
      })
    );
    expect(html).toContain("a red fox in snow");
    expect(html).toContain('data-testid="generated-image"');
    expect(html).toContain(IMAGE);
    // The image IS the result, so the panel does not hide behind a tap.
    expect(html).toContain('aria-expanded="true"');
  });

  it("streams a live note while the model is working", () => {
    const html = renderToStaticMarkup(
      React.createElement(GeneratedImageToolActivity, {
        activity: generation("running"),
      })
    );
    expect(html).toContain("Generating the image…");
    expect(html).not.toContain('data-testid="generated-image"');
  });

  it("shows the failure reason when the generation failed", () => {
    const html = renderToStaticMarkup(
      React.createElement(GeneratedImageDetail, {
        activity: generation("failed", {
          detail: "You have used all 3 of today's image generations.",
        }),
      })
    );
    expect(html).toContain("You have used all 3 of today");
    expect(html).toContain("image generations.");
    expect(html).not.toContain('data-testid="generated-image"');
  });

  it("says the picture is gone rather than opening an empty frame", () => {
    const html = renderToStaticMarkup(
      React.createElement(GeneratedImageDetail, {
        activity: generation("completed"),
      })
    );
    expect(html).toContain("no longer available");
  });
});

describe("sub-agent steps render as plain rows", () => {
  const specialist = (state: ToolActivity["state"]): ToolActivity => ({
    ...activity("write_file", '{"path":"src/a.js","content":"x"}', state),
    owner: "coding-specialist",
  });

  it("shows no badge, block or label around a specialist's steps", () => {
    const working = renderToStaticMarkup(
      React.createElement(LiveActivityCard, {
        activities: [specialist("running")],
        working: true,
      })
    );
    // Just the step's own line, like any of Nova's steps.
    expect(working).toContain("Write File src/a.js");
    expect(working).not.toContain('data-testid="owner-block"');
    expect(working).not.toContain('data-testid="tool-owner-badge"');
    expect(working).not.toContain("Coding specialist");
    expect(working).not.toContain("is working on it");

    const settled = renderToStaticMarkup(
      React.createElement(LiveActivityCard, {
        activities: [specialist("completed")],
        working: false,
      })
    );
    expect(settled).toContain("Write File src/a.js");
    expect(settled).not.toContain('data-testid="owner-block"');
    expect(settled).not.toContain('data-testid="tool-owner-badge"');
  });

  it("renders a mixed stretch in order without grouping", () => {
    const html = renderToStaticMarkup(
      React.createElement(ToolRunGroup, {
        activities: [
          activity("read_file", '{"file":"a.txt"}', "completed"),
          specialist("completed"),
          specialist("running"),
        ],
      })
    );
    expect(html).toContain("Read File a.txt");
    expect(html).toContain("Write File src/a.js");
    expect(html).not.toContain('data-testid="owner-block"');
    expect(html).not.toContain('data-testid="tool-owner-badge"');
  });

  it("labels the background preparer as a sub-agent, not Nova", () => {
    expect(toolLineText(activity("preparing_next_turn", "{}"))).toBe(
      "Preparer (sub-agent): Refresh Workspace Instructions"
    );
  });
});

describe("delegation panels", () => {
  const vmTask = (
    state: ToolActivity["state"],
    detail?: string
  ): ToolActivity => ({
    id: "vm1",
    name: "run_vm_task",
    state,
    args: { arguments: '{"task":"install the dependencies and run the build"}' },
    detail,
  });

  it("renders run_vm_task as a panel with a plain brief", () => {
    expect(isPanelToolActivity("run_vm_task")).toBe(true);
    const html = renderToStaticMarkup(
      React.createElement(VmTaskToolActivity, {
        activity: vmTask("running"),
      })
    );
    expect(html).toContain('data-testid="vm-task-tool-activity"');
    expect(html).toContain("vm-task-detail-panel");
    expect(html).toContain('data-testid="delegation-brief"');
    expect(html).not.toContain("Nova asked");
    expect(html).not.toContain("Sandbox");
    expect(html).toContain("install the dependencies and run the build");
    expect(html).toContain("The sandbox sub-agent is starting the task…");
    expect(html).not.toContain('data-testid="tool-owner-badge"');
  });

  it("shows the result with no label once it settles", () => {
    const html = renderToStaticMarkup(
      React.createElement(VmTaskToolActivity, {
        activity: vmTask("completed", "Dependencies installed; build passed."),
      })
    );
    expect(html).not.toContain("What Sandbox reported");
    expect(html).toContain("Dependencies installed; build passed.");
    expect(html).toContain('aria-expanded="true"');
  });

  it("shows the failure reason when Sandbox fails", () => {
    const html = renderToStaticMarkup(
      React.createElement(VmTaskToolActivity, {
        activity: vmTask("failed", "The sandbox VM did not start."),
      })
    );
    expect(html).toContain("The sandbox VM did not start.");
  });

  it("renders every specialist's panel with just its brief as plain text", () => {
    const cases: Array<[ToolActivity, string]> = [
      [
        activity(
          "editor",
          '{"task":"write a debounce helper"}',
          "completed"
        ),
        "write a debounce helper",
      ],
      [
        activity(
          "research_web",
          '{"topic":"solid-state batteries"}',
          "completed"
        ),
        "solid-state batteries",
      ],
      [
        activity(
          "thinker",
          '{"question":"should we add a cache?"}',
          "completed"
        ),
        "should we add a cache?",
      ],
      [
        activity(
          "run_vm_task",
          '{"task":"install the dependencies"}',
          "completed"
        ),
        "install the dependencies",
      ],
    ];
    for (const [item, brief] of cases) {
      const html = renderToStaticMarkup(
        React.createElement(ToolActivityPanel, { activity: item })
      );
      expect(html).toContain('data-testid="delegation-brief"');
      expect(html).toContain(brief);
      expect(html).not.toContain("Nova asked");
      expect(html).not.toContain('data-testid="tool-owner-badge"');
    }
  });
});
