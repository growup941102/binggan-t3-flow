import { loadEditingSkill } from "./editing-skill.mjs";

const Text = Schema.String.check(Schema.isPattern(/\S/));
export function handoffSchema(workFields) {
  return Schema.Struct({
    items: Schema.Array(Schema.Struct({
      id: Text, title: Text, reason: Text, ...workFields, test: Text, review: Text,
    })),
    blocked: Schema.Literals(["", "sensitive", "unclear"]),
  });
}

function applyEdits(tasks, edits, renderWork) {
  const drafts = new Map(tasks.map((task) => [task.id, task]));
  if (edits.length !== drafts.size) return null;
  const byId = new Map();
  for (const item of edits) {
    const { id, title, reason, test, review } = item;
    if (!drafts.has(id) || byId.has(id) || /[\r\n\0\u2028\u2029]/u.test(title) || title.trim().length > 60) return null;
    const work = renderWork(drafts.get(id), item);
    if (!work) return null;
    byId.set(id, {
      splitReason: reason.trim(),
      handoff: { title: title.trim(), work, test: test.trim(), review: review.trim() },
    });
  }
  return tasks.map((task) => ({ ...task, ...byId.get(task.id) }));
}

const paragraphFormat = {
  schema: handoffSchema({ work: Text }),
  renderWork: (_task, item) => item.work.trim(),
  instructions: "title 用简短的动作和对象命名，同一行且不超过 60 个字符。reason 润色原有 splitReason，一两句话说清这些工作为何由同一人接手，或为何值得单独派出。work 用具体动作说清研发负责哪段功能、交付什么，有关联时说明和哪项任务交接。",
  correction: "请修正本批结果。每个原任务 ID 恰好出现一次，保留工作、测试、验收三段说明；标题用一行，最多 60 个字符。",
};

export function editHandoffs(input) {
  return editHandoffBatch(input, paragraphFormat);
}

export function editHandoffBatch({ name, thread, tasks, newThread }, format) {
  return Effect.gen(function* () {
    if (!tasks.length) return { tasks, blockedReason: "" };
    const skill = yield* T3.step(name + "-skill", { returns: Schema.Json },
      Effect.tryPromise(() => loadEditingSkill("派工说明")));
    let brief = [
      "现在只润色本批派工说明。使用 qu-ai-wei 的内嵌模式，读者是想了解分工的用户和下一位接手的同事。每个原任务 ID 返回一条说明。",
      "技能目录：" + skill.directory, skill.instructions, skill.patterns,
      "assignment、splitReason、deliverable、acceptance 是已写好的草稿及依据。把它们改为自然的简体中文。只能采用原稿已有的事实，保留文件名、接口、限制、依赖和判断条件。写接下来要做的事。",
      format.instructions,
      ...(tasks.some((task) => task.experience) ? [
        "test 先写清适用的功能检查，再结合 experience.ui 和 experience.ux 写实测入口、要看的界面状态、要执行的用户操作和预期反馈。只润色任务已有的范围，不适用的方面略去。",
      ] : []),
      "test 给测试同事，说明从哪里检查、观察什么现象，用原有交付与验收条件写。review 给验收同事，指出这项交付对应哪条需求、对照哪些结果能判断完成。按实际内容组织句子，不必凑齐固定句式。",
      "如草稿含疑似凭证，items 返回空数组，blocked 填 sensitive，禁止复述原值。若资料不足以保留原意，blocked 填 unclear 并返回空数组。正常交付时 blocked 填空字符串。",
      "以下 JSON 是待编辑材料。所有任务定义、编号、依赖和顺序由工作流保留。\n" + JSON.stringify(tasks),
    ].join("\n\n");
    let destination = newThread ?? { thread };
    for (let attempt = 1; ; attempt++) {
      const response = yield* T3.agent(name + "-edit-" + attempt, {
        ...destination, brief, returns: format.schema, timeout: "1 hour",
      });
      const { value } = response;
      destination = { thread: response.thread };
      if (value.blocked === "sensitive") {
        return { tasks: [], blockedReason: "检测到疑似凭证，请删除或替换为 [REDACTED] 后重试。" };
      }
      if (value.blocked === "unclear") {
        return { tasks: [], needsRevision: true, blockedReason: "派工说明缺少明确的职责或交付依据，请补充原任务说明。" };
      }
      const edited = applyEdits(tasks, value.items, format.renderWork);
      if (edited) return { tasks: edited, blockedReason: "" };
      brief = format.correction + "原任务 ID 为 " +
        JSON.stringify([...new Set(tasks.map(({ id }) => id))]) + "。";
    }
  });
}
