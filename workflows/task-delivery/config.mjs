import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const directory = dirname(fileURLToPath(import.meta.url));
export const roleNames = ["analyst", "builder", "tester", "reviewer"];
const stageNames = { analyst: "需求分析", builder: "执行", tester: "测试", reviewer: "验收" };

export const Text = Schema.String.check(Schema.isPattern(/\S/));
export const TaskId = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
export const RuntimeModeValue = Schema.Literals(["full-access", "auto", "auto-accept-edits", "approval-required"]);
export const RuntimeMode = Schema.NullOr(RuntimeModeValue);

// Upper bounds for concurrent durable lanes and optional per-task rework protection.
const MAX_AGENTS_PER_STAGE = 32;
const MAX_TASK_ATTEMPTS = 32;
export const Count = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(MAX_AGENTS_PER_STAGE));
export const MaxAttempts = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(MAX_TASK_ATTEMPTS));

const agentCounts = {
  analysts: Count,
  workers: Count,
  testers: Count,
  reviewers: Count,
  maxAttempts: Schema.optional(MaxAttempts),
  runtimeMode: Schema.optional(RuntimeMode),
};
export const Agents = Schema.Struct(agentCounts);
const Scheduling = Schema.Struct({
  analysts: Count,
  workers: Count,
  testers: Schema.optional(Count),
  reviewers: Count,
  maxAttempts: Schema.optional(MaxAttempts),
  runtimeMode: Schema.optional(RuntimeMode),
});

export const Input = Schema.Struct({
  project: Text,
  request: Text,
  agents: Schema.optional(Schema.Struct({
    analysts: Schema.optional(Count),
    workers: Schema.optional(Count),
    testers: Schema.optional(Count),
    reviewers: Schema.optional(Count),
    maxAttempts: Schema.optional(MaxAttempts),
    runtimeMode: Schema.optional(RuntimeMode),
  })),
});

export const Model = Schema.Struct({
  instanceId: Text,
  model: Text,
  options: Schema.optional(Schema.Array(Schema.Struct({ id: Text, value: Schema.String }))),
});

// Managed skills can be written as { "skill-name": "condition or empty string" } or ["skill-name"].
export const ManagedSkillsInput = Schema.Union([
  Schema.Record(Text, Schema.String),
  Schema.Array(Text),
]);

const StageRoleOverride = Schema.Struct({
  inherit: Schema.optional(Schema.Literals(roleNames)),
  add: Schema.optional(ManagedSkillsInput),
  remove: Schema.optional(Schema.Array(Text)),
});

const WritingStageSkills = Schema.Struct({
  skills: Schema.Array(Text),
});

const CustomSkillSource = Schema.Struct({
  repo: Text,
  ref: Schema.optional(Text),
  subdir: Schema.optional(Schema.String),
  files: Schema.optional(Schema.Array(Text)),
});

function profilesWith(skill, fields = {}) {
  const profile = Schema.Struct({
    displayName: Schema.optional(Text),
    model: Schema.NullOr(Model),
    thinking: Text,
    skills: Schema.Array(skill),
    ...fields,
  });
  return Schema.Struct(Object.fromEntries(roleNames.map((name) => [name, profile])));
}

export const RolesConfig = Schema.Struct({
  ...profilesWith(Text, {
    model: Schema.optional(Schema.NullOr(Model)),
    managedSkills: Schema.optional(ManagedSkillsInput),
  }).fields,
  stageSkills: Schema.optional(Schema.Struct({
    integrationTesting: Schema.optional(StageRoleOverride),
    finalAcceptance: Schema.optional(StageRoleOverride),
    dispatchWriting: Schema.optional(WritingStageSkills),
    gitWriting: Schema.optional(WritingStageSkills),
  })),
  skillSources: Schema.optional(Schema.Record(Text, CustomSkillSource)),
});

export const Snapshot = Schema.Struct({
  agents: Agents,
  profiles: profilesWith(Schema.Struct({ path: Text, content: Text })),
  stageThinking: Schema.Struct({
    integrationTesting: Text,
    finalAcceptance: Text,
  }),
  writingSkills: Schema.Struct({
    dispatchWriting: Schema.Array(Text),
    gitWriting: Schema.Array(Text),
  }),
});

export function normalizeManagedSkills(input) {
  if (!input) return {};
  if (Array.isArray(input)) {
    return Object.fromEntries(input.map((name) => [name.trim(), ""]));
  }
  const out = {};
  for (const [name, condition] of Object.entries(input)) {
    out[name.trim()] = typeof condition === "string" ? condition.trim() : "";
  }
  return out;
}

export function resolveStageManagedSkills(roles, target) {
  if (roleNames.includes(target)) {
    return normalizeManagedSkills(roles[target]?.managedSkills);
  }
  const defaults = { integrationTesting: "tester", finalAcceptance: "reviewer" };
  const override = roles.stageSkills?.[target];
  const baseRole = override?.inherit ?? defaults[target];
  const merged = baseRole ? { ...normalizeManagedSkills(roles[baseRole]?.managedSkills) } : {};
  for (const removed of override?.remove ?? []) {
    delete merged[removed.trim()];
  }
  Object.assign(merged, normalizeManagedSkills(override?.add));
  return merged;
}

export function resolveWritingSkills(roles, stage) {
  const configured = roles.stageSkills?.[stage]?.skills;
  if (Array.isArray(configured)) {
    return [...new Set(configured.map((s) => s.trim()).filter(Boolean))];
  }
  return ["qu-ai-wei"];
}

