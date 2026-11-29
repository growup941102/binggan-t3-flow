import { loadEditingSkills } from "./editing-skill.mjs";

const MAX_EDIT_ATTEMPTS = 3;

const Edited = Schema.Struct({
  subject: Schema.String,
  changes: Schema.Array(Schema.Struct({ id: Schema.String, summary: Schema.String })),
  blockedReason: Schema.String,
});

function singleLine(text) {
  return text.replace(/[\r\n\u2028\u2029]+/gu, " ").replace(/\0/g, "").trim();
}

export function validateGitMessageEdit(edit, tasks) {
  const subject = edit.subject.trim();
  if (!subject || /[\r\n\0\u2028\u2029]/u.test(subject)) {
    return { error: "subject 必须为非空单行标题。" };
  }
  const expectedIds = new Set(tasks.map(({ task }) => task.id));
  if (edit.changes.length !== expectedIds.size) {
    return { error: "changes 条目数（" + edit.changes.length + "）与任务数（" + expectedIds.size + "）不一致。" };
  }
  const byId = new Map();
  for (const { id, summary } of edit.changes) {
    if (!expectedIds.has(id)) return { error: "changes 含未知任务 ID：" + id };
    if (byId.has(id)) return { error: "changes 重复出现任务 ID：" + id };
    const cleanSummary = singleLine(summary);
    if (!cleanSummary) return { error: "任务 " + id + " 的 summary 不能为空。" };
    byId.set(id, cleanSummary);
  }
  const lines = tasks.map(({ task }) => "- " + task.id + "：" + byId.get(task.id));
  return { message: { subject, body: lines.join("\n") } };
}

export function fallbackGitMessage(request, tasks) {
  const cleanRequest = singleLine(request);
  const subject = cleanRequest.length > 72 ? cleanRequest.slice(0, 71) + "…" : (cleanRequest || "完成任务交付");
  const body = tasks
    .map(({ task, report }) => "- " + task.id + "：" + (singleLine(report?.summary ?? "") || singleLine(task.deliverable)))
    .join("\n");
  return { subject, body };
}

export function editGitMessage({
  project,
  model,
  runtimeMode,
  identity,
  request,
  tasks,
  goalTest,
  evidence,
  skillNames = ["qu-ai-wei"],
}) {
  return Effect.gen(function* () {
    if (!tasks.some(({ report }) => report?.changedFiles?.length)) return null;
    const skills = skillNames.length
      ? yield* T3.step(
        "git-message-skill",
        { returns: Schema.Json },
        Effect.tryPromise(() => loadEditingSkills(skillNames, project)),
      )
      : [];
    const skillBlocks = skills.flatMap((skill) => [
      "技能 " + skill.name + "（目录：" + skill.directory + "）\n" + skill.instructions,
      ...(skill.patterns ? [skill.patterns] : []),
    ]);
    const draft = tasks.map(({ task, report, test, review }) => ({
      id: task.id,
      plannedDeliverable: task.deliverable,
      summary: report.summary,
      files: report.changedFiles,
      tested: test.evidence,
      accepted: review.evidence,
    }));

    let edit = yield* T3.agent("git-message-edit", {
      project,
      title: identity + " · Git 提交说明",
      interactionMode: "plan",
      timeout: "30 minutes",
      ...(model ? { model } : {}),
      ...(runtimeMode ? { runtimeMode } : {}),
      returns: Edited,
      brief: [
        "你负责整理并润色已经通过终验的本地 Git 提交说明。只交回结构化终稿字段，只读工作。",
        ...skillBlocks,
        "读者是之后查看 git log 的项目维护者。把草稿改成自然、具体的简体中文。subject 用单行一句话概括实际交付（建议 72 字以内）。changes 为每个任务保留一条，用原 id 和单段 summary 说明具体改动及可观察结果；仅做核验的工作如实表述。",
        "文件名、命令、标识符、数字和验证结论保持准确。程序会自动附上实际文件清单与整体测试、验收依据。正常完成时 blockedReason 留空；如果检测到疑似凭证等必须停止的情况，在 blockedReason 写明原因并将其余字段留空，不得复述疑似凭证。",
        "待整理草稿与核验依据 JSON：\n" +
          JSON.stringify({ request, draft, overallTest: goalTest.evidence, acceptance: evidence }),
      ].join("\n\n"),
    });

    for (let attempt = 1; attempt <= MAX_EDIT_ATTEMPTS; attempt++) {
      if (edit.value.blockedReason.trim()) {
        return yield* T3.stop("Git 提交说明受阻：" + edit.value.blockedReason.trim());
      }
      const validated = validateGitMessageEdit(edit.value, tasks);
      if (!validated.error) return validated.message;
      if (attempt === MAX_EDIT_ATTEMPTS) break;
      edit = yield* T3.agent("git-message-correct-" + attempt, {
        thread: edit.thread,
        returns: Edited,
        timeout: "30 minutes",
        brief: [
          "上次提交说明未通过校验：" + validated.error,
          "请修正结构：subject 填非空单行标题；changes 为每个原任务 ID 填一条非空说明，保留全部任务且各出现一次：" +
            JSON.stringify(tasks.map(({ task }) => task.id)) + "。",
        ].join("\n"),
      });
    }
    return fallbackGitMessage(request, tasks);
  });
}
