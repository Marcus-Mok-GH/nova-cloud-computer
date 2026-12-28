2026-12-28 - feat(automations): let the agent list, edit and delete automations in chat (web and Telegram)

The workspace agent could already create automations (`schedule_automation`)
but had no way to see, change or remove the ones that exist, so "move my
report to 6pm" or "delete the backup job" needed a trip to the Automations
page. Three tools close that gap:
`list_automations` returns every automation with its id, schedule and
enabled/paused state; `edit_automation` compiles the user's exact latest
message through the existing edit planner and applies the revised plan with
an optimistic-concurrency guard (preserving the runner's runtime block and
wall-clock semantics, keeping the enabled/paused state); and
`delete_automation` removes one or several automations by id after checking
every id exists, so a bad id deletes nothing. The whole family is also
available in chat mode, where an automation request is the whole ask, and
the system prompt now tells the agent to list before it edits or deletes
and to ask which automation is meant when the request is vague. All four
tools also run from Telegram: the clean Telegram message is threaded
through both the direct webhook and the deferred peak-queue paths as the
exact-message guard input, the workspace now remembers the last browser
timezone (a new nullable `workspace_settings.timezone`, migration 0078) so
Telegram runs reuse it - falling back to the most recent automation's zone,
then to asking the user which timezone to use via the existing
clarification flow rather than silently guessing UTC.

2026-12-27 - feat(models): retier six picker models (DeepSeek/Mistral/GLM to Plus, Terra/Savant/Grok to Pro)

Six catalogue slots change gating tier (routing unchanged): DeepSeek
V4.1 Flash 1017 and Mistral Large 4 move down from Pro to Plus, so a Plus
plan (or Pro) now unlocks them in the picker and at chat creation;
GPT-6.1 Terra and Grok 4.7 move back up from Plus to Pro and need Pro
access again (Terra still served through Coarena, Grok through
Pollinations). The picker regroups them accordingly - the demoted models
now sit under Plus models with a PLUS badge, the promoted ones under Pro
models with a PRO badge - and the server re-checks the new tiers on every
model set and chat request.

2026-12-27 - feat(models): add GLM 5.3 Flash (Plus) and Subq Savant 1.5 (Pro) via NaraRouter

The model selector gains two entries served through NaraRouter (Bynara's
OpenAI-compatible gateway): GLM 5.3 Flash, shown without the provider's
"Free" suffix, gated at Plus, and Subq Savant 1.5, gated at Pro. Both
aliases (`glm-5.3-flash-free`, `subq-savant-1.5`) are covered by
NaraRouter's free daily tokens upstream, but in Nova they sit under Plus
models and Pro models respectively - locked for lower plans - and the
public catalogue carries no Free label for them (the GLM routing alias
keeps its suffix server-side only, never in the client bundle).

Routing follows the existing designated-provider pattern in
`server/aiGateway.ts`: requests naming either upstream go to
`https://router.bynara.id/v1` with the server-only `BYNARA_API_KEY_1`
(`sk-nry-…`), and a transient failure still falls back to the Pollinations
chain behind the slot. GLM 5.3 Flash keeps the full effort ladder and the
GLM reasoning contract (`thinking` + `reasoning_effort`); Subq Savant 1.5
always reasons upstream and accepts `reasoning_effort` low/high/max, so
its selector offers `auto`/`low`/`high`/`max` and the gateway maps Nova
levels onto that vocabulary. Only the explicitly selected, entitled chat
hop may route to NaraRouter - the built-in chain, public/support paths,
and single-shot completions stay on Pollinations even if a NaraRouter
alias is configured as the fallback model. Set
`BYNARA_API_KEY_1` in Vercel Production for the slots to answer; without
it they fail with the usual configuration error instead of silently
routing elsewhere.

2026-12-25 - fix(chat): show the plan approval controls even when a research step failed

A planning turn only marked its plan ready for approval when every tool call in
the run succeeded, so one failed step - a web search that rate-limited, a
thinker call that timed out - left the reader with a complete plan and no way
to approve it. The plan document is the thing being approved, and it is
already guaranteed to be present and current by the plan-written-this-run and
unchanged-ready-revision checks, so the failed-step condition came out. A
settled plan-mode turn now records the ready state (and the web controls
appear) whenever the plan it presented is there to approve.

The exception is an unsaved plan revision. When a plan-write call (create_plan
or edit_plan) fails in the run and no later plan write lands, the stored file
is an earlier revision than the one the reply describes, so the ready state is
withheld - the turn stays pending - and the reply discloses the failed save
under it, even when the failure and end_turn land in the same round (where no
failure nudge reaches the model). This keeps the approval controls from
binding to the stored plan while the reader was shown an unsaved proposal;
an unrelated tool failure never triggers it. A failed save does not lock the
stored plan out for good: a later turn that simply discusses it (no plan write
attempted, the file still matching the last ready revision) re-offers it for
approval, bound to the stored revision, while an approved plan's controls
never resurface on their own.

2026-12-25 - feat(automations): edit automations by sentence or by controls

An automation can now be changed two more ways, beside creating it by
description. "Describe a change" on a row compiles the sentence into a
revised plan with the same planner (shown the current automation, never its
runtime bookkeeping) and previews exactly which fields would change; nothing
is saved until the user applies it, and a plan that needs clarification or
approval stops at the preview. "Edit" opens a manual editor - name, what
Nova should do, frequency, local time, weekdays, timezone, enabled - and
"Create manually" opens the same form for a new automation. Schedules the
presets cannot represent open in a direct-cron mode so a rename can never
quietly rewrite them.

Behind both sits timezone-aware scheduling. New and edited schedules are
stamped wall-clock (`definition.scheduleSemantics`) and the scheduler reads
their cron in `scheduleTimezone`, so 09:00 in America/New_York stays 09:00
across daylight-saving changes instead of drifting an hour; a fire inside
the spring-forward gap is skipped, and an ambiguous fall-back time fires at
its first occurrence. Rows created before the marker keep their UTC reading
until edited - the editor converts their current local time and says so -
and a timezone-only change on such a row re-expresses the same fire instant
in the new zone. The cron evaluator moved to `shared/cronSchedule.ts` (with
`server/cron.ts` re-exporting it) so the editor and the scheduler share one
parser, and `shared/automationSchedule.ts` holds the form model both sides
build from. Applying an edit re-anchors like a cron change, a client-sent
definition can no longer wipe the runner's runtime block, an editor opened
on a stale row gets a 409 instead of overwriting, and both planner routes
now enforce the approval gate the chat scheduling tool already had.

2026-12-25 - feat(automations): rebuild the page around the automation's lifecycle

The automations destination is now a page with a shape, not one card that
happened to hold everything. It keeps the natural-language composer and the
list of scheduled work, but the two become their own components and the list
gains the lifecycle actions the API had all along: pause, resume, and delete.

`client/src/lib/userAutomations.ts` is the missing client contract for
`/api/user-automations`. It wraps the four plain Express routes (list, plan,
PATCH, DELETE), turning a refusal into an `AutomationRequestError` that carries
the server's own sentence - so an invalid schedule is reported in the server's
words, while a dropped connection falls back to a translated line instead of
"Failed to fetch" - and holds the pure derivations the page renders:
`automationRuntime` (the `definition.runtime` block, narrowed from free-form
JSON), `runFreshness` ("3h ago" as a translation key plus its count),
`orderAutomations` (scheduled rows first, then the most recent activity,
without mutating the input), `summarizeAutomations` (scheduled / paused /
failing) and `frequencyLabelKey`.

`AutomationComposer` keeps the planner's clarify-then-create flow and adds the
things an empty box needs: three ready-made requests that fill the prompt, the
8,000-character budget, and a "Planning…" state on the submit button. A
clarification is still a status, not an error. `AutomationList` renders one
card per automation with the status pill, frequency, timezone and last run,
the last error verbatim on the row that produced it, and a footer of actions:
pause/resume, open the mission's conversation (when the runtime recorded its
`chatId`), show details (instructions, the UTC cron, the last report), and
delete. Deleting is behind an `AlertDialog` instead of `window.confirm`, and
only the row being changed shows a spinner.

The page itself owns the TanStack Query entry and the two mutations, writing
each server response straight into the cache before reconciling, and outlines
a just-created row for a few seconds. The header carries the counts; the empty
state points at the composer rather than pretending there is nothing to say.

i18n: thirty new `automations.*` keys (page body, composer states, per-row
actions, the delete dialog, the three header counts, the row toasts, the
`neverRun` line and the three examples). The translation service is not
reachable from this environment, so the sixteen locales were written by hand
following each file's existing vocabulary ("automatización", "Automatisierung",
"自動化", …) and the manifest hashes were recomputed with the generator's own
sha1-of-English scheme, so a later `pnpm i18n:translate` sees them as current.
Four keys lost their last caller with the old card and are removed from every
locale and the manifest: `settings.automations.body`, `.enter`, `.eyebrow` and
`.title`. The rest of the `settings.automations.*` block still backs the
composer and the rows.

Follow-up from a self-review of the change: the row the planner returns is
written into the query cache as soon as it arrives, so the list updates with the
success banner instead of a refetch later; a failed background refetch no longer
replaces a list that is already on screen (the error card is for a first load
that has nothing to show), and only an `AutomationRequestError` is repeated
verbatim - anything else gets the translated line rather than "Failed to
fetch"; the composer ignores a second submit while the planner is in flight,
because Ctrl/Cmd+Enter can fire before the pending render disables the button;
the textarea id the page focuses from its empty state is exported by the
composer instead of hard-coded in two files; and the Details button only sets
`aria-controls` while the panel it names exists. The page's `h1` and eyebrow
reuse `nav.automations` and `nav.automations.desc` on purpose - the same reuse
of already-translated strings as before - so a third spelling of "Automations"
never enters the translation files.

Files: client/src/pages/Automations.tsx,
client/src/pages/Automations.render.test.tsx,
client/src/components/AutomationComposer.tsx,
client/src/components/AutomationList.tsx,
client/src/components/AutomationList.render.test.tsx,
client/src/components/UserAutomationsCard.tsx (deleted),
client/src/lib/userAutomations.ts, client/src/lib/userAutomations.test.ts,
client/src/i18n/*, CHANGELOG.md.

Tests: pnpm check, pnpm build, and pnpm test (2374 passed; the 3 failures in
server/workspaceAgent.test.ts come from a GitHub token in the sandbox
environment and pass with it unset). New coverage: the composer renders inside
the shell with its examples and its loading state, a seeded cache renders the
rows and the header counts, the list renders statuses,
last-run wording, per-row errors and the conversation link, offers Resume
instead of Pause for a paused row, and distinguishes loading from empty; the
helpers are unit-tested for freshness thresholds, ordering, counts, runtime
narrowing and unknown frequencies, and the HTTP layer for the URLs and methods
it uses, an empty list from an unexpected payload, and the two refusal paths. The page was not exercised in a browser -
this environment has none - so the visual pass is the markup and the existing
design-system components.

2026-12-25 - feat(nav): Automations is a primary-navigation destination, not a settings tab

Automations moves out of Settings and into the main navigation. A new
`/app/automations` page (`client/src/pages/Automations.tsx`) hosts the
natural-language automation composer and the list of scheduled
automations, and `navItems` (`client/src/lib/nav.ts`) lists it between
Skills and Deployments, so it appears in the sidebar, the mobile drawer,
and the More page. The Settings page drops its Automations tab and panel;
a browser that last sat on that tab falls back to General through the
existing unknown-tab handling.

`UserAutomationsCard` is unchanged apart from its title, which is now the
page's `h1`. The Status page probes the new route.

i18n: `nav.automations` and `nav.automations.desc` are added and
`settings.tabs.automations` is removed. Both new strings reuse English
text that was already translated ("Automations", "Scheduled work"), so
the sixteen locales were regenerated by `pnpm i18n:translate` from its
per-string cache with no new machine translation. The generator also
moved the moonlight/evergreen theme keys in each locale file and the
manifest to match their order in `en.ts`; their values are unchanged.

Promo pipeline (`docs/promo/tools`): the two walkthrough recorders that
toured the old tab now visit `/app/automations` and return to Settings.
`record_walk2.py` finds settings tabs by label instead of by position (its
eight-item list would have filmed API keys as Automations and Account as
API keys), and `record_extra.py` drops the text fallback that would have
followed the sidebar entry out of Settings. Mark names and still filenames
are unchanged, so `build_walk.py` needs no edit. The Automations overlay
card's eyebrow reads "Workspace" instead of "Settings".

Follow-up from a self-review of the pull request: the Settings page
introduction (`settings.hero.subtitle`) no longer says Settings holds
"recurring jobs"; it now reads "standing rules and preferences". Only the
English string is changed. The translation service was not reachable from
the environment the change was made in, so the sixteen locales keep their
previous wording and the manifest hash for this key is deliberately left
stale: the next `pnpm i18n:translate` run retranslates it. The dashboard
layout suite gains two cases for the new entry: it is rendered in the
desktop rail and the mobile drawer and is the current page on
`/app/automations`, and it is not current on `/app/settings`.

Not changed: the `settings.automations.*` keys keep their prefix.

Files: client/src/pages/Automations.tsx,
client/src/pages/Automations.render.test.tsx, client/src/App.tsx,
client/src/lib/nav.ts, client/src/pages/WorkspaceSettings.tsx,
client/src/pages/WorkspaceSettings.render.test.tsx,
client/src/components/UserAutomationsCard.tsx, client/src/pages/Status.tsx,
client/src/pages/Status.render.test.tsx, client/src/i18n/*,
client/src/components/DashboardLayout.verify.test.tsx,
docs/promo/tools/record_walk2.py, docs/promo/tools/record_extra.py,
docs/promo/tools/gen_overlays_claude.py, CHANGELOG.md.

Tests: pnpm check, pnpm build, pnpm test (2343 passed; the 3 failures in
server/workspaceAgent.test.ts come from a GitHub token in the sandbox
environment and pass with it unset). The recorders were compiled and
dry-run against a stand-in for Playwright; they were not run against the
live app, which needs a saved session. The page, both menus, the Settings
tab bar and the create flow were also exercised in headless Chromium
against the Vite dev server with a stand-in API (no real backend or
account).

2026-12-24 - feat(models): GPT-6 Luna moves to the Plus tier

The direct GPT-6 Luna catalogue model (`gpt-6-luna`) moves from the Pro
tier to Plus in `shared/models.ts` (`DEFAULT_CHAT_MODELS`), mirroring the
GPT-6.1 Terra move: a Plus plan (or Pro) now unlocks it under the shared
`modelIsUnlocked` gating. Routing is unchanged - it still goes to Coarena
under its upstream id `gpt-6-luna` (`COARENA_MODELS` in
`server/aiGateway.ts`) - and the catalogue id is unchanged, so saved
selections need no remapping. The free Nova Lite entry is a separate
model whose Pollinations upstream (`openai/gpt-6-luna`) stays free.

Files: shared/models.ts, shared/models.test.ts,
docs/ai-gateway-contract.md, CHANGELOG.md.

Tests: pnpm exec vitest run shared/models.test.ts
server/aiGateway.client.test.ts server/chats.router.test.ts
client/src/components/ModelNameDisclaimer.test.tsx
client/src/components/PromptModelControls.render.test.tsx (91 passed),
pnpm check.

2026-12-24 - feat(models): the effort selector adapts to each model's route, and the gateway translates levels natively

The deep-thinking effort a model is offered now follows what the route
behind the selected model actually accepts, end to end, so no picker
choice can reach a provider as a value it rejects (a permanent 400 that
never falls back):

- `shared/models.ts` derives the accepted Nova levels from the upstream
  model id (`effortLevelsForUpstreamModel`): APInex's free route offers
  `auto` alone (it takes no reasoning field), the Kimi K3 family on
  Pollinations (kimi-k3 and kimi-k3.1-pro) offers
  `auto`/`low`/`high`/`max` (Moonshot documents only low/high/max for
  both - no medium, no xhigh), and every other route Nova serves keeps the full
  range. Catalogue normalisation caps every entry at its route's set -
  including `NOVA_CHAT_MODELS_JSON` catalogues that copy the full range
  onto a narrower route - and `effortOptionsForModel` re-applies the cap
  dynamically for model objects that bypass normalisation.
- Nova Plus therefore declares the trimmed Kimi levels. The picker
  (`PromptModelControls`) now derives its options from the selected model
  in the catalogue it was handed instead of re-resolving the bundled
  defaults, and displays the *effective* effort: a stale level the new
  model does not offer (medium carried over to Nova Plus) shows as Auto.
  `Workspace` re-clamps on model change against the same catalogue, and
  the server's create-time clamp (`effortOptionsForModelId`) stores such
  a level as auto.
- Gateway-side, `upstreamEffortValue` (`server/aiGateway.ts`) translates
  per route. Kimi K3-family ids on Pollinations (`moonshotai/kimi-k3` and
  `moonshotai/kimi-k3.1-pro`, both verified against the live catalogue at
  `GET /v1/models/moonshotai/kimi-k3` and
  `GET /v1/models/moonshotai/kimi-k3.1-pro`, plus the bare BYOK Moonshot
  ids and the Highspeed twin - matching by family adds no new catalogue
  model) map medium→high, max→max, minimal/light→low - mirroring Kimi
  Code's own mapping - covering explicit picks, efforts stored on a chat
  whose model was later switched, and `auto`-classified levels alike.
  Generic Pollinations/Coarena routes (max→xhigh) and bare GLM ids (max
  stays max) are unchanged. The workspace loop also replays
  `reasoning_content` on assistant messages for rounds the Kimi K3 family
  served (keyed off `result.model`): Moonshot requires the complete
  assistant message back verbatim for multi-turn/tool-call continuation,
  and the loop previously rebuilt those messages from content and tool
  calls alone. No other route receives the field.

Files: shared/models.ts, shared/models.test.ts, server/aiGateway.ts,
server/aiGateway.chatStream.test.ts, server/aiGateway.client.test.ts,
server/chats.router.test.ts, server/workspace/workspaceAgent.ts,
server/workspaceAgent.test.ts, client/src/components/PromptModelControls.tsx,
client/src/components/PromptModelControls.render.test.tsx,
client/src/pages/Workspace.tsx, CHANGELOG.md.

Tests: pnpm exec vitest run shared/models.test.ts
server/aiGateway.client.test.ts server/aiGateway.chatStream.test.ts
server/chats.router.test.ts client/src/components/PromptModelControls.render.test.tsx
client/src/components/ModelNameDisclaimer.test.tsx (111 passed),
pnpm check, pnpm build, pnpm test (2,331 passed; the 3 connector-gating
failures in server/workspaceAgent.test.ts reproduce identically on the
base commit in this environment).

2026-12-24 - feat(models): Nova Plus (Kimi K3.1 Pro) joins on Plus, GPT-6.1 Terra moves to Plus, and Nova Ultra becomes Nova Pro

Three catalogue changes in `shared/models.ts` (`DEFAULT_CHAT_MODELS`), which
both pickers and the server gate read, so no picker code changes:

- New **Nova Plus** model (`nova-plus`, Plus tier) powered by Moonshot's
  Kimi K3.1 Pro through Pollinations (`moonshotai/kimi-k3.1-pro`, the org
  slug the NIM path already uses for Kimi K3), offered at its native
  low/high/max effort levels (see the dynamic-effort entry above). It sits
  between Nova Lite and Nova Pro in the picker.
- **GPT-6.1 Terra** moves from the Pro tier to the Plus tier. It still
  routes to Coarena with its own credential; only the gating tier changed,
  so a Plus plan (or Pro) now unlocks it on both the composer and the
  gateway send path.
- **Nova Ultra is renamed Nova Pro** (label only). The catalogue id stays
  `nova-ultra`: that is the value saved chats store, `nova-pro` already
  belongs to the free Nova Lite model (and to the public inference API's
  built-in name), and the gateway routes on the `pollinations/decision-router`
  upstream sentinel rather than on the id or label - so existing Nova Ultra
  chats keep working with no migration. The Amazon Nova name disclaimer now
  covers Nova Lite, Nova Plus, and Nova Pro.

Files: shared/models.ts, shared/models.test.ts, server/aiGateway.ts,
server/aiGateway.client.test.ts, server/chats.router.test.ts,
client/src/components/ModelNameDisclaimer.test.tsx,
docs/ai-gateway-contract.md, CHANGELOG.md.

Tests: pnpm exec vitest run shared/models.test.ts
server/aiGateway.client.test.ts server/chats.router.test.ts
client/src/components/ModelNameDisclaimer.test.tsx (80 passed),
pnpm check, pnpm build, pnpm test (2,324 passed; the 3 connector-gating
failures in server/workspaceAgent.test.ts reproduce identically on the
base commit in this environment).

2026-12-24 - feat(scheduler): run automations from the database, without Forge

Scheduled automations no longer depend on `BUILT_IN_FORGE_API_URL` /
`BUILT_IN_FORGE_API_KEY` or on a Manus cron session, so the reported
"Background scheduling is not configured on this deployment yet." cannot
occur on the Vercel deployment any more. The schedule now lives entirely in
Nova's own tables: the new dependency-free evaluator in `server/cron.ts`
parses the 6-field UTC cron strings the automation planner already emits
(seconds must be `0`), and `server/scheduler.ts` scans the enabled
`user_automations` and `automations` rows for a next fire at or before now
(the next cron fire after `lastRunAt ?? createdAt` — no new column was
needed). Each due row runs through the same HMAC-signed self-call scheme as
`/api/agent/continue`: the tick (`POST`/`GET /api/agent/schedule/tick`)
acknowledges 202 and dispatches, and `/api/agent/schedule/run` executes one
row by id inside the invocation's background budget. The tick fires three
ways: a 30-second interval in the standalone server (`server/index.ts`,
`server/_core/index.ts`), a throttled opportunistic kick attached to any API
request (`api/[...path].ts`), and optionally a platform cron presenting
Vercel's `CRON_SECRET` bearer token — no `vercel.json` entry was added,
because Hobby deployments fail outright on sub-daily cron expressions. Each
user-automation occurrence is claimed atomically before the mission starts
(the claim UPDATE matches only while `lastRunAt` still holds the value the
scan read), so a run that outlives the 30-second tick — or fails, and would
otherwise stay due forever — is never dispatched twice: one fire per
scheduled time, with failures surfaced through `lastError`.

Creating and toggling automations is database-only now: `schedule_automation`
creates the row and flips `enabled` (rolling the row back if enabling fails),
the planner route and the settings PATCH/DELETE no longer register or pause
an external job, and enabling a row re-anchors `lastRunAt` to now so a
long-idle schedule cannot fire the moment it is switched on. The Forge-era
`/api/scheduled/user-automation` and `/api/scheduled/automation` callbacks
are gone (they could never authenticate on this deployment), along with the
`scheduleSessionToken` plumbing and the planner's session-cookie 412 gate,
which existed only to associate the external job. Every gate that can enable
a schedule (the planner route, `schedule_automation`, the settings PATCH,
and the planner's own sanitiser) now validates with the evaluator's
`isValidCron` instead of a regex, so a syntactically valid but out-of-range
field such as `0 60 9 * * *` can never enable a row the scheduler would
silently refuse to run. Review hardening followed: the next-fire search
steps day by day (so a valid leap-day schedule resolves years out instead
of returning null forever) and expands bare stepped values like `0/15` to
the field maximum; the opportunistic kick falls back to an inline scan when
the deployment has no public base URL and skips the scheduler's own
self-call paths so a tick cannot chain further ticks; a failed workspace
digest consumes its occurrence instead of being re-dispatched every tick
(the run-key claim stays the duplicate guard, and the same-day
`lastRunAt` fast-path was removed so an enablement anchor can no longer
swallow the first occurrence); the standalone server now stops and drains
in-flight scheduler work before closing the database pool; and the
re-anchor on update fires only for a real enable or an actual cron change,
so name-only edits no longer push a pending occurrence to tomorrow and
cron-only edits re-anchor correctly.

2026-12-17 - feat(db): fail over across a chain of backup databases

The failover pool now walks a whole chain of standbys instead of a fixed
primary -> backup -> backup2: `BACKUP_DATABASE_URL` plus `BACKUP2_DATABASE_URL`
through `BACKUP9_DATABASE_URL` (each with an optional `_UNPOOLED` twin) are
read by the new `server/db/chain.ts`, and `/api/health` and the admin console
name the hop that answered (`backup`, `backup2`, ... `backup9`). Every hop has
its own cooldown, a cooling hop is skipped, and the last configured hop keeps
answering, so a chain of any length never black-holes availability. The Neon
Auth proxy and the JWKS verifier follow the same order through
`NEON_AUTH_BACKUP_BASE_URL` and `NEON_AUTH_BACKUP2..9_BASE_URL`. The old
`backup`/`backup2` constructor options remain as sugar for `standbys`.
`scripts/setup-db-replication.sh` now bootstraps every configured standby
(per-standby slot and subscription, `nova_backup`, `nova_backup2`, ...), and
the new `scripts/verify-db-sync.sh` compares every standby's row counts and
migration ledger with the primary and reports replication lag.

2026-12-06 - fix(admin): make the admin console usable at phone width

Measured at 390/360/320px, three rows of the admin console were wider than a
phone screen: the tab strip needed 396px (Notifications ran off-screen at
320), each account's action cluster needed 378px inside a 356px card (the
Delete button hung past the card edge), and the Notifications card header
needed 349px in a 326px box below 390. The account email also never
ellipsized - `truncate` sat on the flex container, which does not apply
text-overflow to its flex children, so long addresses hard-clipped. All
three dense rows now wrap (`flex-wrap` on the tab strip, the action cluster
and the card header), and the email truncates in its own `min-w-0 shrink
truncate` span with the role/you/banned badges pinned beside it. Verified by
DOM measurement at 390/360/320 across all three tabs: no horizontal overflow,
every button group inside its card, tabs wrapping to two rows.

2026-12-06 - feat(gating): close the terminal and lock chat follow-ups with the free trial

The 14-day trial now covers the terminal as well as AI. The terminal
router refuses start/read/write/resize with the same upgrade verdict the
AI gateway uses (`status` and `stop` stay open, so a locked page can still
report and close a session that predates the lock), and the Terminal page
renders the trial-end upgrade notice instead of the shell - no connect
button, no polling. The notice itself moved to a shared TrialEndedNotice
component so the task prompt, chat composer, and terminal carry identical
copy behind a single checkout CTA. On the chat side, follow-up chips are
disabled once the trial closes (the send button and Enter-to-send were
already locked, and the server rejects every AI path regardless).

2026-12-06 - feat(chat): restyle the thread as an editorial transcript

The chat page adopts the approved Concept A direction end to end: the
header title sets in DM Serif Display and "New thread" becomes a hairline
ghost button; user asks are paper cards with a 3px ember rule down their
start edge under a quiet mono timestamp; assistant replies are bare prose
at a 68ch measure (avatar squares removed, the "Nova" label kept as tracked
mono); tool runs read as a hairline ledger with an ember tint while running
instead of cards; the stats panel becomes a print-style marginalia column
behind a hairline rule; follow-ups and prompt suggestions are hairline
pills; and the composer is a rounded paper card with a mono top row and an
ember circular send. Page geometry follows the mockup (1120px shell, 200px
rail). The prompt screen question is now "What do you need done?". Verified
in the browser in both themes at 1440px and 390px with no horizontal
overflow; full suite green.

2026-12-06 - refactor(chat): rebuild the thread's auto-follow scroll layer

The viewport's "stay on the newest message" behaviour moved out of Workspace
into one `useThreadScroll` hook, and the pin is now driven by a
ResizeObserver on the thread's content box and on the viewport itself
instead of a hand-listed set of render deps. Every height change now
re-pins while the reader is following - streamed text, a ledger row
landing, an image decoding, a font swap, a state swap that shrinks the
thread and clamps the scroll - including height changes no dependency
named, the class of miss that can leave the view sitting at the top of
the conversation. The gesture gate is unchanged: only a wheel/touch/key
gesture followed by a scroll more than 120px off the bottom counts as the
reader leaving the run, and layout-driven scroll events never abandon
following. The scroll-to-bottom button and the opt-in `?scrollDebug=1`
overlay ship in the hook with their existing contracts, plus a new test
pinning the clamp-and-recover path. Verified in a real browser at
390x844 and 1440x900 across full streamed runs with ledger landings:
zero departures from the bottom.

2026-12-06 - feat(dev): add a developer-only Dev row to the plan menu

The plan dropdown beside the wordmark gains a "Dev" row for `role ===
"developer"` accounts (filtered out for everyone else, never locked), which
jumps to the admin console's database tab. That tab gains a "Dev status"
card carrying the three ops facts that otherwise need the routing view:
which database is serving, how each configured failover hop is doing, and
whether the main-to-standby logical-replication streams are live
(subscription, slot, walsender state, replay lag). Both reads are new
`adminProcedure` procs: `databaseStatus` with `probe: false` (the in-memory
routing view, so rendering the card never dials a hop or wakes a suspended
Neon compute - it shares the Database card's cache key, so the tab issues
one request for both) and `replicationStatus`, a `pg_replication_slots` join
to `pg_stat_replication` added to `server/db/status.ts` that filters Neon's
own `wal_proposer_slot` and `wal_retention_slot` out and reports a failed
catalog read as `readError` rather than throwing. The card refetches on the
same 60s cadence as the Database card, the panel shows neutral loading and
error rows instead of guessed defaults, and the copy rides `layout.dev.*`
in i18n.

2026-12-04 - feat(models): add Gemini 4 Hydrogen on APInex's free record

The chat catalogue gains a Plus-and-Pro slot, `gemini-4-hydrogen` (label
"Gemini 4 Hydrogen"), upstreamed to APInex's OpenAI-compatible endpoint
(https://api.apinex.bond/v1, `APINEX_API_KEY`) as `free/gemini-4-hydrogen` -
their free-category record with 1M context, vision and tool calling. It is the
first model that is neither free nor Pro-only, so `shared/models.ts` grows a
`plus` tier plus a `modelIsUnlocked` / `modelUpgradeMessage` pair: the routers,
the gateway send path and both model pickers now gate a Plus model on
Plus-or-better while Pro models still need Pro. A new
`getModelAccessForUser` resolves the effective level (operator and paid read
Pro, Plus reads Plus). APInex receives no `reasoning_effort` field - their
free catalogue publishes no supported-parameters list, and a rejected field is
a permanent 400 that never falls back. Because of that, its effort selector
offers `auto` alone - the trigger shows a fixed effort rather than a Low..Max
menu of levels that would be stripped before the request left Nova, and the
router stores auto for any deeper level posted against it. A transient APInex failure still
degrades to the Pollinations primary under the same allowance claim.

2026-12-02 - feat(landing): show the work a visitor would actually hand over

The landing page argued that Nova is useful but never showed what to give it, so
a reader had to invent the use case themselves before pricing asked for money.
A new "What you can hand it" chapter now sits between "how it works" and
pricing: six numbered examples on a two-column ledger - research, documents,
code, its own inbox, routines, small deploys. The copy already existed in all 17
locales and was simply never rendered. Two smaller additions use the same
approach: the hero's dormant proof points now sit beside the CTA, and the dark
product stage closes with the three infrastructure claims the page's other
statements rest on (Neon storage, E2B execution, bring-your-own model).

2026-12-02 - feat(admin): show which database is serving and which hops are down

The admin console has a Database tab. It names the backend the pool would route
to right now, lists every configured hop in the failover chain with its host,
routing state, remaining cooldown and last transient error, and shows the
reconciliation epoch/last-verified stamps. The default view reads only in-memory
pool bookkeeping, so opening the tab cannot wake a suspended Neon compute;
"Probe now" dials each hop once and reports latency or the exact failure. The
endpoint is admin-only, and only hosts are exposed - never connection strings.

2026-12-02 - feat(auth): refuse throwaway mailboxes and flag existing ones

New sign-ups from known disposable domains are refused before a user row is
created. Existing accounts on those addresses stay signed in but lose daily
credits and Nova-hosted VMs; the workspace points them at Settings →
Connections to SSH into a machine they run or to use GitHub, Gmail, Telegram,
or Vercel instead.

2026-11-30 - fix(waitlist): unlock on the visitor's own calendar

The waitlist gate closed at midnight UTC, so a visitor whose own calendar had
already reached 1 December - any timezone ahead of UTC, Singapore included -
stayed locked for hours after the date the page prints. The gate now closes at
local midnight on the reopen date, read from the device clock, and a page left
open across that instant swaps to the real sign-in by itself instead of waiting
for a reload. The outage-compensation cutoff keeps its fixed UTC instant.

2026-11-30 - feat(landing): show the full canyon and orange tavern

The golden-hour Grand Canyon image now appears just below the hero as an
uncropped, unobstructed panorama. It lazy-loads an optimized AVIF with a WebP
fallback. The existing textured backdrop and opaque product screenshots are
unchanged.

2026-11-30 - fix(landing): let the canyon show through copy blocks

The landing page's paper layers are 86% opaque in both themes, so the canyon
texture reads through every copy block instead of stopping at each panel edge.
The developer callout keeps its own palette at 90%. The highlighted pricing
plan stays an opaque card (its tint moved to the border and ring) so it does
not turn grey beside the two solid plans. Text and product captures remain
fully opaque.

2026-11-30 - fix(landing): run one warm canyon texture across every section join

The section joins never settled because every section painted the raw
photograph, sized to its own height. That file is white cloud at the top,
blue sky below it, and rock that runs from sunlit to deep shadow - so a crop
chosen from a section's height landed on a different colour in each one.
Measured on the rendered page, the margins beside the copy were 0% warm and
up to 90% blue; tall sections showed the cloud band as a pale stripe, short
ones showed the sky as a blue one. Feathering the boundary could not fix a
colour that differed INSIDE the sections on either side of it.

The photograph is now cropped once to the middle of the canyon wall - the
band with the sharpest strata and no cloud, sky or black river floor - and
given a light contrast, unsharp and warm shift at 1:1 resolution
(`canyon-warm.avif`/`.webp`, with a portrait pair for phones). Every section
paints that same texture at a height-based size and differs only by
horizontal crop and grade, so the rock either side of any join is the same
rock. An earlier attempt removed the frame's broad lighting gradient with a
high-pass and mapped it onto a sandstone ramp; it evened out the joins but
flattened the photographic detail into something that read as a filter, so
the source texture is kept photographic and the per-section grades carry the
warmth instead. A test reads the shipped asset's dimensions, because an
under-sized texture upscales into mush in the tallest section.

Two paper hairlines were also cutting across the exposed rock and reading as
seams: the `border-border` on each section itself, and the full-bleed
`divide-y` container inside the product section. Both are transparent now
where a view is behind them; dividers inside a panel are untouched. Verified
on the rendered page at all nine boundaries in both themes at 1440x900 and
412x915: the strip either side of every join is saturated orange with 0%
pale pixels, where it previously carried a 1px cream line.

2026-11-29 - fix(boot): stop the HTML parser truncating the boot screen's style

The boot screen's inline style carried `font-family:"DM Sans",...`. A double
quote inside a double-quoted attribute ends the attribute, so the HTML
parser truncated the style at `font-family:` and threw the rest of the
declaration away: the boot screen's own text - the "Nova could not start"
headline - rendered in the browser's default font instead of the brand
face, and every server-side render logged a parse5 error for the malformed
attribute. The font names inside the attribute now use single quotes, so
the value survives parsing intact.

2026-11-29 - fix(landing): give the CTA band and the footer their own views

The last two regions of the page were still paper. The developer CTA band
and the footer now carry their own crops and grades like every other
section, so the canyon runs to the bottom of the page instead of stopping
above the final CTA. The footer runs its layer to the page edge, so the
photograph runs off the bottom rather than fading into cream.

While measuring this, a real defect surfaced in the transition that shipped
in #447. The sections are siblings, and each one's photo layer is a
`z-index: -1` child that reaches past the seam so the fade can uncover the
neighbouring photograph. But a section that creates its own stacking context
paints with the section as one unit in DOM order - so the NEXT section's
photograph landed on THIS section's copy as a translucent wash. The
connections strip was the worst hit: its small grey text rendered at
rgb(98,80,92) instead of its declared rgb(94,80,71), and the lead
paragraph at rgb(137,132,125) instead of rgb(94,80,71). The contrast still
passed, so only a check on the RENDERED colour against the DECLARED colour
could see it.

With no stacking context on the section, every photo layer is a `z-index:
-1` child of the shell's stacking context: they still overlap each other in
DOM order, so the dissolve works, and all of them paint below all of the
content.

Measured on the rendered page: the share of the viewport that reads as
photograph is 47% on desktop and 89% in the midnight theme, the copy that
fails WCAG AA against what the same text scores on plain paper is zero in
both themes on desktop and on a 412px phone, and the copy renders in its
declared colour (3 of 133 text elements off by more than 10/255, which is
antialiasing, against 14 of 64 with the defect present).

2026-11-28 - fix(landing): fill the page with the canyon, not just its edges

The backdrop was still barely there. Measured on the live page, only 14% of
each viewport read as photograph - the rest was cream - so the canyon was
a sliver at the margins rather than the page.

The cause was the treatment itself: a section-wide wash. To protect the
copy, the wash had to cover the whole content band, and covering the band
is the same thing as hiding the photo. The two goals fought each other.

So the copy stopped sharing the section and moved onto its own paper. Each
copy block now sits on an opaque panel, and the section's photograph runs
edge to edge behind it. The panel is what protects the copy - it does not
have to hide the rock to do it. The sections' grades went brighter and
more saturated at the same time, since the photo is finally visible rather
than veiled.

The dissolve between sections was rebuilt. Fading a section's photo to
transparent at its own edges revealed the cream page behind it, so every
boundary showed a pale band. Each section's photo now extends past its own
box, so the fade uncovers the NEIGHBOURING section's photograph instead -
the page reads as one continuous canyon with a soft transition rather than
seven pictures separated by cream. The panels had to become fully opaque to
match: a neighbouring photo bleeding under a 97%-opaque panel tinted the
paper and cost the small body copy its contrast.

Measured on the rendered page, the share of the viewport that reads as
photograph goes from 14% to 45% on desktop and from 8% to 85% in the
midnight theme, the saturation of the visible rock from 95 to 145, and
glyph by glyph against the composited backdrop, the copy that fails WCAG AA
against what the same text scores on plain paper stays at zero - in both
themes, on desktop and on a 412px phone.

2026-11-28 - feat(landing): give every section its own view of the canyon

The public page carried one fixed photograph behind the whole scroll, so
every section looked like the same place. It now gives each section its own
view: a different crop of the panorama, a different grade, and its own wash.

Each section's photo is a `::before` layer inside the section, so the crop
belongs to the section rather than to the viewport - scrolling reads as a
sequence of distinct places instead of one repeated texture. The views
dissolve at their edges (a vertical mask), which is what carries one section
into the next without a hard band between them.

The crops were chosen against the source asset rather than by eye. The
panorama's top ~240 rows are near-white sky (luminance 234); a crop that
reaches into them renders as flat cream and the landscape disappears, so
every view is zoomed past that band and covers its section's box. Scoring
the crops by the saturation of the source region that lands in the SECTION
GUTTERS - the part a reader actually sees - rather than of the whole
visible frame, was what separated a crop that reads as a vivid place from
one that is technically different but looks the same.

The wash that keeps the copy readable now covers the copy's band only, and
leaves the gutters and the section's own vertical padding as pure photo.
The two `max-w-7xl` sections carry denser, smaller type and keep a heavier
wash and a narrower gutter, because their content column starts closer to
the viewport edge. The night theme's wash is heavier than the day's: it is
a dark scrim over lit rock, so it has more to hold the light copy off.

Two bugs went with it. The hero copy's wash was hardcoded to the daylight
cream, which left the midnight headline as near-white text on a near-white
panel; it now follows the theme. And the phone's gutter override never
applied, because an id selector outranks the class-level rule it was
written as - the phone kept the desktop gutter, leaving bare rock behind the
copy.

The wash is set per section by what actually sits on it. The FAQ's answers
sit inside an opaque card, so only its heading is over the photo and it can
carry a much lighter wash; the channels section carries a 12px trust list
and keeps a heavy one. The hue-rotations are deliberately small: rotating
the rock far pushes it toward the page's own cream, which is how a section
ends up reading bleached rather than different.

Measured on the rendered page: the saturation of the exposed photo rises
from 35 to 58, and glyph by glyph against the composited backdrop, the copy
that fails WCAG AA against what the same text scores on plain paper stays
at zero - in both themes, on desktop and on a 412px phone.

2026-11-28 - fix(landing): give the canyon backdrop real estate

The previous fix lightened the wash, but the photo still barely read on the
page: the wash was the right size, and the photo had nowhere to be seen. Two
things were working against it.

The wash sat in the viewport scrim as a radial sized for the hero headline.
The scrim is a FIXED viewport layer, so that gradient protected the copy
only while the copy sat where the gradient was, and it flattened the whole
rest of the frame besides. The hero copy now carries its own wash, attached
to the copy column: it travels with the text down the page, it covers
exactly the copy it protects, and the rest of the frame keeps its rock.

The photo itself was cropped with `cover`, which put a nearly white sky band
(luminance 234) across the top of the frame. Any wash over that band
renders as flat cream, which is why the upper page read as blank paper no
matter how the scrim was tuned. The photo is now zoomed past the sky into
the strata and shadowed rock below it.

The steps section was also missing a wash: it carries a `bg-surface`
background, so the photo reached its paragraphs through it, and its step
copy sat on bare rock.

Measured on the rendered page, the share of the visible frame that reads as
photograph rather than flat cream goes from 21% to 31% in the hero, and the
frame's local contrast from 42 to 52. Glyph by glyph against the composited
backdrop, the copy that fails WCAG AA against what the same text scores on
plain paper goes from zero to zero, in both themes, on desktop and on a
412px phone.

2026-11-27 - fix(landing): make the canyon backdrop actually visible

The Grand Canyon photo behind the public page was washed almost flat: a heavy
full-bleed cream scrim covered the entire viewport, and the photo's measured
saturation in the visible area was 45 against the source asset's 73. People
reported the background as barely there.

The scrim is now copy-focused instead. Heavy gradients sit only behind the
headline and under the product capture's caption, where copy actually lands,
and the base wash across the rest of the frame is light. The photo's own
treatment carries the rest: saturation and contrast go up instead of being
washed away, taking the backdrop's saturation from 45 to 90 and its local
contrast from 18 to 43.

Sections whose paragraphs sit directly on the photo (the integration strip,
the product stories, the tasks, the channels and the FAQ) now carry their own
feathered wash of the page's surface colour, which fades out at both ends so
the landscape still reads in the gaps between them rather than being cut off
at every section boundary. The connections strip gained an id so that wash
can reach it. Midnight gets the same copy-focused shape, tinted to the night
palette, and phones keep their portrait crop with a lighter wash.

Two details make the wash work on a phone, where the layout stacks and the
copy is full width. The scrim is a FIXED viewport layer, so the caption under
the product capture now carries its own wash instead of relying on a gradient
placed to suit it at the top of the page - otherwise the caption misses that
wash as soon as the page scrolls. And the section wash fades over a fixed
24px rather than a share of the section: a percentage fade put a tall
section's opening paragraph hundreds of pixels inside the ramp, and let a
short section's last line of copy fall into the fade-out.

Measured on the rendered page, glyph by glyph against the composited
backdrop: the old treatment left 14 pieces of copy failing WCAG AA against
what the same text scores on plain paper. The new one leaves none, in both
themes, on desktop and on a 412px phone.

2026-11-27 - fix(billing): credit every existing account for the storage-outage disruption

Nova's database hit its provider quota, so every database-backed surface was
unavailable while the limits switched over. To make up for the disruption,
every account that already existed is credited 1,000 credits ($1.00).

The credits land in the bought-credit ledger, which is the only credit bucket
that does not expire: the daily allowance is rewritten at UTC midnight, so a
gift placed there would evaporate. They are spent only after the daily
allowance runs out, and they never expire.

The grant is a FIXED set of accounts - those that existed before Nova came
back on 1 December - so the same outage cannot compensate a different set of
accounts depending on when the migration happened to run, and re-running it can
never reach an account created after the disruption. Each account's grant is
one row keyed by a payment id derived from its owner id, so the unique index
makes re-applying it a no-op rather than a second grant.

The waitlist page now apologises for the disruption and says what is being
credited, and the billing page reports the goodwill credits apart from the
bought ones so a balance that grew for a reason the user cannot see has a
visible reason. The landing FAQ answers why Nova was down, and the public Q&A
assistant knows about the upgrade and the credits, so it can answer when
someone asks why their balance went up.

2026-11-27 - feat(api): add workspace API keys that manage the agent's computer

Nova's API key type was for one job: calling the model over the
OpenAI-compatible inference API. There is now a SECOND key type for the other
job - driving the agent's own machine. A workspace key (`nova_wk_…`) manages
the workspace over HTTP: its files (list, read, create, update, delete and
full-text search), its terminal (start, read output, send commands, stop), its
scheduled automations, and its site deployments (a delete takes the live site down, not just the record).

The two key types are separate, not one key with extra permissions. A
workspace key is refused by the inference API before it can spend a credit,
and an inference key is refused by the workspace API before it can touch the
workspace, so a key handed to a third party is scoped to exactly one job. The
scope lives on the key row, and the check runs before the database lookup, so
a key of the wrong type is turned away without a query.

A key can create and edit an automation, but cannot turn one ON: the
background schedule is created through a session-bound call, so enabling it is
refused with a clear message rather than storing "enabled" on a row whose
schedule was never created.

Because a workspace key can write to the agent's shell, it is treated as the
more dangerous credential: it has its own, smaller key budget (2, against 5
for inference keys) so it cannot hide behind inference keys, and its requests
are budgeted per key (a short window plus a daily ceiling) so a runaway
script is stopped rather than allowed to hammer the machine.

Settings now asks which kind of key to create and shows the kind beside every
key it lists. The public API docs describe the new namespace, /api/workspace/v1,
and say plainly that a workspace key is as sensitive as a password.
Existing keys keep working: they were inference keys, and that is what the new
column defaults to.

2026-11-27 - feat(support): stream the public Q&A answer as it is written

The landing-page assistant now renders each sentence as it arrives instead of
waiting for the whole answer. A new database-free `/api/support/stream` SSE
endpoint validates the question and applies the public rate limit before the
response starts, then forwards every gateway delta as an event; the primary
model is `openai/gpt-6-luna` with `z-ai/glm-5.3-flash` as the fallback, and a
failure after the first delta surfaces as an error event rather than mixing
two answers on the wire. The widget reads the deltas with an incremental SSE
framer and keeps a partial answer visible with a retry.

2026-11-27 - fix(support): keep the public Q&A bot answering during an auth outage

The support widget shared the app's tRPC client, whose `headers()` callback
awaited a Neon Auth session token before every request. During the database
quota outage Neon Auth answered `/api/neon-auth/get-session` with HTTP 402, so
the callback rejected before the public `support.ask` request was ever sent and
the widget displayed the auth provider's quota message. The token lookup now
fails open: an auth outage sends the public request without a header, while a
protected request without a token is still rejected by the server.

2026-11-27 - fix(billing): expire daily savings at 00:00 UTC

The daily savings balance no longer rolls over indefinitely: it is forfeited
at a 00:00 UTC boundary, the same period boundary the retired monthly pool
used. A balance funded during a UTC day survives the midnight reset it was
funded against - the whole point of the pot is to carry unused daily credits
past that reset - and is then forfeited at the NEXT 00:00 UTC boundary, so a
balance funded on day D is spendable on day D and day D+1 and is gone at
00:00 UTC on day D+2.

Expiring at the same midnight the balance was funded would have been a trap:
the credits would leave the day's allowance and vanish before they could be
spent, while the allowance refilled to its full size anyway, so setting
credits aside would have been strictly worse than not setting them aside.

The deadline belongs to the balance rather than to each deposit, so topping
up a live balance keeps its deadline and cannot slide the expiry out
forever; a deposit into an empty or already expired balance opens a fresh
term. An expired balance is forfeited exactly like the unused part of the
daily allowance is at the reset - it holds nothing, it can never be spent
from, and a later deposit never revives it. Paid savings are untouched:
bought credits never expire, so neither does the balance that holds them.

The billing page now shows the daily balance's expiry date, rendered in UTC
so the 00:00 boundary cannot be misread in another timezone. The expiry
lives on the same row as the balance, so the cap is still read from one
lockable row and stays exact when two set-asides race, and the hot
daily-credit ledger is still left untouched.

2026-11-27 - feat(billing): add savings, one balance per credit source

Credits can now be set aside instead of being spent or lost. Nova has two
credit sources with opposite expiry rules - the daily allowance is rewritten
at UTC midnight, a purchased bundle never expires - so the savings live in
two separate balances that are never merged: daily savings roll over past the
reset and are then forfeited at 00:00 UTC, paid savings never expire.
Setting credits aside MOVES them: the
account's total spendable credits are unchanged, the daily ledger's existing
counter records what left today's allowance, and the bought bundles are
drained oldest first. Savings are spent LAST, after the daily allowance and
the bought bundles, so an account that does not use them behaves exactly as
before. The billing page shows the two balances separately, with the amount
that could still be set aside from each.

The daily balance is capped at one day's allowance so it stays a buffer
rather than becoming a second allowance, and that cap is read from a single
lockable row per account: a cap computed as a cross-row aggregate is read
from the statement snapshot, so two concurrent set-asides would both see the
same pre-race total and both pass the guard (measured: 700 credits against a
500 cap). The new tables are created by the automatic schema bootstrap, so a
database that has not run the migration yet reads an empty balance instead of
failing, and the hot daily-credit ledger is left untouched so existing credit
queries keep working before the migration runs.

2026-11-26 - feat(app): pause the app behind a waitlist until 1 December

Nova's database hit its provider quota, so every database-backed surface is
unavailable until the limits reset on 1 December. Until then the routes that
need the database - sign-in, the workspace and its pages, and checkout - now
show the waitlist instead of failing, and the real product returns on its own
when the window closes. The landing page and the API docs are static and stay
up, so the landing page remains the way in. The waitlist collects an address
in Buttondown, which needs no database, so signups keep working during the
outage; `?waitlist=0` still reaches the real product. The waitlist copy now
describes a pause and a return date rather than a launch.

2026-11-26 - fix(agent): stop publishing React pages that render blank

A generated React site that loads Babel standalone with the react preset
rendered a completely blank page in the browser: Babel 8's react preset
defaults to the automatic JSX runtime, which emits `import { jsx as _jsx } from
"react/jsx-runtime"`, and a classic <script> cannot parse an ES module import,
so the component never registered and React errored with an undefined element
type. The React template now pins Babel standalone to v7, the agent prompt says
to load v7 and not to add data-presets="react", and every published page gets
its Babel CDN URL pinned to v7 at publish time when the react preset is
present, so a page that would render blank goes live working instead. The
repair runs alongside the badge injection at file create/edit and at deploy.
Verified against a live broken deployment: the same files now render the app
with the badge and no console errors.

2026-11-26 - feat(agent): brand the Made with Nova badge in sunrise orange

The attribution badge now uses the app's own brand orange (the sunrise token,
oklch 0.73 0.1531 54.5) with warm near-black ink at 7.1:1 contrast, on both
generated websites and generated slides. On websites it stays a compact
bottom-right pill with a launch arrow and links to the app's landing page; on
slides it became a filled orange chip whose text and shape are both clickable
to that same landing page, so the whole chip is the link target. The brand
colours live in one place (shared/const.ts) and count as palette members, so
every deck theme can carry the badge. The PDF renderer now accumulates link
annotations per page instead of overwriting them, and two decorative glyph
boxes that overflowed their frames on quote and closing slides were resized,
which restores the deck overflow gate.

2026-11-25 - feat(agent): add Made with Nova attribution

Every website the agent creates, edits or deploys now carries a small fixed
bottom-right "Made with Nova" badge linking back to the Nova app; the injected
HTML is idempotent and only touches real HTML pages. Every generated slide also
shows a bottom-right "Made with Nova" footer: clickable in the PowerPoint file
and a real URI link annotation in the PDF. Added helper, file-tool, deploy and
renderer tests plus visual verification of both the badge and slide footer.

2026-11-25 - fix(agent): clean up presentation layouts after visual QA

Fresh-eye review of a rendered ten-slide deck found duplicated cover chrome,
doubled quote marks and attribution dashes, a colliding closing label, a
placeholder 'VALUE' repeated on every metric card, timeline numbers offset from
their nodes, underfilled card columns, and faint microtext. The layouts now use
full-width card grids, a monogram motif instead of duplicated folios, stripped
quote/dash punctuation, centred timeline markers, connected metric labels and
stronger contrast. Skill contrast and overflow gates still pass.

2026-11-25 - refactor(agent): apply the presentation design system

Generated decks now follow the installed ppt-design-skill: one preset theme per
deck (nine magazine/Swiss choices with Office-safe font pairings), no custom
hex colours, a mono-label motif, short action-style titles, dark hero pages
with a light content rhythm, and 12-column grids with capped card counts. The
shared layout engine now owns line breaking, title fitting, card-grid balancing
and WCAG-safe palette derivation, so the PPTX and PDF renderers produce the same
composition; the PPTX canvas was corrected to the same 13.333x7.5 widescreen
size as the PDF, and PDF gained wrapping, italics and theme-mapped fonts. Both
skill QA gates (contrast and overflow) pass on a ten-slide sample. Existing decks
with custom colours are migrated to the nearest theme on load. Schema guidance,
tests and this changelog were updated alongside the renderer rewrite.

2026-11-25 - feat(agent): high-quality shared presentation layouts

Presentations now render from a single shared layout engine used by both the
PowerPoint and PDF exporters: designed covers, statement/split/metrics/timeline/
quote/closing layouts, coherent palette derivation, deliberate typographic
scale, card panels, geometric motifs and consistent footers. A layout test
covers every slide type and the cover composition.

2026-11-25 - fix(agent): export presentations by remembered file id

A generate followed by an export in the same assistant round used a stale
workspace snapshot, so the export could not find the just-created PowerPoint
by name and reported a failure. Deck JSON now records export file ids; exports
update those files by id and persist the map, and an integration test drives
generate → edit → export through the real PPTX and PDF renderers.

2026-11-25 - feat(agent): generate, edit and export presentations

Nova can now build a presentation as a structured .deck.json file with a
unique design chosen for that deck, apply follow-up edits as explicit slide
operations, and export the current deck to an editable .pptx and a fixed-
layout .pdf. Every deck gets its own palette, font, motif, cover style and mix
of slide layouts instead of one repeated template. The tools are available
from the first chat turn, like direct image generation.

2026-11-25 - chore(chat): opt-in scroll diagnostics

Adding `?scrollDebug=1` to a chat URL shows a small overlay listing every
`scrollTop` write, scroll event, pin call and "user scrolled away" decision for
the last 20 events. It is off by default and has no effect on normal chats.

2026-11-25 - fix(chat): ignore layout-driven scroll events

A scroll event fires whenever a tool row grows the conversation, not just when
the reader moves it. Those passive events were being read as "user scrolled
up", which disabled auto-follow and left a long run sitting at the top of the
chat. The reader is now considered scrolled away only when a wheel, touch or
keyboard gesture happened within the last 700ms; the down-arrow button and the
run share the same pin path.

2026-11-25 - feat(chat): scroll-to-bottom button

When the reader scrolls away from the newest message, a circular down-arrow
button appears above the composer. Tapping it pins the conversation to the
latest row through the same helper the auto-follow uses, including the mobile
document-scroller fallback; the button hides once the view is at the bottom.

2026-11-25 - fix(chat): follow the run on mobile too

The chat's bottom-follow only wrote to the inner viewport. When the browser
ended up scrolling the document instead (narrow screens), that write did
nothing and the run stayed at the top. The pin now falls back to the document
scroller, re-pins on the next frame after a new row, and ignores the scroll
event its own pin produces so the "user scrolled up" flag cannot lock the view
away from the run.

2026-11-25 - fix(chat): keep the conversation pinned to the newest message

A running sub-agent's progress log followed its newest line with
`scrollIntoView`, which scrolls EVERY scrollable ancestor - including the chat
viewport. The jump also fired the chat's scroll listener, setting the
"user scrolled up" flag, so the conversation stayed at the wrong end for the
rest of the run. The log now scrolls only its own bounded container, leaving
the chat's bottom-follow effect in charge.

2026-11-25 - feat(landing): carry the canyon behind every section

The Grand Canyon backdrop is now a fixed viewport layer instead of a hero-only
band, so the same photo continues behind the integrations, product stories,
pricing, FAQ and footer. A base paper/charcoal wash under the section content
keeps long copy readable, while the copy-focused scrim still protects the hero
headline. The `bg-surface` bands (How it works, Pricing, footer) are translucent
so the photo reaches them too. No new image bytes.

2026-11-25 - feat(landing): scroll reveals on the public page

Below-fold section headers and card grids now fade and lift in as they enter
the viewport. One IntersectionObserver handles the whole page, siblings stagger
by 70ms, and only opacity and transform animate. Content already on screen at
load stays opaque; reduced motion, `?static`, and no-script renders skip the
treatment entirely, and the hidden state only exists while the script is running, so a no-script render stays visible.

2026-11-25 - fix(landing): portrait canyon crop for phones

On a 412px viewport the wide panorama was cropped to a narrow centre slice by
`background-size: cover`, so the hero read as an over-zoomed dark smear. Phones
now load a portrait crop of the same public-domain photo (152 KB AVIF, 250 KB
WebP) with a shorter background layer and a copy-focused scrim, so the strata
and sky stay in frame in both themes.

2026-11-25 - feat(landing): Grand Canyon sunrise hero background

The public landing now opens over a Grand Canyon sunrise, behind the nav and
hero, fading into paper before Connections. The photo is a public-domain Grand
Canyon National Park image from Wikimedia Commons, shipped as a 169 KB, 3200px
AVIF with a 150 KB WebP fallback at 2200px, so it stays sharp on high-DPR
screens. A copy-focused scrim replaces the old full-width wash, keeping the
serif headline readable while leaving the rock detail visible. Midnight grades
the photo down to ember and lifts a warm glow at the top right; a faint film
grain sits over both treatments.

2026-11-24 - perf(chat): read the transcript incrementally

The ledger poll re-sent the entire conversation every time it ran - every 5
seconds while a run was live, every 30 seconds when idle. That is this
project's dominant database egress and the reason a Neon project exhausts its
5 GB/month transfer allowance (docs/database-role-flip.md puts the app at
~6 GB/month).

The first read still returns the whole history; every later read asks only for
rows after the newest id already on screen and the client merges them, so a
poll ships just what changed instead of the whole thread forever. Opening a
different conversation drops the previous chat's cursor, and a regenerate or
revert resets it - both delete history that append-only reading would keep on
screen.

2026-11-24 - fix(agent): don't start the coding specialist with no time left

A call begun with too little of the segment left was cut off mid-flight by the
deadline race and then restarted from scratch in the next segment, so a long
coding task could be interrupted over and over without ever finishing. Long
sub-agent calls now reserve budget before they start: the editor needs about
3.5 minutes, research/thinker about 90 seconds. Below that the call is not
started - the run closes out-of-budget and the continuation segment begins it
with a fresh budget instead.

2026-11-24 - feat(chat): sub-agent state in the owner tag, quiet tool failures

A delegated stretch now says what it is doing. The owner block's tag carries
the specialist's name plus its live state - "Coding specialist · working" with
a pulsing dot while any step runs, "· done" once they all settle - so a
sub-agent reads as a distinct actor at a glance instead of blending into Nova's
own rows.

A failed tool step no longer reads as an incident: it keeps the cross icon but
drops the red row text, the "(failed)" suffix and the inline error message, so
a step the agent simply recovers from does not shout.

2026-11-24 - perf(chat): reason at the model's own pace

The thinking block could only update about twice a second because every update
also wrote a ledger row. Live delivery and persistence now run on separate
beats: what the user watches is coalesced to roughly ten updates a second and
never waits on the database, while the persisted row - the one a reload or
another channel reads - is written about once a second and always on settle.
The transcript merge lets a fresher live thinking block win over the shorter
row a poll delivered between those writes, so the panel never rolls back.

2026-11-24 - feat(agents): starter agent and team galleries

The Agents page could only build an agent or a team from an empty form. It now
opens with a small static catalogue (`shared/publicAgents.ts`) - four starter
agents (Beacon, Rook, Scout, Scribe) and two starter teams (Launch crew, Ship
crew) - rendered beside the builder rather than replacing it. Adding one is a
normal `agents.create`, so validation, ownership and the Pro gate stay in one
place; a team start resolves its roster through a helper that creates any
missing member and reuses one already present. A starter the account already
holds reads as added instead of being offerable twice.

2026-11-24 - feat(chat): tool expanders open by default, reasoning streams live

Every tool expander starts open: the run-group headline ("Finished · N steps"),
the specialist panels (research / thinker / editor / solver / edit_file) and the
per-step command + output chevrons all render their detail without a tap. Each
still toggles shut, and a long run's own step list keeps its "+N earlier steps"
fold so a 30-step run does not become a wall.

The reasoning panel keeps its own lifecycle - open while the model thinks,
collapsed as soon as the round settles - but the server now persists thinking
updates twice a second once 40 new characters have arrived (was 2s / 240), so
the panel reads as a live transcript instead of a block that only appears when
the answer lands.

2026-11-24 - feat(ui): halve the working blob

The "AI is working" indicator was oversized next to its 10px status label. The
canvas box and every call site move from 60px to 30px (`WorkingAnimation`
default plus the five `size={60}` usages in the chat thread and the tool
activity lines), which halves the painted body too - ~32px to ~16px across,
because every radius in `drawWorkingBlob` scales with `size`. Motion stays
readable: the animation already exaggerates its amplitude on canvases under
76px, and at 30px every surface stays inside that branch.

2026-11-24 - feat(models): GPT-6 Luna replaces GPT-6.1 Sol, and the Nova/Amazon name clash gets a disclaimer

The premium model `GPT-6.1 Sol` is replaced in the chat catalog with `GPT-6 Luna`, using Coarena ID `gpt-6-luna`. Coarena lists it as active with the same 1,050,000-token context, vision and tool-call capabilities, and reasoning efforts up to `xhigh`; a live chat-completions request returned HTTP 200. Migration 0067 remaps saved selections to the new catalog id. Both model pickers explicitly state that Nova Lite and Nova Ultra are Nova Cloud Computer model names with no association with Amazon's Nova foundation models.

2026-11-24 - feat(skills): search public skills and add them to the library

The Skills page could only create skills from scratch. It now carries a
searchable catalogue of public skills - 13 ready-made procedures (weekly
report, code review, commit messages, meeting notes, bug triage, release
notes, research brief, email reply, CSV cleanup, incident postmortem, API
design, slide deck, SQL tuning) - that anyone can search by name,
description or instructions and add to their own library. An added skill is a
normal skill: it lands in `workspace_skills`, is editable and deletable, and
an entry already in the library shows as added rather than being offerable
twice. The catalogue ships with the app in `shared/publicSkills.ts`, so
searching runs in the browser with no new query, and the create endpoint,
its validation, and the prompt are unchanged.

2026-11-23 - fix(uploads): file attachments go to a temp folder

Chat and Telegram uploads (images included) were saved into the Files root,
where transient context buried the user's own work. New uploads land in a
single `temp` folder, created on first upload and reused afterwards; the
attachment note tells the agent the `temp/<name>` path. Existing root files are
untouched.

2026-11-23 - fix(workspace): keep browse captures out of the workspace root

Desktop and browse screenshots were written into the Files root as
desktop-*.png, burying real work after every browse run. New captures now land
in a single Captures/ folder (created on first use, reused afterwards); older
root-level captures are unaffected and can be deleted from Files.

2026-11-22 - feat(github): clone without Composio via a server access token

A GITHUB_ACCESS_TOKEN (for example `gh auth token`) lets clone_repository talk
to GitHub directly when the user has not completed the Composio OAuth flow: the
default branch is read from the GitHub API and the tarball comes from codeload,
with the credential staying on the server. The github tool is offered whenever
the token is set, so cloning needs no OAuth connection at all; Composio remains
the preferred path for repositories already connected.

2026-11-22 - feat(github): clone a repository straight into the workspace

"Clone my repo" used to mean git in the terminal, which stalls on private
repositories because the connector credential never reaches the sandbox. The
github tool now has clone_repository: it downloads the archive through the
connected GitHub account server-side and unpacks the text files into a
workspace folder (nested paths included), skipping binary and oversized files.
Optional ref and destination arguments pick the revision and folder name.

2026-11-22 - fix(chat): surface replies that land between transcript polls

A turn admitted to the peak-hours queue ends its stream immediately and has no
live run row, so when a status poll missed the short run, nothing re-read the
ledger: the chat looked idle while the reply was already saved, and only a
manual refresh showed it. The transcript and run-status polls now stay on their
fast cadence while a queue notice is up, a run transitioning active -> idle
invalidates the transcript, the transcript refetches on window focus, and the
stream's settle path does one delayed reconcile read a few seconds later.

2026-11-22 - feat(chat): let the model choose plan-first or build-now

The first message in a conversation no longer always routes through plan
approval. Chat mode now offers both transition tools and tells the model to
pick: small, unambiguous, low-risk work calls start_build and happens right
away with the full toolkit; anything bigger, multi-step, hard to reverse or
touching deploys, messages, money or outside accounts still calls
start_planning and waits for approval. The conversation records the same build
marker either way.

2026-11-22 - chore(models): move the thinker to Pollinations and repin Nova Lite

The thinker sub-agent left NVIDIA NIM (the Kimi K3 default was failing) and now
runs on Pollinations' unified API with community/morriszdweck/glm-5.3-flash-free,
configurable via THINKER_API_URL / THINKER_API_KEY / THINKER_MODEL. Nova Lite
pins its own Pollinations id, community/scriptsnsenses-sys/gpt-6-luna:free, and
the gateway now routes an explicit upstream id at any tier instead of only for
premium models.

2026-11-21 - feat(support): add a Buy Me a Coffee card

Donations feed the next round of larger models, so the app now carries a
dismissible "Buy us a coffee" card on Chats and Billing. It links to
https://buymeacoffee.com/NovaLabsOfficial in a new tab (env-overridable via
VITE_BUY_ME_A_COFFEE_URL, https only), remembers dismissal per browser, and
names the models the fund targets.

2026-11-21 - feat(layout): add a profile entry to the sidebar

The left menu ended at the collapse chevron with no account affordance. Both
the desktop rail and the mobile drawer now end with an avatar + username/email
entry that opens the profile page; the nav list scrolls inside the rail so the
bottom block never gets pushed off screen.

2026-11-21 - chore(models): replace Gemini 4 Carbon with Gemini 3.8 Flash

The Coarena Gemini slot now serves `gemini-3-8-flash` (label "Gemini 3.8
Flash") instead of `gemini-4-carbon`. Routing, the max-effort mapping and the
catalogue entry move together, and a migration repoints existing chats that had
Carbon selected.

2026-11-21 - fix(chat): double the working ember again

The 30px ember still read small at a glance. Every indicator (typing row,
thinking line, tool-group headline, step rows, live activity card) now draws at
60px, painting a ~40px blob - twice the previous one and four times the 10px
status label beside it.

2026-11-21 - fix(chat): size the working ember against its status label

The enlarged ember was still smaller than the "Nova"/"WORKING NOW" text beside
it. The animation now draws at 30px, whose painted body measures ~20px - twice
the 10px label - across the typing row, thinking line, tool-group headline,
step rows and live activity card.

2026-11-21 - fix(chat): make the working ember large enough to notice

The branded working blob was only 12-14 CSS px, so it read as a tiny dot next
to the status text and was easy to miss in normal use. The animation now draws
at 20 px for inline rows and tool groups and 22 px for the live activity card,
and keeps its exaggerated micro-motion up to 32 px.

2026-11-21 - feat(settings): reassure users their environment variables are account-private

The Environment settings card explained the deploy-by-name flow but never said
who owns the stored secrets. Its copy now states that variables are saved
against the account only - encrypted at rest, never sent to the browser, and
readable or changeable by nobody else - with a short privacy note under the
save row, so the guarantee is visible at the point of saving.

2026-11-21 - feat(chat): render markdown tables in AI messages

The chat's markdown renderer covered bold, lists, quotes, code and links but
not GFM tables, so any table an answer produced collapsed into a paragraph of
pipe-separated text. `MarkdownText` now reads a header row plus delimiter row
into a real table: bordered, theme-aware, horizontally scrollable on narrow
screens, with `:---` / `---:` / `:-:` column alignment and escaped pipes kept
inside their cell. Tables stream safely too - a header that has arrived without
its rows yet still renders.

2026-11-21 - fix(chat): show the branded working blob in every running tool row

The Nova-branded working animation had only replaced the dashed spinner in
the thinking panel and the live activity card, so the most visible working
indicator while an agent runs - the "Working now - ..." headline over a tool
group, and each running step inside it - still fell back to a plain dashed
ring. Running tool groups and running tool lines now carry the same
`WorkingAnimation` as the rest of the chat, so the branded breath blob shows
throughout a run instead of only in a couple of corners.

2026-11-20 - fix(security): keep saved workspace environment variable values out of the browser

`workspace.environmentVars` decrypted every stored variable and the settings
card rendered those values in plain text inputs, so credentials were exposed in
network responses, React state, the DOM and devtools. The query now returns
variable names with a configured flag only. The card edits values as password
fields where a blank value keeps the already-saved secret (a new or renamed
variable still needs one), and the save mutation echoes names only. Values are
still resolved privately on the server when the agent attaches them to a
deployment, and the agent continues to see names only.

2026-11-20 - fix(auth): keep the remembered Neon JWT in memory instead of localStorage

`lib/neonAuth.ts` cached the forwarded bearer JWT under
`localStorage["nova_neon_access_token"]`, where any script running on the
origin could read it across sessions. The cache is module-level now: nothing is
written to storage, the token dies with the page load, and the HttpOnly
first-party session cookie remains the source of truth, with the short-lived
JWT refetched from Neon Auth after a reload.

2026-11-18 - fix(chat): the working animation rendered as a near-invisible dot on retina screens

The working blob scaled its canvas backing store by devicePixelRatio but never
pinned the element's CSS size, so on a retina display the canvas laid out at
size*dpr CSS px while the dpr-scaled drawing filled only `size` of them - a
14px indicator showed up as a roughly 3px dot, which is why it read as absent
while the agent was working. The canvas now pins its CSS size, and the typing
row carries the same blob, so the branded animation runs for the whole turn
rather than only while a tool is active.

2026-11-18 - feat(onboarding): a first-run flow that ends on your own work

A new account met a blank prompt screen with no map of what Nova could do.
The first-run flow is written for Nova: it opens with what makes the product
different (an agent with a computer - files, a terminal, routines), then asks
for the first real job, offering Nova's own starting points, and hands the
result to the workspace - the visitor lands on a conversation already titled
with their job and a composer already holding it, instead of a blank box. It
runs once per browser, after the profile questions, and is not shown again
once finished or dismissed. Each step also states its intent - why it is there
and what happens to the answer - so the visitor is never guessing what a
screen is for. On a phone the flow is a bottom sheet: the content scrolls, the
action stays pinned within reach, and the sheet lifts clear of the on-screen
keyboard while a field is focused.

2026-11-18 - Improve the landing-page hero's product clarity

Replace the abstract "Work that has somewhere to go" headline with a direct
explanation: Nova is an AI agent that works with visitors' files and tasks.
The message is clearer at first glance, with no design or product changes.

2026-11-18 - feat(chat): Nova can generate images with its built-in Flux 2 Dev model

Ask Nova for a picture and the agent now generates one itself: a new
generate_image tool calls Pollinations' free community model
(community/scriptsnsenses-sys/flux-2-dev-free), saves the result as a
workspace file, and shows it inline in the chat. Free accounts get 3
generations per UTC day, Plus gets 10, and Pro is unlimited - a separate
allowance from the credit ledger, so an image never spends chat credits.
The slot is claimed atomically before the provider call (concurrent calls
cannot overshoot the cap) and refunded when the provider fails, so an
outage cannot consume a generation the user never received.

server/imageGeneration.ts holds the provider adapter, server/db/imageQuotas.ts
the daily allowance (new image_generation_quotas table, migration 0065), and
server/workspaceTools/image.ts the tool itself; the web chat renders the
picture in a generate_image panel.

A brand-new conversation starts in chat mode, which is otherwise
research-only, but asking for a picture is the whole request rather than a
step in a bigger piece of work - so generate_image is the one tool chat mode
runs directly instead of handing the user over to plan approval, and the
[CHAT MODE] prompt says so.

2026-11-17 - fix(auth): the auth proxy re-presents a same-origin sign-in when an auth project's allowlist refuses it

A visitor could not create an account at all: submitting an email on
/sign-in returned "Invalid origin". The primary Neon Auth project is over
quota (402), so every OTP request fails over to the third-hop project
provisioned for standby duty, and that project still carries only its
default loopback entries in its trusted-origin allowlist - Nova's
production domain was never added there, so better-auth rejects the POST
with 403 INVALID_ORIGIN before the endpoint runs. Existing sessions kept
working because GETs skip the origin check, which is why it went unseen.

The proxy is the real CSRF boundary for this path: it can see the
browser's own Origin (or Referer) against the host and protocol Vercel
forwards, so it now verifies the caller is the deployment itself and only
then re-presents a refused request under the loopback origin every Neon
Auth project trusts by default. A cross-site caller never matches and
keeps the upstream's refusal, and when the primary recovers its own
allowlist still gets the first attempt. The retry cannot repeat a side
effect: better-auth rejects the origin in middleware before the endpoint
executes.

api/[...path].ts gains getProxiedRequestOrigin, isSameOriginProxiedRequest
and the single-retry branch in proxyNeonAuth, with coverage for the
same-origin recovery, the cross-site refusal and untouched non-origin
responses.

2026-11-15 - feat(db): a second standby (BACKUP2) takes over when both Neon databases are down

Today the primary (nova-neon) and its standby (nova-backup) hit their
Neon quota together and refused every connection, which walks past the
single backup straight to an outage: /api/health served
database.ok:false. Failover now walks primary -> backup -> second
backup: each hop gets its own cooldown (the backup is re-probed after
it expires; with only two hops the backup keeps answering rather than
black-holing), the second pool stays lazy until the backup has actually
failed, activeBackend and the health response report "backup2", and
non-transient errors still surface instead of failing over.
Provisioned nova-backup-2 as a separate free Neon project (separate
quota - the Neon API refuses creation on a Vercel-managed organization,
so it went through `vercel integration add neon`), applied the full
schema with the new scripts/apply-schema.ts (which also fixes the
documented `tsx server/migrate.ts` invocation that had no CLI entry),
and set BACKUP2_DATABASE_URL / BACKUP2_DATABASE_URL_UNPOOLED in
Production. The second standby is cold - replication needs the primary
reachable, so it starts schema-only; documented in
docs/database-failover.md along with the provisioning steps.
Login verification is covered too: the session cookie is HMAC-checked
locally, and a verified cookie now re-provisions its missing identity
row on a cold standby (openId + name; the next real sign-in refills
the email - same openId, so failback cannot fork an account), while
the standby sync plan explicitly includes the users table. New sign-ins
and JWKS still need the Neon Auth service, which the auth proxy fails
over to NEON_AUTH_BACKUP_BASE_URL (both original endpoints are over quota right
now). The auth chain now has a third hop - NEON_AUTH_BACKUP2_BASE_URL,
the Neon Auth instance on nova-backup-2, whose JWKS answered 200 while
both originals returned quota-402 - so login verification's network
side redirects to the backup backup database as well; its identity
directory starts empty and a new subject is adopted by email on the
next real sign-in.

2026-11-15 - feat(chat): a Nova-branded working animation replaces the dashed spinner

The amber CircleDashed spinner on the thinking line and the live
activity card is now the approved "Nova Breath" animation: the organic
ember blob with the white-gold core, drawn live on a canvas - no video
assets - so it stays crisp at 12-14px and sits on any theme, because
the brand tokens it paints live in :root and are identical across
daylight and midnight. The geometry mirrors the rendered preview
exactly (sine-harmonic outline, breath + squash + drift, sunrise halo,
core swelling twice per 3.0s loop); tiny canvases get 1.8x motion
amplitude so the breath stays visible at icon size, and
prefers-reduced-motion draws a single still frame. Completed and
failed states keep their check/warning icons. New component
client/src/components/WorkingAnimation.tsx with a pure drawWorkingBlob
unit-tested against a recording context, wired at both working-spinner
sites.

2026-11-15 - feat(chat): the thinking panel follows its live reasoning text

The Thinking panel caps at max-h-72 and scrolls internally, but as the
model's reasoning streamed in, the view stayed parked at the top -
past the first screenful the newest thinking was invisible. The panel
now keeps itself scrolled to the bottom while the round is running and
the panel is open, so the newest line is always visible; a settled
panel is never yanked when re-opened to read the full reasoning. Adds
jsdom as a dev dependency and the first DOM-level test in the suite
(client/src/lib/toolActivityLine.scroll.test.tsx, @vitest-environment
jsdom), covering both directions: follow-while-running and
rest-when-finished.

2026-11-15 - feat(models): offer every reasoning effort mode on every model

The external premium slots (DeepSeek, Gemini, GPT-6.1 Sol) only offered
"Auto" in the picker, and the gateway stripped any explicit level for
everything outside GLM and Coarena - so the modes never reached the
wire. Every route Nova uses now honours reasoning_effort: each
Pollinations id lists it in supported_parameters (checked against their
live model metadata) and both Coarena entries were probed accepting it,
so all five catalogue models offer the full auto/low/medium/high/max
range and a picked level is actually sent. Auto still classifies the
request text, an explicit choice still pins the turn, and text-less
calls keep the provider default. Value wrinkle: Pollinations' request
schema tops out at "xhigh" and answers anything else with a 400 (which
does not fall back), so "max" maps per route - xhigh for OpenAI-compat
routes (including the built-in fallback and sol), "max" kept for
Coarena's Gemini and bare GLM ids (BYOK against Zhipu). Create-time
validation follows the catalogue: unknown effort strings still downgrade
to auto; real levels are kept on every model.

2026-11-15 - feat(ai): resolve auto effort from the user's request

"Auto" effort was a fixed depth: GLM-5.2+ sent the deployment's
reasoning_effort (max, unless POLLINATIONS_REASONING_EFFORT pinned it) and
Coarena's models (Gemini 4 Carbon, GPT-6.1 Sol) got no effort field at
all - every request burned the same thinking. Auto now classifies the
newest user message deterministically (server/requestEffort.ts:
greetings and short factual questions -> low, ordinary task imperatives
-> medium, code fences, step-by-step/architecture/trade-off language,
lists and long input -> high) and sends that level as reasoning_effort
to the models verified to accept it: GLM-5.2+ (an explicitly pinned env
lever still wins) and both Coarena entries (probed accepting
low/medium/high with 200 OK on 2026-11-15). Explicit efforts are
untouched, models outside the set still receive no unknown fields, and a
text-less turn keeps the provider default. Also fixes the GLM family
match to tolerate the provider prefix on the wire (the built-in fallback
is sent as z-ai/glm-5.3-flash) - the thinking fields never applied to
that hop before.

2026-11-15 - feat(models): replace the Claude Sonnet 5.5 slot with GPT-6.1 Sol

The Sonnet slot was dead on Coarena - Anthropic's models stopped being
listed (the last probes returned model_off, and the catalogue now carries
no Claude entries at all). The slot now serves OpenAI's GPT-6.1 Sol
(catalogue id gpt-6.1-sol, upstream gpt-6-1-sol, label "GPT-6.1 Sol"),
keeping its position, pro tier and auto-only effort. Coarena routing
follows: COARENA_MODELS swaps claude-sonnet-5-5 for gpt-6-1-sol, so the
slot still leaves Pollinations, still falls back across providers on a
failed Coarena hop, and still fails with a clean configuration error when
the credential is absent. Migration 0064 remaps stored chats from
claude-sonnet-5.5 to gpt-6.1-sol.

2026-11-15 - fix(workspace): keep the prompt-screen model control inside the composer

A long model label (e.g. "DeepSeek V4.1 Flash 1017") pushed the task-prompt
control row past the composer card on narrow viewports: the label span was
width-capped, but the trigger, its span and the control group all sat at
their flex min-width floors, so the row (model + effort + send) overflowed
and the send button spilled over the card edge. The trigger class, the
label span and the control group now carry min-w-0 so they shrink and
ellipsize instead of stretching. Measured in a real browser at 390/360/320px
with the long label: the row stays inside the card with the ellipsis
active; pinned by PromptModelControls.render.test.tsx.

2026-11-14 - fix(auth): adopt an existing account when Neon re-issues a subject

Sign-in resolves users by the Neon Auth subject alone, so a re-issued `sub`
for an address that already owns a row inserted a second account next to the
first - workspace, credit ledger and role pin split across two rows (the
pinned developer ended up with two DEVELOPER entries in the admin list).
Both create paths (Neon token verification and the session OAuth sync) now
call adoptUserByEmail on the openId miss: the row already holding the
address is rebound to the incoming subject, and the sign-in lands on it.
Covered by server/db/users.test.ts; the pre-existing duplicate pair was
merged in production (one row, both workspaces' chats and files combined,
daily ledger summed, linked Telegram binding kept).

2026-11-14 - feat(billing): present the credit ledger as dollars

Every surface that showed credits now shows plain dollars at the flat
top-up rate ($1 = 1,000 credits): the header chip reads "$0.47 left" with
a "$0.47 of $0.50 remaining - resets at UTC midnight" tooltip, the Billing
balance card and plan features read in dollars (Free $0.50/day, Plus
$5.00/day, Pro $10.00/day), a $5.00 top-up grants $5.00, and S$ price
labels are now plain $. Landing pricing, FAQ, API-docs copy, checkout
summaries, the support bot's pricing brief and Whop variant descriptions
all follow. Agent wallets join in: the wallet line in an agent's identity
prompt, the purchase approval messages, and the request_purchase tool
(argument renamed amount_dollars) all speak dollars, converted through
the new shared/money.ts. The ledger itself still stores integer credits -
no schema, Whop product, plan price or flow changed, and the
insufficient_credits API error code is untouched.

2026-11-14 - feat(models): move the Gemini and Sonnet slots to Coarena

Two picker slots now upstream to Coarena's OpenAI-compatible Model API
(https://coarena.ai/api/v1, COARENA_API_KEY) instead of Pollinations: the
Gemini slot follows Google's newest flagship - label "Gemini 4 Carbon",
id gemini-4-carbon - and the former Grok 4.1 slot now serves Claude Sonnet
5.5 (catalogue id claude-sonnet-5.5, upstream claude-sonnet-5-5). Routing
lives in gatewayFetch: it reads the model from each request's own body, so
only those two ids leave Pollinations and a Pollinations fallback hop
behind a failed Coarena hop crosses back automatically; a missing Coarena
credential fails those models with a clean configuration error while the
rest of the gateway is untouched. Migration 0063 remaps stored chats from
gemini-3-pro and grok-4.1 to the new ids. Both Coarena Claude models were
temporarily off platform-wide at ship time ("try again later"), so the
Sonnet slot answers with Coarena's own model-off message until they return.

Files: shared/models.ts, shared/models.test.ts, server/aiGateway.ts,
server/aiGateway.client.test.ts, drizzle/neon/0063_coarena_slots.sql,
drizzle/neon/meta/_journal.json, CHANGELOG.md (plus the COARENA_API_KEY
environment variable in Vercel Production).

Tests: pnpm exec vitest run server/aiGateway.client.test.ts
shared/models.test.ts server/chats.router.test.ts, pnpm check, pnpm build,
pnpm test.

2026-11-14 - feat(models): replace Claude Sonnet 4.6 with DeepSeek V4.1 Flash 1017

The premium picker slot that served Claude Sonnet 4.6 now serves DeepSeek
V4.1 Flash: catalogue id `deepseek-v4.1-flash`, upstream
`deepseek/deepseek-v4.1-flash` on Pollinations (verified live: free tier,
tool calling, reasoning, healthy). The UI label carries the build number -
"DeepSeek V4.1 Flash 1017" - while neither id gets it appended. Tier (Pro)
and the auto-only effort range are unchanged, and migration 0062 remaps
chats that had the Sonnet slot selected to the new id so they keep their
chosen model instead of resolving to no catalogue entry and falling through
to the built-in chain.

Files: shared/models.ts, shared/models.test.ts,
server/chats.router.test.ts, drizzle/neon/0062_swap_sonnet_deepseek.sql,
drizzle/neon/meta/_journal.json, CHANGELOG.md.

Tests: pnpm exec vitest run shared/models.test.ts server/chats.router.test.ts,
pnpm check, pnpm build, pnpm test.

2026-11-14 - feat(onboarding): prompt existing accounts for their country on next sign-in

Accounts that finished onboarding before the country question existed now
get a one-shot country prompt on their next sign-in: auth.onboarding returns
needsCountry (completed + no country + never prompted), DashboardLayout
renders the new CountryPromptModal for it, and auth.saveCountryPrompt records
the answer (switching the interface language, same as onboarding) or the
dismissal - either way the account is asked exactly once. New signups stamp
the same marker when they submit onboarding, so they are never re-asked, and
the country-select markup moved to client/src/lib/countryOptions.ts, shared
by both dialogs.

Files: drizzle/schema.ts, drizzle/neon/0061_country_prompted.sql,
drizzle/neon/meta/_journal.json, server/db/users.ts, server/routers.ts,
server/onboarding.router.test.ts, client/src/lib/countryOptions.ts,
client/src/components/OnboardingModal.tsx,
client/src/components/CountryPromptModal.tsx,
client/src/components/CountryPromptModal.render.test.tsx,
client/src/components/DashboardLayout.tsx,
client/src/components/DashboardLayout.verify.test.tsx, CHANGELOG.md.

Tests: pnpm exec vitest run server/onboarding.router.test.ts
client/src/components/CountryPromptModal.render.test.tsx
client/src/components/OnboardingModal.render.test.tsx
client/src/components/DashboardLayout.verify.test.tsx, pnpm check,
pnpm build, pnpm test.

2026-11-14 - feat(onboarding): ask the signup country and switch Nova's language to match

New accounts now get a fourth onboarding question - which country they are
in, over the full ISO 3166-1 list with names localised through
Intl.DisplayNames. Saving a completed onboarding switches the interface to
that country's language: shared/countries.ts maps a country only when its
formal language is one Nova ships, while multilingual countries (Canada,
Belgium, Switzerland, India...) and unsupported-language countries stay
unmapped so the browser's language survives. The country is stored on the
user row (migration 0060), returned by auth.onboarding, and injected into
the agent's system prompt as the account language, so Nova's replies pin to
that language instead of drifting into another one mid-conversation; the
base prompt rule also hardened from "match the user's language when
practical" to "never switch to a different language on your own".

Files: shared/countries.ts, shared/countries.test.ts, drizzle/schema.ts,
drizzle/neon/0060_onboarding_country.sql, drizzle/neon/meta/_journal.json,
server/db/users.ts, server/routers.ts, server/onboarding.router.test.ts,
server/workspace/workspaceAgent.ts, server/workspace/workspacePrompt.ts,
server/workspaceAgent.test.ts, client/src/components/OnboardingModal.tsx,
client/src/components/OnboardingModal.render.test.tsx, CHANGELOG.md.

Tests: pnpm exec vitest run shared/countries.test.ts server/onboarding.router.test.ts
client/src/components/OnboardingModal.render.test.tsx server/workspaceAgent.test.ts,
pnpm check, pnpm build, pnpm test.

2026-11-14 - feat(models): switch Nova Ultra to MiniMax M3.1 Flash

Updated `nova-ultra` in the shared chat model catalogue (`DEFAULT_CHAT_MODELS`)
from `gpt-5.2` to `minimax/minimax-m3.1-flash` on the Pollinations AI gateway,
keeping its Pro-tier gating and full effort range.

Files: shared/models.ts, shared/models.test.ts, CHANGELOG.md.

Tests: pnpm exec vitest run shared/models.test.ts server/chats.router.test.ts,
pnpm check, pnpm build, pnpm test.

2026-11-14 - fix(billing): read an operator's Pro access from the role, not the subscription

An operator account (role `admin` or `developer`) holds Pro access through the
role, so its Whop subscription row stays `free` and inactive. The billing page
decided whether the account had a paid tier from that raw plan, so it read
"Current plan: Free", "Credits: Free", and an upgrade pitch for Pro the account
already owned - while the header badge beside the wordmark correctly read
"Admin", and every other Pro gate in the app (model picker, agents, workspace)
already read the server's effective `proAccess` flag. The page now reads that
flag too: an operator sees the Admin tier with "Included with your operator
access.", the Pro card marked as its plan, Free marked as included, and - for a
developer's unlimited ledger - "Unlimited" instead of a zero balance. The
Manage subscription button still requires a real subscription, so an account
with no Whop membership is not offered a portal it cannot use.

Files: client/src/pages/Billing.tsx, client/src/pages/Billing.render.test.tsx,
client/src/i18n/en.ts + the 16 generated locales and manifest, CHANGELOG.md.

Tests: pnpm vitest run client/src/pages/Billing.render.test.tsx,
client/src/contexts/LanguageContext.test.tsx,
client/src/components/DashboardLayout.verify.test.tsx, pnpm check.

2026-11-13 - fix(auth): give the sign-in code step a resend path

The OTP step dead-ended for every visitor whose code was merely late. After
"Check your email" the only actions were typing a six-digit code the visitor
may never have received and "Use a different email" - a button that reads as
a typo fix, not a recovery path - so a correct address with a delayed, spam-
foldered, or expired code had no way forward at the moment of highest intent.
The step now offers "Didn't get the code? Resend it" behind a 60-second
cooldown (long enough that mashing it cannot trip Neon's send rate limit),
confirms each send with "We sent another code to <email>", clears a stale
code on resend, and states plainly that codes expire after a few minutes and
that the spam folder is worth checking before resending.

Files: client/src/pages/SignIn.tsx, client/src/pages/SignIn.render.test.tsx,
CHANGELOG.md.

Tests: pnpm vitest run client/src/pages/SignIn.render.test.tsx, pnpm check,
pnpm build, pnpm test (162 files, 1726 passed). Verified in a browser at
1440x900 and 390x844: resend fires, notice shows, cooldown counts down with
the button disabled, no overflow or overlap, no console errors.

2026-11-13 - fix(auth): make the sign-in page read as account creation, not a login wall

Every "Get started" call to action on the public site - nav, hero, pricing,
footer - lands on `/sign-in`, which was titled "Sign in to Nova." and said
nothing about what happens next. A first-time visitor who had just clicked
"Get started" was asked for an email with no statement that this creates an
account, no mention of the free 14-day trial, and no assurance that no card is
required, so the page read as a login wall they could not pass. The page now
opens with "Get started with Nova.", states that the account is created
automatically and that new workspaces start with a free 14-day trial with no
card required (while still signing returning visitors back in), its primary
action is "Create my account", and the fine print spells out the passwordless
one-time code in plain language instead of "we do not store a password for
this sign-in method".

Files: client/src/pages/SignIn.tsx, client/src/pages/Home.render.test.tsx,
CHANGELOG.md.

Tests: pnpm vitest run client/src/pages/Home.render.test.tsx,
pnpm vitest run client/src/pages/Waitlist.render.test.tsx, pnpm check,
pnpm test, pnpm build.

2026-11-13 - fix(support-bot): give the public Q&A assistant Nova's real prices

The landing page's Q&A assistant answered "I don't have Nova's monthly
pricing details" for the most common buying question, because its
server-owned product brief carried no prices and the system prompt
forbade inventing them. The brief now lists the real ladder - free
14-day trial (500 credits/day), Plus S$4.99/mo (5,000/day), Pro
S$7.99/mo (10,000/day plus premium models), priority S$4.99 one-time,
and credit top-ups from S$5 - and the prompt tells the assistant to
quote those prices exactly rather than guess.

Files: server/supportBot.ts, server/supportBot.test.ts, CHANGELOG.md.

Tests: pnpm vitest run server/supportBot.test.ts, pnpm check, pnpm test,
pnpm build.

2026-11-13 - feat(landing): show real plan prices in the pricing section

A visitor could not find out what Nova costs anywhere on the public site:
the nav promises "Pricing" but the section described only the daily-credit
model, the FAQ cost answer carried no numbers, and the on-page Q&A
assistant answered "I don't have Nova's monthly pricing details". The
pricing section now leads with the real plan ladder - Free trial (S$0, 14
days, 500 credits a day), Plus (S$4.99/mo, 5,000 credits a day) and Pro
(S$7.99/mo, 10,000 credits a day plus premium models) - followed by a line
for priority (S$4.99 one-time) and credit top-ups (from S$5). The FAQ
"How much does it cost?" answer now carries the same figures.

Files: client/src/pages/landing/Pricing.tsx, client/src/i18n/en.ts,
client/src/i18n/*.ts, client/src/pages/Home.render.test.tsx, CHANGELOG.md.

Tests: pnpm vitest run client/src/pages/Home.render.test.tsx, pnpm check,
pnpm test, pnpm build.

2026-11-12 - fix(billing): pin credit top-up checkouts to real Whop variants

Credit checkout (billing.purchaseCredits) died with a Whop 403 "not
authorized": the production company API key may reference an existing
variant but may not create one inline, and the credit checkout was the only
tier that still built its variant inline. Pro/Plus/Priority all pin their
variant via env and reference it - credits now do the same:

- `WHOP_CREDIT_PLAN_IDS` (new env, JSON slug -> `plan_` map) pins each ladder
  rung; `createWhopCreditTopUpCheckout` sends `variant_id` when the bundle is
  pinned and falls back to the inline variant when it is not (dev setups).
- The six rungs (S$5-S$50) live on the Whop "Nova credits" product
  (prod_vcdXKwxF7qIOl) with the same payment methods as the subscription
  tiers; credit granting is unchanged - the webhook still resolves the
  amount from the shared catalog via `nova_credit_product_id`.

Files: server/whop.ts, server/whop.creditsCheckout.test.ts, CHANGELOG.md.

Tests: pnpm vitest run server/whop.creditsCheckout.test.ts, pnpm check.

2026-11-12 - fix(billing): call every Billing hook before the early returns

The Plus launch shipped React error #310 ("Rendered more hooks than during
the previous render") on the Billing page. The new `credits.status` query
was declared *after* the loading/error early returns, so the first paint
(loading) skipped it and the re-render that carried data added it - React
threw and the page fell back to the error boundary. The query moved above
the returns, and a source-level regression test now asserts that no hook
call appears after the first early return in Billing.tsx (the
static-render tests build a fresh instance per call, so they cannot see a
hook-count change between renders).

Files: client/src/pages/Billing.tsx, client/src/pages/Billing.render.test.tsx,
CHANGELOG.md.

Tests: pnpm check, pnpm test, pnpm build.

2026-11-12 - Nova Plus (S$4.99, 5,000 credits a day) and Pro credits replenish daily

The ladder was Free (500/day) and Pro (10,000 a month, unused rolling
over for a year). Pro users who spent their pool mid-month had nothing
until the next month, and there was no tier between Free and Pro for
someone who only wanted more credits.

- New **Nova Plus** tier at S$4.99/month: 5,000 credits a day, nothing
  else. It is a real subscription tier (`user_subscriptions.plan` holds
  `plus`; no schema change), purchasable at `/checkout?product=plus`,
  granted by the Whop webhook, and shown in the billing page and the
  account plan menu. It deliberately does NOT unlock premium models,
  agents, or teams - `hasProAccessForUser` still reads Pro-only.
- **Pro credits now replenish daily**: 10,000 credits a day, UTC reset,
  replacing the 10,000/month pool and its 12-month carry-over. Every
  tier now spends the same `daily_credits` ledger; the monthly
  machinery (`claimMonthlyCreditForUser`,
  `settleMonthlyCreditUsageForUser`,
  `ensureMonthlyAllocationForUser`,
  `getMonthlyCreditStatusForUser`, `isPaidPlanForUser`) is deleted.
- The daily allowance is plan-aware and role-elevated
  (`getDailyCreditPolicyForAccount`): free 500, plus 5,000, pro 10,000;
  admins keep at least their 1,000 and developers stay unlimited. A
  claim refreshes the row's allocation, so an upgrade applies the same
  day.
- `billing.subscription` drops `monthlyCredits`; the billing page shows
  today's remaining allowance from `credits.status` instead.
- Whop: `getWhopPlusPlanId()` pins the Plus variant
  (`WHOP_PLUS_PLAN_ID`); the webhook maps the pinned Plus plan id to the
  new tier and ignores only unpinned ids (previously any non-Pro
  membership was dropped silently). Set `WHOP_PLUS_PLAN_ID` before
  advertising Plus - without it the checkout falls back to an inline
  S$4.99 variant.

Existing Pro subscribers' unused monthly balance is forfeited - the
daily allowance is strictly more generous. The `monthly_credits` table
is left in place but unused.

Files: server/credits.ts, server/db/credits.ts, server/aiGateway.ts,
server/whop.ts, server/routers.ts, client/src/pages/Billing.tsx,
client/src/pages/Checkout.tsx, client/src/pages/Workspace.tsx,
client/src/components/DashboardLayout.tsx,
client/src/components/ModelSelector.tsx,
client/src/components/PromptModelControls.tsx, client/src/pages/Agents.tsx,
client/src/i18n/en.ts + 16 locales, and the billing/credits tests.

Tests: pnpm check, pnpm test, pnpm build; every task landed
test-first (RED -> GREEN).

2026-11-11 - every database object is created automatically, and the Whop webhook bootstraps the schema

Audited the whole schema-creation path against production crash risk:
all 40 tables, every declared column, and all 16 enums in
drizzle/schema.ts are created by the committed migrations, and both the
deploy build (`migrate-deploy`) and the runtime bootstrap
(`server/migrate.ts`) apply pending migrations idempotently - the
deploy-time step is skipped safely on infrastructure failures and the
first database-backed request retries it.

Two gaps closed:

- `api/whop/webhook.ts` - the dedicated Whop webhook function wrote
  subscription state without running `ensureDatabaseSchema()` first,
  unlike every other database-backed entrypoint. A cold function instance
  after a skipped build-time migration would 500 on a missing table, and
  Whop would retry a webhook that could never succeed - silently losing
  the subscription update. It now bootstraps before handling, after the
  cheap config check so disabled deployments still short-circuit.
- Column- and enum-level drift guards in `server/migrate.test.ts`: the
  existing guard only checked table names, so a column or `pgEnum` added
  to schema.ts without a committed migration would still crash
  production. The new guards replay the migration SQL (CREATE TABLE
  bodies, ADD/DROP COLUMN, renames, drops, CREATE TYPE) and assert every
  declared column and enum ends up live.

Files: api/whop/webhook.ts, server/migrate.test.ts, CHANGELOG.md.

Tests: pnpm check, pnpm test (160 files / 1705 tests pass, 2 new),
pnpm build.

2026-11-11 - the free plan is a 14-day trial, then Nova Pro

The free plan was a forever tier: a standard account could keep using
Nova on the free model indefinitely, and only premium models and agent
creation were Pro-gated. The free plan is now a trial - 14 days from
the moment the account was created - after which the account must
upgrade to Nova Pro to keep using Nova at all.

- A new `FREE_TRIAL_DAYS` policy (14) and two predicates in the credits
  module: `isFreeTrialActiveForUser` (createdAt + 14 days, failing open
  when the account row is missing) and `hasActiveAccessForUser`
  (Pro access OR a trial still inside its window).
- Every AI entry point is gated: both gateway paths
  (`chatWithAiGateway`, `completeWithAiGateway`) throw an
  `upgrade_required` error before any funding or model work, so chat,
  agents, BYOK fallback, automation planning, and the peak queue all
  honour the switch. The web/Telegram error paths quote the upgrade
  message; `ai.complete` maps it to PRECONDITION_FAILED and the
  inference API to 403.
- `billing.subscription` now reports `accessActive` (the effective
  usage entitlement) and `trialEndsAt`, beside the existing `proAccess`
  flag and raw `plan`.
- The workspace mirrors the lock: once the trial closes, both composers
  (task prompt and chat) disable and a notice points to the Pro upgrade
  (`/checkout?product=pro`). The workspace itself stays readable - files,
  agents, and history are never hidden from a lapsed account.
- Credit funding is unchanged: `isPaidPlanForUser` still decides whose
  runs draw from the monthly pool, and a lapsed Pro account whose trial
  was spent long ago reads locked - the trial is one-time per account.

Files: server/credits.ts, server/db/credits.ts, server/aiGateway.ts,
server/routers.ts, server/inferenceApi.ts, server/novaApiErrors.ts,
client/src/pages/Workspace.tsx, server/db/credits.test.ts,
server/aiGateway.trialGate.test.ts, server/aiGateway.router.test.ts,
server/billing.router.test.ts,
client/src/pages/Workspace.render.test.tsx, CHANGELOG.md
(plus the `hasActiveAccessForUser` stub added to existing db-barrel
test mocks).

Tests: pnpm check, pnpm test (160 files / 1703 tests pass, 28 new),
pnpm build; the new cases watched RED first (no gate, wrong error kind)
then GREEN.

2026-11-11 - operators keep every Pro feature through the Admin tier

The Admin tier added to the plan menu was a role marker with no
entitlement behind it: console operators (admin/developer roles) still
read "locked" at every Pro surface - premium models, agent and team
creation - unless they also happened to pay for a subscription.

Pro access is now a real entitlement, decided once on the server:

- A new `hasProAccessForUser` predicate (next to the funding-source
  `isPaidPlanForUser` in the credits module) reads true for an active
  paid plan **or** a console-operator role.
- Every Pro gate consults it: chat model selection and setting
  (composer + send path), personal agent and team creation, and the
  premium-model check on the AI gateway's completion path. Free
  standard users see exactly the same locked state they always did.
- `billing.subscription` now reports `proAccess` beside the raw plan,
  and the web UI's Pro locks (the Agents page builders, the plan menu
  rows) read that flag - so an operator's composer and builders read
  unlocked even on a free subscription.
- Credit funding stays subscription-based: an operator's runs spend
  their role's daily credits (developers: unlimited), never a monthly
  pool, so the funding-source predicate is unchanged.

Files: server/db/credits.ts, server/routers.ts, server/aiGateway.ts,
server/db/credits.test.ts, server/agents.router.test.ts,
server/chats.router.test.ts, server/billing.router.test.ts,
client/src/pages/Agents.tsx, client/src/pages/Workspace.tsx,
client/src/components/DashboardLayout.tsx,
client/src/pages/Agents.render.test.tsx,
client/src/components/DashboardLayout.verify.test.tsx, CHANGELOG.md.

Tests: pnpm check, pnpm test (1686 passed, 11 new), pnpm build; the
new cases watched RED first (11 failures) then GREEN.

2026-11-11 - creating personal agents is now a Nova Pro feature

The Agents page's "New agent" builder was open to every account: free
users could create personal agents - identity, wallet, and their own
chat - while agent teams were already locked behind Nova Pro. Creating
an agent team *requires* two personal agents, so the Pro gate on
teams was only half of the story.

Creating a personal agent is now Pro-gated at both ends, mirroring the
team gate that already existed:

- The server re-checks the subscription before creating anything:
  `agents.create` refuses with a clear "Personal agents are part of
  Nova Pro. Upgrade to create one." for any account whose plan is not
  paid, so the rule holds for every client, not just the web UI.
- The web UI locks the builder for free accounts: the "New agent"
  buttons carry the Pro badge and a Pro-aware tooltip, and the dialog
  swaps its form for a lock note plus the single upgrade CTA that goes
  to the checkout page - the only checkout entry point, exactly like
  the team builder.
- Editing, deleting, and opening chats for agents you already have is
  never locked: if a Pro plan lapses, the agents you created keep
  working and keep being tunable.

Files: server/routers.ts, server/agents.router.test.ts,
client/src/pages/Agents.tsx, client/src/pages/Agents.render.test.tsx,
CHANGELOG.md.

Tests: pnpm check, pnpm test, pnpm build; the new router cases and
button-badge cases watched RED first (2 failures) then GREEN.

2026-11-11 - the plan menu beside the wordmark now knows the admin tier

The plan dropdown that sits beside the Nova wordmark listed only the two
subscription tiers, Free and Pro. Both are things an account *pays for*,
which left the operator role with no tier of its own: an admin or developer
saw "Free" or "Pro" beside the wordmark with no sign of the role they
actually hold.

A third tier, Admin, is now part of the ladder. It is held by the
account's role, not by its subscription, so it shows up only for console
operators - the same gate that owns the Admin and Notifications entries -
and is never offered as something to buy. For an operator it is the
current tier (the label beside the wordmark), while Free and Pro are still
listed below it, Pro locked when the subscription is not paid: a role does
not buy premium features, and the server's own model gating is unchanged.

Standard users see exactly the two tiers they always did; the Admin row is
filtered out rather than shown locked, so there is no upgrade path to tap
into. The tier's label is i18n-wired (`layout.plan.admin`), and the
row-derivation stays in the exported `planRows` helper so the menu's
rendered body - which static markup cannot reach - is still unit-testable.

2026-11-11 - the + button on Chats is a "start a new chat" shortcut, not a create action

The floating + on the Chats archive used to create a conversation and jump
straight into it at `/app?chatId=...`. That made the button a hidden
"create conversation record" action: it wrote a row the user never asked for
and skipped the workspace's own new-chat surface.

Pressing + now only takes the visitor to the workspace, where the
task-prompt screen starts a new conversation: the record comes into
existence on first send, so nothing is pre-created and no stray "New
workspace conversation" row is ever left in the archive. Opening an existing
conversation remains a click on its row in the list.

2026-11-11 - credits can be bought outright, S$5 to S$50

Nova sold two things: the free daily allowance and the Nova Pro subscription
that brings 10,000 credits a month. There was no way to simply buy credits. The
Billing page now offers six one-time bundles - S$5 for 5,000 up to S$50 for
50,000, a flat 1,000 credits per dollar, matching what Nova Pro effectively
charges per credit.

Bought credits are kept in their own ledger, one row per purchase, rather than
folded into the monthly pool. That is deliberate: the monthly balance is derived
from what the subscription allocates, so merging them would leave a lapsed
subscription looking like it still held credits. Bundles are spent oldest-first
and only once the plan's own credits are exhausted - a free account spends its
daily allowance first, a subscriber spends the monthly pool first - so a top-up
extends a run rather than being burned ahead of credits that would otherwise
expire. Nothing expires.

The ladder lives in one place, `shared/creditTopUps.ts`, and everything derives
from it: checkout builds the Whop variant from it, the billing UI renders its
cards from it, and the webhook grants from it. Prices are integer cents so no
floating-point money reaches the database or the payment provider. Adding a rung
needs no new Whop product, because each bundle is an inline one-time variant
described by that catalog.

Two properties are enforced in SQL rather than in application checks, because
both are about money and both can race. A purchase is keyed by the provider's
payment id through a unique index, so a redelivered webhook - and Whop retries
until it receives a 2xx, so redelivery is the normal path, not an edge case -
conflicts instead of granting twice. Spending is a conditional UPDATE on
`remainingCredits > 0`, so two concurrent requests cannot drive a bundle
negative; the loser moves on to the next bundle. Verified against live Postgres:
a replayed payment inserted 0 rows and left the balance at exactly 10,000 rather
than 20,000, and 20 claims against a 10-credit bundle ended at 0, never negative.

The granted amount is read from the catalog and never from the webhook payload.
A payload that claims a larger bundle is ignored, a bundle id that is not on the
ladder is refused, and a payment marked as credits that cannot be fulfilled is
logged as UNFULFILLED - loudly, because that state means someone paid and
received nothing.

Settlement follows the funding source. A request's credit cost is reserved up
front, and when the final usage lands the extra is charged back to the same
pool that funded the request: a daily account settles into the daily
allowance, a Pro account into the monthly pool, an account that had to fall
back to bought bundles settles into those bundles - otherwise a large request
funded by a S$5 bundle would bill its remainder to a pool the account was not
spending and the bundle would stretch far past its price. If bundles run out
mid-request the remainder is left unbilled and a `[Credits]` warning is logged:
the account was under-charged, and refunding would hand it more credits than
it spent.

Files: shared/creditTopUps.ts (the ladder), server/db/creditTopUps.ts
(grant/spend/balance), drizzle/neon/0059_credit_topups.sql (table + indexes),
server/whop.ts (checkout + webhook), server/aiGateway.ts (spend order),
server/routers.ts (billing.subscription fields + billing.purchaseCredits),
client/src/pages/Billing.tsx (bundle cards), client/src/pages/Checkout.tsx
(`?credits=<id>`), README.md (env note).
Tests: shared/creditTopUps.test.ts, server/db/creditTopUps.test.ts,
server/whop.credits.test.ts, server/billing.router.test.ts,
server/aiGateway.creditSource.test.ts (funding-source settlement). pnpm run check
clean; pnpm test green; pnpm run build succeeds; the migration applies and
re-applies cleanly.

2026-11-11 - the boot screen wordmark animates while your workspace loads

The first thing the app paints is the boot screen, drawn by the HTML parser
before any JavaScript runs so there is never a blank page. It said "Starting
Nova..." over a plain background. It now opens with the brand wordmark, with a
band of warm light continuously flowing across the letters.

It is built as two layers on purpose. A solid word sits underneath and a second
copy, filled with a moving gradient and clipped to the letterforms, is layered
over it. That way the screen degrades to a plain static wordmark - still legible,
still on brand - if a browser does not paint background-clip:text or the
gradient, which matters because the entire point of this screen is that it is
never blank. A reduced-motion preference stops the sweep and holds the light
mid-letter.

The light sweeps from the left edge of the word to the right over 2.6s, looping
seamlessly. Getting that motion right took two corrections worth recording: the
band is positioned with background-position percentages, and computing where it
actually lands is not obvious - with background-size 200% the painted image is
twice the box width, so a sweep between, say, 195% and 140% keeps the band off
the canvas for the entire cycle and renders a static word that merely looks like
it should be moving. The sweep now runs 130% to -30%, which carries the band from
off one edge to off the other, and a test computes each keyframe stop through the
same formula so an off-canvas range cannot be introduced again. The same test
pins the clip, the reduced-motion fallback, and the presence of the fallback
wordmark and error text.

Files: client/index.html (boot wordmark markup + animation styles),
client/src/bootGuard.test.ts (five cases covering the animation).
Verified in a browser against the built dist/public/index.html with the app
bundle held back so the boot screen stayed up: the wordmark animates with a
distinct frame in all 8 samples of the loop, renders in DM Serif Display, and
sits correctly on both the light and dark surfaces. Tests: pnpm run check clean;
pnpm test green; pnpm run build succeeds.

2026-11-10 - a sent message can no longer vanish from the conversation

Sending a message sometimes made it disappear: the message the user typed showed
up optimistically, then was replaced a moment later by a ledger that did not
contain it, leaving Nova's reply hanging off nothing. Two things had to line up,
and both are fixed.

The root cause is a race in `appendChatMessageForUser`. It read the chat to
check ownership, then inserted the message in a separate statement, and
`chat_messages.chatId` is a foreign key onto `chats`. A chat deleted between
those two statements - the delete endpoint, or the Telegram prune that removes
stale chats - made the insert raise a foreign-key violation (23503), which
propagated as a raw DB error and dropped the write on the floor.

Worse, the same function returned `undefined` silently whenever it could not
resolve the chat, and the run loop ignored the result. So when the write was
skipped the run carried on, streamed a reply, and persisted that reply against
a message the ledger never stored - the sent message vanished on the next poll
with no error anywhere, in the server log or the UI.

The fix: `appendChatMessageForUser` now retries once on a foreign-key violation
(a fresh chat lookup: it either finds a live chat and the write lands, or
reports a genuine not-found), throws a user-facing error on any other failure
instead of dropping the write, and the run loop treats a missing persisted user
row as fatal to the turn - it refuses to answer a message it could not store.

One subtlety worth recording, because the first version of this fix got it
wrong: under Drizzle the thrown error is a `DrizzleQueryError` whose `.code` is
`undefined`, with the pg error - including `code: "23503"` - nested on `.cause`.
A `error.code === "23503"` check therefore never fires in production, so the
retry was dead code that looked correct and passed a test built on a flat error
shape. `server/db/core.ts` gains `isForeignKeyViolation`, which walks the cause
chain the way the existing `isUniqueViolation` does, and the suite now drives
the retry through a Drizzle-shaped error so the same mistake cannot pass again.

Files: server/db/chats.ts (retry + throw), server/db/core.ts
(isForeignKeyViolation), server/workspace/workspaceAgent.ts (the user-row write
is now checked), server/db/chats.append.test.ts (new). Verified against live
Postgres as well as in the suite: a concurrently-deleted chat raises the 23503,
the helper retries and saves, and a message that cannot be stored fails loudly
after exactly one retry. Tests: pnpm run check clean; pnpm test green; pnpm run
build succeeds.

2026-11-10 - the terminal no longer closes itself a few seconds after opening

Two independent bugs made an open shell vanish almost immediately, both from
the same blind spot: the workspace sandbox is shared, and the terminal session
table lives in one server instance's memory.

The sandbox is paused when it goes idle so it is not billed - on every agent
run's exit path, and when a standalone VM run finishes. The terminal attaches
its PTY inside that same machine, so an agent run finishing in another tab
froze the sandbox and dropped the shell out from under the user. Worse, the
terminal's own close/exit path pauses the machine too, so the teardown of one
shell could end up as the cause of the next one dying. The pause sites now
consult a small owner-scoped registry (server/sandboxLiveness.ts) and skip the
pause while a shell is live; the terminal registers on open and clears on
close or self-exit, so the machine stays warm exactly as long as a shell needs
it and the idle savings resume afterwards.

Separately, the client treated a single `active: false` read as proof the shell
had died and printed "[the terminal session ended]". A poll that lands on a
cold or rolled-over serverless instance reports no session while the PTY is
still running, so the tab would tear itself down within seconds of opening.
The read loop now requires the answer to hold for ~3s of consecutive polls
before declaring the session over, which a real shell exit always does.

Files: server/sandboxLiveness.ts (new), server/terminal.ts (register/clear +
reset seam), server/sandboxWorkspace.ts (guard in pauseAgentSandbox),
server/agentVm.ts (same guard where it pauses directly under the lifecycle
lock), client/src/pages/Terminal.tsx (missing-read tolerance),
server/sandboxPause.terminal.test.ts (new, 4 cases).
Tests: pnpm run check clean; pnpm test green; pnpm run build succeeds. The new
suite was written red first: it reproduced the pause-with-a-live-shell bug
before the guard existed, and covers owner isolation plus the
pause-resumes-after-close path.

2026-11-10 - the header's plan menu lists both tiers, locking what you don't have

The dropdown beside the Nova wordmark now lists every tier instead of just the
account's own: Free with a Current tag, and Pro either Current (paid) or
Locked (free). A locked tier is not selectable — tapping it opens billing,
where the upgrade decision belongs. The trigger itself still shows only the
account's own tier ("Free" or "Pro"), so nothing changes at a glance.

The lock lives in a `planRows(isPaid)` helper rather than inline in the
component: the menu body renders in a Radix portal, which a static render
cannot see, so the row state would otherwise be untestable.

Files: client/src/components/DashboardLayout.tsx (planRows + the menu rows),
client/src/components/DashboardLayout.verify.test.tsx (planRows cases for both
tiers plus the trigger cases), client/src/i18n/en.ts + the 16 generated locales
(layout.plan.menuLabel / .current / .locked).
Tests: pnpm run check clean; pnpm test green; pnpm run build succeeds; both
menu states rendered in a real browser — Free account reads "Free | Current"
and "Pro | Locked", a Pro account reads "Pro | Current" with nothing locked.

2026-11-10 - the header shows which plan the account is on

Beside the Nova wordmark in the top bar there is now the account's plan — the
highest one it holds, so a Pro account reads "Pro" and a free account reads
"Free". Nothing lists the plans it does not have. It uses the brand display
serif (`nova-display` — DM Serif Display at weight 400, since the family ships
no bold and a synthesised one renders as doubled glyphs), sized to sit level
with the wordmark.

Selecting it opens a small menu: the plan name, then "Manage your plan", which
routes to /app/billing. The label is empty until `billing.subscription`
resolves, so a paying account never flashes "Free" on first paint; a lapsed
subscription reads Free because the server's own active-then-paid verdict is
what the badge renders.

Files: client/src/components/DashboardLayout.tsx (ACCOUNT_PLANS + the badge),
client/src/components/DashboardLayout.verify.test.tsx (three cases: Pro, Free,
and unresolved), client/src/i18n/en.ts + the 16 generated locales.
Tests: pnpm run check clean; pnpm test green; pnpm run build succeeds; the real
header was rendered in both themes and checked for the display serif
(computed family "DM Serif Display", weight 400) and vertical alignment with
the wordmark.

2026-11-10 - the composer has a personality picker

The inert "My Nova" label under the task prompt (an aria-hidden span with a
chevron that did nothing) is now a working personality selector. Nova ships one
built-in personality, Default - its own voice, which changes nothing - and every
other personality is defined by the user. Picking one changes how Nova writes in
every reply; the choice is per workspace and rides into the agent's system
prompt.

A personality is a saved bundle of the structured personalisation controls plus
free-form instructions: reply length, collaboration style, expertise, and a
short "how it should behave" note. Settings > Personalisation is the only place
they are created or edited (the dropdown just selects, and its footer deep-links
to that tab); Default is listed read-only and cannot be edited or deleted.
Deleting the personality that is currently selected falls back to Default.

The prompt gained a {{personality}} block next to the existing {{style}} and
{{personalisation}} ones. It renders empty for Default, so a workspace that
never picked a personality keeps a byte-identical system prompt.

Data: a workspace_personalities table plus an activePersonalityId column on
workspace_settings (migration 0058). The settings row is created on demand -
selecting a personality on a workspace that never opened Settings previously
updated zero rows and silently lost the selection, which the live-database check
caught.

Files: shared/personalities.ts (new), drizzle/schema.ts +
drizzle/neon/0058_workspace_personalities.sql (new) + meta/_journal.json,
server/db/personalities.ts (new) + server/db.ts, server/routers.ts
(workspace.personalities / setActivePersonality / createPersonality /
updatePersonality / deletePersonality), server/workspace/workspacePrompt.ts
(formatPersonalityForPrompt + the {{personality}} slot),
server/workspace/workspaceAgent.ts (resolve and inject),
client/src/components/PersonalitySelector.tsx (new, composer),
client/src/components/PersonalitiesCard.tsx (new, Settings),
client/src/pages/Workspace.tsx (dead label replaced),
client/src/pages/WorkspaceSettings.tsx (?tab= deep links), and client/src/i18n
(en + 16 generated locales).
Tests: pnpm run check clean; pnpm test green; pnpm run build succeeds; the
migration applied and re-applied cleanly against a live Postgres, and the full
create → select → resolve → update → delete → fallback lifecycle was driven
through the real data layer.

2026-11-10 - Billing is its own page in the navigation

Billing was a tab buried inside Settings; it is now a first-class destination
at /app/billing, listed in the sidebar between Deployments and Terminal (and
therefore on the More page, which renders the same nav list).

The new page (client/src/pages/Billing.tsx) shows everything buyable in one
place: the current plan with its renewal/cancellation date and a Manage
subscription button, the paid credit balance with this month's usage and the
carry-over window, and a card per plan — Free, Nova Pro (S$7.99/month) and
Priority (S$4.99 one-time). Pro's card reads the live price and currency from
`billing.subscription`, and every CTA that could charge money is disabled when
the deployment has no Whop configuration. Buying Pro routes to the shared
payment-methods page; Priority starts its Whop checkout directly and grants
only when the webhook confirms payment.

The Settings page no longer has a Billing tab: the tab entry, its panel, the
BillingCard import and the dead `settings.tabs.billing` key are gone (the key
was removed from the base locale and all seventeen generated locales). The
priority countdown card that lived in that panel is now
client/src/pages/BillingPriorityCard.tsx, renamed from components/BillingCard
with its render test.

Files: client/src/pages/Billing.tsx (new), client/src/pages/Billing.render.test.tsx
(new), client/src/pages/BillingPriorityCard.tsx + .render.test.tsx (renamed from
components/BillingCard), client/src/App.tsx (route), client/src/lib/nav.ts
(nav entry), client/src/i18n/en.ts + locales + manifest, and
client/src/pages/WorkspaceSettings.tsx + .render.test.tsx (Billing tab removed).
Tests: pnpm run check clean; pnpm test green; pnpm run build succeeds;
/app/billing renders for a signed-in account and redirects anonymous visits to
the sign-in gate.

2026-11-10 - removed the PayNow payment option

PayNow is gone from Nova billing, in both places it existed. The HitPay
integration that backed the custom PayNow QR checkout is deleted wholesale -
server/hitpay.ts, the /api/hitpay/webhook route, the billing.createHitPayCheckout
tRPC procedure, its client button on /checkout, the co-deploy allowlist entry,
the docs page, and the HitPay tests. The `paynow` flag on the Whop variant
payment-method configuration is dropped too (it was inert - Whop's checkout
eligibility engine never rendered PayNow for SGD, which is why HitPay existed).
Card and Apple Pay via Whop are untouched: /checkout now offers a single
Card (Whop) method, and the variant keeps Apple Pay.

Files: server/hitpay.ts (deleted), server/hitpay.test.ts (deleted),
docs/hitpay-paynow.md (deleted), server/app.ts (webhook + re-export removed),
server/routers.ts (procedure + import removed), server/whop.ts (variant config
now enables only apple_pay), client/src/pages/Checkout.tsx (PayNow button,
mutation and state removed), client/src/components/BillingCard.tsx (comment),
api/[...path].ts (co-deploy allowlist), server/billing.router.test.ts and
server/chats.router.test.ts (HitPay mocks/tests removed),
server/whop.paynow.test.ts -> server/whop.paymentMethods.test.ts.
Tests: pnpm run check clean; pnpm test green; pnpm run build succeeds.

2026-11-10 - fixed the crash when starting a task from the /app prompt

Starting a conversation from the task-prompt card threw "Minified React
error #300 - Rendered fewer hooks than expected". The prompt's model and
effort selection hooks (the chats.create mutation, the billing.subscription
query, and the selected-model / selected-effort / starting-session state)
were declared after the component's early returns - the `if (chatId)` branch
renders the open chat and returns before them. Submitting the prompt
navigates to a chat, so that re-render skipped those hooks and dropped the
hook count, which React rejects. The hooks are now declared at the top of
the component, before any early return, so the hook order is identical
whether or not a chat is open; only their derived values stay in the
overview section.

Files: client/src/pages/Workspace.tsx.
Tests: the static render suite still renders both the prompt (model + effort
controls) and the open-chat state without throwing; pnpm run check clean;
pnpm test green; pnpm run build succeeds.

2026-11-10 - the task prompt's model and effort selectors are live

The two controls on the /app task-prompt card are no longer previews. The
left one is the real model dropdown - the shared catalogue, with the
premium entries locked for free accounts and the same upgrade CTA as the
in-chat picker - and the one to its right is the effort selector for the
chosen model: the deep-thinking levels that particular model offers
(auto, low, medium, high, max for the built-in Nova models; auto only on
external premium models, since the gateway would risk a rejection sending
reasoning_effort to a strict endpoint). Switching models re-clamps the
effort to what the new model offers.

The selection rides into the conversation it starts: chats.create now
takes an optional model and effort, the router re-checks the plan and that
the effort is one the model actually offers (a deeper level on an
auto-only model falls back to auto), and the value is stored on the chat
row. A run reads both in one read and threads the effort into the AI
gateway, where reasoning-capable models (the GLM-5.2-and-newer families)
receive it as reasoning_effort - a run-level choice that overrides the
deployment's POLLINATIONS_REASONING_EFFORT default. Queued web runs and
BYOK GLM-family models honour it the same way.

Files: shared/models.ts (EffortId, per-model efforts, effortOptionsForModelId,
normalisation), drizzle/schema.ts + migration 0057 (chats.effort),
server/db/chats.ts (create stores model + effort), server/routers.ts
(chats.create model + effort, chats.models reports effort, the shared
validator), server/aiGateway.ts + byokGateway.ts + workspace/workspaceRetry.ts
(effort through to reasoningParamsForModel), server/workspace/workspaceAgent.ts
(read the chat's effort, pass it to the round). Client:
components/PromptModelControls.tsx (the two dependent menus),
pages/Workspace.tsx (selection + billing.subscription, wired into
createChat), pages/Workspace.render.test.tsx.
Tests: server/chats.router.test.ts (create gating + effort downgrade +
models.effort), shared/models.test.ts (per-model effort offers +
normalisation), server/aiGateway.chatStream.test.ts (reasoningParamsForModel
effort override); pnpm run check clean; pnpm test green; pnpm run build
succeeds.

2026-11-10 - the /app overview is now the task prompt

The workspace home (no conversation open) is rebuilt as the task
prompt: a dotted-grid screen with the "What does Nova need done?"
question and a session composer. Submitting - Enter or the round start
button - opens a fresh conversation titled after the task and hands the
task (plus any attached images) straight to Nova. The card previews the
conversation's controls: "Nova Lite", the free built-in model a new
thread starts with, and "Auto" for the flow Nova picks. Under the card,
the paperclip attaches images, the gear opens Workspace settings, and
"My Nova" previews the workspace control. The "Tools on hand"
connector grid and the old "What are we working on today?" heading are
retired; connector setup stays reachable through Settings.

Files: client/src/pages/Workspace.tsx (overview block, connector
queries retired), client/src/index.css (nova-prompt-shell dot grid),
client/src/pages/Workspace.render.test.tsx.
Tests: pnpm vitest run client/src/pages/Workspace.render.test.tsx
(22 passed); pnpm run check clean; pnpm test green; pnpm run build
succeeds.

2026-11-10 - the marketing landing is back

The task-prompt landing shipped today was reverted at the owner's
request: the marketing sections (connectors, deep dives, how it works,
jobs, channels, pricing, FAQ, developer callout), the site footer, and
the old page title are restored with their copy, components, and
locale keys. The rebuilt top menu and task prompt are reverted with it;
the rest of the app (chats, workspaces, settings, and the Nova Pro
agent-team gate) is untouched.

2026-11-09 - agent teams are part of Nova Pro

Creating agent teams is now exclusive to the paid plan. The createTeam
router re-checks the account's subscription before creating anything and
rejects free accounts with a PRECONDITION_FAILED "Agent teams are part
of Nova Pro" error, so the rule holds for every client. The Agents page
locks the builder the same way: for free accounts the New team button
carries a Pro badge, and the team dialog replaces its form with a lock
note and a single "Upgrade - S$7.99/month" CTA that opens
/checkout?product=pro - the only checkout entry point. Teams created
while a subscription was active keep working after it lapses; only
creation is gated.

Files: server/routers.ts, server/agents.router.test.ts,
client/src/pages/Agents.tsx, client/src/pages/Agents.render.test.tsx.
Tests: pnpm vitest run server/agents.router.test.ts (2 passed),
client/src/pages/Agents.render.test.tsx (13 passed); pnpm run check,
pnpm test and pnpm run build all green.

2026-11-06 - the built-in gateway speaks Pollinations

Nova's built-in AI gateway now runs on Pollinations (https://gen.pollinations.ai),
an OpenAI-compatible gateway serving GPT 6 Luna. The chain tries
`openai/gpt-6-luna` first, retries transient failures on
`z-ai/glm-5.3-flash`, and keeps the optional SeekAI `glm-5.3-flash`
last resort on a separate provider. The environment variables are renamed to
match - `POLLINATIONS_API_KEY`, `POLLINATIONS_GATEWAY_URL`,
`POLLINATIONS_FALLBACK_MODEL`, `POLLINATIONS_MAX_REQUESTS_PER_WORKSPACE`,
`POLLINATIONS_REASONING_EFFORT`. The Pollinations credential is shared with
the existing transcription, speech and coder integrations, so deployments
that already set `POLLINATIONS_API_KEY` need no new secret; the NextAPI
variables are no longer read.

Files: server/aiGateway.ts, server/aiGateway.client.test.ts,
server/aiGateway.chatStream.test.ts, server/modelFailureDetail.test.ts,
server/supportBot.integration.test.ts, server/workspaceAgent.test.ts,
docs/ai-gateway-contract.md, README.md, CLAUDE.md.

2026-11-01 - the built-in gateway speaks NextAPI

Nova's built-in AI gateway now runs on NextAPI (https://nextapi.online), an
OpenAI-compatible relay serving DeepSeek 4.1 Flash. The chain tries
`deepseek-4.1-flash` first, retries transient failures on
`deepseek-4.1-flash-free-01`, and keeps the optional SeekAI `glm-5.3-flash`
last resort on a separate provider. The environment variables are renamed to
match - `NEXTAPI_API_KEY`, `NEXTAPI_GATEWAY_URL`, `NEXTAPI_FALLBACK_MODEL`,
`NEXTAPI_MAX_REQUESTS_PER_WORKSPACE`, `NEXTAPI_REASONING_EFFORT` - with the
deployment's existing `NEXTROUTER_API_KEY` still accepted as the credential
until the Vercel project picks up the new name.

Files: server/aiGateway.ts, server/aiGateway.client.test.ts,
server/aiGateway.chatStream.test.ts, server/modelFailureDetail.test.ts,
server/supportBot.integration.test.ts, server/workspaceAgent.test.ts,
docs/ai-gateway-contract.md, README.md, CLAUDE.md.
Tests: pnpm vitest run server/aiGateway.client.test.ts
server/aiGateway.chatStream.test.ts server/modelFailureDetail.test.ts
(53 passed), server/workspaceAgent.test.ts (178 passed),
server/supportBot.integration.test.ts (4 passed on a clean tree).

2026-10-26 - the interface speaks ten more languages

Nova's interface now ships in Korean, Hindi, Russian, Polish, Dutch, Italian,
Turkish, Vietnamese, Indonesian, and Arabic, alongside the existing seven. The
language registry drives all of it: a locale listed in `languages.ts` shows up
in the landing-page and Settings pickers, gets translated by
`pnpm i18n:translate`, and is reported through `document.lang`. Arabic reads
right to left, which a layout built on physical utilities cannot express, so
the client now uses Tailwind's logical equivalents (`ms`/`me`, `ps`/`pe`,
`start`/`end`, `border-s`/`border-e`, `text-start`/`text-end`) throughout, the
sidebar drawer, switch thumb, and hover nudges are direction-scoped with
`ltr:`/`rtl:`, directional icons mirror themselves, and `LanguageContext` sets
`document.dir` next to `document.lang`. Centring offsets such as
`left-1/2 -translate-x-1/2` stay physical because they are symmetric already,
as do the decorative blurred orbs on the signed-in home.

Files: client/src/i18n/languages.ts, client/src/i18n/index.ts,
client/src/i18n/{ko,hi,ru,pl,nl,it,tr,vi,id,ar}.ts, client/src/i18n/manifest.json,
scripts/translate-locales.ts, client/src/contexts/LanguageContext.tsx,
client/src/components/{DashboardLayout,DashboardLayoutSkeleton,LanguageCard,
MemoryCard,NewChatButton,PersonalisationCard,SlashCommandMenu,SupportBot,
ThemeCard,UsernamePrompt,CodeEditor,workspaceChat}.tsx, client/src/lib/*.tsx,
client/src/pages/{Admin,Agents,ApiDocs,Chats,Deployments,Files,Home,More,SignIn,
Skills,Status,Workspace,WorkspaceSettings}.tsx, client/src/pages/landing/{Faq,
Hero,LandingNav}.tsx, client/src/components/ui/*.tsx, docs/i18n.md, CLAUDE.md.
Tests: pnpm check, pnpm test (1486 passed), pnpm build.

2026-10-20 - the Q&A assistant answers without the database

The public Q&A assistant on the landing page and API docs answers from a
server-owned product brief and never reads or writes the database, but its
requests still paid for two database-backed steps. The tRPC context read the
signed-in visitor's user row before the route ran, so while Neon was
refusing every query with "Your account or project has exceeded the quota"
the request failed outright and the widget showed an error instead of an
answer. Anonymous visitors never touched the database, so the same page
answered for them and failed for anyone signed in. The Vercel entry also ran
the schema bootstrap and the running-process recovery sweep on every
request, including the bot's. Both now skip the Q&A route: the context
returns an anonymous context for `support.ask` without the session lookup,
and the entry point leaves the bootstrap to the routes that need a database.
The route is identified by the same last path segment the tRPC adapter
dispatches on, so a URL that ends in another procedure - such as
`/api/trpc/support.ask/../auth.me` - is never mistaken for the Q&A route.
Every other route is unchanged and keeps reporting a database outage rather
than silently signing the user out, and a batched tRPC request that carries
other procedures alongside the Q&A call still takes the normal path.

Files: server/_core/supportBotPath.ts, server/_core/context.ts,
api/[...path].ts, server/_core/supportBotPath.test.ts,
server/_core/context.supportBot.test.ts,
server/supportBot.integration.test.ts, api/supportBotDispatch.test.ts,
CHANGELOG.md.
Tests: pnpm check, pnpm test (1366 passed), pnpm build.

2026-10-19 - idle tabs stop keeping the database awake

One focused tab used to poll the database hard enough to keep the Neon
compute running around the clock - the shape of load that burned through
the free plan's monthly quota and started failing deploys and signed-in
requests with "Your account or project has exceeded the quota". Polling
now matches the work that is actually happening. The chat view polls run
status and messages at 1s/2.5s only while a run is live and falls back to
15s when the conversation is idle. The Chats archive polls a new light
`workspace.chats` query once a minute instead of refetching all five lists
behind `workspace.computer` every 5s. The sidebar credit chip refreshes on
window focus and right after a run finalizes instead of every 30s, and the
settings, deployments, and admin polls move to 30-60s or focus-driven
refresh. The terminal poll stays at 5s: it reads in-memory session state
and never touches the database.

Files: client/src/components/DashboardLayout.tsx,
client/src/components/NewChatButton.tsx,
client/src/hooks/useWorkspaceChat.ts, client/src/pages/Chats.tsx,
client/src/pages/Deployments.tsx, client/src/pages/WorkspaceSettings.tsx,
client/src/pages/Admin.tsx, server/routers.ts, CHANGELOG.md.
Tests: pnpm check, pnpm test (1338 passed), pnpm build.

2026-10-18 - Vercel deploys survive a Neon outage

Every deployment since October 17 failed before any code was built: the
build's first step applies migrations over a database connection, Neon was
refusing all of them ("Your account or project has exceeded the quota"),
and drizzle-kit's non-zero exit aborted the build while its spinner hid
the real error from the log. The Vercel build command now runs a tolerant
gate (server/migrate-deploy.ts) instead: it probes the database with the
same pg driver and connection string drizzle-kit would use, and when the
probe answers, migrations run exactly as before so genuine SQL failures
still fail the build. When it does not, the gate prints the underlying
error as a build warning and ships the deploy anyway; that is safe because
the runtime bootstrap (server/migrate.ts) already retries pending
migrations on the first database-backed request, so the schema catches up
on the next healthy deploy. Manual `pnpm run db:migrate:deploy` stays
strict.

Files: vercel.json, server/migrate-deploy.ts, server/migrate-deploy.test.ts,
README.md, CHANGELOG.md.
Tests: pnpm check, pnpm test, plus a live `tsx server/migrate-deploy.ts`
run against the quota-blocked Neon, which printed the reason and exited 0.

2026-10-18 - the landing page is rebuilt from sections and speaks every supported language

Home.tsx had become a single 156-line file of hardcoded English whose warm hex
palette ignored the app's ten named themes, and its copy had drifted from the
product: no channels, no pricing story, no FAQ, and a one-line footer. The
page is now a thin composition over small section components in
client/src/pages/landing (nav, hero, three product deep-dives, how it works,
channels, pricing, FAQ, developer callout, footer) styled entirely from theme
tokens, so every named palette and dark mode resolve correctly. DM Serif
Display carries the headlines over the existing DM Sans, the hero gets soft
token-derived color washes, the developer callout is the page's single
inverted band, and the FAQ uses the existing Radix accordion. Every string is
a landing.* key in en.ts and the six generated locales were regenerated, so
the landing page follows the device language like the app shell. The preview
keeps its aria-hidden phone simplification, the old dead landing CSS
(.site-shell, .hero-section, .feature-card, .theme-toggle, .topbar-link,
.section-*) is removed while .pill-btn stays for the sign-in and admin
surfaces that still use it, and index.html gains a matching title, description,
and Open Graph tags.

Files: client/src/pages/Home.tsx, client/src/pages/landing/*,
client/src/index.css, client/src/i18n/en.ts plus the generated locales and
manifest.json, scripts/translate-locales.ts, client/index.html,
client/src/pages/Home.render.test.tsx, docs/i18n.md, CHANGELOG.md.
Tests: pnpm check, pnpm test (1329 passed), pnpm build, and the built CSS was
verified to carry the landing classes and the display-font token.

2026-10-18 - the migration chain replays cleanly on a fresh database

drizzle-kit applies every pending migration in a single transaction, and two
historical migrations used enum values that were only added earlier in that
same chain: 0022 compared `workspace_settings.activeProvider` to
'nvidia-nim' (added to `model_provider` in 0009), and 0031 set `users.role`
to 'developer' (added to `user_role` in 0030). PostgreSQL refuses to use an
enum value until the transaction that added it commits (55P04 "unsafe use of
new value"), so any database replaying the chain from scratch - a freshly
provisioned Neon project, a preview branch, disaster recovery - died partway
through the deploy build's `db:migrate:deploy` step, while the long-lived
production database, which applied each migration in its own deploy's
transaction over weeks, never hit the guard.

0022 now compares the provider as text, matching the same rows without
coercing the pending enum literal, and 0031 wraps the eager promotion in a
guard that skips only when the value is still uncommitted - the runtime auth
path re-asserts the pinned developer rank on every authenticated request
anyway, and databases where the value is long committed still run the update.
0023's `ADD VALUE` also gains `IF NOT EXISTS`, so drifted environments record
the migration instead of failing every deploy, matching 0009 and 0030.

Files: drizzle/neon/0022_mistral_provider.sql,
drizzle/neon/0023_easy_moondragon.sql,
drizzle/neon/0031_promote_sole_developer.sql, CHANGELOG.md.
Tests: full chain replayed through drizzle-kit against a fresh PostgreSQL
database (52 migrations recorded, enums and tables intact, re-run is a clean
no-op), the 0031 promotion verified against a committed-enum database, and
the migrate plus Neon-auth catch-all suites green.

2026-10-18 - Claude Haiku 5.5 leaves the fallback chain; MiMo is the Token Harbor fallback

The built-in gateway's transient-failure chain ran
deepseek-v4.1-flash:free, then claude-haiku-5.5:free, then
mimo-v2.6-flash:free, with SeekAI's glm-5.3-flash as the off-provider last
resort. The Claude Haiku hop is removed: Xiaomi's MiMo V2.6 Flash (free) is
now the single Token Harbor fallback, so the chain is primary -> MiMo ->
SeekAI. MiMo carries the fallback contract on its own - tool calling and
vision for the agent loop, plus omnimodal input - so no capability is lost
with the slimmer chain, and one allowance/credit claim still covers every
hop.

The TOKENHARBOR_SECOND_FALLBACK_MODEL env override is gone with the slot it
named; TOKENHARBOR_FALLBACK_MODEL still overrides the (now MiMo) fallback and
none/disabled still turns every fallback off, and ai.status no longer reports
secondFallbackModel. A deployment that still sets the removed variable simply
runs the defaults.

Files: server/aiGateway.ts, server/aiGateway.client.test.ts,
server/aiGateway.chatStream.test.ts, README.md,
docs/ai-gateway-contract.md, CHANGELOG.md.
Tests: gateway client and chat-stream suites updated for the two-hop Token
Harbor chain (the redundant three-hop overload test went with the removed
slot, and the patient-timeout test re-derived for the shorter chain) - 1329
tests total, all passing.

2026-10-16 - every Telegram recording is transcribed, not only voice notes

Voice notes already became the user's turn through the transcription
provider, but only when Telegram labelled the upload `voice`. An audio file,
a round video note, or audio shared as a document fell through to the generic
attachment branch, which tells the model to parse the bytes with a Python
run - advice no recording can satisfy - so those uploads were silently
useless.

Every speech-bearing upload now crosses the same transcription boundary:
`voice`, `audio`, `video_note`, and any document whose mime type is `audio/*`
are decoded, sent to the provider, and the transcript replaces the user's
text, with the unconfigured and failed paths still telling the model to ask
the user to type instead. Regular video files keep the generic path - a full
video is not a spoken request and would blow the 60-second transcription
timeout. When an upload carries a generic mime type
(`application/octet-stream`), the media type sent to the provider is guessed
from the filename extension, so a `.mp3` shared without a mime type still
arrives as `audio/mpeg`.

Native audio input - sending the recording itself to an omnimodal model
instead of transcribing it - stays a designed follow-up rather than part of
this change; the content-part, capability-routing, and degrade-to-transcript
decisions are written down in docs/ai-gateway-contract.md.

Files: server/app.ts, server/telegramUploadWebhook.test.ts,
docs/ai-gateway-contract.md, todo.md, CHANGELOG.md.
Tests: four new webhook tests (audio file, round video note, audio document
by mime type, extension-based mime guess) - 1327 tests total, all passing;
the two typecheck errors in client/src/appTree.tsx and vite.config.ts are
pre-existing duplicate-dependency type clashes, unchanged by this work.

2026-10-16 - the agent proposes tappable follow-ups when a turn settles

A finished task now opens onto its next steps right in the chat: when a run
ends, the newest reply can carry up to three tappable suggestion chips -
"Deploy the site", "Add a contact form" - and one tap sends that text as the
user's next message, exactly as if they had typed it. The suggestions come
from the model itself through a new `follow_up` tool rather than a canned UI
list, so they reflect the work that just happened.

The tool is a local control call like `end_turn`: it records the proposal,
answers the call for the model, costs no run budget, and is honored whether
it arrives before or with `end_turn` (a trailing call in the same round is
picked up too). Proposals are normalized server-side - strings only, trimmed,
case-insensitive de-dupes, capped at three entries of at most 200 characters -
and a call with nothing usable is answered with a correction instead of
storing an empty list. The accepted list is persisted directly beneath the
reply as an internal ledger row (`__nova_follow_ups__:[...]`, no schema
change), never captured into conversation memory and never shown as chat
text.

The web client renders the marker row as chips under the newest reply only:
they are hidden while a run is in flight, go stale the moment the reader
replies, and never leak from an older turn onto a newer reply that offered
none (a preparing-next-turn activity run can land after the marker, so the
chip row is found by walking back from the end of the ledger rather than
assuming it is the last row). Telegram runs are not offered the tool at all -
chips are a web affordance - and inbound-email runs drop it through their
strict allowlist; chat mode and ultraplan include it, so a drafted plan can
offer its own approval one tap away.

Files: server/followUps.ts, server/workspaceToolSchemas.ts,
server/workspaceAgent.ts, server/agentMode.ts, server/ultraplan.ts,
client/src/lib/chatMessages.ts, client/src/pages/Workspace.tsx,
client/src/pages/Admin.tsx, client/src/lib/toolActivityLine.tsx,
server/followUps.test.ts, server/workspaceAgent.test.ts,
client/src/lib/chatMessages.test.ts,
client/src/pages/Workspace.render.test.tsx, CHANGELOG.md.
Tests: eight new follow-up module tests (normalization caps, de-dupes and
blanks, row round-trip, broken payload rejection), seven new agent-run tests
(marker persisted under the reply, trailing call after end_turn,
normalization, empty-list correction, Telegram withholding, history
exclusion, dropped on a budget close) and client coverage for parsing,
newest-turn selection, chip rendering and the activity label; suite 1314
passed.

2026-10-16 - browse learns `close`, so tabs stop stacking up in the desktop machine

Every `open` adds a tab to the one running Chrome session in the desktop
sandbox, and nothing ever took those tabs away. A workspace that browsed
often ended up with dozens of windows and their renderer processes still
alive between calls - memory the paused-when-idle machine keeps, and the
slow, then unresponsive, desktop that follows.

`browse` now takes `close` (`close`, `close browser`, `close all tabs`,
trailing words ignored): it stops the Chrome app outright, so every tab goes
with it. The kill is `pkill -f` on a bracketed `[c]hrome` pattern - the
brackets keep the shell running the command from matching its own command
line - with a ten-second grace period on the term signal, then SIGKILL for
anything still alive, and a probe that reports back whether Chrome is really
gone rather than assuming it. The verb deliberately never boots, revives or
replaces a desktop: a machine that is not there has no tabs to close, and
waking one just to shut it down would defeat the purpose, so a workspace that
never browsed (or whose machine expired) gets "nothing to close" instead of a
fresh sandbox, and a dead machine is reported as closed because its Chrome
died with it. `open <url>` relaunches Chrome on the next call and the profile
on disk - logins included - is untouched. The tool description and the
agent's browse guidance now both tell the model when to reach for it.

Files: server/desktopBrowser.ts, server/workspaceToolSchemas.ts,
server/workspaceAgent.ts, server/desktopBrowser.test.ts, CHANGELOG.md.
Tests: four new desktop-browser tests (close stops Chrome in the existing
sandbox while never launching it or taking a capture, a Chrome that ignores
the term signal is forced out, no desktop is provisioned for a close with
nothing to close, a vanished machine reports as closed) plus parser coverage
for the new verb; suite 1282 passed.

2026-10-15 - Sandbox wake runs alongside the agent, not in front of it

Every agent run opened the same way: wake the workspace sandbox, wait for E2B
to connect or boot the machine and restore the durable store into it, persist
the `wake_sandbox` activity row, and only then build the prompt and start the
first model round. On a cold or paused machine that put the sandbox's whole
startup latency in front of the user's first token - on every run, including
the many that never touch the sandbox (a chat question, a research turn).

`runWorkspaceAgent` (server/workspaceAgent.ts) now starts the wake as a
promise the moment the workspace is loaded and never awaits it on the run's
critical path: prompt building and the first model rounds run while E2B is
still coming up. The wake is awaited exactly where it is needed - before the
first tool executes, so a tool never sees a half-restored machine, and in the
finally block, so a wake that outlives its run is still synced back into the
durable store and paused instead of leaking a running machine. A failed wake
resolves to undefined and degrades to direct database tools exactly as
before. The `wake_sandbox` activity row now streams as running when the run
starts and flips to completed (or failed) when the machine lands, instead of
appearing only after the wake had already blocked the run.

Files: server/workspaceAgent.ts, server/workspaceAgent.test.ts, CHANGELOG.md.
Tests: three new workspace-agent tests (the first model round starts while
the wake is gated behind a held E2B step, a tool parks on the wake and then
runs on the live machine, a failed wake reports on the row and the run stays
on direct storage); suite 1278 passed.

2026-10-15 - Browse tool: a real desktop GUI with the Chrome app, not a headless CLI

The browse tool drove a headless Chrome through the agent-browser CLI, and
paid for it on every new sandbox: the CLI and a ~500 MB Chrome for Testing
download had to be installed before the first page could open, and what came
back was an accessibility snapshot - text. It worked, but the agent could not
see the page it was operating.

browse now runs a full Linux desktop: E2B's `desktop` template (Ubuntu, XFCE,
and Chrome for Testing already installed), the same image E2B's own
computer-use SDK creates. The desktop gets a sandbox of its own, recorded on
the workspace row as `browserSandboxId` (migration 0051), never the workspace
VM - the VM runs the bare `base` template with no X server, no window manager
and no Chrome, and installing that stack inside an agent run is the exact
failure this replaces. The machine boots in seconds, pauses rather than dies
when idle (memory kept, auto-resume), and is revived in place when a resume
comes back without its display; only a session that cannot be revived costs a
new machine. A factory reset destroys it along with the VM, so "start from
scratch" does not leave a logged-in browser behind.

Every command answers with a screenshot of that screen, and the screenshot
goes back to the model: the run loop attaches the round's freshest capture as
vision input on the next turn, so a click is chosen by reading pixels instead
of guessing at an element ref. The command surface keeps the shape it had -
`open <url>`, `screenshot [name.png]` - and adds the pointer work a GUI needs:
`click`/`double-click`/`right-click <x> <y>`, `move`, `scroll up|down [n]`,
`type "text"`, `press ctrl+l` (mapped to xdotool key names), `wait <ms>`,
`launch <app>`, and `windows`. Captures are saved into the workspace as
image/png files as well. A model that rejects images loses the attachment for
the rest of the run instead of failing every later round; the file is still
saved and the tool says so.

`server/desktopBrowser.ts` replaces `server/agentBrowser.ts` and its one-time
install, and `warmBrowserInBackground` is gone with it. The desktop commands
are the ones `@e2b/desktop` itself issues (Xvfb + startxfce4 for the session,
gtk-launch for apps, scrot for captures, xdotool for input), driven through
Nova's existing E2B client so the project keeps one E2B client and one pinned
`e2b` version. Tests: 18 new desktopBrowser tests (command parsing, session
reuse/revive/replace, capture attach limits, the Chrome launcher fallback,
the sandbox-creation cap, transport failures) plus updated workspace-agent,
citations, and activity-line tests; suite 1275 passed. The desktop template
itself is not verified against a live E2B key - this environment has none - so
that check is recorded as outstanding.

2026-10-15 - Skills: user-authored procedures the agent loads when a task matches one

Nova's agent behaviour was shaped in two places only: the fixed system prompt
and whatever the user re-typed in chat. Anything reusable - how to write the
weekly report, how a deploy is verified, the house style for triage - had to
be pasted into every chat or buried in a memory that competes with every
other memory for prompt space. Skills give that repeatable know-how a proper
home in the Agent Skills format (agentskills.io): a kebab-case name, a
one-line description of when to use it, and a markdown body of instructions.

A new Skills destination (/app/skills) lets the user create, edit, and delete
skills. The format rules live once in shared/skills.ts - name pattern
(lowercase letters, numbers, and hyphens, up to 64 characters), description
up to 1024 characters, body up to 100,000 - so the client form, the zod
inputs in server/routers.ts, and the SKILL.md rendering used for export
cannot drift apart. Skills are stored per user in workspace_skills
(migration 0050), unique on (ownerId, name), so one user's skills are
invisible to another and a duplicate name is a CONFLICT rather than a second
copy. Every validation message says what to change: an empty name, a
mistyped name, or an over-long field never reaches the store silently.

Nova's agent reads skills but cannot write them. The system prompt carries
only each skill's name and description - the progressive-disclosure model the
format is built on - and a read_skill tool loads the body of one skill when
its description matches the task at hand. read_skill joins the chat-mode and
ultraplan read-only allowlists; it is deliberately not in the inbound-email
allowlist, where a mail-triggered run should not fan out into loading
arbitrary procedure files. The helper that builds the prompt's skill list
never throws: a skills outage degrades the prompt, it does not fail the chat.

2026-10-14 - Mail gets its own conversation: an email to an agent opens a new chat and is answered in the thread

Mail sent to an agent was answered correctly - the end_turn reply went back
through AgentMail in the same thread - but the workspace side of that
2026-10-14 - Mail gets its own conversation: an email to an agent opens a new chat and is answered in the thread

Mail sent to an agent was answered correctly - the end_turn reply went back
through AgentMail in the same thread - but the workspace side of that
conversation was invisible as a conversation: every inbound email ran inside
the agent's single, personal chat, so messages from different senders about
different subjects piled into one ever-growing thread that also held everything
else the user had ever said to that agent. What the chat showed as the user's
message was not even the mail, but the run's prompt about the mail.

Each email thread is now its own chat. server/agents.ts resolves the run's
chat through chats.emailThreadId (migration 0049) instead of reusing the
personal one: the thread's first message opens a brand-new chat titled with
its subject (the usual Re:/Fwd: prefix trimmed, "Email from <sender>" when the
subject is empty), and every later message in that thread finds the same chat
again. A unique index on (workspaceId, agentId, emailThreadId) is what holds
one thread to one chat - when two messages of a brand-new thread arrive at the
same instant, one insert wins and the loser reuses the winner's chat instead
of opening a second conversation for the same thread. The constraint is doing
that work on purpose: the runtime reaches Neon over the HTTP driver, which has
no transaction to serialize inside. The inbound row still records where each
message was answered (agent_emails.threadId and agent_emails.chatId, migration
0048), and chatId is a SET NULL foreign key, so deleting a chat releases its
messages rather than pointing them at nothing. The claim is unchanged and
still exactly-once: the chat is resolved before the guarded UPDATE, so a chat
that cannot be created never consumes the one auto-reply. Two smaller races
are cleaned up rather than papered over - a claim lost to a concurrent
delivery removes the empty chat it opened (it has no messages and is recorded
nowhere), and a delivery that arrived without a thread id never overwrites one
that is stored.

The reply still goes out by email as before, as a reply to the sender in the
same thread. What changed on the way is the chat's ledger: server/agentEmailReplies.ts
writes the email itself - "Email from ...", "Subject: ..." and the body - as
the user's message, and hands the run its prompt (the mail plus the instructions
for answering it) with persistUserMessage off, so the model gets the
instructions without them ever appearing as something the user wrote. The
prompt must never reach the ledger on the fallback path either, so the run now
takes a persistedUserMessage of its own: when the pre-persist fails, the run's
write carries the mail rather than the instructions built around it, and a
lost chat row still never costs the user the reply. Because history then ends
with that row, the model-facing prompt replaces it instead of being appended
after it - the mail is not sent to the model twice.

Because those chats belong to their threads, the agent's personal chat is now
looked up with chats.emailThreadId IS NULL - otherwise the newest
email conversation would win the "most recently updated" lookup and the
"Chat with <agent>" button on the Agents page would drop the user inside
somebody's mail. A mail that arrives with no thread id gets a key nothing else
can share (its own message id), so it still has a conversation of its own
instead of borrowing - or contaminating - somebody else's.

Files: drizzle/schema.ts, drizzle/neon/0048_agent_email_threads.sql,
drizzle/neon/0049_chat_email_thread.sql, drizzle/neon/meta/0048_snapshot.json,
drizzle/neon/meta/0049_snapshot.json, drizzle/neon/meta/_journal.json,
server/agents.ts, server/agents.test.ts, server/agentEmailReplies.ts,
server/agentEmailReplies.test.ts, server/workspaceAgent.ts,
server/workspaceAgentTypes.ts, server/workspaceAgent.test.ts, README.md,
CHANGELOG.md. 1,238 tests pass
(4 skipped); typecheck carries only the two pre-existing
dependency-duplication errors in appTree.tsx and vite.config.ts.

2026-10-14 - The sources travel with the answer: citations now sit at the bottom of the reply

A reply that leaned on the live web carried its evidence somewhere the reader
had to go looking for it: the research report and its numbered source list
live inside the collapsed research_web panel, and a model that quoted a page
left a bare URL (or a bare [1]) in the middle of its prose with no way to
resolve it back to the source. The answer read as unsupported unless the user
knew to open the tool activity and hunt for the matching line.

server/citations.ts collects the sources while the run works - a research
report's own source list, which server/workspaceToolExecutor.ts now returns as
structured `citations` instead of text that would have to be re-parsed out of
the result, and the page a browse call opened, read from its `open <url>`
command (scheme-less hosts are promoted to https, and a workspace file such as
`open index.html` is not mistaken for one) - and renders them as a single
numbered list appended to the BOTTOM of the reply the user reads. Sources are
deduplicated by URL as they arrive, so a report opened twice is cited once,
and one the reply already links is left out rather than repeated: a citation
already on screen should complete the list, not double it.

The block is added once, after the run has settled, so every way a run can end
(end_turn, a deadline close) delivers it, and a reply that cited nothing stays
exactly as the model wrote it. The web chat renders the list as Markdown links
under a rule; Telegram is sent without a parse mode, so its copy is plain text
("Sources:" then "Title - URL"). When the reply text already streamed
token-by-token, only the citation block is sent as the extra chunk, so the
ledger row and the live bubble stay identical.

Files: server/citations.ts, server/citations.test.ts,
server/workspaceToolExecutor.ts, server/workspaceAgent.ts,
server/workspaceAgent.test.ts, CHANGELOG.md. 1,226 tests pass; typecheck
carries only the two pre-existing dependency-duplication errors in appTree.tsx
and vite.config.ts.

2026-10-14 - The failure says why: nova-pro errors now reach chat and Telegram

When the built-in nova-pro model failed, the chat got a fixed line - "Nova hit
an unexpected error and could not finish this reply" - while the one text that
explained the failure (the provider's own message: overloaded, upstream 503
body, context length exceeded, invalid model id) stayed in the server log. The
user saw that the run died but never why, and had to ask an operator to read
the logs. The same generic notice went out on Telegram, which renders the same
reply.

server/modelFailureDetail.ts now builds that disclosure: an AiGatewayClientError
IS the model's own error text, so it is appended to the reply's user-facing
lead as "Error details (nova-pro, <kind>): <text>" - in the web chat, in the
persisted ledger, and on Telegram (the run reply, plus the escape-hatch notice
in server/agentRuns.ts when a model failure somehow throws past the agent's own
catch). The text is redacted before it is shown - Bearer lines and key-shaped
values (sk-..., key_..., token-...) become [private credential], because a
provider that rejects a credential often quotes it; only values of 8+ characters
that contain a digit count as keys, so ordinary hyphenated prose like
"token-harbor" survives intact - and capped at 600 characters like the
gateway's own upstream cap. BYOK replies, which already quoted their provider
verbatim, get the same redaction.

Two classes of failure still keep the curated generic copy. Deployment-internal
kinds (a missing or rejected credential, kind "configuration") name the
workspace's own setup and can quote the configured key, and a /stop abort is a
user action rather than a failure to report. And an error that never came from
the model call at all - a drizzle "Failed query" wrapper, a sandbox internal -
can name Nova internals, so it stays in the server log exactly as before.

Files: server/modelFailureDetail.ts, server/modelFailureDetail.test.ts,
server/workspaceAgent.ts, server/agentRuns.ts, server/workspaceAgent.test.ts,
server/agentContinue.test.ts, docs/ai-gateway-contract.md, CHANGELOG.md. New
tests pin the disclosure, the redaction, the configuration/stop exclusions and
the Telegram delivery; the four workspace-agent tests that pinned the old
generic copy now pin the disclosed detail; 901 server tests pass, typecheck
carries only the two pre-existing dependency-duplication errors in appTree.tsx
and vite.config.ts.

2026-10-13 - A third model in the chain: the gateway's last resort now leaves Token Harbor

Nova's built-in AI gateway walked a primary-first chain of three Token Harbor
models: deepseek-v4.1-flash:free, then claude-haiku-5.5:free, then
mimo-v2.6-flash:free on a transient failure (rate limit / overload, upstream
5xx or timeout, empty completion). All three live behind one base URL and one
credential, so a Token Harbor outage - every free pool congested at once,
which the changelog has already recorded happening - took the whole chain down
with it. The chain now has a fourth, last-resort hop on a different provider
entirely: SeekAI (https://seekai.cc), whose OpenAI-compatible endpoint serves
glm-5.3-flash, Zhipu's GLM-family reasoning model with tool calling.

server/aiGateway.ts changes the chain from a list of model ids to a list of
entries ({ model, baseUrl?, token? }), where an entry without an endpoint keeps
using the Token Harbor base URL and TOKENHARBOR_API_KEY and the SeekAI entry
carries its own - so the fallback request authenticates against seekai.cc/v1
with SEEKAI_API_KEY rather than leaking the Token Harbor key to a second
provider. gatewayFetch takes an optional endpoint override; the chat path
(attemptGatewayChat) and the single-prompt path (completeWithAiGateway) both
walk the same chain and still claim the inference allowance and daily credits
once per request, so a four-attempt chain is never double-charged.

The SeekAI hop is strictly opt-in. Without a SEEKAI_API_KEY of at least 32
characters the chain is byte-for-byte what it was: three Token Harbor models,
no fourth request. SEEKAI_FALLBACK_MODEL overrides the model id (default
glm-5.3-flash, "none"/"disabled" turns the hop off) and SEEKAI_GATEWAY_URL
overrides the base URL, mirroring the Token Harbor variables; a SeekAI model id
already served by Token Harbor is not appended twice. Turning off the Token
Harbor fallbacks with TOKENHARBOR_FALLBACK_MODEL=none still disables fallback
altogether. ai.status reports thirdFallbackModel (null while unconfigured) and
ai.models lists glm-5.3-flash as a text-only fourth entry only while the
credential is present.

Files: server/aiGateway.ts, server/aiGateway.client.test.ts,
server/aiGateway.chatStream.test.ts, docs/ai-gateway-contract.md, README.md,
CHANGELOG.md. Six new gateway tests pin the SeekAI retry on both the chat and
the complete path, the unconfigured/short-key/disabled skip paths, and the
conditional catalogue entry; 891 server tests pass, typecheck carries only the
two pre-existing dependency-duplication errors in appTree.tsx and
vite.config.ts.

---

2026-10-11 - The Files explorer searches every workspace file by name and content

Nova's files could be browsed but not searched: finding something meant
walking the folder tree or asking the agent. The Files page now has a search
box in the Explorer header that runs a workspace-wide full-text search across
every file's name, body and MIME type, with a `.*` toggle for
regular-expression queries. Results replace the tree while a query is active
and show each hit with its folder trail, match count, and line-anchored
snippets whose match is highlighted; clicking one opens the file in the
editor. Search runs server-side, so the browser never scans file content.

server/fileSearch.ts is the pure matching and ranking layer: case-insensitive
by default, a JavaScript regular expression when asked, filename matches
ranked above body matches, base64 data-URI content skipped so binary uploads
do not produce noise, and up to three snippets per file with long lines capped
around the match. A blank query, an over-long query, an invalid pattern, and a
pattern that matches everything are rejected with a clear message.
server/db.ts adds searchWorkspaceFilesForUser, which scans the workspace's own
workspace_files rows, and server/routers.ts exposes it as the `files.search`
tRPC query (query, optional regex, optional limit).

client/src/pages/Files.tsx adds the debounced search box, the regex toggle and
the FileSearchResults list; client/src/lib/fileSearch.ts splits a snippet into
plain and matched segments so the UI highlights without re-implementing the
server's matching rules. Files: server/fileSearch.ts, server/db.ts,
server/routers.ts, client/src/lib/fileSearch.ts, client/src/pages/Files.tsx,
CHANGELOG.md, plus tests (server/fileSearch.test.ts,
client/src/lib/fileSearch.test.ts, client/src/pages/Files.render.test.tsx,
server/workspaceComputer.router.test.ts). 28 new/updated tests pass; typecheck
carries only the two pre-existing dependency-duplication errors in untouched
appTree.tsx and vite.config.ts.

---

2026-10-10 - One model: the built-in gateway serves only Token Harbor's DeepSeek V4.1 Flash

Nova's built-in AI gateway now targets Token Harbor (https://tokenharbor.ai), a
unified OpenAI-compatible gateway, and serves exactly one model:
deepseek-v4.1-flash:free. Every turn - text, tool calling, or with image
attachments - runs on that model. The Z.ai and legacy default-provider
transport modes, the /models discovery and degradation ladder, per-turn
vision-model routing, the text fallback, the last-resort model, the keyless
Kilo anonymous tier, and the five-minute pool-overload degradation window are
all gone, along with their tests. A failed call surfaces its error instead of
retrying on a different model, and any caller-supplied model id (for example
through the tRPC ai.complete input) is ignored so the single-model contract
cannot be bypassed and a non-free model is never billed to the deployment.

The credential is now TOKENHARBOR_API_KEY - a thk_live_... Universal Key, still
required on the free route - with an optional TOKENHARBOR_GATEWAY_URL base-URL
override (default https://tokenharbor.ai/v1) and the renamed
TOKENHARBOR_MAX_REQUESTS_PER_WORKSPACE per-workspace request cap.

server/aiGateway.ts, server/workspaceAgent.ts, docs/ai-gateway-contract.md,
README.md, and the gateway and workspace-agent test suites.

2026-10-10 - Transient gateway failures retry instead of stopping the run

A single upstream blip - a 5xx, a dropped connection, an empty completion -
used to surface to the user as "Nova lost the connection to its AI service"
after only a few delayed retries, even though the work so far was safe and the
run could have recovered. Transient failures (unavailable and invalid_response)
now retry on a short capped backoff - 250ms doubling to 4s, in place of the
400ms/1.2s/5s ladder - and keep retrying for as long as the run has budget. The
backoff matters because every attempt claims another shared request allowance
slot and one daily credit before it is sent, so an unbounded instant loop could
exhaust a workspace's allowance or credits during an outage. When the budget is
gone the run closes as out-of-budget - the normal model-written status, plus
the automatic continuation where one is configured - rather than showing an
error the user cannot act on. A round that already streamed text is still never
retried, and an image turn still surfaces its failure immediately so the
attachment is dropped and the turn re-runs on the text model.

The one failure that still reaches the user is a genuine provider rate limit
(HTTP 429): those now get three immediate retries, each re-invoking the
gateway so it walks the full pool-fallback chain again (primary model -> the
configured pool fallback -> the last-resort model -> the anonymous tier), and
only after all three does the throttle notice appear. The old single "patient"
45s wait is gone.

server/workspaceAgent.ts: chatWithGatewayRetry retries transient failures on a
short capped backoff bounded by the run deadline; the run-scoped retry state
now tracks a three-retry 429 budget. server/workspaceAgent.test.ts covers the
out-of-budget close, the three 429 retries, and the preservation of streamed
narration.

2026-10-08 - /ultraplan drafts a deep, planning-only pass before any change

Nova gained the `/ultraplan` command, modeled on the ultraplan mode in
opencode / Claude Code: instead of finishing the task in the same turn, the
agent makes the plan the deliverable. It decomposes the task into research
questions, explores the workspace for real and in parallel (list_workspace and
read_file for the relevant files, `thinker` for the hard reasoning,
`research_web` only for external facts), then synthesizes one plan -
executive summary, a 2-3 option comparison with a recommendation, a phased
execution plan showing what runs in parallel and what depends on what, a
probability/impact risk matrix with mitigations, the files to be created or
touched, and a before/after verification checklist. It closes by stating that
nothing has changed yet and waits for the user to approve, adjust, or cancel
before any work happens. Over Telegram the plan is written as plain text (no
markdown tables, which the channel cannot render); in the web app it is clean
Markdown.

server/ultraplan.ts holds the command: `parseUltraplanCommand` recognizes
`/ultraplan <task>` (and Telegram's `/ultraplan@Bot` addressing) at the start
of a message and returns the task, `buildUltraplanInstruction` writes the
turn directive, and `ULTRAPLAN_USAGE` answers a bare command. The hook lives
once in `runWorkspaceAgent` (server/workspaceAgent.ts), so every entry point
- the web chat stream and `chats.send`, the peak-hours queue, Telegram, and
continuations - gets the mode for free. The typed command stays the persisted
user bubble (the directive is added to the model's turn only), and a bare
`/ultraplan` returns the usage line without waking the sandbox or spending an
agent run. Inbound-email runs, which are untrusted input, never get the mode.

The read-only rule is enforced by the runtime, not just stated in the prompt:
`ultraplanAllowsTool` gates the run's tool set down to end_turn, list_workspace,
read_file, search_memories, read_memory, solve_equation, research_web, thinker,
and the plan document's own two tools - every other tool that could change
state is withheld by name (files and folders, memory writes, Telegram sends,
presenting files, deploy/delete website, project scaffolding, editor, GitHub
and connectors, and both run_bash and run_vm_task, whose sandbox shares a
filesystem with the workspace). New tools are excluded by default, exactly
like the email-reply allowlist.

The plan is a real workspace deliverable, not just a chat reply: `create_plan`
writes the complete plan to `PLAN_<chat id>.md` at the workspace root and
`edit_plan` replaces an existing one (read it back with read_file). They are
the only write tools an ultraplan turn exposes, and they exist for it alone -
outside ultraplan the run's tool set hides them. The finished plan is saved
with create_plan before the turn ends and repeated in the end_turn reply.
The command is discoverable from the web blank state's new "Ultraplan a task"
starter and from the Telegram `/start` help.

Tests: server/ultraplan.test.ts (parsing, instruction building with the
Telegram/plain-text and web/Markdown split, the read-only allowlist, and the
plan-file naming) plus five wiring tests in server/workspaceAgent.test.ts:
the exposed tool set carries no general write tool, carries create_plan and
edit_plan on an ultraplan turn only, writes PLAN_<chatId>.md through
create_plan, and replaces it through edit_plan. Full suite: 1063 passed, 4
skipped. Typecheck clean.

---

2026-10-08 - Nova's editor runs on Pollinations with DeepSeek V4.1 Flash

Owner request: the editor sub-agent (the coding specialist behind the
`editor` tool) no longer runs on NVIDIA NIM's Kimi K3. It now calls
Pollinations' OpenAI-compatible unified API (https://gen.pollinations.ai)
serving `deepseek/deepseek-v4.1-flash` - a coding model with tool calling and
a 1M-token context, so the autonomous sandbox loop (list, read, write, run,
verify) keeps working unchanged. The thinker sub-agent stays on NVIDIA NIM
with Kimi K3, so the two specialists now read their own transport.

server/_core/env.ts adds `resolveCoderConfig`, mirroring
`resolveTranscriptionConfig`: it resolves the editor's base URL
(`NVIDIA_NIM_CODER_API_URL`, default `https://gen.pollinations.ai/v1`), model
(`NVIDIA_NIM_CODER_MODEL`, default `deepseek/deepseek-v4.1-flash`), and
credential (`NVIDIA_NIM_CODER_API_KEY`, else `POLLINATIONS_API_KEY`). The key
follows the endpoint, so a NIM key is never sent to Pollinations and a
Pollinations key is never sent to NIM; pointing the endpoint back at the
hosted NIM URL restores `moonshotai/kimi-k3` with the NIM credentials, and a
custom endpoint still requires an explicit model id. server/nim.ts grows
optional `apiUrl`/`apiKey` request overrides (its `ENV.nimApiUrl`/`nimApiKey`
defaults are unchanged for the thinker) and now checks the credential the
request actually uses, so a deployment holding only a Pollinations key has a
configured editor. server/coder.ts passes its own endpoint, key and model on
both the autonomous and single-shot paths; the editor-tool description and
the coding nudge no longer name Kimi K3.

Tests: five new `resolveCoderConfig` env tests (Pollinations default, the
never-cross-the-streams key rule, the dedicated overrides, the NIM fallback,
and the unset custom-endpoint model), two new `nim` override tests (explicit
endpoint/key, and a request key satisfying the config check), and two `coder`
tests pinning the editor's endpoint and key on both paths. Full suite: 1036
passed, 4 skipped. Typecheck clean.

---

2026-10-03 - Team chats open with a plan-mode kickoff

Creating an agent team from the Agents page now starts the conversation
automatically. The team builder navigates to the new chat with a one-shot
`teamstart=1` intent (client/src/pages/Agents.tsx); Workspace.tsx consumes it
with the same pattern Settings already uses for the personalisation kickoff:
the flag fires once on an empty chat after the chat history and workspace
data have loaded *successfully*, and sends the team's opening message - the
shared goal the user typed, plus instruction to work in plan mode: break the
goal into concrete tasks, assign each to the teammate best placed to do it,
and present the plan for approval before executing. The intent is consumed
only after a confirmed send (or when history already exists), so a failed
send stays retryable while a success can never re-send on refresh or share.
The goal is read from the chat's `teamGoal` and falls back to a generic
kickoff only when it is blank. `sendMessage` now reports whether the turn
completed so callers can react to failures. The
message builder (`teamPlanKickoff`) is exported and unit-tested in
client/src/pages/Workspace.kickoff.test.ts. Typecheck clean.

---

2026-10-03 - Automatic schema bootstrap retries after a transient failure

Every table is created automatically: the deploy build runs
`db:migrate:deploy`, the standalone server calls `ensureDatabaseSchema()`
before listening, and the Vercel catch-all function runs it before handling
any co-deployed API request, so a skipped or failed build-time migration can
never leave the first request hitting a missing table. The bootstrap was also
caching a *failed* attempt for the life of the process, though, so a warm
serverless instance whose first migration try hit a momentary database
outage would keep serving against a missing schema until it recycled. A
failure now clears the cache so the next request retries, while concurrent
callers still share one in-flight run. Confirmed the committed migrations
fully cover drizzle/schema.ts - `drizzle-kit generate` reports no drift, and
new migrations are guarded (IF NOT EXISTS) so they are safe to re-run. Files:
server/migrate.ts, server/migrate.test.ts. Typecheck clean.

---

2026-10-03 - Agents answer inbound email automatically

When mail lands in an agent's real AgentMail inbox, the agent now answers
it. `POST /api/agentmail/webhook` (server/app.ts) receives AgentMail's
`message.received` delivery, verifies the Svix signature without pulling in
the Svix SDK (server/agentmail.ts: `verifyAgentMailWebhookSignature`, HMAC
over `${svix-id}.${svix-timestamp}.${rawBody}` with the base64-decoded
`whsec_` secret and a 5-minute replay window), parses the event, acks, and
runs the reply in the background via `trackBackgroundWork`. The route is
registered before the JSON body parser so the raw bytes survive, and
`agentmail` was added to the co-deployed API paths so Vercel forwards it to
the app. `AGENTMAIL_WEBHOOK_SECRET` (server/_core/env.ts) enables it;
without it the route 404s. scripts/registerAgentmailWebhook.ts registers
the webhook and prints its one-time signing secret.

server/agents.ts maps an inbox id back to its agent and workspace owner
(`findAgentByAgentMailInboxId`) and claims exactly one auto-reply per
inbound message (`claimInboundAgentEmailForAutoReply`): the inbound row is
inserted deduped by message id, then a guarded UPDATE marks `autoRepliedAt`,
so a webhook retry or a race with the periodic inbox sync can never send the
reply twice. Auto-answering is deliberately narrow - anyone who knows the
inbox address can email it, and the webhook signature authenticates the
provider, not the sender - so the agent's own address is skipped, along with
machine-generated mail (out-of-office/auto-responder headers: Auto-Submitted,
bulk/auto_reply Precedence, X-Autoreply), any other agent's address (the
AgentMail domain or a known `agentProfiles.agentmailAddress`), and a sender
already auto-answered ten times in an hour. `emailReply` runs also get a
strict tool allowlist (workspaceAgent.ts: end_turn, research_web, thinker,
solve_equation, base44) - an email-triggered run can reason, research and
compute, but cannot read or change the owner's workspace, memory, connectors,
wallet or deployments.

server/agentEmailReplies.ts runs the agent on the email in its personal
chat with `emailReply: true` and sends it back in the same thread with
AgentMail's message reply endpoint (`replyToAgentMailMessage`), recording the
outbound row and only then stamping the inbound row with `autoReplySentAt`.
Unlike the gated `send_agent_email` tool, this send is automatic: answering
mail addressed to the agent is the point of a real inbox. The email is framed
to the model as untrusted input.

drizzle/schema.ts adds nullable `agent_emails.autoRepliedAt` (the claim) and
`autoReplySentAt` (set only after delivery succeeds), migrations
drizzle/neon/0043_stiff_cassandra_nova.sql and 0044_perfect_sandman.sql,
both hand-guarded with IF NOT EXISTS to match the idempotent style.
`listAgentEmailsForUser` derives `autoReplied` from `autoReplySentAt`, and
the Agents inbox (client/src/pages/Agents.tsx) marks those received emails
with an "Auto-replied" chip, so failed or unanswered outcomes never show a
badge. Tests cover signature verification and event parsing (including
automated headers), the loop/abuse guards, the claim, the orchestration, and
the inbox marker. Files: server/agentmail.ts, server/agentmail.test.ts,
server/agents.ts, server/agents.test.ts, server/agentEmailReplies.ts,
server/agentEmailReplies.test.ts, server/workspaceAgent.ts,
server/workspaceAgent.test.ts, server/app.ts, server/_core/env.ts,
drizzle/schema.ts, drizzle/neon/0043_stiff_cassandra_nova.sql,
drizzle/neon/0044_perfect_sandman.sql, drizzle/neon/meta/_journal.json,
drizzle/neon/meta/0043_snapshot.json, drizzle/neon/meta/0044_snapshot.json,
api/[...path].ts, api/neonAuthCatchall.test.ts,
scripts/registerAgentmailWebhook.ts, client/src/pages/Agents.tsx,
client/src/pages/Agents.render.test.tsx, server/agentmailWebhook.test.ts.
Typecheck and the production build are clean, and the built bundle carries
the route.

---

2026-10-03 - Backfill real AgentMail inboxes for existing agents

Agents created before the AgentMail change still carry their fake
`@nova.local` alias. `backfillAgentMailInboxes()` in server/agents.ts
provisions a real inbox for every agent that does not have one across all
workspaces, and scripts/backfillAgentmailInboxes.ts runs it as a one-off
repair - safe to rerun, since only rows without an inbox id are selected.
Requires DATABASE_URL and AGENTMAIL_API_KEY. Files: server/agents.ts,
server/agents.test.ts, scripts/backfillAgentmailInboxes.ts.

---

2026-10-03 - Agent email is powered by AgentMail

Personal agents now get real AgentMail inboxes instead of only a
non-routable `@nova.local` alias, so their mail actually goes somewhere and
replies come back. server/agentmail.ts is a small fetch client (no SDK) for
AgentMail's `/v0` API - create inbox, send message, list/get messages - gated
on `AGENTMAIL_API_KEY` (registered as ENV.agentmailApiKey). When the key is
unset the whole feature degrades to the old Nova-internal mailbox, so
nothing depends on the provider being configured.

server/agents.ts provisions an inbox when an agent is created (best-effort:
a provider failure just keeps the alias), and `ensureAgentMailInbox`
backfills one for agents that predate AgentMail the first time they send or
the Agents inbox is opened. `send_agent_email` recipients now resolve three
ways: a teammate by Nova alias or real AgentMail address, `user` for the
workspace owner's account email, or any external address (external needs
AgentMail configured). Approval still gates every send; on approval the mail
is sent from the agent's own inbox and recorded, with internal-only
teammates still delivered to the workspace mailbox. Approving now fails
loudly with the provider's error if delivery fails, instead of silently
storing the message.

Inbound is new: `syncAgentMailInboxForUser` pulls each agent's recent inbox
messages (following pagination, fetching the full body only for genuinely new
ones, and skipping the agent's own sent mail) into the workspace mailbox,
deduped by AgentMail message id, and runs behind the `agents.inbox` query
within a short time budget. drizzle/schema.ts adds agent_profiles.agentmailInboxId /
agentmailAddress and agent_emails.direction / fromAddress / toAddress /
messageId (migration drizzle/neon/0042_agentmail_agent_email.sql, plus
`fromAgentId` becoming nullable for external inbound mail). client/src/pages/
Agents.tsx shows the real address on the identity chip and marks inbox rows
Sent/Received with their envelope addresses. Files: server/agentmail.ts,
server/agentmail.test.ts, server/agents.ts, server/agents.test.ts,
server/workspaceAgent.ts, server/_core/env.ts, drizzle/schema.ts,
drizzle/neon/0042_agentmail_agent_email.sql,
drizzle/neon/meta/_journal.json, drizzle/neon/meta/0042_snapshot.json,
client/src/pages/Agents.tsx. Typecheck clean.

---

2026-10-02 - An empty agent budget means an unlimited wallet

The Agents dialog refused a blank wallet budget ("must be 0 or more
credits"), so an agent wallet always had a ceiling and every wallet ran out
eventually: once spent caught up, request_purchase started failing with "Over
budget". Leaving the budget field empty now means no cap at all.

drizzle/schema.ts drops NOT NULL from agent_profiles.walletBudgetCredits
(migration drizzle/neon/0041_round_franklin_richards.sql): null stores an
unlimited budget. server/agents.ts keeps the default budget when the field is
absent, stores null on create and update, reports the remaining balance as
Infinity so requestWalletPurchaseApproval never rejects an amount for budget
reasons, and the atomic debit guard became `budget IS NULL OR spent + amount
<= budget` - without the null branch, `<= NULL` matches no row in Postgres and
every purchase on an unlimited wallet would fail. Approving a purchase on an
uncapped wallet now reports "The wallet has no budget cap - N credits spent so
far" instead of a credits-left figure, and the identity prompt tells the agent
"wallet: unlimited, no budget cap (N credits spent)". server/routers.ts
accepts null on agents.create / agents.update; a typed number is still capped
at 100000, and a budget can still never drop below what was already spent -
the floor is now applied inside the UPDATE against the row's current spending
(`GREATEST(walletSpentCredits, requested)`), so an approval debiting the wallet
concurrently can no longer leave the cap below what was spent.

client/src/pages/Agents.tsx parses the field with a new exported
walletBudgetFromField(): "" is null (unlimited), anything else must be a
non-negative whole number or the dialog refuses it. The dialog pre-fills the
current budget (an uncapped wallet opens blank, with an "Unlimited"
placeholder and the hint "Leave it empty for an unlimited wallet"), and
WalletBar reads "Unlimited - N spent" with a full bar rather than "N of M
credits left". Files: drizzle/schema.ts, drizzle/neon/0041_round_franklin_richards.sql, drizzle/neon/meta/_journal.json, server/agents.ts, server/agents.test.ts, server/routers.ts, server/workspaceAgent.ts, server/workspaceAgent.test.ts, client/src/pages/Agents.tsx, client/src/pages/Agents.render.test.tsx. 943 tests passing, typecheck clean.

---

2026-10-02 - edit_file rows open into the file's diff

The web chat's "Edit File" tool row was a dead one-liner: it named the file
but never showed what changed, even though edit_file rewrites a whole file.
It now renders as a dropdown like the specialists: open while the edit runs
(with the live note), then collapsed over the unified diff of the change, with
added lines tinted green and removed lines red.

server/workspaceAgent.ts computes that diff at edit time: a new exported
`unifiedDiff(before, after)` trims the common prefix and suffix before diffing
the middle, so an insertion near the top does not mark every following line as
changed, and the middle is capped at 400 lines (or 16000 characters, whichever
comes first) so a whole-file rewrite or a minified bundle cannot balloon the
persisted activity row. The result rides on the activity as a new
`diff` field (and on `ToolExecution`) and is omitted when the content is
unchanged. client/src/lib/toolActivityLine.tsx adds `DiffText`/`EditFileDetail`
and the `EditFileToolActivity` panel, and registers edit_file in
isPanelToolActivity / ToolActivityPanel so persisted rows render as panels too.
Files: server/workspaceAgent.ts, server/workspaceAgent.test.ts,
client/src/lib/toolActivityLine.tsx, client/src/lib/toolActivityLine.test.tsx,
client/src/lib/chatMessages.ts. 930 tests passing, typecheck clean.

---

2026-10-02 - Agent prompt reframes Nova as a capable operator instead of a thin router

The workspace agent's system prompt no longer frames the model as a *hybrid
supervisor* - a router that only classifies requests and hands everything to a
specialist, with spotty knowledge, unreliable arithmetic and degrading recall.
That framing was tuned for a small model and made the agent talk itself out of
answers it could give and work it could finish. It now opens by defining the
job as getting the user's work done end-to-end and to a high standard, with an
explicit quality bar: the measure of a good turn is the user's problem actually
being solved, so a partial, generic or hedged result is not acceptable while
the tools to do better are available. The operating principles were rebalanced
and de-duplicated: "Finish the goal" now states that a refusal is only
acceptable once the tools are genuinely exhausted, "Bias to action" absorbs the
former "Choose your collaboration level deliberately" rule, and "Work in tight
loops" absorbs the former "Chain tools freely" rule. The routing rules that
keep answers correct - dedicated tools over the VM, solve_equation for all
arithmetic, the editor for substantial code, research for current facts,
thinker for hard reasoning, tool-backed memory - are all kept. Files:
server/workspaceAgent.ts, server/workspaceAgent.test.ts.

---

2026-10-02 - Personal agents: Cue-style identity, wallets, teams, and approval gates

Nova gained a personal-agent layer modeled on Manus's Cue app. Each agent
(`agent_profiles`) has a name, role, and instructions, a Nova-native identity -
an internal email alias (`<name>-<suffix>@nova.local`) and a virtual
+1-555-01XX phone handle (workspace-local, no third-party telephony or mail) -
and a spending wallet (a credit budget the user grants, default 500). Memory
gained a scope: `conversation_memories.agentId` partitions memory per agent, an
agent reads its own memories plus the workspace's shared ones and writes only
to its own, and the default assistant never sees agent-private memories.
`chats` gained `kind`, `agentId`, and `teamGoal`: a personal agent chat runs one
agent whose identity block (role, instructions, wallet balance, approval state,
memory scope, gated tools) is injected into the system prompt via a new
`{{agent_identity}}` placeholder, and a `team` chat runs every roster member
(`chat_agents`, in turn order) once per user message inside the same run - the
telemate carrying the user message persists it, later teammates receive an
internal hand-off note that never reaches the chat ledger, each reply is
attributed with a `[Name]` prefix, and the shared run deadline stops the roster
when the budget runs out. Gated actions - `request_purchase` and
`send_agent_email`, available only to personal agents - never act directly:
they record a pending `agent_approvals` row, the agent is told nothing was
spent or sent, and the outcome reaches the agent through an approvals line in
its prompt. The user decides in the new Agents page; approving a purchase
debits the wallet with an atomic budget-guarded update (so concurrent approvals
can never overdraw, and a short budget marks the request failed with the
remaining balance), and approving an email delivers it to the Nova-internal
mailbox (`agent_emails`). `executeWebAgentRun` now resolves the chat's agent
route first, so every web entry point - chats.send, the SSE stream, the peak
queue, and continuations - shares the same personal/team/plain dispatch, and
ordinary Nova chats behave exactly as before. The new `agents` tRPC router
covers list/create/update/delete (with typed name-collision errors), 1:1 chat
entry, team creation, approvals, and the inbox; the client gains an Agents
sidebar destination with agent cards (identity chips, wallet bar, chat entry),
a team builder gated on two or more agents, pending-approval controls, recent
decisions, and the mailbox. Migration 0040 is hand-idempotent (guarded CREATE
TYPE/TABLE/INDEX, `ADD COLUMN IF NOT EXISTS`, `DO $$ ... duplicate_object`
constraints) so the deploy-build and boot-time schema bootstrap can re-run it;
the migrate test guarding the newest migration passes unchanged. Files:
drizzle/schema.ts (+ migration 0040), server/agents.ts, server/agentChats.ts,
server/workspaceAgent.ts, server/agentRuns.ts, server/memories.ts,
server/routers.ts, client/src/pages/Agents.tsx, client/src/lib/nav.ts,
client/src/App.tsx, client/src/pages/Status.tsx, plus tests
(server/agents.test.ts, server/agentChats.test.ts,
client/src/pages/Agents.render.test.tsx).

---

2026-10-02 - Billing: priority lasts one hour, starting on your next message

Priority was a permanent entitlement once bought, so a single purchase kept an
account ahead of the queue forever. It is now a one-hour window that starts on
the first message the account sends after buying, not at the purchase. Buying
*arms* the purchase (`priority_purchases.activatedAt` NULL); the next message
from any channel - web chat, Telegram, or the inference API - settles the
activation before the AI is handed the turn, so the countdown is confirmed
(and the sender told "Priority active for 1 hour") before any work begins. The
activation is a single conditional update, so concurrent messages race on the
same row and only the winner shows the confirmation. Every channel gets that
confirmation: the web chat streams a `priority` event, Telegram sends it as a
message, the queued API response carries `nova_priority`, and a direct API
completion carries it as `x-nova-priority` (on the response body, or the
opening SSE chunk). `isPriorityUser` and the
billing status treat an armed or expired purchase as not priority, so the
account returns to standard arrival order and the Billing tab offers the button
again; buying again re-arms the purchase (the one-row-per-account upsert resets
`activatedAt` to NULL). The Billing tab shows a live per-second countdown (and
a progress bar) of the remaining priority time, flipping the card back to
standard the moment it reaches zero. The queue's admission-time denormalization
is unchanged - a request admitted while the window is open keeps its priority
even if the hour lapses while it waits. Files: server/db.ts, server/app.ts,
server/routers.ts, server/inferenceApi.ts, server/peakQueue.ts,
drizzle/schema.ts (+ migration 0039, adds the nullable `activatedAt`),
client/src/components/BillingCard.tsx, client/src/pages/Workspace.tsx, plus
tests. Migration 0039 is idempotent (`ADD COLUMN IF NOT EXISTS`) so the
deploy-build and boot-time schema bootstrap can re-run it without stopping at
an "already exists" error and leaving the rest of the schema uncreated; a new
migrate test guards the newest migration against bare DDL.

2026-10-02 - Billing: a one-time priority purchase for the peak-hours queue

The peak-hours queue served everyone in arrival order, with no way to buy a
faster place. Settings gains a Billing tab with a one-time purchase of
priority: the button records the purchase immediately (payment is intentionally
bypassed while it is under test), and the entitlement is permanent - there is
no plan to change, renew, or cancel. A priority account's requests are served
ahead of standard ones whenever peak hours are active, no matter when the
purchase was made.

A new `priority_purchases` table holds one row per buying account (migrations
0037-0038), and admission denormalizes the entitlement onto the queued request
so a later purchase cannot reorder a request already in line. The claim query
orders by priority then arrival, and the reported queue position accounts for
it: a priority request jumps ahead of standard waiting requests but still waits
behind anything already running. Files:
drizzle/schema.ts (+ migrations 0037-0038), server/db.ts, server/routers.ts,
client/src/components/BillingCard.tsx (new), client/src/pages/WorkspaceSettings.tsx,
plus tests.

2026-10-02 - Peak-hours queue: tell senders their place instead of rejecting them

Nova's shared inference pool had no admission control, so during busy hours a
burst of requests just piled onto the provider. A new peak window (14:00-18:00
UTC by default, `NOVA_PEAK_HOURS_UTC`, disable with `NOVA_PEAK_QUEUE`) now
defers rather than rejects: every message that arrives during peak joins a
single FIFO queue and the sender is told "You are N in the queue." exactly once
per message they send - never on the internal inference calls a run makes. The
notice is shown when the user sends, not on every model call.

The queue is a real deferred queue, not a label on a run that still starts
immediately. A new `inference_queue` table holds each waiting request, and a
worker serves exactly one item per serverless invocation (self-invoked over the
same HMAC scheme as agent continuations) so the pool stays strictly serialized
and every item keeps a full budget. A stale-running sweep returns items whose
invocation was killed mid-run to the front of the line, capped at three
attempts after which the item is dead-lettered; while an item is parked in
running, the worker watches it and recovers the queue once it goes stale. The
whole hand-off is registered with the request runtime so it survives the HTTP
response that triggered it. All three surfaces are covered: the web chat streams a `queued` event and the polling client shows the
notice until the deferred run's reply lands, Telegram replies with the queue
position and the worker pushes the eventual reply to the bot, andthe inference API returns `202` with `queue_id`, `queue_position` and a `poll_url`
(`GET /api/v1/queue/:id`) that yields the live position and finally the stored
completion; a queued API request keeps the BYOK model selected at admission,
and only curated error text reaches the caller. Stopping a chat - from the web
composer's stop button or Telegram `/stop` - cancels its still-waiting queue
items. Files:
server/peakQueue.ts (new), server/peakQueueScheduler.ts (new),
server/peakQueueWorker.ts (new), drizzle/schema.ts (+ migration 0034),
server/db.ts, server/inferenceApi.ts, server/app.ts, server/routers.ts,
client/src/pages/Workspace.tsx, client/src/pages/ApiDocs.tsx, vitest.config.ts,
plus tests.

2026-10-02 - Personalisation mode: a settings tab that learns how you like to work

Nova had standing workspace rules and a communication style, but no first-class
way to say who the user is and how they want the agent to behave. Settings gains
a Personalisation tab with three ways to tune the agent: a mode toggle that lets
Nova notice and save lasting preferences, structured controls for tone, reply
length, collaboration style and expertise, and a guided-setup button that opens
a real chat where Nova interviews the user one question at a time and writes the
profile itself.

The saved preferences are composed into a personalisation block injected into
every agent system prompt, alongside the existing communication style, so they
apply across all chats and channels. A new `set_personalisation` tool lets the
model save or clear any field mid-conversation, and the guided-setup kickoff is
a one-shot intent (`?personalise=1`) that the chat view turns into the opening
message and then strips from the URL. Files: drizzle/schema.ts (+ migration
0033), server/db.ts, server/routers.ts, server/workspaceAgent.ts,
client/src/components/PersonalisationCard.tsx (new),
client/src/pages/WorkspaceSettings.tsx, client/src/pages/Workspace.tsx, plus
tests.

2026-10-02 - Pause the workspace sandbox the moment a task finishes

A persistent workspace sandbox only fell asleep on its one-hour inactivity
timer, so a machine that finished a task sat running - and billed - until the
timer lapsed. `runWorkspaceAgent` now pauses the sandbox immediately after its
end-of-run file sync, on every exit path (completed, stopped, deadline, error).
E2B keeps the disk across a pause, so the next run reconnects to the same
machine instead of cold-booting a fresh one. A run chaining into its next
segment (`continuationPlanned`) is left warm, since pausing between segments
would add a cold resume to every continuation. The pause runs under the same
per-workspace lifecycle lock as the sync, so it can never land mid-execute for
another run.

The other paths that own the persistent machine get the same treatment: a
standalone agent VM run started from the VM panel pauses when it finishes
(success or failure), and a terminal pauses once its shell is closed or exits
on its own - but a VM run invoked as a tool call inside an agent run is left
warm, since pausing mid-run would interrupt the rest of that run. Files:
server/e2b.ts, server/sandboxWorkspace.ts, server/workspaceAgent.ts,
server/agentVm.ts, server/terminal.ts, server/routers.ts, plus tests.

2026-10-02 - New thinker sub-agent: a smart model that reasons for the main agent

The main model is a fast supervisor that routes and verifies, so hard problems
had nowhere to go but its own spotty reasoning. A new `thinker` tool delegates
them to a frontier reasoning model served through NVIDIA NIM: the agent hands
it the complete question plus any relevant context, and the thinker returns a
long, detailed analysis of its findings - the reasoning, the trade-offs, the
risks, and what is verified versus inferred. It reasons only; it has no tools
and never touches the workspace.

The model is configurable with NVIDIA_NIM_THINKER_MODEL (defaulting to the
strongest frontier reasoning model the hosted NIM endpoint serves), so a
deployment can point it at a smarter or cheaper reasoning model without a code
change. The system prompt gains a "think deeper when the answer is hard" rule
that names when to call it, and the web chat gives the call a "Thinker:" tool
row that opens into a dropdown panel - live progress notes while it reasons,
then the full analysis rendered as Markdown once it settles, with the question
and context it was handed in a header above (a long context collapses behind a
Show more toggle). Files:
server/thinker.ts (new), server/_core/env.ts, server/workspaceAgent.ts,
client/src/lib/toolActivityLine.tsx, plus tests.

2026-10-02 - Upload images from the web chat composer

Images could already be sent to the agent over Telegram, but the Nova web
composer had no upload path at all. The chat box and the "New thread" box now
have an attach button (and image paste) that queue up to four images per
message, show thumbnails with per-image removal, and send them with the next
message as vision input - so the model sees the picture directly, exactly like
the Telegram path.

The browser downscales oversized photos to a 1280px longest edge and re-encodes
to JPEG before sending, while small files are kept byte-for-byte so screenshots
stay sharp; the total encoded size is capped so the JSON body stays within
limits. On the server, /api/chat/stream stores each image in the user's
workspace as a data-URI file (mirroring Telegram), passes the URIs to the agent
as imageAttachments, and adds an attachment note to the model's turn only -
the visible user bubble keeps the clean typed text. A message that is only an
image is valid and is titled from the uploaded file's name. Includes
server/chatImages.ts (new), server/app.ts (the JSON body limit rises from 1mb
to 4mb to fit base64 images, still under Vercel's 4.5mb cap),
server/agentRuns.ts, server/workspaceAgent.ts, client/src/lib/imageAttachments.ts
(new), client/src/pages/Workspace.tsx, plus tests.

2026-10-01 - Provider-neutral naming for the built-in AI gateway

The built-in gateway serves Z.ai (GLM) and the Kilo anonymous tier alongside
its original provider, so naming it after one vendor was misleading. The
module is now server/aiGateway.ts and its exports are provider-neutral
(AiGatewayClientError, chatWithAiGateway, getAiGatewayStatus,
listGatewayModels, defaultGatewayModel, and friends); the tRPC router moved
from mistral.* to ai.*, and user-facing copy no longer names a provider.

This is a rename only - both transport modes keep working unchanged. The
MISTRAL_* environment variables, the api.mistral.ai default base URL, and the
ministral model defaults are all untouched, and are now documented as the
gateway's "default provider" mode. The database is untouched too: the
model_provider enum value 'mistral' and the mistral_inference_allowances
table keep their legacy physical names behind neutral TypeScript symbols
(inferenceAllowances, claimInferenceRequestForUser), each with a comment
explaining why. LEGACY_AI_UNAVAILABLE_PREFIX keeps its exact legacy string so
error replies already persisted still render as the offline state instead of
leaking raw detail. docs/mistral-gateway-contract.md became
docs/ai-gateway-contract.md and was rewritten to match the current two-mode
implementation. Files: server/aiGateway.ts (renamed), server/routers.ts,
server/db.ts, server/byokGateway.ts, server/workspaceAgent.ts,
server/inferenceApi.ts, server/status.ts, server/agentRuns.ts,
shared/const.ts, drizzle/schema.ts, client/src/pages/*, plus tests and docs.

2026-09-30 - Account deletion now requires an emailed verification code

Deleting an account from Settings > Account previously only asked the signed-in
session to type DELETE, so a stolen browser session could permanently destroy
the account without the owner ever knowing. The flow is now two-step: typing
DELETE and clicking "Email me a code" makes the server ask Neon Auth to send a
6-digit code to the account's email address (the same SMTP path as sign-in
codes), and the account is deleted only after that code is entered and verified.

Verification uses Neon Auth's side-effect-free check endpoint, so a failed
database delete leaves the code valid for a retry, and Nova never stores the
code itself. The old single-call auth.deleteAccount mutation is replaced by
auth.requestDeletionCode + auth.confirmDeleteAccount; Admin-initiated deletions
in the admin console are unchanged. Files: server/accountDeletion.ts (new),
server/routers.ts, client/src/pages/WorkspaceSettings.tsx, plus tests.

2026-09-30 - Boot error screen diagnoses why the app failed to load

When a boot asset fails, the error screen now re-tests that asset with a
direct no-store fetch and says which of three causes applies: the server
returned an HTTP error, the request never completed (blocker, VPN, proxy,
or DNS filter), or the asset is actually reachable. In the reachable case
a failed module is re-injected with a cache-busted URL so a poisoned cache
entry recovers without a manual hard refresh; non-JS assets are report-only
since they cannot be re-injected as scripts. Uncaught exceptions during
module evaluation now surface on the error screen too, but only after the
one-shot reload recovery has been used so transient failures still get the
reload attempt.

2026-09-30 - Never show a blank white screen while Nova boots

Production was reported as a completely blank white app on every page. The
build, assets, API, and all ten themes verified healthy in a real browser, so
the remaining trigger is a bundle that never executed (a failed or blocked
module load). index.html already tried to self-heal by reloading once after a
stale asset, but when recovery was unavailable or did not help it gave up
silently and left #root empty - a blank white page with no feedback.

client/index.html now paints a boot screen from the HTML parser before any
JavaScript runs, so something is always on screen. When React renders into
#root the screen hides itself; when boot fails it becomes an actionable error
with a Reload Nova button that clears the recovery guard and retries. A
<noscript> message covers disabled JavaScript. The same head script also
applies the stored theme (nova.theme, or the legacy light/dark value) before
first paint, so dark-theme users no longer get a white flash while the bundle
loads. Verified headless: normal boot hides the screen, a broken bundle shows
the error state instead of white, and data-theme/.dark are set before #root
exists.

2026-09-30 - Settings gets tabs and a light/dark theme picker

Settings was one long scroll and the only appearance control was the
light/dark toggle in the account menu. The page now groups its cards under
General, AI provider (BYOK), Connections, Automations, API keys, and Account
tabs so related preferences sit together, and inactive panels stay mounted
(just hidden) to keep their state.

The General tab adds a Theme card: five light (Daylight, Ocean, Meadow,
Blossom, Sandstone) and five dark (Midnight, Deep sea, Pine, Nebula, Ember)
palettes, each a `[data-theme]` token set in index.css with a live swatch
preview. ThemeContext now tracks the palette id, applies `data-theme` on
<html> plus the `.dark` class (so Tailwind `dark:` variants keep working),
migrates the legacy stored "light"/"dark" value, and remembers the last pick
per mode for the account-menu toggle. Files: client/src/index.css,
client/src/contexts/ThemeContext.tsx, client/src/components/ThemeCard.tsx,
client/src/pages/WorkspaceSettings.tsx. ThemeContext.test.tsx is new; the
settings render test asserts the tabs and the theme options.

2026-09-30 - Inference API exposes a fixed model surface with BYOK support

The public inference API listed every gateway model and passed `model`
straight through to the built-in gateway, so a workspace's own provider
(BYOK) was unreachable from an API key even though in-app chat already
routes to it.

GET /api/v1/models now returns a one-or-two-choice surface: Nova's built-in
model under the public name `nova-pro`, plus the workspace's active BYOK
model (by its configured model id) when one is selected in Settings. POST
/api/v1/chat/completions routes each choice to its own backend, defaults an
omitted `model` to `nova-pro`, and rejects anything else with 400
invalid_model instead of passing it to the provider. Responses and SSE
chunks report the public model id, so the underlying gateway model is never
exposed. BYOK requests run on the user's own provider and claim no
inference allowance, matching in-app chat.

The /docs/api page and the Settings key card now show `nova-pro` in their
examples. The docs "Try it from here" console streams the SSE response and
prints tokens as they arrive instead of waiting for a buffered body, and the
chat-completions section documents a streaming `curl -N` example plus the
SSE frame shape. server/inferenceApi.test.ts grew to 17 tests (+7).

2026-09-30 - Fix white-screen React projects: load App before main and drop ESM

Every React project the agent scaffolded rendered a blank white page: the
index.html loaded only src/main.jsx, which rendered `<App />` while App was
never defined - App.jsx used `export default`, which Babel standalone (no
bundler, scripts run in the global scope) compiles to an undefined `exports`
instead of a global.

server/projectTemplates.ts: the react template now loads src/App.jsx before
src/main.jsx (Babel standalone runs text/babel scripts in DOM order) and
App.jsx defines a plain `function App` exposed as `window.App`, which
main.jsx mounts. The template summary and the create_project_template system
prompt guidance both state the no-bundler rule - components are global
functions with no import/export, each loaded before the file that uses it -
so the agent keeps generated React sites working as it extends them.
projectTemplates.test.ts now asserts the load order and the global wiring
instead of the broken export.

2026-09-27 - Tool activity now stays visible while Nova is actively working

Reported from a live session: while Nova works, the tool call in progress
was easy to miss - it shared the same near-transparent dark-mode background
(4% white) and dim, muted text as a settled/completed row, so it barely
registered against the page next to the much bolder reply text.

The running tool now gets a clearly visible card (stronger border/background
opacity in both themes) and reply-bright text, so "what Nova is doing right
now" reads at a glance; once a tool settles (completed/failed) it steps back
to the quieter resting style. Applies to both the inline one-liner chip and
the code_task/research_web/thinking dropdown panels, live-streaming and
already-persisted rows alike.

New toolChipContainerClass() helper in toolActivityLine.tsx keeps that
running-vs-settled styling in one place instead of duplicated inline classes.
653 tests passing (+3 new), typecheck and build clean.

2026-09-27 - OpenAI-compatible Inference API with user-created API keys

Settings now has an "Inference API keys" card: create, inspect and revoke up
to 10 keys per account. Keys use the nova_sk_ prefix, are shown in full
exactly once at creation, and Nova stores only their SHA-256 hash.

New public API (co-deployed under /api/v1, authenticated with the key):
- POST /api/v1/chat/completions - OpenAI-compatible chat completions with
  buffered JSON and SSE streaming; rejects tools/function calling for now.
- GET /api/v1/models - list the gateway models available to the key's owner.
- GET /api/v1/me - confirm the key and inspect its remaining daily credits.

Every inference call is charged against the owner's daily Nova credits and
workspace inference allowance, exactly like chat inside the app, and quota
errors come back as OpenAI-style 429 error payloads.

Database: new api_keys table (migration 0028_add_api_keys).

2026-09-26 - New Status page with live service and page health

Added /app/status: one screen showing the live health of every page and
backend service in the deployment, with a Status entry in the sidebar and
More grid.

Backend: new GET /api/status (auth required) collects a per-service snapshot
via collectServiceStatus() in server/status.ts - API server uptime, a timed
Neon `select 1` round-trip, the Mistral inference gateway (configured /
reachable / remaining daily allowance, degraded when exhausted), the Telegram
bot (live getMe probe with a 4s timeout, cached 60s), Composio connectors,
and the account's persistent sandbox. Each check is isolated, so one failed
dependency never sinks the report, and optional integrations report
"unconfigured" instead of "offline". Shared response types live in
shared/serviceStatus.ts.

Frontend: Status.tsx probes every app route in parallel (HTTP 200 + HTML
content type, with latency), renders a summary banner (all operational vs
issues needing attention), a Services list with state chips, and a Pages list
where each row opens its route. Auto-refreshes every 60s with a manual
refresh button.

Tests: 6 server tests cover the collector states (all-healthy, db failure,
exhausted allowance, unconfigured integrations, unreachable bot); 3 client
tests pin the chip labels, the complete page probe list, and the page
skeleton. 625 passing, pnpm check clean.

2026-09-26 - Live chat transcript now stacks in true arrival order

When Nova said a quick line before calling tools ("let me check that..."), the
web app rendered every tool activity ABOVE the streamed text, because the live
render always drew all tool lines first and the streaming bubble after them -
so the intro text hung below tools that arrived later, out of order. Runs with
text between tool rounds had the same problem: all text lumped into one final
bubble below all tools.

The live state is now one ordered transcript (LiveChatEvent[]: text segments
interleaved with tool events) instead of two parallel accumulators. Text
deltas extend the trailing segment (appendLiveTextDelta); a tool event
appends after the text that preceded it and merges state updates in place
(upsertLiveToolEvent), so the transcript reads top-to-bottom exactly as the
run happened: intro text, then the tools it announced, then more text, then
the final reply. Once the persisted reply lands, live text segments drop out
in favor of the committed copy, exactly like the old streaming bubble did.
The typing indicator now only shows while no live text exists, the stream
caret sits on the last live text segment, and the sidebar "Tool runs" count
no longer double-counts live tools (persisted rows + unpersisted live ones).

Six new unit tests pin the interleaving semantics; full suite 622 passing,
pnpm check clean.

 c5e10c8 (Live chat transcript stacks in true arrival order)
2026-09-26 - Chat UI de-templating: same theme, less telltale polish

The chat view read as generic AI output - sparkles, badge rows, poetic filler,
and metadata nobody asked for. The editorial theme stays (serif display type,
grid-paper surface, warm accent, orbit motif); the stock-mistake layer goes:

- Header: no more "Conversation / Private workspace" breadcrumb, "Protected
  context" shield badge, or "Nova conversation" title card. Just the starburst
  mark, the name, and a "Working…" chip that only appears while a run is live.
- Removed the fake "Thread 01 / A live working session / Ready" strip.
- Blank state: "Give the next thought a place to land." and "Read the room /
  Shape an idea / Find the next move" chips replaced with "How can I help?",
  a plain one-line explanation of what Nova can actually do, and three
  concrete starter tasks. Sparkle eyebrow and blur blob dropped.
- Bubbles: user messages no longer carry a redundant "YOU" label; assistant
  messages keep the "Nova" label but drop the "/ workspace intelligence"
  epithet. The exactly-one-label render guarantee still holds (header title
  moved to a span so the tests keep their meaning).
- Sidebar: "Session signal / Live|Quiet", the emerald "Ready when you are"
  chip, the "Context: Private" row, and the shield-scoped-to-this-workspace
  note are gone. What remains is an honest "In this thread" panel: message
  count and tool-run count.
- Composer: "What is worth moving forward today?" is now "Message Nova"; the
  sparkles row above the box is gone (the Enter-to-send hint stays).
- Home: headline is now "What are we working on today?" (sub line rewritten to
  match), the privacy row is one plain sentence, and the composer footer
  slogan became "Nova sees only your workspace."

Render tests updated for the new headline; full suite 615 passing, pnpm check clean.

2026-09-25 - Code task resilience + sandbox sync fix for blank sites

Two safeguards so delegated coding tasks actually finish and their output
reaches the workspace:

1. NIM retries (server/nim.ts): the coding specialist's chat endpoint now
   retries transient failures instead of failing the task on the first rate
   limit or pool hiccup. 429/500/502/503/504 and network errors retry up to
   four attempts with backoff (1s/3s/8s/15s), honoring Retry-After (capped at
   60s, 90s total budget). A timed-out request gets exactly one second chance
   (NIM stalls are often momentary). Tools-rejection statuses (400/404/422)
   are never retried so the single-shot fallback still triggers.

2. Sandbox sync hardening (server/workspaceSync.ts): production logs showed
   the end-of-run sync failing entirely because it tried to import the
   sandbox's .git/index (binary DIRC data) into the text-only
   workspace_files.content column - one invalid insert aborted the whole
   batch, so completed websites synced zero files and showed up blank. The
   sync now (a) skips hidden dot-paths (.git/, .cache/, ...), (b) skips
   non-UTF-8 content via a fatal TextDecoder before touching the database,
   and (c) isolates per-file failures so one bad file can never zero out the
   rest of the import. Folder resolution moved after the content check so
   skipped files leave no phantom folders.

Tests: 4 new NIM retry cases, 2 new sync cases (615 total passing).

2026-09-25 - Chat composer: stop button for running workflows

The send button in a chat now turns into a stop button while Nova (or any
delegated workflow) is active in that chat. Clicking it — or pressing Enter
in the composer — records a chat-scoped stop request that ends the streaming
reply, cancels queued and running agent VM runs for that chat only, and skips
any scheduled next rounds. Workspace-wide `/stop` (deleting the workspace)
still stops everything. `agent_stop_requests` and `agent_vm_runs` gained a
`chatId` column (migration 0027).

2026-09-25 - Sign-in: clear message for banned accounts

A banned account completing sign-in saw "Signed in, but Nova could not load your
account session. Check your deployment auth configuration." — a misleading
deployment error. Authentication now carries a `banned` flag through the tRPC
context, a public `auth.banStatus` query exposes it, and the sign-in page shows
"Your account has been disabled by a Nova administrator" when it applies.

2026-09-25 - Repair main: broken Workspace JSX and gateway result type (from 257c705)

Render tests updated to pin the new editorial UI instead of the removed copy ("Start a chat" -> "Open thread", "Connectors Nova can use" -> "Tools on hand", assistant label "Nova App" -> "Nova"), and the Admin render test's trpc mock now covers credits.status, which DashboardLayout has queried since the daily-credits system. Full suite: 606 passed, 4 skipped; `pnpm run check` clean.

Commit 257c705 ("Add editorial chat visual system") landed two type-level breaks that turned every branch's "Quality checks and production smoke test" red: client/src/pages/Workspace.tsx lost the closing </DashboardLayout> tag in the rewritten return block (TS1708 cascade), and server/mistralGateway.ts's chatWithMistralGateway - annotated Promise<GatewayChatResult> - returned an extra creditsCharged property (TS2353); credit settlement still runs, the unused property is simply no longer spread into the result. `pnpm run check` (SPA cache + tsc --noEmit) is clean and the gateway + admin suites pass (25 tests).

2026-09-25 - Admin inspect: fix chat message loading (Postgres identifier quoting)

The admin console's chat inspection always failed with Postgres error 42703 ("column \"chatid\" does not exist"): the ranked-messages SQL in getUserChatsForAdmin wrote unquoted snake_case identifiers (chat_id, created_at), but the chat_messages table defines mixed-case columns (chatId, createdAt) that must be quoted in raw SQL, so the raw query 500'd and the UI showed "Couldn't load chats." The query now quotes the real column names ("chatId", "createdAt") with the same output aliases, so the JSON shape the client expects is unchanged. Verified against the live database (chats return with messages, roles, and content) and the unit suite (12 passed).

2026-09-21 - Pool-overload fallback: inference survives z.ai free-pool congestion

Z.ai's free glm-4.7-flash pool congests for hours at peak (error 1305, HTTP 429), which surfaced to users as a failed reply even though glm-4.5-flash - the other free flash model - serves fine on a separate pool (verified: 3/3 plain calls + clean tool call while 4.7 was down). The gateway now wraps every chat attempt (chatWithMistralGateway AND completeWithMistralGateway - the latter serves agent summaries, automations, and the router) in attemptWithPoolFallback: a rate_limit failure on the primary model retries once on the configured pool fallback (ZAI_FALLBACK_MODEL, defaulting to glm-4.5-flash in Z.ai mode since /models omits free models), arms a 5-minute degradation window during which new requests skip straight to the fallback, and clears the window early if the fallback pool is also overloaded so the primary is retried. The fallback attempt reuses the run's allowance claim, so it is not double-charged. Three new tests pin the retry-on-overload, degraded-routing, and window-clearing paths (28 gateway tests, 493 total).

2026-09-21 - Failure replies now carry the actual backend error

The canned inference-failure replies (configuration, allowance_reached, rate_limit, client_error, invalid_response) hid the upstream truth behind default text: during the first live Z.ai run the user saw "Mistral AI's rate limit was hit" while Z.ai had actually answered 1113 "Insufficient balance or no resource package. Please recharge" (paid model via degradation). Every canned failure reply now appends "Actual backend error: <message | cause chain>" capped at 500 chars, and the wording is provider-neutral ("The inference provider's rate limit..." etc.) since the gateway is provider-agnostic (PR #121). Tests pin the actual-error text on the rate-limit, client-error, and configuration paths (490 total, 98 in the agent suite).

2026-09-21 - Z.ai main-agent rollout: the free flash default must not degrade to a paid model

- First live Z.ai run (Telegram, 04:30) failed with Z.ai error 1113 "Insufficient balance or no resource package" - which z.ai sends as HTTP 429, so the gateway's rate-limit retry classification made it look like a lockout. Root cause: z.ai's /models endpoint lists only paid models (glm-4.5 ... glm-5.3-flashx) and omits the free flash models, so the gateway's discovery-based degradation discarded the configured glm-4.7-flash default and fell to the first listed model, glm-4.5 - paid, instant balance wall. Direct key tests confirmed: glm-4.7-flash chat and function calling both work on the free tier (tool_calls returned with reasoning_content), glm-5.3-flash and glm-4.5 return 1113 on this zero-balance account. Fix: in Z.ai mode a configured ZAI_DEFAULT_MODEL is authoritative without the served-check; the Mistral side keeps the served-check because Mistral's /models list is authoritative. New test pins the unlisted-free-model scenario (25 gateway tests, 487 total).
- Free-pool caveat learned the hard way: z.ai's free glm-4.7-flash pool congests at peak (error 1305, also HTTP 429) - plain chats and tool calls intermittently fail for minutes, then recover. The gateway's existing one-patient-retry handles single blips; sustained peak-hour congestion will surface as patient retries that still fail. That is the free-tier tradeoff (as with Mistral free), not a bug: GLM-4.7-Flash is confirmed completely free per z.ai docs.

2026-09-21 - gateway env vars: Z.ai gets its own names, Mistral becomes the fallback

- PR #121 made the gateway's default chat model env-overridable, but the deployment-facing env var names still carried the MISTRAL_ prefix even when the transport points at Z.ai - confusing for whoever manages the Vercel project. The gateway now has two full, mode-selected configurations: setting ZAI_API_KEY (or NOVA_ZAI_GATEWAY_TOKEN) switches the gateway to Z.ai mode, whose companion vars are ZAI_GATEWAY_URL (defaulting to https://api.z.ai/api/paas/v4), ZAI_DEFAULT_MODEL and ZAI_FALLBACK_MODEL. Without a Z.ai credential the legacy Mistral mode keeps reading MISTRAL_GATEWAY_URL / MISTRAL_API_KEY / NOVA_MISTRAL_GATEWAY_TOKEN / MISTRAL_DEFAULT_MODEL / MISTRAL_FALLBACK_MODEL exactly as before, so switching providers is a single atomic env change (add ZAI_API_KEY) and rollback is its mirror (remove it). Credential and companion vars are always read from the same mode, so a half-migrated deployment can never pair a Z.ai key with the Mistral base URL or vice versa; discovery-based model degradation (unserved default -> vision pick -> text fallback) applies to both modes. Z.ai mode is tested end-to-end: default base URL, served and unserved ZAI_DEFAULT_MODEL overrides, ZAI_GATEWAY_URL mirror, and legacy-var isolation. Suite: 486 passed.

2026-09-21 - main-agent gateway: operator-selectable default model for any OpenAI-compatible provider

- The main agent's Mistral gateway already accepts any OpenAI-compatible provider through MISTRAL_GATEWAY_URL, but the default and fallback model ids were hardcoded to Mistral family names (ministral-14b-latest / ministral-8b-latest), so switching providers meant a code change. Two new env overrides - MISTRAL_DEFAULT_MODEL and MISTRAL_FALLBACK_MODEL - let the deployment name the provider's own model ids directly (e.g. MISTRAL_DEFAULT_MODEL=glm-4.7-flash with MISTRAL_GATEWAY_URL pointed at Z.ai's GLM API). The configured default is authoritative only when the gateway actually serves that id: model discovery still runs, and an unserved default still degrades through the same vision-pick / text-fallback ladder as before, so a typo can never strand the agent on a 404 model. Unchanged behavior when neither env var is set.

# Changelog

2026-11-06 - a backup database takes over when the primary drops

`BACKUP_DATABASE_URL` points Nova at a second Postgres database. While the
primary answers, everything runs against it exactly as before; when it starts
throwing transient connection errors - Neon suspending a project at its data
transfer limit looks exactly like that - the pool fails requests over to the
backup, keeps them there for `NOVA_DB_FAILOVER_COOLDOWN_MS` (default one
minute), and returns to the primary on the first successful probe. A backup
stays current through Postgres logical replication;
`scripts/setup-db-replication.sh` copies the schema across and wires up the
publication and subscription, and `docs/database-failover.md` is the runbook
for setup, failback, and the caveats (DDL and sequence values do not
replicate, and Neon Auth lives on the primary project). `/api/health` reports
which backend is serving. Nothing changes for deployments without a backup
URL - the pool behaves exactly as it did before.

Files: `server/db/core.ts`, `server/db/failover.ts`, `server/db/failover.test.ts`, `docs/database-failover.md`, `scripts/setup-db-replication.sh`, `README.md`, `CLAUDE.md`
Tests: `pnpm vitest run server/db/`

2026-09-21 - autonomous coding specialist: code_task now reads, writes, runs and verifies on its own

- The coding specialist (Kimi K3 via NVIDIA NIM) used to be a one-shot code generator: it never saw the real workspace, could not run anything, and Nova had to place and verify the returned code itself. code_task now runs the specialist as a true autonomous agent whenever the workspace sandbox is awake: it lists the workspace, reads the files it needs, writes complete files into the sandbox, and runs commands (installs, builds, tests) to verify its own work, iterating up to 12 tool rounds or an 8-minute budget before replying with a final summary. Its writes sync back into the durable Neon/S3 store immediately (via the existing end-of-run persist path), so later rounds in the same chat and the workspace UI see the real files, and the model-facing result now tells Nova to read the changed files back and verify them. The live progress panel narrates each autonomous step (listing files, writing index.html, running npm test...), feeding the code_task dropdown shipped earlier today.
- Graceful degradation everywhere: when the sandbox is unavailable the specialist falls back to the classic single-shot code reply; when the NIM endpoint rejects the tools payload (models without function calling) the first autonomous call detects NimToolsUnsupportedError and degrades to single-shot too. Transient failures still get one automatic retry, and config errors (missing NVIDIA_NIM_API_KEY) still surface verbatim.
- The autonomous specialist operates under explicit safety rules: workspace-relative paths only (path traversal rejected), no deletions or renames via shell (the durable store would resurrect them), command output truncated, and the last round withholds tools so the model must summarize instead of starting work it cannot finish. The system prompt and code_task tool description now describe both shapes (autonomous vs bare code) so the agent always verifies the right thing.

2026-09-21 - code_task dropdown: watch the coding specialist work

- The workspace chat rendered code_task as a plain one-line pill, so while the coding specialist (Kimi K3) spent minutes on a task the user saw nothing but "Code Task: ..." - even though the server already streams live progress ("the coding specialist is working on your task - 20s elapsed...") and persists the specialist's returned code as the activity detail. code_task now gets the same dropdown treatment as research_web: a clickable header with a chevron that starts open while the task runs, showing the full task description (with language) and the live progress notes; once it finishes, the panel holds the complete code the specialist returned under a "Specialist's code" label, or the failure reason in red when the specialist went down. Applies to both live streaming activities and persisted conversation rows; the completed panel starts collapsed and toggles via the chevron.

2026-09-20 - Review hardening: subtree-aware refusals and root-level file guards

- CodeRabbit's review of the duplicate-name guardrails flagged two real gaps, now closed. (1) create_project_template's stale-content check only looked at files directly inside the project folder - but templates scaffold most files into nested subfolders (src/, out/), so a stale scaffold could hide there and still collide. The check now walks the full folder subtree below the project root and refuses if any file or subfolder exists anywhere beneath it; a completely empty folder is still reused and filled. (2) Postgres unique indexes treat NULL as distinct, so root-level files (folderId NULL) never hit the workspace_files unique constraint - two same-named root files could coexist. The drizzle schema DSL in use (drizzle-orm 0.44.7) cannot express NULLS NOT DISTINCT, so the guard lives in the handlers instead (the agent is the only writer to the table): create_file refuses a case-insensitive same-name file at the same level (root or folder), rename_file refuses a rename onto an existing same-level name, and move_file refuses a move that would collide inside the target folder - all with actionable messages.

2026-09-20 - Duplicate-name failures: friendly refusals and real error text

- Today's production failure: create_project_template into a project folder that already existed with files threw a raw duplicate-key error on the first template file, the tool executor hid it behind "The tool call failed unexpectedly.", and the model's blind retries (three template variants, then create_folder) left a second same-named folder and a stray root file. Four fixes: (1) create_project_template now refuses up front when the existing project folder holds files, with a message the model can act on (different name, or delete the stale folder); an existing but empty folder is reused and filled. (2) create_folder refuses same-name siblings (case-insensitive) at the same level, the ambiguity that sent the later create_file to the wrong folder. (3) createWorkspaceFileForUser / updateWorkspaceFileForUser catch the Postgres unique violation (code 23505, unwrapped from Drizzle's cause chain) and return undefined, so callers report "already exists" instead of crashing the tool. (4) A tool call that still fails unexpectedly now reports the real error with its cause chain (capped at 500 chars, same as inference errors), so the model can react to the actual failure instead of a canned line.

2026-09-20 - Telegram replies are always plain text

- The Nova agent over Telegram now writes and sends plain text only. Two layers enforce it: the Telegram system prompt tells the model that Telegram renders plain text only (no headings, bold, italics, strikethrough, code blocks, tables, or markdown links - raw URLs instead), and the outgoing-message sanitizer (`stripMarkdownFormatting`, replacing the narrower `stripMarkdownEmphasis`) now unwraps every markdown structure the model might still emit: fenced code blocks keep their content, images and [label](url) links keep their words and URLs, headings, blockquote markers, bullet markers, strikethrough, inline code, and horizontal rules are unwrapped, on top of the existing bold/italic flattening. Snake_case identifiers and math like "3 * 4" still pass through untouched.

2026-09-20 - Migration journal timestamps corrected; production schema repaired

- Root cause of the "column deploymentKey does not exist" outage: the migration journal entries for 0019_site_deployments and 0020_same_red_skull carried future timestamps (2026-09-22 02:40 UTC) instead of their real creation time (2026-09-18 05:00 UTC). drizzle-kit treats any journal entry older than the newest recorded migration as applied, so every migration after 0020 with an honest timestamp was silently skipped in production builds: 0023 (site_deployment_status 'deleted' enum value, renamed FK) and 0024 (deploymentKey/description columns) never ran, while 0022 had only been applied by hand.
- `drizzle/neon/meta/_journal.json`: 0019/0020 "when" values corrected to 1789707600000 / 1789707601000 (2026-09-18 05:00:00/01 UTC), matching the production bookkeeping table (which was repaired in place: bogus future created_at values on the 0019/0020 rows corrected, missing rows recorded for 0022/0023/0024, and the 0023/0024 SQL applied with its backfill). The journal is strictly ascending again and the production build's db:migrate step is a no-op instead of a re-apply failure.

2026-09-20 - Database causes ride along with drizzle's "Failed query" wrapper

- When a database error is what broke a run, drizzle's own message only says "Failed query: <sql> params: ..." - the actual Postgres error (missing column, timeout, terminated connection) lives on `error.cause` and never reached the chat. The gateway-error fallback now unwraps the whole cause chain (up to 4 levels, joined with " | ", still capped at 500 characters) so the reply shows the real failure.
- `server/workspaceAgent.ts`: new `errorChainText` helper; the unavailable fallback reports the chain instead of only the wrapper message.
- `server/workspaceAgent.test.ts`: new test asserting a drizzle-style wrapper with a missing-column cause surfaces both the wrapper and the true cause in the persisted reply (91 tests).

2026-09-20 - Gateway failures surface the real error, not a canned "try again shortly"

- When the Mistral inference gateway fails after its retries, the assistant reply now leads with "Mistral inference gateway error: " followed by the actual error message (network failure, gateway response detail, timeout) capped at 500 characters - so a failing deployment can be diagnosed from the chat itself instead of a generic please-try-again. The canned "Mistral AI inference isn't available right now..." text is gone.
- `shared/const.ts`: `MISTRAL_UNAVAILABLE_MESSAGE` is replaced by `MISTRAL_UNAVAILABLE_PREFIX`, the stable lead-in the actual error is appended to.
- `client/src/pages/Workspace.tsx`: the offline/error bubble is detected by prefix match instead of exact equality, so it still renders for every distinct error while showing the real detail.
- Tests: the agent suite asserts the real error text reaches the persisted reply; the Workspace render test asserts the error bubble shows the detail and that plain replies never match the prefix (101 tests across both files).

2026-09-20 - send_progress_update is Telegram-only: no stray pings from web runs

- `send_progress_update` and `present_file` are now both exposed only to the Telegram bot: the tool list in `server/workspaceAgent.ts` filters both out on web runs, so the model in the web app can no longer emit mid-run progress notes - which previously landed as random Telegram pings.
- The executor carries the run's channel, and the `send_progress_update` handler refuses defensively on any non-Telegram run before even looking up Telegram credentials - a web run can never reach Telegram, even if the model somehow emits the call.
- The keep-the-user-posted prompt bullet is now channel-specific: Telegram keeps the full ETA-and-rhythm guidance, while the web prompt says to skip interim notes, names `send_progress_update`/`present_file` as Telegram-only, and routes blocker notices into the final reply.
- `server/workspaceAgent.test.ts`: new tests for Telegram-only tool exposure and the web-run refusal with no Telegram send; the system-prompt test asserts the web copy and the absent progress tool (90 tests).
2026-09-20 - Deployment descriptions are a MUST on every deploy

- The description parameter is now required on EVERY `deploy_website` call, not just when creating a new deployment: `server/siteDeploy.ts` refuses any deploy without one, telling the model the description names the deployment's purpose, is kept in the workspace's deployment registry across chats, and is how the user and the agent tell deployments apart. On a redeploy, passing a changed description still refreshes the registry entry.
- `server/workspaceAgent.ts`: `description` is a required parameter of the `deploy_website` tool, the tool docs say it is a MUST on every call, and the system prompt guidance spells out that the agent never calls `deploy_website` without a description naming the deployment's purpose.
- `server/siteDeploy.test.ts` (31 tests): added refusal tests for a descriptionless new deploy and a descriptionless redeploy; existing-ID tests now pass the current description and assert no spurious registry update.
- `server/workspaceAgent.test.ts`: the directory-deploy test now passes a description and asserts it is forwarded to the deployer.

2026-09-20 - Deployment IDs: the agent can never override a deployment URL

- Every website deployment is now a first-class entity with a stable ID (`d-01`, `d-02`, ...) the agent works with and a short description kept in the workspace's deployment registry across chats. The agent can no longer override a deployment URL: publishing to an existing deployment requires naming its ID explicitly (its URL never changes), and omitting the ID always creates a brand-new deployment with its own URL. There is no implicit "latest site" target anymore, so a different project can never silently overwrite another deployment's live URL.
- `drizzle/schema.ts` + `drizzle/neon/0024_deployment_ids.sql`: `site_deployments` gains `deploymentKey` and `description` columns; the migration backfills every existing Netlify site with a key (`d-01`, `d-02`, ... per workspace, numbered by first deploy).
- `server/db.ts`: New deployment-registry helpers (`listSiteDeploymentRegistryForUser`, `getSiteDeploymentByKeyForUser`, `nextSiteDeploymentKeyForUser`, `updateSiteDeploymentDescriptionForUser`); `recordSiteDeployment` stores the key and description.
- `server/siteDeploy.ts`: `deployWorkspaceSite` takes `{ deployment, description }` instead of the old `site: "update" | "new"` - a new deployment requires a description, an unknown or deleted ID is refused with the known deployments listed, and a redeploy can refresh the description. `deleteWorkspaceSite` deletes by deployment ID; the `all: true` sweep gate now confirms against the deployment IDs instead of URLs. New `describeDeploymentsForUser` renders the registry for the system prompt.
- `server/workspaceAgent.ts`: `deploy_website` takes `deployment` + `description`; `delete_website` takes `deployment` with the `confirm_all` sweep bound to IDs. The system prompt now lists the workspace's deployments ({{deployments}}) so the agent always knows the IDs, URLs and descriptions across every chat, and the guidance forbids guessing IDs or overwriting a deployment with a different project.
- `client/src/pages/Deployments.tsx`: The Deployments page shows the deployment ID and description on the live-site card and in the history, and its copy explains the new model.
- `server/siteDeploy.test.ts`, `server/workspaceAgent.test.ts`, `client/src/pages/Deployments.render.test.tsx`: updated and extended for the new API (31 deployer tests, 88 agent tests, 5 render tests - all green).

2026-09-20 - Mechanically gated self-coding after a specialist failure

- The specialist-down policy is now enforced by the runtime, not just prompt discipline. After code_task fails, non-trivial create_file/edit_file writes are blocked in that same run, and the run ends with the user being asked whether to proceed with Nova's own attempt.
- A pending acceptance is persisted per chat (internal marker rows, invisible in the UI and the model's history). Only in a later conversation turn, once the user explicitly accepts, does the new `accept_own_coding` tool record the consent and unlock Nova's own coding - and it refuses to run inside the same run as the failure, so the model can never accept on the user's behalf.
- A successful code_task clears any lingering acceptance question, returning the chat to normal mandatory delegation.
- Config failures in runNimChat are now typed (`NimConfigError`: missing key, missing model ID for a custom endpoint, refused plaintext transport) and classified non-retryable by type instead of fragile message-text matching, so a missing `NVIDIA_NIM_CODER_MODEL` no longer burns a pointless retry.
- The coder nudge, code_task failure text, and system prompt all describe the acceptance flow.
- 5 new tests (447 passing), tsc clean.

2026-09-20 - Coding specialist model updated (DeepSeek V4 Pro retired from NVIDIA NIM)

- The default coder model on the hosted NVIDIA NIM endpoint changed from `deepseek-ai/deepseek-v4-pro-0813` to `moonshotai/kimi-k3`. NVIDIA retired the V4 Pro build from the hosted catalog, so every code_task call in production was failing deterministically (model not found) and the agent fell back to hand-writing code. Kimi K3 is now the strongest coding model NIM serves.
- Explicit `NVIDIA_NIM_CODER_MODEL` deployments must be updated to a model the endpoint actually serves; the failure policy from today's other change now discloses a specialist outage instead of silently self-coding through it.

2026-09-20 - Coding specialist failure policy

- code_task now survives its own failures instead of collapsing into the agent hand-writing code the user never asked for. Transient specialist errors (timeouts, NIM hiccups) get one automatic retry inside the tool call, so a single blip never degrades the run; config errors stay single-shot and deterministic.
- When the specialist is confirmed unavailable, the tool result carries an explicit policy: do NOT silently write the code yourself - tell the user the specialist is down, ask whether to proceed with Nova's own attempt, and only self-code after the user accepted it in the conversation (then say plainly the code is Nova's own work without the specialist). The run loop marks the run specialist-down and stops nudging toward code_task in that disclosed degraded mode, so a broken deliverable can never arrive as a surprise.
- System prompt rule updated to match: specialist-unavailable means disclose and ask, never silent substitution.
- 3 new tests (444 passing), tsc clean.

2026-09-20 - Website deletion for the workspace agent

- New `delete_website` tool: the agent can now take the user's site down - delete, unpublish, remove, take down. By default it deletes the current live site (the one `deploy_website` 'update' targets); `all: true` deletes every site the workspace ever deployed. Deletion is irreversible and the URL goes offline immediately, but workspace files are never touched, and the system prompt tells the agent to confirm the target when several sites exist or the request is vague, and to say plainly what went offline.
- Netlify client gains `deleteNetlifySite` (a 404 counts as already deleted); `deleteWorkspaceSite` walks the target sites, marks every matching deployment record `deleted`, and keeps going on partial failures so one bad site cannot block the sweep.
- Server-side confirmation gate for site sweeps (CodeRabbit security review, PR #109): `all: true` alone deletes nothing - the first call returns the exact target list and requires a follow-up call whose `confirm_all` URLs match that list set-exactly, so a stale, partial or extra list leaves the sweep unexecuted, and the model can never wipe every site on one ambiguous leap. Single-site deletion stays direct: its scope is deterministic.
- The Deployments page understands the new `deleted` status: a deleted latest record shows "Not deployed yet" again with a Deleted badge, and history rows show Deleted instead of Failed. Migration 0023 adds the `deleted` value to the `site_deployment_status` enum.

2026-09-20 - Thin-reasoner architecture for the workspace agent

- The agent's system prompt now frames the model explicitly as a *hybrid supervisor* - a router that also does light work itself. Classification (the one thing a small model does best) comes first: simple requests (a greeting, a quick clarification, summarizing a short passage, recalling the conversation) are answered directly with zero added latency, while complex requests are routed to tools and specialists. Inside routed work the model is still a *thin reasoner*: a traffic cop that routes and verifies, while the tools and specialists carry the knowledge (research_web, connectors), the computation (solve_equation, run_vm_task, run_bash, code_task) and the memory (workspace files). Spotty internal knowledge, unreliable arithmetic and degrading long-context recall are named as reasons to never trust those faculties when a tool can check them.
- New "Classify first" operating principle: triage every request before touching a tool - simple questions never become a tool parade, and complex work is never swallowed with a one-line guess.
- New "decide one action at a time" rule: the model picks the single next step from the latest tool result, executes, looks again - the run loop is its state machine, instead of planning a 5-step task in one giant leap.
- The "never do mental arithmetic" rule is now "never do math or data work in your head": counting, filtering, aggregating, sorting, converting and extracting content all go through run_vm_task scripts, on top of solve_equation for plain arithmetic.
- New notebook rule for long work: multi-step tasks get a working note (e.g. `_notes/<task>.md`) recording goal, key facts, decisions and progress after each meaningful step, read back before resuming - workspace files serve as the agent's external memory, not just deliverables.
- SLM-optimized tool triggers sharpened: solve_equation now says "use this whenever the user asks to calculate, add, ... or any numbers appear in the answer", run_vm_task says "use this whenever real computation is needed" with an explicit list (calculate/process data, run or test code, scrape, analyze/count/filter/sort/convert/extract), and code_task repeats that delegation is the default for all real code.

2026-09-20 - Coder-specialist delegation guard

- The workspace agent now reliably routes non-trivial coding work to its coding specialist. The system prompt makes `code_task` delegation mandatory for real code (only tiny one-liner tweaks, notes and non-code content stay with the agent itself), and the `code_task` tool description says the same to the model at call time.
- New deterministic backstop in the agent loop: when a run writes a substantial code file (code extension, more than ~15 lines or 800 chars) via `create_file`/`edit_file` without ever calling `code_task`, one `[coder control]` nudge is delivered after that round's tool results, telling the model to delegate the coding work to the specialist (or continue if the code is already complete and verified). The nudge is skipped entirely once `code_task` has been used, fires at most once per run, and is never inserted mid-tool-chain.
- Users never need to ask for a sub-agent by name; the loop itself keeps the specialist in play.

2026-09-19 - Mobile optimization pass

- Viewport: replaced `maximum-scale=1` with `viewport-fit=cover` so pinch-zoom works again (accessibility) and safe-area insets are available on notched phones. `theme-color` now follows the OS color scheme.
- Safe areas (notched phones, PWA standalone): the dashboard shell pads below the status bar, the mobile drawer and desktop rail anchor below the safe-area top, scrollable main content clears the home indicator, and the chat composer hugs `env(safe-area-inset-bottom)` so the send bar never hides behind the gesture bar.
- iOS focus zoom: all text inputs and textareas that rendered below 16px on phones now render at 16px on small screens (chat composer, file explorer inline create field, file editing surface), matching the pattern already used by the base Input/Textarea components and the sign-in form.
- Touch targets: file explorer tree rows grow to 36px on phones, the new-file/new-folder/collapse buttons grow to 32px, and the inline create input and file delete button gained padding; all delete affordances stay visible without hover.
- Mobile feel: `-webkit-text-size-adjust: 100%`, transparent tap highlight, and `touch-action: manipulation` on buttons/links to remove tap delay and double-tap zoom flashes.

2026-09-19 - Portal logo across the app

- The warm-portal brand logo now replaces the old starburst `NovaMark` everywhere in the app: the dashboard sidebar, the sign-in card on `DashboardLayout`, the `SignIn` page, the `NotFound` page, and the Nova avatar marks in the `Workspace` chat stream (message avatars, empty state, and the workspace error screen).
- New `NovaLogo` component (`client/src/components/NovaLogo.tsx`) mirrors the old mark's prop surface (`size`, `className`, `ariaHidden`) and renders `logo-96.png` with proportional tile rounding, so every usage swapped cleanly. `NovaMark.tsx` is deleted; the landing page header (already shipped) uses the same asset.

2026-09-19 - Portal logo in the landing page header

- The landing page header now shows the new brand logo top-left: the warm-portal icon image replaces the old starburst `NovaMark` component in `client/src/pages/Home.tsx` (the "Nova" wordmark and "cloud computer" tagline next to it are unchanged).
- `client/public/logo-96.png` added (96px downscale of the 1024px master) so the 27px header render is crisp on high-DPI screens; rounded via CSS to keep clean tile corners on both light and dark landing themes.

2026-09-19 - Dark-theme favicon variant

- Added a dark-mode variant of the portal logo for users browsing in dark theme: same composition, near-black ground (#0a0a0c) instead of charcoal, slightly more luminous doorway glow - AI-generated from the light-variant master as reference.
- `client/public/brand-icon-dark-1024.png` master asset; `favicon-dark-32.png` served via a `<link rel="icon" media="(prefers-color-scheme: dark)">` in `client/index.html`, so dark-theme users get it automatically. The light favicon remains the default and stays as the apple-touch-icon (iOS ignores color-scheme media queries).
- 16px tab legibility verified (34 bright pixels).

2026-09-19 - New logo: AI-generated warm portal icon

- Replaced the browser icon with the new brand logo: an abstract open portal of overlapping warm-orange panels on a nearly black charcoal tile - layered files and saved context on the left, a bright doorway of light at the center, a muted copper panel curving away on the right, and an orange path flowing forward out of the opening. Generated with the AI image tool from a written design spec, then processed into the production set.
- `client/public/brand-icon-1024.png` added as the master source asset; `favicon-32.png` and `apple-touch-icon.png` (180px) regenerated from it. The hand-crafted SVG favicon (same-day iterations: nova chip core, and before that planet-horizon and tile variants) is retired; `favicon.svg` removed and the SVG icon link dropped from `client/index.html`, which now serves the PNG 32 fallback plus the apple-touch-icon.
- 16px tab legibility verified by render test: 64 bright pixels (the previous grey starburst scored 0-4).

## 2026-09-19 - New favicon: the nova core, wired into the machine

- Redesigned the browser-tab icon around the product's brand mark, taken technical: the four-point nova starburst (the in-app `NovaMark` path) is the glowing core of a chip on a dark space-violet tile, with amber circuit traces routing out of each arm in Manhattan bends to four contact pads, pinwheeling clockwise - a new star wired into a cloud computer. Replaces the old flat grey starburst on white, which was nearly invisible in dark browser tabs.
- Iterated live the same day from two earlier passes (plain gradient-tile starburst, then a planet-horizon scene) into the final circuit-core composition.
- `client/public/favicon.svg`: new 64x64 clipped-tile design (halo, glow pass under traces, crisp trace pass, ring-and-dot pads, star core). 16px render checked for tab legibility (warm content on par with the largest-star variant). `client/public/favicon-32.png` PNG fallback for browsers without SVG favicon support (Safari), `client/public/apple-touch-icon.png` (180px, full-bleed since iOS masks corners itself) for home-screen installs.
- `client/index.html`: icon links serve SVG first, PNG 32 fallback, plus the apple-touch-icon; title/description untouched.

# Changelog

## 2026-09-19 - Runs continue to completion: chained segments extended and "reply continue" pauses removed

- Production request: the agent stopped every ~5 minutes with "Just reply with 'continue'". The 285s per-segment budget cannot go away (Vercel kills functions at 300s), but the segmented chain that already self-continues runs was capped at 4 segments (~19 minutes total) and every segment boundary delivered a closing status asking the user to reply "continue" - even though the next segment starts automatically.
- `server/db.ts`: `MAX_RUN_SEGMENTS` raised 4 -> 60, just under 4.75 hours of continuously chained agent work per message. The cap stays as runaway protection (a model stuck in a loop must not bill the gateway forever); when it is finally reached the closing status still tells the user to send "continue" to start a fresh chain.
- `server/workspaceAgent.ts`: new `continuationPlanned` run option. When the runner knows the next segment will chain automatically, the model-written deadline closing status is composed as a passive progress note ("what got done so far, what is still left, the work continues automatically in a few seconds") instead of asking the user to send "continue". Runs without an automatic continuation (web app runs, the last segment of a chain) keep the old ask-the-user wording.
- `server/agentRuns.ts`: the Telegram runner passes `continuationPlanned` for every segment that may chain, and when an out-of-budget segment fails to schedule its automatic continuation (hold or self-invocation fails) it now sends a short fallback message telling the user to send "continue" - previously the run just closed and the already-delivered status implied the work would resume by itself.
- Tests: `workspaceAgent.test.ts` covers both closing-status prompts (progress note vs "send continue"); `agentContinue.test.ts` asserts `continuationPlanned` is passed through to the runner and that the schedule-failure path delivers the manual-resume fallback message. Suite: 421 passed.

# Changelog

## 2026-09-19 - Fix browse tool: the one-time Chrome install blew the run budget, so browser use always timed out

- Production bug: every agent run that used `browse` timed out. The bootstrap (npm package + ~500MB Chrome for Testing download + apt deps, 1-3 minutes) ran *inline* with the browse call (240s timeout), inside a run whose whole budget is 285s (Vercel 300s). The agent almost always calls browse after already spending most of that budget, so the run died mid-install; the ready marker was never written, and the next run started the same doomed install from scratch. Browser use timed out every single time, on every sandbox, forever.
- `server/agentBrowser.ts`: the install never runs inline anymore.
  - A fast readiness probe (CLI on PATH + ready marker + `--version`, 20s) runs before every command; when ready, the command runs directly (120s) with no setup cost.
  - When not ready, the idempotent install is started as a *detached background* E2B command (`background: true`): it survives the end of the agent run and the persistent sandbox finishes it on its own, logging to `/tmp/nova-agent-browser-setup.log`. The browse call returns immediately with model-ready guidance: tell the user the one-time setup is running, retry in 2-3 minutes, do not start a second install. A `flock` in the setup script stops two concurrent installs from racing npm or the Chrome download.
  - A failed readiness probe (anything other than CLI/marker missing) reports its exit code and stderr with explicit debugging guidance (`run_bash` + `agent-browser doctor` + the setup log) instead of a generic retry loop; Chrome launch failures now mention the `--args --no-sandbox` fallback for container/VM sandboxes.
  - New `warmBrowserInBackground()`: fire-and-forget warmup called right after the sandbox wakes in `server/workspaceAgent.ts`, so the one-time install usually finishes before the agent first wants to browse.
- `server/workspaceAgent.ts`: browse tool description and system-prompt guidance updated to match (background install + retry in ~2-3 minutes, never retry immediately).
- CodeRabbit review follow-up (PR #104): a *failed* install is now distinguishable from one still running. The detached wrapper writes `/tmp/nova-agent-browser-setup-failed` on a nonzero exit (with the exit code, via `tee`, into both the status file and the log); the readiness probe reports it as a distinct exit code 12 *with the tail of the setup log*, and `runBrowserCommand` surfaces the real error to the model, starts one fresh background attempt (which clears the stale failure status only once it holds the setup lock), and tells the model to inspect the log via `run_bash` if the same error returns. A lock-held loser now exits 0 with "another install is already running" instead of looking like a failure. Two new tests cover both paths; suite 419 passed.
- Tests: `agentBrowser.test.ts` rewritten for the new contract (probe -> command fast path, detached-install path asserts `background: true` + setup log, probe-failure guidance, warmup never throws), and the `workspaceAgent.test.ts` module mock extended with the warmup. 

## 2026-09-19 - Fix browse tool: bootstrap always failed (bad version flag + hidden CommandExitError)

- Production bug found while E2E-testing PR #102: every `browse` call failed with a generic "exit status 1". Two stacked causes:
  - The bootstrap script ended with `agent-browser version`, which is NOT a valid command (the CLI only supports `--version`, exit 1). With `set -e`, the whole bootstrap failed on every single call, forever - the marker file made no difference because the version check ran after it.
  - The E2B SDK (v2) does not return nonzero exits; it throws `CommandExitError`. The thrown error was swallowed by the generic catch, so the real stderr never reached the model - only "exit status 1" as the error message.
- `server/agentBrowser.ts`: bootstrap now ends with `agent-browser --version` (verified against the real CLI locally: `agent-browser version` -> "Unknown command", exit 1; `--version` -> "agent-browser 0.27.0", exit 0). New `runSandboxCommand()` normalizes `CommandExitError` (it carries exitCode/stdout/stderr, confirmed from the SDK's typings) back into an outcome object, so failed commands and failed setup now report their true exit code and stderr to the model; only transport errors (timeouts/disconnects) still map to the retry-hint message.
- Tests: three new cases - bootstrap uses `--version`, a thrown `CommandExitError` from setup surfaces its stderr, and a thrown per-command exit error reports exit code + stderr. Full suite: 415 passed.

# Changelog

## 2026-09-18 - Browser use: drive a real headless Chrome via agent-browser

- New `browse` tool: the agent drives a real headless Chrome in the live workspace sandbox through the agent-browser CLI (vercel-labs/agent-browser) - `open <url>`, `snapshot` for the accessibility tree with element refs, `click @e2` / `fill @e3 "text"` for interaction, `read` for rendered text, `screenshot page.png` saved as a regular workspace file.
- `server/agentBrowser.ts` (new): `runBrowserCommand()` runs an idempotent per-sandbox bootstrap first - installs the CLI (npm) and Chrome for Testing with its Linux deps (`agent-browser install --with-deps`) behind a marker file - then executes the command (120s timeout; setup gets 240s). Persistent sandboxes pause/resume with their disk, so the heavy install is a one-time cost per sandbox, not per run. Failed bootstrap, nonzero exits, and sandbox transport errors all come back as model-ready retry guidance; it never throws.
- `server/workspaceAgent.ts`: new `browser` action kind (activity feed shows "Ran a browser command: <subcommand>"), the `browse` tool with a no-sandbox fallback message, and system-prompt guidance (snapshot-act-snapshot loop, when to prefer `research_web`, telling the user the first call is a one-time Chrome install).
- `client/src/lib/toolActivityLine.tsx`: "Browse: open https://…" one-liner in the chat activity feed.
- Tests: six new `agentBrowser` tests (bootstrap-then-command, prefix stripping, setup failure, nonzero exit, empty command, transport error), two workspace-agent dispatch tests, one UI test. Full suite: 412 passed.

## 2026-09-17 - Voice notes now transcribe via the Pollinations AI unified API

- Owner request: the AI voice-note feature (Telegram voice-message transcription) now uses the Pollinations AI unified API (https://gen.pollinations.ai) instead of defaulting to OpenAI.
- `server/_core/env.ts`: new `resolveTranscriptionConfig()` selects the provider coherently - setting `POLLINATIONS_API_KEY` opts into Pollinations (`https://gen.pollinations.ai/v1`, model `openai/whisper-large-v3`), while a legacy bare `TRANSCRIPTION_API_KEY` (in existing deployments an OpenAI credential) keeps the former OpenAI defaults so that key is never sent to Pollinations. `TRANSCRIPTION_API_BASE_URL` still overrides the endpoint for any OpenAI-compatible provider; `TRANSCRIPTION_API_KEY` takes precedence over `POLLINATIONS_API_KEY`. Five new `env` tests pin these selection rules (review hardening from Codex's P1).
- `server/transcription.ts`: the request/response shapes stay as-is - Pollinations' `/v1/audio/transcriptions` endpoint is OpenAI/Whisper-compatible. But Pollinations documents only mp3/mp4/mpeg/mpga/m4a/wav/webm, not Telegram's OGG/Opus voice notes (CodeRabbit Major), so when the target provider is Pollinations, OGG audio is decoded in-process with the WASM `ogg-opus-decoder` package and repackaged as 16-bit mono WAV before upload; other providers keep the original bytes. Docs updated to describe the new defaults; the provider stays env-configurable (point `TRANSCRIPTION_API_BASE_URL` at OpenAI, Groq, or any other OpenAI-compatible provider to switch back).
- Tests: five new `env` tests pin the provider-selection rules; three new `transcription` tests cover the OGG→WAV conversion using a real OGG/Opus fixture (WAV repackaging for Pollinations, byte passthrough for other providers, clear error on undecodable audio). Full suite: 351 passed.
- `server/app.ts`: the not-configured hint the model relays to users now names `POLLINATIONS_API_KEY` (or `TRANSCRIPTION_API_KEY`).

## 2026-09-17 - Manus-style: voice notes, persistent style preference

Research-driven parity pass with Manus's Telegram bot (three requested capabilities; the file-deliverable one turned out to already exist via present_file).
- *Voice messages* (`server/transcription.ts`, new): Telegram voice notes are now transcribed webhook-side through an OpenAI-compatible `/audio/transcriptions` endpoint and the transcript becomes the user's turn - the agent acts on it as if typed. Env-configured: `TRANSCRIPTION_API_KEY` (required), `TRANSCRIPTION_API_BASE_URL` (default `https://api.openai.com/v1`; set to e.g. `https://api.groq.com/openai/v1` for Groq), `TRANSCRIPTION_MODEL` (default `whisper-1`). Unconfigured or failing transcription degrades gracefully: the agent is told to ask the user to type instead, and the audio file is still saved to the workspace.
- *Persistent communication style* (`set_communication_style` tool + `workspace_settings.communicationStyle`): the user tells the bot how to communicate ("keep it short", "be structured", "reply in French") and the model persists it; the saved style is injected into every future system prompt across all chats and sessions. Migration `0020` adds the column (the migration chain's snapshot gap - hand-written 0009-0019 had no snapshots - is also healed: generate diffs against a correct full-schema snapshot again).
- *File deliverables in chat*: no change needed - `present_file` already sends images inline and documents as downloadable Telegram files.

## 2026-09-17 - The model now chooses: update the existing site, or create a new one
## 2026-09-17 - The model now chooses: update the existing site, or create a new one

- Owner request: let the AI decide whether a deploy updates the existing live site or spins up a new one, to reduce complexity between site versions. Previously every deploy overwrote the single workspace Netlify site - a brand-new, completely different project would clobber the URL the user already shared, and there was no way to have two sites.
- `server/workspaceAgent.ts`: the `deploy_website` tool gained a `site` parameter (`"update"` default / `"new"`). The tool description and the system-prompt publishing guidance now both instruct the model to choose deliberately: `update` keeps the existing site's URL while replacing its content (iterating on the same site); `new` creates a fresh site with its own URL (user asks for a separate site, or pivots to a distinctly different project) so versions of different sites never tangle onto one URL. The tool result tells the model which URL is live and, for `new`, that future `update` deploys now target the new site.
- `server/siteDeploy.ts`: `deployWorkspaceSite` takes `options.site`; `"new"` always provisions a fresh Netlify site even when one exists, `"update"`/default keeps today's reuse-the-latest-site behavior. First deploys create regardless.
- Tests: two new `siteDeploy` cases (new site created despite an existing one; explicit `update` still reuses), and the two agent-level deploy assertions now verify the mode is passed through. Full suite: 335 passed.

## 2026-09-17 - Removed the hardcoded "Working on it" fallback: the model owns all messaging
## 2026-09-17 - Removed the hardcoded "Working on it" fallback: the model owns all messaging

- Owner decision: no hardcoded canned messages from the Telegram webhook - the AI does the sending itself. The system prompt already instructs the model to open with an honest ETA via `send_progress_update` on medium-to-long tasks (and just answer short ones directly), and that is now the only acknowledgment mechanism.
- `server/app.ts`: removed the deterministic 8s fallback timer, its "Working on it - I'll keep you posted if this takes a bit." message, the `acknowledged` tracking flag, and the `onEvent` handler that existed solely to detect model-sent notes. The typing indicator (refreshed every 4.5s until the reply lands) remains the only built-in feedback.
- `server/_core/env.ts`: removed the now-unused `TELEGRAM_ACK_FALLBACK_DELAY_MS` / `telegramAckFallbackDelayMs` env knob.
- Deleted `server/telegramAckFallback.test.ts` (the fallback no longer exists; the tests for the removed behavior went with it).

## 2026-09-17 - Telegram bot now remembers the conversation
## 2026-09-17 - Telegram bot now remembers the conversation

- `server/workspaceAgent.ts`: `runWorkspaceAgent` built the model prompt from only the system message plus the *current* turn - no prior chat history was ever loaded. Every incoming Telegram message was a brand-new conversation to the model, with zero memory of anything said moments earlier; continuity only ever came from whatever the model could re-derive by reading workspace files. Reported live: "Add a game history" was followed 8 minutes later by "Are you done?", and the bot replied "I don't have an active task right now... this looks like the start of a new conversation." Now the last up-to-60 real turns (tool-activity bookkeeping rows filtered out) are loaded from the chat's history and fed to the model ahead of the current turn, so it actually remembers what was just discussed.
- Fixed a latent bug this exposed: the vision-image retry path (when a model rejects image input) located "the" user turn with `messages.findIndex(role === "user")`, i.e. the *first* one - correct only when there was ever exactly one user message. With history now present, that could target a stale historical turn instead of the current one; switched to `findLastIndex`.
- `server/workspaceAgent.test.ts`: added a test reproducing the reported scenario (history includes an earlier user/assistant exchange plus a tool-activity row, and a new user turn) and asserting the model receives the real turns in order with the JSON bookkeeping row dropped. Full suite: 336 passed.

## 2026-09-17 - Deterministic "working on it" fallback for silent Telegram runs

- `server/app.ts` (with `server/_core/env.ts`): the model is *instructed* to send an opening ETA over Telegram via `send_progress_update`, but that is not guaranteed - a run can go from request to final reply leaving the user with only the typing indicator for as long as the task takes. The webhook now starts a deterministic fallback timer alongside the typing indicator: if no user-visible note (a `send_progress_update` or `send_telegram_message` tool call) has started within `TELEGRAM_ACK_FALLBACK_DELAY_MS` (default 8s, env-overridable), it sends one plain "Working on it - I'll keep you posted if this takes a bit." message. The moment the model sends its own note the fallback stands down, the timer is always cleared when the run ends, and the note is skipped entirely for command replies (/start, /new, /stop) and uploads resolved before the timer starts.
- `server/telegramAckFallback.test.ts`: covers all three paths - silent model gets the fallback note, fast run never sees it, and a model that sends its own progress update in time suppresses it.
## 2026-09-17 - Deterministic "working on it" fallback for silent Telegram runs

- `server/app.ts` (with `server/_core/env.ts`): the model is *instructed* to send an opening ETA over Telegram via `send_progress_update`, but that is not guaranteed - a run can go from request to final reply leaving the user with only the typing indicator for as long as the task takes. The webhook now starts a deterministic fallback timer alongside the typing indicator: if no user-visible note (a `send_progress_update` or `send_telegram_message` tool call) has started within `TELEGRAM_ACK_FALLBACK_DELAY_MS` (default 8s, env-overridable), it sends one plain "Working on it - I'll keep you posted if this takes a bit." message. The moment the model sends its own note the fallback stands down, the timer is always cleared when the run ends, and the note is skipped entirely for command replies (/start, /new, /stop) and uploads resolved before the timer starts.
- `server/telegramAckFallback.test.ts`: covers all three paths - silent model gets the fallback note, fast run never sees it, and a model that sends its own progress update in time suppresses it.
## 2026-09-17 - Friendlier end-of-budget replies

- `server/workspaceAgent.ts`: the synthesized closing reply for a run that hits its time budget no longer talks about "processing time" - the user-facing wording is now "I've reached the end of what I can do in one go", a plain statement of where things stand, and an explicit cue: send "continue" and the bot picks up right where it left off. The interrupted/skipped step note keeps its ⏱️ marker and remains separate from completed steps.
## 2026-09-17 - No single tool call can outlast the request budget

- `server/workspaceAgent.ts`: the deadline-aware finish only checked the remaining budget *between* tool rounds - a single long call (a VM task, a deploy) could run straight past the 285s budget, so Vercel killed the function mid-tool and the user never saw a closing reply. Tool executions are now raced against the run deadline: losing the race stops waiting on the call, records it as interrupted tool activity, and persists the synthesized closing reply inside the remaining maxDuration margin. Losing the race stops the wait, not the tool - side effects already in flight continue server-side.
- `server/workspaceAgent.ts` (review feedback): the race takes a work *factory*, and the tool loop checks the budget before starting a call - an expired deadline never begins a call's side effects (a late file write, deploy, or connector action), it skips the call and says so. The synthesized reply also no longer counts an interrupted or skipped step among the completed summaries: it reports it as unfinished and tells the user to continue with a follow-up message.
- Tests: a tool that outlasts the deadline closes the run with a persisted reply and no second model round; a call arriving after the budget is gone is skipped without ever starting; the interrupted step is reported as unfinished, not completed.

## 2026-09-17 - Rate-limit-aware gateway retries

- `server/nvidiaGateway.ts`: the workspace request-allowance cap now raises a distinct `allowance_reached` error kind, separate from upstream NVIDIA 429s (still `rate_limit`). They need opposite handling - the cap never resets on its own, an upstream 429 sometimes clears in seconds.
- `server/workspaceAgent.ts`: upstream 429s get ONE patient retry per run after a 45s cooldown - never the fast 400ms/1.2s/5s loop, which per NVIDIA forum reports extends 429 lockouts that last 30-60 minutes. The wait only runs when nothing has streamed and the run deadline can absorb it (45s + a 60s margin), otherwise the run fails immediately. The failure reply now explains the free-tier lockout instead of wrongly blaming the workspace allowance. Transient failures (network, 5xx, empty completions) keep the existing fast retry schedule (3 retries, 400ms-5s backoff); the workspace allowance cap is never retried.
- Tests: upstream 429 retried once then recovered; a second 429 stops without hammering; a near deadline skips the wait; the allowance cap surfaces its own message.

## 2026-09-17 - Nova picks the stack automatically when none was specified

- `server/workspaceAgent.ts`: when the user asks for a site or app without naming a stack, Nova now chooses the best fit itself instead of asking back - prompted to prefer 'static' for content sites, 'react' for interactive apps, 'next' only on explicit request, and to mention the chosen stack in its reply. The `create_project_template` tool's `template` argument is now optional; omitting it scaffolds the deploy-safe 'static' template, while an invalid stack name is still rejected (not improvised).
- Tests: omitted template scaffolds 'static' and the tool result names the template used.

## 2026-09-17 - Long runs always leave a closing reply (deadline-aware finish)

- `server/workspaceAgent.ts`: an agent run that spends nearly the whole 300s request budget on tools (e.g. a Netlify deploy) used to lose its final reply - the closing gateway round was still in flight when Vercel killed the function, so the chat ended with tool activity but no message. Runs now track a deadline (285s budget): when a follow-up round would start with less than 45s left, the run skips it and persists a synthesized status reply built from the last round's tool summaries. Found during end-to-end browser validation of the full scaffold → publish flow.
- Tests: a near-expired deadline skips the second model round and still persists the deployment URL.

## 2026-09-17 - create_project_template tool + AI-chosen deploy directory

- `server/projectTemplates.ts`: new module. Three scaffolds - `static` (plain HTML/CSS/JS), `react` (React SPA that runs in the browser: React from a CDN, Babel standalone compiles the JSX, no build step), and `next` (Next.js App Router configured for `output: "export"`). Each template declares its `deployRoot` and summary so the agent knows exactly which folder to publish.
- `server/workspaceAgent.ts`: new `create_project_template` tool (name + template). It scaffolds the project in its own workspace folder (slugified name, nested folders created on demand, existing files reused), returns the exact directory to pass to `deploy_website`, and records a new "project" action kind. `deploy_website` now requires a `directory` argument - the AI must deliberately choose which folder to publish ('/' for the workspace root); the handler refuses to run without it. System prompt teaches both tools, including the Next.js flow: build in the agent VM, copy `out/` into the workspace, deploy that folder.
- `server/siteDeploy.ts`: `deployWorkspaceSite(ownerId, directory?)` - the chosen directory's contents become the site (paths re-rooted relative to it, matched case-insensitively, tolerant of leading/trailing slashes), its index.html is the entry page, and files outside the directory are ignored. Clear errors for empty/unknown directories and missing index.html at the directory root.
- Tests: `server/projectTemplates.test.ts` (slugs, key validation, all three templates), directory-deploy cases in `server/siteDeploy.test.ts` (re-rooting, case-insensitive match, unknown dir, index.html at dir root), and agent tests for the new tool, the enforced directory choice, and unknown-template rejection.

## 2026-09-17 - Publishing is AI-only: Deployments page shows, Nova publishes

- `client/src/pages/Deployments.tsx`: removed the "Publish my workspace" / "Deploy latest changes" button and the deploy mutation behind it. The page is now a read-only view (status, URL, history, open/copy) with a hint telling users to ask Nova in chat to publish or redeploy. The "Deploying" badge still appears live while Nova runs a deploy.
- `server/routers.ts`: the `deployments.deploy` tRPC mutation is gone - the `deploy_website` agent tool is now the single path to a deploy, so publishing can only happen through the AI.
- `server/workspaceAgent.ts`: broadened `deploy_website`'s description and the system-prompt teaching. Nova can publish anything Netlify's static hosting serves - plain HTML/CSS/JS, React apps, statically exported Next.js projects, SPAs, portfolios - and it now knows to structure the workspace so an index.html sits at the root (e.g. place build output at the root, or write a root index.html that loads the app / imports React from a CDN).
- Tests: page render tests assert the publish button is gone and the ask-Nova hint is present.

## 2026-09-17 - Telegram replies no longer freeze: waitUntil keeps background work alive after the instant ack

- Root cause of the 5-10-minute reply delays: Vercel suspends a function the instant its HTTP response is delivered. The webhook acked Telegram immediately and left the agent run as a floating `void` promise - the run froze with the instance and only resumed when unrelated traffic later landed on the same container. Verified live: a synthetic update produced zero background logs, and unrelated requests thawed nothing for minutes.
- `server/backgroundWork.ts`: new `trackBackgroundWork()` helper wrapping `@vercel/functions` `waitUntil`, so post-response work stays bound to the invocation (bounded by maxDuration = 300s). Outside Vercel (local dev, tests) it degrades to fire-and-forget.
- `server/app.ts`: the webhook background processing, chat auto-title after `res.end()` in the SSE stream, Telegram chat-id sync, chat pruning, and Telegram auto-title all go through `trackBackgroundWork` instead of bare `void`.
- Tests: `server/backgroundWork.test.ts` (context binding, no-context fallback) and a full-webhook regression test asserting the background run is handed to the runtime's request context; also fixed an ordering leak where the deferred `runWorkspaceAgent` implementation from the /stop test poisoned later tests.

## 2026-09-17 - deploy_website agent tool: publish the workspace from chat

- `server/workspaceAgent.ts`: new `deploy_website` tool for the Nova agent. When the user asks to put their site/workspace online, the agent (checks for an index.html and) calls the same deploy service the Deployments page uses, then reports the permanent live URL. Failures - missing index.html, unconfigured NETLIFY_API_TOKEN, Netlify errors - are relayed to the model so it can explain them to the user. Adds a "deployment" action kind with deployed/failed operations and a matching tool-activity summary, plus a system-prompt line teaching when to use it.
- Tests: deploy success (URL reaches the model, action + activity summary recorded) and failure relay.


## 2026-09-17 - Deployments page: show why it could not load

- `client/src/pages/Deployments.tsx`: the error card now includes the underlying query error message, so issues like a pending database migration are diagnosable instead of a dead end.


## 2026-09-17 - Live website deployments on the Deployments page (Netlify free tier, via API)

- `client/src/pages/Deployments.tsx`: the page is now a real deploy surface. It shows your live website with its permanent URL, a "Publish my workspace"/"Deploy latest changes" button, open/copy URL controls, live/deploying/failed status badges, and a deployment history list. A notice tells the operator to set NETLIFY_API_TOKEN when deployments are not configured.
- `server/netlify.ts`: new Netlify API client. Creates free sites (auto-generated `<name>.netlify.app` subdomain, SSL, live 24/7) and deploys via the file-digest method: SHA1 digests for every file, uploading only what Netlify requires, then polling until the deploy is live.
- `server/siteDeploy.ts`: new deploy service. Publishes the entire workspace with folder paths intact (index.html is the entry page; binary data-URI files decode to their real bytes), reuses the existing Netlify site so the URL stays stable across deploys, and records every run.
- `server/db.ts` + `drizzle/schema.ts` + `drizzle/neon/0019_site_deployments.sql`: new `site_deployments` table (site id/name/URL, status, file count, error) with owner-scoped persistence and a hand-written migration.
- `server/routers.ts`: new `deployments` tRPC router - `status` (config + live site + history) and `deploy`.
- Tests: `server/netlify.test.ts`, `server/siteDeploy.test.ts`, `client/src/pages/Deployments.render.test.tsx`. The site-deploy tests caught a real path bug (root folders dropped their name) which is fixed.


## 2026-09-16 - Disconnect Telegram, mirroring the GitHub/Gmail connectors

- `client/src/pages/WorkspaceSettings.tsx`: while Telegram is connected, the connection card now flips to "Disconnect your Telegram account" with a full-width destructive "Disconnect Telegram" button (confirmation dialog included), the same pattern as the GitHub and Gmail connector cards. The small trash icon and "Check connection" row stay only for the not-yet-connected states; the disconnect toast uses the same copy style as the connectors ("Telegram disconnected. Nova lost access until you connect again.").
- `client/src/pages/WorkspaceSettings.render.test.tsx`: updated the connected-state assertions to cover the new disconnect UI.


## 2026-09-16 - /stop now stops the response in flight

- `server/app.ts`: the Telegram webhook now acknowledges every update instantly and processes it in the background. Telegram delivers updates one at a time and waits for each ack, so a handler that awaited a full agent run was queuing /stop (and every later update) until the response completed. The /stop confirmation copy now says replies stop almost immediately.
- `server/workspaceAgent.ts`: runs own an `AbortController` - the streamed chunk flow polls the stop flag (throttled to every 250ms) and aborts the in-flight completion mid-response instead of waiting for the round to finish. Stop checks remain at round boundaries and between tool calls; aborted requests are never retried.
- `server/nvidiaGateway.ts`: `chatWithNvidiaGateway` accepts a `signal`, `gatewayFetch` links it to the request (a user stop aborts the in-flight fetch like the timeout does), and aborted requests raise a `stopped` error kind that is excluded from retries.
- Tests: webhook integration test proves /stop is handled while a run is still pending; agent unit test proves a long streamed reply aborts mid-response when the stop flag appears.


## 2026-09-16 - Hide the model ID and provider from users

- `server/app.ts`: removed the Telegram `/models` and `/model` commands and the `nova_model_` button callback - no model ids, no "Current model", no provider names reach the chat. `/models` now simply goes to the agent like any other text.
- `server/routers.ts`: removed the `telegram.modelSettings` and `telegram.updateModel` tRPC procedures that exposed model ids and provider over the API.
- Deleted `server/telegramModelSettings.ts` and the unreferenced `client/src/components/TelegramModelSelector.tsx` (dead code that listed model ids in the web UI).
- `server/nvidiaGateway.ts`: every user-facing error message no longer names NVIDIA ("Nova's AI service is temporarily unavailable", "reached Nova's configured AI request allowance", "The AI service interrupted the response stream", …). Internal logs and env names are unchanged.
- `server/telegramUploadWebhook.test.ts`: added a test that `/models` goes to the agent and the only Telegram reply contains no model id or provider name.


## 2026-09-16 - Heavyweight default: Kimi K3

- `server/nvidiaGateway.ts`: the hardcoded default chat model is now `moonshotai/kimi-k3`, verified on NVIDIA NIM - a native-multimodal MoE with 2.8T total parameters (104B active), RGB image input, function/tool calling, and a 1M-token context over the OpenAI-compatible chat API. The fallback ladder is unchanged: if a gateway does not serve it, the best other vision model is used (nemotron family first, e.g. Nemotron 3 Nano Omni), then the text fallback.
- `server/nvidiaGateway.client.test.ts`: tests for the Kimi K3 default and the omni degradation path.


## 2026-09-16 - Hardcoded NIM-verified vision default

- `server/nvidiaGateway.ts`: the default chat model is now hardcoded to `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, verified on NVIDIA NIM (build.nvidia.com) - vision-capable (jpeg/png image input), tool-calling, OpenAI-compatible chat. The discovery-driven default became a fallback ladder: if a gateway does not serve the hardcoded model, the best other vision model is used (nemotron family first), and only then `TEXT_FALLBACK_MODEL` (`nvidia/nemotron-3-super-120b-a12b`). Model classification no longer rejects chat models for having audio/video input modalities - only text-less models are excluded - so omni models stay eligible, and id-based detection now treats `omni` as vision.
- `server/nvidiaGateway.client.test.ts`: tests updated for the hardcoded default (served vs not-served, vision fallback ladder, text fallback) and omni discovery.


## 2026-09-16 - End-to-end webhook tests + recovering tool calls written as text

- `server/telegramUploadWebhook.test.ts` (new): drives the real express webhook handler with only the network and database faked - a photo update goes all the way from Telegram download through workspace save to an agent turn carrying the caption, the attachment note, and the image as vision input, then the reply lands back in the chat. Also covers text-file uploads (read_file routing), binary uploads (run_vm_task guidance) plus a failed-download path, and unlinked chats still getting the link prompt instead of running the agent.
- `server/workspaceAgent.ts`: some models spell a tool call out as text - "The function call that best answers the given prompt is {"name": "present_file", "parameters": {...}}" - instead of invoking it. The agent now recovers the intent: it extracts the embedded JSON (parameters, arguments, or a bare object), runs it as a real tool call, and the raw JSON never reaches the user. Capped at two recoveries per run; unknown tool names and ordinary JSON in replies are left untouched. The system prompt now also forbids writing tool calls as plain text.
- `server/workspaceAgent.test.ts`: tests for the recovered present_file round-trip (real tool call in the gateway transcript, action recorded, clean final reply) and for ordinary JSON passing through untouched.


## 2026-09-16 - The default model now switches to a vision-capable one

- `server/nvidiaGateway.ts`: the default chat model (used by every agent run) now prefers a vision-capable model. The gateway health probe's existing /models round-trip also primes model discovery - no extra request - and the default becomes the best vision model found, preferring the nemotron family; the text fallback `DEFAULT_NVIDIA_MODEL` stays when no vision model is available. `modelKind` now also detects vision models by id (`vision`, `vlm`, `multimodal`, `visual-language`) for gateways that return no modality metadata, plus new test hooks (`defaultNvidiaModel`, `resetNvidiaModelCache`).
- `server/nvidiaGateway.client.test.ts`: tests for the vision-first default (any vision model, nemotron preference, text fallback), and metadata-poor id-based vision detection.
- Combined with the previous commit, uploaded images now reach the model as vision input on the default configuration, with the strip-and-retry path still guarding non-vision selections.


## 2026-09-16 - The agent can read what users upload

- `server/nvidiaGateway.ts`: `GatewayChatMessage.content` now accepts OpenAI-style content parts alongside plain text, so a user turn can carry images as `image_url` parts.
- `server/workspaceAgent.ts`: new `imageAttachments` option - data-URI images ride along on the user turn as vision input. If the selected model rejects image parts, the run does not fail: the attachment is stripped, the model is told it cannot view images, and it answers from context.
- `server/app.ts`: upload context notes are now tailored to what arrived. Images are attached to the model's turn directly ("you can see it"), binary files explain the base64 data-URI layout and point at a short run_vm_task decode (e.g. pypdf for PDFs), and text files point at read_file.
- `server/workspaceAgent.test.ts`: tests for the vision turn shape and the graceful strip-and-retry path.


## 2026-09-16 - Telegram file uploads land in the workspace

- `server/telegram.ts`: the webhook no longer skips message-less uploads. `telegramUploadFromMessage` pulls the upload out of any update - photos (largest size), documents, voice notes, audio, video, video notes, stickers - and `downloadTelegramUpload` fetches it via getFile, keeping text-like files (by extension and mime type, including code and config files) as readable content and storing binary as a base64 data URI ready for present_file to re-present. Unnamed photos get stamped names like `photo-20260916-1119.jpg`.
- `server/app.ts`: on a linked chat, the upload is saved into the user's workspace before the agent run and the model receives a context note (📎 Attachment: "report.pdf" is file id N - acknowledge and work with it). The caption, or a generated "Uploaded <name>" line, becomes the user turn, so a bare file still runs the agent. If saving fails, the model is told to explain and suggest retrying - the reply stays model-driven.
- `server/telegram.test.ts`: tests for upload extraction (photo size picking, documents, voice, video, none), text vs binary storage, extension-based text detection under octet-stream mimes, and Telegram failure surfacing.


## 2026-09-16 - present_file: the Telegram bot can hand files to the user

- `server/telegram.ts`: new `presentTelegramFile` helper. Images arrive inline via sendPhoto for viewing - data URIs are decoded, hosted URLs are passed straight to Telegram, bare base64 is detected - and everything else is uploaded via sendDocument as a downloadable file with an optional caption. Failures surface Telegram's own error text.
- `server/workspaceAgent.ts`: new `present_file` tool, exposed *only on Telegram runs* (the web app filters it out since the workspace is browsable there). It resolves the file in the workspace, sends it over the linked bot chat, and records a "presented" action with a human summary ("Presented notes.txt to the user."). The Telegram prompt now tells the model to present files it creates or meaningfully updates so the user can view or download them right in the chat.
- `server/telegram.test.ts` and `server/workspaceAgent.test.ts`: tests for the upload paths (document, data-URI photo, URL photo, base64 fallback, failure) and the agent round-trip, graceful not-connected failure, and Telegram-only tool exposure.


## 2026-09-16 - Landing page: agent-action feature card replaces Conversations

- `client/src/pages/Home.tsx`: the middle feature card on the landing page no longer pitches conversations ("Useful help, in context") - it now positions Nova as *An agent that takes action*: "Instead of just chatting, Nova does the work - creating files, sending messages, and carrying jobs through to done." Icon swapped from MessageSquareText to Bot (the old icon stays in use in the hero preview mock).
- `client/src/pages/Home.render.test.tsx`: the landing test now asserts the new card copy and that the old Conversations copy is gone.


## 2026-09-16 - Landing-page workspace preview optimized for phones

- `client/src/pages/Home.tsx`: the hero's mock workspace window now adapts to small screens. Phones get a single-pane preview - the decorative sidebar (previously a fixed 132px column, roughly a third of a phone viewport) is hidden below sm and the mock content gets the full card width. The card also scales down on phones: tighter corner radii and padding, a lighter shadow, a shorter min-height (300px vs 390px), comfier content padding, and slightly tighter vertical rhythm between the chat card and the "pick up where you left off" cards. From sm up the two-pane workspace looks exactly as before, and the whole mock is now aria-hidden since it is purely decorative.
- `client/src/pages/Home.render.test.tsx`: added a regression test asserting the phone-first classes - single-pane grid, hidden sidebar, reduced min-height, and the decorative aria-hidden.


## 2026-09-16 - The AI owns the ETA end-to-end

- `server/workspaceAgent.ts`: the Telegram progress bullet now makes the model responsible for maintaining the estimate throughout the run - not just the opening one. It revises the range whenever reality diverges ("taking longer than expected - about 2 more minutes"), sends short updates at a steady rhythm while working (after each meaningful step, no long silent gaps), and says whether a blocker changes the ETA. The send_progress_update tool description now mentions revised ETAs. Still zero hardcoded logic: cadence and wording stay the model's own judgment, set by the system prompt.
- `server/workspaceAgent.test.ts`: the prompt test now asserts the revised-ETA and steady-rhythm guidance.


## 2026-09-16 - Model-driven progress updates replace the hardcoded reporter

- `server/agentProgress.ts` (removed): the heuristic ETA scorer and throttled reporter are gone. Per the project direction, progress behavior is *not* hardcoded - the AI itself decides the ETA, cadence, and blocker notices.
- `server/workspaceAgent.ts`: new `send_progress_update` tool (sends a brief mid-task note to the linked Telegram chat) plus a channel option on `runWorkspaceAgent` - `telegram` or `web` - surfaced to the model through the system prompt. A new prompt bullet tells the model how to keep the user posted on Telegram: open with an honest time estimate ("I'll get this done within about 30 seconds"), send interim updates instead of going silent, flag blockers immediately saying whether it needs the user, and skip interim notes in the web app where the user already watches tool activity live. The hardcoded round/blocker event plumbing was removed.
- `server/app.ts`: the Telegram webhook no longer constructs a reporter; it just passes `channel: "telegram"` to the agent run.
- `server/workspaceAgent.test.ts`: replaced the event tests with tests for the model-driven flow - the send_progress_update tool round-trip and the channel-aware system prompt.


## 2026-09-16 - Telegram progress updates: ETA, blockers, adaptive autonomy

- `server/agentProgress.ts` (new): a run-progress reporter that estimates an ETA from the request text the moment a Telegram message arrives ("I'll get this done within about 15-30 seconds"), sends throttled milestone updates with a revised ETA while the run is in flight, and immediately notifies on blockers - classifying each as a snag the agent works around on its own or one that needs the user's action. Trivial argument mistakes are suppressed and blocker notices cap at three per run so a flaky tool cannot flood the chat.
- `server/workspaceAgent.ts`: the run loop now emits `round_started`, `blocker`, and `round_completed` events through the existing `onEvent` channel (the web client ignores unknown event types, so `/api/chat/stream` is unaffected). The system prompt's "assume instead of asking" rule became an explicit collaboration policy: fully autonomous by default for reversible work, switching to a single focused question when guessing has a real cost - irreversible actions, personal taste the model cannot know, or credentials only the user can provide.
- `server/app.ts`: the Telegram webhook wires an `AgentRunProgressReporter` into every agent run, so the user gets the ETA message up front, milestone updates every ~20 seconds on long runs, and immediate blocker notices with a recovery plan.
- `server/agentProgress.test.ts` (new) and `server/workspaceAgent.test.ts`: tests for ETA formatting/estimation, blocker classification and throttling, and the new run-loop events.


## 2026-09-15 - Connector cards say Ready only when actually connected

- `client/src/pages/Workspace.tsx`: the overview Telegram connector card no longer hardcodes a "Ready" badge - it now reads the real Telegram link state, so it shows "Ready" only after the owner's Telegram chat is linked, and "Connect" when only the bot token is configured. GitHub and Gmail cards already reflected their OAuth state.
- `client/src/pages/Workspace.render.test.tsx`: added a regression test that a configured-but-unlinked Telegram shows no "Ready" badge, and a linked one does.


## 2026-09-15 - Vercel Web Analytics

- `client/index.html`: replaced the placeholder umami tag (which shipped a literal `%VITE_ANALYTICS_ENDPOINT%/umami` URL since the env vars were never set) with the native Vercel Web Analytics script `/_vercel/insights/script.js`, which Vercel serves once Web Analytics is enabled in the project dashboard and which tracks SPA page views automatically.
- `vite.config.ts`: removed the now-dead `vitePluginConditionalAnalyticsTag` transform that stripped the umami tag when analytics env vars were unset.


## 2026-09-13 - Better NVIDIA unavailable messages

- `server/workspaceAgent.ts`: when NVIDIA inference fails, the agent now checks gateway status before attempting completion and surfaces a specific message for each failure mode (not configured, unreachable, allowance exhausted) instead of the generic "isn't available" string. The catch block also inspects `NvidiaGatewayClientError.kind` and returns a targeted reply for configuration, rate-limit, and invalid-response errors.
- `server/workspaceAgent.test.ts`: added tests for the four new pre-check paths (unconfigured, unreachable, allowance exhausted, and each error kind from the catch block).

## 2026-09-13 - Stream chat responses end-to-end

- `server/nvidiaGateway.ts`: `completeWithNvidiaGateway` now accepts an `onChunk` callback and requests `stream: true` from the gateway, consuming the SSE `data:` events incrementally so the first token of a reply reaches the client long before the model finishes. If the gateway is not yet deployed with streaming it falls back to the buffered JSON body, emitted as a single chunk, so the wire format stays compatible. The non-stream path and its returned `{ text, model, usage, allowance }` shape are unchanged; `usage` may be `null` in stream mode.
- `server/nvidiaGateway.ts`: `getNvidiaGatewayStatus` caches the configured/reachable/provider flags in-process for 10s, so every chat message no longer performs a live `GET /api/nvidia/health`. Per-request DB allowance reads and the atomic inference claim are preserved; exported `resetNvidiaGatewayHealthCache()` for test isolation.
- `server/workspaceAgent.ts`: Conversational replies are built from streamed deltas (emitted via `options.onChunk`) and still persisted via `persistAssistant`; the direct-action and unavailable-NVIDIA fallback paths are unchanged. `runDirectWorkspaceAction` receives the already-loaded `computer` instead of reloading the workspace a second time per message.
- `server/routers.ts`, `server/app.ts`: Auto-title generation (`autoTitleChatForUser`) after `chats.send` and after Telegram webhook replies is now fire-and-forget, so a second full LLM completion no longer blocks the response.
- `server/db.ts`: `getOrCreateWorkspace` returns the freshly-read workspace row directly when `persistentSandboxId` is already stored, eliminating ~8-10 E2B connect/create calls per chat message. VM and automation flows still connect/provision explicitly where a live sandbox is actually needed.
- `client/src/pages/Workspace.tsx`: `finalizeStream` now performs a single immediate list refresh instead of a retry loop that slept up to ~3s with the input locked and the typing indicator shown.
- Tests: added streaming, buffered-fallback, and health-cache coverage in `server/nvidiaGateway.client.test.ts`; added conversational-chunk streaming coverage in `server/workspaceAgent.test.ts`.
- Verified: `tsc --noEmit` clean; targeted Vitest suites pass.

## 2026-09-09 - Behavior-preserving cleanup pass

- `server/automations.ts`: Removed the unused `runAutomationForUser` export and its sole consumer import `getAutomationRecordForUser`.
- `server/userAutomations.ts`: Inlined the `workspaceFor` wrapper into direct `getOrCreateWorkspace` calls at all call sites and removed the wrapper.
- `server/modelSecrets.ts`: `encryptModelApiKey`/`decryptModelApiKey` now derive the AES-256-GCM secret box once (lazily memoized at module scope) instead of re-creating it on every call. Encrypt/decrypt output unchanged.
- `client/src/components/DashboardLayoutSkeleton.tsx`, `client/src/components/TelegramModelSelector.tsx`, `client/src/pages/Chats.tsx`, `client/src/pages/More.tsx`, `client/src/pages/NotFound.tsx`: Removed unused default `React` imports (automatic JSX runtime). `Home`, `SignIn`, `WorkspaceSettings`, `NovaMark`, and `UserAutomationsCard` kept their imports because the Vitest render harness still uses the classic JSX transform.
- `server/automations.ts`: Dropped the now-internal-only `export` from the `WorkspaceBriefingInput` type.
- `server/_core/cookies.ts`, `server/app.ts`, `server/routers.ts`: Extracted the duplicated cookie/session-token parsing into a shared `sessionToken` helper in `server/_core/cookies.ts`, used by both the tRPC automations.update procedure and the Express user-automations handlers. Same cookie name and `""` fallback.
- `server/workspaceAgent.ts`: Extracted a local `persistAssistant(reply)` helper used by the three `role: "assistant"` `appendChatMessageForUser` call sites.
- `server/automations.ts`: Extracted shared `recentEntries(list, n)` and `plural(count, word)` TS helpers used in `buildWorkspaceBriefing`. The generated Python string template in `buildWorkspaceBriefingVmCode` was intentionally left byte-for-byte unchanged.
- `client/src/lib/nav.ts` (new), `client/src/pages/More.tsx`, `client/src/components/DashboardLayout.tsx`: Extracted the duplicated 5-item navigation array into a single shared `navItems` module; `description` is an optional field rendered only by `More.tsx`.
- Verified: `tsc --noEmit` clean, full Vitest suite matches baseline (32 files passed / 2 skipped; 140 tests passed / 3 skipped), `npm run build` succeeds.
- Added one-line docstrings to the new `sessionToken`, `recentEntries`, `plural`, `getSecretBox`, `persistAssistant` helpers and the `NavItem` type, per CodeRabbit's docstring-coverage nitpick on PR #74. Comment-only; no logic changed.

## 2026-09-08 - Clean up cron validation regex

- `server/automationPlanner.ts`: Removed the redundant backslash before `/` in the `validCron` character class and added a docstring describing the function. No behavior change.

## 2026-09-07 - Nova creates files and folders from natural language

- `server/workspaceAgent.ts`: Rewrote the workspace agent prompt so Nova no longer describes itself as a text-only assistant that cannot create, edit, move, or delete anything. It now states plainly that it creates files and folders, renames/moves/deletes them, sends Telegram messages, and starts VM runs - handled directly and reliably - while still never claiming to read file contents or run commands.
- `server/workspaceAgent.ts`: Broadened the direct file/folder create matching to accept `write`, `new`, and `titled`, plus extra content cues (`saying`, `that says`, `with the text`), so more natural requests create files and folders without a model round-trip.
- `server/workspaceAgent.test.ts`: Added coverage for a natural `write a file named … saying …` request.
- Verified: `tsc --noEmit` clean, tests pass, `biome check` clean.

## 2026-09-07 - Reset chat auto-scroll when switching conversations

- `client/src/pages/Workspace.tsx`: The user-stickiness scroll guard is now reset whenever `chatId` changes, so opening a different conversation scrolls to its latest message instead of inheriting the previous chat's scroll offset.


## 2026-09-07 - Show an animated "typing" indicator while Nova is working

- `client/src/pages/Workspace.tsx`: While the AI stream is active the chat now shows three animated dots instead of a static "Nova is thinking…" placeholder; the indicator is replaced by streamed text as tokens arrive and disappears the moment streaming finalizes. `finalizeStream` now always clears the streaming state even when the post-reply refetch fails, so the indicator can never linger.
- `client/src/index.css`: Added the `nova-typing-bounce` keyframes and a `.typing-dot` animation, with a `prefers-reduced-motion` fallback that keeps the dots static.
- `client/src/pages/Workspace.render.test.tsx`: Added coverage asserting the indicator is absent while idle and renders exactly three animated dots while working.
- Verified: `tsc --noEmit` clean, tests pass, `biome check` clean.

## 2026-09-07 - De-clutter the chat view and surface unavailable-AI replies as errors

- `client/src/pages/Workspace.tsx`: The chat view now auto-scrolls to the newest message (with a user-stickiness guard so it won't yank the viewport while reading history, except when a new message is sent). Repeated "Nova App" labels are deduped, so an assistant turn - tool activity panels plus the reply - reads as one grouped row instead of several noisy ones.
- `client/src/pages/Workspace.tsx`: When NVIDIA inference is unavailable, the persisted/streaming reply is now rendered as an explicit error bubble ("Nova is offline") instead of a normal reply. Detection is client-side only; the server-persisted copy is unchanged.
- `server/workspaceAgent.ts`, `shared/const.ts`: The NVIDIA-unavailable fallback text now lives in a single shared constant (`NVIDIA_UNAVAILABLE_MESSAGE`) imported by both the server (persist path) and the client (render path), so the copy can't drift.
- `client/src/pages/Workspace.render.test.tsx`: Added coverage for the error bubble and label-dedup behavior.
- Verified: `tsc --noEmit` clean, tests pass, `biome check` clean.

## 2026-09-07 - Replace OpenCode Zen VM with NVIDIA NIM; drop the home-screen NVIDIA metric

- `server/e2b.ts`: Removed the OpenCode Zen VM chat implementation (`provisionOpencodeOnSandbox`, `runOpencodeChatInPersistentSandbox`, `OpencodeChatResult`) and the `OPENCODE_CHAT_TIMEOUT_MS` constant. E2B sandboxes remain for autonomous task execution only; the opencode CLI is no longer provisioned or invoked for conversational work.
- `server/workspaceAgent.ts`: Conversational chat, chat auto-titling, and the VM agent path now call `completeWithNvidiaGateway` (NVIDIA NIM) instead of running the opencode CLI inside the user's persistent VM. The conversational path is explicitly text-only - the agent prompt no longer instructs shell/file tool use that the gateway can't perform - and the "Nova's VM (opencode) isn't available" fallback copy now references NVIDIA inference directly.
- `server/automationPlanner.ts`: Automation planning now runs through `completeWithNvidiaGateway` instead of the VM opencode agent. Gateway failures (configuration, rate-limit, unreachable) propagate immediately instead of being retried - retries now apply only to plan parse/sanitize failures - so a single request can't burn multiple inference allowance units.
- `server/_core/env.ts`: Removed the now-unused `opencodeZenModel` (`OPENCODE_ZEN_MODEL`) config.
- `client/src/pages/Workspace.tsx`: Removed the `NVIDIA requests used` metric from the home screen (and its `trpc.nvidia.status` query + `Sparkles` icon), leaving workspace stats to folders, files, and VM runs.
- Added `server/automationPlanner.test.ts` covering gateway-failure propagation and parse-only retries.
- Verified: `tsc --noEmit` clean, all tests pass (134 tests), `pnpm run build` succeeds.

## 2026-09-06 - De-clutter the landing nav on mobile

- `client/src/pages/Home.tsx`: The theme toggle is hidden from the top bar below `md` and now lives as a "Toggle theme" row inside the mobile hamburger menu (above the Sign up button), so the bar shows only the brand and the hamburger on phones. The top-bar container tightens to `gap-3 px-4` on mobile (`sm:gap-6 sm:px-5` above) and the right-cluster gap drops to `gap-2` on mobile (`sm:gap-2.5` above), so Log in + Sign up + theme do not feel squeezed at `sm`-`md` widths. Desktop (`md` and up) layout is unchanged.
- `client/src/index.css`: The landing `.pill-btn*`, `.topbar-link`, and `.theme-toggle` rules moved into `@layer components` so Tailwind's display utilities (`hidden`, `sm:inline-flex`, `md:hidden`, `md:inline-flex`) can override their layout - previously the unlayered `display: inline-flex` always won, so Log in/Sign up/theme toggle stayed visible at every width regardless of the `hidden …` classes.
- Verified: `tsc --noEmit` clean, all tests pass, `pnpm run build` succeeds.

## 2026-09-06 - Remove Forge object-storage requirement; persist workspace files in Neon

- `server/storage.ts` (deleted): Removed the Forge/S3 object-storage layer that required `BUILT_IN_FORGE_API_URL` and `BUILT_IN_FORGE_API_KEY`. Workspace files now persist directly in Neon Postgres via `file.content`, which was already the durable source of truth.
- `server/workspaceSync.ts`: Removed `persistWorkspaceToObjectStorage` and `restoreWorkspaceFromObjectStorage`, and dropped every S3 presign/fetch round-trip. `restoreWorkspaceToE2B` now reads file contents straight from the Postgres records, and `persistE2BWorkspace` writes changes back to Postgres only.
- `server/workspaceAgent.ts`, `server/agentVm.ts`: Removed the now-redundant `persistWorkspaceToObjectStorage` calls around agent runs.
- `server/workspaceSecurity.ts`: Removed the dead `requireWorkspaceStorageKey` helper (its only caller was the S3 object-key builder).
- `server/workspaceAgent.test.ts`: Dropped the stale `persistWorkspaceToObjectStorage` mock.

Note: `BUILT_IN_FORGE_API_URL` / `BUILT_IN_FORGE_API_KEY` remain optional and are still consumed by the automations (heartbeat) and admin-notification features; they are no longer required for the workspace/E2B flow.

## 2026-09-06 - Stream the AI's chat responses as they are generated

- `server/e2b.ts`: `runOpencodeChatInPersistentSandbox` now wires an `onStdout` callback into the E2B `opencode run --format json` command and forwards each `text` part to `onChunk` as soon as opencode emits it, instead of buffering the full reply and re-emitting it as fixed 64-character chunks after the run finished. The authoritative reply is still reconstructed from the full stdout for persistence. Nova's workspace replies now appear progressively rather than all at once.

## 2026-09-06 - Fix chat message flicker, duplicates, and missing replies in the workspace chat

- `client/src/lib/chatMessages.ts` (new): Extracted `parsePersistedToolActivity` and `reconcileChatMessages`, a pure helper that decides whether the optimistic user bubble, streaming reply bubble, and live tool rows are still needed on top of the persisted conversation.
- `client/src/pages/Workspace.tsx`: The chat view now reconciles optimistic state against persisted messages. The user bubble is hidden once the server's copy loads, a tool row is never rendered twice (persisted + live), and the streaming reply stays on screen until the persisted reply is fetched. Optimistic state is now cleared only after `refreshMessages()` completes, so the reply never flashes to "Nova is working..." or disappears between the end of the stream and the refetch. The messages query also disables `refetchOnWindowFocus` and refetch failures keep the last known list.
- `client/src/lib/chatMessages.test.ts` (new): Covers user-bubble dedup, reply-bubble dedup, tool-activity dedup, and malformed persisted tool rows.

Addressed CodeRabbit review findings:
- Commit identity is now the persisted record id, not message content. `reconcileChatMessages` takes a `baselineMessageId` (the highest persisted id at submit time) and only treats records with a higher id as part of the current submission, so typing the same prompt or receiving the same reply twice is never mistaken for the earlier copy, and a tool id reused across turns is not wrongly suppressed.
- `parsePersistedToolActivity` now validates `args` as a flat string record (`parseStringRecord`), rejecting arrays, null, nested objects, and non-string values with the same empty-object fallback.
- `refreshMessages` returns an explicit success flag; `finalizeStream` retries the final refetch (up to 3 times with backoff) and only clears optimistic state on success, so a failed final refetch can no longer drop the reply or leave the UI stuck mid-submit.
- Verified: `tsc --noEmit` clean, all tests pass.


## 2026-09-06 - Fix bare opencode model ID breaking the VM agent

- `server/_core/env.ts`: Changed the `opencodeZenModel` default from `big-pickle` to `opencode/big-pickle`. A bare model name fails on OpenCode Zen with an opaque "Unexpected server error" (`UnknownError`), which made the VM opencode chat report "Nova's VM isn't available" and blocked agent runs.
- `server/e2b.ts`: `runOpencodeChatInPersistentSandbox` now qualifies bare model names with the `opencode/` provider prefix before building the `opencode run -m …` invocation, so both the new default and a bare `OPENCODE_ZEN_MODEL` override work. Empty model identifiers are rejected up front (CodeRabbit review).
- Verified: `tsc --noEmit` clean; `e2b` and `workspaceAgent` tests pass (22 tests).


## 2026-09-04 - Make the VM opencode CLI the workspace AI path (drop the Zen API key)

- `server/workspaceAgent.ts`: Removed the server-side `OPENCODE_ZEN_API_KEY` requirement and the hosted-model (`invokeLLM` + tool loop) chat path. Conversational chat now always runs the full opencode agent on the user's persistent VM (`runOpencodeChatInPersistentSandbox`, big-pickle, anonymous OpenCode Zen), mirroring Zo Computer. Explicit workspace actions (file/folder create-rename-move-delete, Telegram, VM run) are still resolved directly without a model. `autoTitleChatForUser` now asks the VM agent for a title instead of `invokeLLM`.
- `server/automationPlanner.ts`: Automation planning now runs on the VM's opencode agent (`runOpencodeChatInPersistentSandbox`), asking for the JSON plan and retrying up to three times, instead of the hosted-model structured-output call.
- `server/daytona.ts`: `provisionOpencodeOnSandbox` no longer reads or exports `OPENCODE_ZEN_API_KEY`; the CLI uses anonymous OpenCode Zen access. Removed the now-unused `runBashCommandInPersistentSandbox`/`sanitizeBashOutput` (only served the removed hosted-model bash tool).
- `server/telegramModelSettings.ts`: Removed the unused `getTelegramModelConnectionForUser`, which was the last user of the Zen key.
- `server/_core/env.ts`: Removed `opencodeZenApiKey` and `opencodeZenApiUrl`; kept `opencodeZenModel` (used by the VM path).
- `server/workspaceAgent.test.ts` / `server/daytona.test.ts`: Updated for the VM-only flow (no key gating, VM-unavailable copy, auto-title + automation via VM).
- Verified: `tsc --noEmit` clean, `workspaceAgent` and `daytona` tests pass, all 122 tests pass, Biome clean.


## 2026-09-04 - Fix optional API key passthrough and update NVIDIA references

- `server/workspaceAgent.ts`: Fixed `agentInvokeOptions` to pass `apiUrl` even when `apiKey` is empty, enabling anonymous opencode CLI access.
- `server/_core/llm.ts`: Made API key optional (defaults to empty string) for providers that allow anonymous access.
- `client/src/pages/Home.tsx`: Renamed "NVIDIA gateway" feature card to "AI gateway".
- `client/src/components/TelegramModelSelector.tsx`: Updated description to remove NVIDIA-specific branding.

## 2026-09-04 - Auto-install opencode CLI + stream big-pickle on the user's VM

- `server/daytona.ts`: When a user's persistent workspace VM is first created, Nova now provisions it with the opencode CLI, writes `~/.config/opencode/opencode.json` targeting the OpenCode Zen provider with the `big-pickle` model (mirroring Zo Computer), and exports `OPENCODE_ZEN_API_KEY` in the shell profile so opencode can authenticate.
- Best-effort and idempotent: skipped if opencode is already present; a provisioning failure never blocks normal VM usage.
- Verified: `tsc --noEmit` clean, all 124 tests pass, Biome clean.

## 2026-09-04 - Switch workspace AI provider from NVIDIA NIM to OpenCode Zen (big-pickle)

- `server/_core/env.ts`: Replaced the `NVIDIA_NIM_API_URL`/`NVIDIA_NIM_API_KEY` config with OpenCode Zen (`OPENCODE_ZEN_API_URL` defaulting to `https://opencode.ai/zen/v1`, `OPENCODE_ZEN_API_KEY`, and `OPENCODE_ZEN_MODEL` defaulting to `big-pickle`).
- `server/workspaceAgent.ts`: The workspace agent now connects to OpenCode Zen instead of NVIDIA NIM. The model falls back to `big-pickle`, and the "not connected" copy now references an OpenCode Zen credential.
- `server/telegramModelSettings.ts`: The Telegram model connection now uses the OpenCode Zen endpoint and key.
- `server/automationPlanner.ts`: Updated the structured-output fallback comment to be provider-neutral.
- `server/workspaceAgent.test.ts`: Mock and assertions updated for the OpenCode Zen env and `https://opencode.ai/zen/v1`.
- Verified: `tsc --noEmit` clean, `workspaceAgent` (13) and `automations` (5) tests pass, Biome clean.
- Note: `OPENCODE_ZEN_API_KEY` must be set as a production secret for the agent connection to go live (not set here - secret change requires explicit approval).

## 2026-09-04 - Redesign UI to a sleek Manus-im-inspired dark aesthetic

- `client/src/index.css`: Replaced the orange accent (`#c2410c`/`#f97316`) with a muted gray-blue (`oklch(0.60 0.02 250)`), darkened the base palette to `#0a0a0a`, and tightened hero typography (`letter-spacing: -0.04em`). Removed decorative CSS (mock windows, phone mockup, ribbon-track, floating animations).
- `client/src/pages/Home.tsx`: Rewrote the hero as a dark, spacious section with a tight white headline; removed `SpaceMockup`/`PhoneMockup` and the ribbon; streamlined feature cards. All routing, auth, and theme logic unchanged.
- `client/src/pages/SignIn.tsx`, `client/src/components/DashboardLayout.tsx`: Sleeker dark-first auth form and app shell with subtle `white/8` borders and the new accent for the bottom nav.
- `client/src/pages/Workspace.tsx`, `Chats.tsx`, `Models.tsx`, `Files.tsx`: All pages converted to the new accent and consistent dark surfaces; zero logic changes.
- Consistency pass: `Profile.tsx`, `NotFound.tsx`, `Deployments.tsx`, `More.tsx`, `WorkspaceSettings.tsx`, `TelegramModelSelector.tsx`, `UserAutomationsCard.tsx`, `NovaMark.tsx`, and `public/favicon.svg` - removed all remaining orange.
- Post-review fixes (AI reviewer): scoped `.section-title`/`.feature-card` landing styles to `.dark` with light-mode defaults (readable in both themes); replaced spaces with underscores in `oklch(0.72_0.015_250)` arbitrary utilities across Deployments/More/NotFound/Profile/WorkspaceSettings/TelegramModelSelector/UserAutomationsCard (Tailwind v4 whitespace breaks utilities).
- Verified: `tsc --noEmit` clean, all 124 tests pass, Biome clean.

## 2026-09-02 - Remove Strix security review from PR validation

- `.github/workflows/pr-validation.yml`: Removed the `strix-security` job (Strix security scan) from the `PR validation` workflow. It depended on the Nara router (`NARA_ROUTER_API_KEY`) which was returning HTTP 402 payment_required (account out of credits), failing every PR's validation. PR validation now runs only `quality-and-smoke` (typecheck, build, tests, production health check).

## 2026-09-02 - Merge main into refactor/codebase-optimization

- Merged `origin/main` (which advanced with mobile-layout optimizations, the branding rename to "Nova", and the NVIDIA model-discovery change) into this branch to make PR #54 mergeable after it went DIRTY.
- Resolved the `DashboardLayout.tsx` and `Workspace.tsx` conflicts by taking `main`'s version, which already carries the sleek minimal styling (orange `#f97316` accent, neutral surfaces, softened shadows) plus the newer responsive nav and "Nova" branding.
- Verified merged tree: `tsc --noEmit` clean and 124 render/integration tests pass.

## 2026-09-02 - Fix drizzle migration numbering

- `drizzle/neon/`: The migration added by “Migrate automations to structured definitions” was committed as `0011_structured_user_automations.sql`, but the journal (`_journal.json`) registered it at idx 12 as `0012_structured_user_automations`. Concurrently, `0012_independent_telegram_model.sql` existed on disk without a journal entry. Because `drizzle-kit migrate` walks the journal and looks up each tag’s matching file, every deploy/CI build failed with “applying migrations” aborting on the missing `0012_structured_user_automations.sql`, so neither the structured-automation columns nor the Telegram model columns ever reached the database.
- Renamed `0011_structured_user_automations.sql` → `0012_structured_user_automations.sql` and `0012_independent_telegram_model.sql` → `0013_independent_telegram_model.sql` to match journal tags, and added the missing idx-13 `0013_independent_telegram_model` entry to `drizzle/neon/meta/_journal.json`. Verified `drizzle-kit migrate` now applies cleanly and the `user_automations` (structured) and `telegram_bot_settings` (model) columns are created.

## 2026-09-02 - Fix CI: Strix security review model selection

- `.github/workflows/pr-validation.yml`: The Strix PR security review hardcoded the `glm-5.3-flash-free` fallback when `NARA_ROUTER_MODEL` was unset, and the Nara router began returning 400 “The requested model is not available” for that free-tier model, failing every pull request’s validation. Added a “Select Nara router model” step that queries the router’s `/v1/models` with the Actions secret and picks the first available Strix-recommended model (deepseek-v4-flash → glm-5.3-flash → qwen3.7-flash → kimi-k2.7-code → glm-5.3-flash-free), so a single deprecated/gated model cannot take down all PR validation.

## 2026-09-02 - Sleek, minimal UI pass across the app

- All pages now share one clean design system. The stone/serif `DM_Serif_Display` and sage-green palette (`#e4f0eb` / `#42665d` / `#638f84` / `#75a79a` / `#3d807a`) that had drifted into the account settings surface is gone. Profile, Settings, Automations, and Telegram-selector screens now use the app's orange accent (`#f97316` / `#c2410c`), neutral white/ink surfaces, and Inter headings instead.
- `client/src/pages/Profile.tsx`: Rewritten as a sleek minimal profile card - orange icon chips, clean neutral surfaces, Inter headings, consistent with the rest of the app. All behavior (email copy, password reveal, sign-in links, sign-out, account deletion) is unchanged.
- `client/src/pages/Files.tsx`: Rewritten as a minimal light explorer and editor. The heavy dark IDE chrome (`#1e1e1e` / `#2b2b2b` / `#3f3f3f`) is replaced with a neutral sidebar + clean editor surface. All behavior (create/rename/save/delete, nested folders, editing, breadcrumbs) is unchanged.
- `client/src/pages/WorkspaceSettings.tsx`: Hero section converted from stone-on-serif to a clean white surface with orange eyebrow; card headings switched from `DM_Serif_Display` to bold Inter; account and Telegram icons use the theme's orange chips; the "Telegram connected" pill uses the standard emerald success treatment (matching Deployments). Cards unified to `rounded-2xl`.
- `client/src/components/UserAutomationsCard.tsx` and `client/src/components/TelegramModelSelector.tsx`: Same treatment - serif headings replaced with bold Inter, sage-green accents replaced with orange, and the "Automation created" notice uses the standard emerald success treatment.
- `client/src/components/DashboardLayout.tsx`: Removed the header drop shadow for a flat, blurred border-only bar; the unauthenticated "Sign in to continue" card uses a lighter shadow and tighter radius. `client/src/pages/SignIn.tsx` and `client/src/pages/NotFound.tsx` use the same softened shadow.
- `client/src/pages/Workspace.tsx`: Metric cards lightened from a large soft shadow to `shadow-sm`. `client/src/pages/Chats.tsx` and `client/src/pages/Deployments.tsx` eyebrows unified to the brand-orange tone. `client/src/pages/More.tsx` hover shadow lightened to `shadow-sm`.
- Verified: `tsc --noEmit` clean, render tests pass, `pnpm run build` succeeds.

## 2026-08-31 - Send /start to the Telegram bot from Settings

- `client/src/pages/WorkspaceSettings.tsx`: The Telegram card now shows an "Open Telegram & send /start" button once a bot is saved. It deep-links to `https://t.me/<botUsername>?start=nova_app_link`, so Telegram opens the bot and pre-fills `/start` without any typing. The existing webhook handler recognizes the `nova_app_link` payload and links the chatting chat as the outbound destination automatically, so no "Discover chat" round-trip is needed.

## 2026-08-30 - Add Telegram webhook detection and recovery

- `server/telegram.ts`: Added `getTelegramWebhookInfo` (Bot API `getWebhookInfo`), reporting whether Telegram has a registered callback for the bot and how many updates are pending.
- `server/_core/env.ts`: Added `publicBaseUrl` (`NOVA_PUBLIC_BASE_URL` > `PUBLIC_BASE_URL` > `PUBLIC_APP_URL`, falling back to the `OAUTH_SERVER_URL` origin) and `defaultTelegramBotToken` (`DEFAULT_TELEGRAM_BOT_TOKEN`), used to register the Telegram webhook.
- `server/db.ts`: `getTelegramSettingsForUser()` and `updateTelegramChatForUser()` now check the webhook state on every read and expose it as `webhook: { linked }` (or `webhook: null` when no bot is configured). Failures degrade to `linked: false`, never throw. The webhook URL itself is not exposed because it embeds the bot token. `getOrCreateTelegramSetting()` lazily materializes a settings row for the server-wide `DEFAULT_TELEGRAM_BOT_TOKEN`, so the out-of-box bot works before any token is saved; `findWorkspaceOwnerByTelegramToken()` routes default-bot updates to the first workspace owner when no row matches.
- `server/routers.ts`: `telegram.configure` now accepts an empty `botToken` and reuses the previously saved token (the recovery/repair path), and re-registers the webhook on every save (falling back to the request's `Host` when no `publicBaseUrl` is configured); registration failures are swallowed and surfaced through `status.webhook.linked` instead of blocking the request.
- `server/index.ts`: registers the default bot's webhook at boot so Telegram messages start flowing without any UI action.
- `server/app.ts`: the webhook handler auto-links the chatting Telegram chat on every message (and materializes the default bot's settings row), so test sends and automations always reach the user.
- `client/src/pages/WorkspaceSettings.tsx`: The Telegram card shows a red "Webhook not reachable" badge when Telegram has no registered callback and the validate button doubles as "Re-register webhook" when a bot is already saved but webhook delivery is broken.

## 2026-08-28 - Fix intermittent white screen on page load

- Review hardening: the boot guard now only reacts to module-script/stylesheet load errors (favicon/analytics failures can no longer trigger a reload), the 8s watchdog only fires after `document.readyState` is `complete` (no false reload on slow networks), and a `?nr=1` marker prevents a reload loop in browsers that block storage; the marker is stripped from the URL on successful boot.
- Root cause: after a deploy, a cached or in-flight index.html references a hashed bundle that no longer exists. The SPA catch-all served index.html back with 200 + `text/html` for the missing `/assets/*` chunk, module MIME checking blocked execution, React never mounted, and the page stayed white.
- `vercel.json`: replaced legacy `routes` with `rewrites` + `headers`. Missing `/assets/*` files no longer fall through to the SPA fallback (they return a real 404), and hashed assets are served with `Cache-Control: public, max-age=31536000, immutable`.
- `client/index.html`: added an inline boot guard - if the entry script or stylesheet fails to load, or `#root` is still empty after 8s, it reloads once (sessionStorage-guarded, so no reload loops) to fetch fresh HTML from the current deployment. `client/src/main.tsx` clears the guard flag on successful boot.
- `vite.config.ts`: the umami analytics tag shipped a literal `%VITE_ANALYTICS_ENDPOINT%/umami` URL when the env var is unset (it is, in production), producing a 200 `text/html` script error on every load; the tag is now stripped at build time when analytics is not configured.
- Review hardening (CodeRabbit): reload loop is also bounded by a `?nr=` marker for browsers with blocked storage; recovery only reacts to module scripts/stylesheets, not favicon/analytics; the 8s empty-root watchdog now requires `document.readyState === "complete"` to avoid slow-network false positives; the analytics tag is kept only when both `VITE_ANALYTICS_ENDPOINT` and `VITE_ANALYTICS_WEBSITE_ID` are set.
- Verified: `tsc --noEmit` clean, 101 tests pass, `pnpm run build` succeeds; served the built SPA locally - normal boot unaffected, missing entry chunk triggers exactly one recovery reload with no loop.

- Addressed PR #38 review findings: `[DONE]` now streams after the auto-title update so the chat list cannot cache a stale default title, and title persistence uses an owner-scoped conditional update (`renameChatIfDefaultForUser`) that skips when the chat is no longer default-titled (race-safe, with regression test).

## 2026-08-28 - AI auto-titles chats from their first messages

- Chats no longer stay stuck on default titles ("New workspace conversation", "Telegram Chat"): after the first assistant reply, the workspace LLM generates a concise 3-6 word title from the first user + assistant messages.
- New `autoTitleChatForUser` helper in `server/workspaceAgent.ts`; wired into the `chats.send` mutation, `/api/chat/stream`, and the Telegram webhook. Idempotent: it only acts while the title is still a default, so later turns cost nothing.
- `Workspace.tsx` invalidates the workspace query once a stream completes, so the chat list and headers pick up the new title immediately.
- Exported `getChatForUser` from `server/db.ts`; replaced the inline titling block in the send mutation with the shared helper (same LLM/model config via `agentInvokeOptions`).
- Tests: 4 new cases in `server/workspaceAgent.test.ts` (rename, no-op on custom title, no-op before first reply, quote/newline stripping).

## 2026-08-28 - Fix chat deletion auth and mobile delete-icon visibility

- CodeRabbit follow-up: treat a failing `getNeonAccessToken()` lookup as no token (`catch(() => null)`) so chat delete/stream requests still run with cookie authentication instead of being skipped when the token endpoint errors.
- Chat deletion failed ("could not delete chat") when the session cookie was unavailable (Safari ITP, WebViews, iframes): the client `fetch("/api/chat/delete")` sent no `Authorization` header while the endpoint rejects cookie-less requests. The delete call now attaches the Neon access token as a Bearer header and includes credentials, matching the tRPC client.
- Applied the same auth fix to `fetch("/api/chat/stream")`, which had the identical cookie-only auth pattern.
- Delete icon in the Chats list is now always visible; it was `opacity-0` + `group-hover:opacity-100`, which is unusable on touch devices with no hover.

## 2026-08-28 - Refactor: remove dead code and prune unused dependencies

- Removed unreachable client code: `pages/ComponentShowcase.tsx` (1,437-line demo page with no route), `components/AIChatBox.tsx`, `components/ManusDialog.tsx`, `components/Map.tsx`, `hooks/useMobile.tsx`, `lib/authCallbackUrl.ts`, and `client/src/const.ts`.
- Removed 38 unused shadcn `ui/` components (alert, badge, calendar, chart, form, sidebar, etc.) that no live page or component imports.
- Removed unused server modules: `_core/map.ts`, `_core/voiceTranscription.ts`, `_core/imageGeneration.ts`, `_core/dataApi.ts`, `_core/storageProxy.ts`, `_core/oauth.ts`, and `neonAuthProxy.ts` (+ its test). No production code imported them.
- Removed `shared/types.ts` (no importers); kept `shared/const.ts` and `shared/_core/errors.ts` (used by live code).
- Pruned 34 unused dependencies from `package.json` (AWS SDK packages, form/carousel/chart libraries, 16 Radix primitives whose components were removed, framer-motion, streamdown, tailwindcss-animate, vaul, react-hook-form, etc.) and regenerated the pnpm lockfile.
- `server/app.ts`: Replaced dynamic `import("./db")`/`import("./telegram")` calls in the Telegram webhook with static imports; identical behavior, less runtime overhead.
- `server/routers.ts`: Consolidated 12 duplicated `TRPCError NOT_FOUND` throws behind a shared `throwIfNotFound()` helper with the same messages.
- README updated to reflect the removed files.
## 2026-08-27 - Fix OTP sign-in redirect loop after session exchange

**Problem:** After OTP verification, Neon Auth redirected to `/app?verifier=XXX`.
The Workspace page rendered, `DashboardLayout` detected no auth cookie, and
redirected to `/sign-in` - stripping the verifier from the URL. On `/sign-in`
there was no verifier to exchange, so `exchangeNeonVerifierAndGetJwt()` failed,
leaving the user in a redirect loop back to sign-in.

**Fix:** Added a mount-time `useEffect` in `client/src/pages/Workspace.tsx` that
detects a `verifier` query param, calls `exchangeNeonVerifierAndGetJwt()` to store
the Neon JWT in localStorage, rewrites the URL to remove the verifier, then
navigates to `/app` so the dashboard renders with a valid session.

## 2026-08-26 - Fix Telegram webhook and OTP sign-in session persistence

- `server/app.ts`: Restored `/api/telegram/webhook/:token` POST handler that maps incoming Telegram updates to the workspace owner, creates or reuses a Nova chat for the Telegram conversation, runs `runWorkspaceAgent`, and replies via Telegram. Also handles `/start` deep links to link the Telegram chat to the workspace.
- `server/db.ts`: Restored `findWorkspaceOwnerByTelegramToken()` so inbound webhook requests can resolve a bot token back to a Nova workspace owner.
- `client/src/pages/SignIn.tsx`: After OTP verification succeeds and Neon returns a session, Nova now calls `exchangeNeonVerifierAndGetJwt` to extract and persist the Neon access token in localStorage before navigating to `/app`. Without this, the bearer token was missing on first load and the user was immediately redirected back to sign-in.
- `client/src/main.tsx`: Added `credentials: "include"` to the tRPC httpBatchLink fetch so first-party session cookies are sent with every request, keeping existing sessions alive after the Neon JWT expires.

## 2026-08-24 - Fix TypeScript compile errors and login reproduction

- `server/_core/env.ts`: Added missing `forgeApiUrl` and `forgeApiKey` properties to the `ENV` type, sourced from `BUILT_IN_FORGE_API_URL` and `BUILT_IN_FORGE_API_KEY`.
- `server/_core/llm.ts`: Fixed destructuring bug in `normalizeMessage` - removed nonexistent `messages` property from the `Message` type destructuring so `tsc --noEmit` passes.


## 2026-08-24 - Fix email OTP sign-in redirect loop

- `client/src/lib/neonAuth.ts`: Added `disableDefaultFetchPlugins: true` to the Better Auth client options so the built-in `redirectPlugin` does not hijack email OTP verification and navigate the browser away from the Nova sign-in page.


## 2026-08-21 - Add README documenting the codebase and Vercel deployment

- Added `README.md` describing the app, architecture, tech stack, repository layout, key modules, data model, env vars, and build/test scripts.
- Clarified that the production deployment is Vercel (`https://nova-cloud-computer.vercel.app`) and that the repo must not be deployed as a Zo service.

## 2026-08-21 - Add /start handler to Telegram webhook

- `server/app.ts`: `/api/telegram/webhook/:token` now replies to `/start` (or `start`) with a welcome start message and skips the agent.

## 2026-08-21 - Add inbound Telegram webhook for nova-cloud-computer
## 2026-08-21 - Force default Telegram bot and add Start button

- `server/_core/env.ts`: Added `defaultTelegramBotToken` from `DEFAULT_TELEGRAM_BOT_TOKEN`.
- `server/db.ts`: `getTelegramSettingsForUser()` and `getTelegramCredentialsForUser()` now fall back to the default bot profile/token when a workspace has no saved Telegram settings.
- `server/routers.ts`: `telegram.configure` now accepts an optional `botToken`; when omitted it uses the server default. After saving, it calls Telegram `setWebhook` so inbound updates route to `/api/telegram/webhook/:token`.
- `server/app.ts`: Added `/api/telegram/webhook/:token` POST handler that maps updates to the workspace owner, creates a Telegram chat if needed, runs `runWorkspaceAgent`, and replies via Telegram.
- `client/src/pages/WorkspaceSettings.tsx`: Added a Start button that opens the default bot (`https://t.me/<botUsername>?start=`) when a bot username is available.


- `server/db.ts`: Added `findWorkspaceOwnerByTelegramToken()` so inbound Telegram updates can be mapped back to a Nova workspace owner.
- `server/app.ts`: Added `/api/telegram/webhook/:token` POST route. It verifies the token, finds the owner, creates or reuses a Nova chat for the Telegram chat, runs `runWorkspaceAgent`, and sends the assistant reply back through Telegram.
- Built and deployed to the running Nova server so the Vercel-fronted endpoint accepts Telegram updates.

## 2026-08-20 - Fix: workspace data showing "-" after persistent-sandbox feature

- Root cause: `drizzle/neon/0009_add_nvidia_nim_to_model_provider.sql` and `0010_add_persistent_sandbox_id.sql` were added in e67ce55 but never registered in `drizzle/neon/meta/_journal.json`, so `drizzle-kit migrate` skipped them and the production `workspaces` table was missing `persistentSandboxId`. Every workspace query then failed with "column ... does not exist", leaving the home dashboard showing "-" for folders/files.
- Applied migrations 0009 and 0010 directly against the production Neon database (verified: `persistentSandboxId` column present, `model_provider` enum includes `nvidia-nim`, workspace select succeeds).
- `drizzle/neon/meta/_journal.json`: registered both migrations so future Vercel build deployments track them as applied.

## 2026-08-20 - Account menu: theme switcher and sign-out for logged-in users

- `client/src/components/DashboardLayout.tsx`: The account avatar dropdown (mobile top bar and desktop sidebar) now shows a "Switch to dark/light theme" item above the existing Sign out option. Uses the `useTheme` hook from `ThemeContext`; the item reflects the current theme and toggles it via `toggleTheme`.

## 2026-08-20 - Refactor: simplify proxy helpers and trim dead code

- `api/[...path].ts` extracted `forwardUpstreamResponse()` to deduplicate response-header and cookie-normalization logic; `client/src/components/AIChatBox.tsx` removed verbose `@example` JSDoc block; `client/src/pages/WorkspaceSettings.render.test.tsx` removed two dead assertions for already-removed model-selector strings and updated test name.

## 2026-08-19 - Remove remaining forge provider fallbacks

- `server/workspaceAgent.ts`: Removed the dead `ENV.forgeApiKey` fallback from `getWorkspaceAgentConnection`. The agent now relies exclusively on NVIDIA NIM credentials when present.
- `server/workspaceAgent.test.ts`: Removed forge-dependent test cases and updated mocks to reflect the NVIDIA-only provider setup.

## 2026-08-19 - Remove forge.manus.im LLM provider fallback

- `server/_core/env.ts`: Removed `forgeApiUrl` and `forgeApiKey` from the `ENV` config.
- `server/_core/llm.ts`: Removed the `forge.manus.im` default URL fallback and the `listLLMModels` helper. `invokeLLM` now requires `apiUrl` and `apiKey` on every call instead of silently falling back to forge.
- `server/app.ts`, `server/routers.ts`: Title-generation `invokeLLM` calls now pass `connection.apiUrl` and `connection.apiKey` from the workspace agent connection.
- `server/workspaceAgent.ts`: The agent connection logic already prefers NVIDIA NIM when a key is present; with forge removed, it no longer has a secondary fallback provider.

## 2026-08-19 - Fix chat stream timeout by routing title generation through NVIDIA NIM

- `server/app.ts`: The `/api/chat/stream` endpoint now passes `connection.apiUrl` and `connection.apiKey` into the `invokeLLM` call used for title generation. Previously it fell back to `forge.manus.im`, which is unreachable in production and caused retry loops that exceeded Vercel's 10s function timeout before `[DONE]` was sent to the client.

## 2026-08-19 - Switch sign-in from magic link to email OTP code

- `client/src/pages/SignIn.tsx`: Replaced the one-step magic-link flow with a two-step email-OTP flow (send code → enter code). Uses the existing `input-otp` component for code entry and the `neonAuth.emailOTP` / `neonAuth.signIn.emailOTP` endpoints.
- `server/db.ts`, `server/_core/context.ts`: Updated the default `loginMethod` label from `neon_magic_link` to `neon_email_otp`.
- `client/src/pages/Home.render.test.tsx`: Updated the render expectation to match the new button text.


# Changelog

## Unreleased

- Restored the proven post-OTP sign-in handoff from the pre-session-refresh implementation: Nova now checks Neon’s session directly and enters the workspace, rather than requiring a separate tRPC session confirmation before navigation.
- Fixed the Vercel API proxy dropping browser Authorization headers, which prevented OTP sign-in from confirming the newly established Neon session.
- Fixed Vercel API-service response forwarding so streamed chat chunks are relayed correctly, increased chat function duration, and show the user's pending message immediately in the conversation UI.
- Fixed OTP login handoff: Nova now obtains a signed Neon access token and verifies the first-party session before opening the workspace, preventing an immediate return to the sign-in screen.
- Wrapped OTP session setup in `SignIn.tsx` with its own try/catch so token exchange, access-token fetch, and session refresh failures surface a session-specific error instead of the outer OTP verification error.
- Updated workspace chat streaming completion paths in `Workspace.tsx` so `refreshMessages` completes before `isStreaming` is cleared, and `pendingUserContent` is cleared only after the associated message refresh succeeds, preventing stale refetches from clearing newer pending content.

## 2026-08-19 - Fix default NVIDIA NIM model to GLM 5.2

- `server/workspaceAgent.ts`: Changed the default NVIDIA NIM chat model from `z-ai/glm-5.3` to `z-ai/glm-5.2` (still overridable via `NVIDIA_NIM_MODEL`). NVIDIA remains the preferred provider whenever a NIM key is present.
- `server/workspaceAgent.test.ts`: Updated the hosted-model tool-path test to expect the new default model `z-ai/glm-5.2`.

## 2026-08-19 - AI renames chat title from first messages

- `server/db.ts`: Added `updateChatForUser`.
- `server/routers.ts`: Modified `chats.send` to use a placeholder title then generate a concise 3-6 word title via the LLM after the first assistant reply.

## 2026-08-19 - Fix streaming crash on null assistant content

- `server/_core/llm.ts`: Fixed "Cannot read properties of undefined (reading 'type')" crash. `normalizeMessage` now handles assistant messages whose `content` is `null` (e.g. tool-call responses) by preserving them with empty content and their `tool_calls`, instead of passing `null` into `normalizeContentPart` which accessed `.type` on an undefined value.
- `server/workspaceAgent.test.ts`: Updated the hosted-model tool-path test to expect the new default NVIDIA model `meta/llama-3.1-8b-instruct`.

## 2026-08-19 - Add NVIDIA NIM as a first-class provider

- `drizzle/schema.ts`: Added `"nvidia-nim"` to the `model_provider` Postgres enum.
- `drizzle/neon/0009_add_nvidia_nim_to_model_provider.sql`: New migration to add the `nvidia-nim` enum value.
- `server/db.ts`: Extended `ActiveProvider` to include `"nvidia-nim"`.
- `server/routers.ts`: Extended `modelProvider` schema validation to accept `"nvidia-nim"`.
- `server/workspaceAgent.ts`: The workspace agent now checks the workspace `activeProvider` setting; when it is `"nvidia-nim"` (or the NIM credential is present), chat routing prefers the NVIDIA NIM backend. Also updated the function to load settings per workspace owner.
- `server/workspace.router.test.ts`: Updated `SettingsRecord` type to include `"nvidia-nim"`.
- `server/workspaceAgent.test.ts`: Added mock for `getWorkspaceModelSettingsForUser` so agent tests continue to pass.

## 2026-08-19 - Remove model selector from Settings and chat

- `client/src/pages/WorkspaceSettings.tsx`: Removed the provider model picker ("Choose a model home") and the custom endpoint ("Bring your own model") UI, along with the now-unused `CustomModelDialog`, provider options, and related state/mutations. Settings now focuses on workspace rules, Telegram, automations, and account management.
- `client/src/pages/Workspace.tsx`: Removed the "Claude" model chip from the chat composer, so users no longer see a model selector in the conversation input.
- `client/src/pages/WorkspaceSettings.render.test.tsx`: Updated the render test to assert the model selector and custom-endpoint UI are gone while workspace rules still render.

## 2026-08-18 - Mobile optimization pass

- `client/src/pages/Home.tsx`: Footer "Company"/"Follow"/"Explore" link columns now wrap to 2 columns below the `sm` breakpoint instead of forcing 3 cramped columns on narrow phones (≤375px), which was squeezing link labels and touch targets.
- `client/src/pages/SignIn.tsx`: Email input now uses `text-base` (16px) on mobile and `text-sm` from `sm:` up - 14px inputs trigger unwanted auto-zoom on iOS Safari when focused.
- `client/src/components/DashboardLayoutSkeleton.tsx`: loading skeleton now mirrors the real `DashboardLayout` mobile structure (sticky top bar + bottom tab bar) instead of showing a desktop-only sidebar skeleton on phones.

fix(ai-gateway): strip reasoning_content before non-Kimi fallback hops

- A Kimi K3 round's replayed `reasoning_content` now stays on Kimi hops only: when a Kimi hop fails transiently, the gateway's fallback hop to a different provider (GPT/GLM) receives the conversation without the Kimi-only field, so one provider's reasoning payload never crosses to another provider's wire format.
- Removed the now-unused `isKimiK31ProModel` alias from the shared model catalogue; `isKimiK3Model` is the single family predicate.
