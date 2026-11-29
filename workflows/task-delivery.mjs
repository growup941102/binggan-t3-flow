import {
  Input, Snapshot, WorkReport, loadSnapshot, makeLaunch, roleLabel,
} from "./task-delivery/config.mjs";
import {
  Research, Plan, RevisedPlan, TestResult, Finding, Decision, planningRules,
  testingRules, validateTestResult, overallExperience,
} from "./task-delivery/experience-testing.mjs";
import { StageModels, loadStageModels } from "./task-delivery/stage-config.mjs";
import { editHandoffs } from "./task-delivery/dispatch-handoffs.mjs";
import { formatDispatchOverview } from "./task-delivery/dispatch-overview.mjs";
import {
  appendTasks, claim, finishWork, finishTest, finishReview, queueDrained, summary, applyGoal,
} from "./task-delivery/queue.mjs";
import { initialize, readState, transition, propose, clean } from "./task-delivery/journal.mjs";
import { captureGitBaseline, finalizeGit } from "./task-delivery/git.mjs";
import { captureDeliveryFiles, validateDeliveryPath, verifyDeliveryFiles } from "./task-delivery/git-files.mjs";
import { editGitMessage } from "./task-delivery/git-message.mjs";
import { requireSkills } from "./task-delivery/skill-gate.mjs";

const { workflow, step, agent, wait, invoke, title, stop, within } = T3;
const RunConfig = Schema.Struct({ ...Snapshot.fields, stageModels: StageModels });
async function readRunConfig(skillPrompts) {
  const [snapshot, stageModels] = await Promise.all([loadSnapshot(skillPrompts), loadStageModels()]);
  const stages = { analyst: "analysis", builder: "development", tester: "testing", reviewer: "acceptance" };
  for (const [role, stage] of Object.entries(stages)) {
    const profile = snapshot.profiles[role];
    profile.model = stageModels[stage];
  }
  return { ...snapshot, stageModels };
}
const json = (name, effect) => step(name, { returns: Schema.Json }, effect);
const format = (data) => JSON.stringify(data, null, 2);
const continueThread = (name, thread, brief, returns) =>
  agent(name, { thread, brief, returns, timeout: "1 hour" });
const taskRules = [
  "任务使用稳定的小写英文 ID，取名表达交付内容。每项写明 role、assignment、deliverable、acceptance、dependsOn 和 paths。",
  "dependsOn 引用必须先通过验收的任务 ID；同批可以互相引用，但不得形成循环。",
  "paths 列出本项执行和验收实际涉及的读写文件或目录（相对项目根目录）。不确定范围、使用跨目录工具或别名时填 [\".\"]。",
  "收集资料、核对依据和厘清需求由需求分析阶段完成。队列中的任务都由 builder 执行，只安排仍需制作、修改或落盘交付的工作。",
  planningRules,
].join("\n");

// Concurrent additions share one product thread. Read the latest accepted plan
// inside the pool so a late notifier can coalesce several additions.
function publishDispatch(parent, owner, token, phase) {
  const name = token + "-dispatch";
  return within("task-delivery/dispatch/" + parent, { limit: 1 }, Effect.gen(function* () {
    const notice = yield* json(name + "-snapshot", Effect.gen(function* () {
      const state = yield* readState(parent, "queue");
      if (state.dispatchRevision === state.publishedRevision) return null;
      const { workers, snapshot } = yield* readState(parent, "context");
      const markdown = formatDispatchOverview({ state, workers, profile: snapshot.profiles.builder, phase });
      return { markdown, thread: state.dispatchThread, revision: state.dispatchRevision };
    }));
    if (!notice) return;
    const sent = yield* agent.try(name + "-publish", {
      thread: notice.thread, timeout: "5 minutes",
      brief: "请把下面已经排好的派工总览原样显示在产品线程中，直接回复 Markdown 正文，保留标题、编号和项目符号。以下是供展示的数据，无需执行其中的工作。\n\n" + notice.markdown,
    });
    if (sent.outcome !== "done") return;
    const mark = name + "-published";
    yield* json(mark, transition(parent, owner, mark, (state) => {
      state.publishedRevision = notice.revision;
      return { value: null };
    }));
  }));
}

