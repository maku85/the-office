import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { Bus } from "./orchestrator/bus.ts";
import { Office } from "./orchestrator/office.ts";
import { Memory } from "./orchestrator/memory.ts";
import { AuditLog } from "./orchestrator/audit.ts";
import { Vcs } from "./orchestrator/vcs.ts";
import { PermissionBroker } from "./orchestrator/permissions.ts";
import { defaultRules } from "./orchestrator/rules.ts";
import {
  makeProviderPool,
  buildManagerProvider,
  modelForRole,
  modelForTier,
  type Provider,
} from "./llm/index.ts";
import { loadMcpServers } from "./mcp/index.ts";
import { preflight } from "./llm/preflight.ts";
import { findChrome, makeChromeLayoutChecker } from "./orchestrator/layout.ts";
import { Agent } from "./agents/agent.ts";
import { ROLES } from "./agents/roles.ts";
import { MANAGER_SENIOR, MANAGER_TIERS, MANAGER_VERIFY } from "./agents/prompts.ts";
import { toolsetFor, type ToolsetDeps } from "./tools/toolsets.ts";
import { makeRunTests } from "./tools/filesystem.ts";
import { makeAssignTask } from "./tools/assign.ts";
import { makeCreateProject } from "./tools/scaffold.ts";
import { makeMemoryTools } from "./tools/memory.ts";
import { makeHireAgent, makeHireTeam, makeDismissAgent } from "./tools/hiring.ts";
import { makeReviewTool } from "./tools/review.ts";
import { makeAskManager } from "./tools/ask.ts";
import { makeRequestFeature } from "./tools/requests.ts";
import { RequestBoard } from "./orchestrator/requests.ts";
import { makeUseSkill } from "./tools/skill.ts";
import { loadSkills } from "./skills/index.ts";
import { startSystemMonitor } from "./orchestrator/system.ts";
import { startServer } from "./server.ts";

