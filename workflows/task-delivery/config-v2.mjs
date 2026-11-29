import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const directory = dirname(fileURLToPath(import.meta.url));
const roleNames = ["analyst", "researcher", "builder", "reviewer"];
const Text = Schema.String.check(Schema.isPattern(/\S/));
const TaskId = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
// These counts allocate concurrent analysis calls or durable lanes at startup.
const MAX_AGENTS_PER_STAGE = 32;
const Count = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(MAX_AGENTS_PER_STAGE));
const Agents = Schema.Struct({ analysts: Count, workers: Count, reviewers: Count });

export const Input = Schema.Struct({
  project: Text,
  request: Text,
  agents: Schema.optional(Schema.Struct({
    analysts: Schema.optional(Count),
    workers: Schema.optional(Count),
    reviewers: Schema.optional(Count),
  })),
});

export const Task = Schema.Struct({
  id: TaskId,
  role: Schema.Literals(["researcher", "builder"]),
  assignment: Text,
  deliverable: Text,
  acceptance: Text,
  dependsOn: Schema.Array(TaskId),
  paths: Schema.Array(Text),
});
export const Plan = Schema.Struct({ tasks: Schema.Array(Task), blockedReason: Schema.String });
export const WorkReport = Schema.Struct({
  status: Schema.Literals(["done", "blocked"]),
  summary: Text,
  evidence: Schema.NonEmptyArray(Text),
  gaps: Schema.Array(Text),
});
export const Finding = Schema.Struct({
  status: Schema.Literals(["pass", "rework", "blocked"]),
  evidence: Text,
  followups: Schema.Array(Task),
  waitFor: Schema.Array(TaskId),
});
export const Decision = Schema.Struct({
  status: Schema.Literals(["pass", "more", "blocked"]),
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
    model: Schema.NullOr(Model),
    thinking: Text,
    skills: Schema.Array(skill),
    ...fields,
  });
  return Schema.Struct(Object.fromEntries(roleNames.map((name) => [name, profile])));
}

const RolesConfig = profilesWith(Text, { managedSkills: Schema.optional(Schema.Record(Text, Text)) });
export const Snapshot = Schema.Struct({
  agents: Agents,
  profiles: profilesWith(Schema.Struct({ path: Text, content: Text })),
});

async function readConfig(filename, schema) {
  const json = JSON.parse(await readFile(resolve(directory, filename), "utf8"));
  return Schema.decodeUnknownSync(schema)(json);
}

function roleInstructions(profile) {
  const choices = Object.entries(profile.managedSkills ?? {});
  if (!choices.length) return profile.thinking;
  return [
    profile.thinking,
    "按当前子任务和实际交付物选择下列技能。只使用当前智能体会话已启用、可见的同名技能；符合条件时，通过该智能体的技能工具或其公布的 SKILL.md 入口读取并使用。",
    "优先选最贴切的一项，只在需要不同专业能力时组合。未匹配或当前智能体未启用时，沿用角色指引。分析、调研和验收仅执行只读步骤。按工作流要求的结构提交结果。",
    ...choices.map(([name, when]) => "- " + name + "：" + when),
  ].join("\n");
}

// Call inside a T3.step so a resumed run receives the original role instructions and pool sizes.
export async function loadSnapshot() {
  const [roles, agents] = await Promise.all([
    readConfig("roles-v2.json", RolesConfig),
    readConfig("scheduling.json", Agents),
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
    // Freeze the role's selection rules in the existing v2 snapshot shape.
    profiles[name] = { model: profile.model, thinking: roleInstructions(profile), skills };
  }
  return { agents, profiles };
}

export function makeLaunch(project, request, snapshot) {
  return (name, role, instructions, returns) => {
    const profile = snapshot.profiles[role];
    const readOnly = role !== "builder";
    const skills = profile.skills.map(({ path, content }) => "技能来源 " + path + "\n" + content);
    const modeInstructions = readOnly
      ? "本步骤只读，以结构化回报交付结论和证据。即使角色技能提到编写文件，需要落盘的交付物也应由 builder 负责。"
      : "在当前项目完成分派的本地交付物，保留用户已有改动。";
    return T3.agent(name, {
      project,
      workspace: { type: "root" },
      ...(profile.model ? { model: profile.model } : {}),
      interactionMode: readOnly ? "plan" : "default",
      timeout: "1 hour",
      returns,
      brief: [
        "你在本地项目担任 " + role + "。遵循项目规则和用户的任务范围。",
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
