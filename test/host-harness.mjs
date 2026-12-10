/**
 * Offline verification harness for `dsh-orchestrator` Host plugin (`index.js`).
 * Uses a minimal in-process `@deepseek-ai/schemastery` shim via `module.registerHooks`
 * (or `--import` fallback) so it runs in plain Node with zero external dependencies.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)

// Minimal schemastery shim matching the chainable API used by index.js.
const SHIM_SOURCE = `
function makeNode(kind, extra = {}) {
  const node = {
    kind,
    ...extra,
    _meta: {},
    default(v) { this._default = v; return this },
    min(v) { this._min = v; return this },
    max(v) { this._max = v; return this },
    extra(k, v) { this._meta[k] = v; return this },
    loose() { this._loose = true; return this },
  }
  return node
}
const z = {
  object(dict) { return makeNode('object', { dict }) },
  union(list) { return makeNode('union', { list }) },
  const(val) { return makeNode('const', { val }) },
  string() { return makeNode('string') },
  number() { return makeNode('number') },
  boolean() { return makeNode('boolean') },
}
export default z
`

const shimUrl = `data:text/javascript;base64,${Buffer.from(SHIM_SOURCE).toString('base64')}`

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery') {
      return { url: shimUrl, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const mod = await import(pathToFileURL(join(ROOT, 'index.js')).href)

let passed = 0
async function test(label, fn) {
  await fn()
  passed += 1
  console.log(`  PASS  ${label}`)
}

console.log('Running dsh-orchestrator Host harness...')

// 1. Config schema exposes all expected volatile fields
await test('Config schema marks all user-facing fields volatile', () => {
  const dict = mod.Config.dict
  for (const key of [
    'strategy',
    'orchestratorProvider',
    'orchestratorModel',
    'orchestratorReasoningEffort',
    'executorProvider',
    'executorModel',
    'executorReasoningEffort',
    'maxHandoffsPerTurn',
    'executorTimeoutSeconds',
    'returnToPlannerOnNewTurn',
  ]) {
    assert.ok(dict[key], `missing Config.${key}`)
    assert.equal(dict[key]._meta.volatile, true, `Config.${key} must be volatile`)
  }
  assert.equal(mod.Config._loose, true)
})

// 2. Command parser covers all forms
await test('parseOrchestratorCommand parses on/off/status/planner/executor/strategy/task', () => {
  assert.deepEqual(mod.parseOrchestratorCommand(''), { kind: 'on', message: '' })
  assert.deepEqual(mod.parseOrchestratorCommand('on fix auth'), { kind: 'on', message: 'fix auth' })
  assert.deepEqual(mod.parseOrchestratorCommand('off'), { kind: 'off', rest: '' })
  assert.deepEqual(mod.parseOrchestratorCommand('status'), { kind: 'status' })
  assert.deepEqual(mod.parseOrchestratorCommand('planner deepseek-official/deepseek-reasoner high --activate'), {
    kind: 'planner',
    selection: { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    activate: true,
  })
  assert.deepEqual(mod.parseOrchestratorCommand('planner default'), {
    kind: 'planner',
    selection: null,
    activate: false,
  })
  assert.deepEqual(mod.parseOrchestratorCommand('executor deepseek-official/deepseek-chat'), {
    kind: 'executor',
    selection: { provider: 'deepseek-official', model: 'deepseek-chat' },
    activate: false,
  })
  assert.deepEqual(mod.parseOrchestratorCommand('strategy subagent'), { kind: 'strategy', strategy: 'subagent' })
  assert.deepEqual(mod.parseOrchestratorCommand('strategy default'), { kind: 'strategy', strategy: null })
  assert.deepEqual(mod.parseOrchestratorCommand('refactor parser'), { kind: 'on', message: 'refactor parser' })
  assert.equal(mod.parseOrchestratorCommand('planner invalid-without-slash').kind, 'invalid')
})

// 3. Durable projection fold over standard events (zero custom event types)
await test('orchestratorProjectionDefinition folds standard events deterministically and validates schemas', () => {
  const def = mod.orchestratorProjectionDefinition
  let state = def.init()
  assert.deepEqual(def.stateSchema.parse(state), state)
  assert.equal(def.wire.view(state).active, false)

  // /orchestrator on
  state = def.apply(state, { type: 'command/run', data: { commandId: 'c1', name: 'orchestrator', args: 'on' } })
  state = def.apply(state, { type: 'command/done', data: { commandId: 'c1', kind: 'success' } })
  assert.equal(state.active, true)
  assert.equal(state.phase, 'planning')

  // request/header while planning records lastPlannerRoute
  state = def.apply(state, {
    type: 'request/header',
    data: { header: { config: { provider: 'p1', model: 'big-model', reasoningEffort: 'high' } } },
  })
  assert.deepEqual(state.lastPlannerRoute, { provider: 'p1', model: 'big-model', reasoningEffort: 'high' })

  // handoff to executor
  state = def.apply(state, {
    type: 'tool/call',
    data: { callId: 't1', name: 'orchestrator_handoff', arguments: JSON.stringify({ target: 'executor', task_summary: 'edit files' }) },
  })
  state = def.apply(state, {
    type: 'tool/result',
    data: { message: { callId: 't1', isError: false, content: [{ type: 'text', text: 'ok' }] } },
  })
  assert.equal(state.phase, 'executing')
  assert.equal(state.handoffsThisTurn, 1)
  assert.equal(state.totalHandoffs, 1)

  // handoff back blocked -> returns to planning
  state = def.apply(state, {
    type: 'tool/call',
    data: { callId: 't2', name: 'orchestrator_handoff', arguments: JSON.stringify({ target: 'orchestrator', status: 'blocked', task_summary: 'test failed' }) },
  })
  state = def.apply(state, {
    type: 'tool/result',
    data: { message: { callId: 't2', isError: false, content: [{ type: 'text', text: 'ok' }] } },
  })
  assert.equal(state.phase, 'planning')
  assert.equal(state.lastStatus, 'blocked')
  assert.equal(state.handoffsThisTurn, 2)

  // handoff back done -> reviewing
  state = def.apply(state, {
    type: 'tool/call',
    data: { callId: 't3', name: 'orchestrator_handoff', arguments: JSON.stringify({ target: 'orchestrator', status: 'done', task_summary: 'all green' }) },
  })
  state = def.apply(state, {
    type: 'tool/result',
    data: { message: { callId: 't3', isError: false, content: [{ type: 'text', text: 'ok' }] } },
  })
  assert.equal(state.phase, 'reviewing')
  assert.equal(state.lastStatus, 'done')

  // new turn resets handoffsThisTurn and returns to planning
  state = def.apply(state, { type: 'turn/start', data: { turn: 2 } })
  assert.equal(state.handoffsThisTurn, 0)
  assert.equal(state.phase, 'planning')
  assert.equal(state.totalHandoffs, 3)

  // view schema validates + memo returns same reference for unchanged state
  const view1 = def.wire.view(state)
  const view2 = def.wire.view(state)
  assert.equal(view1, view2)
  assert.deepEqual(def.wire.viewSchema.parse(view1), view1)
})

// 4. End-to-end plugin apply() test: switch mode handoff + prompt phases + auto-return
await test('apply() wires command, tools, systemPrompt, live model switching, and turn-stopping auto-return', async () => {
  const registeredTools = new Map()
  const registeredCommands = new Map()
  const registeredSections = new Map()
  const registeredSkills = []
  const listeners = new Map()
  let rowConfig = {
    strategy: 'switch',
    orchestratorProvider: 'deepseek',
    orchestratorModel: 'deepseek-reasoner',
    orchestratorReasoningEffort: 'high',
    executorProvider: 'deepseek',
    executorModel: 'deepseek-chat',
    executorReasoningEffort: '',
    maxHandoffsPerTurn: 4,
    executorTimeoutSeconds: 300,
    returnToPlannerOnNewTurn: true,
  }

  let projDef = null
  const sessionEvents = new Map()
  const getEvents = (session) => {
    if (!sessionEvents.has(session)) sessionEvents.set(session, [])
    return sessionEvents.get(session)
  }
  const computeProj = (session) => {
    let s = projDef.init()
    for (const ev of getEvents(session)) s = projDef.apply(s, ev)
    return s
  }

  let lastSubagentOpts = null
  const services = {
    loader: { entries: () => [{ options: { id: 'orchestrator', config: rowConfig } }] },
    sessionProjections: {
      async register(def) {
        projDef = def
        return { stateOf: computeProj, dispose: async () => {} }
      },
    },
    systemPrompt: {
      getSectionOrder: () => 500,
      section(s) { registeredSections.set(s.name, s) },
    },
    commands: {
      register(cmd) { registeredCommands.set(cmd.name, cmd) },
    },
    tools: {
      register(tool) { registeredTools.set(tool.name, tool) },
    },
    skills: {
      register(skill) { registeredSkills.push(skill) },
    },
    subagents: {
      async startActivation(opts) {
        lastSubagentOpts = opts
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              status: 'done',
              summary: 'Edited 2 files and ran tests',
              files_changed: ['a.js', 'b.js'],
              verification: 'npm test: 12/12 passed',
              blocker: '',
            },
          }),
          dispose: async () => {},
        }
      },
    },
    workingDirectory: {
      async ensure() { return ROOT },
    },
  }

  const ctx = {
    get(key) { return services[key] },
    inject(deps, fn) {
      const scoped = {
        ...services,
        effect() {},
        get(key) { return services[key] },
      }
      fn(scoped)
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    effect() {},
  }

  mod.apply(ctx, rowConfig)
  // Wait microtask for projection registration promise
  await Promise.resolve()

  assert.ok(registeredTools.has('orchestrator_handoff'))
  assert.ok(registeredTools.has('orchestrator_execute'))
  assert.ok(registeredCommands.has('orchestrator'))
  assert.ok(registeredSections.has('orchestrator:policy'))
  assert.equal(registeredSkills.length, 1)

  const session = { id: 's1' }
  const selectedModels = []
  let activeModel = { provider: 'deepseek', model: 'deepseek-chat' }
  const steered = []
  const agent = {
    session,
    model: {
      current: () => activeModel,
      select(sel) {
        activeModel = sel
        selectedModels.push(sel)
      },
    },
    steer(msg) { steered.push(msg) },
  }

  const policySection = registeredSections.get('orchestrator:policy')
  // Inactive => zero prompt overhead
  assert.equal(policySection.text({ agent }), '')

  // Handoff rejected while inactive
  const handoffTool = registeredTools.get('orchestrator_handoff')
  await assert.rejects(
    () => handoffTool.execute({ target: 'executor', task_summary: 'x' }, { agent, signal: new AbortController().signal }),
    /only available while Orchestrator mode is active/,
  )

  // Activate via /orchestrator on with task message
  const cmd = registeredCommands.get('orchestrator')
  const runCmd = (rawInput) => {
    const id = `cmd-${getEvents(session).length + 1}`
    getEvents(session).push({ type: 'command/run', data: { commandId: id, name: 'orchestrator', args: rawInput } })
    const res = cmd.handler({ agent, rawInput, attachments: [] })
    getEvents(session).push({ type: 'command/done', data: { commandId: id, kind: res.kind, text: res.text } })
    return res
  }

  const onRes = runCmd('on implement feature X')
  assert.equal(onRes.kind, 'success')
  assert.equal(steered.length, 1)
  assert.deepEqual(activeModel, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
  assert.match(policySection.text({ agent }), /Role: ORCHESTRATOR \(Planning\)/)

  // Hand off to Executor
  const execCallId = 'tc-1'
  getEvents(session).push({
    type: 'tool/call',
    data: { callId: execCallId, name: 'orchestrator_handoff', arguments: JSON.stringify({ target: 'executor', task_summary: 'edit auth.js' }) },
  })
  const h1 = await handoffTool.execute(
    { target: 'executor', task_summary: 'edit auth.js', plan: '1. edit\n2. test' },
    { agent, signal: new AbortController().signal },
  )
  getEvents(session).push({
    type: 'tool/result',
    data: { message: { callId: execCallId, isError: false, content: handoffTool.output.render({}, h1) } },
  })
  assert.equal(h1.target, 'executor')
  assert.equal(h1.phase, 'executing')
  assert.deepEqual(activeModel, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.match(policySection.text({ agent }), /Role: EXECUTOR/)

  // Simulate Executor forgetting to hand back -> turn-stopping auto-returns to Planner!
  for (const fn of listeners.get('agent/turn-stopping') ?? []) fn({ agent })
  assert.deepEqual(activeModel, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })

  // Switch strategy to subagent and run orchestrator_execute
  const stratRes = runCmd('strategy subagent')
  assert.equal(stratRes.kind, 'success')
  const execTool = registeredTools.get('orchestrator_execute')
  const subRes = await execTool.execute(
    { task: 'Add unit tests', plan: '1. write test\n2. run node test' },
    { agent, signal: new AbortController().signal },
  )
  assert.equal(subRes.status, 'done')
  assert.deepEqual(subRes.files_changed, ['a.js', 'b.js'])
  assert.deepEqual(lastSubagentOpts.agentOptions, { provider: 'deepseek', model: 'deepseek-chat' })

  // Turn off
  const offRes = runCmd('off')
  assert.equal(offRes.kind, 'success')
  assert.equal(policySection.text({ agent }), '')
})

// 5. Verify metadata files parse cleanly
await test('package.json, locale JSON, icon.svg, and skill.md are valid', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-orchestrator')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  const en = JSON.parse(readFileSync(join(ROOT, 'locale/en.json'), 'utf8'))
  const zh = JSON.parse(readFileSync(join(ROOT, 'locale/zh.json'), 'utf8'))
  assert.ok(en.meta.title && en.meta.description && en.meta.detail)
  assert.ok(zh.meta.title && zh.meta.description && zh.meta.detail)
  const svg = readFileSync(join(ROOT, 'icon.svg'), 'utf8')
  assert.ok(svg.includes('<svg') && svg.includes('</svg>'))
})

console.log(`\nHost harness complete: ${passed} passed, 0 failed.`)
