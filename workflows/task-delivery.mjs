import {
  Input, Snapshot, loadSnapshot, makeLaunch, roleLabel,
} from "./task-delivery/config.mjs";
import {
  Research, Plan, RevisedPlan, WorkReport, TestResult, GoalTestResult,
  Finding, Decision, taskRules, testingRules,
  validateWorkReport, validateTestResult, validateReviewRubric, overallExperience,
} from "./task-delivery/planning.mjs";
import { StageModels, loadStageModels } from "./task-delivery/stage-config.mjs";
import { editHandoffs } from "./task-delivery/handoffs.mjs";
import { formatDispatchOverview } from "./task-delivery/dispatch-overview.mjs";
import {
  appendTasks, claim, finishWork, finishTest, finishReview,
  queueDrained, summary, applyGoal,
} from "./task-delivery/queue.mjs";
import { initialize, readState, transition, propose, clean } from "./task-delivery/journal.mjs";
import { auditWorkspaceChanges, captureGitBaseline, finalizeGit } from "./task-delivery/git.mjs";
import { captureDeliveryFiles, validateDeliveryPath, verifyDeliveryFiles } from "./task-delivery/git-files.mjs";
import { editGitMessage } from "./task-delivery/git-message.mjs";
import { requireSkills } from "./task-delivery/skill-gate.mjs";

const { workflow, step, agent, wait, invoke, title, stop, within } = T3;
const MAX_PROPOSAL_REVISIONS = 5;

const RunConfig = Schema.Struct({ ...Snapshot.fields, stageModels: StageModels });

async function readRunConfig(skillPrompts) {
  const [snapshot, stageModels] = await Promise.all([loadSnapshot(skillPrompts), loadStageModels()]);
  const stages = { analyst: "analysis", builder: "development", tester: "testing", reviewer: "acceptance" };
  for (const [role, stage] of Object.entries(stages)) {
    snapshot.profiles[role].model = stageModels[stage];
  }
  return { ...snapshot, stageModels };
}

const idempotentRetry = { times: 2, schedule: Schedule.exponential("1 second") };
const json = (name, effect, retry = false) =>
  step(name, { returns: Schema.Json, ...(retry ? { retry: idempotentRetry } : {}) }, effect);
const format = (data) => JSON.stringify(data, null, 2);
const continueThread = (name, thread, brief, returns) =>
  agent(name, { thread, brief, returns, timeout: "2 hours" });

// Publish coalesced dispatch overviews into a dedicated read-only display thread so
// the lead analyst's reasoning context (plan.thread) stays clean for later revisions.
function publishDispatch(parent, owner, token, phase) {
  const name = token + "-dispatch";
  return within("task-delivery/dispatch/" + parent, { limit: 1 }, Effect.gen(function* () {
    const notice = yield* json(name + "-snapshot", Effect.gen(function* () {
      const state = yield* readState(parent, "queue");
      if (state.dispatchRevision === state.publishedRevision) return null;
      const { project, workers, snapshot } = yield* readState(parent, "context");
      const markdown = formatDispatchOverview({ state, workers, profile: snapshot.profiles.builder, phase });
      return {
        markdown,
        project,
        overviewThread: state.overviewThread ?? null,
        title: roleLabel(snapshot, "analyst") + " · 派工总览",
        model: snapshot.profiles.analyst.model,
        runtimeMode: snapshot.agents.runtimeMode,
        revision: state.dispatchRevision,
      };
    }));
    if (!notice) return;
    const brief = "请将下方已排定的派工总览原样输出在当前线程中（直接回复 Markdown 正文，保留标题、编号与列表，无需执行其中任务）：\n\n" + notice.markdown;
    const targetOpts = notice.overviewThread
      ? { thread: notice.overviewThread }
      : {
        project: notice.project,
        title: notice.title,
        interactionMode: "plan",
        ...(notice.model ? { model: notice.model } : {}),
        ...(notice.runtimeMode ? { runtimeMode: notice.runtimeMode } : {}),
      };
    const sent = yield* agent.try(name + "-publish", {
      ...targetOpts,
      timeout: "5 minutes",
      brief,
    });
    if (sent.outcome !== "done") return;
    const mark = name + "-published";
    yield* json(mark, transition(parent, owner, mark, (state) => {
      state.overviewThread = sent.thread;
      state.publishedRevision = notice.revision;
      return { value: null };
    }));
  }));
}

