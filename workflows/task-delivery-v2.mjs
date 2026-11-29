import {
  Input, Snapshot, Plan, WorkReport, Finding, Decision, loadSnapshot, makeLaunch,
} from "./task-delivery/config-v2.mjs";
import {
  appendTasks, claim, finishWork, finishReview, queueDrained, summary, applyGoal,
} from "./task-delivery/queue.mjs";
import { initialize, readState, transition, propose, clean } from "./task-delivery/journal.mjs";

const { workflow, step, agent, wait, invoke, title, stop } = T3;
const json = (name, effect) => step(name, { returns: Schema.Json }, effect);
const format = (data) => JSON.stringify(data, null, 2);
const continueThread = (name, thread, brief, returns) =>
  agent(name, { thread, brief, returns, timeout: "1 hour" });
const taskRules = [
  "任务使用稳定的小写英文 ID，取名表达交付内容。每项写明 role、assignment、deliverable、acceptance、dependsOn 和 paths。",
  "dependsOn 引用必须先通过验收的任务 ID；同批可以互相引用，但不得形成循环。",
  "paths 列出本项执行和验收实际涉及的读写文件或目录（相对项目根目录）。不确定范围、使用跨目录工具或别名时填 [\".\"]。",
  "researcher 以只读方式提交结构化调研结论。凡需写文件，分给 builder。只创建实现原始目标所需的工作。",
].join("\n");

// The function that changes the queue validates the model's proposal. A rejected
// proposal is corrected in the same thread, with a new stable journal step name.
function submitProposal(name, response, schema, commit) {
  return Effect.gen(function* () {
    for (let revision = 1; ; revision++) {
      const token = name + "-" + revision;
      const result = yield* json(token, commit(token, response.value));
      if (result.accepted) return result.result;
      response = yield* continueThread(token + "-correct", response.thread,
        "队列拒绝了本次提案，原因如下。请根据错误修正并重新提交完整结果。\n" + result.reason, schema);
    }
  });
}

