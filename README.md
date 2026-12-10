# dsh-orchestrator

DeepSeek Harness（DSH）的双模型动态编排插件，参考 Google Antigravity 的 Orchestrator 模式设计：在**同一会话**中组合两个模型——更强的大模型负责**规划、架构/设计决策与最终审查**，更快更省的执行模型负责**代码搜索、文件编辑、构建编译与测试验证**——以更低的 Token 与配额消耗获得接近顶级模型的端到端质量。

```
用户需求 → Orchestrator Model（探索、决策、制定计划）
            ↓ 移交计划
          Executor Model（搜索、编辑、构建、跑测试）
            ↓ 遇阻（blocked）→ 交回 Orchestrator 诊断并修正计划 → 继续执行
            ↓ 完成（done）   → 交回 Orchestrator 审查并交付最终答复
```

普通问答或简单咨询直接由 Orchestrator Model 回答，不会多余移交。

## 安装

直接从 GitHub 安装，不需要手动克隆仓库：

1. 打开 DSH 桌面端 → **设置 → 插件（Settings → Plugins）**。
2. 点击 **添加插件（Add plugin）**。
3. 粘贴仓库地址：

   ```
   https://github.com/gknows/dsh-orchestrator
   ```

   也可以写 `github:gknows/dsh-orchestrator`。
4. 安装完成后刷新页面，即可在插件列表看到 **「双模型编排 Orchestrator」** 卡片，并在对话框模型菜单中看到 **Orchestrator** 选项。

### 升级

在「添加插件」里再次填入上述 GitHub 地址即可更新到 `main` 最新版本；你在界面里保存的模型配置写在 profile 的 patch 中，升级不会丢失。

## 配置

打开 **设置 → 插件 → 双模型编排 Orchestrator**（或 `dsh-orchestrator` 包下的 `orchestrator` 行）：

- **Orchestrator Model（编排/规划模型）**：负责探索、制定计划、做设计决策与审查结果。建议选顶级推理模型；留空则继承当前会话模型。
- **Executor Model（执行模型）**：负责搜索、编辑、构建与测试。建议选更快、更省的模型。
- 两个角色均自动读取 DSH 实时模型目录，并支持分别设置 **Reasoning Effort（推理强度）**；目录不可用时自动降级为手动填写。
- **协同策略 Strategy**：
  - `switch`（默认）：同对话动态切换模型（通过 `agent.model.select()` 与 `orchestrator_handoff` 双向交接），上下文共享、每步可见。
  - `subagent`：独立子 Agent 执行（通过 `orchestrator_execute` 启动 Executor Model 子 Agent 并返回结构化结果），隔离高频工具日志、节省主会话上下文。
- **护栏参数**：
  - `maxHandoffsPerTurn`：单轮最大交接次数（1–20，默认 6），防止两模型乒乓循环。
  - `executorTimeoutSeconds`：子 Agent 执行超时秒数（30–3600，默认 600，仅 `subagent` 策略生效）。
  - `returnToPlannerOnNewTurn`：新对话轮次自动切回编排模型（默认开启）。

每次修改实时写入 profile patch，下一次编排/交接立即生效，无需重启。

## 使用方式

### 1. 模型菜单（按对话控制）

点击输入框底部的模型选择器，展开底部的 **Orchestrator** 行：
- 点击 **开启 / 关闭** 切换当前对话的编排模式；
- 在下方列表可直接为**当前对话**单独指定 Orchestrator Model（点击即切换并开启）。

开启后，输入框左侧会显示 `Orchestrator · 规划中 / 执行中 / 审查中` 状态胶囊，点击即可快速关闭。

### 2. Slash 命令

| 命令 | 作用 |
|---|---|
| `/orchestrator` 或 `/orchestrator on [任务]` | 开启编排模式（可附带首条任务立即开始） |
| `/orchestrator off` | 关闭编排模式 |
| `/orchestrator status` | 查看当前阶段、实际生效的编排/执行模型与交接次数 |
| `/orchestrator planner <provider>/<model> [effort]` | 为当前对话覆盖编排模型（传 `default` 恢复默认） |
| `/orchestrator executor <provider>/<model> [effort]` | 为当前对话覆盖执行模型（传 `default` 恢复默认） |
| `/orchestrator strategy <switch\|subagent\|default>` | 为当前对话切换协同策略 |

## 架构与持久化

- **零自定义 Session 事件**：会话状态由 `ctx.sessionProjections` 纯函数折叠标准 DSH 事件（`command/run`、`command/done`、`tool/call`、`tool/result`、`turn/start`、`request/header`）推导而来，完全兼容会话重开、恢复与分叉。
- **零侵入平时对话**：未开启 Orchestrator 模式时，系统提示词注入为空、输入栏状态胶囊不渲染。

## 文件结构

```
index.js               Host 侧插件（Config、sessionProjection、/orchestrator 命令、工具与阶段提示词）
client.js              浏览器侧插件（IIFE：设置页、模型菜单行与状态胶囊）
cordis.patch.yml       Bundle 默认配置行
skill.md               /orchestrator 协议技能
locale/{en,zh}.json    中英文插件元数据
docs/DETAIL*.md        中英文插件详情页
icon.svg               插件图标
test/                  离线 Host / Client 回归测试
```

## 本地验证

无需安装任何外部依赖，使用 Node 直接运行：

```bash
node --check index.js
node --check client.js
node test/host-harness.mjs
node test/client-harness.mjs
```

## License

MIT © [gknows](mailto:gknows@qq.com)
