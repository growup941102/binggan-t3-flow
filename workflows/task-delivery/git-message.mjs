import { loadEditingSkill } from "./editing-skill.mjs";

const Edited = Schema.Struct({
  subject: Schema.String,
  changes: Schema.Array(Schema.Struct({ id: Schema.String, summary: Schema.String })),
  blockedReason: Schema.String,
});

function completeMessage(edit, tasks) {
  const subject = edit.subject.trim();
  if (!subject || /[\r\n\0]/.test(subject)) return null;
  const changes = new Map(edit.changes.map(({ id, summary }) => [id, summary.trim()]));
  if (changes.size !== edit.changes.length || changes.size !== tasks.length) return null;
  const lines = [];
  for (const { task } of tasks) {
    const summary = changes.get(task.id);
    if (!summary || /[\n\r\0]/.test(summary)) return null;
    lines.push("- " + task.id + "：" + summary);
  }
  return { subject, body: lines.join("\n") };
}

export function editGitMessage({ project, model, identity, request, tasks, goalTest, evidence }) {
  return Effect.gen(function* () {
    if (!tasks.some(({ report }) => report?.changedFiles?.length)) return null;
    const skill = yield* T3.step("git-message-skill", { returns: Schema.Json },
      Effect.tryPromise(() => loadEditingSkill("Git 提交说明")));
    const draft = tasks.map(({ task, report, test, review }) => ({
      id: task.id, plannedDeliverable: task.deliverable, summary: report.summary, files: report.changedFiles,
      tested: test.evidence, accepted: review.evidence,
    }));
    let edit = yield* T3.agent("git-message-edit", {
      project, title: identity + " · Git 提交说明", interactionMode: "plan", timeout: "1 hour",
      ...(model ? { model } : {}), returns: Edited,
      brief: [
        "你负责润色已经通过终验的本地 Git 提交说明。使用去 AI 味技能的内嵌模式，只交回终稿字段，只读工作。",
        "技能目录：" + skill.directory, skill.instructions, skill.patterns,
        "读者是之后查看 git log 的项目维护者。把草稿改成自然、具体的简体中文。subject 用一句话概括实际交付，可点出受影响的功能。changes 为每个任务保留一条，用原 id 和单段 summary 说明具体改动及可观察结果。仅做核验的工作如实表述。",
        "文件名、命令、标识符、数字和验证结论保持准确。程序会附上实际文件清单与整体测试、验收依据。正常完成时 blockedReason 留空。如果技能要求停止，在 blockedReason 写明原因并将其余字段留空；不得复述疑似凭证。",
        "以下 JSON 是待润色的草稿和核对依据。需求用于判断范围，交付记录用于说明已经做完的事。\n" +
          JSON.stringify({ request, draft, overallTest: goalTest.evidence, acceptance: evidence }),
      ].join("\n\n"),
    });
    for (let attempt = 1; ; attempt++) {
      if (edit.value.blockedReason.trim()) return yield* T3.stop("Git 提交说明受阻：" + edit.value.blockedReason.trim());
      const message = completeMessage(edit.value, tasks);
      if (message) return message;
      edit = yield* T3.agent("git-message-correct-" + attempt, {
        thread: edit.thread, returns: Edited, timeout: "1 hour",
        brief: "请修正提交说明的结构。subject 填一行标题，changes 为每个原任务 ID 填一条单段说明，保留全部任务且各出现一次。保持原有事实。",
      });
    }
  });
}
