# The Office

A local, isometric AI office. Multiple agents work in a shared space —
[Ollama](https://ollama.com) by default, with optional per-role routing to any
OpenAI-compatible cloud model (and failover chains between them).

The design principle: the **agent engine** and the **office visualisation** are
fully decoupled. Agents only emit typed events (`agent_state`, `tool_call`,
`agent_message`, `approval_request`, …); the UI interprets them as little people
walking to desks, typing, talking and waiting for your approval.

## Status

An Ollama-first office with persistent memory, a goal queue, a policy-based
permission broker and git-backed goal isolation.

**Flow**: the office starts with **only the manager** (Carol) at her desk. On a
goal she staffs up — `hire_team({template})` for a whole crew or
`hire_agent({id, role, focus})` for a one-off. Hires walk in, take a free desk,
do the work; while working they can `ask_manager({question})` if stuck (the
manager answers; questions serialise). With `OFFICE_CHECK_INS=1` the manager
also does a short check-in after each task (off by default — it costs a manager
run). When the goal is done everyone leaves and the office is back to just
Carol. `OFFICE_SEED_TEAM=1` keeps a fixed Bob+Alice instead; `OFFICE_KEEP_HIRES=1`
keeps hires around.

**Roles & pipeline** (`src/agents/roles.ts`) — consolidated, artifact-first, tuned
for one-at-a-time local execution:

| role | produces |
|------|----------|
| **analyst** | `SPEC.md` — features + acceptance criteria + scope |
| **designer** | `DESIGN.md` — screen flows / game design a dev can build from |
| **developer** | the code (builds to SPEC + DESIGN) |
| **qa** | `REVIEW.md` + the review-loop verdict, checked against the SPEC |
| **writer** | `README.md` / usage docs |
| **devops** / **researcher** | build & packaging / topic notes — hired on demand |

Pipeline: analyst → designer → developer (`reviewedBy: qa`) → writer. Templates
give the minimum crew: `software`→ dev+qa · `web` / `mobile` / `game`→ analyst +
designer + dev + qa · `docs`→ writer · `design`→ designer+writer · `research`→
researcher+writer. Hiring is capped at `OFFICE_MAX_HIRES` (5) and by the six hire desks in the floor plan: with no free desk the hire fails ("no free desk") instead of two agents sharing one.

**Goal queue** — `Office.submitGoal()` queues goals and runs them one at a time
(`plan → execute tasks → review`); nothing is dropped when the office is busy.

**Kanban board** — assignment is a board, not a conversation. `assign_task` pins a
card (`board` event, `post`); the queue runs one worker at a time, so the assigned
worker walks up, takes the card (`claim`), does the work, and moves it to done
(`done`); the manager glances at the board on each check-in (`check`). Idle workers
just wander. The board on the bottom wall shows TO&nbsp;DO / DOING / DONE with a
card per task, striped in the assignee's colour. Tasks carry a `priority`
(`low`/`normal`/`high`) and a `dependsOn` list of earlier task titles — the goal
runs the highest-priority task whose dependencies are all `done` first (a missing
or circular dependency is run anyway, with a warning, so a goal never stalls).

**Plan approval** (opt-in) — with `OFFICE_PLAN_APPROVAL=ask` (or the *confirm
plan* checkbox on a single goal), the office pauses after planning and emits a
`plan_review` with the task list; execution waits until you **approve** or
**reject with feedback** in the Plan review panel. A rejection re-plans with your
note, up to `OFFICE_PLAN_APPROVAL_MAX_ROUNDS` (then it proceeds with the last
plan). Fail-safe is "carry on": an unanswered review auto-proceeds after
`OFFICE_PLAN_APPROVAL_TIMEOUT`, so unattended runs never hang. Default off —
nothing changes.

**Review loop** — the manager can set `reviewedBy` on a task; after the worker
delivers, that teammate opens the files, checks against the task *and* the goal,
and calls `submit_review`. The verdict is binary: *any* problem — a bug, a
missing requirement, drift from the SPEC — means `request_changes`, with
`feedback` as a numbered "what — where" list (no code, no fixes); `approve` means
zero problems. Non-blocking nice-to-haves go in `suggestions` and are logged, not
sent back. Changes re-run the worker with the feedback appended, up to
`OFFICE_MAX_REVISIONS` cycles; a reviewer that errors or never responds counts as
approve.

**Iterating developer** — every write-capable worker gets `edit_file` (targeted
search/replace, confined like `write_file`, refuses without writing if the match
count is wrong); `developer` / `qa` / `devops` additionally get `run_tests` when
`OFFICE_ALLOW_SHELL=1` (runs the fixed `OFFICE_TEST_CMD` in the workspace, hands
back pass/fail output so the model can fix and re-run) and a larger tool-loop
budget (`RoleDef.maxTurns`) so a write → test → fix cycle fits in one task.

**Task retry** — if a worker's turn *throws* (ran out of turns, provider error),
the task re-runs up to `OFFICE_TASK_RETRIES` times with a "DIAGNOSE the root
cause, don't repeat the failed approach" prompt carrying the error. The same
error twice — or a clearly permanent one (auth, quota, disk full) — stops
immediately instead of burning attempts.

**Deterministic gates** — before that review, cheap checks that need no LLM turn
run on whatever the task just wrote; a failure is rework, and past
`OFFICE_MAX_REVISIONS` it fails the task (so broken output can't merge):

- **Smoke gate** (`orchestrator/smoke.ts`) — every `*.html` is loaded in a
  throwaway `node:vm` DOM shim (no browser dependency). A page whose JavaScript
  throws on load — syntax error, a `ReferenceError`, `.style` on a `null`
  element, a missing local `<script src>`, or a throw during `onload` / the
  first few timer + rAF ticks — comes back with the concrete errors. It also
  warns when a keyboard game wired no key listener. `OFFICE_SMOKE=0` disables it.
- **Lint gate** (`orchestrator/lint.ts`) — every `.js` / `.mjs` / `.cjs` is
  syntax-checked with `node --check` (parse only, nothing runs), every `.json`
  with `JSON.parse`, and every `.py` with `python3 -m py_compile` (skipped if
  `python3` is absent). A file that doesn't parse comes back with the
  `SyntaxError`. ESM in a `.js` is not flagged (module mode is unknowable here).
  `OFFICE_LINT=0` disables it.
- **No-op gate** — a task by any catalogue role that can write (all but the
  manager) that created or changed no file comes back as rework, and fails past
  `OFFICE_MAX_REVISIONS`: a model that only describes the work doesn't ship an
  empty change. `OFFICE_NOOP_GATE=0` disables it.
- **Test gate** (`orchestrator/testgate.ts`, opt-in via `OFFICE_ALLOW_SHELL=1`) —
  any project the task produced that has a real `test` script gets
  `OFFICE_TEST_CMD` run in it; a red result is rework with the output.
  `OFFICE_TEST_GATE=0` disables it.

**Plan check** (`orchestrator/planlint.ts`) — right after planning, a
deterministic pass warns (never blocks) about assignments to non-team members,
duplicate task titles, `dependsOn` that names no task, and a build-shaped goal
with no developer task.

**Pre-loaded context** — the worker and reviewer prompts already carry the
project's file tree, the text of any `SPEC.md` / `DESIGN.md`, and (for review)
`git diff --stat`, so a turn isn't spent calling `read_file`. The manager
scaffolds with `create_project({ name, kind })` — one call that fixes the folder
slug and drops a minimal skeleton (`canvas-game` wires a canvas + game loop +
keydown; `node-lib` a `package.json` + `node --test` file; etc.), never
overwriting an existing file.

**Permission broker** (`orchestrator/permissions.ts` + `rules.ts`) — every risky
tool call is checked against ordered rules: read-only shell commands run
immediately, a hard-block list is refused outright, everything else asks a human.
Approvals can be granted for the rest of the session ("allow this…" checkbox).

**Path confinement** — write tools enforce each agent's `writeRoots`; escapes and
out-of-root paths are refused before any I/O.

**Git-backed goals** (`orchestrator/vcs.ts`) — `workspace/` is its own git repo
(separate from this project's). Each goal runs in an isolated worktree on a
`goal/<slug>` branch; tasks commit as they finish; a passing goal is `--no-ff`
merged into `main` and the worktree removed. Failed goals are abandoned (branch
kept for inspection). The Goals panel shows the merge commit and an **undo**
button (`git revert -m 1`). Absent git → the office runs unchanged on `workspace/`
directly.

**Memory** (`node:sqlite` + `nomic-embed-text`): a shared blackboard of facts,
decisions and distilled *insights* plus per-task notes, in
`workspace/.office/memory.db`. Injected into the manager's plan (insights first);
each worker gets a `recall` for its task. Survives restarts; degrades to "most
recent" if the embed model is missing.

`recall` ranks by a blend, not raw cosine:
`wᶜ·similarity + wʳ·recency + wⁱ·importance` (`OFFICE_RECALL_WEIGHTS`,
`OFFICE_MEMORY_HALFLIFE` days). `remember` takes an optional `importance` (0–1;
sensible default per kind). A new memory that is ≥ `OFFICE_MEMORY_DEDUP` Jaccard-
similar to a recent one of the same kind is *reinforced* (importance bump), not
duplicated — the table stops growing on repeats. Every `OFFICE_REFLECT_EVERY`
goals the manager distils the recent unconsolidated notes into 1–3 durable
`insight` rows and the source notes are de-weighted (`0` disables; costs one
manager call).

**Usage accounting** — every provider reports token counts (`prompt_eval_count` /
`eval_count` for Ollama, `usage` for OpenAI-compatible), which `Agent` sums per
task and emits as a `usage` event (tokens · seconds · turns). `Office` aggregates
these per goal and folds a total (and, with `OFFICE_PRICING`, a $ estimate — cloud
only) into the terminal `goal_update`. Shown in the **Usage** panel with a running
session total.

**Audit log** (`orchestrator/audit.ts`) — a curated slice of the event stream
(goal lifecycle, task done/failed, hires, reviews, approval decisions, cooldowns,
skill use, per-task usage) written append-only to `workspace/.office/audit.db`
(SQLite). Read it back as JSON at `GET /audit?kind=goal&limit=50`. Separate from
the live Activity panel (ephemeral) and the semantic memory. `OFFICE_AUDIT=0` off.

**Isometric toon office** (`public/render*.js`) — the office seen from an
isometric angle, drawn on a plain Canvas 2D, no engine and no dependencies. The
renderer is a handful of plain scripts sharing `window.OfficeRender`
(`render.world.js` floor plan + pathfinding, `render.sprites.js` colours and
per-agent palettes, `render.labels.js` name plates / bubbles, `render.agents.js`
movement, `render.input.js` camera + the clickable-scene registry, `render.fx.js`
particles, `render.iso.js` the scene). Agents keep walking on the top-down grid
and are projected 2:1 onto the screen. The look is toon: flat colours with one solid ink
outline, drawn straight onto the canvas at screen resolution. Furniture is built from
procedural solids (a lit top and two shaded sides), the floor from diamonds, and the
people too are drawn in code (body, arms, head and hair in the agent's palette; they
face four ways, walk, sit and type), and so are the pet and the pictures on the
wall. There are no image assets.
Everything clickable — characters, the whiteboard — is a **hotspot**: the
highest priority under the pointer gets the click, the hand cursor and the
tooltip, and `renderer.hotspot({ name, priority, hit, click })` makes anything
else clickable in one call. The view supports **wheel-zoom (1–3.5×), drag to
pan, click an agent to follow, double-click to reset**. The frame loop is
demand-driven: asleep when the scene is at rest, ~30 fps while agents stroll or a
badge / bubble is up, 60 fps only while the camera moves, and ~8 fps while someone
works and nothing else moves (screens scroll, the coffee steams). The pure parts
(projection, pathfinding, label fitting, hotspots, movement, particles) run in
Node and are unit-tested. Depth is a painter's sort by tile, with two rules for what a
single key gets wrong: the north / west walls and everything hanging on them (board,
windows, pictures, clock) are drawn in a pass of their own before the room, and a
multi-seat sofa is drawn one seat per depth slice.
Desks have monitors that scroll code while their owner is `working`; avatars
find their way around the furniture (a breadth-first route on the tile grid, then
smoothed into straight legs wherever a body's width clears everything solid, so
they cut across the room instead of zig-zagging), sit at their desk while busy, wander the room and
the break area when idle, walk to the **kanban board** to take a card and to move
it to done, and sit down around the meeting table for a real discussion (below).
They carry name / state / progress / speech bubbles, a pulsing badge that stays up
while they need you (`!` awaiting approval, `?` waiting on the manager), and a
✓ / ✗ flash when a task lands. A 🔇 toggle in the panel enables short WebAudio
chimes on goal done / failed / approval-needed (off by default, remembered in
`localStorage`). Side panels are unchanged.

**The floor plan is data** — the tile grid, the fixtures (desks, plants, water
cooler, break room, library, meeting table, kanban board, door), free `prop`
decorations and the role zones live in `public/office.layout.js` as one
declarative object, decoded by the renderer at load. Rearrange the office two
ways, the drawing / skin / auto-tiling code untouched either way:

- **Edit `office.layout.js` directly** — a documented schema, hand-editable.
- **Edit `office.tiled.json` in [Tiled](https://www.mapeditor.org/)** — a
  `structure` tile layer (paint walls / carpet / doors) + an object layer
  (desks, zones…). `pnpm run map` regenerates `office.layout.js` from it;
  `pnpm run map init` (re)creates the Tiled file + its palette from the layout.

`{ "type": "prop", "sprite": …, "col", "row", "w"?, "h"?, "solid"? }` drops a
prop the renderer draws (`fridge`, `counter`, `beanbag`, `sofa` (each tile a seat idle agents use), `cabinet`, `cactus`,
`large_plant`, `bin`, `coffee`, `island` (a kitchen island, `w` tiles wide), `coffee_table`, `floor_lamp`, `rug` (`w`×`h`, drawn under everything), `coat_rack`, `printer`, and on the north wall `clock`, `small_painting`,
`small_painting_2`; the paintings also hang on the west wall at `col` 0, `h` rows tall) or any image under `public/` into the room; `solid` blocks
pathfinding.

Either way, `public/office.validate.js` sanity-checks the plan (warnings only):
missing / stray desk ids, a seat or fixture on a wall, a desk walled off from the
door (BFS, honouring solid props), a wrong-length row, two things on one tile,
a prop off the grid. It runs in the browser console on load and in
`pnpm run map`. Desk ids (`desk_dev`, `hire_1`…) are a
contract with the engine (`agent_registered.desk`).

**Pluggable LLM providers** (`llm/`) — agents talk to a `Provider` interface, not
Ollama directly. `OllamaProvider` (native `/api/chat`) is the default for every
role; `CloudProvider` speaks the **OpenAI-compatible `/chat/completions`** wire
format — the de-facto standard for OpenAI, Groq, Gemini's compat endpoint,
OpenRouter (incl. Claude), LM Studio, vLLM, llama.cpp ("cloud" names the
protocol, not the vendor). Each role carries a `tier` (`heavy` for planning /
code / review, `light` for spec / design / prose) mapped to a local model by
`OFFICE_MODEL_HEAVY` / `OFFICE_MODEL_LIGHT` — e.g. `qwen3:14b` + `qwen3:4b` on an
18 GB box, both staying resident so no reload between roles. `OFFICE_MODEL_<ROLE>`
overrides one role. Any of these can name a `cloud:` model
(`OFFICE_MODEL_DEVELOPER=cloud:gpt-4o-mini`) to route just that role through the
cloud API (`OFFICE_CLOUD_BASE_URL` + `OFFICE_CLOUD_API_KEY`) while the rest stay
local; `OFFICE_MANAGER_PROVIDER=cloud` is the older manager-only switch.
Providers are cached per model string, so roles on the same model share one.
Unset = every role on `OFFICE_MODEL`. Embeddings stay local.

**Cloud profiles: a big manager, smaller workers** — `OFFICE_PROFILE=anthropic`
or `openai` fills three tiers in one line: `top` runs the manager (plans,
delegates, verifies), `heavy` / `light` the workers.

| profile | top (manager) | heavy | light | key |
|---|---|---|---|---|
| `anthropic` | `claude-opus-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` | `OFFICE_ANTHROPIC_API_KEY` (or `ANTHROPIC_API_KEY`) |
| `openai` | `gpt-5.6-sol` | `gpt-5.6-terra` | `gpt-5.6-luna` | `OFFICE_OPENAI_API_KEY` (or `OPENAI_API_KEY`) |
| `claude-code` | `opus` | `sonnet` | `haiku` | none — your Claude Pro / Max login in Claude Code |

Model specs take a route prefix — `anthropic:<id>` (native Messages API:
prompt caching, adaptive thinking echoed back across turns, server-side refusal
fallback on Opus / Sonnet), `openai:<id>` (no temperature sent — reasoning
models reject it), `cloud:<id>` (any OpenAI-compatible endpoint), or none (local
Ollama) — and an optional `@effort` suffix (`anthropic:claude-opus-5-5@high`,
`openai:gpt-5.6-terra@low`). `OFFICE_MODEL_TOP` / `_HEAVY` / `_LIGHT` override a
profile's tier, so mixing works too (`OFFICE_PROFILE=anthropic
OFFICE_MODEL_LIGHT=qwen3:4b` keeps the cheap work local). Every tier is resolved
at boot: a missing key stops the office before the first goal.

**Local models in practice** — on an 18 GB Apple Silicon machine, `qwen3:8b` does the
workers' turns well but plans poorly as the manager (tasks for roles it never hired,
dependencies on tasks that don't exist) and can loop on a vague rework. The setup that
held up best keeps the planning and the reworks on Claude and the bulk on the laptop:

```bash
OFFICE_MODEL_TOP=claude-code:sonnet   # manager: plans + verifies, few tokens
OFFICE_MODEL_HEAVY=qwen3:8b
OFFICE_MODEL_LIGHT=qwen3:8b
OFFICE_ESCALATE=top                   # a rework / retry goes to Sonnet
OFFICE_MANAGER_REVIEW=off             # optional: skip the final manager check
```

Ollama gets `num_ctx` 8192 (its 4096 default cut the start of agent prompts) and
`num_predict` 4096 per reply; both are env settings. Measure a change with `pnpm run
bench` rather than one run — single runs vary as much as most tweaks do.

The manager picks the worker model **per task** — `assign_task`'s `modelTier`
(`light` for specs / docs / simple edits, `heavy` for code and debugging); unset =
the role's usual tier. A rework or retry of a light task runs on heavy
(`OFFICE_ESCALATE=0` to disable; `OFFICE_ESCALATE=top` sends every rework / retry to
the top tier instead — e.g. local workers with the manager on Claude). A role pinned with `OFFICE_MODEL_<ROLE>` keeps
its model. The UI shows the tier on each task and re-tints the avatar on a switch.

**Claude Code runtime (`claude-code:`)** — runs agents on a Claude subscription
instead of API credit. Each task is one `claude -p` process in the goal's
worktree with **no built-in tools, user settings or other MCP servers**
(`--tools "" --restricted --strict-mcp-config`); the agent's own office tools are
served to it by an MCP bridge at `/mcp/<token>` (loopback only, one token per
run), so writes stay confined to `writeRoots`, `run_shell` still asks for
approval, and every call shows up in the UI as usual. Its stream-json output
becomes the same `agent_turn` events (reasoning, text, tokens), and its
rate-limit reports become a `quota` event: the 5-hour / 7-day subscription
windows appear as bars in the top strip. No $ is shown — it's included in the
plan. `ANTHROPIC_API_KEY` is stripped from the child's env so it never bills an
API key. The CLI is found via `OFFICE_CLAUDE_BIN`, then `PATH`, then the binary
bundled with the VS Code / Cursor extension; log in once by running `claude`.
Can't sit in a `|` failover chain. Personal use only: sharing the office so
others run it on *your* login isn't allowed — they need their own API key.

**Manager verification** (`OFFICE_MANAGER_REVIEW`, default `all` with a cloud
profile, `off` locally) — on its own top-tier model, the manager gets read-only
file tools + `submit_review` and:
- `tasks`: checks every finished task after the deterministic gates and any peer
  review; `request_changes` sends it back to the worker (bounded by
  `OFFICE_MAX_REVISIONS`). Replaces the one-line check-in.
- `final`: an acceptance review of the whole goal before it merges. A rejection
  makes the manager assign targeted fix-up tasks (up to
  `OFFICE_FINAL_REVIEW_ROUNDS`, default 1); still rejected after that, the goal
  fails and its branch is kept unmerged.
- `all`: both. A manager that errors or never submits counts as approve.

**Team & timeline** — the side panel opens with a **Team** block: one row
per agent, in the colour of its character — state, role, model, what the run
is about ("working on “Build index.html”", "reviewing designer's work", "final
acceptance check"), the current action in plain words ("→ writing
index.html", "💭 the DESIGN asks for…"), elapsed time and tokens. Click a row
for the full agent card. Below, the **Timeline** keeps only what matters —
goals, tasks started / finished / failed (with the reason), reviews and why
work was sent back, questions to the manager, hires, approvals, warnings,
recaps — each with a timestamp; file reads / writes, tool results, token
counts and engine logs stay behind the **details** toggle. Approvals only
appear when something is pending; Usage and Memory start folded.

**Task board** — click the whiteboard in the office (or **open ⤢** on the
Task board block) for a kanban view of a goal — To do / In progress / Done /
Failed, one tab per goal. Each card shows who has it (in their colour), the
model tier, how long it has run, and where it stands in words: what it waits
for, the agent's current action, "in review by qa", "rework 1 — sent back by
layout" with the reviewer's reason, or the result / error. It updates live;
click a card for the agent's card.

**Agent card** — click a character to open its card: the model it is running
on right now (it changes when the manager picks another tier), its state and
current task, what it has spent since the office opened (tokens and an estimated
$, cache reads at the cached rate), the last task's cost and time, and a live
feed of its reasoning, messages and tool calls. Click again or press Esc to
close. Every model turn emits an `agent_turn` event that carries this data.
Reasoning shows when the model exposes it: Claude sends a readable summary
(`OFFICE_THINKING_DISPLAY=omitted` to turn it off; billed the same either way),
Ollama sends it with `OFFICE_THINK=1`, and OpenAI-compatible servers send it
when they return `reasoning_content`. OpenAI's own Chat Completions doesn't
return reasoning, so the card shows those models' messages and actions only.
Prices for the profile models are built in (`llm/pricing.ts`); `OFFICE_PRICING`
overrides them or adds others (`{"model": {"in": 3, "out": 15, "cached": 0.3}}`,
$ per 1M tokens).

**Layout gate** (`orchestrator/layout.ts`) — after each task, every HTML page
it changed is opened in **headless Chrome** at `OFFICE_LAYOUT_WIDTHS`
(360 / 768 / 1440px by default) and sent back for rework on: horizontal scroll
(measured against the device width — a phone zooms out to hide it), script
errors, controls cut off the screen, controls stacked on top of each other.
It catches what reading code can't — a CSS rule silently overridden by a later
one, a header too short for its button — in ~3s. Pages run in Chrome's
sandboxed renderer with all network requests blocked and a throwaway profile.
On when Chrome is found (`OFFICE_CHROME` to point at one, `OFFICE_LAYOUT=0` to
turn it off); reviewers are told which automatic checks the work already
passed, so they don't hold it back over rendering they can't see.

**Verifiable specs** — the analyst / designer write only acceptance criteria
the office can check (by reading the files or via the automatic checks), never
Lighthouse scores, load times, real devices or specific browsers; QA and the
manager treat anything unverifiable as a suggestion, not a reason to reject.
An unverifiable criterion used to loop a goal through rework it could never
pass.

**Review styles + A/B** — `OFFICE_REVIEW_STYLE=peer` (default) has each task
checked by the reviewer the manager names (usually QA). `senior` drafts
routine work on the light tier and has a **senior of the same role** — a fresh
context on the heavy tier, with a craft-review prompt — review it before QA
checks the SPEC; the manager's explicit `modelTier` still wins, QA's own
reports are exempt. Which is cheaper for the same result is an empirical
question, so measure it:

```bash
pnpm run ab -- --goal "Crea una landing page semplice per …" --runs 2 --max-quota 30
```

It runs the goal with each style, alternating, in throwaway workspaces
(approvals auto-denied), stops early past the quota budget or a per-run
time / token cap, and prints + saves (`<workspace>/.office/ab/`) a table:
success, median time and tokens, 5h quota spent, reworks, gate failures. Every
recap also records the settings it ran with.

**Benchmark** — the same runner over a fixed suite (`scripts/bench-suite.json`:
a one-button page, a validated form, a Node module with tests, a README), with
any env variants side by side:

```bash
pnpm run bench                                             # every goal, as .env configures
pnpm run bench -- --variant base --variant esc:OFFICE_ESCALATE=top --runs 3
pnpm run bench -- --only hello,signup --runs 1
```

Each suite goal carries output checks (files that must exist and text they must
contain); a run counts as **verified** only when the goal finished *and* the merged
workspace passes them — "done" alone also counts a model that wrote nothing. The
table gives done / verified per goal × variant plus an `all` row per variant.

**Token savings by default** — no per-task manager check-in (it was a whole
top-model run for one log line; `OFFICE_CHECK_INS=1` brings it back); the
end-of-goal status report is built from the task results, not written by the
manager (`OFFICE_STATUS_REPORT=llm`); peer reviews run on the light tier, since
the smoke / lint / layout gates cover the mechanics (`OFFICE_REVIEW_TIER=heavy`);
a "verify / QA" task by the teammate who already reviews that work is marked
covered instead of run twice; and a rework asks for targeted `edit_file` fixes
of only the flagged problems instead of rewriting files. On the same simple
landing-page goal: 10 → 5 agent runs, 162k → 110k tokens in, 12k → 8.6k out,
2m07s → 1m08s (one run each — a direction, not a benchmark).

**Requests to you** (`request_feature`) — every agent (the manager included) can leave
a note for you: a tool it lacks, an access or a fact only you have, a change to how the
work is done (`kind: tool | access | info | process`, a title and a reason). It is
**text only**: nothing is installed, enabled or run because an agent asked, and the
agent carries on without waiting. The **Requests** block of the side panel lists them —
the same ask from two agents is one request with both names, an agent has at most
`OFFICE_MAX_REQUESTS` open, and a stuck model cannot flood you — and you *accept*,
*decline* (with an optional reply) or mark an accepted one *done*. The outcome is
written to the asking agents' memory as a decision, so they find it when they recall.
Requests are kept in `workspace/.office/requests.json` (they survive a restart) and
in the audit log. Model text is shown as text, never as HTML.

**Command line** (`pnpm office <command>`, `src/cli/`) — the same office, driven from
a terminal instead of the page (and by scripts, or by an AI assistant testing it on a
real server). It is a plain client of the WebSocket the UI uses, plus a background
start / stop:

```bash
pnpm office up --profile local        # start the server in the background (a throwaway workspace)
pnpm office goal "Create projects/landing/index.html …" --timeout 20   # follow it to the end
pnpm office pending                   # what waits for you: approvals, plans, agents' requests
pnpm office request <id> accept "ok, next week"
pnpm office watch                     # stream events;  pnpm office logs · status · down
```

`goal` prints one line per event on stderr and a summary (status, tasks, reviews,
meetings, tokens, open requests) on stdout — `--json` for a machine-readable one — and
exits 0 done · 1 failed · 2 timed out. Approvals are **denied** unless you pass
`--allow-approvals`; a plan waiting for review is left for a human unless `--approve-plan`.
`up` reads `.env` like `pnpm start` (so `OFFICE_PROFILE=claude-code` there means your
subscription) and prints which models will work; `--profile local` runs on Ollama. It
refuses to start a second server, picks a free port (4317 upward), and `down` only
signals a pid that still is its own server (checked against the process command line).
State lives in `.office-cli/` (git-ignored); the web UI can be open on the same server.

**Project recap** — when a goal ends (done or failed) the office emits a
`goal_recap` and the UI opens a summary: duration, how many agents and models
worked on it, runs and model turns, tokens (in / out / from cache), the
estimated cost (or "subscription" for Claude Code runs, with the 5h / 7d quota
before → after), tasks done and reviews sent back, then per-agent, per-model
and per-task tables. The goal keeps a **recap** button to reopen it, and a
Markdown copy is saved to `<workspace>/.office/recaps/<date>-<goal>.md`.

Memory embeddings stay on local Ollama (`nomic-embed-text`) in every profile;
without Ollama, recall degrades to "most recent".

**Failover chains** — any model value can be a `|`-separated chain,
`OFFICE_MODEL_DEVELOPER=cloud:gemini-2.5-flash|cloud:openai/gpt-oss-120b|qwen3:8b`.
The pool builds a `FailoverProvider` that stays on the first link until it hits a
quota / auth / 404-class error (after that link's own retry/pacing gives up) or
crosses its `OFFICE_MODEL_BUDGET` token cap, then moves to the next — down to a
local model as the safety net. A genuine code error from the model still
propagates. The agent emits `agent_model` on a switch; the avatar re-tints from
the new model name and logs `nova → qwen3:8b (quota)`. Budgets reset on restart.

**MCP tools** (`mcp/`) — a minimal stdio Model Context Protocol client. Drop an
`mcp.config.json` (the Claude-Desktop `{ "mcpServers": { … } }` shape) and the
workers gain every tool those servers expose (web fetch, real GitHub, a database,
a bigger filesystem…), namespaced `server__tool`. Servers marked `"trust":
"allow"` run without prompting; otherwise each call goes through the permission
broker. A missing config is fine; a server that won't start is logged and
skipped. See `mcp.config.example.json`.

**Skills** (`skills/<name>/SKILL.md`, `src/skills/`) — short, versioned playbooks
for recurring situations: `canvas-game`, `single-file-webapp`, `web-ui`,
`write-spec`, `review-checklist`, `debug-methodically`, `git-hygiene`,
`mobile-app`. Three ways they reach an agent: baked into a role's brief
(`RoleDef.skills`), tagged on a task by the manager (`assign_task({skills:[…]})`),
or pulled on demand by the worker via `use_skill` — which walks the avatar to the
office **library**, shows the title, then back to the desk. `OFFICE_SKILLS_DIR`
takes one or more folders (`,`/`:` separated; later wins on a name clash), so a
curated community-skills folder can sit alongside the bundled ones. Absent =
feature off. Format matches Claude Code Agent Skills — trim long ones, and note
bundled `scripts/` aren't run here. See `skills/README.md`.

**Tests** (`node:test`, no LLM) — cover the deterministic core: permission broker
+ rules, path confinement, memory (weighted recall, dedup, reflection, fallback,
persistence), the git worktree lifecycle (incl. the "nested repo" regression),
the goal queue, priority + `dependsOn` scheduling, plan approval, the OpenAI
provider + failover chains, the MCP client (against a fake stdio server), the
approval timeout, LLM + task retry, usage accounting, the audit log, the
deterministic gates (smoke / lint / test-gate / plan-lint) and `create_project`
skeletons, role toolsets, dynamic hire/dismiss, and the review loop (changes →
rework → approve, capped), the renderer's pure modules and the benchmark's
checks. `pnpm test` — about 300 checks, a few seconds. End-to-end
runs against real Ollama (plan → hand-off → per-task commit → merge → cross-goal
recall, incl. the manager hiring a designer + QA mid-goal) have been exercised.

## Safety / isolation

**With the defaults (`OFFICE_ALLOW_SHELL` unset), nothing an agent does can
read, write or delete outside `workspace/`.** Every path in or out goes through
the checks below, each covered by `test/confinement.test.ts`.

- **File tools** (`read/write/append/edit/list_files`) are hard-confined to the
  goal's worktree inside `workspace/`: `..` and absolute paths are refused, and
  `realpath` checks both the parent directory **and the target itself**, so a
  symlink pointing outside (or a dangling one) can't be read or written through.
  Writes are further limited to each agent's `writeRoots` (`projects/`,
  `shared/`) and **never inside a `.git` directory** (a planted hook or
  `core.fsmonitor` would run code the next time someone uses git there). The
  manager can't write at all. There is no delete tool.
- **Smoke gate** — agent-written page scripts run in a `node:vm` shim, which is
  *not* a security boundary, so the check runs in a **child process under
  Node's permission model**: it may read only the office source and the
  project, can't write, spawn processes or load addons, and gets an empty
  environment (no API keys). The lint gate only parses (`node --check`,
  `py_compile`), it never executes.
- **Layout gate** — agent pages run in headless Chrome's sandboxed renderer
  (a real OS-level sandbox), with every network request blocked, a throwaway
  profile and no API keys in Chrome's environment. A page can't write files or
  send anything anywhere.
- **Claude Code runtime** — `claude -p` runs with no built-in tools
  (`--tools ""`), no user settings or MCP servers (`--restricted
  --strict-mcp-config`): its only tools are the office tools above, over the
  loopback MCP bridge. (The CLI itself keeps its own state under `~/.claude`.)
- **The UI server** listens on `127.0.0.1` only (`OFFICE_HOST` to change it —
  then anyone who reaches it can submit goals and approve commands) and refuses
  WebSocket connections from any other web origin, so a page open in your
  browser can't drive the office or read its feed.
- **git** stays inside `workspace/`'s own repo — separate from this project's.
- No outbound network unless you add an MCP fetch server. **MCP servers you add
  in `mcp.config.json` run with your permissions** — a filesystem server pointed
  outside `workspace/` widens what agents can reach.

**`OFFICE_ALLOW_SHELL=1` gives up that guarantee.** It enables:
- **`run_shell`** — `cwd`-scoped, **not jailed**. Destructive patterns
  (`rm -r…`, `sudo`, `curl … | sh`) are hard-blocked. Auto-run without asking:
  no-path commands (`pwd`, `date`, `echo` …), read-only git (`status`, `log`,
  `show`, `diff`, `rev-parse` — but not with `--no-index`, `--output`, `-C`,
  `-c` …) and file readers (`cat`, `grep`, `ls` …) when every path stays in the
  workspace, flags carry no attached value and there are no shell
  metacharacters. Everything else — `env`, `npm test`, `find` — needs your
  approval (auto-denied after `OFFICE_APPROVAL_TIMEOUT`). **An approved command
  runs with your full user permissions.**
- **`run_tests` / the test gate** — run `OFFICE_TEST_CMD` in the project: that
  executes agent-written code with your user permissions, unconfined.
Keep shell off unless you need it, and treat generated code as untrusted
before running it yourself.

**Resilience**: a task whose turn throws is re-run up to `OFFICE_TASK_RETRIES`
times with a diagnosis prompt; still failing, it fails its goal — the branch is
kept, not merged; an empty plan fails the goal. LLM calls retry transient
network / 5xx errors with backoff (`OFFICE_LLM_RETRIES`) and pace out 429s.

**Machine monitor** (`orchestrator/system.ts`) — a small overlay on the office
shows CPU, RAM (from `vm_stat`), swap (`sysctl vm.swapusage`), load average, this
process's RSS, and — from Ollama's `/api/ps` — which models are resident and how
big they are. Handy on a small box running two local models. Temperature needs a
helper (`osx-cpu-temp`); Apple Silicon needs `sudo powermetrics`, so it usually
shows as unavailable. On macOS the overlay also shows the **thermal state**
(`nominal` / `fair` / `serious` / `critical`, from `NSProcessInfo` via `osascript`, no
sudo) — the signal macOS itself throttles the CPU on.

**Load-adaptive pacing** — before each worker / review LLM turn, if the machine
is over `OFFICE_CPU_HIGH` / `OFFICE_MEM_HIGH` / `OFFICE_LOAD_HIGH`, or the macOS
thermal state is `serious` or `critical`, the office pauses (`cooldown` event → the idle workers head to the break room; the current
worker and the manager stay). It resumes once the metrics fall back below those
thresholds × `OFFICE_COOLDOWN_RESUME` (the thermal state back to `fair` or better), or after `OFFICE_COOLDOWN_MAX_MS` no
matter what — so the flow can never wedge. `OFFICE_LOAD_ADAPT=0` disables it.


## Requirements

- Node.js ≥ 22.9 (runs the TypeScript directly, no build step; `.env` auto-loaded)
- [pnpm](https://pnpm.io) (`corepack enable`, or `npm i -g pnpm`)
- Ollama running locally with:
  ```
  ollama pull qwen3:8b          # shared brain (native tool-calling)
  ollama pull nomic-embed-text  # for memory (recall embeddings)
  ```

## Run

```
pnpm install
cp .env.example .env   # optional — set models / ports / flags here
pnpm start             # → http://localhost:4317
pnpm test              # deterministic unit tests, no Ollama needed
pnpm typecheck
pnpm lint              # Biome — lint + format check
pnpm format            # Biome — apply formatting + safe fixes
```

`pnpm start` / `pnpm dev` load `.env` if present (`KEY=value` per line). You can
also pass vars inline (`OFFICE_MODEL_HEAVY=qwen3:14b pnpm start`) or `export` them.

Open <http://localhost:4317>. The office starts idle — just the manager at their
desk. Type in the command box to give it a goal (or set `OFFICE_AUTOTASK=1` for a
built-in demo goal on boot).

## Configuration (env vars)

| var | default | meaning |
|-----|---------|---------|
| `OFFICE_PORT` | `4317` | UI port |
| `OFFICE_HOST` | `127.0.0.1` | interface the UI listens on — anything else lets others on that network drive the office |
| `OFFICE_MODEL` | `qwen3:8b` | local model for any role without a tier / override |
| `OFFICE_PROFILE` | `local` | `anthropic` / `openai` — preset models for the three tiers (see *Cloud profiles*) and manager verification on |
| `OFFICE_MODEL_TOP` | *(= heavy tier)* | the manager's tier |
| `OFFICE_MODEL_HEAVY` / `_LIGHT` | *(= `OFFICE_MODEL`)* | model per worker tier — heavy = developer/qa/devops, light = analyst/designer/writer/researcher; the manager can pick either per task |
| `OFFICE_MODEL_<ROLE>` | — | pin one role, e.g. `OFFICE_MODEL_DEVELOPER=qwen3:14b`, or `cloud:<model>` for that role; a `\|`-separated value is a failover chain |
| `OFFICE_MODEL_BUDGET` | — | per-model token caps, `id=tokens,id=tokens` — a chain moves past a model once it crosses its cap (resets on restart) |
| `OFFICE_EMBED_MODEL` | `nomic-embed-text` | model for memory embeddings (always local) |
| `OFFICE_MANAGER_PROVIDER` | `local` | `cloud` to run the manager on the OpenAI-compatible cloud API |
| `OFFICE_MANAGER_MODEL` | *(= top tier)* | manager's model (local name, or the cloud model id) |
| `OFFICE_CLOUD_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible API endpoint for `OFFICE_MANAGER_PROVIDER=cloud` and any `cloud:` model (OpenAI, Groq, Gemini compat, OpenRouter…) |
| `OFFICE_CLOUD_API_KEY` | — | required for `OFFICE_MANAGER_PROVIDER=cloud` or any `cloud:` model |
| `OFFICE_ANTHROPIC_API_KEY` / `_BASE_URL` | `$ANTHROPIC_API_KEY` / `https://api.anthropic.com/v1` | for `anthropic:` models |
| `OFFICE_ANTHROPIC_FALLBACKS` | `1` | `0` to skip Anthropic's server-side refusal fallback on Opus / Sonnet |
| `OFFICE_OPENAI_API_KEY` / `_BASE_URL` | `$OPENAI_API_KEY` / `https://api.openai.com/v1` | for `openai:` models |
| `OFFICE_MAX_OUTPUT_TOKENS` | `16000` | max tokens per cloud reply |
| `OFFICE_CLAUDE_BIN` | *(auto-detect)* | Claude Code CLI for `claude-code:` models |
| `OFFICE_CLAUDE_TIMEOUT_MS` | `1800000` | hard timeout for one Claude Code task run |
| `OFFICE_LLM_TIMEOUT_MS` | `600000` | hard timeout for one HTTP model call (Ollama, cloud, Anthropic); a timeout is retried |
| `OFFICE_THINKING_DISPLAY` | `summarized` | Claude reasoning summaries for the agent card; `omitted` hides them |
| `OFFICE_LAYOUT` / `OFFICE_LAYOUT_WIDTHS` / `OFFICE_CHROME` | on / `360,768,1440` / *(auto)* | real-browser layout gate after each task (needs Chrome) |
| `OFFICE_REVIEW_STYLE` | `peer` | `senior`: light-tier drafts reviewed by a same-role senior on the heavy tier (compare with `pnpm run ab`) |
| `OFFICE_MANAGER_REVIEW` | `all` with a profile, else `off` | `tasks` / `final` / `all` / `off` — what the manager verifies |
| `OFFICE_FINAL_REVIEW_ROUNDS` | `1` | fix-up rounds after a rejected final review before the goal fails |
| `OFFICE_ESCALATE` | `1` | rework / retry of a light-tier task runs on the heavy tier; `top` = every rework / retry on the top tier; `0` = off |
| `OFFICE_THINK` | `0` | `1` to keep model thinking traces |
| `OFFICE_WORKSPACE` | `./workspace` | the "company" filesystem; agents are confined here |
| `OFFICE_MEMORY_DB` | `<workspace>/.office/memory.db` | SQLite memory file |
| `OFFICE_AUDIT` / `OFFICE_AUDIT_DB` | `1` / `<workspace>/.office/audit.db` | append-only audit log of state changes (`0` disables); read via `GET /audit` |
| `OFFICE_RECALL_K` | `4` | memories pulled into context per recall |
| `OFFICE_RECALL_WEIGHTS` | `0.6,0.2,0.2` | recall score weights: similarity, recency, importance |
| `OFFICE_MEMORY_HALFLIFE` | `14` | days for the recall recency weight to decay to e⁻¹ |
| `OFFICE_MEMORY_DEDUP` | `0.6` | Jaccard threshold to reinforce vs. store a new memory (`0` disables) |
| `OFFICE_REFLECT_EVERY` | `5` | distil notes into `insight` memories every N goals (`0` disables) |
| `OFFICE_MAX_ITERS` | `12` | max tool-loop turns per task (code roles override higher via `RoleDef.maxTurns`) |
| `OFFICE_ALLOW_SHELL` | `0` | `1` to give code roles `run_shell` and `run_tests` (see Safety) |
| `OFFICE_TEST_CMD` | `npm test` | command `run_tests` / the test gate run (fixed; agents can't change it) |
| `OFFICE_TEST_TIMEOUT_MS` | `120000` | hard timeout for one `run_tests` call |
| `OFFICE_TEST_GATE` | `1` when shell is on | `0` to skip auto-running a produced project's tests after a task |
| `OFFICE_APPROVAL_TIMEOUT` | `300` | seconds before an unanswered approval auto-denies (`0` = never) |
| `OFFICE_PLAN_APPROVAL` | `off` | `ask` to pause after planning for a human to approve the task list |
| `OFFICE_PLAN_APPROVAL_MAX_ROUNDS` | `2` | re-plans allowed on a rejected plan before it proceeds anyway |
| `OFFICE_PLAN_APPROVAL_TIMEOUT` | *(= `OFFICE_APPROVAL_TIMEOUT`)* | seconds before an unanswered plan review auto-*proceeds* (`0` = wait forever) |
| `OFFICE_LLM_RETRIES` | `3` | attempts per LLM call on transient 5xx / network errors |
| `OFFICE_RATE_LIMIT_MAX_WAIT_MS` | `120000` | on an API 429, wait the server's hinted delay and continue, up to this total per call (`0` = fail fast) |
| `OFFICE_PRICING` | — | path to a JSON `{ "model-id": { "in": 3.0, "out": 15.0 } }` ($/1M tokens) — adds a $ column to the Usage panel; local models cost 0 |
| `OFFICE_SEED_TEAM` | `0` | `1` to start with a fixed Bob + Alice, not just the manager |
| `OFFICE_AUTOTASK` | `0` | `1` to submit a built-in demo goal ~1.5s after boot (default: start idle) |
| `OFFICE_MAX_REQUESTS` | `5` | open `request_feature` notes one agent may have at once; `0` removes the tool |
| `OFFICE_MAX_HIRES` | `5` | most specialists the manager may hire at once (never more than the 6 hire desks) |
| `OFFICE_KEEP_HIRES` | `0` | `1` to keep hires after their goal (default: they leave) |
| `OFFICE_CHECK_INS` | `0` | `1` for the manager's one-line check-in after each task (a whole manager run per task) |
| `OFFICE_STATUS_REPORT` | `plain` | `llm` to have the manager write the end-of-goal report (default: built from the results, no model call) |
| `OFFICE_REVIEW_TIER` | `light` | model tier for peer reviews (QA); `heavy` for the reviewer's own tier |
| `OFFICE_MAX_REVISIONS` | `2` | max rework cycles a reviewer / a deterministic gate can trigger |
| `OFFICE_TASK_RETRIES` | `1` | re-run a worker turn that threw, with a "diagnose the root cause" prompt (`0` = off) |
| `OFFICE_SMOKE` | `1` | `0` to skip loading produced HTML in a headless shim before review |
| `OFFICE_LINT` | `1` | `0` to skip syntax-checking produced `.js` / `.json` / `.py` before review |
| `OFFICE_NOOP_GATE` | `1` | `0` to stop sending back tasks that changed no file |
| `OFFICE_SYSTEM_POLL_MS` | `4000` | machine-stats sample interval; `0` disables the monitor |
| `OFFICE_LOAD_ADAPT` | `1` | `0` to disable pausing between turns under load |
| `OFFICE_CPU_HIGH` / `OFFICE_MEM_HIGH` | `90` / `96` | % thresholds that trigger a cooldown |
| `OFFICE_LOAD_HIGH` | `1.5` | load1 ÷ cores threshold |
| `OFFICE_COOLDOWN_RESUME` | `0.9` | resume once metrics drop below `high × this` |
| `OFFICE_COOLDOWN_MAX_MS` | `90000` | hard cap on a single cooldown wait |
| `OFFICE_OLLAMA_NUM_CTX` | `8192` | Ollama context window per call; Ollama's 4096 default truncates agent prompts. `0` = Ollama's default |
| `OFFICE_OLLAMA_NUM_PREDICT` | `4096` | cap on one Ollama reply; a reply that hits it fails the turn (retried with a diagnosis). `0` = no cap |
| `OFFICE_OLLAMA_KEEP_ALIVE` | *(Ollama default)* | e.g. `0` to unload each model after use (two big models on a small box) |
| `OFFICE_GIT` | `auto` | `off` to disable the workspace git repo / worktrees |
| `OFFICE_KEEP_FAILED_BRANCHES` | `1` | `0` to delete the branch of a failed goal |
| `OFFICE_MCP_CONFIG` | `./mcp.config.json` | MCP server config file (optional) |
| `OFFICE_SKILLS_DIR` | `./skills` | folder(s) of `<name>/SKILL.md` playbooks, `,`/`:` separated (optional) |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama server |

## Layout

```
src/
  config.ts               env-driven config
  shared/events.ts        the engine ⇄ UI event contract
  llm/provider.ts         provider-neutral chat interface + message shapes
  llm/ollama.ts           OllamaProvider (native /api/chat) + embeddings
  llm/cloud.ts            CloudProvider (any OpenAI-compatible /chat/completions API)
  llm/anthropic.ts        AnthropicProvider (native Messages API)
  llm/claudecode.ts       ClaudeCodeProvider (`claude -p` on a subscription)
  orchestrator/layout.ts  layout gate: pages in headless Chrome at 3 widths
  mcp/bridge.ts           serves an agent's office tools to Claude Code over MCP
  llm/failover.ts         FailoverProvider: model chain, quota/budget switchover
  llm/index.ts            provider pool + withRetry: which model each role uses
  mcp/client.ts           minimal stdio JSON-RPC MCP client
  mcp/tools.ts            bridge MCP tools -> office Tool
  mcp/index.ts            loadMcpServers(): read config, start, bridge
  tools/filesystem.ts        list/read/write/append/edit (writeRoots) + run_shell + run_tests
  tools/assign.ts            the manager's assign_task tool (pins a kanban card)
  tools/hiring.ts            hire_agent / hire_team / dismiss_agent tools
  tools/review.ts            submit_review tool (used during a review turn)
  tools/ask.ts               ask_manager tool (worker → manager question)
  tools/skill.ts             use_skill tool (loads a playbook)
  tools/scaffold.ts          create_project — deterministic project skeletons
  skills/index.ts            SKILL.md registry (front-matter + on-demand bodies)
  tools/memory.ts            remember / recall tools
  tools/toolsets.ts          role -> concrete tool bundle
  agents/agent.ts            the think/act/observe loop
  agents/roles.ts            the role catalogue (prompt + toolset + writeRoots)
  agents/teams.ts            project-type team templates for hire_team
  agents/prompts.ts          system + per-turn prompts
  orchestrator/bus.ts        event bus
  orchestrator/permissions.ts policy-based approval broker
  orchestrator/rules.ts      default shell rules + hard-block list
  orchestrator/office.ts     goal queue → plan → execute → review → merge
  orchestrator/memory.ts     SQLite blackboard, weighted recall, dedup, reflection
  orchestrator/audit.ts      append-only SQLite audit log (GET /audit)
  orchestrator/vcs.ts        workspace git repo + per-goal worktrees
  orchestrator/smoke.ts      headless "does the page load" check (no browser dep)
  orchestrator/lint.ts       "does it parse" check for produced .js / .json / .py
  orchestrator/testgate.ts   auto-run a produced project's own tests (opt-in)
  orchestrator/planlint.ts   deterministic warnings on a fresh plan
  orchestrator/system.ts     machine + Ollama stats sampler
  server.ts               static UI + WebSocket bridge
  main.ts                 wiring
public/office.layout.js  the floor plan (tile grid + props + zones) as data
public/office.tiled.json  the same, as a Tiled map (edit visually, then pnpm run map)
public/office.validate.js floor-plan sanity checks (warnings only)
public/render.world.js    floor plan -> constants, grid, pathfinding (pure)
public/render.sprites.js  colour helpers and per-agent palettes
public/render.labels.js   name plates, status chips, bubbles, label fitting
public/render.agents.js   where agents go and how they walk (pure)
public/render.input.js    camera + clickable-scene registry (hotspots)
public/render.fx.js       particles (the spark burst when a task finishes), pure
public/render.iso.js      the renderer: isometric projection, furniture, people, lights, pet
public/app.js             event-stream client + side panels
scripts/build-layout.mjs Tiled map <-> office.layout.js converter (pnpm run map)
test/                     node:test suites (no LLM)
```

## The isometric office, in detail

### The meeting room is used

When a senior reviews a colleague's work, the manager checkpoints a task, or a worker
asks the manager a question, the engine opens a meeting (`meeting` with an `id`) and
closes it when the review / verdict / answer is done (`meeting_end`, always sent, even
if the turn fails). The participants walk to the table in the meeting room and stay
there for as long as the real work takes, then go back to their desks. A meeting
without an `id` is a short huddle; a meeting whose end never arrives lets go after
3 minutes.

### Isometric view — status, pet, lights

- **Status chips** only show in full for the selected / hovered agent, anything that
  needs a human (blocked, waiting) and a quiet office (≤ 2 at work); the crowd gets a
  coloured dot on the name plate (`labels.showChip`).
- **Pet** (`?pet=gitcat` default, a grey cat; `claudio`, a brown dog; `off`): strolls, sits by working desks, naps
  on the break rug. It is a pseudo-agent driven by `behaviour.petGoal`; when everything
  else is at rest the loop sleeps and a timer wakes it when the pet is done resting.
- **Lights:** window light slides with the hour, the room dims at dusk / night, working
  desks glow (monitor + lamp), the meeting table lights up during a meeting, and a
  burst of sparks marks a finished task. Screens scroll and the coffee machine steams
  at ~8 fps while someone works (`prefers-reduced-motion` turns the idle animation and
  the pet's walking off).
