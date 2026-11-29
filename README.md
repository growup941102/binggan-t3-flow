<div align="center">
  <h1>binggan-t3-flow</h1>
  <p><strong>T3 Code 多智能体任务交付工作流</strong></p>
  <p>产品拆需求 · 研发并行做 · 测试查功能和体验 · 验收后提交</p>
  <p><a href="#快速开始">快速开始</a> · <a href="#流程预览">流程预览</a> · <a href="#设置智能体数量">并发设置</a> · <a href="#每个角色的模型和技能">模型与技能</a></p>
</div>

---

在目标项目根目录输入 `task "你的需求"`，产品会先读需求和项目代码，给出分工。每项研发工作一完成，测试就可以接手，通过后单独验收。所有任务完成后，再走一次整体测试和终验，最后把本轮改动提交到项目的本地 Git 仓库。流程由 JavaScript 定义。[主流程源码](workflows/task-delivery.mjs)

## 快速开始

### 安装

以下命令适用于 macOS 和 Linux。在运行 T3 服务的机器上准备 Git、Node.js 和可执行的 `t3` 命令。在 T3 Code 的 **Settings → Labs** 启用 **Workflows**，配置好项目使用的模型，并打开要处理的项目。

```sh
git clone https://github.com/hackerlengyue/binggan-t3-flow.git
cd binggan-t3-flow
workflow_dir="${T3CODE_WORKFLOWS:-$HOME/.t3/workflows}"
mkdir -p "$workflow_dir" "$HOME/.local/bin"
cp -R workflows/. "$workflow_dir/"
ln -sf "$PWD/task" "$HOME/.local/bin/task"
export PATH="$HOME/.local/bin:$PATH"
```

如果 T3 服务使用自定义工作流目录，请把 `workflow_dir` 设为服务实际读取的目录。在 **Open workflows → Definitions** 中应能找到 `task-delivery` 和 `task-delivery-lane`。最后两行把本仓库的启动脚本加入当前终端；若要在新终端中使用，把 `export PATH` 这一行加入 shell 配置。若已有同名命令，可以直接用本仓库 `task` 文件的绝对路径启动。

### 首次运行时安装 Skill

每次启动新任务，流程都会先检查当前角色配置用到的 Skill，以及润色分工和提交说明的 `qu-ai-wei`（自动兼容 `~/.skills-manager/skills`、`~/.codex/skills`、`~/.agents/skills` 与 `~/.claude/skills`）。全部齐备就直接进入产品分析。缺少文件时，当前任务停在安装步骤，T3 的 **Workflows** 会显示缺项、官方链接和两个选项。

| 选项 | 接下来怎么做 |
| --- | --- |
| **自己安装** | 按提示打开缺项的官方链接，将对应技能目录装到 T3 服务账户的 `~/.skills-manager/skills/<名称>` 或 `~/.codex/skills/<名称>`，保留目录内的脚本和参考文件。完成后点 **已安装，重新检查**。 |
| **让 AI 自动安装** | 工作流从下表的上游仓库下载固定版本，自动清理失效悬空软链并只安装缺项，在 `~/.codex/skills/` 创建目录软链。下载需要 Git 和 GitHub 网络连接。已有实体目录会保留，文件不全时会提示手动补齐。 |

两种方式都会复查。下载失败或仍有缺项时，可以重试或切换安装方式。检查通过后原任务继续，不用再发一次 `task`。从终端启动时，也可以用 `t3 workflow questions --kind skill-install` 找到待答问题。

