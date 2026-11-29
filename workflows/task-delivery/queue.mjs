// This state is JSON. The caller persists each transition in a T3 store transaction.
export function emptyQueue({ testing = false } = {}) {
  const queue = { items: [], blocked: "" };
  if (testing) queue.testing = true;
  return queue;
}

function normalizePaths(paths, taskId) {
  if (!Array.isArray(paths)) throw new Error(taskId + " 缺少 paths 数组");
  const normalized = new Set();
  for (const path of paths) {
    if (typeof path !== "string" || !path.trim() || path.startsWith("/") ||
        /^[A-Za-z]:/.test(path) || path.includes("\\") || path.includes("\0")) {
      throw new Error(taskId + " 声明了无效项目相对路径：" + path);
    }
    const parts = path.split("/");
    if (parts.includes("..")) throw new Error(taskId + " 的路径不能包含 ..：" + path);
    const relative = parts.filter((part) => part && part !== ".").join("/") || ".";
    if (/^[A-Za-z]:/.test(relative)) throw new Error(taskId + " 的路径不能使用盘符：" + path);
    normalized.add(relative);
  }
  if (!normalized.size || normalized.has(".")) return ["."];
  // A directory already covers any declared descendants.
  const roots = [];
  for (const path of [...normalized].sort()) {
    if (!roots.some((root) => path.startsWith(root + "/"))) roots.push(path);
  }
  return roots;
}

function requiredText(value, taskId, field) {
  if (typeof value !== "string" || !value.trim()) throw new Error(taskId + " 缺少 " + field);
  return value.trim();
}

function copyTask(task, testing) {
  if (typeof task.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(task.id)) {
    throw new Error("无效任务 ID：" + task.id);
  }
  if (task.role !== "builder" && (testing || task.role !== "researcher")) {
    throw new Error(task.id + " 的执行角色无效：" + task.role);
  }
  if (!Array.isArray(task.dependsOn)) throw new Error(task.id + " 缺少 dependsOn 数组");
  const copy = {
    id: task.id,
    role: task.role,
    assignment: requiredText(task.assignment, task.id, "assignment"),
    deliverable: requiredText(task.deliverable, task.id, "deliverable"),
    acceptance: requiredText(task.acceptance, task.id, "acceptance"),
    dependsOn: [...new Set(task.dependsOn)].sort(),
    paths: normalizePaths(task.paths, task.id),
  };
  if (task.experience !== undefined) {
    const { ui, ux } = task.experience;
    copy.experience = {
      ui: ui === null ? null : requiredText(ui, task.id, "experience.ui"),
      ux: ux === null ? null : requiredText(ux, task.id, "experience.ux"),
    };
  }
  if (task.splitReason !== undefined) copy.splitReason = requiredText(task.splitReason, task.id, "splitReason");
  if (task.actions !== undefined) {
    if (!Array.isArray(task.actions) || !task.actions.length) throw new Error(task.id + " 缺少具体工作内容。");
    copy.actions = task.actions.map((entry) => ({
      target: requiredText(entry?.target, task.id, "actions.target"),
      change: requiredText(entry?.change, task.id, "actions.change"),
      outcome: requiredText(entry?.outcome, task.id, "actions.outcome"),
    }));
  }
  if (task.handoff !== undefined) {
    copy.handoff = {};
    for (const field of ["title", "work", "test", "review"]) {
      copy.handoff[field] = requiredText(task.handoff?.[field], task.id, "handoff." + field);
    }
    if (/[\r\n\u2028\u2029]/u.test(copy.handoff.title)) throw new Error(task.id + " 的派工标题须写在一行。");
  }
  return copy;
}

function indexTasks(items) {
  return new Map(items.map((item) => [item.task.id, item]));
}

function dependencies(item) {
  return [...new Set([...item.task.dependsOn, ...(item.waitFor ?? [])])];
}

export const holdsPaths = (item) => ["working", "awaiting-test", "testing", "awaiting-review", "reviewing"].includes(item.status);

