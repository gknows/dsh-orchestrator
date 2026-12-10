/**
 * dsh-orchestrator —— 双模型动态编排插件（Host 半）。
 *
 * 复刻 Google Antigravity Orchestrator 模式的核心能力：
 * - 在同一会话内组合两个模型：
 *     1) Orchestrator Model（编排/规划模型）：探索代码、做架构与设计决策、制定计划、审查结果；
 *     2) Executor Model（执行模型）：搜索、编辑文件、更新依赖、构建与运行测试。
 * - 支持两种协同策略（可在插件设置或当前会话切换）：
 *     - switch（默认）：同一对话轨迹内通过 `agent.model.select(...)` 动态双向切换模型；
 *       规划完成后由 `orchestrator_handoff` 切到 Executor 执行，遇阻或完成后切回 Orchestrator
 *       修正计划或审查交付；新回合自动回归 Orchestrator，普通问答直接由编排模型处理。
 *     - subagent：编排模型留在主会话，通过 `orchestrator_execute` 启动配置为 Executor Model
 *       的独立子 Agent 完成执行并返回结构化汇报，隔离高频工具日志、节省主会话 Token。
 * - 持久化状态零自定义 session event：通过 `ctx.sessionProjections` 纯函数折叠标准事件
 *   （`command/run`、`command/done`、`tool/call`、`tool/result`、`turn/start`、`request/header`），
 *   100% 兼容会话重开、恢复与分叉，并经 `wire.view` 实时同步到 Web UI。
 */

import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url))
const SKILL_PATH = join(PLUGIN_ROOT, 'skill.md')

export const name = 'orchestrator'

const PROJECTION_KEY = 'orchestrator'
const COMMAND_NAME = 'orchestrator'
const TOOL_HANDOFF = 'orchestrator_handoff'
const TOOL_EXECUTE = 'orchestrator_execute'

const DEFAULTS = {
  strategy: 'switch',
  orchestratorProvider: '',
  orchestratorModel: '',
  orchestratorReasoningEffort: '',
  executorProvider: '',
  executorModel: '',
  executorReasoningEffort: '',
  maxHandoffsPerTurn: 6,
  executorTimeoutSeconds: 600,
  returnToPlannerOnNewTurn: true,
}

const VALID_STRATEGIES = new Set(['switch', 'subagent'])
const VALID_PHASES = new Set(['idle', 'planning', 'executing', 'reviewing'])

/** 设置页可编辑字段必须标记 volatile（settings 仅暴露 volatile 字段写入）。 */
const editable = (schema) => schema.extra('volatile', true)

export const Config = z.object({
  strategy: editable(z.union([z.const('switch'), z.const('subagent')]).default('switch')),
  orchestratorProvider: editable(z.string().default('')),
  orchestratorModel: editable(z.string().default('')),
  orchestratorReasoningEffort: editable(z.string().default('')),
  executorProvider: editable(z.string().default('')),
  executorModel: editable(z.string().default('')),
  executorReasoningEffort: editable(z.string().default('')),
  maxHandoffsPerTurn: editable(z.number().min(1).max(20).default(6)),
  executorTimeoutSeconds: editable(z.number().min(30).max(3600).default(600)),
  returnToPlannerOnNewTurn: editable(z.boolean().default(true)),
}).loose()

// ---------------------------------------------------------------------------
// Schema validators (zero external zod dependency; satisfies { parse })
// ---------------------------------------------------------------------------

