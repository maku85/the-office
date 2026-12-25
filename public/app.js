// The Office — event-stream client. Maintains office state from the WebSocket
// feed and drives the side panels; the pixel-art view is rendered by render*.js.

const canvas = document.getElementById("office");
const logEl = document.getElementById("log");
const approvalsEl = document.getElementById("approvals");
const requestsEl = document.getElementById("requests");
const tasksEl = document.getElementById("tasks");
const goalsEl = document.getElementById("goals");
const usageEl = document.getElementById("usage");
const memoryEl = document.getElementById("memory");
const connEl = document.getElementById("conn");
const sysEl = document.getElementById("sysbar");
const commandForm = document.getElementById("command");
const commandInput = document.getElementById("command-input");
const planEl = document.getElementById("plan");
const planBlock = document.getElementById("plan-block");
const planApprovalCheckbox = document.getElementById("plan-approval");
const cardEl = document.getElementById("agent-card");
const teamEl = document.getElementById("team");
const logDetailsBox = document.getElementById("log-details");
const recapEl = document.getElementById("recap");
const boardEl = document.getElementById("board-view");

const TASK_GLYPH = {
  queued: "▪",
  active: "▸",
  reviewing: "◎",
  revision: "↺",
  done: "✓",
  failed: "✗",
};

/* ---------- runtime state ---------- */

const MEETING_CAP_MS = 180000; // a meeting with an id ends at meeting_end, or after this
const agents = new Map(); // id -> { role, desk, state, task, progress, bubble, bubbleUntil, meetingUntil, meetingSlot, ...render fields }
const approvals = new Map(); // requestId -> { agent, action, detail }
const tasks = new Map(); // taskId -> { title, assignee, status, result }
const goals = new Map(); // goalId -> { text, status, commit }
const memories = new Map(); // id -> { kind, agent, text }
const goalUsage = new Map(); // goalId -> { text, inputTokens, outputTokens, ms, costUsd? }
const requests = new Map(); // id -> the last `request` event (what the agents ask the human for)
const plans = new Map(); // requestId -> { goalId, round, tasks }
const recaps = new Map(); // goalId -> goal_recap event
const taskReviews = new Map(); // task title -> [{ by, verdict, feedback, at }]
let replaying = false; // true while a snapshot is replayed (don't pop dialogs)

/* ---------- notification sounds (WebAudio, no files) ---------- */

const sfx = (() => {
  let actx = null;
  let on = false;
  try {
    on = localStorage.getItem("office.sound") === "1";
  } catch {
    /* private mode */
  }

  function play(seq) {
    if (!on) return;
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      if (actx.state === "suspended") actx.resume();
      let t = actx.currentTime + 0.01;
      for (const [freq, dur, type] of seq) {
        const o = actx.createOscillator();
        const g = actx.createGain();
        o.type = type || "sine";
        o.frequency.value = freq;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.14, t + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        o.connect(g).connect(actx.destination);
        o.start(t);
        o.stop(t + dur + 0.02);
        t += dur * 0.9;
      }
    } catch {
      /* audio unavailable */
    }
  }

  return {
    get on() {
      return on;
    },
    toggle() {
      on = !on;
      try {
        localStorage.setItem("office.sound", on ? "1" : "0");
      } catch {
        /* ignore */
      }
      if (on)
        play([
          [660, 0.07],
          [990, 0.1],
        ]);
      return on;
    },
    done: () =>
      play([
        [523, 0.09],
        [784, 0.14],
      ]), // goal finished
    fail: () =>
      play([
        [349, 0.12],
        [262, 0.2],
      ]), // goal / task failed
    attention: () =>
      play([
        [880, 0.08, "square"],
        [880, 0.09, "square"],
      ]), // approval needed
    nudge: () => play([[700, 0.06, "triangle"]]), // question / changes
  };
})();

/* ---------- agent card (click a character) ---------- */

let selectedAgent = null;
let cardQueued = false;
const FEED_MAX = 80;

function pushFeed(a, kind, text) {
  (a.feed ||= []).push({ kind, text });
  if (a.feed.length > FEED_MAX) a.feed.splice(0, a.feed.length - FEED_MAX);
}

function fmtUsd(n) {
  return `$${n.toFixed(n < 1 ? 4 : 2)}`;
}

/** Open (id) or close (null) the card. Called by the renderer on a click. */
function selectAgent(id) {
  selectedAgent = id && agents.has(id) ? id : null;
  queueTeam();
  cardEl.hidden = !selectedAgent;
  if (selectedAgent) renderCard(true);
}

/** Coalesce bursts of events into one card repaint per frame. */
function queueCard() {
  if (cardQueued || !selectedAgent) return;
  cardQueued = true;
  requestAnimationFrame(() => {
    cardQueued = false;
    renderCard(false);
  });
}

function renderCard(jumpToEnd) {
  const id = selectedAgent;
  const a = id && agents.get(id);
  if (!a) {
    cardEl.hidden = true;
    selectedAgent = null;
    return;
  }
  cardEl.querySelector(".name").textContent = id;
  const role = a.role && a.role.toLowerCase() !== id ? a.role : "";
  cardEl.querySelector(".role").textContent = a.leaving ? `${role} · left` : role;

  const facts = cardEl.querySelector(".facts");
  facts.textContent = "";
  const fact = (label, ...parts) => {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    for (const [text, cls] of parts) {
      if (!text) continue;
      const span = document.createElement("span");
      span.textContent = text;
      if (cls) span.className = cls;
      dd.append(span);
    }
    facts.append(dt, dd);
  };

  const label = a.modelLabel || a.model || "?";
  const local = /^ollama:/.test(label);
  const subscription = /^claude-code:/.test(label);
  fact("model", [label], [local ? " · local" : subscription ? " · via Claude Code" : "", "sub"]);

  const what = a.state === "working" && a.task ? ` · ${a.task}` : "";
  fact("state", [`${a.state || "idle"}${what}`]);

  const current = [...tasks.values()].find(
    (t) => t.assignee === id && !["done", "failed"].includes(t.status),
  );
  if (current) {
    fact(
      "task",
      [short(current.title, 90)],
      [` · ${current.status}${current.tier ? ` · ${current.tier} model` : ""}`, "sub"],
    );
  }

  const tot = a.totals;
  if (tot?.costUsd != null) {
    fact("spent", [fmtUsd(tot.costUsd), "cost"], [" since the office opened", "sub"]);
  } else {
    fact("spent", [
      local
        ? "free (local model)"
        : subscription
          ? "included in your Claude subscription — quota bars at the top"
          : tot
            ? "no price for this model — add it to OFFICE_PRICING"
            : "—",
      "sub",
    ]);
  }
  if (tot) {
    fact(
      "tokens",
      [`${fmtTok(tot.inputTokens)} in / ${fmtTok(tot.outputTokens)} out`],
      [` · ${tot.turns} turn${tot.turns === 1 ? "" : "s"}`, "sub"],
    );
  }
  const r = a.lastRun;
  if (r) {
    const cost = r.costUsd != null ? `${fmtUsd(r.costUsd)} · ` : "";
    fact(
      "last task",
      [`${cost}${(r.ms / 1000).toFixed(1)}s · ${r.turns} turn${r.turns === 1 ? "" : "s"}`],
      [r.cachedInputTokens ? ` · ${fmtTok(r.cachedInputTokens)} cached` : "", "sub"],
    );
  }

  const note = cardEl.querySelector(".note");
  note.hidden = !(a.turns > 0 && !a.sawReasoning);
  note.textContent = local
    ? "this model isn't sending reasoning — start with OFFICE_THINK=1 to see it"
    : "this model doesn't expose its reasoning — showing its messages and actions";

  const feedEl = cardEl.querySelector(".feed");
  const stick = jumpToEnd || feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 24;
  feedEl.textContent = "";
  const feed = a.feed || [];
  if (!feed.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "nothing yet — the feed fills while this agent works";
    feedEl.append(li);
  }
  for (const item of feed) {
    const li = document.createElement("li");
    li.className = item.kind;
    li.textContent = item.text;
    feedEl.append(li);
  }
  if (stick) feedEl.scrollTop = feedEl.scrollHeight;
}

