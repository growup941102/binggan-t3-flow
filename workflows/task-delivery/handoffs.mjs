import { Text } from "./config.mjs";
import { loadEditingSkills } from "./editing-skill.mjs";

const MAX_EDIT_ATTEMPTS = 3;
const marker = "{{target}}";
const invalidLine = /[\r\n\0\u2028\u2029]/u;

const ActionEdit = Schema.Struct({
  position: Schema.Int,
  target: Text,
  change: Text,
  outcome: Text,
});

const HandoffBatch = Schema.Struct({
  items: Schema.Array(Schema.Struct({
    id: Text,
    title: Text,
    reason: Text,
    actions: Schema.NonEmptyArray(ActionEdit),
    test: Text,
    review: Text,
  })),
  blocked: Schema.Literals(["", "sensitive", "unclear"]),
});

// Delimit with a longer backtick run if the original symbol contains backticks.
export function inlineTarget(target) {
  const clean = target.trim();
  const width = Math.max(0, ...(clean.match(/`+/g) ?? []).map((run) => run.length)) + 1;
  const delimiter = "`".repeat(width);
  const padding = clean.startsWith("`") || clean.endsWith("`") ? " " : "";
  return delimiter + padding + clean + padding + delimiter;
}

function formatBullet(actionText, outcomeText) {
  const action = actionText.trim();
  const result = outcomeText.trim();
  const comma = /[，,。.!！?？；;]$/u.test(action) ? "" : "，";
  const period = /[。.!！?？]$/u.test(result) ? "" : "。";
  return "- " + action + comma + result + period;
}

function renderActionLine(draftTarget, changeRaw, outcomeRaw) {
  if (invalidLine.test(changeRaw) || invalidLine.test(outcomeRaw) || outcomeRaw.includes(marker)) {
    return { error: "change 或 outcome 含有换行符，或 outcome 误含 {{target}}" };
  }
  const formattedTarget = inlineTarget(draftTarget);
  const parts = changeRaw.split(marker);
  if (parts.length === 2) {
    return { line: formatBullet(changeRaw.trim().replace(marker, () => formattedTarget), outcomeRaw) };
  }
  if (parts.length > 2) {
    return { error: "change 中出现了多次 {{target}}，每条最多只能出现一次" };
  }
  const trimmedTarget = draftTarget.trim();
  if (changeRaw.includes(formattedTarget)) {
    return { line: formatBullet(changeRaw, outcomeRaw) };
  }
  if (trimmedTarget && changeRaw.includes(trimmedTarget)) {
    return { line: formatBullet(changeRaw.replace(trimmedTarget, () => formattedTarget), outcomeRaw) };
  }
  return { error: "change 缺少 {{target}} 占位符（原 target 为 " + JSON.stringify(trimmedTarget) + "）" };
}

function renderWork(task, edit) {
  if (edit.actions.length !== task.actions.length) {
    return { error: "任务 " + task.id + " 的 actions 数量不匹配（期望 " + task.actions.length + " 条，实际 " + edit.actions.length + " 条）" };
  }
  const bullets = [];
  for (const [index, draft] of task.actions.entries()) {
    const entry = edit.actions[index];
    if (entry.position !== index + 1) {
      return { error: "任务 " + task.id + " 第 " + (index + 1) + " 条动作的 position 须为 " + (index + 1) };
    }
    if (entry.target.trim() !== draft.target.trim()) {
      return { error: "任务 " + task.id + " 第 " + (index + 1) + " 条动作的 target 与原稿不一致" };
    }
    const rendered = renderActionLine(draft.target, entry.change, entry.outcome);
    if (rendered.error) {
      return { error: "任务 " + task.id + " 第 " + (index + 1) + " 条动作无效：" + rendered.error };
    }
    bullets.push(rendered.line);
  }
  return { work: bullets.join("\n") };
}

export function validateHandoffEdits(tasks, edits) {
  const drafts = new Map(tasks.map((task) => [task.id, task]));
  if (edits.length !== drafts.size) {
    return { error: "返回的任务数量（" + edits.length + "）与待润色任务数量（" + drafts.size + "）不一致。" };
  }
  const byId = new Map();
  for (const item of edits) {
    const { id, title, reason, test, review } = item;
    if (!drafts.has(id)) return { error: "出现了未知任务 ID：" + id };
    if (byId.has(id)) return { error: "重复返回了任务 ID：" + id };
    const cleanTitle = title.trim();
    if (!cleanTitle || invalidLine.test(cleanTitle) || cleanTitle.length > 60) {
      return { error: "任务 " + id + " 的标题须为单行且不超过 60 个字符。" };
    }
    const rendered = renderWork(drafts.get(id), item);
    if (rendered.error) return { error: rendered.error };
    byId.set(id, {
      splitReason: reason.trim(),
      handoff: { title: cleanTitle, work: rendered.work, test: test.trim(), review: review.trim() },
    });
  }
  return { tasks: tasks.map((task) => ({ ...task, ...byId.get(task.id) })) };
}

// Deterministic rendering used when dispatchWriting skills are disabled or after retry exhaustion.
export function fallbackHandoffs(tasks) {
  return tasks.map((task) => {
    const rawTitle = task.deliverable.replace(/[\r\n\u2028\u2029]+/gu, " ").trim();
    const title = rawTitle.length > 60 ? rawTitle.slice(0, 59) + "…" : rawTitle;
    const work = task.actions.map((action) => {
      const target = inlineTarget(action.target);
      const change = action.change.trim();
      const prefix = change.includes(action.target.trim())
        ? change.replace(action.target.trim(), () => target)
        : "在 " + target + " " + change;
      return formatBullet(prefix, action.outcome);
    }).join("\n");
    const criteriaText = Array.isArray(task.criteria) && task.criteria.length
      ? task.criteria.map((c) => c.trim()).join("；")
      : task.acceptance.trim();
    const expParts = [
      criteriaText,
      task.experience?.ui ? "UI 检查：" + task.experience.ui.trim() : "",
      task.experience?.ux ? "UX 检查：" + task.experience.ux.trim() : "",
    ].filter(Boolean);
    return {
      ...task,
      splitReason: task.splitReason.trim(),
      handoff: {
        title: title || task.id,
        work,
        test: expParts.join("；"),
        review: "核对交付物（" + task.deliverable.trim() + "）及具体条目：" + criteriaText,
      },
    };
  });
}

export function editHandoffs({ name, thread, tasks, newThread, skillNames = ["qu-ai-wei"], project }) {
  const ids = tasks.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) {
    return Effect.succeed({
      tasks: [],
      needsRevision: true,
      blockedReason: "同批任务含有重复 ID，请合并同一交付或为不同交付分配各自的 ID。",
    });
  }
  return Effect.gen(function* () {
    if (!tasks.length) return { tasks, blockedReason: "" };
    if (!skillNames.length) {
      return { tasks: fallbackHandoffs(tasks), blockedReason: "" };
    }
    const skills = yield* T3.step(
      name + "-skill",
      { returns: Schema.Json },
      Effect.tryPromise(() => loadEditingSkills(skillNames, project)),
    );
    if (!skills.length) {
      return { tasks: fallbackHandoffs(tasks), blockedReason: "" };
    }
    const skillBlocks = skills.flatMap((skill) => [
      "技能 " + skill.name + "（目录：" + skill.directory + "）\n" + skill.instructions,
      ...(skill.patterns ? [skill.patterns] : []),
    ]);

    let brief = [
      "现在只润色本批派工说明。若挂载了去 AI 味或写作技能，请按内嵌模式直接返回结构化终稿字段。每个原任务 ID 返回一条说明。",
      ...skillBlocks,
      "assignment、splitReason、deliverable、acceptance 是已写好的草稿及依据。把它们改为自然的简体中文。只能采用原稿已有的事实，保留文件名、接口、限制、依赖和判断条件。写接下来要做的事，不可写成已经完成。",
      "title 直接点出这一路交付的具体功能，单行，最多 60 字。reason 只润色已有 splitReason，保留真实边界和交接条件。",
      "actions 按原序逐条润色：position 从 1 起，target 逐字照抄；change 写单行动作短句，在目标名称出现的位置放一次 {{target}}；outcome 写单行可观察结果（不含 {{target}}）。",
      "test 先写清功能检查，再结合 experience.ui 和 experience.ux（非 null 时）写实测入口、界面状态、用户操作与预期反馈。review 指出这项交付对应哪条需求、对照哪些结果判断完成。",
      "如草稿含疑似凭证，items 返回空数组，blocked 填 sensitive，禁止复述原值。若资料不足以保留原意，blocked 填 unclear 并返回空数组。正常交付时 blocked 填空字符串。",
      "待润色任务 JSON：\n" + JSON.stringify(tasks),
    ].join("\n\n");

    let destination = newThread ?? { thread };
    for (let attempt = 1; attempt <= MAX_EDIT_ATTEMPTS; attempt++) {
      const response = yield* T3.agent(name + "-edit-" + attempt, {
        ...destination,
        brief,
        returns: HandoffBatch,
        timeout: "30 minutes",
      });
      const { value } = response;
      destination = { thread: response.thread };
      if (value.blocked === "sensitive") {
        return { tasks: [], blockedReason: "检测到疑似凭证，请删除或替换为 [REDACTED] 后重试。" };
      }
      if (value.blocked === "unclear") {
        return { tasks: [], needsRevision: true, blockedReason: "派工说明缺少明确的职责或交付依据，请补充原任务说明。" };
      }
      const validated = validateHandoffEdits(tasks, value.items);
      if (!validated.error) return { tasks: validated.tasks, blockedReason: "" };
      brief = [
        "上次润色格式未通过校验：" + validated.error,
        "请修正并重新提交完整结果。原任务 ID 列表：" + JSON.stringify(ids) + "。",
        "确保每个任务 ID 恰好出现一次，actions 数量与顺序同原稿一致，position 从 1 递增，target 原样保留，change 单行且含一次 {{target}}，title 单行且不超过 60 字。",
      ].join("\n");
    }
    return { tasks: fallbackHandoffs(tasks), blockedReason: "" };
  });
}
