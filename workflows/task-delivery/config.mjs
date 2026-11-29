import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const directory = dirname(fileURLToPath(import.meta.url));
const roleNames = ["analyst", "builder", "tester", "reviewer"];
const stageNames = { analyst: "需求分析", builder: "执行", tester: "测试", reviewer: "验收" };
const Text = Schema.String.check(Schema.isPattern(/\S/));
const TaskId = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
// These counts allocate concurrent analysis calls or durable lanes at startup.
const MAX_AGENTS_PER_STAGE = 32;
const Count = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(MAX_AGENTS_PER_STAGE));
const agentCounts = { analysts: Count, workers: Count, testers: Count, reviewers: Count };
const Agents = Schema.Struct(agentCounts);
const Scheduling = Schema.Struct({ ...agentCounts, testers: Schema.optional(Count) });

export const Input = Schema.Struct({
  project: Text,
  request: Text,
  agents: Schema.optional(Schema.Struct({
    analysts: Schema.optional(Count),
    workers: Schema.optional(Count),
    testers: Schema.optional(Count),
    reviewers: Schema.optional(Count),
  })),
});

export const Task = Schema.Struct({
  id: TaskId,
  role: Schema.Literal("builder"),
  assignment: Text,
  deliverable: Text,
  acceptance: Text,
  dependsOn: Schema.Array(TaskId),
  paths: Schema.Array(Text),
});
export const Analysis = Schema.Struct({
  summary: Text,
  evidence: Schema.NonEmptyArray(Text),
  assumptions: Schema.Array(Text),
});
export const Plan = Schema.Struct({
  analysis: Analysis,
  tasks: Schema.Array(Task),
  blockedReason: Schema.String,
});
export const RevisedPlan = Schema.Struct({
  ...Plan.fields,
  reopen: Schema.Array(TaskId),
});
export const WorkReportV3 = Schema.Struct({
  status: Schema.Literals(["done", "blocked"]),
  summary: Text,
  evidence: Schema.NonEmptyArray(Text),
  gaps: Schema.Array(Text),
});
export const WorkReport = Schema.Struct({
  ...WorkReportV3.fields,
  changedFiles: Schema.Array(Text),
  retractFiles: Schema.optional(Schema.Array(Text)),
});
export const TestResult = Schema.Struct({
  status: Schema.Literals(["pass", "rework", "blocked"]),
  evidence: Text,
  checks: Schema.NonEmptyArray(Schema.Struct({ check: Text, expected: Text, actual: Text })),
  prerequisites: Schema.optional(Schema.Array(Task)),
  waitFor: Schema.optional(Schema.Array(TaskId)),
});
export const Finding = Schema.Struct({
  status: Schema.Literals(["pass", "rework", "blocked"]),
  evidence: Text,
  followups: Schema.Array(Task),
  waitFor: Schema.Array(TaskId),
});
export const Decision = Schema.Struct({
  status: Schema.Literals(["pass", "more", "analyze", "blocked"]),
  evidence: Text,
  tasks: Schema.Array(Task),
  reopen: Schema.Array(TaskId),
});

