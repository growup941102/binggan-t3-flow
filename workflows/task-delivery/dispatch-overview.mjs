import { claim, holdsPaths, pathConflict } from "./queue.mjs";

const stages = {
  working: "研发中",
  "awaiting-test": "待测试",
  testing: "测试中",
  "awaiting-review": "待验收",
  reviewing: "验收中",
  approved: "单项验收已通过",
  blocked: "受阻",
};

function availableWork(state, workers) {
  // Simulate claims on shallow item copies to observe exact path-lock and dependency rules.
  const preview = { ...state, items: state.items.map((item) => ({ ...item })) };
  const occupied = state.items.filter((item) => item.status === "working").length;
  const available = new Set();
  for (let slot = occupied; slot < workers; slot++) {
    const job = claim(preview, "work");
    if (!job) break;
    available.add(job.task.id);
  }
  return available;
}

const route = (item) => "第 " + (item.dispatchNumber ?? "?") + " 路";

function schedulingNote(item, byId, available) {
  if (item.status === "blocked" && item.feedback) return "受阻。" + item.feedback;
  if (item.status !== "ready") return stages[item.status] ?? item.status;
  const deps = new Set([...item.task.dependsOn, ...(item.waitFor ?? [])]);
  const waiting = [...deps].map((id) => byId.get(id)).filter((dep) => dep && dep.status !== "approved");
  if (waiting.length) return "等" + waiting.map(route).join("、") + "通过验收后接手";
  if (available.has(item.task.id)) return item.attempt > 0 ? "可由原研发返工" : "";
  const overlap = [...byId.values()].find((other) =>
    other.task.id !== item.task.id &&
    (holdsPaths(other) || available.has(other.task.id)) &&
    pathConflict(item.task, other.task)
  );
  if (overlap) return "这项与" + route(overlap) + "涉及相同的文件范围，等该路完成单项验收后接手";
  return "等待空闲研发接手";
}

export function formatDispatchOverview({ state, workers, profile, phase }) {
  const items = [...state.items].sort((a, b) => (a.dispatchNumber ?? 0) - (b.dispatchNumber ?? 0));
  const byId = new Map(items.map((item) => [item.task.id, item]));
  const available = availableWork(state, workers);
  const heading = { initial: "本次派工", update: "派工更新", final: "交付分工记录" }[phase] ?? "派工总览";
  const blocks = ["## " + heading];
  if (state.analysis?.summary) blocks.push(state.analysis.summary);
  if (items.length === 0) {
    if (state.blocked) blocks.push("当前受阻。" + state.blocked);
    else if (phase === "final") blocks.push("本次交付无需研发改动，研发任务共 0 项。");
    else blocks.push("这次无需研发改动。已有成果和调研依据直接交给整体测试核对，再由验收确认是否满足需求。");
    return blocks.join("\n\n");
  }

  let opening = "共 " + items.length + " 路研发任务。";
  if (state.blocked) {
    opening += "当前受阻。" + state.blocked;
  } else if (available.size) {
    const names = [...available].map((id) => byId.get(id)).filter(Boolean).map(route).join("、");
    opening += names + (available.size > 1 ? "可同时开工。" : "可开工。");
  } else if (items.every((item) => item.status === "approved")) {
    opening += "各路均已通过单项验收。";
  }
  blocks.push(opening);

  const owner = profile?.displayName || "研发";
  const model = profile?.model?.model;
  for (const item of items) {
    const { task } = item;
    const handoff = task.handoff ?? {
      title: task.deliverable,
      work: task.assignment,
      test: task.acceptance,
      review: task.deliverable,
    };
    const note = state.blocked && item.status === "ready" ? "等待阻塞解除" : schedulingNote(item, byId, available);
    const assignment = owner + (model ? " · " + model : "");
    blocks.push("### " + route(item) + " · " + handoff.title + "（" + assignment + "）");
    if (note) blocks.push(note);
    blocks.push(handoff.work);
    if (task.splitReason) blocks.push(task.splitReason);
    blocks.push("**测试**　" + handoff.test + "\n\n**验收**　" + handoff.review);
  }
  blocks.push(phase === "final"
    ? "各路工作已完成单项验收，整体测试和终验均已通过。Git 提交情况见本次运行结果。"
    : "每一路做完就交给测试，通过后由验收核对。等各路都通过，再把成果合起来做整体测试和终验。有文件变更时，最后统一提交到本地 Git。");
  return blocks.join("\n\n");
}
