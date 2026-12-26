import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import Admin, { AdminChatMessages, AdminUserContent } from "./Admin";

let authState: {
  loading: boolean;
  user: { id: number; role: "user" | "admin" } | null;
};
vi.stubGlobal("window", {
  localStorage: { getItem: () => null, setItem: () => {} },
  innerWidth: 1200,
  addEventListener: () => {},
});
vi.mock("@/_core/hooks/useAuth", () => ({ useAuth: () => authState }));
vi.mock("@/contexts/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn(), switchable: true }),
}));
vi.mock("./NotFound", () => ({ default: () => <div>404</div> }));
vi.mock("wouter", () => ({
  useLocation: () => ["/app/admin", vi.fn()],
  useSearch: () => "",
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    auth: {
      setUsername: {
        useMutation: () => ({ isPending: false, mutate: vi.fn() }),
      },
    },
    usage: {
      status: { useQuery: () => ({ data: undefined, isLoading: false }) },
    },
    useUtils: () => ({
      admin: {
        overview: { invalidate: vi.fn() },
        users: { invalidate: vi.fn() },
        userChats: { fetch: vi.fn(async () => ({ chats: [], total: 1 })) },
        userFiles: { fetch: vi.fn(async () => ({ files: [], total: 0, folders: [] })) },
        userChatMessages: { fetch: vi.fn(async () => ({ messages: [], total: 0 })) },
      },
    }),
    admin: {
      overview: {
        useQuery: () => ({
          data: {
            totals: {
              users: 1,
              admins: 1,
              chats: 1,
              messages: 3,
              projects: 0,
              tasks: 0,
              automations: 0,
              workspaces: 1,
              telegramLinked: 0,
              activeAgentRuns: 0,
            },
            recentUsers: [],
            recentAgentRuns: [],
          },
          isLoading: false,
        }),
      },
      users: {
        useQuery: () => ({
          data: [
            {
              id: 2,
              name: "U",
              email: "u@example.com",
              role: "user",
              bannedAt: null,
              createdAt: new Date(),
              lastSignedIn: new Date(),
            },
          ],
          isLoading: false,
        }),
      },
      setUserRole: { useMutation: () => ({ mutate: vi.fn() }) },
      setUserBanned: { useMutation: () => ({ mutate: vi.fn() }) },
      deleteUser: { useMutation: () => ({ mutate: vi.fn() }) },
      userChats: {
        useQuery: () => ({
          data: {
            total: 1,
            chats: [
              {
                id: "1",
                title: "Deploy check",
                createdAt: new Date("2026-09-27T10:00:00Z"),
                updatedAt: new Date("2026-09-27T11:00:00Z"),
                messageCount: 3,
                lastMessagePreview: "Done. Deployed to https://x.dev",
                lastMessageAt: new Date("2026-09-27T10:07:00Z"),
              },
            ],
          },
          isLoading: false,
          isFetching: false,
        }),
      },
      userChatMessages: {
        useQuery: () => ({
          data: {
            total: 4,
            messages: [
              { id: 1, role: "user", content: "Can you deploy my site?", createdAt: new Date("2026-09-27T10:00:00Z") },
              { id: 2, role: "assistant", content: "__nova_tool_activity__:" + JSON.stringify({ id: "t1", name: "deploy_website", state: "completed", args: { url: "https://x.dev" }, summary: "Deployed x.dev" }), createdAt: new Date("2026-09-27T10:05:00Z") },
              { id: 3, role: "assistant", content: '__nova_specialist_acceptance__:{"whatever":1}', createdAt: new Date("2026-09-27T10:06:00Z") },
              { id: 4, role: "assistant", content: "Done. **Deployed** to:\n- https://x.dev\n\n```js\nconsole.log(1)\n```", createdAt: new Date("2026-09-27T10:07:00Z") },
            ],
          },
          isLoading: false,
          isError: false,
        }),
      },
      userFiles: {
        useQuery: () => ({
          data: { total: 0, files: [], folders: [] },
          isLoading: false,
          isFetching: false,
        }),
      },
      userFileContent: {
        useQuery: () => ({ data: undefined, isLoading: false }),
      },
    },
  },
}));

describe("Admin chat log readability smoke", () => {
  it("renders bubbles, markdown, tool chips, and hides internal rows", () => {
    authState = { loading: false, user: { id: 1, role: "admin" } };
    const markup = renderToStaticMarkup(<AdminUserContent userId={2} />);
    // Tabbed inspector: counts and search are visible up front; message
    // bodies render once a chat is expanded (bubble/tool assertions live in
    // the expanded-state test below via the same AdminMessageBubble path).
    expect(markup).toContain("Chats");
    expect(markup).toContain("(1)");
    expect(markup).toContain("Files");
    expect(markup).toContain("Search chats by title or message text");
    expect(markup).toContain("Deploy check");
    expect(markup).toContain("3 messages"); // server count excludes internal rows from preview
    expect(markup).toContain("Showing"); // pagination footer
    expect(markup).not.toContain("__nova_specialist_acceptance__"); // internal row hidden
    expect(markup).not.toContain("deploy_website"); // no raw tool JSON blob
  });
});

describe("Admin expanded chat log", () => {
  it("renders markdown and tool chips, hides internal rows, and reads top-to-bottom", () => {
    authState = { loading: false, user: { id: 1, role: "admin" } };
    const markup = renderToStaticMarkup(<AdminChatMessages userId={2} chatId="1" />);
    expect(markup).toContain("Can you deploy my site?");
    expect(markup).toContain("Deployed");
    expect(markup).toMatch(/<strong[^>]*>Deployed<\/strong>/); // markdown bold renders
    expect(markup).toContain(">console<"); // code block renders (syntax-highlighted tokens)
    expect(markup).toContain("Copy"); // per-message copy action
    expect(markup).not.toContain("__nova_specialist_acceptance__");
    expect(markup).not.toContain('"args"'); // no raw tool JSON blob
    // Oldest message renders before the newest reply.
    expect(markup.indexOf("Can you deploy")).toBeLessThan(markup.indexOf("Done."));
  });
});
