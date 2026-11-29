import {
  Task as EarlierTask, Plan as EarlierPlan, RevisedPlan as EarlierRevisedPlan,
  TestResult as EarlierTestResult, Finding as EarlierFinding, Decision as EarlierDecision,
  planningRules as splitRules,
} from "./planning.mjs";

export { Research } from "./planning.mjs";
const Line = Schema.String.check(Schema.isPattern(/^(?=[^\r\n\u2028\u2029]*\S)[^\r\n\u2028\u2029\0]+$/u));
export const Task = Schema.Struct({
  ...EarlierTask.fields,
  actions: Schema.NonEmptyArray(Schema.Struct({ target: Line, change: Line, outcome: Line })),
});
const tasks = Schema.Array(Task);
export const Plan = Schema.Struct({ ...EarlierPlan.fields, tasks });
export const RevisedPlan = Schema.Struct({ ...EarlierRevisedPlan.fields, tasks });
export const TestResult = Schema.Struct({ ...EarlierTestResult.fields, prerequisites: Schema.optional(tasks) });
export const Finding = Schema.Struct({ ...EarlierFinding.fields, followups: tasks });
export const Decision = Schema.Struct({ ...EarlierDecision.fields, tasks });

export const planningRules = [
  splitRules,
  "把每项任务的具体工作写进 actions。一个动作一条，按实际操作或使用顺序排列。简单功能一条就够，需要一起修改和验证的几个动作也可以同属一项。",
  "target 选一个同事能找到的位置。代码任务可以是已查证的文件、函数或接口；也可以是用户能指出的页面、按钮、数据列或交付物。已有位置写准确原名，计划新增的写明是新增。项目资料没有给出源码标识时，使用需求中确实存在的使用场景。",
  "change 写研发在该位置具体接入、修改或移除什么。outcome 写完成后用户或下游能观察到的结果，包括会改变行为的条件。文件名、参数名、平台、版本和测试命令只采用已经核实的事实。避免把「优化体验」「完成适配」当作结果。",
  "例如需求是按日期筛选订单，已知入口是订单列表时，一条动作就可以写成 target「订单列表」、change「增加起止日期筛选」、outcome「选择日期后，列表只显示该范围内的订单」。",
].join("\n");