cardEl.querySelector(".close").addEventListener("click", () => {
  renderer.select(null);
  selectAgent(null);
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !recapEl.hidden) {
    closeRecap();
    return;
  }
  if (e.key === "Escape" && !boardEl.hidden) {
    closeBoard();
    return;
  }
  if (e.key === "Escape" && selectedAgent && document.activeElement !== commandInput) {
    renderer.select(null);
    selectAgent(null);
  }
});

/* ---------- team: who is doing what, at a glance ---------- */

/** "claude-code:claude-sonnet-5-5" → "sonnet 5.5"; "ollama:qwen3:8b" → "qwen3:8b". */
function shortModel(label) {
  return String(label || "?")
    .replace(/^(ollama|claude-code|anthropic|openai|cloud):/, "")
    .replace(/^claude-/, "")
    .replace(/-(\d+)-(\d+)$/, " $1.$2");
}

function firstSentence(text) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  const cut = flat.search(/[.!?](\s|$)/);
  return short(cut > 0 ? flat.slice(0, cut + 1) : flat, 110);
}

const fileName = (p) =>
  String(p ?? "")
    .split("/")
    .filter(Boolean)
    .pop() || String(p ?? ".");

/** A tool call in plain words: read_file {path: "a/SPEC.md"} → "reading SPEC.md". */
function describeTool(tool, args = {}) {
  switch (tool) {
    case "read_file":
      return `reading ${fileName(args.path)}`;
    case "write_file":
      return `writing ${fileName(args.path)}`;
    case "edit_file":
      return `editing ${fileName(args.path)}`;
    case "append_file":
      return `adding to ${fileName(args.path)}`;
    case "list_files":
      return `looking through ${args.dir || "the workspace"}`;
    case "run_shell":
      return `running \`${short(args.cmd, 40)}\``;
    case "run_tests":
      return "running the tests";
    case "assign_task":
      return `assigning “${short(args.title, 40)}” to ${args.to}`;
    case "hire_team":
      return `hiring a ${args.template} team`;
    case "hire_agent":
      return `hiring ${args.id} as ${args.role}`;
    case "dismiss_agent":
      return `sending ${args.id} home`;
    case "create_project":
      return `setting up project ${args.name}`;
    case "submit_review":
      return args.verdict === "approve" ? "approving the work" : "sending the work back";
    case "ask_manager":
      return "asking the manager";
    case "use_skill":
      return `reading the “${args.name}” playbook`;
    case "recall":
      return "checking the office memory";
    case "remember":
      return "noting something down";
    case "report_progress":
      return args.note ? short(args.note, 80) : "reporting progress";
    default:
      return String(tool).replace(/_/g, " ");
  }
}