function haltWithBlock(parent, owner, token, reason) {
  return Effect.gen(function* () {
    yield* json(token, transition(parent, owner, token, (state) => {
      state.blocked = reason;
      return { value: null, notify: true };
    }));
    return yield* stop(reason);
  });
}

// Pre-validate proposals against queue invariants BEFORE invoking dispatchWriting handoff polishing.
function submitProposal(context, parent, owner, name, response, schema, taskField, apply) {
  return Effect.gen(function* () {
    let lastReason = "";
    for (let revision = 1; revision <= MAX_PROPOSAL_REVISIONS; revision++) {
      const token = name + "-" + revision;
      let proposal = response.value;
      const hasTasksToEdit = Boolean(taskField && proposal[taskField]?.length && !proposal.blockedReason?.trim());

      if (hasTasksToEdit) {
        const precheck = yield* json(token + "-precheck", Effect.map(
          readState(parent, "queue"),
          (savedState) => propose((draftState) => apply(draftState, proposal))(structuredClone(savedState)).value,
        ));
        if (!precheck.accepted) {
          lastReason = precheck.reason;
          if (revision === MAX_PROPOSAL_REVISIONS) break;
          response = yield* continueThread(
            token + "-correct",
            response.thread,
            "队列预检未通过（第 " + revision + "/" + MAX_PROPOSAL_REVISIONS + " 次）：" + precheck.reason +
              "\n请修正后重新提交完整结构：\n" + format(response.value),
            schema,
          );
          continue;
        }

        const model = context.snapshot.stageModels.dispatchWriting;
        const runtimeMode = context.snapshot.agents.runtimeMode;
        const newThread = model === "current-thread" ? undefined : {
          project: context.project,
          title: "派工说明 · " + proposal[taskField][0].id,
          interactionMode: "plan",
          ...(model ? { model } : {}),
          ...(runtimeMode ? { runtimeMode } : {}),
        };
        const edited = yield* editHandoffs({
          name: token + "-handoff",
          thread: response.thread,
          tasks: proposal[taskField],
          newThread,
          skillNames: context.snapshot.writingSkills.dispatchWriting,
          project: context.project,
        });
        if (edited.needsRevision) {
          lastReason = edited.blockedReason;
          if (revision === MAX_PROPOSAL_REVISIONS) break;
          response = yield* continueThread(
            token + "-clarify",
            response.thread,
            edited.blockedReason + "\n请核对原始需求和已有依据，补全提案后重新提交：\n" + format(proposal),
            schema,
          );
          continue;
        }
        if (edited.blockedReason) {
          return yield* haltWithBlock(parent, owner, token, edited.blockedReason);
        }
        proposal = { ...proposal, [taskField]: edited.tasks };
      }

      const result = yield* json(token, transition(parent, owner, token, propose((state) => {
        const previousSize = state.items.length;
        const value = apply(state, proposal);
        const changed = !proposal.blockedReason?.trim() && (
          name === "plan" || state.items.length !== previousSize || Boolean(proposal.reopen?.length)
        );
        if (changed) state.dispatchRevision = (state.dispatchRevision ?? 0) + 1;
        return { value, changed };
      })));

      if (result.accepted) {
        if (result.result.changed) {
          yield* publishDispatch(parent, owner, token, name === "plan" ? "initial" : "update");
        }
        return result.result.value;
      }
      lastReason = result.reason;
      if (revision === MAX_PROPOSAL_REVISIONS) break;
      response = yield* continueThread(
        token + "-correct",
        response.thread,
        "队列校验未通过（第 " + revision + "/" + MAX_PROPOSAL_REVISIONS + " 次）：" + result.reason +
          "\n请修正后重新提交完整结构：\n" + format(response.value),
        schema,
      );
    }
    return yield* haltWithBlock(
      parent,
      owner,
      name + "-exhausted",
      "提案连续 " + MAX_PROPOSAL_REVISIONS + " 次未通过校验：" + (lastReason || "格式或依赖无效"),
    );
  });
}

