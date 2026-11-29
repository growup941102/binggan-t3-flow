import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const { workflow, step, agent, stop, title } = T3;
const Text = Schema.String.check(Schema.isPattern(/\S/));
const roles = ["analyst", "researcher", "builder", "reviewer"];
const configFile = fileURLToPath(new URL("./task-delivery/roles-v2.json", import.meta.url));

const Model = Schema.Struct({
  instanceId: Text,
  model: Text,
  options: Schema.optional(Schema.Array(Schema.Struct({ id: Text, value: Schema.String }))),
});

function profileSchema(skills) {
  const profile = Schema.Struct({ model: Schema.NullOr(Model), thinking: Text, skills });
  return Schema.Struct(Object.fromEntries(roles.map((role) => [role, profile])));
}

const Config = profileSchema(Schema.Array(Text));
const Profiles = profileSchema(Schema.Array(Schema.Struct({ path: Text, content: Text })));

// The journal stores the instructions actually used, including after a server restart.
async function loadProfiles() {
  const config = Schema.decodeUnknownSync(Config)(JSON.parse(await readFile(configFile, "utf8")));
  const profiles = {};
  for (const role of roles) {
    const skills = [];
    for (const entry of config[role].skills) {
      const path = entry.startsWith("~/")
        ? resolve(homedir(), entry.slice(2))
        : resolve(dirname(configFile), entry);
      skills.push({ path, content: await readFile(path, "utf8") });
    }
    profiles[role] = { ...config[role], skills };
  }
  return profiles;
}

const Task = Schema.Struct({
  role: Schema.Literals(["researcher", "builder"]),
  assignment: Text,
  deliverable: Text,
  acceptance: Text,
});
const Plan = Schema.Struct({ tasks: Schema.Array(Task), blockedReason: Schema.String });
const WorkReport = Schema.Struct({
  status: Schema.Literals(["done", "blocked"]),
  summary: Text,
  evidence: Schema.NonEmptyArray(Text),
});
const Finding = Schema.Struct({
  status: Schema.Literals(["pass", "rework", "blocked"]),
  evidence: Text,
});

const format = (data) => JSON.stringify(data, null, 2);
const taskKey = (index) => "task" + (index + 1);

export default workflow(
  "task-delivery",
  { version: 1, payload: Schema.Struct({ project: Text, request: Text }), concurrency: 1 },
  Effect.fn(function* ({ project, request }) {
    yield* title(request.trim().slice(0, 100));
    const profiles = yield* step("load-profiles", { returns: Profiles }, Effect.tryPromise(loadProfiles));

    function launch(name, role, instructions, returns) {
      const profile = profiles[role];
      const skills = profile.skills.map(({ path, content }) => "技能文件 " + path + "\n" + content);
      return agent(name, {
        project,
        workspace: { type: "root" },
        ...(profile.model ? { model: profile.model } : {}),
        interactionMode: role === "analyst" || role === "reviewer" ? "plan" : "default",
        timeout: "1 hour",
        brief: [
          "你在本地项目中担任 " + role + "。遵循项目规则，保留用户已有改动，按本次授权范围工作。",
          "本流程交付本地文件或结构化结论。按下方角色技能执行，相对引用以对应技能文件所在目录为准。",
          "思考指引：" + profile.thinking,
          ...skills,
          "用户的原始需求：\n" + request,
          instructions,
        ].join("\n\n"),
        returns,
      });
    }

    const { value: plan } = yield* launch("analyze", "analyst", [
      "分析需求与项目现状。仅分析，交付有序任务清单，不修改项目文件。",
      "每项填写 role、assignment、deliverable、acceptance。后续任务可用编号引用前置任务。",
      "按依赖从前往后排列。若有足够信息，blockedReason 留空；缺少决定性输入时说明具体缺口。",
    ].join("\n"), Plan);
    if (plan.blockedReason.trim()) return yield* stop("需求分析受阻：" + plan.blockedReason);
    if (!plan.tasks.length) return yield* stop("分析未给出可执行任务，见 analyze 步骤。");

    const handoffs = [];
    const threads = [];
    for (const [index, task] of plan.tasks.entries()) {
      const key = taskKey(index);
      const result = yield* launch("work-" + (index + 1), task.role, [
        "本项任务 " + key + "：\n" + format(task),
        "上游交接：\n" + format(handoffs),
        "完成后返回 done 和可复核证据；受阻时返回 blocked、缺失条件和已检查的位置。",
      ].join("\n\n"), WorkReport);
      if (result.value.status === "blocked") return yield* stop(key + " 受阻：" + result.value.summary);
      handoffs.push({ key, task, report: result.value });
      threads.push(result.thread);
    }

    // A fixed field for each task makes an omitted verdict fail schema validation.
    const reviewFields = { request: Finding };
    for (const { key } of handoffs) reviewFields[key] = Finding;
    const Review = Schema.Struct(reviewFields);
    let integration = null;
    for (let round = 1; round <= 2; round++) {
      const { value: review } = yield* launch("review-" + round, "reviewer", [
        "独立验收，保持交付物原样。直接检查文件、来源或可观察的行为。",
        "request 核对完整原始需求，包括分析阶段可能遗漏的要求。其余字段分别核对同名任务的验收条件。",
        "每项给出 pass、rework 或 blocked 和具体证据，需返工时写清差距与复验方法。",
        "任务与最新交接：\n" + format(handoffs),
        ...(integration ? ["整体返工交接：\n" + format(integration)] : []),
      ].join("\n\n"), Review);

      const failures = Object.entries(review).filter(([, item]) => item.status !== "pass");
      if (!failures.length) return { request, tasks: handoffs, integration, review, rounds: round };
      if (round === 2 || failures.some(([, item]) => item.status === "blocked")) {
        return yield* stop("验收未通过：" + failures.map(([key, item]) => key + " " + item.evidence).join("\n"));
      }

      for (const [index, handoff] of handoffs.entries()) {
        const finding = review[handoff.key];
        if (finding.status !== "rework") continue;
        const { value: report } = yield* agent("fix-" + (index + 1), {
          thread: threads[index],
          brief: [
            "继续原任务，按验收意见返工并更新交接。复查实际产物和上下游依赖。",
            "本项验收意见：" + finding.evidence,
            "整体核验：" + format(review.request),
            "各任务当前交接：\n" + format(handoffs),
          ].join("\n\n"),
          timeout: "1 hour",
          returns: WorkReport,
        });
        if (report.status === "blocked") return yield* stop(handoff.key + " 返工受阻：" + report.summary);
        handoff.report = report;
      }
      if (review.request.status === "rework") {
        const result = yield* launch("integration-fix", "builder", [
          "复核最新交接，补齐原始需求在整体交付上的缺口。已修复的问题直接核验并记录证据。",
          "整体验收意见：" + review.request.evidence,
          "最新交接：\n" + format(handoffs),
        ].join("\n\n"), WorkReport);
        integration = result.value;
        if (integration.status === "blocked") return yield* stop("整体返工受阻：" + integration.summary);
      }
    }
  }),
);
