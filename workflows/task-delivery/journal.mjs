import { claimableCount, emptyQueue, queueDrained } from "./queue.mjs";

const { store, signal } = T3;
const prefix = (parent) => "task-delivery/v2/" + parent + "/";
const entry = (parent, key) => store.entry(prefix(parent) + key, Schema.Json);

export function initialize(parent, context, options) {
  return store.transaction(Effect.gen(function* () {
    const queue = entry(parent, "queue");
    if (Option.isSome(yield* queue.get)) return;
    yield* entry(parent, "context").set(context);
    yield* queue.set({ ...emptyQueue(options), waiters: [] });
  }));
}

export function readState(parent, key) {
  return Effect.map(entry(parent, key).get, (saved) => {
    if (Option.isNone(saved)) throw new Error("找不到主流程的调度数据：" + parent);
    return saved.value;
  });
}

// Wake all parked lanes when the run ends or blocks; otherwise wake only the exact
// number of lanes whose stage currently has claimable tasks, avoiding thundering herds.
function selectWaitersToWake(state) {
  if (!state.waiters?.length) return [];
  if (state.blocked || queueDrained(state)) {
    return state.waiters.splice(0);
  }
  const needed = {
    work: claimableCount(state, "work"),
    test: state.testing ? claimableCount(state, "test") : 0,
    review: claimableCount(state, "review"),
  };
  const wake = [];
  const remaining = [];
  for (const waiter of state.waiters) {
    const kind = waiter.kind;
    if (!kind) {
      wake.push(waiter);
    } else if ((needed[kind] ?? 0) > 0) {
      needed[kind]--;
      wake.push(waiter);
    } else {
      remaining.push(waiter);
    }
  }
  state.waiters = remaining;
  return wake;
}

// Each caller is a single sequential lane. Its last receipt bridges a crash
// between the SQLite commit and T3 journalling the enclosing step result.
export function transition(parent, owner, token, update, allowMissing = false) {
  return Effect.gen(function* () {
    const receipt = entry(parent, "receipt/" + owner);
    const result = yield* store.transaction(Effect.gen(function* () {
      const previous = yield* receipt.get;
      if (Option.isSome(previous) && previous.value.token === token) return previous.value;
      const queue = entry(parent, "queue");
      const stored = yield* queue.get;
      if (Option.isNone(stored)) {
        if (allowMissing) return { token, value: null, wake: [] };
        throw new Error("找不到主流程的队列：" + parent);
      }
      const state = structuredClone(stored.value);
      const { value, notify = false, discard = false } = update(state);
      const wake = notify && !discard ? selectWaitersToWake(state) : [];
      if (!discard) yield* queue.set(state);
      const saved = { token, value, wake };
      yield* receipt.set(saved);
      return saved;
    }));

    // Re-sending after a crash uses the same deterministic delivery ID.
    for (const [index, address] of result.wake.entries()) {
      yield* signal({ runId: address.runId, wait: address.wait }, null, { id: owner + "/" + token + "/" + index });
    }
    return result.value;
  });
}

// A malformed model proposal goes back to the agent; cloned state is safely discarded.
export function propose(change) {
  return (state) => {
    try {
      return { value: { accepted: true, result: change(state) }, notify: true };
    } catch (error) {
      return { value: { accepted: false, reason: String(error.message ?? error) }, discard: true };
    }
  };
}

export function clean(parent) {
  return store.transaction(Effect.gen(function* () {
    for (const row of yield* store.entries(prefix(parent), Schema.Json)) {
      yield* store.entry(row.key, Schema.Json).delete;
    }
  }));
}