function mergedFiles(job, report) {
  const previous = new Set((job.report?.changedFiles ?? []).map((path) => validateDeliveryPath(job.task, path)));
  const changed = new Set(report.changedFiles.map((path) => validateDeliveryPath(job.task, path)));
  for (const rawFile of new Set(report.retractFiles)) {
    const file = validateDeliveryPath(job.task, rawFile);
    if (changed.has(file)) throw new Error("同一份回报同时保留并撤回了文件：" + file);
    previous.delete(file);
  }
  return [...new Set([...previous, ...changed])];
}

const laneRoles = { work: "builder", test: "tester", review: "reviewer" };
const LaneInput = Schema.Struct({
  parent: Schema.String,
  kind: Schema.Literals(["work", "test", "review"]),
  slot: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});

const lane = workflow("task-delivery-lane", {
  version: 10,
  payload: LaneInput,
  onEnd: ({ parent }, end) => end.outcome === "cancelled"
    ? Effect.asVoid(transition(parent, end.id, "cancel", (state) => {
      state.blocked = "调度子流程已取消：" + end.id;
      return { value: null, notify: true };
    }, true))
    : Effect.void,
}, Effect.fn(function* ({ parent, kind, slot }, run) {
  let context = null;
  let launch = null;

  for (let turn = 1; ; turn++) {
    const take = "claim-" + turn;
    const wake = "change-" + turn;
    const next = yield* json(take, transition(parent, run.id, take, (state) => {
      state.waiters = state.waiters.filter((address) => address.runId !== run.id);
      if (state.blocked || queueDrained(state)) return { value: { action: "end" } };
      const job = claim(state, kind);
      if (job) {
        const catalog = state.items.map(({ task, status }) => ({
          id: task.id,
          deliverable: task.deliverable,
          acceptance: task.acceptance,
          criteria: task.criteria,
          dependsOn: task.dependsOn,
          paths: task.paths,
          status,
        }));
        return { value: { action: "run", job, catalog, analysis: state.analysis } };
      }
      state.waiters.push({ runId: run.id, wait: wake, kind });
      return { value: { action: "wait" } };
    }));
    if (next.action === "end") return null;
    if (next.action === "wait") {
      yield* wait(wake, { returns: Schema.Null, timeout: "30 minutes" });
      continue;
    }

    // Lazily load context on the first claimed job so idle standby lanes incur zero snapshot overhead.
    if (!context) {
      context = yield* json("context", readState(parent, "context"), true);
      launch = makeLaunch(context.project, context.request, context.snapshot);
      yield* title(roleLabel(context.snapshot, laneRoles[kind], slot) + " · " + context.request.slice(0, 80));
    }

    const { job, catalog } = next;
    const { workThread, ...jobPayload } = job;
    const name = kind + "-" + turn;
    const handoff = job.task.handoff ?? {
      title: job.task.deliverable,
      work: job.task.assignment,
      test: job.task.acceptance,
      review: job.task.deliverable,
    };
    const route = "第 " + (job.dispatchNumber ?? "?") + " 路 · " + handoff.title;
    const assignment = ["### " + route, handoff[kind], job.task.splitReason].filter(Boolean).join("\n\n");
    const threadLabel = {
      slot,
      subject: route + " · " + job.task.id + " · 第 " + job.attempt + " 轮",
      handoff: assignment,
    };
    const basis = "需求分析、工程命令、共享契约与假设：\n" + format(next.analysis);

    if (kind === "work") {
      const brief = [
        "高质量完成当前任务，读写范围严格限定在声明的 paths 内。先读同目录既有代码风格、分层规范、共享契约（analysis.contracts）与错误处理模式，保持项目架构一致。",
        "逐条落实 task.criteria 中的全部业务与交互要求：涉及状态与界面时完整覆盖正常态、加载防抖态、空数据与筛选无结果区分、异常报错恢复及键盘/重置交互。提交 done 前必须实际执行 analysis.commands 中的类型检查/构建/单测自检，把实际执行的命令和结果如实填入 verifications，并清理调试日志。",
        "越界脱困规则：严禁触碰 paths 之外的文件以及运行前已有的脏文件。若推进本任务必须先修改 paths 之外的文件（如公共类型、工具或路由入口），切勿越界修改：若阻塞当前实现，status 填 blocked 并写明需修改的外部文件路径与接口诉求（验收会补派前置任务解阻）；若本项内部可先完成，则完成本项并将外部待接线/修改项写入 gaps。",
        "在 summary 写明实际改动与效果。changedFiles 逐个列出本任务实际新增、修改、删除的文件（项目相对路径，含重命名新旧路径及本任务前几轮仍保留的变更）；无文件改动填 []。先前误报或已彻底回滚的文件列入 retractFiles。",
        "工作流在整体终验通过后统一创建 Git 提交。研发阶段请保留工作区改动，禁止执行 git commit、git reset、git checkout 或切换分支。",
        basis,
        "运行前已有未提交基线文件（禁止修改或纳入 changedFiles）：\n" + format(context.baselineDirty ?? []),
        "任务与上游交接：\n" + format(jobPayload),
      ].join("\n\n");
      const work = workThread
        ? yield* continueThread(name, workThread, assignment + "\n\n" + brief, WorkReport)
        : yield* launch(name, job.task.role, brief, WorkReport, threadLabel);
      yield* submitProposal(context, parent, run.id, "deliver-" + turn, work, WorkReport, null, (state, report) => {
        const changedFiles = mergedFiles(job, report);
        const mergedReport = { ...report, changedFiles };
        validateWorkReport(mergedReport, state.analysis?.commands ?? []);
        finishWork(state, job, mergedReport, work.thread);
        return null;
      });
    } else if (kind === "test") {
      const response = yield* launch(name, "tester", [
        "对照 task.criteria 与 analysis.contracts 独立实测本轮交付，优先复用 analysis.commands 中的命令，从真实入口验证正向主路径（happy-path）、空值/极值边界（boundary）、状态联动（state-sync）、错误恢复（error-recovery）及相邻功能防回归（regression）。禁止仅凭阅读源码替代实际运行验证。",
        "在 checks 中逐项记录 kind、category、status、操作、预期、实际观察与证据。发现可修复缺陷填 rework 并给出精确复现步骤、输入条件与观察差异；外部环境阻止实测填 blocked；仅当本轮执行完成且适用检查全部通过时填 pass。",
        "若重测前需先补充其他制作任务，随 rework 在 prerequisites 新增前置任务或在 waitFor 引用已有任务 ID。",
        testingRules,
        taskRules,
        "现有任务目录：\n" + format(catalog),
        basis,
        "被测任务与研发回报：\n" + format(jobPayload),
      ].join("\n\n"), TestResult, threadLabel);
      yield* submitProposal(context, parent, run.id, "tested-" + turn, response, TestResult, "prerequisites", (state, test) => {
        const required = { ...job.task.experience };
        for (const expKind of job.retestKinds ?? []) required[expKind] = true;
        const expectEdgeCase = Boolean(job.report?.changedFiles?.length && (job.task.criteria?.length ?? 0) > 1);
        validateTestResult(test, required, { expectEdgeCase });
        finishTest(state, job, test);
        return null;
      });
    } else {
      const response = yield* launch(name, "reviewer", [
        "以只读方式严格验收本项任务，并在 rubric 中逐项给出评分（pass / fail / na）：businessLogic（对照 task.criteria 核查业务逻辑闭环与边界规则）、interactionUx（五态体验、视觉可读性与操作反馈；纯后端/无界面任务填 na）、codeQuality（架构贴合度、类型安全、无硬编码密钥与调试残留；无代码变更填 na）、contractAndGit（analysis.contracts 及下游依赖契约一致性、paths 范围内 Git 差异零误差）。",
        "若研发回报为 done：四项适用评分全部达标且独立测试充分才填 status: pass；任一维度不达标必须填 rework 并写明具体修复与复验条件。",
        "若研发回报为 blocked：核实受阻原因是否属实（含因 paths 范围不足需外部前置修改的情况）。如项目内本范围即可解决则填 rework 指导研发继续；如需补充外部路径任务或前置任务解阻，填 blocked 并在 followups / waitFor 指定前置项（依赖不得指回当前任务）；确需外部输入或权限时填 blocked 并写明缺失条件。blocked 回报不可直接填 pass。",
        "并发工作区隔离核对：多路任务共享同一工作树。请限定在本任务的 paths 范围内（如 git status --porcelain -- <paths>）核对 report.changedFiles，排除运行前基线脏文件（baselineDirty）、其他已验收任务文件（jobPayload.approvedFiles）以及 paths 之外其他并行在途任务的改动。",
        "逐条核对研发列出的 gaps 并排查遗漏，在 evidence 说明每项缺口已满足、已有任务覆盖或需补派的依据；确有新工作填入 followups，否则填 []。",
        basis,
        "运行前基线脏文件（baselineDirty）：\n" + format(context.baselineDirty ?? []),
        taskRules,
        "现有任务目录：\n" + format(catalog),
        "当前交付与前置证据：\n" + format(jobPayload),
      ].join("\n\n"), Finding, threadLabel);
      yield* submitProposal(context, parent, run.id, "record-" + turn, response, Finding, "followups", (state, finding) => {
        const hasInteraction = Boolean(job.task.experience?.ui || job.task.experience?.ux || (job.retestKinds?.length ?? 0) > 0);
        const hasCodeChanges = Boolean(job.report?.changedFiles?.length);
        validateReviewRubric(finding.status, finding.rubric, { hasInteraction, hasCodeChanges });
        finishReview(state, job, finding);
        return null;
      });
    }
  }
}));