const LaneInput = Schema.Struct({ parent: Schema.String, kind: Schema.Literals(["work", "review"]) });
const lane = workflow("task-delivery-lane", {
  version: 1, payload: LaneInput,
  onEnd: ({ parent }, end) => end.outcome === "cancelled"
    ? Effect.asVoid(transition(parent, end.id, "cancel", (state) => {
      state.blocked = "调度子流程已取消：" + end.id;
      return { value: null, notify: true };
    }, true))
    : Effect.void,
}, Effect.fn(function* ({ parent, kind }, run) {
  const context = yield* json("context", readState(parent, "context"));
  const launch = makeLaunch(context.project, context.request, context.snapshot);
  yield* title((kind === "work" ? "执行" : "审核") + " · " + context.request.slice(0, 80));

  for (let turn = 1; ; turn++) {
    const take = "claim-" + turn;
    const wake = "change-" + turn;
    const next = yield* json(take, transition(parent, run.id, take, (state) => {
      // A timeout can leave an old registration behind while the server is offline.
      state.waiters = state.waiters.filter((address) => address.runId !== run.id);
      if (state.blocked || queueDrained(state)) return { value: { action: "end" } };
      const job = claim(state, kind);
      if (job) {
        const catalog = state.items.map(({ task, status }) => ({ id: task.id, deliverable: task.deliverable, status }));
        return { value: { action: "run", job, catalog } };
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
    if (kind === "work") {
      const brief = [
        "完成当前任务，范围限定为声明的 paths。检查现存成果，给出可独立复核的实际证据。",
        "把发现的、原目标仍需完成的工作逐条写入 gaps；无缺口填 []。遇到缺少前置工作或外部信息时返回 blocked 并说明原因。",
        "任务与上游交接：\n" + format(job),
      ].join("\n\n");
      const work = job.report?.thread
        ? yield* continueThread(name, job.report.thread, brief, WorkReport)
        : yield* launch(name, job.task.role, brief, WorkReport);
      const token = "deliver-" + turn;
      yield* json(token, transition(parent, run.id, token, (state) => {
        finishWork(state, job, { ...work.value, thread: work.thread });
        return { value: null, notify: true };
      }));
    } else {
      const response = yield* launch(name, "reviewer", [
        "现在独立验收这一项，直接核验交付和证据。pass 表示本项通过；可由原执行者修复时返回 rework，写清复验条件。",
        "逐条核对执行者的 gaps，并自行检查遗漏。在 evidence 说明每个缺口已满足、已有任务覆盖或需补派的依据。确有新工作必须填入 followups，没有就返回 []。",
        "若返工需要等待其他任务，在 waitFor 指定这些任务的 ID（含本次新增项）；无需等待时填 []。若受阻，可追加解阻任务，其依赖不能指回当前任务。确需外部输入时写明缺口。",
        taskRules, "现有任务：\n" + format(catalog), "当前交付与前置证据：\n" + format(job),
      ].join("\n\n"), Finding);
      yield* submitProposal("record-" + turn, response, Finding, (token, finding) =>
        transition(parent, run.id, token, propose((state) => {
          finishReview(state, job, finding);
          return null;
        })));
    }
  }
}));

const analysisAngles = ["需求与整体交付", "验收条件、遗漏与边界", "现存产物、任务依赖与可并行部分"];

export default workflow("task-delivery", {
  version: 2, payload: Input, concurrency: 1,
  onEnd: (_input, end) => clean(end.id),
}, Effect.fn(function* ({ project, request, agents }, run) {
  yield* title(request.trim().slice(0, 100));
  const snapshot = yield* step("config", { returns: Snapshot }, Effect.tryPromise(loadSnapshot));
  const counts = { ...snapshot.agents, ...agents };
  const launch = makeLaunch(project, request, snapshot);
  yield* step("init", { returns: Schema.Void }, initialize(run.id, { project, request, snapshot }));

  const drafts = yield* Effect.all(Array.from({ length: counts.analysts }, (_, index) =>
    launch("analyze-" + (index + 1), "analyst", [
      "检查原始需求与项目现状，提出最小可执行任务图。确认已达成时可以返回空任务列表。",
      "仅在确实缺少用户输入或权限时填写 blockedReason，其余情况留空。",
      "你的重点是" + analysisAngles[index % analysisAngles.length] + "。", taskRules,
    ].join("\n\n"), Plan)), { concurrency: counts.analysts });
  let plan = drafts[0];
  if (drafts.length > 1) {
    plan = yield* continueThread("merge-plans", plan.thread, [
      "你负责合并分析结果。统一 task ID，去重并核对任务之间的依赖、读写路径和完整目标。",
      taskRules, format(drafts.map((draft) => draft.value)),
    ].join("\n\n"), Plan);
  }
  const initial = yield* submitProposal("plan", plan, Plan, (token, proposal) =>
    transition(run.id, run.id, token, propose((state) => {
      if (proposal.blockedReason.trim()) return proposal.blockedReason;
      appendTasks(state, proposal.tasks);
      return "";
    })));
  if (initial) return yield* stop("需求分析受阻：" + initial);

  for (let epoch = 1; ; epoch++) {
    const children = [];
    for (const [kind, count] of [["work", counts.workers], ["review", counts.reviewers]]) {
      for (let i = 1; i <= count; i++) {
        children.push(invoke(kind + "-lane-" + epoch + "-" + i, lane, { parent: run.id, kind }));
      }
    }
    const ends = yield* Effect.all(children, { concurrency: "unbounded" });
    const abnormal = ends.find((end) => end.outcome !== "completed");
    if (abnormal) return yield* stop("子流程结束：" + abnormal.reason);
    const report = yield* json("summary-" + epoch, Effect.map(readState(run.id, "queue"), (state) => ({
      blocked: state.blocked, drained: queueDrained(state), tasks: summary(state),
    })));
    if (report.blocked) return yield* stop(report.blocked);
    if (!report.drained) return yield* stop("队列仍有未验收任务，请查看子流程记录。");

    const review = yield* launch("goal-review-" + epoch, "reviewer", [
      "在项目中独立验证完整原始目标，包括所有交付物的组合效果、原始限制和任务拆解可能遗漏的要求。",
      "全部满足才返回 pass、实际证据、tasks:[]、reopen:[]。发现缺口必须返回 more 和可执行的 tasks 或待重开的原任务 ID。",
      "reopen 用于修复已交付任务；新工作才分配新 ID。确需外部输入且没有可执行项时返回 blocked 并说明所需信息。",
      taskRules, "已验收的交付与证据：\n" + format(report.tasks),
    ].join("\n\n"), Decision);
    const verdict = yield* submitProposal("goal-" + epoch, review, Decision, (token, decision) =>
      transition(run.id, run.id, token, propose((state) => {
        const outcome = applyGoal(state, decision);
        if (decision.status === "more" && outcome === "blocked") {
          throw new Error("目标仍有缺口。请给出新的任务定义或在 reopen 中指定返工任务；若客观受阻请提交具体原因。");
        }
        return { outcome, evidence: decision.evidence, blocker: state.blocked };
      })));
    if (verdict.outcome === "blocked") return yield* stop(verdict.blocker);
    if (verdict.outcome === "complete") return { request, agents: counts, tasks: report.tasks, evidence: verdict.evidence };
  }
}));
