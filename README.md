# binggan-t3-flow

基于 [T3 Code](https://github.com/pingdotgg/t3code) 的多智能体任务交付工作流。在项目目录执行一条 `task` 命令，工作流会依次组织产品拆需求、研发并行改代码、测试查功能与界面交互、验收核对结果，最后在本地 Git 仓库生成一次提交。

## 一键安装

适用于 macOS 和 Linux。提前装好 Git、Node.js 和 `t3` 命令，并在 T3 Code 的 **Settings → Labs** 开启 **Workflows**：

```sh
curl -fsSL https://raw.githubusercontent.com/hackerlengyue/binggan-t3-flow/main/install.sh | sh
```

脚本会自动将工作流装入 `~/.t3/workflows`（若设置了 `T3CODE_WORKFLOWS` 则装入对应目录）并配好 `task` 命令；之后重复执行同一条命令即可更新。首次运行任务时若缺少配套 Skill，在 T3 的 **Workflows** 面板点 **让 AI 自动安装** 即可补齐（具体来源见 [skill-inventory.mjs](workflows/task-delivery/skill-inventory.mjs)）。

## 使用

在 T3 中打开目标项目，进入该项目根目录直接运行：

```sh
task "给订单列表加日期筛选，检查清空筛选和空结果时的页面表现。"
```

需要指定目录或临时调整本轮并发数时，可附带参数（`task --help` 查看全部选项）：

```sh
task -p /path/to/project --workers 4 --testers 2 "根据 README 编写本地开发指南，并核对每条命令出处。"
```

## 工作方式

```mermaid
flowchart LR
    U["task 提交需求"] --> P["产品：查现状与拆任务"]
    P --> D["研发：按路径锁并行修改"]
    D -->|完成| T["测试：实测功能与界面"]
    D -->|受阻| A["验收：核对需求与 Git 差异"]
    T -->|通过| A
    T -->|缺陷| D
    A -->|单项全部通过| G["整体测试 → 终验 → 本地 Git 提交"]
```

- **产品拆解**：多名产品从不同角度只读排查代码和资料，由一人汇总派工（可在「产品 01」线程查看派工单）。无依赖且修改路径不重叠的任务同时开工。
- **研发与单项流转**：研发改完一项立刻送测，测试从真实入口检查功能、页面渲染和操作反馈，通过后单独验收。若研发因缺少前置条件受阻，跳过测试直接交验收处理。
- **终验与提交**：全部子任务通过后再做一轮跨任务整体测试与终验，核对文件快照无误后合并为一次本地 Git 提交（无文件改动的纯调研任务不提交）。

## 自定义配置

直接编辑 `~/.t3/workflows/task-delivery/` 下的配置文件：

- [scheduling.json](workflows/task-delivery/scheduling.json)：并发与返工上限，默认 `analysts: 3`、`workers: 6`、`testers: 4`、`reviewers: 4`（1–32），单任务最大返工轮数 `maxAttempts: 8`。
- [stage-models.mjs](workflows/task-delivery/stage-models.mjs)：按阶段指定 `harness`、`model` 和推理参数，`null` 表示跟随项目默认模型，保存后下次新任务直接生效。
- [roles.json](workflows/task-delivery/roles.json)：修改角色显示名、工作要求和挂载的 Skill，修改后需重启 T3 服务。
