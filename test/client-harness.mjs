/**
 * Offline verification harness for `dsh-orchestrator` Client plugin (`client.js`).
 * Executes `client.js` inside a clean VM sandbox with minimal React + DSH client mocks
 * and verifies all three UI surfaces: Settings page, Model menu row, and Composer chip.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const CLIENT_SRC = readFileSync(join(ROOT, 'client.js'), 'utf8')

// Tiny synchronous React renderer/hook runner for headless tree inspection.
function createMiniReact() {
  let activeHooks = []
  let hookIdx = 0
  const effects = []

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
    },
    useState(init) {
      const hooks = activeHooks
      const idx = hookIdx++
      if (!(idx in hooks)) {
        hooks[idx] = typeof init === 'function' ? init() : init
      }
      const set = (next) => {
        hooks[idx] = typeof next === 'function' ? next(hooks[idx]) : next
      }
      return [hooks[idx], set]
    },
    useEffect(fn) {
      effects.push(fn)
    },
  }

  function renderTree(element, stateBag = new Map(), path = 'root') {
    if (element === null || element === undefined || typeof element !== 'object') return element
    if (typeof element.type === 'function') {
      const prevHooks = activeHooks
      const prevIdx = hookIdx
      if (!stateBag.has(path)) stateBag.set(path, [])
      activeHooks = stateBag.get(path)
      hookIdx = 0
      const out = element.type({ ...element.props, children: element.children })
      activeHooks = prevHooks
      hookIdx = prevIdx
      return renderTree(out, stateBag, `${path}/${element.type.name || 'fn'}`)
    }
    return {
      ...element,
      children: (element.children ?? []).map((child, idx) => renderTree(child, stateBag, `${path}.${idx}`)),
    }
  }

  function findAll(node, pred, acc = []) {
    if (node === null || node === undefined || typeof node !== 'object') return acc
    if (pred(node)) acc.push(node)
    for (const child of node.children ?? []) findAll(child, pred, acc)
    return acc
  }

  function textOf(node) {
    if (node === null || node === undefined) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    return (node.children ?? []).map(textOf).join('')
  }

  return { React, renderTree, findAll, textOf, flushEffects: () => { while (effects.length) effects.shift()() } }
}

console.log('Running dsh-orchestrator Client harness...')

const mini = createMiniReact()
const loadedModules = new Map()
const sandboxWindow = {
  __ModuleLoader__: {
    load(entry) {
      loadedModules.set(entry.id, entry)
    },
  },
}

const context = vm.createContext({
  window: sandboxWindow,
  console,
  Date,
  Promise,
  Set,
  Map,
  Array,
  Object,
  String,
  Number,
  Boolean,
  Error,
})

vm.runInContext(CLIENT_SRC, context, { filename: 'client.js' })

let passed = 0
async function test(label, fn) {
  await fn()
  passed += 1
  console.log(`  PASS  ${label}`)
}

// 1. Module loads inside IIFE with zero globals leaked and registers factory under package name
await test('IIFE loads cleanly and registers lazy factory for dsh-orchestrator', () => {
  assert.ok(loadedModules.has('dsh-orchestrator'))
  assert.ok(sandboxWindow.__DSH_ORCHESTRATOR_CLIENT__)
  assert.equal(sandboxWindow.__DSH_ORCHESTRATOR_CLIENT__.errors.length, 0)
  // Verify top-level constants did not leak onto global
  assert.equal(context.NS, undefined)
  assert.equal(context.PLUGIN_NAME, undefined)
})

// Wire mock DSH client runtime
const factory = loadedModules.get('dsh-orchestrator').factory
const plugin = factory((id) => {
  assert.equal(id, 'react')
  return mini.React
})

const registeredSlots = new Map()
const executedCommands = []
const mutatedOps = []

let formState = {
  status: 'ready',
  writable: true,
  revision: 1,
  value: {
    strategy: 'switch',
    orchestratorProvider: 'deepseek-official',
    orchestratorModel: 'deepseek-reasoner',
    orchestratorReasoningEffort: 'high',
    executorProvider: 'deepseek-official',
    executorModel: 'deepseek-chat',
    executorReasoningEffort: '',
    maxHandoffsPerTurn: 6,
    executorTimeoutSeconds: 600,
    returnToPlannerOnNewTurn: true,
  },
}
const formSubs = new Set()
const formController = {
  getSnapshot: () => formState,
  subscribe: (fn) => { formSubs.add(fn); return () => formSubs.delete(fn) },
  async mutate(ops) {
    mutatedOps.push(ops)
    const nextVal = { ...formState.value }
    for (const op of ops) {
      if (op.op === 'set') nextVal[op.path[0]] = op.value
      if (op.op === 'unset') delete nextVal[op.path[0]]
    }
    formState = { ...formState, revision: formState.revision + 1, value: nextVal }
    for (const fn of formSubs) fn()
    return true
  },
}

const catalogResponse = {
  ok: true,
  value: {
    groups: [
      {
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [
          {
            id: 'deepseek-reasoner',
            name: 'DeepSeek Reasoner',
            reasoning: {
              defaultEffort: 'high',
              efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
            },
          },
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        ],
      },
    ],
    failures: [],
  },
}

function createStrictCtx(declaredInject) {
  const allowed = new Set(declaredInject)
  const base = {
    configForms: {
      get: () => formController,
      whileServed: (_keys, fn) => fn(),
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta, Comp) => {
        registeredSlots.set(meta.key ?? `${meta.name}:${meta.id ?? ''}`, { meta, Comp })
        return () => {}
      },
    },
    remote: {
      session: { modelCatalog: async () => catalogResponse },
      commands: {
        execute: async (sessionId, line) => {
          executedCommands.push({ sessionId, line })
          return { ok: true, value: { result: { kind: 'success' } } }
        },
      },
      $on: () => () => {},
    },
    effect: (fn) => { if (typeof fn === 'function') fn() },
    on: () => () => {},
    inject: (deps, fn) => fn(createStrictCtx([...allowed, ...deps])),
  }
  return new Proxy(base, {
    get(target, prop, receiver) {
      if ((prop === 'remote' || prop === 'slots' || prop === 'configForms') && !allowed.has(prop)) {
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

const mockCtx = createStrictCtx(plugin.inject ?? [])

plugin.apply(mockCtx)
// Let catalog async load settle
await new Promise((r) => setTimeout(r, 10))

// 2. All four slot entries registered
await test('registers Settings row/item, Model menu row, and Composer chip', () => {
  assert.ok(registeredSlots.has('dsh-orchestrator#orchestrator'))
  assert.ok(registeredSlots.has('plugins.item:orchestrator'))
  assert.ok(registeredSlots.has('conversation.input.model.options:dsh-orchestrator'))
  assert.ok(registeredSlots.has('conversation.input.left:dsh-orchestrator'))
})

// 3. Settings page renders summary & live catalog dropdowns and commits route atomically
await test('Settings page renders summary, live model dropdowns, and atomic route commit', async () => {
  const { Comp } = registeredSlots.get('dsh-orchestrator#orchestrator')
  const summaryTree = mini.renderTree(mini.React.createElement(Comp, { view: 'summary' }))
  assert.match(mini.textOf(summaryTree), /deepseek-reasoner → deepseek-chat/)

  const bag = new Map()
  const pageTree = mini.renderTree(mini.React.createElement(Comp, { view: 'page' }), bag)
  const selects = mini.findAll(pageTree, (n) => n.type === 'select')
  // Orchestrator model, Orchestrator effort, Executor model, Strategy = 4 selects
  assert.equal(selects.length, 4)

  // Change Executor Model select to deepseek-official/deepseek-reasoner
  const execSelect = selects[2]
  execSelect.props.onChange({ target: { value: 'deepseek-official/deepseek-reasoner' } })
  await Promise.resolve()
  assert.equal(mutatedOps.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(mutatedOps[0])), [
    { op: 'set', path: ['executorProvider'], value: 'deepseek-official' },
    { op: 'set', path: ['executorModel'], value: 'deepseek-reasoner' },
    { op: 'set', path: ['executorReasoningEffort'], value: 'high' },
  ])
})

// 4. Model menu row toggles Orchestrator and allows per-conversation planner pick
await test('Model menu row toggles Orchestrator mode and overrides per-conversation planner', async () => {
  const { meta, Comp } = registeredSlots.get('conversation.input.model.options:dsh-orchestrator')
  const injected = meta.inject('sess-42')
  let dismissed = false
  const bag = new Map()
  const props = {
    ...injected,
    locked: false,
    dismiss: () => { dismissed = true },
    reportFailure: () => { throw new Error('unexpected failure') },
    useProjection: () => ({ active: false, phase: 'idle', plannerOverride: null }),
  }

  let tree = mini.renderTree(mini.React.createElement(Comp, props), bag)
  const menuBtn = mini.findAll(tree, (n) => n.type === 'button' && n.props.role === 'menuitem')[0]
  assert.ok(menuBtn)
  assert.match(mini.textOf(menuBtn), /Orchestrator.*关闭/)

  // Click to expand inline panel
  menuBtn.props.onClick()
  tree = mini.renderTree(mini.React.createElement(Comp, props), bag)
  const toggleBtn = mini.findAll(tree, (n) => n.type === 'button' && mini.textOf(n) === '开启')[0]
  assert.ok(toggleBtn)
  toggleBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(executedCommands[0], { sessionId: 'sess-42', line: '/orchestrator on' })
  assert.equal(dismissed, true)

  // Pick a per-conversation planner from the blur-safe option button list inside the model menu
  const plannerBtn = mini.findAll(tree, (n) => n.type === 'button' && n.props.role === 'option' && /DeepSeek Reasoner/.test(mini.textOf(n)))[0]
  assert.ok(plannerBtn)
  plannerBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(executedCommands[1], {
    sessionId: 'sess-42',
    line: '/orchestrator planner deepseek-official/deepseek-reasoner high --activate',
  })
})

// 5. Composer chip hidden when inactive, visible with phase when active, exits on click
await test('Composer chip hides when inactive, displays live phase when active, and exits on click', async () => {
  const { meta, Comp } = registeredSlots.get('conversation.input.left:dsh-orchestrator')
  const injected = meta.inject('sess-42')

  const hidden = mini.renderTree(mini.React.createElement(Comp, {
    ...injected,
    locked: false,
    useProjection: () => ({ active: false, phase: 'idle' }),
  }))
  assert.equal(hidden, null)

  const activeTree = mini.renderTree(mini.React.createElement(Comp, {
    ...injected,
    locked: false,
    useProjection: () => ({ active: true, phase: 'executing', handoffsThisTurn: 2 }),
  }))
  assert.match(mini.textOf(activeTree), /Orchestrator · 执行中/)
  activeTree.props.onClick()
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(executedCommands.at(-1).line, '/orchestrator off')
})

console.log(`\nClient harness complete: ${passed} passed, 0 failed.`)