const Model = Schema.Struct({
  instanceId: Text,
  model: Text,
  options: Schema.optional(Schema.Array(Schema.Struct({ id: Text, value: Schema.String }))),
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

const RolesConfig = profilesWith(Text, {
  model: Schema.optional(Schema.NullOr(Model)), // Older role files may still carry their original selection.
  managedSkills: Schema.optional(Schema.Record(Text, Text)),
});
export const Snapshot = Schema.Struct({
  agents: Agents,
  profiles: profilesWith(Schema.Struct({ path: Text, content: Text })),
});

async function readConfig(filename, schema) {
  const json = JSON.parse(await readFile(resolve(directory, filename), "utf8"));
  return Schema.decodeUnknownSync(schema)(json);
}

function roleInstructions(profile, verifiedSkills) {
  if (verifiedSkills) return [profile.thinking, verifiedSkills].join("\n\n");
  const choices = Object.entries(profile.managedSkills ?? {});
  if (!choices.length) return profile.thinking;
  return [
    profile.thinking,
    "按当前子任务和实际交付物选择下列技能。只使用当前智能体会话已启用、可见的同名技能；符合条件时，通过该智能体的技能工具或其公布的 SKILL.md 入口读取并使用。",
    "优先选最贴切的一项，只在需要不同专业能力时组合。未匹配或当前智能体未启用时，沿用角色指引。遵循本阶段的权限，以工作流要求的结构提交结果。",
    ...choices.map(([name, when]) => "- " + name + "：" + when),
  ].join("\n");
}

// Call inside a T3.step so a resumed run receives the original role instructions and pool sizes.
export async function loadSnapshot(verifiedSkills) {
  const [roles, agents] = await Promise.all([
    readConfig("roles.json", RolesConfig),
    readConfig("scheduling.json", Scheduling),
  ]);
  const profiles = {};
  for (const name of roleNames) {
    const profile = roles[name];
    const skills = [];
    for (const entry of profile.skills) {
      const path = entry.startsWith("~/")
        ? resolve(homedir(), entry.slice(2))
        : resolve(directory, entry);
      skills.push({ path, content: await readFile(path, "utf8") });
    }
    // Freeze the selection rules and skill contents for this run.
    profiles[name] = {
      ...(profile.displayName ? { displayName: profile.displayName.trim() } : {}),
      model: profile.model ?? null, thinking: roleInstructions(profile, verifiedSkills?.[name]), skills,
    };
  }
  return { agents: { ...agents, testers: agents.testers ?? 10 }, profiles };
}

export function roleLabelV3(snapshot, role, slot) {
  const displayName = snapshot.profiles[role].displayName;
  const stage = stageNames[role] + (slot ? " " + String(slot).padStart(2, "0") : "");
  return displayName ? displayName + " · " + stage : stage;
}

export function roleLabel(snapshot, role, slot) {
  const name = snapshot.profiles[role].displayName ?? stageNames[role];
  return slot ? name + " " + String(slot).padStart(2, "0") : name;
}

export function makeLaunch(project, request, snapshot, formatRole = roleLabel) {
  return (name, role, instructions, returns, { slot, subject, handoff, model = snapshot.profiles[role].model } = {}) => {
    const profile = snapshot.profiles[role];
    const identity = formatRole(snapshot, role, slot);
    const readOnly = role === "analyst" || role === "reviewer";
    const skills = profile.skills.map(({ path, content }) => "技能来源 " + path + "\n" + content);
    const modeInstructions = {
      analyst: "只读查证需求和项目依据。将结论、证据、假设和任务清单写入结构化回报。",
      builder: "在当前项目完成分派的本地交付物，保留用户已有改动。",
      tester: "可运行与本项有关的测试命令、查阅交付物。需写缓存、样本或测试产物时使用临时目录或临时副本。保留交付物原样，把复现信息交回执行者修复。",
      reviewer: "只读验收。独立对照原始需求、分析证据及交付物，记录实际核验依据。",
    }[role];
    return T3.agent(name, {
      project,
      title: identity + (subject ? " · " + subject : ""),
      workspace: { type: "root" },
      ...(model ? { model } : {}),
      interactionMode: readOnly ? "plan" : "default",
      timeout: "1 hour",
      returns,
      brief: [
        ...(handoff ? [handoff] : []),
        "你在本流程中的显示名为「" + identity + "」，职责为 " + stageNames[role] + "。遵循项目规则和用户的任务范围。",
        "思考指引：" + profile.thinking,
        ...skills,
        "技能内的相对文件路径相对于该技能文件的目录。",
        modeInstructions,
        "原始需求：\n" + request,
        instructions,
      ].join("\n\n"),
    });
  };
}
