# 双模型编排（dsh-orchestrator）

参考 Google Antigravity Orchestrator 模式实现的 DeepSeek Harness 双模型动态编排插件：用**更强的大模型负责规划、设计决策与审查**，用**更快、更省的执行模型负责搜索、编辑、构建与测试**，在单次对话内完成高质量且更省 Token 的端到端交付。

## 工作流

```
用户需求 → Orchestrator Model（探索、决策、定计划）
            ↓ 移交计划
          Executor Model（搜索、编辑、构建、跑测试）
            ↓ 遇阻（blocked）→ 交回 Orchestrator 诊断并修正计划 → 继续执行
            ↓ 完成（done）   → 交回 Orchestrator 审查并交付最终答复
```

普通问答或简单咨询直接由 Orchestrator Model 回答，不会多余移交。

## 两种协同策略

| 策略 | 实现机制 | 适用场景 |
|---|---|---|
| `switch`（默认） | 通过 `agent.model.select()` 与 `orchestrator_handoff` 在同一对话轨迹内双向切换活动模型 | 完整复刻 Antigravity 单对话双向交接体验，上下文无缝共享、每步可见 |
| `subagent` | Orchestrator 留在主会话，调用 `orchestrator_execute` 启动配置为 Executor Model 的独立子 Agent 执行并返回结构化结果 | 隔离大量 grep / 构建 / 测试日志，节省主会话上下文 Token；也适合主会话为外部模型路由时 |

## 配置与按对话切换

1. **设置页**：打开 **设置 → 插件 → 双模型编排 Orchestrator**（或 `dsh-orchestrator` 包下的 `orchestrator` 行）：
   - 实时读取 DSH 模型目录，通过下拉菜单分别配置 **Orchestrator Model** 与 **Executor Model** 及其各自的 **Reasoning Effort（推理强度）**（目录不可用时自动降级为手动填写）。
   - 配置协同策略（`switch` / `subagent`）、单轮交接上限（1–20）、子 Agent 超时（30–3600 秒）以及「新对话轮次自动切回编排模型」。
   - 修改即时落盘，下一次编排/交接立即生效，无需重启。
2. **模型菜单**：点击输入框底部的模型选择器，展开 **Orchestrator** 行，可一键启停当前对话的编排模式，或为当前对话单独指定编排模型。
3. **状态胶囊**：开启编排模式后，输入框左侧会显示 `Orchestrator · 规划中 / 执行中 / 审查中` 胶囊，点击即可退出。
4. **Slash 命令**：
   - `/orchestrator` 或 `/orchestrator on [任务描述]`：开启编排模式（可附带首条任务立即启动）
   - `/orchestrator off`：关闭编排模式
   - `/orchestrator status`：查看当前阶段、实际生效的编排/执行模型与交接次数
   - `/orchestrator planner <provider>/<model> [effort]`（或 `default`）：为当前对话覆盖编排模型
   - `/orchestrator executor <provider>/<model> [effort]`（或 `default`）：为当前对话覆盖执行模型
   - `/orchestrator strategy <switch|subagent|default>`：为当前对话切换协同策略

## 稳定性与持久化

- 会话状态通过 `ctx.sessionProjections` 纯函数折叠标准事件（`command/run`、`command/done`、`tool/call`、`tool/result`、`turn/start`、`request/header`），**不写入任何自定义事件类型**，完全兼容会话恢复与分叉。
- `maxHandoffsPerTurn` 硬上限防止两模型无限乒乓循环；`returnToPlannerOnNewTurn` 保证下一轮新需求自动切回编排模型。
