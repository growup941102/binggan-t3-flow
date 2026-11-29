import { editHandoffBatch, handoffSchema } from "./handoffs.mjs";

const Text = Schema.String.check(Schema.isPattern(/\S/));
const marker = "{{target}}";
const Action = Schema.Struct({ position: Schema.Int, target: Text, change: Text, outcome: Text });
const invalidLine = /[\r\n\0\u2028\u2029]/u;

// Delimit with a longer backtick run if the original symbol contains backticks.
function inlineTarget(target) {
  const width = Math.max(0, ...(target.match(/`+/g) ?? []).map((run) => run.length)) + 1;
  const delimiter = "`".repeat(width);
  const padding = target.startsWith("`") || target.endsWith("`") ? " " : "";
  return delimiter + padding + target + padding + delimiter;
}

function renderWork(task, edit) {
  if (edit.actions.length !== task.actions.length) return null;
  const bullets = [];
  for (const [index, draft] of task.actions.entries()) {
    const { position, target, change, outcome } = edit.actions[index];
    if (position !== index + 1 || target !== draft.target || invalidLine.test(change) || invalidLine.test(outcome) ||
        change.split(marker).length !== 2 || outcome.includes(marker)) return null;
    const action = change.trim().replace(marker, () => inlineTarget(draft.target.trim()));
    const result = outcome.trim();
    bullets.push("- " + action + (/[，,。.!！?？；;]$/u.test(action) ? "" : "，") + result +
      (/[。.!！?？]$/u.test(result) ? "" : "。"));
  }
  return bullets.join("\n");
}

const actionFormat = {
  schema: handoffSchema({ actions: Schema.NonEmptyArray(Action) }),
  renderWork,
  instructions: [
    "title 直接点出这一路交付的具体功能，单行，最多 60 字。reason 只润色已有 splitReason，保留真实边界和交接条件。",
    "actions 按原序逐条润色。position 从 1 起，target 必须逐字照抄。change 写一条自然的动作短句，在目标名称原本应该出现的位置放一次 {{target}}。outcome 接着写这项改动带来的可观察结果。流程会还原目标原名并排版，每条只占一行。",
    "别把每条都写成相同的套话。用草稿已核实的接口、操作、文件、参数、平台和适用条件，说清改动作用在哪儿。没有源码名称就保留已知的页面或成果名称。分工阶段用计划口吻，技术接入、测试及验收都不可写成已经完成。",
  ].join("\n"),
  correction: "请修正本批结果。每个原任务 ID 恰好出现一次。对齐每份草稿的动作数量、原始顺序、从 1 起的 position 和原样 target。每条 change 填单行短句，含一次 {{target}}，单行 outcome 写预期效果；标题用一行且不超过 60 字。",
};

export function editHandoffs(input) {
  const ids = input.tasks.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) {
    return Effect.succeed({ tasks: [], needsRevision: true, blockedReason: "同批任务有重复 ID，请合并同一交付或为不同交付分配各自的 ID。" });
  }
  return editHandoffBatch(input, actionFormat);
}
