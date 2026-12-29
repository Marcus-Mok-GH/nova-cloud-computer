import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Workspace from "./Workspace";
import {
  AGENT_MODE_MESSAGE_PREFIX,
  AI_UNAVAILABLE_PREFIX,
  LEGACY_AI_UNAVAILABLE_PREFIX,
  PLAN_APPROVAL_STATE_MESSAGE_PREFIX,
} from "@shared/const";

const state = vi.hoisted(() => ({
  computer: {
    data: undefined as unknown,
    isError: false,
    isLoading: false,
    refetch: vi.fn(),
  },
  agentVmStatus: {
    data: {
      configured: false,
      limits: {
        activeRunsPerWorkspace: 1,
        timeoutSeconds: 30,
        ttlMinutes: 20,
        network: "blocked",
      },
      allowance: {
        usedRuns: 0,
        maxRuns: 50,
        remainingRuns: 50,
        exhausted: false,
      },
      sandbox: { id: null, status: "unavailable" },
    },
    isError: false,
    isLoading: false,
  },
  gatewayStatus: {
    data: {
      configured: false,
      reachable: false,
      providerConfigured: false,
      provider: "hidden backend",
      model: "chat-medium-latest",
      allowance: {
        usedRequests: 0,
        maxRequests: 50,
        remainingRequests: 50,
        exhausted: false,
      },
    },
    isError: false,
    isLoading: false,
  },
  chatMessages: [] as Array<{
    id: number;
    role: "user" | "assistant";
    content: string;
  }>,
  chatMessagesIsLoading: false,
  agentRunStatus: { active: false as boolean },
  subscription: {
    data: {
      plan: "free" as "free" | "paid",
      proAccess: true,
      accessActive: true,
      disposableEmail: false,
    },
    isLoading: false,
    isError: false,
  },
  envVarRequests: [] as Array<{
    id: number;
    chatId: string | null;
    name: string;
    reason: string | null;
    createdAt: Date;
  }>,
  composioStatus: {
    data: {
      keyLength: 64,
      toolkits: {
        github: {
          configured: true,
          connected: false,
          status: "disconnected" as "active" | "disconnected",
          connectedAccountId: null as string | null,
        },
        gmail: {
          configured: true,
          connected: false,
          status: "disconnected" as "active" | "disconnected",
          connectedAccountId: null as string | null,
        },
      },
    },
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
  telegramStatus: {
    data: { configured: false, chatId: null as string | null },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
}));

const mutation = { mutate: vi.fn(), isPending: false };
const invalidate = vi.fn();

vi.mock("@/components/DashboardLayout", () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <main data-testid="workspace-shell">{children}</main>
  ),
}));
// useWorkspaceChat reads the signed-in user to scope its location cache;
// these render tests pin a fixed account instead of mocking trpc.auth.
vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: 1 }, loading: false, isAuthenticated: true, logout: vi.fn() }),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    workspace: {
      computer: { useQuery: () => state.computer },
      envVarRequests: {
        useQuery: () => ({ data: state.envVarRequests, isLoading: false }),
      },
      fulfillEnvVarRequest: { useMutation: () => mutation },
      cancelEnvVarRequest: { useMutation: () => mutation },
      dashboard: {
        useQuery: () => ({
          data: { projects: [], tasks: [] },
          isLoading: false,
        }),
      },
      modelSettings: { useQuery: () => ({ data: null }) },
      personalities: {
        useQuery: () => ({
          data: {
            personalities: [
              {
                id: "default",
                name: "Default",
                description: "Nova's own voice — balanced length, asks when unsure.",
                instructions: null,
                detail: null,
                collaboration: null,
                expertise: null,
                builtIn: true,
              },
            ],
            activePersonalityId: "default",
          },
          isLoading: false,
        }),
      },
      setActivePersonality: { useMutation: () => mutation },
      updateSettings: { useMutation: () => mutation },
    },
    agentVm: {
      status: { useQuery: () => state.agentVmStatus },
      list: { useQuery: () => ({ data: [] }) },
    },
    composio: { status: { useQuery: () => state.composioStatus } },
    telegram: { status: { useQuery: () => state.telegramStatus } },
    ai: {
      status: { useQuery: () => state.gatewayStatus },
      models: { useQuery: () => ({ data: [] }) },
    },
    folders: {
      create: { useMutation: () => mutation },
      update: { useMutation: () => mutation },
      delete: { useMutation: () => mutation },
    },
    files: {
      create: { useMutation: () => mutation },
      update: { useMutation: () => mutation },
      delete: { useMutation: () => mutation },
    },
    chats: {
      create: { useMutation: () => mutation },
      messages: {
        // A genuinely pending query has no data yet; an empty array is a
        // settled payload. Model that here so isLoading stays realistic.
        useQuery: () => ({
          data:
            state.chatMessagesIsLoading && state.chatMessages.length === 0
              ? undefined
              : state.chatMessages,
          isLoading: state.chatMessagesIsLoading,
        }),
      },
      runStatus: {
        useQuery: () => ({
          data: state.agentRunStatus,
          isLoading: false,
          refetch: vi.fn(),
        }),
      },
      send: { useMutation: () => mutation },
      stop: { useMutation: () => mutation },
      revert: { useMutation: () => mutation },
      models: {
        useQuery: () => ({
          data: {
            models: [
              {
                id: "nova-pro",
                label: "Nova Lite",
                description: "",
                tier: "free",
              },
            ],
            current: "nova-pro",
            plan: "free" as const,
          },
          isLoading: false,
        }),
      },
      setModel: { useMutation: () => mutation },
    },
    billing: {
      createCheckout: { useMutation: () => mutation },
      subscription: { useQuery: () => state.subscription },
    },
    auth: {
      onboarding: {
        useQuery: () => ({
          data: {
            completed: true,
            needsCountry: false,
            flowCompleted: true,
            firstJob: null,
            firstJobContext: null,
          },
        }),
      },
    },
    automations: { list: { useQuery: () => ({ data: [] }) } },
    useUtils: () => ({
      workspace: {
        computer: { invalidate },
        envVarRequests: { invalidate },
      },
      chats: { messages: { invalidate } },
      agentVm: { list: { invalidate } },
      ai: { status: { invalidate } },
    }),
  },
}));
vi.mock("wouter", () => ({ useLocation: () => ["/app", vi.fn()], useSearch: () => "" }));
// The prompt screen now reads translations for the captured-first-job starter
// and the getting-started checklist; echo keys so assertions stay stable.
vi.mock("@/contexts/LanguageContext", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string | number>) => {
      // The personality picker reads its aria-label from this context; give
      // that one key its real English label so the assertion below holds.
      if (key === "composer.personality.aria") return "Choose personality";
      let out = key;
      if (vars) {
        for (const [name, value] of Object.entries(vars)) {
          out = out.replace(`{{${name}}}`, String(value));
        }
      }
      return out;
    },
    locale: "en",
    setLanguage: vi.fn(),
  }),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

