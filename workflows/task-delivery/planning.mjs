import {
  Analysis, Task as BaseTask, Plan as BasePlan, RevisedPlan as BaseRevisedPlan,
  TestResult as BaseTestResult, Finding as BaseFinding, Decision as BaseDecision,
} from "./config.mjs";

export const Task = Schema.Struct({
  ...BaseTask.fields,
  splitReason: Schema.String.check(Schema.isPattern(/\S/)),
});

const tasks = Schema.Array(Task);
export const Research = Schema.Struct({ analysis: Analysis, blockedReason: Schema.String });
export const Plan = Schema.Struct({ ...BasePlan.fields, tasks });
export const RevisedPlan = Schema.Struct({ ...BaseRevisedPlan.fields, tasks });
export const TestResult = Schema.Struct({ ...BaseTestResult.fields, prerequisites: Schema.optional(tasks) });
export const Finding = Schema.Struct({ ...BaseFinding.fields, followups: tasks });
export const Decision = Schema.Struct({ ...BaseDecision.fields, tasks });

export const planningRules = [
  "先列出用户最终能使用或查看的结果，再逐项确认现有成果已经覆盖什么。若需求只要调研结论，或已有成果已经满足要求且无需修改，研发任务可以为空，交给整体测试和验收核实。",
  "先考虑让一名研发从入口做到可验收。比较一个人完成所需的上下文和工作量，与多人分工能节省的等待、增加的接口约定、文件冲突和联调成本。能一起做完、需要一起验证的工作，交给同一名研发。",
  "两份交付各自有明确用途和可观察的验收结果，而且分开做有具体收益，就派两项。更多独立成果按同样的标准继续划分。确有先后顺序的成果也可以分开，但要写清上游交付什么、下游何时能接手，并在 dependsOn 中引用上游。多个文件、技术层或操作步骤本身不足以成为拆分依据。",
  "产品智能体从各个角度收集的证据用于同一份计划。汇总时合并指向同一功能的工作，保留已发现的验收条件，逐项核对原始需求。可用智能体数只决定同时能做多少，不设任务数配额。",
  "每项 assignment 用具体动作说明这名研发负责哪段功能，deliverable 写明交付给谁使用的成果，acceptance 写明怎样观察到完成。splitReason 用一两句说明为什么同一人负责这些改动，或单独派出这项能解决哪处接口、依赖、工作量或协作问题。只引用实际掌握的依据。",
  "测试和验收发现缺口时，先查当前任务、已有任务的交付范围和验收条件。当前任务能修的走 rework，整体检查发现原交付不合格就用 reopen，已有前置项用 waitFor 引用。同一交付中的相关缺口一次交回原研发。确需另一份交付且尚无人负责时，才按同样标准增加 prerequisites、followups 或 tasks。",
  "例如，需求只要求订单列表按日期筛选，筛选控件、查询参数和对应测试用例可交给一人，测试角色随后从列表入口独立验证。若还要求导出筛选结果，导出文件有自己的使用入口和验收条件，可另派一人，并写清两项约定的日期范围。",
].join("\n");