function overlaps(left, right) {
  // Case-fold for shared projects on case-insensitive volumes such as default macOS installations.
  const a = left.normalize("NFC").toLowerCase();
  const b = right.normalize("NFC").toLowerCase();
  return a === "." || b === "." || a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

export function pathConflict(left, right) {
  if (left.role !== "builder" && right.role !== "builder") return false;
  return left.paths.some((a) => right.paths.some((b) => overlaps(a, b)));
}

// Validate the entire proposed graph before publishing a batch, including forward references.
function validateGraph(items) {
  const byId = indexTasks(items);
  const outstanding = new Map();
  const dependents = new Map();
  const ready = [];
  for (const item of items) {
    const task = item.task;
    const required = dependencies(item);
    outstanding.set(task.id, required.length);
    if (!required.length) ready.push(task.id);
    for (const id of required) {
      if (!byId.has(id)) throw new Error(task.id + " 引用了未知前置任务 " + id);
      if (!dependents.has(id)) dependents.set(id, []);
      dependents.get(id).push(task.id);
    }
  }
  for (let i = 0; i < ready.length; i++) {
    for (const id of dependents.get(ready[i]) ?? []) {
      const left = outstanding.get(id) - 1;
      outstanding.set(id, left);
      if (!left) ready.push(id);
    }
  }
  if (ready.length !== items.length) {
    const ids = [...outstanding].filter(([, count]) => count > 0).map(([id]) => id);
    throw new Error("循环依赖阻止任务排队：" + ids.join(", "));
  }
}

export function appendTasks(state, tasks) {
  const known = new Map(state.items.map((item) => [item.task.id, item.task]));
  const additions = [];
  for (const input of tasks) {
    const task = copyTask(input, state.testing === true);
    const existing = known.get(task.id);
    if (existing) {
      // Independently worded handoffs may describe the same accepted task definition.
      const changed = Object.keys(task).filter((key) =>
        key !== "splitReason" && key !== "handoff" && JSON.stringify(task[key]) !== JSON.stringify(existing[key])
      );
      if (changed.length) {
        throw new Error("任务 ID " + task.id + " 已有其他定义，冲突字段为 " + changed.join(", ") +
          "。引用已有任务请保留原定义，新的交付请使用新 ID。");
      }
      continue;
    }
    known.set(task.id, task);
    const item = { task, status: "ready", attempt: 0, feedback: "", report: null, review: null };
    if (task.actions) item.dispatchNumber = known.size;
    if (state.testing) item.test = null;
    additions.push(item);
  }
  if (additions.length) {
    validateGraph([...state.items, ...additions]);
    state.items.push(...additions);
  }
  return additions.map((item) => item.task.id);
}

const laneStates = new Map([
  ["work", ["ready", "working"]],
  ["test", ["awaiting-test", "testing"]],
  ["review", ["awaiting-review", "reviewing"]],
]);

function testRecord(state, item) {
  return state.testing ? { test: item.test ?? null } : {};
}

export function claim(state, kind) {
  if (!laneStates.has(kind) || (kind === "test" && !state.testing)) throw new Error("未知队列：" + kind);
  if (state.blocked) return null;
  const [pending, running] = laneStates.get(kind);
  const byId = indexTasks(state.items);
  const work = kind === "work";
  const active = work ? state.items.filter(holdsPaths) : [];
  const item = state.items.find((candidate) =>
    candidate.status === pending &&
    dependencies(candidate).every((id) => byId.get(id).status === "approved") &&
    !active.some((other) => pathConflict(candidate.task, other.task))
  );
  if (!item) return null;
  item.status = running;
  if (work) {
    item.attempt++;
    if (state.testing) {
      item.test = null;
      item.review = null;
    }
  }
  const upstream = dependencies(item).map((id) => {
    const dep = byId.get(id);
    return { task: dep.task, report: dep.report, ...testRecord(state, dep), review: dep.review };
  });
  return { task: item.task, ...(item.dispatchNumber ? { dispatchNumber: item.dispatchNumber } : {}),
    ...(item.retestKinds ? { retestKinds: item.retestKinds } : {}),
    attempt: item.attempt, report: item.report, ...testRecord(state, item), feedback: item.feedback, upstream };
}

function activeItem(state, job, status) {
  const item = state.items.find(({ task }) => task.id === job.task.id);
  if (!item || item.status !== status || item.attempt !== job.attempt) {
    throw new Error("任务状态或轮次不匹配：" + job.task.id + " / " + job.attempt + " / " + status);
  }
  return item;
}

function moveToBack(state, item) {
  state.items.splice(state.items.indexOf(item), 1);
  state.items.push(item);
}

export function finishWork(state, job, report) {
  const item = activeItem(state, job, "working");
  item.report = report;
  item.status = state.testing ? "awaiting-test" : "awaiting-review";
  // Schedule the next phase in delivery order, independent of the original plan.
  moveToBack(state, item);
}

export function finishTest(state, job, test) {
  const item = activeItem(state, job, "testing");
  if (!state.testing) throw new Error("当前队列未配置测试环节。");
  if (!test.evidence?.trim() || !Array.isArray(test.checks)) throw new Error("请记录测试证据和检查项。");
  const prerequisites = test.prerequisites ?? [];
  const waitFor = [...new Set([...(test.waitFor ?? []), ...prerequisites.map(({ id }) => id)])];
  if (waitFor.length) {
    if (test.status !== "rework") throw new Error("存在可执行的测试前置任务时请提交 rework。");
    appendTasks(state, prerequisites);
    item.waitFor = [...new Set([...(item.waitFor ?? []), ...waitFor])];
    validateGraph(state.items);
  }
  switch (test.status) {
    case "pass":
      if (item.report?.status !== "done" || !test.checks.length) {
        throw new Error("测试通过要求执行已完成，且本轮至少有一项实际检查。");
      }
      item.status = "awaiting-review";
      break;
    case "rework":
      item.status = "ready";
      break;
    case "blocked":
      item.status = "blocked";
      break;
    default:
      throw new Error("未知测试结论：" + test.status);
  }
  if (item.task.experience) {
    // Keep newly observed UI/UX impact when a later attempt clears item.test.
    const kinds = new Set(item.retestKinds);
    for (const { kind } of test.checks) {
      if (kind === "ui" || kind === "ux") kinds.add(kind);
    }
    if (kinds.size) item.retestKinds = [...kinds];
  }
  item.test = test;
  item.feedback = test.status === "rework"
    ? test.evidence + "\n本轮测试记录：" + JSON.stringify(test.checks)
    : test.evidence;
  moveToBack(state, item);
  checkBlocked(state);
}

// All tasks transitively depending on any seed, including those seeds.
function downstream(items, seeds) {
  const children = new Map();
  for (const item of items) {
    for (const parent of dependencies(item)) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(item.task.id);
    }
  }
  const result = new Set(seeds);
  for (const id of result) {
    for (const child of children.get(id) ?? []) result.add(child);
  }
  return result;
}

