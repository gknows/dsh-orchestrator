# Orchestrator (`dsh-orchestrator`)

Dual-model orchestration for DeepSeek Harness inspired by Google Antigravity's Orchestrator mode: pair a top-tier **Orchestrator Model** (planning, design decisions, review) with a faster, cheaper **Executor Model** (searches, edits, builds, tests) inside a single conversation.

## How it works

1. **Plan (Orchestrator Model)**: Explores constraints, resolves ambiguity, makes architectural choices, and writes a crisp execution plan. Plain questions stay with the Orchestrator Model directly.
2. **Execute (Executor Model)**: Carries out the plan — searching files, editing code, updating packages, building, and running tests.
3. **Escalate or Review**:
   - If the Executor hits friction (`status: "blocked"`), control returns to the Orchestrator Model to inspect the failure, repair the plan, and resume.
   - When checks pass (`status: "done"`), control returns to the Orchestrator Model to review and deliver the final answer.

## Two strategies

| Strategy | Mechanism | When to choose |
|---|---|---|
| `switch` (default) | Live bidirectional model switching inside the same conversation via `agent.model.select()` and `orchestrator_handoff`. | Full Antigravity single-chat experience with shared context and step-by-step visibility. |
| `subagent` | Orchestrator stays in the main chat and delegates execution chunks to an isolated Executor subagent via `orchestrator_execute`. | Keeps verbose search/build/test logs out of the main context window; also works when the main session uses an external model route. |

## Configuration & per-conversation control

- **Settings**: Open **Settings → Plugins → Orchestrator** (or the `orchestrator` row inside `dsh-orchestrator`) to choose default **Orchestrator Model**, **Executor Model**, reasoning effort for each role, strategy, handoff limit per turn, subagent timeout, and auto-return to planner on new turns. Live models are loaded directly from DSH's model catalog (with manual entry fallback).
- **Model menu**: Open the composer model menu and expand the **Orchestrator** row to toggle Orchestrator mode on/off or pick a per-conversation Orchestrator Model.
- **Slash commands**:
  - `/orchestrator` or `/orchestrator on [task]` — enable Orchestrator mode (and optionally start a task immediately)
  - `/orchestrator off` — disable Orchestrator mode
  - `/orchestrator status` — inspect current phase, effective Planner/Executor routes, and handoff budget
  - `/orchestrator planner <provider>/<model> [effort]` (or `default`) — override Orchestrator Model for this session
  - `/orchestrator executor <provider>/<model> [effort]` (or `default`) — override Executor Model for this session
  - `/orchestrator strategy <switch|subagent|default>` — override strategy for this session

## Safety & durability

- State is derived purely from standard DSH session events via a `ctx.sessionProjections` unit (`orchestrator`) — no custom session event types, so resume, fork, and replay remain fully compatible.
- `maxHandoffsPerTurn` prevents infinite planner/executor ping-pong loops.
- `returnToPlannerOnNewTurn` ensures every new user message starts with the Orchestrator Model.