async function readConfig(filename, schema) {
  const raw = await readFile(resolve(directory, filename), "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(filename + " 不是合法的 JSON：" + error.message, { cause: error });
  }
  return Schema.decodeUnknownSync(schema)(parsed);
}

export function readRolesConfig() {
  return readConfig("roles.json", RolesConfig);
}

export function resolveSkillEntryPath(entry) {
  return entry.startsWith("~/")
    ? resolve(homedir(), entry.slice(2))
    : resolve(directory, entry);
}

const skillBoundaryRule = "仅在当前子任务满足条件时读取最贴切的技能文件，不满足时跳过；外部技能若提及写文件或向用户提问，须服从本阶段权限（只读阶段禁止改动项目文件）并按本工作流要求的结构化字段返回。";

function buildThinking(baseThinking, managedMap, verifiedPrompts, promptKey) {
  if (verifiedPrompts != null) {
    const verified = verifiedPrompts[promptKey];
    return verified ? [baseThinking, verified, skillBoundaryRule].join("\n\n") : baseThinking;
  }
  const choices = Object.entries(managedMap);
  if (!choices.length) return baseThinking;
  return [
    baseThinking,
    "按当前子任务和实际交付物按需选用下列技能：",
    ...choices.map(([name, when]) => "- " + name + (when ? "：" + when : "")),
    skillBoundaryRule,
  ].join("\n");
}

// Call inside a T3.step so a resumed run retains its initial role instructions and pool limits.
export async function loadSnapshot(verifiedSkills) {
  const [roles, scheduling] = await Promise.all([
    readRolesConfig(),
    readConfig("scheduling.json", Scheduling),
  ]);
  const profiles = {};
  for (const name of roleNames) {
    const profile = roles[name];
    const skills = await Promise.all(profile.skills.map(async (entry) => {
      const path = resolveSkillEntryPath(entry);
      return { path, content: await readFile(path, "utf8") };
    }));
    const managedMap = resolveStageManagedSkills(roles, name);
    profiles[name] = {
      ...(profile.displayName ? { displayName: profile.displayName.trim() } : {}),
      model: profile.model ?? null,
      thinking: buildThinking(profile.thinking, managedMap, verifiedSkills, name),
      skills,
    };
  }
  const integrationBase = roles.stageSkills?.integrationTesting?.inherit ?? "tester";
  const finalBase = roles.stageSkills?.finalAcceptance?.inherit ?? "reviewer";
  const stageThinking = {
    integrationTesting: buildThinking(
      roles[integrationBase].thinking,
      resolveStageManagedSkills(roles, "integrationTesting"),
      verifiedSkills,
      "integrationTesting",
    ),
    finalAcceptance: buildThinking(
      roles[finalBase].thinking,
      resolveStageManagedSkills(roles, "finalAcceptance"),
      verifiedSkills,
      "finalAcceptance",
    ),
  };
  const writingSkills = {
    dispatchWriting: resolveWritingSkills(roles, "dispatchWriting"),
    gitWriting: resolveWritingSkills(roles, "gitWriting"),
  };
  return {
    agents: {
      ...scheduling,
      testers: scheduling.testers ?? 10,
      runtimeMode: scheduling.runtimeMode === undefined ? "full-access" : scheduling.runtimeMode,
    },
    profiles,
    stageThinking,
    writingSkills,
  };
}

export function roleLabel(snapshot, role, slot) {
  const name = snapshot.profiles[role].displayName ?? stageNames[role];
  return slot ? name + " " + String(slot).padStart(2, "0") : name;
}

export function makeLaunch(project, request, snapshot, formatRole = roleLabel) {
  return (
    name,
    role,
    instructions,
    returns,
    {
      slot,
      subject,
      handoff,
      model = snapshot.profiles[role].model,
      thinking = snapshot.profiles[role].thinking,
      runtimeMode = snapshot.agents.runtimeMode,
    } = {},
  ) => {
    const profile = snapshot.profiles[role];
    const identity = formatRole(snapshot, role, slot);
    const readOnly = role === "analyst" || role === "reviewer";
    const skills = profile.skills.map(({ path, content }) => "技能来源 " + path + "\n" + content);
    const modeInstructions = {
      analyst: "只读查证需求和项目依据，禁止修改项目工作区文件。对能根据项目代码与行业惯例自主定夺的细节直接收敛拍板，将结论、工程命令、证据、假设和任务清单写入结构化回报。",
      builder: "在当前项目完成分派的本地交付物，严格限定在声明的 paths 内，保留用户和其他任务的改动，执行工程门禁自检并覆盖正常态、空态与异常处理。",
      tester: "可运行与本项有关的测试命令、查阅交付物。需写缓存、样本或测试产物时使用系统临时目录并在测试后清理，关闭临时服务进程，保持工作区原样。",
      reviewer: "只读验收，禁止修改工作区或执行暂存/提交。独立对照原始需求、代码规范、上下游契约、隔离 Git 差异及测试记录给出结论。",
    }[role];
    return T3.agent(name, {
      project,
      title: identity + (subject ? " · " + subject : ""),
      workspace: { type: "root" },
      ...(model ? { model } : {}),
      ...(runtimeMode ? { runtimeMode } : {}),
      interactionMode: readOnly ? "plan" : "default",
      timeout: "2 hours",
      returns,
      brief: [
        ...(handoff ? [handoff] : []),
        "你在本流程中的显示名为「" + identity + "」，职责为 " + stageNames[role] + "。遵循项目规则和用户的任务范围。",
        "思考指引：" + thinking,
        ...skills,
        "技能内的相对文件路径相对于该技能文件的目录。",
        modeInstructions,
        "原始需求：\n" + request,
        instructions,
      ].join("\n\n"),
    });
  };
}