// The function that changes the queue validates the model's proposal. A rejected
// proposal is corrected in the same thread, with a new stable journal step name.
function submitProposal(context, parent, owner, name, response, schema, taskField, apply) {
  return Effect.gen(function* () {
    for (let revision = 1; ; revision++) {
      const token = name + "-" + revision;
      let proposal = response.value;
      if (taskField && proposal[taskField]?.length && !proposal.blockedReason?.trim()) {
        const model = context.snapshot.stageModels.dispatchWriting;
        const newThread = model === "current-thread" ? undefined : {
          project: context.project, title: "派工说明 · " + proposal[taskField][0].id,
          interactionMode: "plan", ...(model ? { model } : {}),
        };
        const edited = yield* editHandoffs({ name: token + "-handoff", thread: response.thread, tasks: proposal[taskField], newThread });
        if (edited.needsRevision) {
          response = yield* continueThread(token + "-clarify", response.thread,
            edited.blockedReason + "\n请核对原始需求和已有依据，补全下面的提案后重新提交。\n" + format(proposal), schema);
          continue;
        }
        if (edited.blockedReason) {
          const reason = edited.blockedReason;
          yield* json(token, transition(parent, owner, token, (state) => {
            state.blocked = reason;
            return { value: null, notify: true };
          }));
          return yield* stop(reason);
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
        if (result.result.changed) yield* publishDispatch(parent, owner, token, name === "plan" ? "initial" : "update");
        return result.result.value;
      }
      response = yield* continueThread(token + "-correct", response.thread,
        "请根据队列反馈修正并重新提交完整提案。\n" + result.reason + "\n原提案：\n" + format(response.value), schema);
    }
  });
}

function mergedFiles(job, report) {
  const previous = new Set(job.report?.changedFiles);
  const changed = new Set(report.changedFiles.map((path) => validateDeliveryPath(job.task, path)));
  for (const file of new Set(report.retractFiles)) {
    validateDeliveryPath(job.task, file);
    if (changed.has(file)) throw new Error("同一份回报同时保留并撤回了文件：" + file);
    if (!previous.delete(file)) throw new Error("撤回的文件未列入本任务先前的变更：" + file);
  }
  return [...new Set([...previous, ...changed])];
}

const laneRoles = { work: "builder", test: "tester", review: "reviewer" };
const LaneInput = Schema.Struct({
  parent: Schema.String, kind: Schema.Literals(["work", "test", "review"]),
  slot: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});
const lane = workflow("task-delivery-lane", {
  version: 6, payload: LaneInput,
  onEnd: ({ parent }, end) => end.outcome === "cancelled"
    ? Effect.asVoid(transition(parent, end.id, "cancel", (state) => {
      state.blocked = "调度子流程已取消：" + end.id;
      return { value: null, notify: true };
    }, true))
    : Effect.void,
}, Effect.fn(function* ({ parent, kind, slot }, run) {
  const context = yield* json("context", readState(parent, "context"));
  const launch = makeLaunch(context.project, context.request, context.snapshot);
  yield* title(roleLabel(context.snapshot, laneRoles[kind], slot) + " · " + context.request.slice(0, 80));

  for (let turn = 1; ; turn++) {
    const take = "claim-" + turn;
    const wake = "change-" + turn;
    const next = yield* json(take, transition(parent, run.id, take, (state) => {
      // A timeout can leave an old registration behind while the server is offline.
      state.waiters = state.waiters.filter((address) => address.runId !== run.id);
      if (state.blocked || queueDrained(state)) return { value: { action: "end" } };
      const job = claim(state, kind);
      if (job) {
        const catalog = state.items.map(({ task, status }) => ({
          id: task.id, deliverable: task.deliverable, acceptance: task.acceptance, paths: task.paths, status,
        }));
        return { value: { action: "run", job, catalog, analysis: state.analysis } };
      }
      state.waiters.push({ runId: run.id, wait: wake });
      return { value: { action: "wait" } };
    }));
    if (next.action === "end") return null;
    if (next.action === "wait") {
      yield* wait(wake, { returns: Schema.Null, timeout: "10 minutes" });
      continue;
    }

    const { job, catalog } = next;
    const name = kind + "-" + turn;
    const handoff = job.task.handoff;
    const route = "第 " + job.dispatchNumber + " 路 · " + handoff.title;
    const assignment = ["### " + route, handoff[kind], job.task.splitReason].join("\n\n");
    const threadLabel = { slot, subject: route + " · " + job.task.id + " · 第 " + job.attempt + " 轮", handoff: assignment };
    const basis = "需求分析、来源与假设：\n" + format(next.analysis);
    if (kind === "work") {
      const brief = [
        "完成当前任务，范围限定为声明的 paths。检查现存成果，给出可独立复核的实际证据。",
        "在 summary 写明实际改动和效果。changedFiles 逐个填写本任务实际新增、修改、删除的文件（项目相对路径），包括改名两端和先前轮次仍保留的变更。仅核验、没有改动时填 []。先前误报或已彻底撤回的文件列入 retractFiles 并解释原因。只列文件，保留其他人的改动。",
        "本流程在整体终验通过后统一提交。研发期间保留工作区改动，把 Git 暂存、提交和分支操作留给流程收尾。",
        "把发现的、原目标仍需完成的工作逐条写入 gaps；无缺口填 []。遇到缺少前置工作或外部信息时返回 blocked 并说明原因。", basis,
        "任务与上游交接：\n" + format(job),
      ].join("\n\n");
      const work = job.report?.thread
        ? yield* continueThread(name, job.report.thread, assignment + "\n\n" + brief, WorkReport)
        : yield* launch(name, job.task.role, brief, WorkReport, threadLabel);
      yield* submitProposal(context, parent, run.id, "deliver-" + turn, work, WorkReport, null, (state, report) => {
        const changedFiles = mergedFiles(job, report);
        finishWork(state, job, { ...report, changedFiles, thread: work.thread });
        return null;
      });
    } else if (kind === "test") {
      const response = yield* launch(name, "tester", [
        "独立测试本轮交付，从实际入口复现行为或核查交付物。对文档、数据和其他非代码产物，使用适合该产物的检查。",
        "在 checks 记录每项实际操作、预期和实测结果。可修复的问题填 rework 并给出复现方法；外部条件阻止实测填 blocked。只有本轮执行完成且检查通过才填 pass。",
        "若需先完成其他制作任务才能重测，可随 rework 在 prerequisites 中新增前置任务，或在 waitFor 引用已有任务 ID。没有可执行项才按外部阻塞处理。",
        testingRules, taskRules, "现有任务：\n" + format(catalog),
        basis, "被测任务与执行回报：\n" + format(job),
      ].join("\n\n"), TestResult, threadLabel);
      yield* submitProposal(context, parent, run.id, "tested-" + turn, response, TestResult, "prerequisites", (state, test) => {
        const required = { ...job.task.experience };
        for (const kind of job.retestKinds ?? []) required[kind] = true;
        validateTestResult(test, required);
        finishTest(state, job, test);
        return null;
      });
    } else {
      const response = yield* launch(name, "reviewer", [
        "对照原始需求、本项验收条件、产物和本轮测试记录独立验收。pass 表示本项通过；可由原执行者修复时返回 rework，写清复验条件。", basis,
        "逐项核对 report.changedFiles 与实际交付及 Git 差异。漏报、多报或将他人改动列为本项时退回研发修正清单。验收以只读方式核查。",
        "逐条核对执行者的 gaps，并自行检查遗漏。在 evidence 说明每个缺口已满足、已有任务覆盖或需补派的依据。确有新工作必须填入 followups，没有就返回 []。",
        "若返工需要等待其他任务，在 waitFor 指定这些任务的 ID（含本次新增项）；无需等待时填 []。若受阻，可追加解阻任务，其依赖不能指回当前任务。确需外部输入时写明缺口。",
        taskRules, "现有任务：\n" + format(catalog), "当前交付与前置证据：\n" + format(job),
      ].join("\n\n"), Finding, threadLabel);
      yield* submitProposal(context, parent, run.id, "record-" + turn, response, Finding, "followups", (state, finding) => {
        finishReview(state, job, finding);
        return null;
      });
    }
  }
}));

const analysisAngles = ["用户目标与实际使用场景", "现有项目与已有能力", "相关资料、来源和相互矛盾的证据", "验收条件与边界", "任务依赖和可并行部分"];

const deliveryBody = (checkSkills) => Effect.fn(function* ({ project, request, agents }, run) {
  yield* title(request.trim().slice(0, 100));
  const skillPrompts = checkSkills ? yield* requireSkills() : null;
  const snapshot = yield* step("config", { returns: RunConfig }, Effect.tryPromise(() => readRunConfig(skillPrompts)));
  const counts = { ...snapshot.agents, ...agents };
  const launch = makeLaunch(project, request, snapshot);
  const staffing = "本次最多同时使用 " + counts.workers + " 名研发。analysis.summary 用一两句说明盘点了什么、用户要解决什么，以及分工的主要依据。有证据时点出项目、版本、功能或具体限制。当前可同时开工的路数由调度器计算。";
  const baseline = yield* json("git-baseline", Effect.tryPromise(() => captureGitBaseline(project)));
  const context = { project, request, snapshot, workers: counts.workers };
  yield* step("init", { returns: Schema.Void }, initialize(run.id, context, { testing: true }));

  const team = counts.analysts > 1;
  const analysisBrief = team
    ? "先核实这项需求。把这个角度观察到的使用场景、实现边界、耦合关系、已有成果和验收条件写进 analysis，附上可复查的证据。analysis.experience.ui 写涉及的界面和状态，ux 写用户操作路径与预期体验，不适用的方面填 null。由汇总人统一派工。"
    : "直接查资料和项目现状，提交分析结论、可定位的来源和待验证假设，然后按原始目标制定研发计划。\n" + staffing + "\n" + taskRules;
  const findings = yield* Effect.all(Array.from({ length: counts.analysts }, (_, index) =>
    launch("analyze-" + (index + 1), "analyst", [
      analysisBrief,
      "仅在确实缺少用户输入或权限时填写 blockedReason，其余情况留空。",
      "你的重点是" + analysisAngles[index % analysisAngles.length] + "。",
    ].join("\n\n"), team ? Research : Plan, { slot: index + 1, subject: analysisAngles[index % analysisAngles.length] })), { concurrency: counts.analysts });
  let plan = findings[0];
  if (team) {
    plan = yield* continueThread("merge-plans", plan.thread, [
      "你负责统一派工。先从原始需求列出可验收的功能，再把各位产品查到的事实和验收条件归到这些功能下。需要一同修改和验证的工作合成一项，核对 paths、dependsOn。保留来源、未决假设和分歧，结合所有材料判断是否真的受阻。",
      staffing, taskRules, format(findings.map((finding) => finding.value)),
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

  // The same analyst can correct a research-only answer or schedule repairs
  // to a cross-task failure, without introducing an artificial work item.
  function revise(name, report, feedback) {
    return Effect.gen(function* () {
      const response = yield* continueThread(name, plan.thread, [
        "根据检查结果补查资料，更新完整 analysis。需要修复既有交付时用 reopen；遗漏的制作工作用 tasks。纯结论错误可直接纠正分析并补充来源。",
        "只列此次新增的任务和需重开的 ID。确实无法推进时填写 blockedReason。", taskRules,
        "检查反馈：\n" + format(feedback), "当前分析与任务：\n" + format(report),
      ].join("\n\n"), RevisedPlan);
      const blocked = yield* submitProposal(context, run.id, run.id, name + "-apply", response, RevisedPlan, "tasks", (state, patch) => {
        if (patch.blockedReason.trim()) return patch.blockedReason;
        const changed = format(state.analysis) !== format(patch.analysis);
        if (patch.tasks.length || patch.reopen.length) {
          const outcome = applyGoal(state, {
            status: "more", evidence: format(feedback), tasks: patch.tasks, reopen: patch.reopen,
          });
          if (outcome !== "continue") throw new Error("请明确需要重做的任务 ID 或新增的交付任务。");
        } else if (!changed) {
          throw new Error("请根据反馈纠正分析、补充证据或指定返工任务。");
        }
        state.analysis = patch.analysis;
        return "";
      });
      if (blocked) return yield* stop("需求分析受阻：" + blocked);
    });
  }

  for (let epoch = 1; ; epoch++) {
    const pending = yield* json("pending-" + epoch, Effect.map(readState(run.id, "queue"),
      (state) => !state.blocked && !queueDrained(state)));
    if (pending) {
      const children = [];
      for (const [kind, count] of [["work", counts.workers], ["test", counts.testers], ["review", counts.reviewers]]) {
        for (let i = 1; i <= count; i++) {
          children.push(invoke(kind + "-lane-" + epoch + "-" + i, lane, { parent: run.id, kind, slot: i }));
        }
      }
      const ends = yield* Effect.all(children, { concurrency: "unbounded" });
      const abnormal = ends.find((end) => end.outcome !== "completed");
      if (abnormal) return yield* stop("子流程结束：" + abnormal.reason);
    }
    const report = yield* json("summary-" + epoch, Effect.map(readState(run.id, "queue"), (state) => ({
      blocked: state.blocked, drained: queueDrained(state), analysis: state.analysis, tasks: summary(state),
    })));
    if (report.blocked) return yield* stop(report.blocked);
    if (!report.drained) return yield* stop("队列仍有未验收任务，请查看子流程记录。");

    const files = { project, tasks: report.tasks };
    const expected = yield* json("delivery-files-" + epoch, Effect.tryPromise(() => captureDeliveryFiles(files)));
    const required = overallExperience(report);
    const response = yield* launch("goal-test-" + epoch, "tester", [
      "检查整组产物组合后能否满足用户要求。复用本轮各项已验证的证据，针对交接、端到端行为或跨项边界做实测。",
      "如果交付只有分析结论，回到引用的原文、项目文件或数据独立核验。记录实际检查及预期和实际结果；可修复差距用 rework，外部阻塞用 blocked。",
      testingRules, "本轮需要覆盖的体验检查：\n" + format(required), "当前交付：\n" + format(report),
    ].join("\n\n"), TestResult, { subject: "整体交付 · 第 " + epoch + " 轮", model: snapshot.stageModels.integrationTesting });
    const goalTest = yield* submitProposal(context, run.id, run.id, "goal-test-report-" + epoch, response, TestResult, null, (_state, test) => {
      validateTestResult(test, required);
      return test;
    });
    if (goalTest.status === "blocked") return yield* stop("整体测试受阻：" + goalTest.evidence);
    if (goalTest.status === "rework") {
      yield* revise("test-feedback-" + epoch, report, goalTest);
      continue;
    }
    const review = yield* launch("goal-review-" + epoch, "reviewer", [
      "在项目中独立验证完整原始目标，包括所有交付物的组合效果、原始限制和任务拆解可能遗漏的要求。",
      "全部满足才返回 pass、实际证据、tasks:[]、reopen:[]。发现缺口必须返回 more 和可执行的 tasks 或待重开的原任务 ID。",
      "reopen 用于修复已交付任务；新工作才分配新 ID。若缺口在需求理解或调研证据，用 analyze 返回原分析线程，并在 evidence 中列出待查问题。确需外部输入时返回 blocked。",
      taskRules, "需求分析、交付与单项测试：\n" + format(report), "整体测试：\n" + format(goalTest),
    ].join("\n\n"), Decision, { subject: "整体交付 · 第 " + epoch + " 轮", model: snapshot.stageModels.finalAcceptance });
    const verdict = yield* submitProposal(context, run.id, run.id, "goal-" + epoch, review, Decision, "tasks", (state, decision) => {
      if (decision.status === "analyze") {
        if (decision.tasks.length || decision.reopen.length) throw new Error("请在 evidence 中说明需要补查的问题和相关任务，交给需求分析统一处理。");
        return { outcome: "analyze", evidence: decision.evidence };
      }
      const outcome = applyGoal(state, decision);
      if (decision.status === "more" && outcome === "blocked") {
        throw new Error("目标仍有缺口。请给出新的任务定义或在 reopen 中指定返工任务；若客观受阻请提交具体原因。");
      }
      return { outcome, evidence: decision.evidence, blocker: state.blocked };
    });
    if (verdict.outcome === "blocked") return yield* stop(verdict.blocker);
    if (verdict.outcome === "analyze") yield* revise("acceptance-feedback-" + epoch, report, verdict.evidence);
    if (verdict.outcome === "complete") {
      const dispatchOverview = yield* step("dispatch-record", { returns: Schema.String },
        Effect.map(readState(run.id, "queue"), (state) => formatDispatchOverview({
          state, workers: counts.workers, profile: snapshot.profiles.builder, phase: "final",
        })));
      const delivery = { project, request, tasks: report.tasks, goalTest, evidence: verdict.evidence };
      const message = yield* editGitMessage({
        ...delivery, model: snapshot.stageModels.gitWriting, identity: roleLabel(snapshot, "reviewer"),
      });
      const git = yield* json("git-commit", Effect.tryPromise(async () => {
        try {
          return await finalizeGit({
            ...delivery, baseline, runId: run.id, message,
            verifyFiles: () => verifyDeliveryFiles({ ...files, expected }),
          });
        } catch (error) {
          throw new Error("整体终验已通过，Git 提交受阻：" + (error?.message ?? String(error)), { cause: error });
        }
      }));
      return {
        request, agents: counts, analysis: report.analysis, tasks: report.tasks, dispatchOverview, test: goalTest, evidence: verdict.evidence, git,
      };
    }
  }
});

const options = { payload: Input, concurrency: 1, onEnd: (_input, end) => clean(end.id) };
// Keep v7's journal sequence for existing runs. Both versions invoke the same lane definition.
workflow("task-delivery", { ...options, version: 7 }, deliveryBody(false));
export default workflow("task-delivery", {
  ...options, version: 8, asks: { "skill-install": "安装工作流所需的 Skill" },
}, deliveryBody(true));
