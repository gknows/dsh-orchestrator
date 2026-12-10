---
name: orchestrator
description: >-
  双模型动态编排协议（Orchestrator 模式）：编排模型负责探索、制定计划、做设计决策与审查结果，
  执行模型负责按计划进行搜索、编辑、构建与测试，并在遇阻时动态回退给编排模型修正计划。
  通过 /orchestrator 命令或模型菜单中的 Orchestrator 行开启。
disable-model-invocation: true
---

# Orchestrator（双模型动态编排）

Orchestrator 模式在单次会话中将**规划/决策/审查**与**高频工具执行**分配给两个不同的模型，以更低的成本和更快的速度获得接近顶级模型的端到端质量。

## 角色与职责

| 角色 | 职责 | 推荐模型 |
|---|---|---|
| **Orchestrator（编排/规划模型）** | 理解目标、做只读代码探索、消除歧义、制定清晰计划与回退条件、遇阻时诊断并修正计划、最终审查变更并向用户交付。简单纯问答直接由它回答。 | 顶级推理模型 |
| **Executor（执行模型）** | 严格按当前计划开展高频操作：代码搜索、文件修改、依赖更新、构建编译与测试验证；遇到计划外阻碍时立即汇报并交回编排模型。 | 更快、更省的模型 |

## 两种协同策略

### 1. `switch`（同对话动态切换，默认）
在同一条对话轨迹里双向切换活动模型：
1. **规划阶段（Planning）**：编排模型先分析需求。若是纯问答或极简答复，直接回答用户，无需交接。若涉及多步骤代码检索/修改/测试，先形成简洁计划（目标、文件/步骤、验证命令、回退触发点），调用 `orchestrator_handoff(target="executor", ...)` 移交执行。
2. **执行阶段（Executing）**：下一步自动切换为执行模型。执行模型按计划搜索、修改、构建并运行测试。
   - **全部完成**：调用 `orchestrator_handoff(target="orchestrator", status="done", summary=..., verification=...)` 交回编排模型验收。
   - **遇到卡点**：不要盲目反复猜测；在出现架构歧义、计划前提不成立、连续修复失败或超出范围变更时，调用 `orchestrator_handoff(target="orchestrator", status="blocked", blocker=..., summary=...)` 交回编排模型。
3. **审查/重规划阶段（Reviewing / Re-planning）**：自动切回编排模型。
   - 收到 `blocked`：检查现场状态，修订计划后再次交回执行模型（受单轮交接上限保护）。
   - 收到 `done`：核对关键改动与验证结果，确认满足要求后向用户给出最终回复。

### 2. `subagent`（独立子 Agent 执行）
编排模型始终留在主会话，需要落地执行时调用 `orchestrator_execute` 启动一个配置为 Executor Model 的独立子 Agent 完成搜索、编辑、构建与测试，并返回结构化结果（`done` / `blocked` + 变更文件 + 验证输出）。优点是隔离大量中间工具日志，减少主会话上下文膨胀。

## 命令速查

- `/orchestrator` 或 `/orchestrator on [任务描述]`：开启 Orchestrator 模式（可选附带首条任务消息）
- `/orchestrator off`：关闭 Orchestrator 模式
- `/orchestrator status`：查看当前会话模式状态、阶段、模型配置与交接计数
- `/orchestrator planner <provider>/<model> [effort]`（或 `default`）：为当前会话覆盖编排模型
- `/orchestrator executor <provider>/<model> [effort]`（或 `default`）：为当前会话覆盖执行模型
- `/orchestrator strategy <switch|subagent|default>`：为当前会话切换协同策略