function parseRoute(value, fieldName) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${fieldName} must be an object or null`)
  }
  if (typeof value.provider !== 'string' || value.provider.trim() === '') {
    throw new Error(`${fieldName}.provider must be a non-empty string`)
  }
  if (typeof value.model !== 'string' || value.model.trim() === '') {
    throw new Error(`${fieldName}.model must be a non-empty string`)
  }
  const out = { provider: value.provider.trim(), model: value.model.trim() }
  if (typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim() !== '') {
    out.reasoningEffort = value.reasoningEffort.trim()
  }
  return out
}

const stateSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('orchestrator projection state must be an object')
    }
    if (typeof value.active !== 'boolean') throw new Error('active must be boolean')
    if (!VALID_PHASES.has(value.phase)) throw new Error(`invalid phase: ${String(value.phase)}`)
    const plannerOverride = parseRoute(value.plannerOverride, 'plannerOverride')
    const executorOverride = parseRoute(value.executorOverride, 'executorOverride')
    const lastPlannerRoute = parseRoute(value.lastPlannerRoute, 'lastPlannerRoute')
    const strategyOverride = value.strategyOverride === null || value.strategyOverride === undefined
      ? null
      : VALID_STRATEGIES.has(value.strategyOverride)
        ? value.strategyOverride
        : (() => { throw new Error(`invalid strategyOverride: ${String(value.strategyOverride)}`) })()
    const handoffsThisTurn = Number(value.handoffsThisTurn)
    const totalHandoffs = Number(value.totalHandoffs)
    if (!Number.isInteger(handoffsThisTurn) || handoffsThisTurn < 0) throw new Error('invalid handoffsThisTurn')
    if (!Number.isInteger(totalHandoffs) || totalHandoffs < 0) throw new Error('invalid totalHandoffs')
    const lastStatus = value.lastStatus === 'done' || value.lastStatus === 'blocked' ? value.lastStatus : null
    const runningCommand = value.runningCommand !== null && typeof value.runningCommand === 'object'
      ? value.runningCommand
      : null
    const pendingCalls = value.pendingCalls !== null && typeof value.pendingCalls === 'object' && !Array.isArray(value.pendingCalls)
      ? value.pendingCalls
      : {}
    return {
      active: value.active,
      phase: value.phase,
      plannerOverride,
      executorOverride,
      lastPlannerRoute,
      strategyOverride,
      handoffsThisTurn,
      totalHandoffs,
      lastStatus,
      runningCommand,
      pendingCalls,
    }
  },
}

const viewSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('orchestrator projection view must be an object')
    }
    if (typeof value.active !== 'boolean') throw new Error('view.active must be boolean')
    if (!VALID_PHASES.has(value.phase)) throw new Error(`invalid view.phase: ${String(value.phase)}`)
    return {
      active: value.active,
      phase: value.phase,
      plannerOverride: parseRoute(value.plannerOverride, 'view.plannerOverride'),
      executorOverride: parseRoute(value.executorOverride, 'view.executorOverride'),
      strategyOverride: value.strategyOverride === 'switch' || value.strategyOverride === 'subagent'
        ? value.strategyOverride
        : null,
      handoffsThisTurn: Number.isInteger(value.handoffsThisTurn) ? value.handoffsThisTurn : 0,
      totalHandoffs: Number.isInteger(value.totalHandoffs) ? value.totalHandoffs : 0,
      lastStatus: value.lastStatus === 'done' || value.lastStatus === 'blocked' ? value.lastStatus : null,
    }
  },
}

// ---------------------------------------------------------------------------
// Command parser (pure & shared by command handler + durable projection fold)
// ---------------------------------------------------------------------------

/**
 * Parse a route token like `provider/model` (optionally followed by an effort token).
 * Bare `model` without `/` is allowed when `fallbackProvider` is supplied (in handler);
 * in the pure projection fold we preserve the explicit `provider/model` form.
 */
function parseRouteSpec(spec, effortToken) {
  const raw = String(spec ?? '').trim()
  if (raw === '') return undefined
  if (raw === 'default' || raw === 'reset' || raw === 'clear') return { reset: true }
  const slash = raw.indexOf('/')
  if (slash <= 0 || slash >= raw.length - 1) return { invalid: true, raw }
  const provider = raw.slice(0, slash).trim()
  const model = raw.slice(slash + 1).trim()
  if (provider === '' || model === '') return { invalid: true, raw }
  const route = { provider, model }
  const effort = String(effortToken ?? '').trim()
  if (effort !== '' && effort !== 'default' && !effort.startsWith('--')) {
    route.reasoningEffort = effort
  }
  return { route }
}

/**
 * Parse `/orchestrator <args>`.
 *
 * Supported forms:
 * - `` / `on` / `on <task message>`
 * - `off`
 * - `status`
 * - `planner <provider>/<model> [effort] [--activate]` | `planner default`
 * - `executor <provider>/<model> [effort]` | `executor default`
 * - `strategy <switch|subagent|default>`
 */
function parseOrchestratorCommand(rawInput) {
  const trimmed = String(rawInput ?? '').trim()
  if (trimmed === '') return { kind: 'on', message: '' }

  const firstSpace = trimmed.search(/\s/)
  const head = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase()
  const rest = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim()

  if (head === 'on') return { kind: 'on', message: rest }
  if (head === 'off') return { kind: 'off', rest }
  if (head === 'status') return { kind: 'status' }

  if (head === 'planner' || head === 'orchestrator' || head === 'executor') {
    const role = head === 'executor' ? 'executor' : 'planner'
    const tokens = rest.split(/\s+/).filter(Boolean)
    const activate = tokens.includes('--activate')
    const positional = tokens.filter((token) => token !== '--activate')
    if (positional.length === 0) {
      return { kind: 'invalid', message: `Usage: /orchestrator ${role} <provider>/<model> [reasoningEffort] | default` }
    }
    const parsed = parseRouteSpec(positional[0], positional[1])
    if (parsed === undefined || parsed.invalid) {
      return { kind: 'invalid', message: `Expected "<provider>/<model>" (got "${positional[0]}") or "default".` }
    }
    if (parsed.reset) return { kind: role, selection: null, activate }
    return { kind: role, selection: parsed.route, activate }
  }

  if (head === 'strategy') {
    const val = rest.toLowerCase()
    if (val === 'default' || val === 'reset') return { kind: 'strategy', strategy: null }
    if (val === 'switch' || val === 'subagent') return { kind: 'strategy', strategy: val }
    return { kind: 'invalid', message: 'Usage: /orchestrator strategy <switch|subagent|default>' }
  }

  // Anything else after `/orchestrator <task>` turns Orchestrator on and treats the text as the task prompt.
  return { kind: 'on', message: trimmed }
}

// ---------------------------------------------------------------------------
// Durable session projection (pure synchronous fold over standard DSH events)
// ---------------------------------------------------------------------------

function createInitialState() {
  return {
    active: false,
    phase: 'idle',
    plannerOverride: null,
    executorOverride: null,
    lastPlannerRoute: null,
    strategyOverride: null,
    handoffsThisTurn: 0,
    totalHandoffs: 0,
    lastStatus: null,
    runningCommand: null,
    pendingCalls: {},
  }
}

function safeParseJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function extractResultStatus(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  const text = blocks
    .filter((b) => b !== null && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
  if (/status:\s*blocked\b/i.test(text) || /"status"\s*:\s*"blocked"/i.test(text)) return 'blocked'
  if (/status:\s*done\b/i.test(text) || /"status"\s*:\s*"done"/i.test(text)) return 'done'
  return undefined
}

const viewMemo = new WeakMap()

function projectView(state) {
  const cached = viewMemo.get(state)
  if (cached !== undefined) return cached
  const view = {
    active: state.active,
    phase: state.phase,
    plannerOverride: state.plannerOverride,
    executorOverride: state.executorOverride,
    strategyOverride: state.strategyOverride,
    handoffsThisTurn: state.handoffsThisTurn,
    totalHandoffs: state.totalHandoffs,
    lastStatus: state.lastStatus,
  }
  viewMemo.set(state, view)
  return view
}

const orchestratorProjectionDefinition = {
  key: PROJECTION_KEY,
  stateVersion: 1,
  stateSchema,
  init: () => createInitialState(),
  apply(state, event) {
    if (event === null || typeof event !== 'object') return state
    const { type, data } = event

    if (type === 'command/run' && data?.name === COMMAND_NAME) {
      const parsed = parseOrchestratorCommand(data.args ?? '')
      if (parsed.kind === 'status' || parsed.kind === 'invalid') return state
      return {
        ...state,
        runningCommand: { commandId: data.commandId, action: parsed },
      }
    }

    if (type === 'command/done' && state.runningCommand !== null && data?.commandId === state.runningCommand.commandId) {
      const action = state.runningCommand.action
      if (data.kind !== 'success') {
        return { ...state, runningCommand: null }
      }
      if (action.kind === 'on') {
        return {
          ...state,
          active: true,
          phase: 'planning',
          handoffsThisTurn: 0,
          runningCommand: null,
        }
      }
      if (action.kind === 'off') {
        return {
          ...state,
          active: false,
          phase: 'idle',
          handoffsThisTurn: 0,
          runningCommand: null,
        }
      }
      if (action.kind === 'planner') {
        const nextActive = action.activate ? true : state.active
        return {
          ...state,
          active: nextActive,
          phase: nextActive ? (state.phase === 'idle' ? 'planning' : state.phase) : state.phase,
          plannerOverride: action.selection,
          runningCommand: null,
        }
      }
      if (action.kind === 'executor') {
        return {
          ...state,
          executorOverride: action.selection,
          runningCommand: null,
        }
      }
      if (action.kind === 'strategy') {
        return {
          ...state,
          strategyOverride: action.strategy,
          runningCommand: null,
        }
      }
      return { ...state, runningCommand: null }
    }

    if (type === 'turn/start') {
      const nextPhase = state.active ? 'planning' : 'idle'
      if (
        state.handoffsThisTurn === 0
        && state.phase === nextPhase
        && Object.keys(state.pendingCalls).length === 0
      ) {
        return state
      }
      return {
        ...state,
        phase: nextPhase,
        handoffsThisTurn: 0,
        pendingCalls: {},
      }
    }

    if (type === 'request/header') {
      const cfg = data?.header?.config
      if (
        cfg !== undefined
        && typeof cfg.provider === 'string'
        && cfg.provider !== ''
        && typeof cfg.model === 'string'
        && cfg.model !== ''
        && state.phase !== 'executing'
      ) {
        const route = {
          provider: cfg.provider,
          model: cfg.model,
          ...(data.header.adapterDefaults?.reasoningEffort !== true && typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort !== ''
            ? { reasoningEffort: cfg.reasoningEffort }
            : {}),
        }
        if (sameRouteSelection(state.lastPlannerRoute, route)) return state
        return { ...state, lastPlannerRoute: route }
      }
      return state
    }

    if (type === 'tool/call' && (data?.name === TOOL_HANDOFF || data?.name === TOOL_EXECUTE)) {
      const parsed = safeParseJson(data.arguments)
      const entry = data.name === TOOL_HANDOFF
        ? {
          kind: 'handoff',
          target: parsed?.target === 'executor' ? 'executor' : 'orchestrator',
          status: parsed?.status === 'blocked' ? 'blocked' : 'done',
        }
        : { kind: 'execute' }
      return {
        ...state,
        pendingCalls: { ...state.pendingCalls, [data.callId]: entry },
      }
    }

    if (type === 'tool/result') {
      const callId = data?.message?.callId
      if (callId === undefined || !(callId in state.pendingCalls)) return state
      const pending = state.pendingCalls[callId]
      const nextPending = { ...state.pendingCalls }
      delete nextPending[callId]

      if (data?.message?.isError === true) {
        return { ...state, pendingCalls: nextPending }
      }

      if (pending.kind === 'handoff') {
        if (pending.target === 'executor') {
          return {
            ...state,
            phase: 'executing',
            handoffsThisTurn: state.handoffsThisTurn + 1,
            totalHandoffs: state.totalHandoffs + 1,
            lastStatus: null,
            pendingCalls: nextPending,
          }
        }
        const nextStatus = pending.status === 'blocked' ? 'blocked' : 'done'
        return {
          ...state,
          phase: nextStatus === 'blocked' ? 'planning' : 'reviewing',
          handoffsThisTurn: state.handoffsThisTurn + 1,
          totalHandoffs: state.totalHandoffs + 1,
          lastStatus: nextStatus,
          pendingCalls: nextPending,
        }
      }

      if (pending.kind === 'execute') {
        const status = extractResultStatus(data.message) ?? 'done'
        return {
          ...state,
          phase: status === 'blocked' ? 'planning' : 'reviewing',
          handoffsThisTurn: state.handoffsThisTurn + 1,
          totalHandoffs: state.totalHandoffs + 1,
          lastStatus: status,
          pendingCalls: nextPending,
        }
      }

      return { ...state, pendingCalls: nextPending }
    }

    return state
  },
  wire: {
    viewSchema,
    view: projectView,
  },
}

// ---------------------------------------------------------------------------
// Tool schemas
// ---------------------------------------------------------------------------

const HANDOFF_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    target: {
      type: 'string',
      enum: ['executor', 'orchestrator'],
      description: '"executor" hands work from Orchestrator to Executor Model; "orchestrator" hands control back to Orchestrator Model for review or re-planning.',
    },
    task_summary: {
      type: 'string',
      description: 'Concise summary of the goal/step being handed off (required when target="executor") or completed/blocked work (when target="orchestrator").',
    },
    plan: {
      type: 'string',
      description: 'When target="executor": concrete ordered steps, target files, acceptance checks, and explicit escalation triggers.',
    },
    status: {
      type: 'string',
      enum: ['done', 'blocked'],
      description: 'When target="orchestrator": "done" if the assigned plan succeeded and is ready for review, or "blocked" if friction/errors require re-planning.',
    },
    verification: {
      type: 'string',
      description: 'When target="orchestrator": commands run (build/test/lint) and observed pass/fail results.',
    },
    blocker: {
      type: 'string',
      description: 'When status="blocked": exact error, unexpected constraint, or architectural ambiguity that needs the Orchestrator to inspect and repair the plan.',
    },
  },
  required: ['target', 'task_summary'],
}

const HANDOFF_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    target: { type: 'string', enum: ['executor', 'orchestrator'] },
    phase: { type: 'string', enum: ['planning', 'executing', 'reviewing'] },
    status: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    handoffsUsed: { type: 'number' },
    handoffsRemaining: { type: 'number' },
    brief: { type: 'string' },
  },
  required: ['target', 'phase', 'status', 'from', 'to', 'handoffsUsed', 'handoffsRemaining', 'brief'],
}

const EXECUTE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    task: {
      type: 'string',
      description: 'Clear goal and acceptance criteria for the Executor Model.',
    },
    plan: {
      type: 'string',
      description: 'Concrete step-by-step instructions: files to search/edit, commands/tests to run, and explicit conditions under which the Executor should stop and report "blocked".',
    },
    cwd: {
      type: 'string',
      description: 'Optional working directory for the Executor subagent. Defaults to the current agent working directory.',
    },
    timeout_seconds: {
      type: 'integer',
      description: 'Optional hard wall-clock timeout in seconds (30-3600).',
    },
  },
  required: ['task', 'plan'],
}

const EXECUTOR_SUBAGENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: {
      type: 'string',
      enum: ['done', 'blocked'],
      description: '"done" if all planned steps and checks succeeded; "blocked" if you hit friction, unexpected state, failing tests you cannot resolve cleanly within the plan, or architectural ambiguity.',
    },
    summary: {
      type: 'string',
      description: 'Concise factual summary of what was executed and observed.',
    },
    files_changed: {
      type: 'array',
      items: { type: 'string' },
      description: 'List of files created, edited, or deleted (empty if none).',
    },
    verification: {
      type: 'string',
      description: 'Exact build/test/lint commands executed and their observed outcomes.',
    },
    blocker: {
      type: 'string',
      description: 'When status="blocked", exact reason, error output, and state for the Orchestrator to inspect and re-plan. Empty string when done.',
    },
  },
  required: ['status', 'summary', 'files_changed', 'verification', 'blocker'],
}

const EXECUTE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['done', 'blocked'] },
    executor: { type: 'string' },
    summary: { type: 'string' },
    files_changed: { type: 'array', items: { type: 'string' } },
    verification: { type: 'string' },
    blocker: { type: 'string' },
    elapsedMs: { type: 'number' },
  },
  required: ['status', 'executor', 'summary', 'files_changed', 'verification', 'blocker', 'elapsedMs'],
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

/**
 * Host entry: registers durable session projection, `/orchestrator` command,
 * dynamic phase system prompt section, auto-return on turn end, handoff/execute tools, and skill.
 */
export function apply(ctx, config) {
  const initialCfg = normalizeConfig(config)
  const fallbackStates = new WeakMap()
  const rememberedPlanners = new WeakMap()
  let projectionHandle

  const readSessionState = (session) => {
    if (session === undefined || session === null) return createInitialState()
    if (projectionHandle !== undefined) {
      try {
        return projectionHandle.stateOf(session)
      } catch {
        /* fall back if projection not yet ready */
      }
    }
    return fallbackStates.get(session) ?? createInitialState()
  }

  const updateFallbackState = (session, updater) => {
    if (session === undefined || session === null) return
    const next = updater(fallbackStates.get(session) ?? createInitialState())
    fallbackStates.set(session, next)
  }

  // 1. Register durable session projection (folds standard events only; zero custom event types).
  ctx.inject(['sessionProjections'], (scoped) => {
    let disposed = false
    const pending = scoped.sessionProjections.register(orchestratorProjectionDefinition)
    Promise.resolve(pending).then((handle) => {
      if (disposed) {
        void handle.dispose()
        return
      }
      projectionHandle = handle
    }, (err) => {
      ctx.logger?.warn?.('dsh-orchestrator: failed to register session projection: %o', err)
    })
    scoped.effect(() => () => {
      disposed = true
      const current = projectionHandle
      projectionHandle = undefined
      if (current !== undefined) void current.dispose()
    })
  })

  // 2. Register dynamic systemPrompt section (zero text when Orchestrator mode is OFF).
  ctx.inject(['systemPrompt'], (scoped) => {
    const baseOrder = typeof scoped.systemPrompt.getSectionOrder === 'function'
      ? scoped.systemPrompt.getSectionOrder('PLAN_POLICY') + 10
      : 510
    scoped.systemPrompt.section({
      name: 'orchestrator:policy',
      order: baseOrder,
      text: (context) => {
        const agent = context?.agent
        if (agent === undefined) return ''
        const state = readSessionState(agent.session)
        if (!state.active) return ''
        const live = liveConfig(ctx, initialCfg)
        return buildPhasePrompt(state, live, agent, rememberedPlanners)
      },
    })
  })

  // 3. Auto-return to Orchestrator Model at turn boundary when strategy='switch'.
  ctx.on('agent/turn-stopping', ({ agent }) => {
    if (agent === undefined) return
    const state = readSessionState(agent.session)
    if (!state.active) return
    const live = liveConfig(ctx, initialCfg)
    const strategy = effectiveStrategy(state, live)
    if (strategy !== 'switch' || !live.returnToPlannerOnNewTurn) return
    const planner = resolvePlannerRoute(state, live, agent, rememberedPlanners)
    const current = safeCurrentModel(agent)
    if (planner !== undefined && !sameRouteSelection(current, planner)) {
      safeSelectModel(agent, planner)
    }
  })

  // 4. Register `/orchestrator` slash command.
  ctx.inject(['commands'], (scoped) => {
    scoped.commands.register({
      definitionId: 'dsh-orchestrator',
      name: COMMAND_NAME,
      description: 'Toggle or configure Orchestrator mode (dual-model Planner + Executor)',
      input: {
        hint: '[on|off|status|planner <provider>/<model> [effort]|executor <provider>/<model> [effort]|strategy <switch|subagent>]',
        attachments: true,
      },
      handler: ({ agent, rawInput, attachments }) => {
        const live = liveConfig(ctx, initialCfg)
        const state = readSessionState(agent.session)
        const parsed = parseOrchestratorCommand(rawInput)

        if (parsed.kind === 'invalid') {
          return { kind: 'error', text: parsed.message }
        }

        if (parsed.kind === 'status') {
          return { kind: 'success', text: formatStatusText(state, live, agent, rememberedPlanners) }
        }

        if (parsed.kind === 'off') {
          if (attachments !== undefined && attachments.length > 0) {
            return { kind: 'error', text: 'Attachments cannot accompany /orchestrator off.' }
          }
          const planner = resolvePlannerRoute(state, live, agent, rememberedPlanners)
          if (state.phase === 'executing' && planner !== undefined) {
            safeSelectModel(agent, planner)
          }
          updateFallbackState(agent.session, (s) => ({ ...s, active: false, phase: 'idle', handoffsThisTurn: 0 }))
          return {
            kind: 'success',
            text: state.active ? 'Orchestrator mode off.' : 'Orchestrator mode is already off.',
          }
        }

        if (parsed.kind === 'on') {
          const current = safeCurrentModel(agent)
          if (current !== undefined && state.phase !== 'executing') {
            rememberedPlanners.set(agent.session, current)
          }
          const nextState = { ...state, active: true, phase: 'planning', handoffsThisTurn: 0 }
          const planner = resolvePlannerRoute(nextState, live, agent, rememberedPlanners)
          const executor = resolveExecutorRoute(nextState, live, planner ?? current)
          if (planner !== undefined && !sameRouteSelection(current, planner)) {
            safeSelectModel(agent, planner)
          }
          updateFallbackState(agent.session, () => nextState)

          const message = parsed.message ?? ''
          if ((message !== '' || (attachments !== undefined && attachments.length > 0)) && typeof agent.steer === 'function') {
            agent.steer({
              role: 'user',
              content: [
                ...(Array.isArray(attachments) ? attachments : []),
                ...(message === '' ? [] : [{ type: 'text', text: message }]),
              ],
              source: { kind: 'user' },
            })
          }

          const strategy = effectiveStrategy(nextState, live)
          const lines = [
            `Orchestrator mode on (${strategy}).`,
            `Planner: ${formatRoute(planner) || '(current session model)'}`,
            `Executor: ${formatRoute(executor) || '(not configured — set in Settings → Plugins → Orchestrator or /orchestrator executor <provider>/<model>)'}`,
          ]
          return { kind: 'success', text: lines.join('\n') }
        }

        if (parsed.kind === 'planner') {
          const nextActive = parsed.activate ? true : state.active
          const nextState = {
            ...state,
            active: nextActive,
            phase: nextActive ? (state.phase === 'idle' ? 'planning' : state.phase) : state.phase,
            plannerOverride: parsed.selection,
          }
          updateFallbackState(agent.session, () => nextState)
          const planner = resolvePlannerRoute(nextState, live, agent, rememberedPlanners)
          if (planner !== undefined && (nextActive || parsed.selection !== null)) {
            rememberedPlanners.set(agent.session, planner)
            safeSelectModel(agent, planner)
          }
          return {
            kind: 'success',
            text: parsed.selection === null
              ? `Session Orchestrator Model reset to default (${formatRoute(planner) || 'current session model'}).`
              : `Session Orchestrator Model set to ${formatRoute(parsed.selection)}${nextActive ? ' (Orchestrator mode on)' : ''}.`,
          }
        }

        if (parsed.kind === 'executor') {
          updateFallbackState(agent.session, (s) => ({ ...s, executorOverride: parsed.selection }))
          return {
            kind: 'success',
            text: parsed.selection === null
              ? 'Session Executor Model reset to default.'
              : `Session Executor Model set to ${formatRoute(parsed.selection)}.`,
          }
        }

        if (parsed.kind === 'strategy') {
          updateFallbackState(agent.session, (s) => ({ ...s, strategyOverride: parsed.strategy }))
          const effective = parsed.strategy ?? live.strategy
          return {
            kind: 'success',
            text: parsed.strategy === null
              ? `Session Orchestrator strategy reset to default (${effective}).`
              : `Session Orchestrator strategy set to ${effective}.`,
          }
        }

        return { kind: 'error', text: 'Unknown /orchestrator subcommand.' }
      },
    })
  })

  // 5. Register tools: `orchestrator_handoff` (switch mode) + `orchestrator_execute` (subagent mode).
  ctx.inject(['tools'], (scoped) => {
    scoped.tools.register(buildHandoffTool(ctx, initialCfg, readSessionState, updateFallbackState, rememberedPlanners))
    scoped.tools.register(buildExecuteTool(ctx, initialCfg, readSessionState, rememberedPlanners))
  })

  // 6. Register `/orchestrator` protocol skill.
  ctx.inject(['skills'], (scoped) => {
    scoped.skills.register(buildSkillRegistration())
  })
}

// ---------------------------------------------------------------------------
// Configuration & route helpers
// ---------------------------------------------------------------------------

function normalizeConfig(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const cfg = { ...DEFAULTS }
  if (raw.strategy === 'switch' || raw.strategy === 'subagent') cfg.strategy = raw.strategy
  for (const key of [
    'orchestratorProvider',
    'orchestratorModel',
    'orchestratorReasoningEffort',
    'executorProvider',
    'executorModel',
    'executorReasoningEffort',
  ]) {
    if (typeof raw[key] === 'string') cfg[key] = raw[key].trim()
  }
  const maxHandoffs = Number(raw.maxHandoffsPerTurn)
  if (Number.isFinite(maxHandoffs)) cfg.maxHandoffsPerTurn = clamp(Math.round(maxHandoffs), 1, 20)
  const timeout = Number(raw.executorTimeoutSeconds)
  if (Number.isFinite(timeout)) cfg.executorTimeoutSeconds = clamp(Math.round(timeout), 30, 3600)
  if (typeof raw.returnToPlannerOnNewTurn === 'boolean') cfg.returnToPlannerOnNewTurn = raw.returnToPlannerOnNewTurn
  return cfg
}

function liveConfig(ctx, fallback) {
  try {
    const loader = ctx.get('loader')
    const entries = typeof loader?.entries === 'function' ? loader.entries() : []
    const entry = entries.find((candidate) => candidate?.options?.id === 'orchestrator')
    if (entry === undefined) return fallback
    return normalizeConfig(entry.options?.config ?? fallback)
  } catch {
    return fallback
  }
}

function effectiveStrategy(state, cfg) {
  return state.strategyOverride ?? cfg.strategy
}

function safeCurrentModel(agent) {
  try {
    const current = agent?.model?.current?.()
    if (current !== undefined && typeof current.provider === 'string' && typeof current.model === 'string') {
      return {
        provider: current.provider,
        model: current.model,
        ...(typeof current.reasoningEffort === 'string' && current.reasoningEffort !== ''
          ? { reasoningEffort: current.reasoningEffort }
          : {}),
      }
    }
  } catch {
    /* ignore */
  }
  return undefined
}

function safeSelectModel(agent, route) {
  if (agent?.model === undefined || typeof agent.model.select !== 'function') return false
  const payload = {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort !== undefined && route.reasoningEffort !== ''
      ? { reasoningEffort: route.reasoningEffort }
      : {}),
  }
  agent.model.select(payload)
  return true
}

function resolvePlannerRoute(state, cfg, agent, rememberedPlanners) {
  if (state.plannerOverride !== null) return state.plannerOverride
  const current = safeCurrentModel(agent)
  if (cfg.orchestratorModel !== '') {
    const provider = cfg.orchestratorProvider || current?.provider || cfg.executorProvider
    if (provider !== '') {
      return {
        provider,
        model: cfg.orchestratorModel,
        ...(cfg.orchestratorReasoningEffort !== '' ? { reasoningEffort: cfg.orchestratorReasoningEffort } : {}),
      }
    }
  }
  const remembered = agent?.session !== undefined ? rememberedPlanners.get(agent.session) : undefined
  if (remembered !== undefined) return remembered
  if (state.lastPlannerRoute !== null) return state.lastPlannerRoute
  return current
}

function resolveExecutorRoute(state, cfg, fallbackRoute) {
  if (state.executorOverride !== null) return state.executorOverride
  if (cfg.executorModel !== '') {
    const provider = cfg.executorProvider || fallbackRoute?.provider || cfg.orchestratorProvider
    if (provider !== '') {
      return {
        provider,
        model: cfg.executorModel,
        ...(cfg.executorReasoningEffort !== '' ? { reasoningEffort: cfg.executorReasoningEffort } : {}),
      }
    }
  }
  return undefined
}

function sameRouteSelection(a, b) {
  if (a === b) return true
  if (a === null || a === undefined || b === null || b === undefined) return false
  return (
    a.provider === b.provider
    && a.model === b.model
    && (a.reasoningEffort ?? undefined) === (b.reasoningEffort ?? undefined)
  )
}

function formatRoute(route) {
  if (route === null || route === undefined) return ''
  return `${route.provider}/${route.model}${route.reasoningEffort ? ` (${route.reasoningEffort})` : ''}`
}

function formatStatusText(state, cfg, agent, rememberedPlanners) {
  const strategy = effectiveStrategy(state, cfg)
  const planner = resolvePlannerRoute(state, cfg, agent, rememberedPlanners)
  const executor = resolveExecutorRoute(state, cfg, planner ?? safeCurrentModel(agent))
  const current = safeCurrentModel(agent)
  return [
    `Orchestrator mode: ${state.active ? 'ON' : 'OFF'}`,
    `Phase: ${state.phase}`,
    `Strategy: ${strategy}${state.strategyOverride ? ' (session override)' : ''}`,
    `Orchestrator Model (Planner): ${formatRoute(planner) || '(inherit current model)'}${state.plannerOverride ? ' (session override)' : ''}`,
    `Executor Model: ${formatRoute(executor) || '(not configured)'}${state.executorOverride ? ' (session override)' : ''}`,
    `Active model right now: ${formatRoute(current) || '(unknown)'}`,
    `Handoffs: ${state.handoffsThisTurn} / ${cfg.maxHandoffsPerTurn} this turn (${state.totalHandoffs} total)`,
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Dynamic phase system prompt
// ---------------------------------------------------------------------------

function buildPhasePrompt(state, cfg, agent, rememberedPlanners) {
  const strategy = effectiveStrategy(state, cfg)
  const planner = resolvePlannerRoute(state, cfg, agent, rememberedPlanners)
  const executor = resolveExecutorRoute(state, cfg, planner ?? safeCurrentModel(agent))
  const remaining = Math.max(0, cfg.maxHandoffsPerTurn - state.handoffsThisTurn)
  const plannerLabel = formatRoute(planner) || 'current session model'
  const executorLabel = formatRoute(executor) || 'NOT CONFIGURED'

  if (strategy === 'subagent') {
    return [
      '# Orchestrator Mode Active (Strategy: Subagent Executor)',
      `You are the **Orchestrator Model** (${plannerLabel}). Your **Executor Model** is ${executorLabel}.`,
      '',
      'Role split:',
      '- **Plain questions / short conceptual answers**: Answer directly yourself — do NOT invoke the Executor.',
      '- **Multi-step codebase work (searches, edits, builds, tests)**:',
      '  1. Explore only what is needed to understand constraints, make design decisions, and draft a crisp plan with explicit verification commands and escalation triggers.',
      `  2. Call \`${TOOL_EXECUTE}\` with \`task\` and \`plan\` to delegate searches, edits, builds, and tests to the faster Executor Model.`,
      '  3. If the Executor returns `status: "blocked"`, inspect the reported state, repair the plan, and delegate again (budget remaining this turn: ' + remaining + ').',
      '  4. If the Executor returns `status: "done"`, review the summary, changed files, and verification evidence before delivering your final answer to the user.',
      '- Do NOT fabricate verification results. If the Executor Model is not configured, tell the user to configure it in Settings → Plugins → Orchestrator or run `/orchestrator executor <provider>/<model>`.',
    ].join('\n')
  }

  // Strategy: 'switch' (live in-chat bidirectional model handoff)
  if (state.phase === 'executing') {
    return [
      '# Orchestrator Mode Active — Role: EXECUTOR',
      `You are currently running as the **Executor Model** (${executorLabel}), carrying out the plan handed off by the **Orchestrator Model** (${plannerLabel}).`,
      '',
      'Execution rules:',
      '- Carry out the assigned plan efficiently: run searches, make targeted edits, install/update dependencies as planned, and run the specified build/test/lint checks.',
      '- Do NOT silently change the architecture or expand scope beyond the plan.',
      `- When all planned steps and checks succeed: call \`${TOOL_HANDOFF}\` with \`target: "orchestrator"\`, \`status: "done"\`, a concise \`task_summary\`, and concrete \`verification\` outputs so the Orchestrator can review and reply to the user.`,
      `- If you hit friction (failing tests you cannot cleanly resolve within the plan, unexpected repo state, missing assumptions, or architectural ambiguity): STOP thrashing and call \`${TOOL_HANDOFF}\` with \`target: "orchestrator"\`, \`status: "blocked"\`, \`task_summary\`, and exact \`blocker\` details so the Orchestrator can inspect and repair the plan.`,
      `- Remaining handoffs this turn: ${remaining}. If remaining is 0, report your exact state clearly to the user.`,
    ].join('\n')
  }

  if (state.phase === 'reviewing') {
    return [
      '# Orchestrator Mode Active — Role: ORCHESTRATOR (Reviewing)',
      `You are back as the **Orchestrator Model** (${plannerLabel}). The **Executor Model** (${executorLabel}) just reported completion.`,
      '',
      'Review rules:',
      '- Inspect the Executor\'s summary, changed files, and verification results (read key diffs if anything looks risky).',
      '- If the result satisfies the user\'s request and checks pass: deliver a clear, concise final response to the user (no further handoff needed).',
      `- If something is missing or wrong and budget allows (${remaining} handoffs remaining this turn): refine the plan and call \`${TOOL_HANDOFF}\` with \`target: "executor"\` for a targeted follow-up.`,
    ].join('\n')
  }

  // Default active phase: 'planning'
  return [
    '# Orchestrator Mode Active — Role: ORCHESTRATOR (Planning)',
    `You are the **Orchestrator Model** (${plannerLabel}), paired with **Executor Model** (${executorLabel}) in this single conversation.`,
    '',
    'Orchestrator rules:',
    '- **Plain questions / explanations / trivial 1-line answers**: Answer directly yourself — do NOT hand off.',
    '- **Implementation, multi-file edits, debugging, builds, and test loops**:',
    '  1. Do lightweight read-only exploration as needed, resolve ambiguities, make design/architecture decisions, and form a clear step-by-step plan with verification commands and escalation triggers.',
    `  2. Hand off execution to the faster Executor Model by calling \`${TOOL_HANDOFF}\` with \`target: "executor"\`, \`task_summary\`, and \`plan\`. The very next step in this turn will automatically switch to the Executor Model.`,
    '  3. If the Executor escalates back with `status: "blocked"`, inspect the failure, revise the plan, and hand back to the Executor (remaining handoffs this turn: ' + remaining + ').',
    '  4. Once the Executor returns `status: "done"`, review the outcome and give the final answer to the user.',
    executor === undefined
      ? '- Note: Executor Model is not configured yet. If execution work is needed, inform the user to configure Executor Model in Settings → Plugins → Orchestrator or run `/orchestrator executor <provider>/<model>`.'
      : '',
  ].filter(Boolean).join('\n')
}