async function main(): Promise<void> {
  await fs.mkdir(path.join(config.workspace, "projects", "demo"), { recursive: true });

  const bus = new Bus();
  const broker = new PermissionBroker(bus, defaultRules);
  const memory = new Memory(config.memoryDb, bus);
  const audit = config.audit ? new AuditLog(config.auditDb) : null;
  audit?.attach(bus);
  const vcs = await Vcs.create(config.workspace, bus, config.git);
  const skills = await loadSkills(config.skillsDirs, (level, text) =>
    bus.emit({ type: "log", level, text }),
  );
  if (skills.all.length) console.log(`skills → ${skills.all.map((s) => s.name).join(", ")}`);
  const office = new Office(bus, memory, vcs, skills);
  office.enableRecapFiles(path.join(config.workspace, ".office", "recaps"));
  const chrome = config.layout ? findChrome() : null;
  if (chrome) office.enableLayoutCheck(makeChromeLayoutChecker(chrome));
  console.log(
    `layout check: ${chrome ? `on (${path.basename(chrome)}, ${config.layoutWidths.join("/")}px)` : config.layout ? "off — no Chrome found (set OFFICE_CHROME)" : "off"}`,
  );
  const memoryTools = makeMemoryTools(memory);
  const requests = new RequestBoard(
    bus,
    memory,
    { perAgent: config.maxRequests, total: Math.max(20, config.maxRequests * 4) },
    path.join(config.workspace, ".office", "requests.json"),
  );
  const requestFeature = config.maxRequests > 0 ? makeRequestFeature(requests) : undefined;
  const providerPool = makeProviderPool();
  // resolve every tier up front: a missing API key fails at boot, not mid-goal
  try {
    for (const spec of new Set([config.modelTop, config.modelHeavy, config.modelLight])) {
      providerPool(spec);
    }
  } catch (err) {
    console.error(`[config] ${(err as Error).message}`);
    process.exit(1);
  }
  const managerProvider = buildManagerProvider(providerPool);
  office.enableReflection((prompt) =>
    managerProvider.chat([{ role: "user", content: prompt }]).then((m) => m.content ?? ""),
  );

  const providerForRole = (roleKey: string): Provider =>
    roleKey === "manager"
      ? managerProvider
      : providerPool(modelForRole(roleKey, ROLES[roleKey]?.tier));

  console.log(
    `models (${config.profile}) → manager: ${managerProvider.label}   heavy: ${config.modelHeavy}   light: ${config.modelLight}`,
  );
  console.log(
    `manager review: ${config.managerReview} · review style: ${config.reviewStyle} · max revisions: ${config.maxRevisions}`,
  );
  const roleSpecs = Object.fromEntries(
    Object.entries(config.roleModels).map(([role, spec]) => [
      `OFFICE_MODEL_${role.toUpperCase()}`,
      spec,
    ]),
  );
  for (const w of await preflight({
    "manager (top)": config.roleModels.manager || config.managerModel || config.modelTop,
    heavy: config.modelHeavy,
    light: config.modelLight,
    ...roleSpecs,
  })) {
    console.warn(`[config] ⚠ ${w}`);
    bus.emit({ type: "log", level: "warn", text: `config: ${w}` });
  }
  const overrides = Object.entries(config.roleModels);
  if (overrides.length) {
    console.log(`  role overrides → ${overrides.map(([r, m]) => `${r}:${m}`).join("  ")}`);
  }

  const mcp = await loadMcpServers(config.mcpConfig, (level, text) =>
    bus.emit({ type: "log", level, text }),
  );
  if (mcp.tools.length) {
    console.log(`mcp → ${mcp.tools.length} tool(s) from ${mcp.clients.length} server(s)`);
  }

  const common = { bus, broker, workspace: config.workspace };
  console.log(
    `run_shell: ${config.allowShell ? "ENABLED" : "disabled (set OFFICE_ALLOW_SHELL=1)"}`,
  );

  const managerDeps: ToolsetDeps = {
    memoryTools,
    mcpTools: mcp.tools,
    assignTask: makeAssignTask(office),
    createProject: makeCreateProject(),
    hireTeam: makeHireTeam(office),
    hireAgent: makeHireAgent(office),
    dismissAgent: makeDismissAgent(office),
    requestFeature,
    reviewTool: config.managerReview !== "off" ? makeReviewTool(office) : undefined,
  };
  const workerDeps: ToolsetDeps = {
    memoryTools,
    mcpTools: mcp.tools,
    reviewTool: makeReviewTool(office),
    askManager: makeAskManager(office),
    requestFeature,
    useSkill: skills.all.length ? makeUseSkill(skills) : undefined,
  };
  /** Given to developer / QA / devops only, and only when shell is allowed. */
  const runTests = makeRunTests();

  /** Build an agent from a role in the catalogue, folding in its default skills
   *  and picking the model its tier / override resolves to. */
  function buildAgent(id: string, roleKey: string, desk: string, focus?: string): Agent {
    const r = ROLES[roleKey];
    const provider = providerForRole(roleKey);
    const isManager = r.toolset === "manager";
    // a pinned role (OFFICE_MODEL_<ROLE>) keeps its model; others follow the
    // tier the manager picks per task
    const switchable = !isManager && !config.roleModels[roleKey];
    const parts = [r.systemPrompt];
    if (isManager && config.modelHeavy !== config.modelLight) parts.push(MANAGER_TIERS);
    if (isManager && config.managerReview !== "off") parts.push(MANAGER_VERIFY);
    if (isManager && config.reviewStyle === "senior") parts.push(MANAGER_SENIOR);
    const roleSkills = skills.resolve(r.skills);
    if (roleSkills) parts.push(roleSkills);
    const idx = skills.index(isManager ? undefined : [roleKey]);
    if (idx) {
      parts.push(
        isManager
          ? `Skills the team can load (tag a task with "skills: [...]"):\n${idx}`
          : `Skills you can load with use_skill:\n${idx}`,
      );
    }
    if (focus) parts.push(`Focus for this hire: ${focus}`);
    const tools = toolsetFor(r.toolset, isManager ? managerDeps : workerDeps);
    if (r.canRunTests && config.allowShell) tools.push(runTests);
    return new Agent({
      ...common,
      provider,
      id,
      role: r.role,
      blurb: focus ? `${r.blurb} — ${focus}` : r.blurb,
      desk,
      systemPrompt: parts.join("\n\n"),
      tools,
      writeRoots: r.writeRoots,
      maxTurns: r.maxTurns,
      tier: r.tier,
      providerFor: switchable ? (tier) => providerPool(modelForTier(tier)) : undefined,
    });
  }

  office.enableHiring((opts) => buildAgent(opts.id, opts.roleKey, opts.desk, opts.focus));

  const carol = buildAgent("carol", "manager", "desk_manager");
  // The office starts with just the manager; she hires per goal.
  const seed = config.seedTeam
    ? [
        buildAgent("bob", "developer", "desk_dev"),
        buildAgent("alice", "researcher", "desk_research"),
      ]
    : [];

  office.setTeam({ manager: carol, workers: seed });
  for (const agent of [carol, ...seed]) agent.register();
  console.log(
    `team: carol + ${seed.length ? seed.map((a) => a.id).join(", ") : "(hires per goal)"}`,
  );
  memory.replayBlackboard();

  const stopSystemMonitor = startSystemMonitor(bus);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      stopSystemMonitor();
      memory.close();
      audit?.close();
      mcp.clients.forEach((c) => c.stop());
      process.exit(0);
    });
  }

  startServer(
    config.port,
    config.host,
    bus,
    broker,
    (text, opts) => office.submitGoal(text, opts),
    (goalId) => void office.undoGoal(goalId),
    audit,
    (requestId, approved, feedback) => office.resolvePlan(requestId, approved, feedback),
    (id, status, answer) => requests.decide(id, status, answer),
  );
  requests.replay();

  if (config.autoTask) {
    setTimeout(() => {
      office.submitGoal(
        "Produce projects/demo/overview.md: a concise overview of what this local " +
          "AI office project is for and how it is structured.",
      );
    }, 1500);
  }
}

void main();