const analysisAngles = [
  "用户目标、业务状态闭环与 UI/UX 五态交互边界",
  "现有代码架构、工程构建/测试命令与具体修改路径",
  "跨模块共享契约（数据结构/接口签名）、耦合边界与并行依赖关系",
  "极值/非法输入、异常恢复、并发防重与回归影响范围",
  "数据流转、状态同步一致性（分页/缓存/空态）与外部参考核实",
];

export default workflow("task-delivery", {
  version: 12,
  payload: Input,
  concurrency: 1,
  asks: { "skill-install": "安装工作流所需的 Skill" },
  onEnd: (_input, end) => clean(end.id),
}, Effect.fn(function* ({ project, request, agents }, run) {
  yield* title(request.trim().slice(0, 100));
  const skillPrompts = yield* requireSkills(project);
  const loadedSnapshot = yield* step(
    "config",
    { returns: RunConfig, retry: idempotentRetry },
    Effect.tryPromise(() => readRunConfig(skillPrompts)),
  );
  const counts = {
    ...loadedSnapshot.agents,
    ...agents,
    runtimeMode: agents?.runtimeMode === undefined ? loadedSnapshot.agents.runtimeMode : agents.runtimeMode,
  };
  const snapshot = { ...loadedSnapshot, agents: counts };
  const launch = makeLaunch(project, request, snapshot);
  const staffing = "本次最多可并行使用 " + counts.workers + " 名研发。analysis.summary 用一两句说明盘点了什么、用户要解决什么及分工依据；有证据时点出具体模块、版本或限制。";
  const baseline = yield* json("git-baseline", Effect.tryPromise(() => captureGitBaseline(project)), true);
  const context = {
    project,
    request,
    snapshot,
    workers: counts.workers,
    baselineDirty: baseline.dirty ?? [],
  };
  yield* step("init", { returns: Schema.Void }, initialize(run.id, context, {
    testing: true,
    maxAttempts: counts.maxAttempts,
  }));

  const autonomousRule = "自主收敛原则：对用户未逐一指明但可根据现有项目代码风格、已有字段命名、组件规范或通用工程惯例合理推断的业务与交互细节（如筛选重置分页、加载防抖、空数据与无匹配结果区分、错误提示），主动做出一致决策写入 analysis.contracts、analysis.assumptions 与任务 criteria，不要因次要细节停止等待用户；仅在确实缺少外部密钥、账号权限或需求存在根本矛盾时填写 blockedReason。";
  const team = counts.analysts > 1;
  const analysisBrief = team
    ? "先深入核实这项需求。将从你所负责角度查清的业务场景、代码现状、工程命令（analysis.commands）、共享契约（analysis.contracts）、耦合关系和具体完成标准写入 analysis，附上可定位出处。analysis.experience.ui 写整体涉及的界面和状态，ux 写用户操作路径与反馈，不适用填 null。由汇总人统一派工。"
    : "直接查阅资料与项目现状，核实工程命令（analysis.commands）、共享契约（analysis.contracts）、分析结论、可定位来源和待验证假设，并按原始目标制定高质量研发计划。\n" + staffing + "\n" + taskRules;

  const findings = yield* Effect.all(
    Array.from({ length: counts.analysts }, (_, index) => {
      const angle = analysisAngles[index % analysisAngles.length];
      return launch(
        "analyze-" + (index + 1),
        "analyst",
        [
          analysisBrief,
          autonomousRule,
          "你的重点分析视角：" + angle + "。",
        ].join("\n\n"),
        team ? Research : Plan,
        { slot: index + 1, subject: angle },
      );
    }),
    { concurrency: counts.analysts },
  );

  let plan = findings[0];
  if (team) {
    plan = yield* continueThread("merge-plans", plan.thread, [
      "你负责汇总各路调研并统一派工。先对照原始需求逐条列出可独立验收的业务功能与交互状态，核查项目源码消解不同视角间的分歧，汇总准确的 analysis.commands 与跨模块 analysis.contracts。",
      "公共依赖、共享类型与全局路由/入口接线必须明确归属或拆为前置基础任务；每项任务的 criteria 必须拆解为具体、可测的业务与交互检查条目；仔细核对 paths 与 dependsOn 无遗漏、无循环。前置纯接口/逻辑任务的 experience.ui 与 ux 填 null。",
      autonomousRule,
      staffing,
      taskRules,
      "各视角调研结果：\n" + format(findings.map((finding) => finding.value)),
    ].join("\n\n"), Plan);
  }

  const initial = yield* submitProposal(context, run.id, run.id, "plan", plan, Plan, "tasks", (state, proposal) => {
    if (proposal.blockedReason.trim()) return proposal.blockedReason;
    state.dispatchThread = plan.thread;
    state.analysis = proposal.analysis;
    appendTasks(state, proposal.tasks);
    return "";
  });
  if (initial) return yield* stop("需求分析受阻：" + initial);

  function revise(name, report, feedback) {
    return Effect.gen(function* () {
      const response = yield* continueThread(name, plan.thread, [
        "根据整体检查反馈补查资料并更新完整 analysis。需修复已有交付时将原任务 ID 列入 reopen；遗漏的新交付工作列入 tasks；纯调研结论偏差可直接修正 analysis 并补充依据。",
        "仅列出本轮新增任务与需重开的 ID；确有外部阻塞无法推进时填写 blockedReason。",
        autonomousRule,
        taskRules,
        "检查反馈：\n" + format(feedback),
        "当前分析与任务状态：\n" + format(report),
      ].join("\n\n"), RevisedPlan);

      const blocked = yield* submitProposal(context, run.id, run.id, name + "-apply", response, RevisedPlan, "tasks", (state, patch) => {
        if (patch.blockedReason.trim()) return patch.blockedReason;
        const changed = format(state.analysis) !== format(patch.analysis);
        if (patch.tasks.length || patch.reopen.length) {
          const outcome = applyGoal(state, {
            status: "more",
            evidence: format(feedback),
            tasks: patch.tasks,
            reopen: patch.reopen,
          });
          if (outcome !== "continue") throw new Error("请明确需要重开的已有任务 ID 或新增的独立交付任务。");
        } else if (!changed) {
          throw new Error("请根据反馈更新分析结论、补充证据，或指定返工/新增任务。");
        }
        state.analysis = patch.analysis;
        return "";
      });
      if (blocked) return yield* stop("需求分析受阻：" + blocked);
    });
  }

  for (let epoch = 1; ; epoch++) {
    const pending = yield* json("pending-" + epoch, Effect.map(
      readState(run.id, "queue"),
      (state) => !state.blocked && !queueDrained(state),
    ));

    if (pending) {
      const children = [];
      for (const [kind, count] of [
        ["work", counts.workers],
        ["test", counts.testers],
        ["review", counts.reviewers],
      ]) {
        for (let i = 1; i <= count; i++) {
          children.push(invoke(kind + "-lane-" + epoch + "-" + i, lane, { parent: run.id, kind, slot: i }));
        }
      }
      const ends = yield* Effect.all(children, { concurrency: "unbounded" });
      const abnormal = ends.find((end) => end.outcome !== "completed");
      if (abnormal) return yield* stop("子流程异常结束：" + abnormal.reason);
    }

    const report = yield* json("summary-" + epoch, Effect.map(readState(run.id, "queue"), (state) => ({
      blocked: state.blocked,
      drained: queueDrained(state),
      analysis: state.analysis,
      tasks: summary(state),
    })));
    if (report.blocked) return yield* stop(report.blocked);
    if (!report.drained) return yield* stop("队列仍有未验收任务，请查看子流程记录。");

    const files = { project, tasks: report.tasks };
    const expected = yield* json("delivery-files-" + epoch, Effect.tryPromise(() => captureDeliveryFiles(files)), true);
    const required = overallExperience(report);
    const anyCodeChanges = report.tasks.some((item) => (item.report?.changedFiles?.length ?? 0) > 0);
    const response = yield* launch(
      "goal-test-" + epoch,
      "tester",
      [
        "站在真实终端用户视角，检查整组产物组合后能否完整、流畅、无死角满足原始需求。执行项目级构建/类型检查/回归测试（参考 analysis.commands），并从真实入口验证跨任务衔接、功能接线（确认新增模块均已接入真实入口而非孤立死代码）、状态同步、边界输入与错误恢复表现。",
        "若本次仅交付调研结论，回到引用的源文件或原始数据独立复核。逐项记录检查内容、分类（category）、预期与实际结果；可修复问题填 rework，外部条件缺失填 blocked。",
        testingRules,
        "本轮必须覆盖的体验检查范围：\n" + format(required),
        "当前整体交付：\n" + format(report),
      ].join("\n\n"),
      GoalTestResult,
      {
        subject: "整体交付 · 第 " + epoch + " 轮",
        model: snapshot.stageModels.integrationTesting,
        thinking: snapshot.stageThinking.integrationTesting,
      },
    );

    const goalTest = yield* submitProposal(
      context,
      run.id,
      run.id,
      "goal-test-report-" + epoch,
      response,
      GoalTestResult,
      null,
      (_state, test) => {
        validateTestResult(test, required, { expectEdgeCase: anyCodeChanges });
        return test;
      },
    );
    if (goalTest.status === "blocked") return yield* stop("整体测试受阻：" + goalTest.evidence);
    if (goalTest.status === "rework") {
      yield* revise("test-feedback-" + epoch, report, goalTest);
      continue;
    }

    const workspaceAudit = yield* json(
      "workspace-audit-" + epoch,
      Effect.tryPromise(() => auditWorkspaceChanges({ project, baseline, tasks: report.tasks })),
      true,
    );

    const review = yield* launch(
      "goal-review-" + epoch,
      "reviewer",
      [
        "以只读方式在项目中对完整原始目标执行终验，并在 rubric 中逐项评分（businessLogic、interactionUx、codeQuality、contractAndGit）：核查所有业务细节闭环、交互五态体验、代码架构整洁度、真实入口接线及拆解时可能遗漏的要求。",
        "重点核查下方工作区审计结果（workspaceAudit）：若 unclaimedFiles 非空（存在本轮产生但未被任何任务认领的遗漏改动或残留产物），或 baselineConflicts 非空（触碰了运行前已有的脏文件），不得返回 pass，必须返回 more 并通过 reopen 或新增任务纳管/清理后再终验。",
        "四维适用评分全部 pass 且工作区审计干净才返回 status: pass、实际核验证据、tasks:[]、reopen:[]。仍有可交付缺口时返回 more，并给出新增 tasks 或需重开的 reopen 任务 ID。",
        "修复既有任务用 reopen，全新交付才用新 ID。若缺口在于需求理解或调研依据，返回 analyze 并在 evidence 中列出待补查问题。确需外部输入时返回 blocked。",
        taskRules,
        "工作区审计结果（workspaceAudit）：\n" + format(workspaceAudit),
        "需求分析、各路交付与单项测试：\n" + format(report),
        "整体测试结论：\n" + format(goalTest),
      ].join("\n\n"),
      Decision,
      {
        subject: "整体交付 · 第 " + epoch + " 轮",
        model: snapshot.stageModels.finalAcceptance,
        thinking: snapshot.stageThinking.finalAcceptance,
      },
    );

    const verdict = yield* submitProposal(context, run.id, run.id, "goal-" + epoch, review, Decision, "tasks", (state, decision) => {
      if (decision.status === "analyze") {
        if (decision.tasks.length || decision.reopen.length) {
          throw new Error("返回 analyze 时请将 tasks 和 reopen 留空，在 evidence 中写明待补查问题交回产品线程统一处理。");
        }
        return { outcome: "analyze", evidence: decision.evidence };
      }
      if (decision.status === "pass" && (workspaceAudit.baselineConflicts.length > 0 || workspaceAudit.unclaimedFiles.length > 0)) {
        throw new Error(
          "工作区审计未通过（未认领文件：" + (workspaceAudit.unclaimedFiles.join("、") || "无") +
            "；基线冲突：" + (workspaceAudit.baselineConflicts.join("、") || "无") +
            "），请返回 more 重开对应任务或新增清理任务处理，不能直接 pass。",
        );
      }
      validateReviewRubric(decision.status, decision.rubric, {
        hasInteraction: Boolean(required.ui || required.ux),
        hasCodeChanges: anyCodeChanges,
      });
      const outcome = applyGoal(state, decision);
      if (decision.status === "more" && outcome === "blocked") {
        throw new Error("终验判定仍有缺口，请给出新增 tasks 或在 reopen 中指定待返工任务 ID；若客观受阻请改为 blocked。");
      }
      return { outcome, evidence: decision.evidence, blocker: state.blocked };
    });

    if (verdict.outcome === "blocked") return yield* stop(verdict.blocker);
    if (verdict.outcome === "analyze") {
      yield* revise("acceptance-feedback-" + epoch, report, verdict.evidence);
      continue;
    }
    if (verdict.outcome === "complete") {
      const dispatchOverview = yield* step(
        "dispatch-record",
        { returns: Schema.String },
        Effect.map(readState(run.id, "queue"), (state) => formatDispatchOverview({
          state,
          workers: counts.workers,
          profile: snapshot.profiles.builder,
          phase: "final",
        })),
      );
      const delivery = { project, request, tasks: report.tasks, goalTest, evidence: verdict.evidence };
      const message = yield* editGitMessage({
        ...delivery,
        model: snapshot.stageModels.gitWriting,
        runtimeMode: counts.runtimeMode,
        identity: roleLabel(snapshot, "reviewer"),
        skillNames: snapshot.writingSkills.gitWriting,
      });
      const git = yield* json("git-commit", Effect.tryPromise(async () => {
        try {
          return await finalizeGit({
            ...delivery,
            baseline,
            runId: run.id,
            message,
            verifyFiles: () => verifyDeliveryFiles({ ...files, expected }),
          });
        } catch (error) {
          throw new Error("整体终验已通过，Git 提交受阻：" + (error?.message ?? String(error)), { cause: error });
        }
      }));
      return {
        request,
        agents: counts,
        analysis: report.analysis,
        tasks: report.tasks,
        dispatchOverview,
        test: goalTest,
        evidence: verdict.evidence,
        git,
      };
    }
  }
}));