const renderWorkspace = () => renderToStaticMarkup(<Workspace />);

const renderChat = () => {
  globalThis.window = {
    location: { search: "?chatId=1" },
    localStorage: {
      getItem: () => null,
      setItem: vi.fn(),
    },
  } as unknown as Window & typeof globalThis;
  return renderWorkspace();
};

describe("Workspace rendered browser states", () => {
  beforeEach(() => {
    state.computer = {
      data: undefined,
      isError: false,
      isLoading: false,
      refetch: vi.fn(),
    };
    state.subscription = {
      data: { plan: "free", proAccess: true, accessActive: true, disposableEmail: false },
      isLoading: false,
      isError: false,
    };
    state.agentVmStatus = {
      data: {
        configured: false,
        limits: {
          activeRunsPerWorkspace: 1,
          timeoutSeconds: 30,
          ttlMinutes: 20,
          network: "blocked",
        },
        allowance: {
          usedRuns: 0,
          maxRuns: 50,
          remainingRuns: 50,
          exhausted: false,
        },
        sandbox: { id: null, status: "unavailable" },
      },
      isError: false,
      isLoading: false,
    };
    state.gatewayStatus = {
      data: {
        configured: false,
        reachable: false,
        providerConfigured: false,
        provider: "hidden backend",
        model: "chat-medium-latest",
        allowance: {
          usedRequests: 0,
          maxRequests: 50,
          remainingRequests: 50,
          exhausted: false,
        },
      },
      isError: false,
      isLoading: false,
    };
    state.chatMessages = [];
    state.chatMessagesIsLoading = false;
    state.agentRunStatus = { active: false };
    state.envVarRequests = [];
    state.composioStatus = {
      data: {
        keyLength: 64,
        toolkits: {
          github: {
            configured: true,
            connected: false,
            status: "disconnected" as "active" | "disconnected",
            connectedAccountId: null as string | null,
          },
          gmail: {
            configured: true,
            connected: false,
            status: "disconnected" as "active" | "disconnected",
            connectedAccountId: null as string | null,
          },
        },
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    };
    state.telegramStatus = {
      data: { configured: false, chatId: null },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    };
  });

  it("renders the home as the task prompt, not the workbench greeting", () => {
    state.computer = {
      data: { folders: [], files: [] },
      isError: false,
      isLoading: false,
      refetch: vi.fn(),
    };
    const markup = renderWorkspace();
    // The prompt screen: question, composer, previews, and the row controls.
    expect(markup).toContain("What do you");
    expect(markup).toContain("need done?");
    expect(markup).toContain("Describe a task to start a conversation...");
    expect(markup).toContain("Nova Lite");
    expect(markup).toContain(">Auto");
    // The dead "My Nova" label is now a working personality picker (Default).
    expect(markup).toContain('aria-label="Choose personality"');
    expect(markup).toContain("Default");
    expect(markup).not.toContain("My Nova");
    expect(markup).toContain('aria-label="Start a session"');
    expect(markup).toContain('aria-label="Attach images"');
    expect(markup).toContain('aria-label="Workspace settings"');
    expect(markup).toContain('class="nova-prompt-shell');
    // The retired overview copy is gone.
    expect(markup).not.toContain("What are we working on today?");
    expect(markup).not.toContain("Tools on hand");
    expect(markup).not.toContain("What do you want Nova to help with?");
    expect(markup).not.toContain("Create thread");
    expect(markup).not.toContain("Private workbench /");
  });

  it("shows approval controls only when the server marked a plan revision ready", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "create a landing page" },
      { id: 2, role: "assistant", content: "Here is the plan." },
      { id: 3, role: "assistant", content: `${AGENT_MODE_MESSAGE_PREFIX}plan` },
      {
        id: 4,
        role: "assistant",
        content: `${PLAN_APPROVAL_STATE_MESSAGE_PREFIX}${JSON.stringify({
          status: "ready",
          planId: "plan-test-123",
          revision: "a".repeat(64),
        })}`,
      },
    ];
    const readyMarkup = renderChat();
    expect(readyMarkup).toContain('data-testid="plan-approval-controls"');
    expect(readyMarkup).toContain("Approve plan");

    state.chatMessages = state.chatMessages.filter(
      message => !message.content.startsWith(PLAN_APPROVAL_STATE_MESSAGE_PREFIX)
    );
    const unmarkedMarkup = renderChat();
    expect(unmarkedMarkup).not.toContain('data-testid="plan-approval-controls"');
    globalThis.window = { location: { search: "" } } as unknown as Window & typeof globalThis;
  });

  it("keeps the session start button disabled until there is something to send", () => {
    state.computer = {
      data: { folders: [], files: [] },
      isError: false,
      isLoading: false,
      refetch: vi.fn(),
    };
    const markup = renderWorkspace();
    // The initial draft is empty and nothing is attached.
    expect(markup).toMatch(/type="submit" disabled/);
    expect(markup).not.toContain("Tools on hand");
    expect(markup).not.toContain("GitHub");
    expect(markup).not.toContain("Gmail");
    // The retired connectors panel stays gone; the getting-started
    // checklist's "Connect an app or service" item is expected here.
    expect(markup).not.toContain("Connect GitHub");
    expect(markup).not.toContain("Connect Gmail");
  });

  it("locks the composer and points to Pro once the 14-day free trial has ended", () => {
    state.computer = {
      data: { folders: [], files: [] },
      isError: false,
      isLoading: false,
      refetch: vi.fn(),
    };
    state.subscription = {
      data: { plan: "free", proAccess: false, accessActive: false, disposableEmail: false },
      isLoading: false,
      isError: false,
    };
    const markup = renderWorkspace();
    expect(markup).toContain("Your 14-day free trial has ended");
    expect(markup).toContain("Upgrade - $9.98/month");
    expect(markup).toMatch(/type="submit" disabled/);
  });

  it("shows the same trial lock above the chat composer, not just the task prompt", () => {
    state.subscription = {
      data: { plan: "free", proAccess: false, accessActive: false, disposableEmail: false },
      isLoading: false,
      isError: false,
    };
    const markup = renderChat();
    // Restore the location so later tests render the task prompt again.
    globalThis.window = { location: { search: "" } } as unknown as Window & typeof globalThis;
    expect(markup).toContain("Your 14-day free trial has ended");
    expect(markup).toContain("Upgrade - $9.98/month");
  });

  it("flags a throwaway mailbox and points to SSH connections on the task prompt", () => {
    state.computer = {
      data: { folders: [], files: [] },
      isError: false,
      isLoading: false,
      refetch: vi.fn(),
    };
    state.subscription = {
      data: {
        plan: "free",
        proAccess: false,
        accessActive: true,
        disposableEmail: true,
      },
      isLoading: false,
      isError: false,
    };
    const markup = renderWorkspace();
    expect(markup).toContain("data-testid=\"disposable-account-notice\"");
    expect(markup).toContain("This account uses a temporary email address");
    expect(markup).toContain("Open Connections");
    expect(markup).toContain("/app/settings?tab=connections");
  });

  it("shows the same throwaway flag above the chat composer", () => {
    state.subscription = {
      data: {
        plan: "free",
        proAccess: false,
        accessActive: true,
        disposableEmail: true,
      },
      isLoading: false,
      isError: false,
    };
    const markup = renderChat();
    globalThis.window = { location: { search: "" } } as unknown as Window & typeof globalThis;
    expect(markup).toContain("data-testid=\"disposable-account-notice\"");
    expect(markup).toContain("Connect your own machine over SSH");
  });

  it("renders loading, empty, and error states for the workspace summary", () => {
    state.computer = {
      data: undefined,
      isError: false,
      isLoading: true,
      refetch: vi.fn(),
    };
    expect(renderWorkspace()).toContain("need done?");

    state.computer = {
      data: { folders: [], files: [] },
      isError: false,
      isLoading: false,
      refetch: vi.fn(),
    };
    expect(renderWorkspace()).toContain("Describe a task to start a conversation...");

    state.computer = {
      data: undefined,
      isError: true,
      isLoading: false,
      refetch: vi.fn(),
    };
    expect(renderWorkspace()).toContain("Nova could not open your computer.");
  });

  it("renders the overview home without execution controls", () => {
    state.computer = {
      data: { folders: [], files: [] },
      isError: false,
      isLoading: false,
      refetch: vi.fn(),
    };
    state.agentVmStatus = {
      data: {
        configured: true,
        limits: {
          activeRunsPerWorkspace: 1,
          timeoutSeconds: 30,
          ttlMinutes: 20,
          network: "blocked",
        },
        allowance: {
          usedRuns: 7,
          maxRuns: 50,
          remainingRuns: 43,
          exhausted: false,
        },
        sandbox: { id: null, status: "unavailable" },
      },
      isError: false,
      isLoading: false,
    };
    state.gatewayStatus = {
      data: {
        configured: true,
        reachable: true,
        providerConfigured: true,
        provider: "hidden backend",
        model: "chat-medium-latest",
        allowance: {
          usedRequests: 12,
          maxRequests: 50,
          remainingRequests: 38,
          exhausted: false,
        },
      },
      isError: false,
      isLoading: false,
    };

    const markup = renderWorkspace();
    expect(markup).toContain("need done?");
    expect(markup).toContain("Describe a task to start a conversation...");
    expect(markup).not.toContain("Workspace folders");
    expect(markup).not.toContain("Tools on hand");
    expect(markup).not.toContain("Describe a safe workspace task");
    expect(markup).not.toContain("Ask internal service");
    expect(markup).not.toContain("Run in agent VM");
    expect(markup).not.toContain("provider-specific controls");
  });

  it("keeps the transcript on screen while an incremental poll is in flight", () => {
    // Mid-run, the cursor-advancing messages query can momentarily report
    // loading again. The rows already on screen must win over the loader.
    state.chatMessages = [
      { id: 1, role: "user", content: "still here please" },
      { id: 2, role: "assistant", content: "flicker-free transcript" },
    ];
    state.chatMessagesIsLoading = true;
    state.agentRunStatus = { active: true };
    const markup = renderChat();
    expect(markup).toContain("flicker-free transcript");
    expect(markup).not.toContain("Opening the thread");
  });

  it("shows the opening state only before the thread has any rows", () => {
    state.chatMessages = [];
    state.chatMessagesIsLoading = true;
    expect(renderChat()).toContain("Opening the thread");
  });

  it("renders an unavailable-AI persisted message as an explicit error without exposing backend internals", () => {
    state.chatMessages = [
      {
        id: 1,
        role: "assistant",
        content: `${AI_UNAVAILABLE_PREFIX}fetch failed to https://hidden-backend.invalid/v1/chat/completions: connection reset`,
      },
    ];
    const markup = renderChat();
    expect(markup).toContain('data-testid="assistant-error"');
    expect(markup).toContain("Nova is offline");
    expect(markup).toContain("could not");
    // The raw detail after the marker may name an internal service or
    // endpoint - it is never rendered.
    expect(markup).not.toContain("hidden-backend.invalid");
    expect(markup).not.toContain("internal service");
    expect(markup).not.toContain("connection reset");

    // Messages persisted under the legacy marker are sanitized the same way.
    state.chatMessages = [
      {
        id: 1,
        role: "assistant",
        content:
          `${LEGACY_AI_UNAVAILABLE_PREFIX}fetch failed to https://hidden-backend.invalid/v1/chat/completions: connection reset`,
      },
    ];
    const legacyMarkup = renderChat();
    expect(legacyMarkup).toContain('data-testid="assistant-error"');
    expect(legacyMarkup).not.toContain("hidden-backend.invalid");
    expect(legacyMarkup).not.toContain("internal service");

    // A plain assistant reply never matches the error marker.
    state.chatMessages = [
      { id: 1, role: "assistant", content: "That model is a fine choice" },
    ];
    const plainMarkup = renderChat();
    expect(plainMarkup).not.toContain('data-testid="assistant-error"');
    expect(plainMarkup).toContain("That model is a fine choice");
  });

  it("renders a normal persisted assistant message as a regular bubble with exactly one label", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Hi Nova" },
      { id: 2, role: "assistant", content: "Hello there" },
    ];
    const markup = renderChat();
    expect(markup).not.toContain('data-testid="assistant-error"');
    expect(markup).toContain("Hello there");
    expect((markup.match(/<p[^>]*>Nova<\/p>/g) || []).length).toBe(1);
  });

  it("offers a copy button for both the user's message and Nova's reply", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Hi Nova" },
      { id: 2, role: "assistant", content: "Hello there" },
    ];
    const markup = renderChat();
    // One copy control per rendered message, each carrying its own text.
    expect(markup.match(/aria-label="Copy message"/g) || []).toHaveLength(2);
    expect(markup).toContain("Hi Nova");
    expect(markup).toContain("Hello there");
  });

  it("offers a regenerate button only for Nova's reply, not the user's message", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Hi Nova" },
      { id: 2, role: "assistant", content: "Hello there" },
    ];
    const markup = renderChat();
    expect(
      markup.match(/aria-label="Regenerate from here"/g) || []
    ).toHaveLength(1);
  });

  it("does not offer a regenerate button for the sanitized unavailable-AI error", () => {
    state.chatMessages = [
      {
        id: 1,
        role: "assistant",
        content: `${AI_UNAVAILABLE_PREFIX}fetch failed to https://hidden-backend.invalid/v1/chat/completions: connection reset`,
      },
    ];
    const markup = renderChat();
    expect(markup).toContain('data-testid="assistant-error"');
    expect(
      markup.match(/aria-label="Regenerate from here"/g) || []
    ).toHaveLength(0);
  });

  it("does not offer a copy button for the sanitized unavailable-AI error", () => {
    state.chatMessages = [
      {
        id: 1,
        role: "assistant",
        content: `${AI_UNAVAILABLE_PREFIX}fetch failed to https://hidden-backend.invalid/v1/chat/completions: connection reset`,
      },
    ];
    const markup = renderChat();
    expect(markup).toContain('data-testid="assistant-error"');
    expect(markup.match(/aria-label="Copy message"/g) || []).toHaveLength(0);
  });

  it("shows exactly one label for two consecutive assistant messages", () => {
    state.chatMessages = [
      { id: 1, role: "assistant", content: "First reply" },
      { id: 2, role: "assistant", content: "Second reply" },
    ];
    const markup = renderChat();
    expect(markup).toContain("Second reply");
    expect((markup.match(/<p[^>]*>Nova<\/p>/g) || []).length).toBe(1);
  });

  it("does not render the typing indicator while idle", () => {
    state.chatMessages = [];
    const markup = renderChat();
    expect(markup).not.toContain('data-testid="typing-indicator"');
  });

  it("groups consecutive persisted tool runs under one open outcome headline", () => {
    const toolRow = (
      id: string,
      name: string,
      file: string,
      messageId: number
    ) => ({
      id: messageId,
      role: "assistant" as const,
      content: `__nova_tool_activity__:${JSON.stringify({ id, name, state: "completed", args: { arguments: JSON.stringify({ file }) } })}`,
    });
    state.chatMessages = [
      { id: 1, role: "user", content: "Tidy my files" },
      toolRow("tool-1", "read_file", "a.md", 2),
      toolRow("tool-2", "edit_file", "b.md", 3),
      { id: 4, role: "assistant", content: "Sorted both files." },
    ];
    const markup = renderChat();
    expect(markup).toContain('data-testid="tool-run-group"');
    expect(markup).toContain("Finished · 2 steps");
    expect(markup).not.toContain("Used 2 tools");
    // The group starts open, so its steps render rather than hiding behind a tap.
    expect(markup).toContain('data-testid="tool-run-group-detail"');
    expect(markup).toContain("Read File a.md");
    expect(markup).toContain("Sorted both files.");
  });

  it("renders the automatic-continuation turn as a resume divider, never as the user's bubble", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Build my site" },
      {
        id: 2,
        role: "user",
        content:
          "Continue the task in this conversation from where the previous segment left off. That segment ended before the work was finished (its execution time ran out or it hit a temporary service error); finish the remaining work and deliver the result.",
      },
      { id: 3, role: "assistant", content: "Continuing now." },
    ];
    const markup = renderChat();
    expect(markup).toContain('data-testid="continuation-divider"');
    expect(markup).toContain("Resuming automatically");
    // The system instruction itself never reaches the reader.
    expect(markup).not.toContain(
      "Continue the task in this conversation from where"
    );
    expect(markup).toContain("Continuing now.");
  });

  it("renders the newest reply's follow-up suggestions as tappable chips", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Build my site" },
      { id: 2, role: "assistant", content: "The site is built." },
      {
        id: 3,
        role: "assistant",
        content: `__nova_follow_ups__:${JSON.stringify([
          "Deploy the site",
          "Add a contact form",
        ])}`,
      },
    ];
    const markup = renderChat();
    expect(markup).toContain('data-testid="follow-up-suggestions"');
    expect(markup).toContain("Deploy the site");
    expect(markup).toContain("Add a contact form");
    // The internal ledger row itself is bookkeeping, never chat text.
    expect(markup).not.toContain("__nova_follow_ups__");
  });

  it("folds a reply's web sources into a citations collapsible under it", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "What is Nova?" },
      { id: 2, role: "assistant", content: "Nova is a workspace agent." },
      {
        id: 3,
        role: "assistant",
        // The row names reply 2, the answer it belongs to.
        content: `__nova_citations_v1__:${JSON.stringify({
          replyId: 2,
          citations: [
            { url: "https://nova.example/docs", title: "Nova docs" },
            { url: "https://exa.ai/blog", title: "Exa blog" },
          ],
        })}`,
      },
    ];
    const markup = renderChat();
    expect(markup).toContain('data-testid="message-citations"');
    // Two sources are counted, but the list stays folded: the answer still
    // reads as an answer until the reader asks for the evidence.
    expect(markup).toContain('aria-label="Citations (2 sources)"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain('data-testid="message-citations-list"');
    expect(markup).not.toContain("https://nova.example/docs");
    // The ledger row itself is bookkeeping, never chat text.
    expect(markup).not.toContain("__nova_citations_v1__");
  });

  it("shows no citations collapsible for a turn that cited nothing", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Hello" },
      { id: 2, role: "assistant", content: "Hi there." },
    ];
    const markup = renderChat();
    expect(markup).toContain("Hi there.");
    expect(markup).not.toContain('data-testid="message-citations"');
  });

  it("disables follow-up chips once the trial closes", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Build my site" },
      { id: 2, role: "assistant", content: "The site is built." },
      {
        id: 3,
        role: "assistant",
        content: `__nova_follow_ups__:${JSON.stringify([
          "Deploy the site",
          "Add a contact form",
        ])}`,
      },
    ];
    state.subscription = {
      data: { plan: "free", proAccess: false, accessActive: false, disposableEmail: false },
      isLoading: false,
      isError: false,
    };
    const markup = renderChat();
    // Restore the location so later tests render the task prompt again.
    globalThis.window = { location: { search: "" } } as unknown as Window & typeof globalThis;
    expect(markup).toContain("Your 14-day free trial has ended");
    expect(markup).toContain('data-testid="follow-up-suggestions"');
    // Every chip keeps its label (visible) but is non-interactive; matched
    // from inside the chips wrapper so the disabled:opacity class cannot
    // satisfy the assertion on its own.
    const chips = markup.slice(markup.indexOf('data-testid="follow-up-suggestions"'));
    expect(chips).toMatch(/<button type="button" disabled[="]/);
    expect(chips).toContain("Deploy the site");
  });

  it("renders follow-up chips when a tool run lands after the marker", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Build my site" },
      { id: 2, role: "assistant", content: "The site is built." },
      {
        id: 3,
        role: "assistant",
        content: `__nova_follow_ups__:${JSON.stringify(["Deploy the site"])}`,
      },
      {
        id: 4,
        role: "assistant",
        content: `__nova_tool_activity__:${JSON.stringify({
          id: "prep-1",
          name: "read_file",
          state: "completed",
          args: {},
        })}`,
      },
    ];
    const markup = renderChat();
    expect(markup).toContain('data-testid="follow-up-suggestions"');
    expect(markup).toContain("Deploy the site");
  });

  it("hides follow-up chips once the user has replied again", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Build my site" },
      { id: 2, role: "assistant", content: "The site is built." },
      {
        id: 3,
        role: "assistant",
        content: `__nova_follow_ups__:${JSON.stringify(["Deploy the site"])}`,
      },
      { id: 4, role: "user", content: "Actually, change the colors" },
    ];
    const markup = renderChat();
    expect(markup).not.toContain('data-testid="follow-up-suggestions"');
    expect(markup).not.toContain("Deploy the site");
  });

  it("does not re-show the previous turn's chips under a newer reply that offered none", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Build my site" },
      { id: 2, role: "assistant", content: "The site is built." },
      {
        id: 3,
        role: "assistant",
        content: `__nova_follow_ups__:${JSON.stringify(["Deploy the site"])}`,
      },
      { id: 4, role: "user", content: "Now tweak the header" },
      { id: 5, role: "assistant", content: "Header tweaked." },
    ];
    const markup = renderChat();
    expect(markup).not.toContain('data-testid="follow-up-suggestions"');
  });

  it("hides follow-up chips while a run is in flight", () => {
    // The ledger can already hold the reply + marker while the stream is
    // still closing; the chips must wait for the settled run.
    state.chatMessages = [
      { id: 1, role: "user", content: "Build my site" },
      { id: 2, role: "assistant", content: "The site is built." },
      {
        id: 3,
        role: "assistant",
        content: `__nova_follow_ups__:${JSON.stringify(["Deploy the site"])}`,
      },
    ];
    state.agentRunStatus = { active: true };
    const markup = renderChat();
    expect(markup).not.toContain("Deploy the site");
    expect(markup).not.toContain('data-testid="follow-up-suggestions"');
  });

  it("shows active work from the backend run ledger after a refresh", () => {
    state.chatMessages = [
      { id: 1, role: "user", content: "Handle this task" },
      {
        id: 2,
        role: "assistant",
        content:
          '__nova_tool_activity__:{"id":"tool-1","name":"read_file","state":"running","args":{}}',
      },
    ];
    state.agentRunStatus = { active: true };
    const markup = renderChat();
    expect(markup).not.toContain('data-testid="agent-working-status"');
    expect(markup).not.toContain("Nova is actively working");
    expect(markup).not.toContain('data-testid="typing-indicator"');
  });

  it("replaces the composer with a secure value request while the agent waits on one", () => {
    state.computer = {
      data: { folders: [], files: [], chats: [] },
      isError: false,
      isLoading: false,
      refetch: vi.fn(),
    };
    state.envVarRequests = [
      {
        id: 7,
        chatId: "1",
        name: "STRIPE_API_KEY",
        reason: "Paying for the domain",
        createdAt: new Date("2026-10-22T00:00:00Z"),
      },
    ];
    const markup = renderChat();
    // The message box is gone; the secure input for the named variable is in
    // its place, with the reason the agent gave.
    expect(markup).toContain('data-testid="env-var-request"');
    expect(markup).toContain("Value for STRIPE_API_KEY");
    expect(markup).toContain("Paying for the domain");
    expect(markup).toContain('type="password"');
    expect(markup).not.toContain("<textarea");
    expect(markup).not.toContain("Message Nova");
  });

  it("keeps the ordinary composer while no value request is pending", () => {
    state.computer = {
      data: { folders: [], files: [], chats: [] },
      isError: false,
      isLoading: false,
      refetch: vi.fn(),
    };
    const markup = renderChat();
    expect(markup).not.toContain('data-testid="env-var-request"');
    expect(markup).toContain("Message Nova");
  });
});
