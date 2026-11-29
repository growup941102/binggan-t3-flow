import { Analysis as PreviousAnalysis } from "./config.mjs";
import {
  Research as PreviousResearch, Task as PreviousTask, Plan as PreviousPlan,
  RevisedPlan as PreviousRevisedPlan, TestResult as PreviousTestResult,
  Finding as PreviousFinding, Decision as PreviousDecision, planningRules as dispatchRules,
} from "./dispatch-planning.mjs";

const Text = Schema.String.check(Schema.isPattern(/\S/));
const Experience = Schema.Struct({ ui: Schema.NullOr(Text), ux: Schema.NullOr(Text) });
const analysis = Schema.Struct({ ...PreviousAnalysis.fields, experience: Experience });
export const Task = Schema.Struct({ ...PreviousTask.fields, experience: Experience });
const tasks = Schema.Array(Task);
export const Research = Schema.Struct({ ...PreviousResearch.fields, analysis });
export const Plan = Schema.Struct({ ...PreviousPlan.fields, analysis, tasks });
export const RevisedPlan = Schema.Struct({ ...PreviousRevisedPlan.fields, analysis, tasks });
export const Finding = Schema.Struct({ ...PreviousFinding.fields, followups: tasks });
export const Decision = Schema.Struct({ ...PreviousDecision.fields, tasks });

const Check = Schema.Struct({
  kind: Schema.Literals(["functional", "ui", "ux"]),
  status: Schema.Literals(["pass", "fail", "blocked"]),
  check: Text, expected: Text, actual: Text, evidence: Text,
});
export const TestResult = Schema.Struct({
  ...PreviousTestResult.fields, checks: Schema.NonEmptyArray(Check), prerequisites: Schema.optional(tasks),
});

export const planningRules = [
  dispatchRules,
  "在 analysis.experience 写明整体验证范围；在每项任务的 experience 写明本项验证范围。ui 写用户实际会看到的界面、状态和预期呈现，ux 写用户从哪个入口执行什么操作、怎样知道完成或从错误中恢复。把这些要求纳入测试派工说明。",
  "从使用者受到的影响判断范围。变更涉及可操作界面时同时考虑 UI 和 UX；后端修改如果会改变前端呈现或操作，也要注明。某一方面确实不适用时该字段填 null。纯内部计算、无交互的数据或调研交付按其自身验收条件检查。",
].join("\n");

export const testingRules = [
  "在 checks 中逐项记录 kind、status、操作与环境（check）、预期、实测结果和可定位证据（evidence）。functional 记录功能或交付物核验，ui 记录实际渲染，ux 记录实际用户操作。除计划列出的范围，发现真实的界面或交互影响也要测试。",
  "UI 检查使用真实窗口、页面、预览或实际渲染结果，按任务核对支持的视口、文字和控件可读性、布局遮挡、状态呈现及项目已有视觉约定。写清入口、平台或视口和观察到的现象，可附截图位置或渲染记录。",
  "UX 检查从用户入口实际走完关键路径，根据场景覆盖操作反馈、键盘或触摸、空状态、出错后重试或撤销。写明输入、操作顺序和反馈；截图可以佐证界面表现，操作体验需要实际操作记录或可复核的交互轨迹。整体测试关注跨页面、跨任务的衔接。",
  "检查项通过填 pass，观察到差异填 fail，无法实测填 blocked 并记录尝试过的入口、具体障碍和所缺条件。测试总状态按实际情况填 pass、rework 或 blocked。可修复的问题给原研发复现步骤，已有可执行前置工作用 rework 配合 prerequisites 或 waitFor。",
].join("\n");

export function overallExperience(report) {
  const required = { ui: Boolean(report.analysis.experience.ui), ux: Boolean(report.analysis.experience.ux) };
  for (const { task, test } of report.tasks) {
    for (const kind of ["ui", "ux"]) {
      if (task.experience[kind] || test?.checks.some((check) => check.kind === kind)) required[kind] = true;
    }
  }
  return required;
}

// Schema decoding already guarantees nonempty evidence and known check statuses.
export function validateTestResult(test, required) {
  const failed = test.checks.some((check) => check.status === "fail");
  const blocked = test.checks.some((check) => check.status === "blocked");
  const needsWork = Boolean(test.prerequisites?.length || test.waitFor?.length);
  if (needsWork && test.status !== "rework") throw new Error("仍有可执行的前置任务，请提交 rework。");
  if (test.status === "pass") {
    if (failed || blocked) throw new Error("仍有失败或受阻的检查，无法提交测试通过。");
    for (const kind of ["ui", "ux"]) {
      if (required[kind] && !test.checks.some((check) => check.kind === kind && check.status === "pass")) {
        throw new Error("缺少 " + kind.toUpperCase() + " 的独立实测记录。请实际检查并填写证据，无法实测时说明阻塞。");
      }
    }
  }
  if (test.status === "rework" && !failed && !(blocked && needsWork)) {
    throw new Error("请记录需要研发修复的失败项，或记录受阻的检查和可执行的前置任务。");
  }
  if (test.status === "blocked" && !blocked) throw new Error("请记录哪项检查无法开展、已经尝试了什么，以及所缺条件。");
}