function handleBlock(state, item, followups) {
  // An independent follow-up may unblock this task. A downstream task cannot.
  const descendants = downstream(state.items, [item.task.id]);
  const byId = indexTasks(state.items);
  const helpers = followups
    .map(({ id }) => id)
    .filter((id) => !descendants.has(id) && !["approved", "blocked"].includes(byId.get(id).status));
  if (helpers.length) {
    item.waitFor = [...new Set([...(item.waitFor ?? []), ...helpers])];
    item.status = "ready";
    return;
  }
  item.status = "blocked";
}

export function finishReview(state, job, finding) {
  const item = activeItem(state, job, "reviewing");
  if (state.testing && item.test?.status !== "pass") throw new Error("本轮需要先通过测试，再提交验收结论。");
  appendTasks(state, finding.followups);
  if (finding.waitFor.length) {
    if (finding.status === "pass") throw new Error("已通过的任务不能同时等待前置工作。");
    item.waitFor = [...new Set([...(item.waitFor ?? []), ...finding.waitFor])];
    validateGraph(state.items);
  }
  item.feedback = finding.evidence;
  item.review = finding;
  switch (finding.status) {
    case "pass": item.status = "approved"; break;
    case "rework": item.status = "ready"; break;
    case "blocked": handleBlock(state, item, [
      ...finding.followups, ...finding.waitFor.map((id) => ({ id })),
    ]); break;
    default: throw new Error("未知审查结论：" + finding.status);
  }
  // A repeatedly returned task must not starve existing or newly discovered work.
  if (item.status === "ready") moveToBack(state, item);
  checkBlocked(state);
}

function checkBlocked(state) {
  // Other branches can still deliver useful work after one task is externally blocked.
  const blocked = state.items.filter((entry) => entry.status === "blocked");
  if (!blocked.length) return;
  const byId = indexTasks(state.items);
  const canAdvance = state.items.some((entry) =>
    holdsPaths(entry) ||
    (entry.status === "ready" && dependencies(entry).every((id) => byId.get(id).status === "approved"))
  );
  if (!canAdvance) {
    state.blocked = blocked.map(({ task, feedback }) => task.id + " 受阻：" + feedback).join("\n");
  }
}

export function queueDrained(state) {
  return !state.blocked && state.items.every((item) => item.status === "approved");
}

export function summary(state) {
  return state.items.map((item) => ({
    ...(item.dispatchNumber ? { dispatchNumber: item.dispatchNumber } : {}),
    task: item.task, status: item.status, attempt: item.attempt, report: item.report,
    ...testRecord(state, item), review: item.review, waitFor: item.waitFor ?? [],
  }));
}

export function applyGoal(state, decision) {
  if (!queueDrained(state)) throw new Error("终验要求所有任务均已通过审核。");
  const approved = indexTasks(state.items);
  const reopen = new Set(decision.reopen);
  for (const id of reopen) {
    if (!approved.has(id)) throw new Error("终验要求重开的任务不存在：" + id);
  }
  const added = appendTasks(state, decision.tasks);
  if (reopen.size) {
    const affected = downstream(state.items, reopen);
    for (const item of state.items) {
      if (item.status !== "approved" || !affected.has(item.task.id)) continue;
      item.status = "ready";
      if (state.testing) {
        item.test = null;
        item.review = null;
      }
      item.feedback = (reopen.has(item.task.id) ? "终验要求返工：" : "前置任务已重开，请重新核对交付：") + decision.evidence;
    }
  }
  if (added.length || reopen.size) return "continue";
  if (decision.status === "pass") return "complete";
  state.blocked = decision.status === "blocked"
    ? "目标验收受阻：" + decision.evidence
    : "目标仍有缺口，但没有新增或重开的任务：" + decision.evidence;
  return "blocked";
}
