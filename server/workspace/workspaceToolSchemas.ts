import type { GatewayToolDefinition } from "../aiGateway";
import { GITHUB_OPERATIONS } from "../composio";

/**
 * The tool schemas advertised to the model on every workspace-agent run.
 * Pure data: keeping it out of the agent module makes a prompt or schema
 * edit a single-file read instead of a scroll through the run loop.
 */
export const WORKSPACE_TOOLS: GatewayToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "end_turn",
      description:
        "End your turn and deliver the final reply. This is the ONLY way your turn ends: writing text without calling a tool does NOT finish the run. When everything the user asked for is complete, call end_turn with your complete final reply to the user in the 'reply' argument - the reply must disclose any step that failed during the run and was not recovered from, with its actual error text. Do not mention failures you recovered from. Mid-run notes to the user go through send_progress_update instead, and plain text answers keep the run going.",
      parameters: {
        type: "object",
        properties: {
          reply: {
            type: "string",
            description: "Your complete final reply to the user.",
          },
        },
        required: ["reply"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "follow_up",
      description:
        "Propose up to three suggested follow-ups the user can tap to keep the work moving. Call it once when your work is done - in the final round, before or with end_turn - whenever the finished task naturally opens onto concrete next steps. Each entry is a short, specific action phrased as a request the user would send next (e.g. 'Deploy the site to Netlify', 'Add a contact form'), because tapping one sends it as the user's next message. The suggestions appear as buttons under your final reply, so only propose things you can actually do next, keep them short, and never use them to ask a clarifying question, restate what you just did, or replace the end_turn reply. Three is the maximum - one or two is fine, and if nothing genuinely follows, skip this tool entirely. Calling it does not end the turn; finish normally with end_turn.",
      parameters: {
        type: "object",
        properties: {
          follow_ups: {
            type: "array",
            items: { type: "string" },
            description:
              "One to three short follow-up actions, each written as a request the user would send next.",
          },
        },
        required: ["follow_ups"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "report_goal",
      description:
        'Report the outcome of the goal this conversation is chasing (only available while a goal is active). Call it exactly once, when the chase truly ends: outcome "met" with the evidence you verified, or outcome "blocked" with what you need from the user. Until you call it, ending your turn does NOT end the chase - the run continues toward the goal automatically - so call it as soon as either is true, and never to hand back a plan or an unverified claim.',
      parameters: {
        type: "object",
        properties: {
          outcome: {
            type: "string",
            enum: ["met", "blocked"],
            description:
              '"met" when the objective is genuinely achieved, "blocked" when it cannot be advanced without the user.',
          },
          detail: {
            type: "string",
            description:
              'For "met": the evidence you checked - the measurement, the file, the command output. For "blocked": exactly what you need from the user.',
          },
        },
        required: ["outcome", "detail"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "request_purchase",
      description:
        "Request a purchase from your agent wallet (personal agents only). The amount is NOT charged by this call: it records a request that only the user can confirm, in Nova's Agents page. Use it for anything that costs wallet funds; an amount over the remaining budget is rejected immediately. After calling it, tell the user the purchase is waiting for their approval, then end your turn.",
      parameters: {
        type: "object",
        properties: {
          item: {
            type: "string",
            description: 'What is being bought, e.g. "domain name for the launch site".',
          },
          amount_dollars: {
            type: "number",
            description: "Cost in dollars, e.g. 2.50.",
          },
          note: {
            type: "string",
            description: "Optional context for the user reviewing the request.",
          },
        },
        required: ["item", "amount_dollars"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_agent_email",
      description:
        "Send an email from your own address (personal agents only). Recipients are a teammate's address, any email address, or 'user' for the workspace owner. The mail is NOT sent by this call: it records a request that only the user can confirm, in Nova's Agents page. After calling it, tell the user the email is waiting for their approval, then end your turn.",
      parameters: {
        type: "object",
        properties: {
          to: {
            type: "string",
            description:
              "Recipient: a teammate's email address, any email address, or 'user' for the workspace owner.",
          },
          subject: { type: "string", description: "Email subject." },
          body: { type: "string", description: "Email body text." },
        },
        required: ["to", "subject", "body"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_workspace",
      description:
        "List the current folders and files in the user's private workspace, with their ids and locations.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "create_file",
      description:
        "Create a new file in the user's private workspace with the given name and content.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "File name including its extension, e.g. notes.txt",
          },
          content: {
            type: "string",
            description: "Full text content to store in the file.",
          },
          folder: {
            type: "string",
            description:
              "Optional existing folder name or id to place the file in. Omit for the workspace root.",
          },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the full text content of an existing workspace file.",
      parameters: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description:
              'File name, id, or workspace path (e.g. "folder-name/index.html") to read.',
          },
        },
        required: ["file"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "preview_file",
      description:
        "Show a workspace file to the user in a preview panel. Use this when presenting or asking the user to review a file. Supports text and image files; this tool is read-only.",
      parameters: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description: 'File name, id, or workspace path (e.g. "folder-name/index.html").',
          },
        },
        required: ["file"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace the entire content of an existing workspace file. Read the file first when unsure about its current content.",
      parameters: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description:
              'File name, id, or workspace path (e.g. "folder-name/index.html") to edit.',
          },
          content: {
            type: "string",
            description: "The new full content for the file.",
          },
        },
        required: ["file", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_plan",
      description:
        "Create this conversation's plan document (PLAN_<chat id>.md in the workspace root). Only available during a planning-only turn (an /ultraplan turn or an auto-entered planning turn after start_planning). Writes the complete plan once; use edit_plan to revise it later, and read_file to read it back.",
      parameters: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "The complete Markdown content of the plan.",
          },
        },
        required: ["content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_plan",
      description:
        "Replace the entire content of this conversation's plan document (PLAN_<chat id>.md). Only available during a planning-only turn (an /ultraplan turn or an auto-entered planning turn after start_planning). Read it with read_file first when unsure about its current content.",
      parameters: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "The new full content for the plan.",
          },
        },
        required: ["content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "start_planning",
      description:
        "Chat mode only. Call this when the user asks you to DO something - create, edit, move, rename, or delete files or folders, build or scaffold a project or site, run code or commands, deploy or delete a website, send a message, or any other change to their workspace or outside services. It records the task to carry out and switches this conversation into planning mode, where the task is researched and a plan is drafted for the user's approval before anything changes. Do not attempt the action yourself and do not use this for a pure question or research request - answer those directly with end_turn.",
      parameters: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description:
              "The concrete action the user asked for, stated plainly and completely (include any names, paths, and details they gave).",
          },
        },
        required: ["task"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "start_build",
      description:
        "Chat mode only. Call this when the user's request is small, unambiguous and low risk - one file, one command, a rename, a quick fix. It records the task to carry out and switches this conversation into build mode so you can do it immediately with the full toolkit. Use start_planning instead for anything bigger, multi-step, hard to reverse, or touching deploys, messages, money or outside accounts.",
      parameters: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description:
              "The concrete action the user asked for, stated plainly and completely (include any names, paths, and details they gave).",
          },
        },
        required: ["task"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "rename_file",
      description: "Rename an existing workspace file.",
      parameters: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description:
              'File name, id, or workspace path (e.g. "folder-name/index.html") to rename.',
          },
          new_name: {
            type: "string",
            description: "The new file name, including its extension.",
          },
        },
        required: ["file", "new_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "move_file",
      description: "Move an existing workspace file into a folder.",
      parameters: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description:
              'File name, id, or workspace path (e.g. "folder-name/index.html") to move.',
          },
          folder: {
            type: "string",
            description: "Target folder name or id.",
          },
        },
        required: ["file", "folder"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a file from the user's private workspace.",
      parameters: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description:
              'File name, id, or workspace path (e.g. "folder-name/index.html") to delete.',
          },
        },
        required: ["file"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_folder",
      description: "Create a new folder in the user's private workspace.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Folder name." },
          parent: {
            type: "string",
            description:
              "Optional existing parent folder name or id. Omit for the workspace root.",
          },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "rename_folder",
      description: "Rename an existing workspace folder.",
      parameters: {
        type: "object",
        properties: {
          folder: {
            type: "string",
            description: "Folder name or id to rename.",
          },
          new_name: { type: "string", description: "The new folder name." },
        },
        required: ["folder", "new_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "move_folder",
      description: "Move an existing workspace folder into another folder.",
      parameters: {
        type: "object",
        properties: {
          folder: { type: "string", description: "Folder name or id to move." },
          parent: {
            type: "string",
            description: "Target parent folder name or id.",
          },
        },
        required: ["folder", "parent"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_folder",
      description:
        "Delete a folder and everything inside it from the user's private workspace.",
      parameters: {
        type: "object",
        properties: {
          folder: {
            type: "string",
            description: "Folder name or id to delete.",
          },
        },
        required: ["folder"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_telegram_message",
      description:
        "Send a text message to the user's linked Telegram chat. Requires Telegram to be connected.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "Message text to send." },
        },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "present_file",
      description:
        "Present a workspace file to the user over Telegram so they can view or download it: images are shown inline for viewing, other files arrive as a downloadable document. Use it proactively whenever it helps - any time you create or meaningfully update a file worth showing, not only when the user explicitly asked for that file - since over Telegram they cannot browse the workspace themselves. Only available on Telegram requests. Requires Telegram to be connected.",
      parameters: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description: "Name or id of the workspace file to present.",
          },
          caption: {
            type: "string",
            description: "Optional one-line note to show alongside the file.",
          },
        },
        required: ["file"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_communication_style",
      description:
        "Save the user's preferred communication style so every future reply follows it, across all chats and sessions. Use it whenever the user states or changes how they want you to communicate - e.g. 'keep replies short', 'be structured with headings', 'more conversational', 'always reply in French'. Distill their words into a concise style description (one or two sentences). Also call it with an empty style to clear the preference.",
      parameters: {
        type: "object",
        properties: {
          style: {
            type: "string",
            description:
              "Concise description of how the user wants you to communicate, e.g. 'Short, direct replies. No filler.' - or an empty string to clear the saved style.",
          },
        },
        required: ["style"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_personalisation",
      description:
        "Save or update the user's personalisation profile and the structured preferences that tune how Nova works with them. Use it during a personalisation session, and whenever the user states a lasting preference about how you should work, communicate or collaborate. Only pass the fields you are changing - pass an empty string to clear a text field.",
      parameters: {
        type: "object",
        properties: {
          enabled: {
            type: "boolean",
            description: "Turn personalisation mode on or off for this workspace.",
          },
          profile: {
            type: "string",
            description:
              "A concise profile of the user distilled from what they tell you - their role, goals, recurring work and what matters to them. A few sentences at most.",
          },
          tone: {
            type: "string",
            description:
              "Preferred tone, e.g. 'warm and encouraging' or 'direct and no-nonsense'.",
          },
          detail: {
            type: "string",
            enum: ["brief", "balanced", "detailed"],
            description: "How much detail the user prefers in your replies.",
          },
          proactiveness: {
            type: "string",
            enum: ["ask_first", "act_and_tell", "autonomous"],
            description:
              "How much Nova should do on its own before checking in: ask_first, act_and_tell, or autonomous.",
          },
          expertise: {
            type: "string",
            enum: ["new", "some", "expert"],
            description:
              "The user's familiarity with these tools, which sets how much you explain: new, some, or expert.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_env_var",
      description:
        "Add or update one of the workspace's environment variables (API keys, tokens, config) that deploy_website attaches by name. Two modes: pass 'value' when you already know it (non-secret config); OMIT 'value' when the value is a secret only the user can supply - then the user's chat input is replaced with a secure value request and they enter it there. Never invent, guess, or echo a secret value, never ask the user to paste one into the chat, and once a value is saved you can never read it back - reference the NAME only.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "Environment variable name, e.g. STRIPE_API_KEY - letters, digits and underscores.",
          },
          value: {
            type: "string",
            description:
              "The value, when you know it. OMIT it for secrets the user must enter themselves - that raises a secure request in their chat input.",
          },
          reason: {
            type: "string",
            description:
              "Why the variable is needed - shown to the user with the secure request so they know what they are approving.",
          },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_progress_update",
      description:
        "Send the user a brief mid-task progress note over Telegram (opening ETA, revised ETA, interim status, or a blocker notice). Use this while working on a request; use send_telegram_message when sending a message is itself the task. Requires Telegram to be connected.",
      parameters: {
        type: "object",
        properties: {
          text: {
            type: "string",
            description:
              'The progress note, e.g. "I\'ll get this done within about 1-2 minutes."',
          },
        },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "deploy_website",
      description:
        "Publish a chosen directory of the workspace as a live website on Netlify's free static hosting - always on, with SSL. The directory's contents become the site (its folder structure is kept relative to it) and its index.html is the entry page. You MUST deliberately choose which directory to deploy: the project or build-output folder that holds the site, not unrelated workspace files - pass '/' only when the site genuinely lives at the workspace root. You must also deliberately choose the deployment target: pass an existing deployment ID (e.g. 'd-01') to publish to that deployment - its URL never changes while the content updates - or omit it to create a brand-new deployment with its own ID and URL. Every deploy must also carry a short description of the deployment's purpose. NEVER overwrite one deployment's content by deploying a different project to it: iterate a site by its ID, and give a separate project its own new deployment. When the site needs environment variables (API keys and so on), attach them by NAME with environment_variables - the names available are listed in the system prompt, you only ever pass names, never values. Anything static hosting serves publishes as-is: plain HTML/CSS/JS sites, React apps, statically exported Next.js projects, single-page apps, portfolios, and so on. A deploy can take up to a minute.",
      parameters: {
        type: "object",
        properties: {
          directory: {
            type: "string",
            description:
              "Workspace-relative directory to publish, e.g. 'my-react-app' or 'my-next-app/out'. Pass '/' for the workspace root. Its index.html becomes the entry page.",
          },
          deployment: {
            type: "string",
            description:
              "The ID of the existing deployment to publish to, e.g. 'd-01' (find the workspace's deployments with their IDs in the system prompt). Its URL stays the same. Omit to create a new deployment - never guess an ID.",
          },
          description: {
            type: "string",
            description:
              "A short description of what this deployment is, e.g. 'portfolio site' or 'bakery landing page'. Required on EVERY deploy_website call - it names the deployment's purpose and is kept in the workspace's deployment registry across chats. On a redeploy, pass the deployment's current description (or a corrected one when the purpose changed).",
          },
          environment_variables: {
            type: "array",
            items: { type: "string" },
            description:
              "Environment variable NAMES (never values - you only pass names; the server looks the values up from the user's saved environment variables) to attach to this deployment, e.g. ['STRIPE_API_KEY']. The available names are listed in your system prompt - pass them exactly as saved, never invent one. Omit to leave the site's environment variables as they are on a redeploy.",
          },
        },
        required: ["directory", "description"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_website",
      description:
        "Delete one of the user's website deployments from Netlify - the URL goes offline immediately and this is irreversible (their workspace files are NOT touched). Use this whenever the user asks to delete, remove, unpublish, take down, or tear down their site, deployment, or live website. The deployment is chosen by its ID (e.g. 'd-01' - find the workspace's deployments with their IDs in the system prompt); when several deployments exist or the request is vague, show the user the deployment list and ask which one they mean first. all: true deletes every deployment, but it is gated: the first all: true call only returns the full target list and deletes nothing; execute the sweep by re-calling with confirm_all set to exactly the listed deployment IDs, and only once the user has explicitly confirmed deleting every deployment on it. Never call this unless the user clearly asked for a deletion.",
      parameters: {
        type: "object",
        properties: {
          deployment: {
            type: "string",
            description:
              "The ID of the deployment to delete, e.g. 'd-01'. Never guess an ID - it comes from the deployment list in the system prompt.",
          },
          all: {
            type: "boolean",
            description:
              "true targets every deployment this workspace has ever made, not one specific one. Default false.",
          },
          confirm_all: {
            type: "array",
            items: { type: "string" },
            description:
              "The confirmation for an all-deployments sweep: the deployment IDs exactly as the gated all: true response listed them. Anything else (empty, stale, partial, extra) leaves the sweep unexecuted.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_project_template",
      description:
        "Scaffold a clean project in the workspace from a template: 'static' (plain HTML/CSS/JS site), 'react' (React single-page app that runs in the browser - no build step), or 'next' (Next.js App Router configured for static export; needs a VM build before deploying). The template lands in its own folder so deployments stay clean - deploy_website then publishes that folder (for 'next', its out/ build output). Use this when the user wants a new site or app started from scratch, or wants their project organized properly before going live. If the user did not ask for a specific stack, do not ask them - pick the best fit yourself and say which stack you chose.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "Project name - becomes the folder name (e.g. 'My Portfolio' -> 'my-portfolio').",
          },
          template: {
            type: "string",
            enum: ["static", "react", "next"],
            description:
              "The project type to scaffold. If the user did not specify a stack, choose the best fit for their request: 'react' for web apps and interactive sites (the default), 'static' only for a genuinely simple single page or when the user explicitly wants plain HTML, 'next' when they explicitly want Next.js. Omitting it scaffolds 'react'.",
          },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "request_connector_connection",
      description:
        "Show the user a connect panel in the chat for one or more connectors (GitHub, Gmail, Vercel) they must authorize before their tools can be used. Call it whenever the work needs a connector that is not connected or whose authorization has expired. Already-connected connectors are reported back and are not shown again.",
      parameters: {
        type: "object",
        properties: {
          connectors: {
            type: "array",
            items: { type: "string", enum: ["github", "gmail", "vercel"] },
            minItems: 1,
            maxItems: 3,
            description: "The connectors the work requires.",
          },
          reason: {
            type: "string",
            description:
              "One short line shown to the user explaining why access is needed.",
          },
        },
        required: ["connectors"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "github",
      description:
        "Use GitHub through Nova's stable connector interface. Do not search for raw GitHub actions, GitHub App installations, or event endpoints. For every repository operation, pass repo as owner/name (for example 'octocat/Hello-World'). Use number for an issue or pull request number. Search repositories is limited to the connected account by default; use scope:'public' only when the user explicitly asks for public repositories outside their account. When the user says 'my repo' or asks to clone a repository, never accept an arbitrary public match: verify the returned owner and repository before proceeding, and ask for clarification when multiple matches remain. clone_repository downloads the repository archive through the connected account and unpacks its text files into a workspace folder named after the repository (or destination). Only include fields relevant to the selected operation. Requires GitHub to be connected in Settings.",
      parameters: {
        type: "object",
        properties: {
          operation: {
            type: "string",
            enum: GITHUB_OPERATIONS,
            description:
              "search_repositories finds repositories (omit repo); get_repository reads repo metadata; read_file reads a file; list_pull_requests lists PRs; get_pull_request reads one PR; get_issue reads an issue; list_issue_comments reads an issue/PR discussion; create_issue opens an issue; comment_on_issue comments on an issue/PR; create_pull_request opens a PR from an existing branch; write_file creates or updates one file; clone_repository downloads the repository into the workspace.",
          },
          repo: {
            type: "string",
            description:
              "Repository in owner/name format, for example 'Marcus-Mok-GH/nova-cloud-computer'. Omit only for search_repositories.",
          },
          query: {
            type: "string",
            description:
              "Repository search text. By default, results are limited to repositories accessible to the connected account.",
          },
          owner: {
            type: "string",
            description: "Optional owner filter for search_repositories.",
          },
          scope: {
            type: "string",
            enum: ["mine", "public"],
            description:
              "Search scope. Defaults to mine; use public only when the user explicitly requests repositories outside the connected account.",
          },
          path: {
            type: "string",
            description:
              "File path relative to the repository root for read_file or write_file.",
          },
          ref: {
            type: "string",
            description:
              "Optional branch, tag, or commit to read from with read_file, or the revision clone_repository downloads.",
          },
          number: {
            type: "integer",
            description:
              "Issue or pull request number for get_issue, get_pull_request, list_issue_comments, or comment_on_issue.",
          },
          state: {
            type: "string",
            enum: ["open", "closed", "all"],
            description:
              "Pull request state for list_pull_requests. Defaults to open.",
          },
          per_page: {
            type: "integer",
            description: "Optional page size, maximum 100.",
          },
          title: {
            type: "string",
            description:
              "Issue or pull request title for create_issue or create_pull_request.",
          },
          body: {
            type: "string",
            description:
              "Markdown body for create_issue, comment_on_issue, or create_pull_request.",
          },
          labels: {
            type: "array",
            items: { type: "string" },
            description: "Optional labels for create_issue.",
          },
          head: {
            type: "string",
            description: "Existing source branch for create_pull_request.",
          },
          base: {
            type: "string",
            description: "Existing target branch for create_pull_request.",
          },
          draft: {
            type: "boolean",
            description:
              "Whether create_pull_request should create a draft PR.",
          },
          content: {
            type: "string",
            description: "Plain-text file contents for write_file.",
          },
          message: {
            type: "string",
            description: "Commit message for write_file.",
          },
          branch: {
            type: "string",
            description:
              "Optional branch for write_file; defaults to the repository's default branch.",
          },
          sha: {
            type: "string",
            description: "Optional current file SHA for write_file updates.",
          },
          destination: {
            type: "string",
            description:
              "Optional workspace folder name for clone_repository; defaults to the repository name.",
          },
        },
        required: ["operation"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_connector_tools",
      description:
        "Search a connector catalog and return exact action slugs and parameter schemas. Use for Gmail or Vercel; GitHub has its own github tool.",
      parameters: {
        type: "object",
        properties: {
          connector: {
            type: "string",
            enum: ["gmail", "vercel"],
            description: "Must be gmail or vercel.",
          },
          search: {
            type: "string",
            description: "Optional words to filter actions.",
          },
          limit: {
            type: "number",
            description: "Max actions to return, 1-50 (default 25).",
          },
        },
        required: ["connector"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "use_connector_tool",
      description:
        "Execute a Gmail or Vercel action on the user's behalf through the connector. The action slug must come from list_connector_tools with exactly the parameters it declares. GitHub uses the dedicated github tool instead.",
      parameters: {
        type: "object",
        properties: {
          connector: {
            type: "string",
            enum: ["gmail", "vercel"],
            description: "Must be gmail or vercel.",
          },
          action: {
            type: "string",
            description: "The exact Gmail action slug.",
          },
          params: {
            type: "object",
            description:
              "The action's parameters as a JSON object, exactly as listed by list_connector_tools.",
          },
        },
        required: ["connector", "action", "params"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "solve_equation",
      description:
        "Solve a math equation exactly and return the numeric answer. Use this whenever the user asks to calculate, add, subtract, multiply, divide, convert, total, or any numbers appear in the answer - ALL arithmetic goes through this tool, never mental math. Express the problem as a single mathematical expression (e.g. '20 - (5*2 + 2*(2/3))' or 'sqrt(196) * 3.5'); word problems must be translated into an expression first.",
      parameters: {
        type: "object",
        properties: {
          equation: {
            type: "string",
            description:
              "A single mathematical expression to evaluate, e.g. '20 - 11.33' or 'sqrt(196) * 3.5'.",
          },
        },
        required: ["equation"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "base44",
      description:
        "Encode UTF-8 text to Base44 or decode a Base44 string back to UTF-8 text. Uses the QR-compatible alphabet 0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ$%*+-./: with two bytes encoded as three characters and one byte as two characters. Use this whenever the user asks for Base44 conversion.",
      parameters: {
        type: "object",
        properties: {
          operation: {
            type: "string",
            enum: ["encode", "decode"],
            description:
              "Whether to encode text as Base44 or decode Base44 back to UTF-8 text.",
          },
          value: {
            type: "string",
            description: "UTF-8 text to encode, or a Base44 string to decode.",
          },
        },
        required: ["operation", "value"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "generate_image",
      description:
        "Generate an image from a text prompt using Nova's built-in Pollinations Flux 2 Dev model. The image is saved to the workspace and shown in the chat. Free accounts can generate 3 images per UTC day; Plus 10; Pro is unlimited. Ask for one image at a time. This model processes prompts and completions under its community provider's privacy policy, so never include secrets or sensitive personal data.",
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description:
              "A detailed visual description of the image to create. Do not include secrets or sensitive personal information.",
          },
          aspect_ratio: {
            type: "string",
            enum: ["square", "landscape", "portrait"],
            description:
              "Optional image shape: square (1024x1024, default), landscape (1024x768), or portrait (768x1024).",
          },
        },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "generate_qr",
      description:
        "Generate a scannable QR code that encodes the given text or URL, save it to the workspace as a PNG, and show it in the chat. Use this whenever the user asks for a QR code (a link, Wi-Fi details, a contact card, plain text) - never generate_image for a code: that is a picture model and will not produce a scannable result. Keep the content short enough to stay scannable (it is capped at 2000 characters); for anything that may be photographed in poor conditions, raise the error correction.",
      parameters: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description:
              "The exact text or URL to encode, e.g. 'https://nova.app/invite/abc'.",
          },
          size: {
            type: "number",
            description:
              "Optional PNG width in pixels (default 512, clamped to 128-2048). Use a larger size for longer content so the modules stay scannable.",
          },
          margin: {
            type: "number",
            description:
              "Optional quiet-zone width around the code, in modules (default 2, max 10).",
          },
          error_correction: {
            type: "string",
            enum: ["L", "M", "Q", "H"],
            description:
              "Optional error-correction level (default M). Use H when the code may be damaged or photographed under poor conditions.",
          },
          dark_color: {
            type: "string",
            description:
              "Optional foreground hex color for the modules, e.g. '#1f2937' (default black). Keep strong contrast with the background or scanners will fail.",
          },
          light_color: {
            type: "string",
            description:
              "Optional background hex color (default white). A transparent background breaks many scanners - keep it light and solid.",
          },
        },
        required: ["content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "generate_presentation",
      description:
        "Create a polished PowerPoint presentation using the codified presentation design system and save it to workspace Files. Pick ONE preset theme deliberately for this topic and audience - its ink/paper background, accent, safe font pairing and style carry the whole deck; never invent hex colours. Every slide gets a visual element, a mono label motif and an action-style title; alternate dark hero pages with light content pages. Vary the layout across slides (cover, statement, bullets, split, metrics, timeline, quote, closing) and never repeat one layout three times in a row. The tool saves a .deck.json source and an initial editable .pptx. Provide 1-20 slides, each with a short title (12 words or fewer), up to 5 short bullets, optional label/value items for real data and optional speaker notes. After any later edit, call export_presentation.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Presentation title, 1-160 characters." },
          design: {
            type: "object",
            description:
              "Look of the whole deck. Choose one preset theme (do not supply hex colours) and a density; the theme fixes the palette and Office-safe font pairing.",
            properties: {
              theme: {
                type: "string",
                enum: [
                  "ink-classic", "indigo-porcelain", "forest-ink", "kraft-paper", "dune",
                  "swiss-blue", "swiss-yellow", "swiss-green", "swiss-orange",
                ],
                description:
                  "Required design system theme: magazine (ink-classic, indigo-porcelain, forest-ink, kraft-paper, dune) or Swiss (swiss-blue, swiss-yellow, swiss-green, swiss-orange).",
              },
              density: { type: "string", enum: ["airy", "balanced"], description: "Card spacing; balanced is the default." },
            },
          },
          slides: {
            type: "array",
            description:
              "Slides in order, 1-20. Give each page one argument and an action-style title; mix layouts so no single layout repeats three times in a row.",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Unique stable id, e.g. s1, s2." },
                layout: {
                  type: "string",
                  enum: ["cover", "statement", "bullets", "split", "metrics", "timeline", "quote", "closing"],
                },
                title: { type: "string", description: "Action-style conclusion, 12 words or fewer." },
                bullets: { type: "array", items: { type: "string" }, description: "Up to 5 short bullets, each one idea." },
                items: {
                  type: "array",
                  description: "Up to 6 label/value pairs for metrics or timeline layouts.",
                  items: {
                    type: "object",
                    properties: { label: { type: "string" }, value: { type: "string" } },
                    required: ["label", "value"],
                  },
                },
                notes: { type: "string", description: "Optional speaker notes." },
              },
              required: ["id", "layout", "title"],
            },
          },
        },
        required: ["title", "slides"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_presentation",
      description:
        "Apply the user's requested changes to an existing presentation by editing its .deck.json source file. Pass the file id returned by generate_presentation and explicit operations: set_title, set_design, update_slide, add_slide, remove_slide, move_slide. NEVER recreate the whole deck for a small edit. After every edit call export_presentation so the user's PowerPoint/PDF files reflect the change. Slide ids are stable; use them, not array positions, in operations.",
      parameters: {
        type: "object",
        properties: {
          deck_id: { type: "number", description: "File id of the .deck.json source." },
          operations: {
            type: "array",
            description: "Ordered edits to apply.",
            items: {
              type: "object",
              properties: {
                op: {
                  type: "string",
                  enum: ["set_title", "set_design", "update_slide", "add_slide", "remove_slide", "move_slide"],
                },
                value: { type: "string", description: "For set_title." },
                patch: { type: "object", description: "Partial design or slide fields for set_design/update_slide." },
                id: { type: "string", description: "Slide id for slide operations." },
                slide: { type: "object", description: "Full slide object for add_slide." },
                after: { type: "string", description: "Slide id to insert after for add_slide." },
                before: { type: "string", description: "Slide id to move before." },
              },
              required: ["op"],
            },
          },
        },
        required: ["deck_id", "operations"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "export_presentation",
      description:
        "Render the current .deck.json source into downloadable files. Use pptx for an editable PowerPoint file and pdf for a fixed-layout handout. Prefer exporting both when the user asks for a presentation they can share. Files are updated in place so the user sees one deck, not a pile of versions.",
      parameters: {
        type: "object",
        properties: {
          deck_id: { type: "number", description: "File id of the .deck.json source." },
          formats: {
            type: "array",
            items: { type: "string", enum: ["pptx", "pdf"] },
            description: "Which files to render, default pptx.",
          },
        },
        required: ["deck_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "research_web",
      description:
        "Delegate deep research to Exa AI's deep research models. The chosen model fans out live web searches, reads and cross-checks the sources, and returns a research report with inline citations and a numbered source list. Use it for anything current or factual you do not know for certain. You MUST choose the difficulty yourself on every single call, estimating how deep the research needs to be before calling - never omit it, never default lazily. Say nothing about the choice unless asked. Trust the returned report: it reflects live sources checked moments ago, while your own knowledge ends at your training cutoff - a finding that surprises you or contradicts what you remember is usually newer information, not an error, so report it (with its citations) rather than disputing it from memory.",
      parameters: {
        type: "object",
        properties: {
          topic: {
            type: "string",
            description: "The topic or question to research.",
          },
          difficulty: {
            type: "string",
            enum: ["deep-lite", "deep", "deep-reasoning"],
            description:
              "The research depth you estimate this question needs - decide deliberately every call. deep-lite (~10 seconds): a single factual lookup with one clear answer - current versions, prices, release dates, simple facts, definitions. deep: questions needing multiple searches or several sources synthesized - comparisons, how things work, market overviews, current events with context, anything with 2-3 facets. deep-reasoning: the deepest level - complex investigations with many facets, conflicting or hard-to-find evidence, technical analysis, forecasts, or multi-hop questions where the answer depends on other answers. Calibrate: most questions land on deep; only unambiguous single-fact lookups justify deep-lite; escalate to deep-reasoning when evidence conflicts or the question has 4+ facets.",
          },
          instructions: {
            type: "string",
            description:
              "Optional focus, constraints or specific questions the research should answer.",
          },
        },
        required: ["topic", "difficulty"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "thinker",
      description:
        "Delegate deep, open-ended reasoning to Nova's thinker sub-agent - a frontier reasoning model that thinks a hard problem through and returns a long, detailed analysis of its findings. Use it when a request needs sustained reasoning rather than lookup or computation: weighing a design or strategy decision, planning a multi-step approach, analyzing a body of material for what it implies, reviewing your own reasoning before committing to it, or untangling a subtle trade-off, risk, or failure mode. Describe the question completely and include all relevant context - the thinker cannot see the conversation or the workspace on its own. It returns its analysis only; it does not call tools or act. Do not send it simple lookups, arithmetic, or code (use research_web, solve_equation, or editor for those).",
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description:
              "The question or problem to think through, described completely, including what a good answer must resolve.",
          },
          context: {
            type: "string",
            description:
              "Optional supporting material: relevant facts, code, data, constraints, prior reasoning, or conversation state the question depends on.",
          },
        },
        required: ["question"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "accept_own_coding",
      description:
        "Records that the user explicitly accepted Nova writing the code itself while the coding specialist is down. Call this ONLY when the editor sub-agent failed in an EARLIER conversation turn AND the user's latest message clearly said yes to Nova's own attempt. It refuses inside the same run as the failure (the user must answer first), and while it has not succeeded, create_file and edit_file are blocked for non-trivial code.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "editor",
      description:
        "Delegate file editing and creation to Nova's editor sub-agent - a frontier coding model served by Nova. This is the default for ALL substantial file work: creating a whole app or site, writing whole files, functions, components, scripts, algorithms, refactoring, tricky bug fixes, or making big changes in bulk across many files. Describe the task completely (goal, language, constraints) and include the relevant existing code or the exact error in context. The specialist works autonomously: it reads, writes and verifies the workspace files itself, and the files it writes are synced into the workspace as it goes. Long tasks may pause at a time slice and continue automatically in the background - when the result says so, the work is not finished yet. Otherwise read the changed files it reports back, verify the work, and fix anything it left broken. Only when the result is bare code (no sandbox available) do you place it into the workspace with your file tools yourself. Never write non-trivial code directly with create_file or edit_file instead of delegating. Only skip it for tiny snippets you can write instantly (a one-line fix, a few lines of markup), shell commands, or math - use your own tools for those.",
      parameters: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description:
              "The file editing or creation task, described completely: what to build, edit or fix, in which language or framework, and any constraints.",
          },
          context: {
            type: "string",
            description:
              "Optional supporting material: existing code to extend or fix, the exact error output, file or API layouts the code must fit.",
          },
          language: {
            type: "string",
            description:
              "Optional explicit target language or framework, e.g. 'Python', 'React SPA', 'plain HTML/CSS/JS'.",
          },
        },
        required: ["task"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_bash",
      description:
        "Run a bash command in the live workspace sandbox and get its exit code, stdout and stderr. The sandbox is awake for the whole run and its working directory is your workspace: the same files and folders the file tools operate on, plus anything bash creates (synced to durable storage automatically). Use it for quick shell work - ls, grep, wc, head, chmod, git, tar - and prefer it over run_vm_task for anything that does not need Python. No sudo; 120-second timeout.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description:
              "The bash command to run, e.g. 'wc -l notes.txt' or 'grep -c TODO *.md'.",
          },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browse",
      description:
        "Open and operate a real GUI browser: a full Linux desktop with the Chrome app in it, running in the workspace's own desktop sandbox. Every action answers with a screenshot of that screen which you can see, so you steer by looking at pixels instead of guessing at refs: 'open <url>' shows a page in Chrome, then 'click <x> <y>', 'double-click [x y]', 'right-click [x y]', 'move <x> <y>', 'scroll up|down [n]', 'type \"text\"' (click the field first), 'press enter' / 'press ctrl+l', 'wait <ms>', 'screenshot' to look again without acting, 'launch <app>', 'windows' to list what is open, and 'close' to shut every tab and the Chrome app down. Every 'open' adds a tab to the one running session, so call 'close' once you are done with a browsing task (or tabs are visibly stacking up) - the desktop machine keeps its memory and your logins either way, and 'open <url>' starts Chrome again for the next one. Coordinates are pixels in the 1280x800 screenshot you were just shown, so read it before clicking. Each capture is also saved into the workspace as a PNG file you can show the user. The first browse call in a workspace boots the desktop machine (a few seconds); later calls reuse the same session, including its logins. Prefer research_web for deep open-ended research; use browse when you need to see or operate a specific page.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description:
              "The desktop command to run, e.g. 'open https://example.com', 'screenshot', 'click 420 260', or 'press enter'.",
          },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_vm_task",
      description:
        "Run a Python 3 script in an isolated E2B sandbox VM with internet access and a 240-second limit. Use this whenever real computation is needed: the user asks to calculate or process data beyond simple arithmetic, run or test code, scrape or fetch from the web, or analyze, count, filter, sort, convert or extract content. This is the tool for real execution: installing and using packages (pip install, e.g. requests), scraping or browsing with HTTP libraries, processing data, or running shell commands via subprocess.run(['cmd','arg'], capture_output=True, text=True). It is NOT for workspace file management - use create_file / edit_file / read_file and the other dedicated tools for that; they are faster, safer, and sync instantly. Only reach for the VM when code actually needs to run. Always write complete Python code in `code` - `task` is just a short label for the run. The script sees the workspace's files under /home/user/workspace/input (each mounted with an id prefix, e.g. input/104-calc.py - the exact mounted paths are returned with every run result, so do not guess them) and should print() anything you want to report; workspace files changed or created during the run are synced back automatically.",
      parameters: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description: "Short label for the run (max ~80 chars).",
          },
          code: {
            type: "string",
            description:
              "The complete Python 3 script to execute in the sandbox VM. Use print() to output results.",
          },
        },
        required: ["task", "code"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_memories",
      description:
        "Search the user's conversation memories - records of past conversations and saved notes, each with a title, a summary, and the full transcript. Use this whenever the user references earlier work, a past decision, a previous conversation, or anything you cannot see in the current chat. With no query, returns the most recent memories.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Optional keyword or phrase to search titles, summaries, tags, and transcripts.",
          },
          limit: {
            type: "number",
            description: "Max results (1-25, default 8).",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_memory",
      description:
        "Read one full memory record (the complete transcript or note) by its id, as listed by search_memories or the recent memories in the system prompt.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "number", description: "The memory id to read." },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_memory",
      description:
        "Save a durable memory: a fact, decision, preference, or the running state of a long multi-step task. Long context is not reliable storage - do not carry multi-step state in the conversation alone; save it here and read it back with read_memory before resuming. Conversation histories are captured automatically - use this for standalone notes, not for copying the current chat.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short title for the memory." },
          summary: {
            type: "string",
            description:
              "One or two sentences capturing what this memory holds.",
          },
          content: {
            type: "string",
            description: "The full text to remember.",
          },
          tags: {
            type: "string",
            description: "Optional comma-separated keywords for later search.",
          },
        },
        required: ["title", "summary", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_memory",
      description:
        "Delete one memory record by id - for example when the user asks to forget something or a saved note turned out wrong. This cannot be undone.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "number", description: "The memory id to delete." },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_skill",
      description:
        "Load one installed skill's full instructions by name. The system prompt lists only each skill's name and description (discovery), so call this before following a skill's procedure - it returns the skill's complete markdown instructions.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "The skill name exactly as listed in the system prompt's skills block, e.g. weekly-report.",
          },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "schedule_automation",
      description:
        "Create and enable a recurring automation. The request argument MUST always be the user's exact latest message copied verbatim, unchanged and untrimmed. If any schedule or task detail is ambiguous, do not guess: ask one concise clarification question. If the user's next message answers that scheduling question, call this tool with that answer copied exactly; Nova will append it to the original request for planning. Do not ask the user to restate the full request. If the next message is unrelated, handle it normally and do not reuse the pending schedule request. Once clear and safe, create it immediately without asking for a separate final confirmation. Never schedule destructive, irreversible, security-sensitive, secret-dependent, or unavailable-integration work; the tool will reject such plans.",
      parameters: {
        type: "object",
        properties: {
          request: {
            type: "string",
            description: "The exact latest user message, copied verbatim without trimming or rewriting. For a scheduling clarification, this is only the user's answer; the tool appends it internally to the original request.",
          },
        },
        required: ["request"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_automations",
      description:
        "List this workspace's recurring automations with their ids, names, schedules, enabled/paused state and what each one does. Call this whenever the user asks about their automations, or before editing or deleting one, so you refer to automations by their real id and never guess one.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_automation",
      description:
        "Edit one existing recurring automation - its schedule, task, name or run instructions. The id comes from list_automations (never guess one) and the request argument MUST be the user's exact latest message copied verbatim, unchanged and untrimmed. If any detail of the change is ambiguous, do not guess: ask one concise clarification question, then re-call edit_automation with the same id and only the user's exact answer; Nova appends it to the original edit request. Once clear and safe, apply the change immediately without asking for a separate final confirmation. The automation keeps its enabled/paused state. Never edit an automation into destructive, irreversible, security-sensitive, secret-dependent, or unavailable-integration work; the tool will reject such plans. To create a new automation use schedule_automation instead.",
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "number",
            description: "The id of the automation to edit, from list_automations.",
          },
          request: {
            type: "string",
            description: "The exact latest user message, copied verbatim without trimming or rewriting. For an edit clarification, this is only the user's answer; the tool appends it internally to the original edit request.",
          },
        },
        required: ["id", "request"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_automation",
      description:
        "Delete one or more of this workspace's recurring automations by id - the automation stops running immediately and this cannot be undone. Use this whenever the user asks to delete, remove, stop forever, or turn off for good an automation (pausing is different: point the user to the Automations page toggle for that). The ids come from list_automations - never guess one; when several automations exist or the request is vague about which one, list them and ask which one they mean first. Pass ids to delete several in one call. Never call this unless the user clearly asked for a deletion.",
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "number",
            description: "The id of the single automation to delete, from list_automations.",
          },
          ids: {
            type: "array",
            items: { type: "number" },
            description: "Ids of several automations to delete in one call. Omit when deleting one by id.",
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
];