// ---------------------------------------------------------------------------
// Tool 1: orchestrator_handoff (live in-chat model switching)
// ---------------------------------------------------------------------------

function buildHandoffTool(ctx, initialCfg, readSessionState, updateFallbackState, rememberedPlanners) {
  return {
    name: TOOL_HANDOFF,
    description:
      'Switch control between the Orchestrator Model (planner/reviewer) and the Executor Model (fast search/edit/build/test) inside the current conversation. '
      + 'Only use when Orchestrator mode is active (strategy="switch"). The very next step in this turn automatically runs on the target model.',
    parameters: HANDOFF_PARAMETERS,
    output: {
      schema: HANDOFF_OUTPUT_SCHEMA,
      render(_args, value) {
        const lines = [
          `handoff: ${String(value?.from ?? '?')} → ${String(value?.to ?? '?')} (target: ${String(value?.target ?? '?')}, phase: ${String(value?.phase ?? '?')}, status: ${String(value?.status ?? '?')})`,
          `budget: ${Number(value?.handoffsUsed ?? 0)} used, ${Number(value?.handoffsRemaining ?? 0)} remaining this turn`,
          '',
          String(value?.brief ?? ''),
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall(args) {
      const target = args?.target === 'executor' ? 'Executor' : 'Orchestrator'
      const summary = String(args?.task_summary ?? '').slice(0, 100)
      return {
        card: 'generic',
        title: `Orchestrator → ${target}`,
        kind: 'other',
        rawInput: summary,
      }
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined) throw new Error(`${TOOL_HANDOFF} must be called by an agent`)
      const live = liveConfig(ctx, initialCfg)
      const state = readSessionState(agent.session)
      if (!state.active) {
        throw new Error(`${TOOL_HANDOFF} is only available while Orchestrator mode is active (enable via /orchestrator or the model menu).`)
      }
      const strategy = effectiveStrategy(state, live)
      if (strategy !== 'switch') {
        throw new Error(`${TOOL_HANDOFF} is for strategy="switch"; this session uses strategy="${strategy}". Use ${TOOL_EXECUTE} instead.`)
      }
      if (state.handoffsThisTurn >= live.maxHandoffsPerTurn) {
        throw new Error(
          `Orchestrator handoff limit reached (${live.maxHandoffsPerTurn} per turn). `
          + 'Stop handing off and report current progress or ask the user how to proceed.',
        )
      }

      const target = args?.target === 'executor' || args?.target === 'orchestrator' ? args.target : undefined
      if (target === undefined) throw new Error(`${TOOL_HANDOFF}: target must be "executor" or "orchestrator"`)
      const taskSummary = requireText(args?.task_summary, 'task_summary')
      const current = safeCurrentModel(agent)

      if (target === 'executor') {
        if (current !== undefined && state.phase !== 'executing') {
          rememberedPlanners.set(agent.session, current)
        }
        const planner = resolvePlannerRoute(state, live, agent, rememberedPlanners)
        const executor = resolveExecutorRoute(state, live, planner ?? current)
        if (executor === undefined) {
          throw new Error(
            'Executor Model is not configured. Set it in Settings → Plugins → Orchestrator or run `/orchestrator executor <provider>/<model>`.',
          )
        }
        if (!safeSelectModel(agent, executor)) {
          throw new Error(`${TOOL_HANDOFF}: this agent does not support live model switching; switch strategy to "subagent" instead.`)
        }
        const handoffsUsed = state.handoffsThisTurn + 1
        const handoffsRemaining = Math.max(0, live.maxHandoffsPerTurn - handoffsUsed)
        updateFallbackState(agent.session, (s) => ({
          ...s,
          phase: 'executing',
          handoffsThisTurn: handoffsUsed,
          totalHandoffs: s.totalHandoffs + 1,
          lastStatus: null,
        }))

        const briefParts = [`## Assigned Task\n${taskSummary}`]
        if (optionalText(args?.plan) !== undefined) {
          briefParts.push(`## Plan & Checks\n${args.plan.trim()}`)
        }
        briefParts.push(
          `## Handoff Contract\nYou are now the Executor Model (${formatRoute(executor)}). `
          + `Execute the plan above, run verification checks, then call \`${TOOL_HANDOFF}\` with \`target: "orchestrator"\` and \`status: "done"\` (or \`status: "blocked"\` with details if you hit friction).`,
        )

        return {
          target: 'executor',
          phase: 'executing',
          status: 'handed_off',
          from: formatRoute(current) || '(unknown)',
          to: formatRoute(executor),
          handoffsUsed,
          handoffsRemaining,
          brief: briefParts.join('\n\n'),
        }
      }

      // target === 'orchestrator'
      const status = args?.status === 'blocked' ? 'blocked' : 'done'
      const planner = resolvePlannerRoute(state, live, agent, rememberedPlanners)
      if (planner === undefined) {
        throw new Error('Could not resolve Orchestrator Model route to switch back to. Configure it in Settings → Plugins → Orchestrator.')
      }
      if (!safeSelectModel(agent, planner)) {
        throw new Error(`${TOOL_HANDOFF}: this agent does not support live model switching.`)
      }
      const nextPhase = status === 'blocked' ? 'planning' : 'reviewing'
      const handoffsUsed = state.handoffsThisTurn + 1
      const handoffsRemaining = Math.max(0, live.maxHandoffsPerTurn - handoffsUsed)
      updateFallbackState(agent.session, (s) => ({
        ...s,
        phase: nextPhase,
        handoffsThisTurn: handoffsUsed,
        totalHandoffs: s.totalHandoffs + 1,
        lastStatus: status,
      }))

      const briefParts = [
        `## Executor Report (${status.toUpperCase()})`,
        taskSummary,
      ]
      if (optionalText(args?.verification) !== undefined) {
        briefParts.push(`## Verification\n${args.verification.trim()}`)
      }
      if (optionalText(args?.blocker) !== undefined) {
        briefParts.push(`## Blocker / Friction\n${args.blocker.trim()}`)
      }
      briefParts.push(
        status === 'blocked'
          ? `You are back as the Orchestrator Model (${formatRoute(planner)}). Inspect the blocker, repair the plan, and either hand back to Executor or consult the user.`
          : `You are back as the Orchestrator Model (${formatRoute(planner)}). Review the completed work and verification, then deliver the final response to the user.`,
      )

      return {
        target: 'orchestrator',
        phase: nextPhase,
        status,
        from: formatRoute(current) || '(unknown)',
        to: formatRoute(planner),
        handoffsUsed,
        handoffsRemaining,
        brief: briefParts.join('\n\n'),
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Tool 2: orchestrator_execute (isolated subagent executor)
// ---------------------------------------------------------------------------

function buildExecuteTool(ctx, initialCfg, readSessionState, rememberedPlanners) {
  return {
    name: TOOL_EXECUTE,
    description:
      'Delegate execution work (codebase searches, file edits, builds, tests) to the configured Executor Model in an isolated subagent context, returning structured status ("done" or "blocked"), files changed, and verification results. '
      + 'Only use when Orchestrator mode is active.',
    parameters: EXECUTE_PARAMETERS,
    output: {
      schema: EXECUTE_OUTPUT_SCHEMA,
      render(_args, value) {
        const files = Array.isArray(value?.files_changed) ? value.files_changed : []
        const lines = [
          `status: ${String(value?.status ?? '?')}  (executor: ${String(value?.executor ?? '?')}, ${Number(value?.elapsedMs ?? 0)}ms)`,
          String(value?.summary ?? ''),
        ]
        if (files.length > 0) lines.push('', `files_changed (${files.length}): ${files.join(', ')}`)
        if (typeof value?.verification === 'string' && value.verification !== '') {
          lines.push('', `verification:\n${value.verification}`)
        }
        if (typeof value?.blocker === 'string' && value.blocker !== '') {
          lines.push('', `blocker:\n${value.blocker}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: 'Orchestrator Executor (subagent)',
        kind: 'other',
        rawInput: String(args?.task ?? '').slice(0, 120),
      }
    },
    async execute(args, exec) {
      const startedAt = Date.now()
      const agent = exec?.agent
      if (agent === undefined) throw new Error(`${TOOL_EXECUTE} must be called by an agent`)
      const live = liveConfig(ctx, initialCfg)
      const state = readSessionState(agent.session)
      if (!state.active) {
        throw new Error(`${TOOL_EXECUTE} is only available while Orchestrator mode is active (enable via /orchestrator or the model menu).`)
      }
      if (state.handoffsThisTurn >= live.maxHandoffsPerTurn) {
        throw new Error(`Orchestrator handoff limit reached (${live.maxHandoffsPerTurn} per turn).`)
      }

      const task = requireText(args?.task, 'task')
      const plan = requireText(args?.plan, 'plan')
      const timeoutSeconds = clampInt(args?.timeout_seconds, live.executorTimeoutSeconds, 30, 3600)
      const planner = resolvePlannerRoute(state, live, agent, rememberedPlanners)
      const executor = resolveExecutorRoute(state, live, planner ?? safeCurrentModel(agent))
      if (executor === undefined) {
        throw new Error(
          'Executor Model is not configured. Set it in Settings → Plugins → Orchestrator or run `/orchestrator executor <provider>/<model>`.',
        )
      }

      const subagents = ctx.get('subagents')
      if (subagents === undefined || typeof subagents.startActivation !== 'function') {
        throw new Error(`${TOOL_EXECUTE}: subagents service is unavailable in this host.`)
      }

      const cwd = await resolveCwd(ctx, optionalText(args?.cwd), exec.signal, agent)
      const controller = new AbortController()
      const onAbort = () => controller.abort(abortReason(exec.signal))
      if (exec.signal?.aborted) throw abortReason(exec.signal)
      exec.signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(
        () => controller.abort(new Error(`${TOOL_EXECUTE} timed out after ${timeoutSeconds}s`)),
        timeoutSeconds * 1000,
      )

      const prompt = [
        'You are the Executor Model in an Orchestrator-Executor pair.',
        'Your job is to faithfully carry out the Orchestrator\'s plan: search files, make edits, build, and run tests.',
        'If you hit unexpected repo state, failing checks you cannot resolve cleanly within the plan, or architectural ambiguity, STOP and return status "blocked" with exact error details so the Orchestrator can repair the plan.',
        '',
        '## Goal & Acceptance Criteria',
        task,
        '',
        '## Execution Plan',
        plan,
        '',
        '## Output Contract',
        'Return ONLY a JSON object matching the structured output schema (`status`, `summary`, `files_changed`, `verification`, `blocker`).',
      ].join('\n')

      const agentOptions = {
        provider: executor.provider,
        model: executor.model,
        ...(executor.reasoningEffort !== undefined ? { reasoningEffort: executor.reasoningEffort } : {}),
      }

      let activation
      try {
        activation = await subagents.startActivation({
          provider: 'spawn',
          label: 'orchestrator executor',
          name: `orch-exec-${Date.now().toString(36).slice(-6)}`,
          prompt: [{ type: 'text', text: prompt }],
          parent: agent,
          cwd,
          signal: controller.signal,
          delivery: 'caller',
          outputSchema: EXECUTOR_SUBAGENT_SCHEMA,
          agentOptions,
        })
        const result = await activation.result
        if (result.stopReason !== 'completed') {
          throw new Error(
            `${TOOL_EXECUTE}: executor ${result.stopReason}${result.diagnostic !== undefined ? `: ${result.diagnostic}` : ''}`,
          )
        }
        const structured = result.structured ?? extractJsonFromBlocks(result.output)
        const normalized = normalizeExecutorResult(structured)
        return {
          ...normalized,
          executor: formatRoute(executor),
          elapsedMs: Date.now() - startedAt,
        }
      } finally {
        clearTimeout(timer)
        exec.signal?.removeEventListener('abort', onAbort)
        if (activation !== undefined) {
          try {
            await activation.dispose()
          } catch {
            /* already torn down */
          }
        }
      }
    },
  }
}

function normalizeExecutorResult(value) {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${TOOL_EXECUTE}: executor returned no structured result object`)
  }
  const status = value.status === 'blocked' ? 'blocked' : value.status === 'done' ? 'done' : undefined
  if (status === undefined) {
    throw new Error(`${TOOL_EXECUTE}: executor status must be "done" or "blocked", got ${JSON.stringify(value.status)}`)
  }
  const summary = typeof value.summary === 'string' ? value.summary.trim() : ''
  const files_changed = Array.isArray(value.files_changed)
    ? value.files_changed.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    : []
  const verification = typeof value.verification === 'string' ? value.verification.trim() : ''
  const blocker = typeof value.blocker === 'string' ? value.blocker.trim() : ''
  return { status, summary, files_changed, verification, blocker }
}

// ---------------------------------------------------------------------------
// Skill & shared utility helpers
// ---------------------------------------------------------------------------

function buildSkillRegistration() {
  const raw = readFileSync(SKILL_PATH, 'utf8')
  const { meta, body } = splitFrontmatter(raw)
  return {
    name: 'orchestrator',
    description: typeof meta.description === 'string' && meta.description.trim() !== ''
      ? meta.description.trim()
      : 'Dual-model Orchestrator workflow: top-tier Orchestrator model plans/reviews while a faster Executor model carries out searches, edits, builds, and tests.',
    whenToUse: 'Only when the user explicitly activates /orchestrator.',
    invocation: { modelInvocable: false, userInvocable: true },
    source: 'plugin:orchestrator',
    path: SKILL_PATH,
    resourceBase: { kind: 'directory', path: PLUGIN_ROOT },
    content: body,
  }
}

function splitFrontmatter(raw) {
  const text = String(raw).replace(/^\uFEFF/, '')
  if (!text.startsWith('---')) return { meta: {}, body: text.trim() }
  const end = text.indexOf('\n---', 3)
  if (end === -1) return { meta: {}, body: text.trim() }
  const header = text.slice(3, end)
  const body = text.slice(end + 4).replace(/^\r?\n/, '')
  return { meta: parseSimpleYaml(header), body: body.trim() }
}

function parseSimpleYaml(source) {
  const meta = {}
  let current = null
  let buffer = []
  const flush = () => {
    if (current !== null) meta[current] = buffer.length > 0 ? buffer.join(' ').trim() : ''
    buffer = []
  }
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*#/.test(line) || line.trim() === '') continue
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (match !== null) {
      flush()
      current = match[1]
      const value = match[2].trim()
      buffer = value === '' || value === '>-' || value === '>' || value === '|' ? [] : [value]
      continue
    }
    if (current !== null) buffer.push(line.trim())
  }
  flush()
  return meta
}

async function resolveCwd(ctx, explicitCwd, signal, agent) {
  if (explicitCwd !== undefined) return isAbsolute(explicitCwd) ? explicitCwd : resolve(process.cwd(), explicitCwd)
  const service = ctx.get('workingDirectory')
  if (service !== undefined && typeof service.ensure === 'function' && agent !== undefined) {
    try {
      return await service.ensure(agent, signal)
    } catch {
      return undefined
    }
  }
  return undefined
}

function abortReason(signal) {
  if (signal !== undefined && signal.reason !== undefined && signal.reason !== null) return signal.reason
  return new Error('orchestrator operation aborted')
}

function extractJsonFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return undefined
  const text = blocks
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  for (const candidate of [trimmed, fenced?.[1]?.trim()].filter(Boolean)) {
    try {
      return JSON.parse(candidate)
    } catch {
      /* try next */
    }
  }
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1))
    } catch {
      /* give up */
    }
  }
  return undefined
}

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`orchestrator tool requires a non-empty "${field}" string`)
  }
  return value.trim()
}

function optionalText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function clampInt(value, fallback, min, max) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return clamp(Math.round(numeric), min, max)
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export {
  DEFAULTS,
  PROJECTION_KEY,
  COMMAND_NAME,
  TOOL_HANDOFF,
  TOOL_EXECUTE,
  HANDOFF_PARAMETERS,
  EXECUTE_PARAMETERS,
  orchestratorProjectionDefinition,
  parseOrchestratorCommand,
  normalizeConfig,
  resolvePlannerRoute,
  resolveExecutorRoute,
  buildPhasePrompt,
}
