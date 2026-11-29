import { Text, TaskId } from "./config.mjs";

export const Line = Schema.String.check(Schema.isPattern(/^(?=[^\r\n\u2028\u2029]*\S)[^\r\n\u2028\u2029\0]+$/u));
export const Experience = Schema.Struct({
  ui: Schema.NullOr(Text),
  ux: Schema.NullOr(Text),
});
export const Action = Schema.Struct({
  target: Line,
  change: Line,
  outcome: Line,
});

export const Task = Schema.Struct({
  id: TaskId,
  role: Schema.Literal("builder"),
  assignment: Text,
  deliverable: Text,
  acceptance: Text,
  criteria: Schema.NonEmptyArray(Line),
  dependsOn: Schema.Array(TaskId),
  paths: Schema.Array(Text),
  splitReason: Text,
  actions: Schema.NonEmptyArray(Action),
  experience: Experience,
});

const tasks = Schema.Array(Task);

export const Analysis = Schema.Struct({
  summary: Text,
  evidence: Schema.NonEmptyArray(Text),
  assumptions: Schema.Array(Text),
  commands: Schema.Array(Text),
  contracts: Schema.Array(Text),
  experience: Experience,
});

export const Research = Schema.Struct({
  analysis: Analysis,
  blockedReason: Schema.String,
});

export const Plan = Schema.Struct({
  analysis: Analysis,
  tasks,
  blockedReason: Schema.String,
});

export const RevisedPlan = Schema.Struct({
  ...Plan.fields,
  reopen: Schema.Array(TaskId),
});

export const VerificationRecord = Schema.Struct({
  commandOrAction: Text,
  result: Text,
});

export const WorkReport = Schema.Struct({
  status: Schema.Literals(["done", "blocked"]),
  summary: Text,
  evidence: Schema.NonEmptyArray(Text),
  verifications: Schema.Array(VerificationRecord),
  gaps: Schema.Array(Text),
  changedFiles: Schema.Array(Text),
  retractFiles: Schema.optional(Schema.Array(Text)),
});

export const Check = Schema.Struct({
  kind: Schema.Literals(["functional", "ui", "ux"]),
  category: Schema.Literals(["happy-path", "boundary", "error-recovery", "state-sync", "regression", "visual-layout"]),
  status: Schema.Literals(["pass", "fail", "blocked"]),
  check: Text,
  expected: Text,
  actual: Text,
  evidence: Text,
});

export const GoalTestResult = Schema.Struct({
  status: Schema.Literals(["pass", "rework", "blocked"]),
  evidence: Text,
  checks: Schema.NonEmptyArray(Check),
});

export const TestResult = Schema.Struct({
  ...GoalTestResult.fields,
  prerequisites: Schema.optional(tasks),
  waitFor: Schema.optional(Schema.Array(TaskId)),
});

export const ReviewRubric = Schema.Struct({
  businessLogic: Schema.Literals(["pass", "fail", "na"]),
  interactionUx: Schema.Literals(["pass", "fail", "na"]),
  codeQuality: Schema.Literals(["pass", "fail", "na"]),
  contractAndGit: Schema.Literals(["pass", "fail", "na"]),
});

export const Finding = Schema.Struct({
  status: Schema.Literals(["pass", "rework", "blocked"]),
  rubric: ReviewRubric,
  evidence: Text,
  followups: tasks,
  waitFor: Schema.Array(TaskId),
});

export const Decision = Schema.Struct({
  status: Schema.Literals(["pass", "more", "analyze", "blocked"]),
  rubric: ReviewRubric,
  evidence: Text,
  tasks,
  reopen: Schema.Array(TaskId),
});