/** What a run is about, from its short label (the prompt's first line). */
function describeRun(label, id) {
  const l = String(label || "");
  const rules = [
    [/^Task from your manager:\s*(.+)/, (m) => `working on “${short(m[1], 60)}”`],
    [/^You are now the SENIOR (\w+)/, (m) => `senior ${m[1].toLowerCase()} review`],
    [/^You are reviewing (\S+?)'s work/, (m) => `reviewing ${m[1]}'s work`],
    [/^A new goal has come in/, () => "planning the goal"],
    [/^You hired .* but assigned them nothing/, () => "assigning work"],
    [/can review work, but no task is marked/, () => "deciding on reviews"],
    [/^Checkpoint:/, () => "checking a finished task"],
    [/^Final acceptance check/, () => "final acceptance check"],
    [/^You rejected the result/, () => "planning fixes"],
    [/^The goal was:/, () => "writing the status report"],
    [/is working on this goal and has a question/, () => "answering a question"],
    [/'s task ".*" is now/, () => "checking in"],
  ];
  for (const [re, fmt] of rules) {
    const m = re.exec(l);
    if (m) return fmt(m);
  }
  return l ? short(l, 70) : id === "carol" ? "managing" : "working";
}

const STATE_GLYPH = { thinking: "…", working: "▸", blocked: "!", done: "✓", idle: "" };
let teamQueued = false;
function queueTeam() {
  if (teamQueued) return;
  teamQueued = true;
  requestAnimationFrame(() => {
    teamQueued = false;
    renderTeam();
  });
}
// elapsed timers tick while anyone works
setInterval(() => {
  for (const a of agents.values()) if (a.since) return queueTeam();
}, 1000);

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function renderTeam() {
  const list = [...agents.entries()].filter(([, a]) => !a.leaving);
  const busy = (a) => a.state && a.state !== "idle" && a.state !== "done";
  setCount(
    "team-count",
    list.length ? `${list.filter(([, a]) => busy(a)).length}/${list.length}` : 0,
  );
  // manager first, then whoever is working (longest first), then idle
  list.sort(([ia, a], [ib, b]) => {
    if ((a.role === "manager") !== (b.role === "manager")) return a.role === "manager" ? -1 : 1;
    if (busy(a) !== busy(b)) return busy(a) ? -1 : 1;
    return (a.since || 0) - (b.since || 0) || ia.localeCompare(ib);
  });
  teamEl.textContent = "";
  if (!list.length) {
    teamEl.append(el("li", { className: "empty" }, "nobody yet"));
    return;
  }
  for (const [id, a] of list) {
    const on = busy(a);
    const li = el("li", {
      className: `${a.state || "idle"}${on ? "" : " idle"}${id === selectedAgent ? " selected" : ""}`,
    });
    li.title = "click for details";
    li.onclick = () => {
      renderer.select(id);
      selectAgent(id);
    };
    const dot = el("span", { className: "dot" }, STATE_GLYPH[a.state] ?? "");
    const colour = a.sheetPal?.shirt;
    if (colour) dot.style.borderColor = colour;
    const name = el("span", { className: "name" }, id);
    if (colour) name.style.color = colour;
    const head = el(
      "div",
      { className: "head" },
      dot,
      name,
      el("span", { className: "role" }, `${a.role || ""} · ${shortModel(a.modelLabel || a.model)}`),
      on && a.since ? el("span", { className: "time" }, fmtElapsed(Date.now() - a.since)) : "",
      !on ? el("span", { className: "time" }, a.state === "done" ? "done" : "idle") : "",
    );
    li.append(head);
    if (on) {
      const what =
        a.state === "blocked" ? "waiting for your approval" : describeRun(a.runLabel, id);
      li.append(el("div", { className: "what" }, what));
      if (a.action) {
        const icon = { tool: "→", think: "💭", say: "💬" }[a.action.kind] || "→";
        li.append(el("div", { className: `action ${a.action.kind}` }, `${icon} ${a.action.text}`));
      }
    }
    if (a.totals) {
      const cost = a.totals.costUsd != null ? ` · ${fmtUsd(a.totals.costUsd)}` : "";
      li.append(
        el(
          "div",
          { className: "tok" },
          `${fmtTok(a.totals.inputTokens + a.totals.outputTokens)} tok${cost}`,
        ),
      );
    }
    teamEl.append(li);
  }
}

/* ---------- task board (click the whiteboard) ---------- */

let boardGoal = null; // goalId shown on the board ("" = tasks with no goal id)
let boardQueued = false;
function queueBoard() {
  if (boardEl.hidden || boardQueued) return;
  boardQueued = true;
  requestAnimationFrame(() => {
    boardQueued = false;
    renderBoard();
  });
}

/** Goals that have tasks, newest last; the running one is the default. */
function boardGoals() {
  const ids = [];
  for (const t of tasks.values()) {
    const g = t.goalId ?? "";
    if (!ids.includes(g)) ids.push(g);
  }
  return ids;
}

function openBoard(goalId) {
  const ids = boardGoals();
  const active = [...goals.entries()].find(([id, g]) => g.status === "active" && ids.includes(id));
  boardGoal = goalId ?? active?.[0] ?? ids.at(-1) ?? null;
  boardEl.hidden = false;
  renderBoard();
}

function closeBoard() {
  boardEl.hidden = true;
}
boardEl.querySelector(".close").addEventListener("click", closeBoard);
boardEl.addEventListener("click", (e) => {
  if (e.target === boardEl) closeBoard();
});
document.querySelector(".open-board").addEventListener("click", () => openBoard());
setInterval(() => {
  if (!boardEl.hidden) queueBoard(); // elapsed times tick
}, 1000);

const COLUMNS = [
  { key: "todo", title: "To do", statuses: ["queued"] },
  { key: "doing", title: "In progress", statuses: ["active", "reviewing", "revision"] },
  { key: "done", title: "Done", statuses: ["done"] },
  { key: "failed", title: "Failed", statuses: ["failed"] },
];
const PRIO_LABEL = { high: "↑ high", low: "↓ low" };

function taskCard(t) {
  const a = agents.get(t.assignee);
  const colour = a?.sheetPal?.shirt;
  const card = el("article", { className: `task ${t.status}` });
  if (colour) card.style.borderLeftColor = colour;
  card.title = "click: open this agent's card";
  card.onclick = () => {
    if (!agents.has(t.assignee)) return;
    closeBoard();
    renderer.select(t.assignee);
    selectAgent(t.assignee);
  };

  const top = el("div", { className: "top" }, el("span", { className: "title" }, t.title));
  if (PRIO_LABEL[t.priority])
    top.append(el("span", { className: `prio ${t.priority}` }, PRIO_LABEL[t.priority]));
  card.append(top);

  const who = el("span", { className: "who" }, t.assignee);
  if (colour) who.style.color = colour;
  const meta = [t.tier ? `${t.tier} model` : "", a ? shortModel(a.modelLabel || a.model) : ""]
    .filter(Boolean)
    .join(" · ");
  const time = t.startedAt ? fmtElapsed((t.endedAt ?? Date.now()) - t.startedAt) : "";
  card.append(
    el("div", { className: "meta" }, who, meta ? ` · ${meta}` : "", time ? ` · ${time}` : ""),
  );

  // where it stands, in words
  const reviews = taskReviews.get(t.title) ?? [];
  const last = reviews.at(-1);
  let state = "";
  if (t.status === "queued") {
    const waits = (t.dependsOn ?? []).filter(
      (d) => ![...tasks.values()].some((x) => x.title === d && x.status === "done"),
    );
    state = waits.length ? `waits for: ${waits.join(", ")}` : "ready to start";
  } else if (t.status === "active") {
    const ag = agents.get(t.assignee);
    state = ag?.action ? `${ag.action.kind === "tool" ? "→" : "💭"} ${ag.action.text}` : "working";
  } else if (t.status === "reviewing") {
    state = `in review${t.reviewedBy ? ` by ${t.reviewedBy}` : ""}`;
  } else if (t.status === "revision") {
    state = `rework ${t.revisions || 1}${last && last.verdict !== "approve" ? ` — sent back by ${last.by}` : ""}`;
  } else if (t.status === "done") {
    state = t.revisions
      ? `done after ${t.revisions} rework${t.revisions === 1 ? "" : "s"}`
      : "done first time";
  } else if (t.status === "failed") {
    state = "failed";
  }
  if (state) card.append(el("div", { className: "state" }, state));

  if (last && last.verdict !== "approve" && t.status !== "done") {
    card.append(
      el(
        "div",
        { className: "review" },
        `${last.by}: ${short((last.feedback || "").replace(/\s+/g, " "), 180)}`,
      ),
    );
  }
  if ((t.status === "done" || t.status === "failed") && t.result) {
    card.append(el("div", { className: "result" }, short(t.result.replace(/\s+/g, " "), 160)));
  }
  return card;
}

function renderBoard() {
  const ids = boardGoals();
  if (boardGoal === null || !ids.includes(boardGoal)) boardGoal = ids.at(-1) ?? null;

  const tabs = boardEl.querySelector(".tabs");
  tabs.textContent = "";
  for (const id of ids.slice(-6)) {
    const g = goals.get(id);
    const b = el(
      "button",
      { type: "button", className: `tab ${id === boardGoal ? "on" : ""} ${g?.status ?? ""}` },
      `${TASK_GLYPH[g?.status] ?? "•"} ${short(g?.text ?? "earlier tasks", 28)}`,
    );
    b.onclick = () => {
      boardGoal = id;
      renderBoard();
    };
    tabs.append(b);
  }

  const mine = [...tasks.values()].filter((t) => (t.goalId ?? "") === boardGoal);
  const g = goals.get(boardGoal);
  const done = mine.filter((t) => t.status === "done").length;
  boardEl.querySelector(".goal-line").textContent = mine.length
    ? `${g ? g.text : "Tasks"} — ${done}/${mine.length} done${g ? ` · goal ${g.status}` : ""}`
    : "No tasks yet — give the office a goal.";

  const cols = boardEl.querySelector(".columns");
  cols.textContent = "";
  for (const c of COLUMNS) {
    const items = mine.filter((t) => c.statuses.includes(t.status));
    if (c.key === "failed" && !items.length) continue;
    const col = el(
      "section",
      { className: `col ${c.key}` },
      el("h3", null, c.title, el("span", { className: "n" }, String(items.length))),
    );
    if (!items.length) col.append(el("div", { className: "none" }, "—"));
    for (const t of items) col.append(taskCard(t));
    cols.append(col);
  }
}

/* ---------- end-of-goal recap ---------- */

function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** element helper: el("td", { className: "n" }, "12") */
function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props || {});
  for (const c of children) if (c != null && c !== "") node.append(c);
  return node;
}

function recapTable(head, rows) {
  const thead = el(
    "thead",
    null,
    el("tr", null, ...head.map(([t, n]) => el("th", { className: n ? "n" : "" }, t))),
  );
  const tbody = el("tbody");
  for (const cells of rows) {
    tbody.append(
      el(
        "tr",
        null,
        ...cells.map(([v, cls]) => el("td", { className: cls || "" }, ...[].concat(v))),
      ),
    );
  }
  return el("div", { className: "scroll" }, el("table", null, thead, tbody));
}

function showRecap(goalId) {
  const r = recaps.get(goalId);
  if (!r) return;
  const t = r.totals;
  const status = recapEl.querySelector(".status");
  status.className = `status ${r.status}`;
  status.textContent = r.status;
  const body = recapEl.querySelector(".body");
  body.textContent = "";

  const subscription = r.models.some((m) => m.model.startsWith("claude-code:"));
  const cost =
    t.costUsd != null
      ? [fmtUsd(t.costUsd), subscription ? "+ Claude subscription" : "estimated"]
      : [
          subscription ? "subscription" : "—",
          subscription ? "included in your plan" : "no priced models",
        ];
  const done = r.tasks.filter((x) => x.status === "done").length;
  const stat = (k, v, s, cls) =>
    el(
      "div",
      { className: "stat" },
      el("div", { className: "k" }, k),
      el("div", { className: `v ${cls || ""}` }, v),
      s ? el("div", { className: "s" }, s) : "",
    );
  const stats = el(
    "div",
    { className: "stats" },
    stat(
      "duration",
      fmtDuration(r.ms),
      r.commit ? `merged ${r.commit}` : r.status === "failed" ? "not merged" : "",
    ),
    stat("agents", String(t.agents), `${t.runs} runs · ${t.turns} turns`),
    stat("models", String(t.models)),
    stat(
      "tokens",
      `${fmtTok(t.inputTokens + t.outputTokens)}`,
      `${fmtTok(t.inputTokens)} in · ${fmtTok(t.outputTokens)} out · ${fmtTok(t.cachedInputTokens)} cached`,
    ),
    stat("cost", cost[0], cost[1], t.costUsd != null ? "cost" : ""),
    stat(
      "tasks",
      `${done}/${r.tasks.length}`,
      `${r.reviews.approved} approved · ${r.reviews.changesRequested} sent back`,
    ),
  );
  if (r.quota) {
    const p = (v) => (v == null ? "?" : `${Math.round(v * 100)}%`);
    stats.append(
      stat(
        "claude 5h",
        `${p(r.quota.fiveHour.start)} → ${p(r.quota.fiveHour.end)}`,
        `7d ${p(r.quota.sevenDay.start)} → ${p(r.quota.sevenDay.end)}`,
      ),
    );
  }
  body.append(el("div", { className: "goal" }, r.text));
  if (r.settings) {
    const s = r.settings;
    body.append(
      el(
        "div",
        { className: "file" },
        `${s.profile} · review: ${s.reviewStyle} · manager review: ${s.managerReview} · max revisions: ${s.maxRevisions}`,
      ),
    );
  }
  body.append(stats);

  body.append(
    el("h3", null, "Agents"),
    recapTable(
      [
        ["agent"],
        ["role"],
        ["model(s)"],
        ["runs", 1],
        ["tokens in / out", 1],
        ["active", 1],
        ["tasks", 1],
        ["cost", 1],
      ],
      r.agents.map((a) => [
        [a.agent],
        [a.role || "—", "sub"],
        [a.models.join(", "), "wrap"],
        [String(a.runs), "n"],
        [`${fmtTok(a.inputTokens)} / ${fmtTok(a.outputTokens)}`, "n"],
        [fmtDuration(a.ms), "n"],
        [`${a.tasksDone}${a.tasksFailed ? ` (+${a.tasksFailed} ✗)` : ""}`, "n"],
        [a.costUsd != null ? fmtUsd(a.costUsd) : "—", "n"],
      ]),
    ),
    el("h3", null, "Models"),
    recapTable(
      [["model"], ["used by"], ["runs", 1], ["tokens in / out", 1], ["cost", 1]],
      r.models.map((m) => [
        [m.model],
        [m.agents.join(", "), "wrap"],
        [String(m.runs), "n"],
        [`${fmtTok(m.inputTokens)} / ${fmtTok(m.outputTokens)}`, "n"],
        [m.costUsd != null ? fmtUsd(m.costUsd) : "—", "n"],
      ]),
    ),
    el("h3", null, "Tasks"),
    recapTable(
      [["task"], ["assignee"], ["model tier"], ["status"], ["reworks", 1]],
      r.tasks.map((x) => [
        [
          x.error
            ? [x.title, el("div", { className: "sub" }, `✗ ${short(x.error, 220)}`)]
            : x.title,
          "wrap",
        ],
        [x.assignee],
        [x.tier || "default", "sub"],
        [x.status, x.status],
        [String(x.revisions), "n"],
      ]),
    ),
  );
  if (r.file) body.append(el("div", { className: "file" }, `saved: ${r.file}`));
  recapEl.hidden = false;
}

function closeRecap() {
  recapEl.hidden = true;
}
recapEl.querySelector(".close").addEventListener("click", closeRecap);
recapEl.addEventListener("click", (e) => {
  if (e.target === recapEl) closeRecap(); // click on the backdrop
});

/* ---------- event handling ---------- */

function handle(event) {
  if (selectedAgent && (event.agent === selectedAgent || event.assignee === selectedAgent)) {
    queueCard();
  }
  const now = performance.now();
  switch (event.type) {
    case "agent_registered": {
      const existing = agents.get(event.agent) || {};
      agents.set(event.agent, {
        ...existing,
        role: event.role,
        desk: event.desk,
        model: event.model,
        state: "idle",
        task: "",
        progress: 0,
        bubble: "",
        bubbleUntil: 0,
        badge: null, // persistent status glyph: { glyph, color }
        meetingUntil: 0,
        meetingSlot: 0,
        meetingWith: null,
      });
      log(
        `joined as ${event.role}${event.model ? ` · ${shortModel(event.model)}` : ""}`,
        "info",
        event.agent,
      );
      break;
    }
    case "agent_state": {
      const a = agents.get(event.agent);
      if (!a) break;
      const wasIdle = !a.state || a.state === "idle" || a.state === "done";
      const nowIdle = event.state === "idle" || event.state === "done";
      if (wasIdle && !nowIdle) {
        a.since = Date.now();
        a.action = null;
      } else if (nowIdle) {
        a.since = null;
        a.action = null;
      }
      a.state = event.state;
      if (event.task !== undefined) a.task = event.task;
      // "thinking" carries the run's label (the prompt's first line); "working"
      // carries the tool name — keep the run label for the Team block
      if (event.state === "thinking" && event.task) a.runLabel = event.task;
      if (event.progress !== undefined) a.progress = event.progress;
      break;
    }
    case "agent_model": {
      const a = agents.get(event.agent);
      if (a) {
        a.model = event.model;
        a.reskin = true; // render.iso.js re-tints the avatar from the model name
        a.bubble = `→ ${event.model}`;
        a.bubbleUntil = performance.now() + 4000;
      }
      log(
        event.reason === "tier"
          ? `now on ${shortModel(event.model)}`
          : `switched to ${event.model} (${event.reason})`,
        event.reason === "tier" ? "info" : "warn",
        event.agent,
        event.reason === "tier",
      );
      if (event.reason !== "tier") sfx.nudge();
      break;
    }
    case "agent_dismissed": {
      const a = agents.get(event.agent);
      if (a) {
        a.leaving = true;
        a.badge = null;
      } // render.iso.js walks them out
      else agents.delete(event.agent);
      log("left the office", "info", event.agent);
      break;
    }
    case "question": {
      const a = agents.get(event.from);
      if (a) {
        a.bubble = `❓ ${event.text}`;
        a.bubbleUntil = now + 7000;
        a.badge = { glyph: "?", color: "#93c5fd" }; // stays until answered
      }
      sfx.nudge();
      log(`asks the manager: ${short(event.text, 140)}`, "info", event.from);
      break;
    }
    case "answer": {
      const carol = agents.get("carol");
      if (carol) {
        carol.bubble = event.text;
        carol.bubbleUntil = now + 7000;
      }
      const asker = agents.get(event.to);
      if (asker) asker.badge = null;
      log(`answers ${event.to}: ${short(event.text, 140)}`, "info", "carol");
      break;
    }
    case "agent_message": {
      const a = agents.get(event.agent);
      if (a) {
        a.bubble = event.text;
        a.bubbleUntil = now + 7000;
      }
      const to = event.target && event.target !== "all" ? ` → ${event.target}` : "";
      log(`${event.text}`, "info", `${event.agent}${to}`, true);
      break;
    }
    case "meeting": {
      const anchorId = event.participants[0];
      event.participants.forEach((id, i) => {
        const a = agents.get(id);
        if (a) {
          // an id means "until meeting_end" (capped, in case the end never comes)
          a.meetingUntil = now + (event.id ? MEETING_CAP_MS : 4500);
          if (event.id) (a.meetingIds ??= new Set()).add(event.id);
          a.meetingSlot = i;
          a.meetingWith = anchorId; // huddle around the first participant
        }
      });
      log(`meeting: ${event.participants.join(" + ")} — ${event.topic}`, "info", undefined, true);
      break;
    }
    case "meeting_end": {
      for (const a of agents.values()) {
        // in two meetings at once? they stay until the last one ends
        if (a.meetingIds?.delete(event.id) && !a.meetingIds.size) {
          a.meetingUntil = now + 700; // a beat to finish the sentence, then back to work
        }
      }
      wakeRender();
      break;
    }
    case "goal_recap": {
      recaps.set(event.goalId, event);
      renderGoals();
      if (!replaying) showRecap(event.goalId);
      const t = event.totals;
      log(
        `recap: ${t.agents} agents · ${t.models} models · ${fmtDuration(event.ms)} · ` +
          `${fmtTok(t.inputTokens)} in / ${fmtTok(t.outputTokens)} out` +
          (t.costUsd != null ? ` · ${fmtUsd(t.costUsd)}` : ""),
        "info",
      );
      break;
    }
    case "goal_update": {
      goals.set(event.goalId, { text: event.text, status: event.status, commit: event.commit });
      renderGoals();
      if (event.usage) {
        goalUsage.set(event.goalId, { text: event.text, ...event.usage });
        renderUsage();
      }
      if (event.status === "done") sfx.done();
      else if (event.status === "failed") sfx.fail();
      log(
        `goal ${event.status}: ${short(event.text, 70)}`,
        event.status === "failed" ? "warn" : "info",
      );
      break;
    }
    case "agent_turn": {
      const a = agents.get(event.agent);
      if (a) {
        a.modelLabel = event.model;
        a.totals = event.total;
        a.turns = (a.turns || 0) + 1;
        if (event.thinking) {
          a.sawReasoning = true;
          pushFeed(a, "think", event.thinking);
          a.action = { kind: "think", text: firstSentence(event.thinking) };
        }
        if (event.text) {
          pushFeed(a, "say", event.text);
          a.action = { kind: "say", text: firstSentence(event.text) };
        }
      }
      break;
    }
    case "usage": {
      const a = agents.get(event.agent);
      if (a) a.lastRun = event;
      const cost = event.costUsd != null ? ` · ${fmtUsd(event.costUsd)}` : "";
      log(
        `${fmtTok(event.inputTokens)} in / ${fmtTok(event.outputTokens)} out${cost} · ` +
          `${(event.ms / 1000).toFixed(1)}s · ${event.turns} turn${event.turns === 1 ? "" : "s"}`,
        "info",
        event.agent,
        true,
      );
      break;
    }
    case "task_update": {
      const prev = tasks.get(event.taskId);
      const started = prev?.startedAt ?? (event.status !== "queued" ? Date.now() : undefined);
      const finished = event.status === "done" || event.status === "failed";
      tasks.set(event.taskId, {
        title: event.title,
        assignee: event.assignee,
        status: event.status,
        result: event.result,
        priority: event.priority,
        dependsOn: event.dependsOn,
        tier: event.tier,
        goalId: event.goalId ?? prev?.goalId,
        reviewedBy: event.reviewedBy,
        revisions: event.revisions ?? prev?.revisions ?? 0,
        startedAt: started,
        endedAt: finished ? (prev?.endedAt ?? Date.now()) : undefined,
      });
      queueBoard();
      renderTasks();
      const a = agents.get(event.assignee);
      if (a && event.status !== prev?.status) {
        if (event.status === "done") {
          a.bubble = "✓";
          a.bubbleUntil = now + 2500;
        } else if (event.status === "failed") {
          a.bubble = "✗";
          a.bubbleUntil = now + 3500;
          sfx.fail();
        }
      }
      if (event.status !== prev?.status) {
        const title = `“${short(event.title, 60)}”`;
        const line = {
          queued: `queued ${title}`,
          active: `started ${title}`,
          reviewing: `${title} is under review`,
          revision: `reworking ${title}`,
          done: `finished ${title}`,
          failed: `failed ${title}${event.result ? ` — ${short(event.result.replace(/\s+/g, " "), 120)}` : ""}`,
        }[event.status];
        log(
          line ?? `${title}: ${event.status}`,
          event.status === "failed" ? "warn" : "info",
          event.assignee,
          event.status === "queued" || event.status === "reviewing",
        );
      }
      break;
    }
    case "review": {
      const list = taskReviews.get(event.task) ?? [];
      list.push({ by: event.by, verdict: event.verdict, feedback: event.feedback, at: Date.now() });
      taskReviews.set(event.task, list.slice(-5));
      queueBoard();
      const a = agents.get(event.by);
      const text =
        event.verdict === "approve"
          ? `approved “${short(event.task, 50)}”`
          : `sent back “${short(event.task, 40)}”: ${short((event.feedback || "").replace(/\s+/g, " "), 140)}`;
      if (a) {
        a.bubble = text;
        a.bubbleUntil = now + 7000;
      }
      if (event.verdict !== "approve") sfx.nudge();
      log(text, event.verdict === "approve" ? "info" : "warn", event.by);
      if (event.suggestions) {
        log(`suggestions: ${short(event.suggestions, 120)}`, "info", event.by, true);
      }
      break;
    }
    case "skill_use": {
      const a = agents.get(event.agent);
      if (a && event.found) {
        a.libraryUntil = now + 6000; // time to walk there, read a beat, walk back
        a.librarySkill = event.skill;
      }
      log(
        event.found
          ? `went to the library for “${event.skill}”`
          : `looked for skill “${event.skill}” — not found`,
        event.found ? "info" : "warn",
        event.agent,
        true,
      );
      break;
    }
    case "board": {
      const a = agents.get(event.by);
      if (a) a.boardUntil = now + 4500; // walk over, move the card, walk back
      const verb =
        {
          post: "pinned a card:",
          claim: "took the card:",
          done: "moved to done:",
          check: "checked the board on:",
        }[event.phase] || "board:";
      log(`${verb} “${short(event.task, 48)}”`, "info", event.by, true);
      break;
    }
    case "memory_note":
      memories.set(event.id, { kind: event.kind, agent: event.agent, text: event.text });
      renderMemory();
      break;
    case "tool_call": {
      const a = agents.get(event.agent);
      if (a) {
        a.currentTool = event.tool;
        a.toolUntil = now + 6000;
        pushFeed(a, "tool", `${event.tool}(${short(JSON.stringify(event.args), 160)})`);
        a.action = { kind: "tool", text: describeTool(event.tool, event.args) };
      }
      log(`→ ${event.tool}(${short(JSON.stringify(event.args))})`, "info", event.agent, true);
      break;
    }
    case "tool_result": {
      const a = agents.get(event.agent);
      if (a) {
        a.toolUntil = now + 500; // let the pose settle, then revert
        pushFeed(a, event.ok ? "ok" : "err", `${event.tool}: ${short(event.summary, 160)}`);
      }
      log(
        `${event.ok ? "✓" : "✗"} ${event.tool}: ${short(event.summary)}`,
        event.ok ? "info" : "warn",
        event.agent,
        true,
      );
      break;
    }
    case "approval_request": {
      approvals.set(event.requestId, {
        agent: event.agent,
        action: event.action,
        detail: event.detail,
      });
      const a = agents.get(event.agent);
      if (a) a.badge = { glyph: "!", color: "#fbbf24" }; // stays until resolved
      renderApprovals();
      sfx.attention();
      log(`needs approval: ${event.action}`, "warn", event.agent);
      break;
    }
    case "approval_resolved": {
      const pending = approvals.get(event.requestId);
      const a = pending && agents.get(pending.agent);
      if (a) a.badge = null;
      approvals.delete(event.requestId);
      renderApprovals();
      log(`approval ${event.approved ? "granted" : "denied"}`, event.approved ? "info" : "warn");
      break;
    }
    case "request": {
      const known = requests.get(event.id);
      requests.set(event.id, event);
      renderRequests();
      if (!known) {
        const a = agents.get(event.from);
        if (a) a.inboxUntil = now + 5000; // walk to the requests tray, drop the note
        log(`${event.from} asks: ${event.title}`, "warn", event.from);
        sfx.attention();
      } else if (event.status !== known.status) {
        log(`request "${short(event.title, 50)}" ${event.status}`, "info");
      }
      break;
    }
    case "plan_review": {
      plans.set(event.requestId, { goalId: event.goalId, round: event.round, tasks: event.tasks });
      renderPlans();
      log(
        `plan ready for review (${event.tasks.length} task${event.tasks.length === 1 ? "" : "s"}${event.round > 1 ? `, round ${event.round}` : ""})`,
        "warn",
      );
      sfx.attention();
      break;
    }
    case "plan_resolved": {
      plans.delete(event.requestId);
      renderPlans();
      log(`plan ${event.approved ? "approved" : "sent back"}`, event.approved ? "info" : "warn");
      break;
    }
    case "system":
      lastSystem = event;
      renderSystem();
      break;
    case "quota":
      lastQuota = event;
      renderSystem();
      break;
    case "cooldown": {
      const keep = new Set(event.keep || []);
      let slot = 0;
      for (const [id, a] of agents) {
        a.onBreak = event.active && !keep.has(id);
        if (a.onBreak) a.breakSlot = slot++;
      }
      log(
        event.active
          ? `machine under pressure (${event.reason}) — team on break`
          : `machine recovered — back to work`,
        event.active ? "warn" : "info",
      );
      break;
    }
    case "log":
      log(event.text, event.level, event.agent, event.level === "info");
      break;
  }
  if (event.agent || event.assignee || event.by || event.type === "agent_registered") {
    queueTeam();
    queueBoard();
  }
}

/* ---------- machine status ---------- */

function bar(label, used, total, unit, cls) {
  const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  const level = cls || (pct >= 90 ? "hot" : pct >= 75 ? "warn" : "");
  const fmt = (v) => (unit === "GB" ? (v / 1024).toFixed(1) : Math.round(v));
  return (
    `<div class="row"><span class="lbl">${label}</span>` +
    `<span class="bar ${level}"><span style="width:${pct}%"></span></span>` +
    `<span class="val">${fmt(used)}${total ? " / " + fmt(total) : ""}${unit && total ? " " + unit : unit ? "%" : ""}</span></div>`
  );
}

let lastSystem = null;
let lastQuota = null; // Claude subscription windows, from Claude Code runs

/** "claude 5h ▮▮▯ 32%" — one row per quota window; the reset time is in the tooltip. */
function quotaRows(q) {
  const row = (label, w) => {
    if (!w) return "";
    const pct = Math.round(w.utilization * 100);
    const level = pct >= 90 ? "hot" : pct >= 75 ? "warn" : "";
    const at = w.resetsAt ? new Date(w.resetsAt * 1000) : null;
    const resets = at
      ? at.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })
      : "";
    return (
      `<div class="row" title="Claude subscription · ${label} window${resets ? ` · resets ${resets}` : ""}">` +
      `<span class="lbl">claude ${label}</span>` +
      `<span class="bar ${level}"><span style="width:${Math.min(100, pct)}%"></span></span>` +
      `<span class="val">${pct}%</span></div>`
    );
  };
  return row("5h", q.fiveHour) + row("7d", q.sevenDay);
}

function renderSystem() {
  const s = lastSystem;
  const quota = lastQuota ? quotaRows(lastQuota) : "";
  if (!s) {
    sysEl.innerHTML = quota;
    sysEl.hidden = !quota;
    return;
  }
  const rows = [bar("CPU", s.cpu, 100, ""), bar("RAM", s.memUsedMB, s.memTotalMB, "GB")];
  if (s.swapTotalMB) rows.push(bar("swap", s.swapUsedMB || 0, s.swapTotalMB, "GB"));
  const rss = s.procRssMB < 1024 ? `${s.procRssMB}M` : `${(s.procRssMB / 1024).toFixed(1)}G`;
  const meta = [
    `load ${s.load.join(" ")}`,
    `${s.cores} cores`,
    s.tempC != null ? `${s.tempC}°C` : null,
    s.thermal ? `thermal ${s.thermal}` : null,
    `office ${rss}`,
  ].filter(Boolean);
  let models = "";
  if (s.models && s.models.length) {
    models =
      `<div class="models">` +
      s.models
        .map(
          (m) =>
            `<div class="m"><span>${esc(m.name)}</span><span class="val">${(m.sizeMB / 1024).toFixed(1)}G` +
            `${m.vramMB ? ` · ${(m.vramMB / 1024).toFixed(1)}G vram` : ""}</span></div>`,
        )
        .join("") +
      `</div>`;
  }
  sysEl.innerHTML =
    quota + rows.join("") + models + `<div class="meta">${esc(meta.join(" · "))}</div>`;
  sysEl.hidden = false;
}

/* ---------- side panel ---------- */

function short(s, n = 80) {
  s = String(s ?? "");
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/** Escape text for the panels built as HTML strings: model / user text is never
 *  markup (an approval must show exactly the command that will run). */
function esc(s) {
  const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(s ?? "").replace(/[&<>"']/g, (c) => map[c]);
}

function fmtTok(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n);
}

function renderUsage() {
  usageEl.innerHTML = "";
  if (goalUsage.size === 0) {
    usageEl.innerHTML = '<li class="empty">nothing measured yet</li>';
    return;
  }
  let tin = 0,
    tout = 0,
    tms = 0,
    tcost = 0,
    anyCost = false;
  for (const [, u] of goalUsage) {
    tin += u.inputTokens;
    tout += u.outputTokens;
    tms += u.ms;
    if (u.costUsd != null) {
      tcost += u.costUsd;
      anyCost = true;
    }
    const li = document.createElement("li");
    const cost = u.costUsd != null ? ` · $${u.costUsd.toFixed(u.costUsd < 1 ? 4 : 2)}` : "";
    let html =
      `${esc(short(u.text, 60))}<span class="detail">${fmtTok(u.inputTokens)} in / ` +
      `${fmtTok(u.outputTokens)} out · ${(u.ms / 1000).toFixed(0)}s${cost}</span>`;
    if (u.byModel) {
      for (const [m, mu] of Object.entries(u.byModel)) {
        html += `<span class="detail">↳ ${esc(m)}: ${fmtTok(mu.inputTokens)} / ${fmtTok(mu.outputTokens)}</span>`;
      }
    }
    li.innerHTML = html;
    usageEl.appendChild(li);
  }
  const total = document.createElement("li");
  total.className = "usage-total";
  total.innerHTML =
    `<strong>session</strong><span class="detail">${fmtTok(tin)} in / ${fmtTok(tout)} out · ` +
    `${(tms / 1000).toFixed(0)}s${anyCost ? ` · $${tcost.toFixed(tcost < 1 ? 4 : 2)}` : ""}</span>`;
  usageEl.appendChild(total);
}

/** Append to the timeline. `detail` entries (file reads/writes, tool results,
 *  token counts, engine chatter) only show with the "details" toggle. */
function log(text, level = "info", who, detail = false) {
  const li = document.createElement("li");
  li.className = detail ? `${level} detail` : level;
  const time = document.createElement("span");
  time.className = "time";
  time.textContent = new Date().toTimeString().slice(0, 5) + " ";
  li.appendChild(time);
  if (who) {
    const span = document.createElement("span");
    span.className = "who";
    span.textContent = who + " ";
    li.appendChild(span);
  }
  li.appendChild(document.createTextNode(text));
  logEl.appendChild(li);
  while (logEl.childElementCount > 400) logEl.removeChild(logEl.firstChild);
  logEl.scrollTop = logEl.scrollHeight;
}

/** Set a block heading's counter; `attention` makes the block glow. */
function setCount(id, n, attention) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = n ? String(n) : "";
  const block = el.closest(".block");
  if (block && attention !== undefined) block.classList.toggle("attention", !!attention);
}

function renderApprovals() {
  setCount("approvals-count", approvals.size, approvals.size > 0);
  approvalsEl.closest(".block").hidden = approvals.size === 0;
  approvalsEl.innerHTML = "";
  if (approvals.size === 0) {
    approvalsEl.innerHTML = '<li class="empty">none pending</li>';
    return;
  }
  for (const [requestId, req] of approvals) {
    const li = document.createElement("li");
    li.innerHTML =
      `<span class="who">${esc(req.agent)}</span> ` +
      `<span class="action">${esc(req.action)}</span>` +
      // never truncated: a hidden tail would be approved unseen
      `<span class="detail">${esc(req.detail)}</span>`;

    const remember = document.createElement("input");
    remember.type = "checkbox";
    const lbl = document.createElement("label");
    lbl.appendChild(remember);
    lbl.appendChild(document.createTextNode("allow this for the rest of the session"));

    for (const [text, approved, cls] of [
      ["approve", true, "approve"],
      ["reject", false, "reject"],
    ]) {
      const b = document.createElement("button");
      b.textContent = text;
      b.className = cls;
      b.onclick = () => {
        send({ type: "approval_decision", requestId, approved, remember: remember.checked });
        approvals.delete(requestId);
        renderApprovals();
      };
      li.appendChild(b);
    }
    li.appendChild(lbl);
    approvalsEl.appendChild(li);
  }
}

const REQUEST_KIND = { tool: "tool", access: "access", info: "info", process: "process" };
const REQUEST_SHOWN = 6; // decided requests kept visible under the open ones

/** What the agents have asked the human for. Text from a model, so it goes in as
 *  text (never HTML); answering only sends a decision — nothing acts on a request. */
function renderRequests() {
  const all = [...requests.values()];
  const open = all.filter((r) => r.status === "open");
  const decided = all.filter((r) => r.status !== "open").slice(-REQUEST_SHOWN);
  setCount("requests-count", open.length, open.length > 0);
  requestsEl.closest(".block").hidden = all.length === 0;
  requestsEl.replaceChildren();
  for (const r of open) {
    const reply = el("input", { type: "text", placeholder: "reply (optional)" });
    reply.maxLength = 600;
    const decide = (status) => () => {
      send({ type: "request_decision", id: r.id, status, answer: reply.value.trim() || undefined });
    };
    const asked = r.by.length > 1 ? `${r.by[0]} +${r.by.length - 1}` : r.from;
    requestsEl.append(
      el(
        "li",
        { className: "request" },
        el("span", { className: "kind" }, REQUEST_KIND[r.kind] || r.kind),
        el("span", { className: "who" }, ` ${asked}`),
        el("span", { className: "title" }, r.title),
        el("span", { className: "detail" }, r.why),
        reply,
        el("button", { className: "approve", onclick: decide("accepted") }, "accept"),
        el("button", { className: "reject", onclick: decide("declined") }, "decline"),
      ),
    );
  }
  for (const r of decided.reverse()) {
    const done = r.status === "done";
    const li = el(
      "li",
      { className: "request decided" },
      el("span", { className: "kind" }, r.status),
      el("span", { className: "title" }, r.title),
      r.answer ? el("span", { className: "detail" }, r.answer) : "",
    );
    if (r.status === "accepted" && !done) {
      li.append(
        el(
          "button",
          {
            className: "approve",
            onclick: () => send({ type: "request_decision", id: r.id, status: "done" }),
          },
          "mark done",
        ),
      );
    }
    requestsEl.append(li);
  }
  if (!all.length) requestsEl.append(el("li", { className: "empty" }, "nothing asked"));
}

function renderPlans() {
  planEl.innerHTML = "";
  planBlock.hidden = plans.size === 0;
  planBlock.classList.toggle("attention", plans.size > 0);
  const PRIO = { high: "↑", low: "↓" };
  for (const [requestId, plan] of plans) {
    const li = document.createElement("li");
    const rows = plan.tasks
      .map((t) => {
        const prio = t.priority && PRIO[t.priority] ? `${PRIO[t.priority]} ` : "";
        const dep = t.dependsOn && t.dependsOn.length ? ` ⋯${t.dependsOn.join(", ")}` : "";
        const rev = t.reviewedBy ? ` · review: ${t.reviewedBy}` : "";
        const tier = t.tier ? ` · ${t.tier}` : "";
        return `<span class="detail">${esc(`${prio}${short(t.title, 44)} — ${t.assignee}${tier}${rev}${dep}`)}</span>`;
      })
      .join("");
    li.innerHTML = `<span class="action">plan${plan.round > 1 ? ` · round ${plan.round}` : ""}</span>${rows}`;

    const fb = document.createElement("input");
    fb.type = "text";
    fb.placeholder = "what to change (for reject)";

    const approve = document.createElement("button");
    approve.textContent = "approve";
    approve.className = "approve";
    approve.onclick = () => {
      send({ type: "plan_decision", requestId, approved: true });
      plans.delete(requestId);
      renderPlans();
    };
    const reject = document.createElement("button");
    reject.textContent = "reject";
    reject.className = "reject";
    reject.onclick = () => {
      send({
        type: "plan_decision",
        requestId,
        approved: false,
        feedback: fb.value.trim() || undefined,
      });
      plans.delete(requestId);
      renderPlans();
    };

    li.appendChild(approve);
    li.appendChild(reject);
    li.appendChild(fb);
    planEl.appendChild(li);
  }
}

function renderGoals() {
  setCount(
    "goals-count",
    [...goals.values()].filter((g) => g.status === "active" || g.status === "queued").length,
  );
  goalsEl.innerHTML = "";
  if (goals.size === 0) {
    goalsEl.innerHTML = '<li class="empty">no goals yet</li>';
    return;
  }
  for (const [goalId, g] of goals) {
    const li = document.createElement("li");
    li.className = g.status;
    li.innerHTML = `<span class="glyph">${TASK_GLYPH[g.status] ?? "•"}</span>${esc(short(g.text, 84))}`;
    if (g.commit) {
      const sha = document.createElement("span");
      sha.className = "commit";
      sha.textContent = g.commit;
      li.appendChild(sha);
      const undo = document.createElement("button");
      undo.className = "undo";
      undo.textContent = "undo";
      undo.onclick = () => send({ type: "undo_goal", goalId });
      li.appendChild(undo);
    }
    if (recaps.has(goalId)) {
      const btn = document.createElement("button");
      btn.className = "recap-btn";
      btn.textContent = "recap";
      btn.onclick = () => showRecap(goalId);
      li.appendChild(btn);
    }
    goalsEl.appendChild(li);
  }
}

function renderTasks() {
  const done = [...tasks.values()].filter((t) => t.status === "done").length;
  document.getElementById("tasks-count").textContent = tasks.size ? `${done}/${tasks.size}` : "";
  tasksEl.innerHTML = "";
  if (tasks.size === 0) {
    tasksEl.innerHTML = '<li class="empty">no tasks yet</li>';
    return;
  }
  const PRIO = { high: "↑", low: "↓" };
  for (const t of tasks.values()) {
    const li = document.createElement("li");
    li.className = t.status;
    const prio = PRIO[t.priority] ? `<span class="prio">${PRIO[t.priority]}</span>` : "";
    const dep =
      t.dependsOn && t.dependsOn.length
        ? `<span class="dep" title="waits for: ${esc(t.dependsOn.join(", "))}">⋯</span>`
        : "";
    li.innerHTML =
      `<span class="glyph">${TASK_GLYPH[t.status] ?? "•"}</span>${prio}` +
      `${esc(t.title)} <span class="who">${esc(t.assignee)}${t.tier ? ` · ${esc(t.tier)}` : ""}</span>${dep}`;
    tasksEl.appendChild(li);
  }
}

function renderMemory() {
  setCount("memory-count", memories.size);
  memoryEl.innerHTML = "";
  if (memories.size === 0) {
    memoryEl.innerHTML = '<li class="empty">nothing on record</li>';
    return;
  }
  for (const m of [...memories.values()].slice(-12).reverse()) {
    const li = document.createElement("li");
    li.className = m.kind;
    li.innerHTML =
      `<span class="kind">${esc(m.kind)}</span>` +
      (m.agent ? `<span class="who">${esc(m.agent)}</span> ` : "") +
      esc(short(m.text, 120));
    memoryEl.appendChild(li);
  }
}

/* ---------- render loop ---------- */
// The loop stops scheduling frames once the scene is at rest (no one walking,
// no bubbles, camera settled) and resumes on the next event or camera input —
// so an idle office costs ~no CPU instead of repainting 60fps forever.

let sleeping = false;
let settleFrames = 0;

// How fast to draw. renderer.draw() returns 0 (at rest), 1 (agents strolling, a
// huddle, a bubble — the eye can't tell 30 fps from 60 there), 2 (the camera
// is moving: full rate) or 3 (only slow effects animate — lights breathing,
// steam: 15 fps). A frame that comes too soon at level 1 or 3 is skipped, so a
// 60 Hz display draws every other frame (or every fourth) for the same picture.
const AMBIENT_FRAME_MS = 28;
const SLOW_FRAME_MS = 58;
const IDLE_ANIM_FRAME_MS = 125; // level 4: only screens / steam move (isometric view)
let lastDrawAt = 0;
let drawLevel = 0;

function frame() {
  const now = performance.now();
  const wait =
    drawLevel === 1
      ? AMBIENT_FRAME_MS
      : drawLevel === 3
        ? SLOW_FRAME_MS
        : drawLevel === 4
          ? IDLE_ANIM_FRAME_MS
          : 0;
  if (wait && now - lastDrawAt < wait) {
    requestAnimationFrame(frame);
    return;
  }
  lastDrawAt = now;
  drawLevel = renderer.draw(agents, tasks, now, requests);
  if (drawLevel) {
    settleFrames = 0;
    requestAnimationFrame(frame);
  } else if (settleFrames < 3) {
    settleFrames++; // a couple more frames so the resting image is exact
    requestAnimationFrame(frame);
  } else {
    sleeping = true;
  }
}

function wakeRender() {
  settleFrames = 0;
  if (!sleeping) return;
  sleeping = false;
  requestAnimationFrame(frame);
}

// The office is drawn by the isometric renderer (render.iso.js).
const renderer = new OfficeIsoRenderer(canvas, wakeRender, selectAgent, () => openBoard());
requestAnimationFrame(frame);

// fit the office to the space it has (and re-fit on resize / zoom / DPR change)
const viewportEl = document.getElementById("viewport");
function fitOffice() {
  const cs = getComputedStyle(viewportEl);
  const w = viewportEl.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const h = viewportEl.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  renderer.resize(w, h, window.devicePixelRatio || 1);
}
if (window.ResizeObserver) new ResizeObserver(fitOffice).observe(viewportEl);
window.addEventListener("resize", fitOffice);
fitOffice();

/* ---------- collapsible panel blocks (remembered per browser) ---------- */

/** Secondary blocks start folded until the viewer opens them once. */
const COLLAPSED_BY_DEFAULT = new Set(["usage", "memory"]);
for (const block of document.querySelectorAll(".block[data-block]")) {
  const key = `office.collapsed.${block.dataset.block}`;
  try {
    const stored = localStorage.getItem(key);
    if (stored === "1" || (stored === null && COLLAPSED_BY_DEFAULT.has(block.dataset.block))) {
      block.classList.add("collapsed");
    }
  } catch {
    /* private mode */
  }
  block.querySelector("h2").addEventListener("click", (e) => {
    if (e.target.closest(".toggle")) return; // the details checkbox lives in a heading
    const collapsed = block.classList.toggle("collapsed");
    try {
      localStorage.setItem(key, collapsed ? "1" : "0");
    } catch {
      /* private mode */
    }
  });
}

/* ---------- websocket ---------- */

let ws;
function connect() {
  ws = new WebSocket(`ws://${location.host}`);
  ws.onopen = () => {
    connEl.textContent = "online";
    connEl.className = "online";
  };
  ws.onclose = () => {
    connEl.textContent = "offline — retrying";
    connEl.className = "offline";
    setTimeout(connect, 1500);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "snapshot") {
      agents.clear();
      approvals.clear();
      plans.clear();
      tasks.clear();
      goals.clear();
      memories.clear();
      recaps.clear();
      taskReviews.clear();
      logEl.innerHTML = "";
      replaying = true;
      try {
        msg.events.forEach(handle);
      } finally {
        replaying = false;
      }
      renderApprovals();
      renderPlans();
      renderGoals();
      renderTasks();
      renderMemory();
      if (selectedAgent) selectAgent(selectedAgent);
      renderTeam();
      if (!boardEl.hidden) renderBoard();
      requestAnimationFrame(() => (logEl.scrollTop = logEl.scrollHeight));
    } else {
      handle(msg);
    }
    wakeRender(); // any event may change the scene — resume the render loop
  };
}
connect();

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

commandForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = commandInput.value.trim();
  if (!text) return;
  send({ type: "command", text, planApproval: planApprovalCheckbox.checked || undefined });
  commandInput.value = "";
});

// timeline detail toggle (remembered per browser)
try {
  logDetailsBox.checked = localStorage.getItem("office.logDetails") === "1";
} catch {
  /* private mode */
}
logEl.classList.toggle("show-details", logDetailsBox.checked);
logDetailsBox.addEventListener("change", () => {
  logEl.classList.toggle("show-details", logDetailsBox.checked);
  logEl.scrollTop = logEl.scrollHeight;
  try {
    localStorage.setItem("office.logDetails", logDetailsBox.checked ? "1" : "0");
  } catch {
    /* private mode */
  }
});

const soundBtn = document.getElementById("sound-toggle");
function paintSoundBtn() {
  soundBtn.textContent = sfx.on ? "🔊" : "🔇";
  soundBtn.title = `notification sounds: ${sfx.on ? "on" : "off"}`;
  soundBtn.classList.toggle("on", sfx.on);
}
soundBtn.addEventListener("click", () => {
  sfx.toggle();
  paintSoundBtn();
});
paintSoundBtn();
