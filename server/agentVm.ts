import {
  createAgentVmRunForUser,
  createWorkspaceFileForUser,
  getWorkspaceComputer,
  getStoredWorkspaceSandboxId,
  listAgentVmRunsForUser,
  updateAgentVmRunForUser,
  updateWorkspacePersistentSandbox,
} from "./db";
import {
  buildE2BWorkspaceBundle,
  getE2BClient,
  isE2BConfigured,
  pauseE2BSandbox,
  runE2BTaskInPersistentSandbox,
  ensurePersistentSandbox,
  getE2BSandboxStatus,
  withE2BWorkspaceLock,
} from "./e2b";
import { persistE2BWorkspace, restoreWorkspaceToE2B } from "./workspace/workspaceSync";
import { pauseAgentSandbox } from "./sandboxWorkspace";
import { hasOpenTerminalSession } from "./sandboxLiveness";
import { assertHostedVmAllowed } from "./disposableAccount";

const ERROR_LIMIT = 1000;

function safeError(error: unknown) {
  const value =
    error instanceof Error
      ? error.message
      : "Nova could not complete that agent VM run.";
  return value
    .replace(/E2B_API_KEY\s*=\s*\S+/gi, "[private credential]")
    .slice(0, ERROR_LIMIT);
}
export async function getAgentVmStatus(ownerId: number) {
  const client = getE2BClient();
  let sandbox: {
    id: string | null;
    status: "active" | "sleeping" | "unavailable" | "not_configured";
  } = { id: null, status: "not_configured" };
  if (client) {
    const stored = await getStoredWorkspaceSandboxId(ownerId);
    if (stored?.persistentSandboxId) {
      sandbox = {
        id: stored.persistentSandboxId,
        status: await getE2BSandboxStatus(client, stored.persistentSandboxId),
      };
    } else {
      sandbox = { id: null, status: "unavailable" };
    }
  }
  return {
    configured: isE2BConfigured(),
    provider: "e2b" as const,
    policy: "persistent_workspace" as const,
    limits: { timeoutSeconds: 240, network: "allowed" as const },
    allowance: { usedRuns: 0, maxRuns: 0, remainingRuns: 0, exhausted: false },
    persistence: "s3_e2b_bidirectional" as const,
    sandbox,
  };
}

export async function listAgentVmRuns(ownerId: number) {
  return listAgentVmRunsForUser(ownerId);
}

