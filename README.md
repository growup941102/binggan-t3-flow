<div align="center">
  <h1>binggan-t3-flow</h1>
  <p><strong>T3 Code 多智能体任务交付工作流</strong></p>
  <p>产品拆需求 · 研发并行做 · 测试查功能与体验 · 验收后提交</p>
  <p>
    <img src="https://img.shields.io/badge/version-v10-f2b9c7?style=flat-square" alt="版本 v10" />
    <a href="https://github.com/pingdotgg/t3code"><img src="https://img.shields.io/badge/T3_Code-Workflows-252525?style=flat-square" alt="T3 Code Workflows" /></a>
    <img src="https://img.shields.io/badge/Node.js-22+-339933?style=flat-square" alt="Node.js 22+" />
    <img src="https://img.shields.io/badge/platform-macOS_%7C_Linux-00ADD8?style=flat-square" alt="macOS | Linux" />
  </p>
  <p><a href="#功能">功能</a> · <a href="#快速开始">快速开始</a> · <a href="#流程预览">流程预览</a> · <a href="#配置说明">配置说明</a> · <a href="#致谢">致谢</a></p>
</div>

---

binggan-t3-flow 是运行在 T3 Code 上的本地多智能体交付工作流。在项目根目录执行一条 `task` 命令，产品智能体会先读代码和资料拆出分工；研发、测试和验收按队列流式接力，做完一项立刻送测并唤醒后续任务，全部验收通过后将本轮改动提交到本地 Git 仓库。

## 功能

| 阶段 | 能做什么 |
| --- | --- |
| 产品调研与派工 | 多名产品从不同视角只读核查代码与参考资料，由一人汇总派工单，划定读写路径与验收条件。 |
| 研发并行执行 | 无依赖且路径不重叠的任务同时开工；每完成一项立即送测，释放前置或路径锁后自动唤醒下一项任务。 |
| 独立测试 | 从真实入口检查功能、UI 渲染和 UX 操作路径；发现问题附复现步骤退回原研发修复。 |
| 单项与整体验收 | 核对原始需求、测试证据与 Git 差异；可随时补派遗漏任务或裁决受阻项，全部完成后执行跨任务整体测试与终验。 |
| 本地 Git 提交 | 复核文件快照与测试时一致，用 `qu-ai-wei` 润色提交说明后生成一次本地提交；纯调研任务自动跳过。 |

## 快速开始

### 环境要求

适用于 macOS 和 Linux。运行前请准备 Git、Node.js 和可调用的 `t3` 命令，并在 T3 Code 的 **Settings → Labs** 开启 **Workflows**，打开要处理的项目。

### 一键安装

```sh
curl -fsSL https://raw.githubusercontent.com/hackerlengyue/binggan-t3-flow/main/install.sh | sh
```

脚本会将工作流装入 `~/.t3/workflows`（支持 `T3CODE_WORKFLOWS` 环境变量）并配置 `task` 命令；重复执行同一条命令即可更新，且会自动保留你修改过的模型、并发和角色配置文件。首次启动任务若缺少配套 Skill，在 T3 的 **Workflows** 面板选择 **让 AI 自动安装** 即可拉取对应版本（清单见 [skill-inventory.mjs](workflows/task-delivery/skill-inventory.mjs)）。

### 发起任务

进入 T3 已打开的项目根目录直接运行：

```sh
task "给订单列表加日期筛选，检查清空筛选和空结果时的页面表现。"
```

需要指定目标目录或单次调整并发上限时，可附带命令行参数（`task --help` 查看全部选项）：

```sh
task -p /path/to/project --workers 8 --testers 4 "根据 README 编写本地开发指南，并核对每条命令出处。"
```

## 流程预览

```mermaid
flowchart LR
    U["task 提交需求"] --> P["产品：查现状与拆任务"]
    P --> D["研发：按路径锁并行修改"]
    D -->|完成一项立刻送测| T["测试：实测功能与界面"]
    D -->|受阻| A["验收：核对需求与补派任务"]
    T -->|通过| A
    T -->|缺陷返工| D
    A -->|唤醒下游 / 新增任务| D
    A -->|全部单项通过| G["整体测试 → 终验 → 本地 Git 提交"]
```