export const planningRules = [
  "先列出用户最终能使用或查看的结果，再逐项确认现有成果已经覆盖什么。若需求只要调研结论，或已有成果已经满足要求且无需修改，研发任务可以为空，交给整体测试和验收核实。",
  "在 analysis.commands 列出项目中已核实的包管理器、类型检查、Lint、构建、针对性测试及本地预览启动命令（无则填 []）。在 analysis.contracts 写清跨模块共享的数据结构、接口字段签名、状态联动约定（如筛选变更重置页码、提交防重、时间时区口径）与视觉组件规范（单任务无跨模块契约时填 []）。",
  "优先考虑让一名研发从入口做到可验收。比较一人完成所需的上下文与多人分工节省的等待、增加的接口约定和文件冲突。能一起改完并一同验证的工作合为一项。",
  "公共底座与契约先行：若多项并行工作共用新增依赖（package.json / 锁文件）、数据库迁移、公共类型定义或全局入口注册（路由、状态注册表等），先拆出前置基础任务并在下游 dependsOn 中引用，或在 analysis.contracts 与任务说明中写死精确签名与文件归属，严禁多路任务遗漏公共接线文件。",
  "每项任务除概括性的 acceptance 外，必须在 criteria 中逐条列出可独立核验的具体完成条目：涉及业务逻辑时包含状态联动与极值/非法输入规则；涉及界面交互时覆盖五态（正常态、加载防抖态、空数据与筛选无结果态区分、报错提示与恢复、重置/键盘交互）。",
  "把每项任务的具体工作按顺序写入 actions：target 写已核实的文件、函数、接口或用户可见页面入口（新增项注明新增）；change 写具体接入、修改或移除什么；outcome 写完成后可观察的结果与触发条件，杜绝「优化体验」「完善逻辑」等空话。",
  "流式单测适配原则：每项任务一完成就会立即单独送测，此时下游任务可能尚未完工。因此单任务的 acceptance、criteria 与 experience 只能要求该任务完成当下即可独立验证的入口；纯后端接口、数据模型、工具函数或前置基础任务的 experience.ui 和 experience.ux 必须填 null（按接口或单测核验），把完整界面渲染与端到端交互留给实际交付界面的任务及整体测试（analysis.experience）。",
  "测试和验收发现缺口时，当前任务可修的走 rework，终验发现原交付不合格用 reopen，已有前置项用 waitFor 引用；确有无人负责的新交付时才补充 prerequisites、followups 或 tasks。",
].join("\n");

export const taskRules = [
  "任务使用稳定的小写英文连字符 ID（如 order-date-filter），表达具体交付内容。每项完整填写 role、assignment、deliverable、acceptance、criteria、dependsOn、paths、splitReason、actions 和 experience。",
  "dependsOn 引用必须先通过验收的任务 ID；同批任务可互相引用，但不得形成循环依赖。",
  "paths 列出本项执行和验收实际涉及的全部读写文件或目录（相对项目根目录），包括需同步更新的路由、导出入口或测试文件。不确定范围、使用跨目录工具或路径别名时填 [\".\"]。",
  "收集资料、核对依据和厘清需求在需求分析阶段完成；队列中的任务均由 builder 执行，只安排仍需制作、修改或落盘交付的工作。",
  planningRules,
].join("\n");

export const testingRules = [
  "在 checks 中逐项记录 kind（functional / ui / ux）、category（happy-path / boundary / error-recovery / state-sync / regression / visual-layout）、status（pass / fail / blocked）、操作与环境（check）、预期（expected）、实测结果（actual）和可定位证据（evidence）。严禁仅凭阅读源码脑测就标记运行或 UI/UX 通过。",
  "测试矩阵要求：对代码或交互变更，不仅要测 happy-path，还必须针对 task.criteria 覆盖 boundary（空值/极值/非法输入）、state-sync 或 error-recovery（状态切换重置、报错恢复、防重提交）以及相邻既有功能的 regression 检查。",
  "UI 检查基于真实页面、窗口、预览或组件渲染产物，核对支持的视口、文字与控件可读性、布局对齐与遮挡溢出、加载态/空状态呈现及项目既有视觉规范。",
  "UX 检查从真实入口走完关键路径，核对操作即时反馈、键盘/焦点交互（如回车触发、清空恢复）、错误提示可理解性；整体测试重点走通跨页面、跨任务的端到端链路与真实入口接线。",
  "测试收尾纪律：测试期间启动的本地开发服、预览进程或临时监听端口必须在结束前关闭，避免占用端口阻塞并发测试通道；编译缓存、截图或测试样本统一放系统临时目录，结束前核查 git status 确保未在工作区遗留未跟踪产物或污染被测文件。",
  "检查通过填 pass，存在差异填 fail，缺少外部条件无法实测填 blocked 并记录已尝试的入口与缺失条件。总状态填 pass、rework 或 blocked；可修复问题给研发明确复现步骤，需新增可执行前置工作时用 rework 配合 prerequisites 或 waitFor。",
].join("\n");