| 默认 Skill | 官方来源及自动安装版本 |
| --- | --- |
| `think`、`read`、`hunt`、`health`、`ui`、`write` | [Tw93/waza](https://github.com/Tw93/waza/tree/b944ba7b815f0c6fec21049e42e7d16efb2da565/skills) 的 `skills/<名称>` 子目录 |
| `ui-unslop` | [Microck/ui-unslop](https://github.com/Microck/ui-unslop/tree/c65eaa7de18f6c99bc9a2e331a05e924f34fc9ce) 仓库根目录 |
| `qu-ai-wei` | [LifelongLazyLearner/qu-ai-wei](https://github.com/LifelongLazyLearner/qu-ai-wei/tree/366981d243505eaacd58b233f33501265eb0856b) 仓库根目录 |

安装器使用与发布时本机 Skills Manager 记录一致的上游提交。自定义角色增加的 Skill 也会检查；没有登记下载来源时，提示中会给出手动安装所需信息。[来源清单](workflows/task-delivery/skill-inventory.mjs)

### 发起任务

在 T3 已打开的目标项目根目录执行，例如：

```sh
task "给订单列表加日期筛选，检查清空筛选和空结果时的页面表现。"
```

也可直接通过 `task` 命令行参数指定目标目录、运行标识或单次覆盖并发上限（执行 `task --help` 查看全部参数）：

```sh
task -p /absolute/path/to/project --workers 4 --testers 2 "根据 README 和启动脚本编写本地开发指南，并核对每条命令的来源。"
```

安装一次后，同一 T3 服务中的项目都可以使用这个流程。每次调用 `task` 才会发起一轮工作。可在 **Open workflows** 查看主运行、子运行和角色线程。

## 流程预览

```mermaid
sequenceDiagram
    actor U as 用户
    participant P as 产品
    participant D as 研发
    participant T as 测试
    participant A as 验收
    participant G as 本地 Git
    participant W as 工作流
    U->>W: task 提交需求
    opt 缺少 Skill
        W-->>U: 列出缺项及官方地址
        U->>W: 选择自己安装或让 AI 自动安装
        W->>W: 等待安装并复查，缺项继续等待
    end
    W->>P: Skill 齐备，开始分析
    P->>P: 查项目现状，确定任务、依赖和验收条件
    loop 直到整体目标验收通过，或需要外部输入
        Note over D,A: 按待办任务数按需分配通道，按阶段精准唤醒空闲通道
        P->>D: 分配可开工的任务
        alt 研发因前置或外部原因受阻
            D->>A: 直接交由验收核实受阻原因、补派前置或确认阻塞
        else 研发完成本轮交付
            D->>T: 交付一项，立即送测
            alt 单项测试发现问题
                T-->>D: 说明复现步骤，修复后重测
            else 单项测试通过
                T->>A: 提交功能和适用的 UI、UX 证据
                A-->>P: 更新结果，按需返工或补充任务
            end
        end
        opt 所有单项均已验收
            T->>T: 整体测试，检查功能衔接与用户路径
            alt 整体测试通过
                T->>A: 对照最初需求做终验
                A-->>P: 给出终验结论及待补事项
            else 仍有缺口
                T-->>P: 重开或补充必要任务
            end
        end
    end
    opt 终验通过且有本轮文件改动
        A->>G: 提交已验收文件，写清改动和验证结果
    end
```

## 一次运行如何推进

1. **产品。** 多名产品从互补视角并行查阅原始材料和项目现状，各自交回有来源的发现，由其中一人对照原始目标统一派工。若只配置一名产品，它直接完成分析和派工。
2. **研发。** 前置任务通过验收后，研发在项目目录中制作交付物，并交接实际产物、验证记录和已知缺口。若研发发现缺少前置条件或外部输入而返回受阻（`blocked`），流程跳过无效测试直接交由验收裁决。
3. **测试。** 研发交付一项，测试即刻接手，负责功能、UI 呈现和 UX 操作体验。适用的检查缺少实测记录时需要补测才能进入验收；问题退回原研发修复后复测。
4. **验收。** 本轮测试通过（或研发申报受阻）的交付进入验收。验收智能体结合原始需求、调研依据、实际产物、Git 差异和测试记录判断是否达标，发现新的必要工作可追加任务，受阻任务可通过补充前置项自动解阻。
5. **整体测试与终验。** 所有任务通过且没有在途工作时，测试者开展跨任务衔接与端到端实测，通过后由验收对照原始目标终验。单任务返工轮次受 `maxAttempts` 保护，避免死循环消耗额度。
6. **Git 提交。** 整体终验通过后，流程核对快照一致性并创建本地提交（兼容空仓库首次提交）。提交标题概括交付结果，正文按任务写清改动，并附上实际文件清单、整体测试和终验依据，由 `qu-ai-wei` 润色。纯调研等无文件变更的交付跳过提交。

各角色共享目标项目的当前目录。任务的 `paths` 覆盖执行和检查实际涉及的路径。从研发领取任务到单项验收结束，路径重叠的研发任务自动等待，依赖已满足且路径互不冲突的任务并行推进。

## 设置智能体数量

默认值在 [scheduling.json](workflows/task-delivery/scheduling.json)。并发项可独立设置为 1 到 32，每轮实际启动的子流程通道数会根据待完成任务量动态收缩，避免空转开销。

| 配置字段 | 默认值 | 作用 |
| --- | ---: | --- |
| `analysts` | 3 | 产品，并行调研与拆解需求，其中一人汇总派工 |
| `workers` | 6 | 研发，同时制作交付物的并发上限 |
| `testers` | 4 | 测试，同时独立测试交付物的并发上限 |
| `reviewers` | 4 | 验收，同时独立验收交付物的并发上限 |
| `maxAttempts` | 8 | 单个任务连续返工轮数上限，超出后自动转为受阻提示人工介入 |

## 单次覆盖并发设置

除了使用 `task --workers 4 --testers 2 "..."`，也可直接调用 `t3` 命令：

```sh
t3 workflow start task-delivery \
  --input '{"project":"/absolute/path/to/project","request":"根据 README 和启动脚本编写本地开发指南，并核对每条命令的来源。","agents":{"testers":2}}' \
  --key local-dev-guide-001
```

在 **Open workflows** 查看主运行、子运行和智能体线程，或用 `t3 workflow show <run-id>` 查看进度和结果。`task-delivery-lane` 由主流程调用。

## 每个角色的模型和技能

各阶段的 Harness、模型和推理选项统一在 [stage-models.mjs](workflows/task-delivery/stage-models.mjs) 修改。

| 配置项 | 阶段 | 默认选择 |
| --- | --- | --- |
| `analysis` | 产品调研、汇总和后续补查 | 项目默认 |
| `development` | 研发、返工 | 项目默认 |
| `testing` | 单项功能、UI 和 UX 测试 | 项目默认 |
| `acceptance` | 单项验收 | 项目默认 |
| `integrationTesting` | 整体测试 | 继承 `testing` |
| `finalAcceptance` | 整体终验 | 继承 `acceptance` |
| `dispatchWriting` | 用 `qu-ai-wei` 润色派工说明 | 沿用原提案线程 |
| `gitWriting` | 用 `qu-ai-wei` 润色 Git 提交说明 | 继承 `finalAcceptance` |

`harness` 填 T3 Providers 中启用的实例 ID，`model` 填该实例支持的模型 ID。两者同时填 `null` 表示由 T3 选择项目默认模型。每次新运行会按内容哈希热加载 `stage-models.mjs`。

角色名字、工作指引和技能在 [roles.json](workflows/task-delivery/roles.json) 中修改。四个角色默认显示名为「产品」「研发」「测试」「验收」。

## Git 提交范围与恢复

要交付文件时，`project` 填 T3 服务器已注册的本地 Git 工作目录绝对路径。运行开始时记录仓库基线状态；研发在 `changedFiles` 逐个填写新增、修改、删除的文件，重命名列出新旧路径。

提交前复核文件 SHA-256 与执行位是否同整体测试前的快照完全一致。若已验收文件混有启动前改动或测试后发生变动，Git 步骤会拦截并报告受影响文件。提交成功后，运行结果会返回 `commit` 哈希。

## 持久化和版本

当前版本为主流程 `task-delivery@9` 和子流程 `task-delivery-lane@7`。升级时请先备份自行修改过的 `roles.json`、`stage-models.mjs` 和 `scheduling.json`，覆盖 `workflows/` 目录并重启 T3 服务。 [官方工作流手册](https://github.com/pingdotgg/t3code/blob/v0.1.13/skills/t3-workflows/SKILL.md)
