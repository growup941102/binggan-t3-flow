<div align="center">
  <h1>binggan-t3-flow</h1>
  <p><strong>T3 Code 多智能体任务交付工作流</strong></p>
  <p>产品拆需求 · 研发并行做 · 测试查功能与体验 · 验收后提交</p>
  <p>
    <img src="https://img.shields.io/badge/version-v12-f2b9c7?style=flat-square" alt="版本 v12" />
    <a href="https://github.com/pingdotgg/t3code"><img src="https://img.shields.io/badge/T3_Code-Workflows-252525?style=flat-square" alt="T3 Code Workflows" /></a>
    <img src="https://img.shields.io/badge/Node.js-22+-339933?style=flat-square" alt="Node.js 22+" />
    <img src="https://img.shields.io/badge/platform-macOS_%7C_Linux-00ADD8?style=flat-square" alt="macOS | Linux" />
  </p>
  <p><a href="#功能">功能</a> · <a href="#快速开始">快速开始</a> · <a href="#流程预览">流程预览</a> · <a href="#技能与配置">技能与配置</a> · <a href="#致谢">致谢</a></p>
</div>

---

binggan-t3-flow 是运行在 T3 Code 上的多智能体任务工作流。在项目根目录输入一条 `task` 命令，流程会自动装齐缺少的 Skill、读代码拆出分工，再由研发、测试和验收流式接力推进，全部过审后把改动提交到本地 Git 仓库。

## 功能

| 阶段 | 能做什么 |
| --- | --- |
| 产品调研与派工 | 5 路产品从不同角度查代码、工程命令和参考资料，制定跨模块共享契约与交互五态验收条目，拆出互不撞文件的派工单。 |
| 研发并行执行 | 最高 20 路研发按路径锁同时改代码，强制执行构建/类型自检记录（`verifications`）；遇到范围外文件需改动时，直接交验收补单解阻。 |
| 独立测试 | 最高 10 路测试从真实入口开展主路径、边界极值、状态同步、异常恢复与防回归实测，测完自动关掉临时服务并清理缓存。 |
| 单项与整体验收 | 最高 10 路验收按「业务逻辑、交互体验、代码质量、契约与隔离 Git 差异」四维评分把关；全部通过后清查工作区残留，完成整体测试与终验。 |
| 本地 Git 提交 | 复核文件与测试快照一致后，整理好提交说明写入本地 Git；没有文件变动的调研任务自动跳过。 |

## 快速开始

### 环境要求

适用于 macOS 和 Linux。运行前需准备好 Git、Node.js 和可调用的 `t3` 命令，在 T3 Code 的 **Settings → Labs** 开启 **Workflows**，并打开目标项目。

### 一键安装

```sh
curl -fsSL https://raw.githubusercontent.com/growup941102/binggan-t3-flow/main/install.sh | sh
```

脚本会把工作流装到 `~/.t3/workflows`（支持 `T3CODE_WORKFLOWS` 环境变量）并配好 `task` 命令。以后跑同一条命令即可更新，你改过的模型、并发和技能配置会自动保留。启动任务时若缺少默认 Skill，工作流会自动从上游拉取安装（清单见 [skill-inventory.mjs](workflows/task-delivery/skill-inventory.mjs)）。

### 发起任务

进入 T3 已打开的项目根目录，直接输入需求即可全程自动跑完：

```sh
task "给订单列表加日期筛选，支持清空重置，没数据时显示空状态。"
```

需要指定项目目录或单次调整并发数时，可加上命令行参数（`task --help` 查看全部选项）：

```sh
task -p /path/to/project --workers 8 --testers 4 "根据 README 编写本地开发指南，并核对每条命令出处。"
```

## 流程预览

```mermaid
flowchart LR
    U["task 提交需求"] --> P["产品：查代码与拆单"]
    P --> D["研发：按路径锁并行修改"]
    D -->|做完一项立刻送测| T["测试：实测功能与界面"]
    D -->|越界 / 受阻| A["验收：隔离核验与补派任务"]
    T -->|通过| A
    T -->|缺陷返工| D
    A -->|唤醒下游 / 新增任务| D
    A -->|单项全部通过| G["工作区审计 → 整体测试 → 终验 → 本地 Git 提交"]
```

各角色默认使用 `full-access` 全自动权限共享项目工作树，不用人工点命令行授权。前序任务一通过验收，等待它的下游任务或刚补派的新任务立即由空闲通道认领，不设固定返工上限，直到整体终验达标或遇到需要人工提供的外部凭证。

## 技能与配置

### 随时增减各环节技能

8 个环节（`产品`、`研发`、`测试`、`验收`、`整体测试`、`终验`、`派工`、`提交`）都能随时用 `task skill` 命令查看和增减技能，**不用重启 T3 服务，下次跑 `task` 直接生效**。流程会自动扫描当前项目及 `~/.skills-manager`、`~/.codex`、`~/.agents`、`~/.claude`、`~/.gemini` 下的 `skills` 目录：