export function overallExperience(report) {
  const required = {
    ui: Boolean(report.analysis?.experience?.ui),
    ux: Boolean(report.analysis?.experience?.ux),
  };
  for (const { task, test } of report.tasks) {
    for (const kind of ["ui", "ux"]) {
      if (task.experience?.[kind] || test?.checks?.some((check) => check.kind === kind)) {
        required[kind] = true;
      }
    }
  }
  return required;
}

export function validateWorkReport(report, analysisCommands = []) {
  if (report.status !== "done") return;
  if (report.changedFiles.length > 0 && analysisCommands.length > 0 && report.verifications.length === 0) {
    throw new Error("提交 done 前必须实际执行构建、类型检查或针对性自测命令（参考 analysis.commands），并在 verifications 中如实记录命令与运行结果。");
  }
}

export function validateTestResult(test, required, { expectEdgeCase = false } = {}) {
  const failed = test.checks.some((check) => check.status === "fail");
  const blocked = test.checks.some((check) => check.status === "blocked");
  const needsWork = Boolean(test.prerequisites?.length || test.waitFor?.length);
  if (needsWork && test.status !== "rework") {
    throw new Error("仍有可执行的前置任务，请将测试状态设为 rework。");
  }
  if (test.status === "pass") {
    if (failed || blocked) {
      throw new Error("checks 中仍存在 fail 或 blocked 项，不能提交 pass。");
    }
    for (const kind of ["ui", "ux"]) {
      if (required[kind] && !test.checks.some((check) => check.kind === kind && check.status === "pass")) {
        throw new Error("缺少 " + kind.toUpperCase() + " 的独立实测通过记录。请实际渲染/操作并填写证据；确实无法实测时将该检查标为 blocked。");
      }
    }
    if (expectEdgeCase) {
      const hasEdgeOrState = test.checks.some((check) =>
        check.status === "pass" &&
        ["boundary", "error-recovery", "state-sync", "regression"].includes(check.category)
      );
      if (!hasEdgeOrState) {
        throw new Error("测试仅覆盖了单一正向路径，请补充至少一项边界输入（boundary）、状态同步（state-sync）、异常恢复（error-recovery）或防回归（regression）实测记录后再提交 pass。");
      }
    }
  }
  if (test.status === "rework" && !failed && !(blocked && needsWork)) {
    throw new Error("提交 rework 时，请在 checks 中记录至少一项 fail，或记录 blocked 检查并附上可执行的 prerequisites / waitFor。");
  }
  if (test.status === "blocked" && !blocked) {
    throw new Error("提交 blocked 时，请在 checks 中记录受阻的具体检查项、已尝试的方法及缺失条件。");
  }
}

export function validateReviewRubric(status, rubric, { hasInteraction = false, hasCodeChanges = false } = {}) {
  if (status !== "pass") return;
  const entries = Object.entries(rubric ?? {});
  const failedDims = entries.filter(([, v]) => v === "fail").map(([k]) => k);
  if (failedDims.length > 0) {
    throw new Error("验收评分项存在未通过维度（" + failedDims.join("、") + "），不能判定 pass，请返回 rework 或 more 要求修复。");
  }
  if (rubric.businessLogic === "na" || rubric.contractAndGit === "na") {
    throw new Error("验收通过时 businessLogic 与 contractAndGit 不能标为 na，请逐项核实。");
  }
  if (hasInteraction && rubric.interactionUx === "na") {
    throw new Error("当前任务涉及 UI/UX 交互范围，验收通过时 interactionUx 不能标为 na。");
  }
  if (hasCodeChanges && rubric.codeQuality === "na") {
    throw new Error("当前交付包含文件改动，验收通过时 codeQuality 不能标为 na。");
  }
}