export async function startAgentVmRun(
  ownerId: number,
  input: { task: string; code?: string; chatId?: string | null },
  options: { skipRestore?: boolean; pauseWhenDone?: boolean } = {}
) {
  await assertHostedVmAllowed(ownerId);
  const client = getE2BClient();
  if (!client) {
    return {
      configured: false as const,
      run: null,
      message:
        "The workspace sandbox is not connected yet. An administrator must finish setting it up before Nova can start agent VM tasks.",
    };
  }
  const computer = await getWorkspaceComputer(ownerId);
  const run = await createAgentVmRunForUser(ownerId, { task: input.task, chatId: input.chatId });
  try {
    return await withE2BWorkspaceLock(
      ownerId,
      computer.workspace.id,
      async () => {
        // Workspace files stored in Neon Postgres are restored into the persistent
        // E2B workspace before the task runs.
        const sandbox = await ensurePersistentSandbox(
          client,
          computer.workspace.id,
          ownerId,
          computer.workspace.persistentSandboxId
        );
        // Workspace files stored in Neon Postgres are restored into the
        // persistent E2B workspace before the task runs - unless the calling
        // agent run already woke the sandbox and synced it this run (the
        // restore wipes the workspace dir, which would lose files bash
        // created earlier in the same run).
        if (!options.skipRestore)
          await restoreWorkspaceToE2B(ownerId, sandbox);
        const syncedComputer = await getWorkspaceComputer(ownerId);

        const result = await runE2BTaskInPersistentSandbox(client, {
          workspaceId: syncedComputer.workspace.id,
          ownerId,
          sandboxId: syncedComputer.workspace.persistentSandboxId,
          task: input.task,
          code: input.code,
          files: syncedComputer.files,
          folders: syncedComputer.folders,
        });

        // Anything the agent created or changed in E2B is imported back into Neon
        // Postgres before the run is considered complete.
        const completedSandbox = await client.connect(result.sandboxId);
        const importedFileCount = await persistE2BWorkspace(
          ownerId,
          completedSandbox
        );
        // A standalone run (the VM panel, not a tool call inside an agent run)
        // is over: pause the machine so it is not billed while idle. Done
        // directly rather than through pauseAgentSandbox because we already
        // hold the workspace lifecycle lock, which is not reentrant - so the
        // live-terminal guard is applied here instead.
        if (options.pauseWhenDone && !hasOpenTerminalSession(ownerId))
          await pauseE2BSandbox(completedSandbox);

        await updateWorkspacePersistentSandbox(
          syncedComputer.workspace.id,
          result.sandboxId
        );
        const artifact = await createWorkspaceFileForUser(ownerId, {
          name: `nova-run-${run.id}.txt`,
          content: `Task: ${input.task}\n\n${result.output}\n`,
          mimeType: "text/plain",
        });
        const completed = await updateAgentVmRunForUser(ownerId, run.id, {
          status: "succeeded",
          resultSummary: result.output,
          artifactFileId: artifact?.id ?? null,
          sandboxId: result.sandboxId,
          completedAt: new Date(),
        });
        const output = result.output?.trim();
        const outputExcerpt = output
          ? `\n\nTask output:\n${output.slice(0, 2000)}${output.length > 2000 ? "\n…(truncated)" : ""}`
          : "\n\nTask output: (nothing was printed - use print() in the code to report results.)";
        // Tell the model the exact mounted paths of workspace files so it can
        // open/exec them on the first try instead of probing the filesystem.
        const bundle = buildE2BWorkspaceBundle(
          syncedComputer.files,
          syncedComputer.folders
        );
        const filePaths = bundle.uploads
          .map(upload => upload.remotePath)
          .slice(0, 15);
        const filesExcerpt =
          filePaths.length > 0
            ? `\n\nWorkspace files at: ${filePaths.join("; ")}${result.uploadedFileCount > filePaths.length ? "; …" : ""}`
            : "";
        return {
          configured: true as const,
          run: completed,
          message: `The sandbox completed the task using ${result.uploadedFileCount} workspace file${result.uploadedFileCount === 1 ? "" : "s"} and synchronized ${importedFileCount} file${importedFileCount === 1 ? "" : "s"} back to Nova storage.${filesExcerpt}${outputExcerpt}`,
        };
      }
    );
  } catch (error) {
    const failed = await updateAgentVmRunForUser(ownerId, run.id, {
      status: "failed",
      errorMessage: safeError(error),
      completedAt: new Date(),
    });
    // A standalone run that failed is still over - pause the machine so it is
    // not billed while idle. Best-effort: a lookup or connect failure must
    // never replace the run's own failure result.
    if (options.pauseWhenDone) {
      try {
        const stored = await getStoredWorkspaceSandboxId(ownerId);
        if (stored?.persistentSandboxId) {
          const sandbox = await client.connect(stored.persistentSandboxId);
          await pauseAgentSandbox(ownerId, computer.workspace.id, sandbox);
        }
      } catch {
        // The run already reported its failure; the pause is pure cost saving.
      }
    }
    return {
      configured: true as const,
      run: failed,
      // The stored errorMessage keeps the detail for operators; the message
      // shown to the user stays a fixed, generic line with no backend
      // service or endpoint names.
      message: "Nova could not complete that agent VM run. Please try again later.",
    };
  }
}

export async function cancelAgentVmRun(ownerId: number, runId: number) {
  return undefined;
}