各角色共享项目当前工作树，按任务声明的 `paths` 加锁互斥。前序任务一通过验收，等待它的下游任务或刚补派的新任务会立即由空闲通道认领，不设固定返工轮数上限，直到整体终验通过或遇到需要人工提供的外部条件。

## 配置说明

直接编辑 `~/.t3/workflows/task-delivery/` 下的文件即可调整并发、模型与角色：

### 并发上限

默认值在 [scheduling.json](workflows/task-delivery/scheduling.json)，各项可在 `1` 到 `32` 之间独立调整：

| 字段 | 默认值 | 说明 |
| --- | ---: | --- |
| `analysts` | 5 | 产品，并行调研与拆解需求，由第一路汇总派工 |
| `workers` | 20 | 研发，同时修改交付物的最大通道数 |
| `testers` | 10 | 测试，同时独立实测交付物的最大通道数 |
| `reviewers` | 10 | 验收，同时独立验收交付物的最大通道数 |

### 模型与角色

| 文件 | 用途 | 生效方式 |
| --- | --- | --- |
| [stage-models.mjs](workflows/task-delivery/stage-models.mjs) | 按阶段配置 `harness`、`model` 与推理参数；填 `null` 跟随项目默认模型。 | 下次新任务自动生效 |
| [roles.json](workflows/task-delivery/roles.json) | 修改「产品 / 研发 / 测试 / 验收」显示名、角色指引与挂载的 Skill。 | 重启 T3 服务后生效 |

当前主流程为 `task-delivery@10`，通道子流程为 `task-delivery-lane@8`。确认没有未结束的旧版在途任务后，重新执行安装命令并重启 T3 服务即可完成升级（传 `--reset-config` 可恢复默认配置）。更多规则见 [T3 官方工作流手册](https://github.com/pingdotgg/t3code/blob/v0.1.13/skills/t3-workflows/SKILL.md)。

<details>
<summary>查看项目目录</summary>

```text
binggan-t3-flow/
├── README.md                        项目说明
├── install.sh                       一键安装与更新脚本
├── task                             命令行启动入口
└── workflows/
    ├── task-delivery.mjs            主流程与并发通道定义
    └── task-delivery/
        ├── scheduling.json          各角色默认并发上限
        ├── stage-models.mjs         各阶段模型与推理配置
        ├── roles.json               角色名称、指引与关联技能
        ├── config.mjs               配置校验与智能体启动封装
        ├── stage-config.mjs         阶段模型热加载与继承解析
        ├── planning.mjs             任务图、测试与验收数据结构
        ├── queue.mjs                任务队列、依赖图与路径锁调度
        ├── journal.mjs              T3 事务存储与空闲通道精准唤醒
        ├── handoffs.mjs             派工说明润色与兜底渲染
        ├── dispatch-overview.mjs    产品线程派工总览格式化
        ├── git.mjs                  本地 Git 基线保护与原子提交
        ├── git-files.mjs            交付文件快照与路径校验
        ├── git-message.mjs          Git 提交说明润色
        ├── skill-gate.mjs           启动前缺失 Skill 交互检查
        ├── skill-inventory.mjs      默认 Skill 来源与本地扫描
        ├── install-skill.mjs        缺失 Skill 自动下载安装
        └── skills/                  产品、研发、测试、验收内置指引
```

</details>

## 致谢

感谢以下开源项目的作者与贡献者：

| 项目 | 在本工作流中的用途 | 链接 |
| --- | --- | --- |
| **T3 Code** | 持久化工作流引擎、智能体线程与本地状态存储。 | [GitHub](https://github.com/pingdotgg/t3code) |
| **waza** | 提供 `think`、`read`、`hunt`、`health`、`ui`、`write` 专项技能。 | [GitHub](https://github.com/tw93/waza) |
| **ui-unslop** | 已有界面的视觉清理与审阅参考。 | [GitHub](https://github.com/Microck/ui-unslop) |
| **qu-ai-wei** | 派工单与本地 Git 提交说明的中文去 AI 味润色。 | [GitHub](https://github.com/LifelongLazyLearner/qu-ai-wei) |