```sh
# 查看各环节当前挂了哪些技能，以及本机已安装的全部可用技能
task skill list

# 给研发加上本机已有的技能（不写说明时自动读取该技能 SKILL.md 的简介）
task skill add 研发 ant-design

# 单独给整体测试加技能，也可以带上 --repo 绑定 GitHub 仓库让流程自动拉取
task skill add 整体测试 webapp-testing "对核心页面做浏览器回归检查"

# 从指定环节拿掉某个技能（比如去掉终验的某项检查，或关掉派工润色）
task skill remove 终验 ui-unslop
```

### 算法人员的模型优化

内置 [opt-coarse-to-fine](workflows/task-delivery/skills/opt-coarse-to-fine/SKILL.md) 技能，适用于算法人员开展模型推理优化，包括量化、算子与后端选择、投机解码、推理参数调整和并行部署验证。技能根据原有 L0 至 L5 分级实验方法整理，按模型优化条件加入分析、研发、测试和验收阶段，整体测试与终验通过阶段继承使用。

分析阶段明确基线、性能目标、精度要求和假设。研发阶段完成优化实现、实验配置与命令。测试与验收核查机制证据、端到端收益、精度和稳态服务指标。每项优化保留基线、改动、命令与结果记录，区分实测结果和待执行实验。

```sh
task -p /path/to/model-project "开展模型推理优化，先检查现有基线和性能记录，形成假设卡与分级实验方案，再按项目精度和服务要求验证候选优化。"
```

技能及四份参考资料随安装脚本分发，通过相对于 `task-delivery` 的目录 `skills/opt-coarse-to-fine` 定位。原资料中的机型、版本、并发和 SLA 数值作为项目案例，实际实验以目标项目的条件与验收要求为准。服务器实验按任务授权和当前阶段权限执行，缺少 GPU、模型或访问条件的实验保留待执行状态。

升级时安装脚本会保留现有 `roles.json`。已有安装可以通过以下命令补充阶段配置，配置文件位于仓库中时使用 `--local`。

```sh
task skill add 产品 skills/opt-coarse-to-fine "模型推理优化时，明确基线、假设、实验分级和精度验收条件"
task skill add 研发 skills/opt-coarse-to-fine "模型推理优化时，完成优化实现、配置与实验命令"
task skill add 测试 skills/opt-coarse-to-fine "模型推理优化时，核查机制、性能、精度与稳态服务指标"
task skill add 验收 skills/opt-coarse-to-fine "模型推理优化时，核对实验记录和收益适用条件"
```

### 配置文件说明

也可以直接改 `~/.t3/workflows/task-delivery/` 下的配置文件（每次新任务都会重新读取，不用重启 T3 服务）：

| 文件 | 用途 |
| --- | --- |
| [roles.json](workflows/task-delivery/roles.json) | 改角色显示名、工作要求、各环节技能（`managedSkills` / `stageSkills`）和自定义技能仓库地址（`skillSources`）。 |
| [scheduling.json](workflows/task-delivery/scheduling.json) | 改并发上限（默认 `analysts: 5`、`workers: 20`、`testers: 10`、`reviewers: 10`）和自动运行权限 `runtimeMode`。 |
| [stage-models.mjs](workflows/task-delivery/stage-models.mjs) | 按阶段指定 `harness`、`model` 和推理参数；填 `null` 跟随项目默认模型。 |

当前主流程为 `task-delivery@12`，通道子流程为 `task-delivery-lane@10`。确认没有未跑完的旧版在途任务后，重跑一遍安装命令并重启 T3 服务即可升级底层模块代码（加 `--reset-config` 可恢复默认配置）。更多引擎规则见 [T3 官方工作流手册](https://github.com/pingdotgg/t3code/blob/v0.1.13/skills/t3-workflows/SKILL.md)。

<details>
<summary>查看项目目录</summary>

```text
binggan-t3-flow/
├── README.md                        项目说明
├── install.sh                       一键安装与保配置更新脚本
├── task                             任务发起与各环节技能管理命令
└── workflows/
    ├── task-delivery.mjs            主流程与流式并发通道定义
    └── task-delivery/
        ├── roles.json               角色要求、分环节技能与自定义技能源
        ├── scheduling.json          默认并发上限与自动运行权限配置
        ├── stage-models.mjs         各阶段模型与推理参数配置
        ├── config.mjs               配置解析、分环节技能合并与线程启动
        ├── stage-config.mjs         阶段模型热加载与继承解析
        ├── planning.mjs             任务图、工程命令与测试验收数据结构
        ├── queue.mjs                任务队列、依赖图与路径锁调度
        ├── journal.mjs              T3 事务存储与空闲通道精准唤醒
        ├── handoffs.mjs             派工说明润色与兜底排版
        ├── dispatch-overview.mjs    独立派工总览线程格式化
        ├── editing-skill.mjs        写作与润色技能动态加载
        ├── git.mjs                  工作区审计、基线保护与本地提交
        ├── git-files.mjs            交付文件快照与路径校验
        ├── git-message.mjs          Git 提交说明整理与润色
        ├── skill-gate.mjs           缺失技能自动安装与容错门禁
        ├── skill-inventory.mjs      多目录技能扫描与简介提取
        ├── install-skill.mjs        远程技能仓库拉取与软链安装
        └── skills/                  阶段指引与 opt-coarse-to-fine 模型优化技能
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
