import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const stages = ["analysis", "development", "testing", "acceptance",
  "integrationTesting", "finalAcceptance", "dispatchWriting", "gitWriting"];
const Text = Schema.String.check(Schema.isPattern(/\S/));
const Model = Schema.Struct({
  instanceId: Text, model: Text,
  options: Schema.optional(Schema.Array(Schema.Struct({ id: Text, value: Schema.String }))),
});
const selection = Schema.NullOr(Model);
export const StageModels = Schema.Struct({
  ...Object.fromEntries(stages.map((stage) => [stage, selection])),
  dispatchWriting: Schema.Union([selection, Schema.Literal("current-thread")]),
});

function fail(field, reason) {
  throw new Error("stage-models.mjs 中的 " + field + " " + reason);
}

function checkKeys(object, allowed, field) {
  if (!object || typeof object !== "object" || Array.isArray(object)) fail(field, "需要填写配置对象。");
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(field + "." + key, "不是支持的字段。");
  }
}

function nonblank(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function modelFor(config, stage) {
  checkKeys(config, ["harness", "model", "options"], stage);
  const { harness, model } = config;
  const options = config.options ?? [];
  if (!Array.isArray(options)) fail(stage + ".options", "需要填写选项数组。");
  if (harness === null && model === null) {
    if (options.length) fail(stage + ".options", "需要同时指定 harness 和 model 才能设置模型选项。");
    return null;
  }
  if (!nonblank(harness)) fail(stage + ".harness", "需要填写与 model 配套的 T3 实例 ID，或将两项都设为 null。");
  if (!nonblank(model)) fail(stage + ".model", "需要填写该实例支持的模型 ID，或将两项都设为 null。");
  const ids = new Set();
  const settings = options.map((option, index) => {
    const path = stage + ".options[" + index + "]";
    checkKeys(option, ["id", "value"], path);
    if (!nonblank(option.id)) fail(path + ".id", "需要填写模型选项 ID。");
    if (ids.has(option.id)) fail(path + ".id", "重复使用了选项 " + option.id + "。");
    if (typeof option.value !== "string") fail(path + ".value", "需要填写字符串选项值。");
    ids.add(option.id);
    return { id: option.id, value: option.value };
  });
  return { instanceId: harness, model, ...(settings.length ? { options: settings } : {}) };
}

// A content-based module URL makes edits visible to the next run in a live
// server. The caller journals the resolved map for the lifetime of that run.
export async function loadStageModels() {
  const url = new URL("./stage-models.mjs", import.meta.url);
  const digest = createHash("sha256").update(await readFile(url)).digest("hex");
  url.searchParams.set("revision", digest);
  const { default: config } = await import(url.href);
  checkKeys(config, stages, "default");
  const resolved = {};
  function resolve(stage, path = []) {
    if (Object.hasOwn(resolved, stage)) return resolved[stage];
    if (path.includes(stage)) fail(stage + ".inherit", "存在循环继承：" + [...path, stage].join(" → "));
    if (!Object.hasOwn(config, stage)) fail(stage, "缺少阶段配置。");
    const entry = config[stage];
    if (entry && Object.hasOwn(entry, "inherit")) {
      checkKeys(entry, ["inherit"], stage);
      if (entry.inherit === "current-thread") {
        resolved[stage] = "current-thread";
      } else {
        if (!stages.includes(entry.inherit)) fail(stage + ".inherit", "需要填写已有阶段名称。");
        resolved[stage] = resolve(entry.inherit, [...path, stage]);
      }
      if (resolved[stage] === "current-thread" && stage !== "dispatchWriting") {
        fail(stage + ".inherit", "只有派工说明 dispatchWriting 可以沿用原提案线程。");
      }
    } else {
      resolved[stage] = modelFor(entry, stage);
    }
    return resolved[stage];
  }
  for (const stage of stages) resolve(stage);
  return resolved;
}
