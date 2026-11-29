// 在这里配置每个阶段新建线程时使用的 Harness、模型和模型选项。
// harness 填 T3 Providers 中已启用的实例 ID，model 填该实例支持的模型 ID。
// 两项都填 null 时使用目标项目的默认模型。options 使用该模型支持的选项。
// 例如将 testing 一行的值替换为下面的对象，先换成你在 T3 中看到的实际 ID。
// { harness: "你的实例ID", model: "你的模型ID", options: [{ id: "reasoningEffort", value: "high" }] }
export default {
  analysis:           { harness: null, model: null, options: [] }, // 产品调研、拆分与汇总
  development:        { harness: null, model: null, options: [] }, // 研发实施与返工
  testing:            { harness: null, model: null, options: [] }, // 单项功能、UI 和 UX 测试
  acceptance:         { harness: null, model: null, options: [] }, // 单项验收
  integrationTesting: { inherit: "testing" },                     // 整体测试
  finalAcceptance:    { inherit: "acceptance" },                  // 整体终验
  dispatchWriting:    { inherit: "current-thread" },              // 原提案线程润色派工说明
  gitWriting:          { inherit: "finalAcceptance" },             // 终验通过后润色 Git 提交说明
};
