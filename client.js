/* Wrapped in an IIFE: client bundles are classic scripts sharing one global scope, so any top-level
 * const/let here would collide with another bundle and make this script a parse error. */
(function () {
/**
 * dsh-orchestrator —— 浏览器半：
 * 1. 设置页（plugins.row.config + plugins.item）：实时读取宿主模型目录，
 *    可视化选择 Orchestrator Model（规划/决策/审查）与 Executor Model（搜索/编辑/构建/测试），
 *    以及各自的 Reasoning Effort、协同策略与安全上限；目录不可用时自动降级为手动输入。
 * 2. 模型菜单行（conversation.input.model.options）：在对话底部的模型菜单中增加
 *    Orchestrator 行，支持按会话一键启停及为当前对话单独覆盖编排模型。
 * 3. 输入栏状态胶囊（conversation.input.left）：仅在当前会话启用 Orchestrator 模式时显示，
 *    实时展示当前阶段（规划中 / 执行中 / 审查中），点击可快速退出。
 */

const NS = 'orchestrator'
const PLUGIN_NAME = 'dsh-orchestrator'
const ROW_CONFIG_KEY = `${PLUGIN_NAME}#${NS}`

let React = null
let h = null

if (typeof window !== 'undefined') {
  window.__DSH_ORCHESTRATOR_CLIENT__ = {
    loadedAt: new Date().toISOString(),
    registered: [],
    errors: [],
    renders: 0,
  }
}

function noteError(where, error) {
  const marker = typeof window === 'undefined' ? undefined : window.__DSH_ORCHESTRATOR_CLIENT__
  if (marker !== undefined) {
    marker.errors.push(`${where}: ${error instanceof Error ? error.message : String(error)}`)
  }
  throw error
}

// ---------------------------------------------------------------------------
// Theme-aware styling (uses DSH --dsw-alias-* tokens with safe fallbacks)
// ---------------------------------------------------------------------------

const COLORS = {
  label: 'var(--dsw-alias-label-primary, inherit)',
  secondary: 'var(--dsw-alias-label-secondary, inherit)',
  tertiary: 'var(--dsw-alias-label-tertiary, rgba(127, 127, 127, 0.78))',
  fill: 'var(--dsw-alias-bg-layer-3, rgba(127, 127, 127, 0.12))',
  surface: 'var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.06))',
  hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12))',
  border: 'var(--dsw-alias-border-l4, rgba(127, 127, 127, 0.3))',
  accent: 'var(--dsw-alias-state-business-primary, #4f6bd8)',
  accentBg: 'var(--dsw-alias-state-business-tertiary, rgba(79, 107, 216, 0.12))',
  exec: '#2f9e6f',
  execBg: 'rgba(47, 158, 111, 0.14)',
  error: 'var(--dsw-alias-state-error-primary, #d0453c)',
}

const styles = {
  page: { display: 'flex', flexDirection: 'column', gap: '16px', padding: '4px 0 12px' },
  intro: { margin: 0, fontSize: '13px', lineHeight: 1.55, opacity: 0.8 },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    padding: '12px 14px',
    borderRadius: 'var(--dsw-radius-md, 8px)',
    background: COLORS.surface,
    border: `0.5px solid ${COLORS.border}`,
  },
  cardHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
  cardTitle: { margin: 0, fontSize: '13px', fontWeight: 600, color: COLORS.label, display: 'flex', alignItems: 'center', gap: '8px' },
  badgePlanner: {
    fontSize: '11px',
    fontWeight: 600,
    padding: '2px 7px',
    borderRadius: '999px',
    background: COLORS.accentBg,
    color: COLORS.accent,
  },
  badgeExecutor: {
    fontSize: '11px',
    fontWeight: 600,
    padding: '2px 7px',
    borderRadius: '999px',
    background: COLORS.execBg,
    color: COLORS.exec,
  },
  cardDesc: { margin: 0, fontSize: '12px', lineHeight: 1.45, opacity: 0.7 },
  row: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-start' },
  field: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 200px', minWidth: '180px' },
  fieldNarrow: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '0 1 160px', minWidth: '140px' },
  label: { fontSize: '12px', fontWeight: 600, color: COLORS.label },
  control: {
    boxSizing: 'border-box',
    width: '100%',
    height: '34px',
    padding: '0 10px',
    font: 'inherit',
    fontSize: '13px',
    lineHeight: 1.5,
    color: COLORS.label,
    background: COLORS.fill,
    border: `0.5px solid ${COLORS.border}`,
    borderRadius: 'var(--dsw-radius-md, 6px)',
    outlineColor: COLORS.accent,
  },
  option: { background: COLORS.fill, color: COLORS.label },
  help: { margin: 0, fontSize: '12px', lineHeight: 1.45, opacity: 0.65 },
  toggleRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    padding: '4px 0',
  },
  toggleBtn: (checked) => ({
    position: 'relative',
    width: '36px',
    height: '20px',
    borderRadius: '999px',
    border: 'none',
    padding: 0,
    cursor: 'pointer',
    background: checked ? COLORS.accent : COLORS.border,
    transition: 'background 0.15s ease',
    flex: '0 0 auto',
  }),
  toggleKnob: (checked) => ({
    position: 'absolute',
    top: '2px',
    left: checked ? '18px' : '2px',
    width: '16px',
    height: '16px',
    borderRadius: '50%',
    background: '#ffffff',
    transition: 'left 0.15s ease',
  }),
  linkBtn: {
    border: 'none',
    background: 'transparent',
    color: COLORS.accent,
    fontSize: '12px',
    cursor: 'pointer',
    padding: '2px 4px',
  },
  status: { margin: 0, fontSize: '12px', minHeight: '16px', opacity: 0.72 },
  statusError: { margin: 0, fontSize: '12px', minHeight: '16px', color: COLORS.error },
  degraded: { margin: 0, fontSize: '13px', opacity: 0.75 },
  // Model menu row styles (mirrors ModelSelect.module.css .cell)
  menuWrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    marginTop: '4px',
    paddingTop: '4px',
    borderTop: `0.5px solid ${COLORS.border}`,
  },
  menuCell: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    width: '100%',
    minWidth: '100%',
    height: '34px',
    padding: '0 8px',
    border: 'none',
    borderRadius: 'var(--dsw-radius-md, 6px)',
    background: 'transparent',
    color: COLORS.label,
    font: 'inherit',
    fontSize: '13px',
    cursor: 'pointer',
    textAlign: 'left',
  },
  menuCellLabel: { flex: '0 0 auto', whiteSpace: 'nowrap', fontWeight: 500 },
  menuCellValue: {
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    textAlign: 'right',
    fontSize: '12px',
    color: COLORS.tertiary,
  },
  menuPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    padding: '8px',
    borderRadius: 'var(--dsw-radius-md, 6px)',
    background: COLORS.surface,
    border: `0.5px solid ${COLORS.border}`,
  },
  menuActionRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
  menuModelList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    maxHeight: '168px',
    overflowY: 'auto',
    padding: '2px 0',
  },
  menuModelItem: (selected) => ({
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    width: '100%',
    padding: '5px 8px',
    border: 'none',
    borderRadius: 'var(--dsw-radius-sm, 5px)',
    background: selected ? COLORS.accentBg : 'transparent',
    color: selected ? COLORS.accent : COLORS.label,
    font: 'inherit',
    fontSize: '12px',
    fontWeight: selected ? 600 : 400,
    cursor: 'pointer',
    textAlign: 'left',
  }),
  menuPrimaryBtn: (active) => ({
    padding: '5px 10px',
    borderRadius: 'var(--dsw-radius-sm, 6px)',
    border: `0.5px solid ${active ? COLORS.error : COLORS.accent}`,
    background: active ? 'transparent' : COLORS.accent,
    color: active ? COLORS.error : '#ffffff',
    fontSize: '12px',
    fontWeight: 500,
    cursor: 'pointer',
  }),
  // Composer chip styles (mirrors PlanModeControl.module.css .chip)
  chip: (executing) => ({
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    height: '28px',
    padding: '0 9px',
    border: 'none',
    borderRadius: 'var(--dsw-radius-sm, 6px)',
    background: executing ? COLORS.execBg : COLORS.accentBg,
    color: executing ? COLORS.exec : COLORS.accent,
    font: 'inherit',
    fontSize: '12px',
    fontWeight: 500,
    lineHeight: '20px',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  }),
  chipDot: (executing) => ({
    width: '6px',
    height: '6px',
    borderRadius: '50%',
    background: executing ? COLORS.exec : COLORS.accent,
    flex: '0 0 auto',
  }),
}

// ---------------------------------------------------------------------------
// Live model catalog store (shared across Settings + Model Menu)
// ---------------------------------------------------------------------------

function createCatalogStore() {
  let state = { status: 'idle', groups: [], failures: [] }
  let generation = 0
  let remoteSession = null
  const listeners = new Set()

  const emit = () => {
    for (const fn of listeners) {
      try {
        fn()
      } catch {
        /* isolate subscriber */
      }
    }
  }

  const load = async (force) => {
    if (remoteSession === null || typeof remoteSession.modelCatalog !== 'function') return
    if (!force && (state.status === 'loading' || state.status === 'ready')) return
    const gen = ++generation
    state = { ...state, status: 'loading' }
    emit()
    try {
      const response = await remoteSession.modelCatalog()
      if (gen !== generation) return
      if (response && response.ok && response.value) {
        state = {
          status: 'ready',
          groups: Array.isArray(response.value.groups) ? response.value.groups : [],
          failures: Array.isArray(response.value.failures) ? response.value.failures : [],
        }
      } else {
        state = { ...state, status: 'error' }
      }
    } catch {
      if (gen !== generation) return
      state = { ...state, status: 'error' }
    }
    emit()
  }

  return {
    bind(sessionRemote) {
      remoteSession = sessionRemote
      void load(true)
    },
    unbind() {
      remoteSession = null
    },
    refresh() {
      if (remoteSession !== null) void load(true)
    },
    ensureLoaded() {
      if (state.status === 'idle') void load(false)
    },
    getSnapshot() {
      return state
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
}

function flattenCatalog(groups) {
  const list = []
  for (const group of Array.isArray(groups) ? groups : []) {
    const providerId = String(group?.id ?? '')
    const providerName = String(group?.name ?? providerId)
    for (const model of Array.isArray(group?.models) ? group.models : []) {
      const modelId = String(model?.id ?? '')
      if (providerId === '' || modelId === '') continue
      list.push({
        key: `${providerId}/${modelId}`,
        provider: providerId,
        providerName,
        model: modelId,
        modelName: String(model?.name ?? modelId),
        reasoning: model?.reasoning,
      })
    }
  }
  return list
}

function findCatalogEntry(entries, provider, model) {
  if (!provider || !model) return undefined
  return entries.find((item) => item.provider === provider && item.model === model)
}

function routeKey(provider, model) {
  const p = String(provider ?? '').trim()
  const m = String(model ?? '').trim()
  if (p === '' && m === '') return ''
  if (p === '') return m
  return `${p}/${m}`
}

function summarizeConfig(value) {
  if (value === null || typeof value !== 'object') return '双模型编排 Orchestrator'
  const planner = value.orchestratorModel ? value.orchestratorModel : '继承会话模型'
  const executor = value.executorModel ? value.executorModel : '未配置执行模型'
  const strategy = value.strategy === 'subagent' ? 'subagent' : 'switch'
  return `Orchestrator · ${planner} → ${executor} (${strategy})`
}

// ---------------------------------------------------------------------------
// Reusable inputs
// ---------------------------------------------------------------------------

function DraftInput(props) {
  const [draft, setDraft] = React.useState(String(props.value ?? ''))
  const [focused, setFocused] = React.useState(false)
  React.useEffect(() => {
    if (!focused) setDraft(String(props.value ?? ''))
  }, [props.value, focused])
  const commit = () => {
    const raw = draft.trim()
    const current = props.value === undefined || props.value === null ? '' : String(props.value)
    if (raw === current) return
    if (props.kind === 'number') {
      if (raw === '') {
        props.onCommit(undefined)
        return
      }
      const parsed = Number(raw)
      if (!Number.isFinite(parsed)) return
      props.onCommit(parsed)
      return
    }
    props.onCommit(raw)
  }
  return h('input', {
    type: props.kind === 'number' ? 'number' : 'text',
    min: props.min,
    max: props.max,
    value: draft,
    placeholder: props.placeholder,
    disabled: props.disabled,
    style: styles.control,
    'aria-label': props.label,
    onFocus: () => setFocused(true),
    onChange: (event) => setDraft(event.target.value),
    onBlur: () => {
      setFocused(false)
      commit()
    },
    onKeyDown: (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        commit()
      }
      if (event.key === 'Escape') {
        setDraft(String(props.value ?? ''))
        if (typeof event.currentTarget.blur === 'function') event.currentTarget.blur()
      }
    },
  })
}

function SelectInput(props) {
  return h('select', {
    value: String(props.value ?? ''),
    disabled: props.disabled,
    style: styles.control,
    'aria-label': props.label,
    onChange: (event) => props.onCommit(event.target.value),
  }, props.options.map(([value, label]) => h('option', { key: value, value, style: styles.option }, label)))
}

function RoleModelCard(props) {
  const {
    title,
    badge,
    badgeStyle,
    description,
    provider,
    model,
    effort,
    emptyLabel,
    catalogEntries,
    catalogReady,
    disabled,
    onCommitRoute,
    onCommitField,
  } = props

  const [manual, setManual] = React.useState(false)
  const currentKey = routeKey(provider, model)
  const matched = findCatalogEntry(catalogEntries, provider, model)
  const showDropdown = catalogReady && catalogEntries.length > 0 && !manual
  const efforts = Array.isArray(matched?.reasoning?.efforts) ? matched.reasoning.efforts : []

  const modelOptions = [['', emptyLabel]]
  for (const item of catalogEntries) {
    modelOptions.push([item.key, `${item.providerName} · ${item.modelName}`])
  }
  if (currentKey !== '' && matched === undefined && showDropdown) {
    modelOptions.push([currentKey, `${currentKey}（当前已保存）`])
  }

  const effortOptions = [['', '跟随模型默认']]
  for (const item of efforts) {
    effortOptions.push([String(item.id), String(item.name ?? item.id)])
  }
  if (effort && efforts.length > 0 && !efforts.some((e) => String(e.id) === String(effort))) {
    effortOptions.push([String(effort), `${effort}（当前已保存）`])
  }

  return h('div', { style: styles.card },
    h('div', { style: styles.cardHeader },
      h('h4', { style: styles.cardTitle },
        title,
        h('span', { style: badgeStyle }, badge),
      ),
      catalogReady && catalogEntries.length > 0
        ? h('button', {
          type: 'button',
          style: styles.linkBtn,
          onClick: () => setManual((prev) => !prev),
        }, manual ? '切换为模型列表' : '手动填写')
        : null,
    ),
    h('p', { style: styles.cardDesc }, description),
    showDropdown
      ? h('div', { style: styles.row },
        h('div', { style: styles.field },
          h('label', { style: styles.label }, '模型 Model'),
          h(SelectInput, {
            label: `${title} Model`,
            value: currentKey,
            options: modelOptions,
            disabled,
            onCommit: (nextKey) => {
              if (nextKey === '') {
                onCommitRoute('', '', '')
                return
              }
              const picked = catalogEntries.find((item) => item.key === nextKey)
              if (picked !== undefined) {
                const defaultEffort = picked.reasoning?.defaultEffort ?? ''
                onCommitRoute(picked.provider, picked.model, defaultEffort)
              }
            },
          }),
        ),
        h('div', { style: styles.fieldNarrow },
          h('label', { style: styles.label }, '推理强度 Effort'),
          efforts.length > 0
            ? h(SelectInput, {
              label: `${title} Reasoning Effort`,
              value: effort ?? '',
              options: effortOptions,
              disabled,
              onCommit: (nextEffort) => onCommitField('effort', nextEffort),
            })
            : h(DraftInput, {
              label: `${title} Reasoning Effort`,
              kind: 'text',
              value: effort ?? '',
              placeholder: '留空 = 默认',
              disabled,
              onCommit: (nextEffort) => onCommitField('effort', nextEffort),
            }),
        ),
      )
      : h('div', { style: styles.row },
        h('div', { style: styles.fieldNarrow },
          h('label', { style: styles.label }, '供应商 Provider'),
          h(DraftInput, {
            label: `${title} Provider`,
            kind: 'text',
            value: provider ?? '',
            placeholder: '例如 deepseek-official',
            disabled,
            onCommit: (next) => onCommitField('provider', next),
          }),
        ),
        h('div', { style: styles.field },
          h('label', { style: styles.label }, '模型 ID Model'),
          h(DraftInput, {
            label: `${title} Model`,
            kind: 'text',
            value: model ?? '',
            placeholder: '留空 = 未指定',
            disabled,
            onCommit: (next) => onCommitField('model', next),
          }),
        ),
        h('div', { style: styles.fieldNarrow },
          h('label', { style: styles.label }, '推理强度 Effort'),
          h(DraftInput, {
            label: `${title} Reasoning Effort`,
            kind: 'text',
            value: effort ?? '',
            placeholder: '留空 = 默认',
            disabled,
            onCommit: (next) => onCommitField('effort', next),
          }),
        ),
      ),
  )
}

// ---------------------------------------------------------------------------
// Surface 1: Settings Page (plugins.row.config + plugins.item)
// ---------------------------------------------------------------------------

function readFormSnapshot(controller, pageForm) {
  if (controller !== undefined && typeof controller.getSnapshot === 'function') return controller.getSnapshot()
  return pageForm?.state ?? { status: 'unavailable', value: {} }
}

function ConfigPage(props) {
  const { controller, pageForm, catalogStore, view } = props
  if (controller === undefined && pageForm === undefined) {
    return h('p', { style: styles.degraded }, '配置服务还没有就绪：请在 Settings → Plugins 里确认 dsh-orchestrator 已启用，然后刷新页面。')
  }

  const [snapshot, setSnapshot] = React.useState(() => readFormSnapshot(controller, pageForm))
  React.useEffect(() => {
    if (controller === undefined || typeof controller.getSnapshot !== 'function') return undefined
    setSnapshot(controller.getSnapshot())
    return controller.subscribe(() => setSnapshot(controller.getSnapshot()))
  }, [controller])

  const [catalog, setCatalog] = React.useState(() => catalogStore.getSnapshot())
  React.useEffect(() => {
    catalogStore.ensureLoaded()
    setCatalog(catalogStore.getSnapshot())
    return catalogStore.subscribe(() => setCatalog(catalogStore.getSnapshot()))
  }, [catalogStore])

  const [status, setStatus] = React.useState('')

  if (typeof window !== 'undefined' && window.__DSH_ORCHESTRATOR_CLIENT__ !== undefined) {
    const marker = window.__DSH_ORCHESTRATOR_CLIENT__
    marker.renders = (marker.renders ?? 0) + (view === 'page' ? 1 : 0)
  }

  if (view === 'summary') return h('span', null, summarizeConfig(snapshot?.value))

  const value = snapshot?.value ?? {}
  const ready = snapshot?.status === 'ready'
  const writable = snapshot?.writable === true
  const editable = ready && writable
  const pending = snapshot?.status === 'loading'
    ? '正在读取配置…'
    : snapshot?.status === 'unavailable'
      ? '配置不可用：orchestrator 命名空间尚未暴露给当前客户端。'
      : '当前部署只读，配置表单不可写。'

  const commitPairs = (pairs) => {
    setStatus('保存中…')
    let write
    try {
      const ops = pairs.map(([key, next]) => (
        next === undefined ? { op: 'unset', path: [key] } : { op: 'set', path: [key], value: next }
      ))
      if (controller !== undefined && typeof controller.mutate === 'function') {
        write = controller.mutate(ops, snapshot?.revision)
      } else if (controller !== undefined && typeof controller.set === 'function') {
        write = pairs.reduce(
          (chain, [key, next]) => chain.then(() => (next === undefined ? controller.unset(key) : controller.set(key, next))),
          Promise.resolve(),
        )
      } else if (pageForm !== undefined && typeof pageForm.mutate === 'function') {
        write = pageForm.mutate(ops, snapshot?.revision)
      } else {
        throw new Error('config controller has no write method')
      }
    } catch (error) {
      setStatus(`未保存：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    Promise.resolve(write).then((accepted) => {
      setStatus(accepted === false ? '未保存：宿主拒绝了这次修改。' : '已保存，下一次编排/交接立即生效。')
    }, (error) => {
      setStatus(`未保存：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  const commitOne = (key, next) => commitPairs([[key, next]])
  const catalogEntries = flattenCatalog(catalog.groups)
  const catalogReady = catalog.status === 'ready'
  const failed = status.startsWith('未保存')
  const returnToPlanner = value.returnToPlannerOnNewTurn !== false

  return h('div', { style: styles.page },
    h('p', { style: styles.intro },
      '选择 Orchestrator 使用的模型组合：更强、更聪明的编排模型搭配更快、更省的执行模型，以更少 Token 获得高质量结果。'
      + '你也可以随时在对话输入框的模型菜单里找到 Orchestrator 行，为单个对话单独启用或指定编排模型。'),
    editable ? null : h('p', { style: styles.degraded }, pending),

    h(RoleModelCard, {
      title: 'Orchestrator Model（编排/规划模型）',
      badge: 'Planner',
      badgeStyle: styles.badgePlanner,
      description: 'Plans the work, makes design decisions, and reviews the result. 建议选择顶级推理模型；留空则继承当前会话所选模型。',
      provider: value.orchestratorProvider ?? '',
      model: value.orchestratorModel ?? '',
      effort: value.orchestratorReasoningEffort ?? '',
      emptyLabel: '继承当前会话模型（默认）',
      catalogEntries,
      catalogReady,
      disabled: !editable,
      onCommitRoute: (p, m, e) => commitPairs([
        ['orchestratorProvider', p],
        ['orchestratorModel', m],
        ['orchestratorReasoningEffort', e],
      ]),
      onCommitField: (part, val) => {
        const key = part === 'provider'
          ? 'orchestratorProvider'
          : part === 'model' ? 'orchestratorModel' : 'orchestratorReasoningEffort'
        commitOne(key, val)
      },
    }),

    h(RoleModelCard, {
      title: 'Executor Model（执行模型）',
      badge: 'Executor',
      badgeStyle: styles.badgeExecutor,
      description: 'Carries out the plan: searches, edits, builds, and tests. 建议选择更快、更便宜的高效执行模型。',
      provider: value.executorProvider ?? '',
      model: value.executorModel ?? '',
      effort: value.executorReasoningEffort ?? '',
      emptyLabel: '请选择执行模型…',
      catalogEntries,
      catalogReady,
      disabled: !editable,
      onCommitRoute: (p, m, e) => commitPairs([
        ['executorProvider', p],
        ['executorModel', m],
        ['executorReasoningEffort', e],
      ]),
      onCommitField: (part, val) => {
        const key = part === 'provider'
          ? 'executorProvider'
          : part === 'model' ? 'executorModel' : 'executorReasoningEffort'
        commitOne(key, val)
      },
    }),

    h('div', { style: styles.card },
      h('h4', { style: styles.cardTitle }, '协同策略与护栏'),
      h('div', { style: styles.row },
        h('div', { style: styles.field },
          h('label', { style: styles.label }, '协同策略 Strategy'),
          h(SelectInput, {
            label: 'Strategy',
            value: value.strategy === 'subagent' ? 'subagent' : 'switch',
            options: [
              ['switch', 'switch — 同对话动态切换模型（Antigravity 原生体验）'],
              ['subagent', 'subagent — 独立子 Agent 执行（隔离日志、省主上下文）'],
            ],
            disabled: !editable,
            onCommit: (next) => commitOne('strategy', next),
          }),
          h('p', { style: styles.help }, 'switch 模式在同一对话内双向切换模型；subagent 模式让执行模型在独立子上下文运行并汇报结构化结果。'),
        ),
        h('div', { style: styles.fieldNarrow },
          h('label', { style: styles.label }, '单轮交接上限'),
          h(DraftInput, {
            label: 'Max handoffs per turn',
            kind: 'number',
            min: 1,
            max: 20,
            value: value.maxHandoffsPerTurn ?? 6,
            disabled: !editable,
            onCommit: (next) => commitOne('maxHandoffsPerTurn', next),
          }),
          h('p', { style: styles.help }, '防止两模型乒乓死循环（1–20）。'),
        ),
        h('div', { style: styles.fieldNarrow },
          h('label', { style: styles.label }, '执行子 Agent 超时（秒）'),
          h(DraftInput, {
            label: 'Executor timeout seconds',
            kind: 'number',
            min: 30,
            max: 3600,
            value: value.executorTimeoutSeconds ?? 600,
            disabled: !editable,
            onCommit: (next) => commitOne('executorTimeoutSeconds', next),
          }),
          h('p', { style: styles.help }, '仅 subagent 策略生效（30–3600）。'),
        ),
      ),
      h('div', { style: styles.toggleRow },
        h('div', null,
          h('div', { style: styles.label }, '新对话轮次自动切回编排模型'),
          h('p', { style: styles.help }, '开启后，每当新一轮用户消息到来时自动回归 Orchestrator Model，普通问答直接由编排模型处理。'),
        ),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': returnToPlanner,
          'aria-label': '新对话轮次自动切回编排模型',
          disabled: !editable,
          style: styles.toggleBtn(returnToPlanner),
          onClick: () => commitOne('returnToPlannerOnNewTurn', !returnToPlanner),
        }, h('span', { style: styles.toggleKnob(returnToPlanner) })),
      ),
    ),

    h('p', { style: failed ? styles.statusError : styles.status }, status),
  )
}

// ---------------------------------------------------------------------------
// Surface 2: Model Menu `Orchestrator` Row (conversation.input.model.options)
// ---------------------------------------------------------------------------

function OrchestratorModelMenuOption(props) {
  const { useProjection, locked, dismiss, reportFailure, runCommand, catalogStore, configController } = props
  const proj = typeof useProjection === 'function' ? useProjection(NS) : undefined
  const active = proj?.active === true
  const plannerOverride = proj?.plannerOverride ?? null

  const [expanded, setExpanded] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [hovered, setHovered] = React.useState(false)
  const [catalog, setCatalog] = React.useState(() => catalogStore.getSnapshot())
  const [cfgSnap, setCfgSnap] = React.useState(() => readFormSnapshot(configController, undefined))

  React.useEffect(() => {
    catalogStore.ensureLoaded()
    setCatalog(catalogStore.getSnapshot())
    return catalogStore.subscribe(() => setCatalog(catalogStore.getSnapshot()))
  }, [catalogStore])

  React.useEffect(() => {
    if (configController === undefined || typeof configController.getSnapshot !== 'function') return undefined
    setCfgSnap(configController.getSnapshot())
    return configController.subscribe(() => setCfgSnap(configController.getSnapshot()))
  }, [configController])

  const entries = flattenCatalog(catalog.groups)
  const defaultPlanner = cfgSnap?.value?.orchestratorModel || '默认'
  const currentPlannerKey = plannerOverride
    ? routeKey(plannerOverride.provider, plannerOverride.model)
    : ''
  const valueText = active
    ? (plannerOverride ? `已开启 · ${plannerOverride.model}` : `已开启 · ${defaultPlanner}`)
    : '关闭'

  const execute = (cmd, shouldDismiss) => {
    if (locked || busy) return
    setBusy(true)
    Promise.resolve(runCommand(cmd)).then((failure) => {
      setBusy(false)
      if (failure !== null && failure !== undefined) {
        if (typeof reportFailure === 'function') reportFailure(failure)
      } else if (shouldDismiss && typeof dismiss === 'function') {
        dismiss()
      }
    }, (error) => {
      setBusy(false)
      if (typeof reportFailure === 'function') {
        reportFailure(error instanceof Error ? error.message : String(error))
      }
    })
  }

  const plannerOptions = [['', `默认编排模型（${defaultPlanner}）`]]
  for (const item of entries) {
    plannerOptions.push([item.key, `${item.providerName} · ${item.modelName}`])
  }
  if (currentPlannerKey !== '' && !entries.some((e) => e.key === currentPlannerKey)) {
    plannerOptions.push([currentPlannerKey, currentPlannerKey])
  }

  return h('div', { style: styles.menuWrap },
    h('button', {
      type: 'button',
      role: 'menuitem',
      disabled: locked || busy,
      style: { ...styles.menuCell, background: hovered ? COLORS.hover : 'transparent' },
      onMouseEnter: () => setHovered(true),
      onMouseLeave: () => setHovered(false),
      onClick: () => setExpanded((prev) => !prev),
    },
      h('span', { style: styles.menuCellLabel }, 'Orchestrator'),
      h('span', { style: { ...styles.menuCellValue, color: active ? COLORS.accent : COLORS.tertiary } }, valueText),
      h('span', { style: { fontSize: '11px', opacity: 0.7 } }, expanded ? '▾' : '▸'),
    ),
    expanded
      ? h('div', { style: styles.menuPanel },
        h('div', { style: styles.menuActionRow },
          h('span', { style: { fontSize: '12px', opacity: 0.8 } }, active ? '当前对话已启用编排模式' : '双模型规划 + 执行'),
          h('button', {
            type: 'button',
            disabled: locked || busy,
            style: styles.menuPrimaryBtn(active),
            onClick: () => execute(active ? '/orchestrator off' : '/orchestrator on', true),
          }, active ? '关闭' : '开启'),
        ),
        entries.length > 0
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            h('div', { style: { fontSize: '11px', opacity: 0.7 } }, '本对话 Orchestrator Model（点击即切换并开启）'),
            h('div', { style: styles.menuModelList, role: 'listbox', 'aria-label': 'Per-conversation Orchestrator Model' },
              plannerOptions.map(([optKey, optLabel]) => {
                const isSelected = currentPlannerKey === optKey
                return h('button', {
                  key: optKey || '__default__',
                  type: 'button',
                  role: 'option',
                  'aria-selected': isSelected,
                  disabled: locked || busy,
                  style: styles.menuModelItem(isSelected),
                  onClick: () => {
                    if (optKey === '') {
                      execute('/orchestrator planner default', false)
                      return
                    }
                    const picked = entries.find((item) => item.key === optKey)
                    const effortPart = picked?.reasoning?.defaultEffort ? ` ${picked.reasoning.defaultEffort}` : ''
                    execute(`/orchestrator planner ${optKey}${effortPart} --activate`, true)
                  },
                },
                  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, optLabel),
                  isSelected ? h('span', { style: { flex: '0 0 auto', fontSize: '11px' } }, '✓') : null,
                )
              }),
            ),
          )
          : null,
      )
      : null,
  )
}

// ---------------------------------------------------------------------------
// Surface 3: Composer Active Chip (conversation.input.left)
// ---------------------------------------------------------------------------

function OrchestratorChip(props) {
  const { useProjection, locked, runCommand } = props
  const proj = typeof useProjection === 'function' ? useProjection(NS) : undefined
  const [leaving, setLeaving] = React.useState(false)

  if (proj === undefined || proj.active !== true) return null

  const phase = proj.phase || 'planning'
  const executing = phase === 'executing'
  const phaseLabel = phase === 'executing'
    ? '执行中'
    : phase === 'reviewing' ? '审查中' : '规划中'
  const tooltip = `Orchestrator 模式已开启（阶段：${phaseLabel}，本轮交接 ${proj.handoffsThisTurn ?? 0} 次）。点击退出。`

  return h('button', {
    type: 'button',
    style: styles.chip(executing),
    title: tooltip,
    'aria-label': tooltip,
    disabled: locked || leaving,
    onClick: () => {
      setLeaving(true)
      Promise.resolve(runCommand('/orchestrator off')).finally(() => setLeaving(false))
    },
  },
    h('span', { style: styles.chipDot(executing), 'aria-hidden': true }),
    `Orchestrator · ${phaseLabel}`,
    h('span', { style: { opacity: 0.65, fontSize: '11px', marginLeft: '2px' } }, '×'),
  )
}

// ---------------------------------------------------------------------------
// Client module registration
// ---------------------------------------------------------------------------

window.__ModuleLoader__.load({
  id: PLUGIN_NAME,
  factory(require) {
    React = require('react')
    h = React.createElement
    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        try {
          const form = ctx.configForms.get(NS)
          const catalogStore = createCatalogStore()

          // Bind live model catalog whenever remote.session is present.
          ctx.inject(['remote', 'remote.session'], (scoped) => {
            catalogStore.bind(scoped.remote.session)
            scoped.effect(() => () => catalogStore.unbind())
            scoped.effect(() => scoped.remote.$on('llm/adapters-updated', () => catalogStore.refresh()))
            scoped.effect(() => scoped.remote.$on('llm/models-updated', () => catalogStore.refresh()))
            scoped.effect(() => scoped.remote.$on('settings/document-updated', () => catalogStore.refresh()))
            scoped.effect(() => scoped.on('connection/reset', () => catalogStore.refresh()))
          })

          const guard = (where, render) => (ownerProps) => {
            try {
              return render(ownerProps)
            } catch (error) {
              const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
              if (typeof window !== 'undefined' && window.__DSH_ORCHESTRATOR_CLIENT__ !== undefined) {
                window.__DSH_ORCHESTRATOR_CLIENT__.errors.push(`${where}: ${detail}`)
              }
              return h('pre', { style: { color: '#b42318', whiteSpace: 'pre-wrap', fontSize: 12 } },
                `dsh-orchestrator (${where}) 渲染出错：\n${detail}`)
            }
          }

          // 1. Settings surfaces: plugins.row.config + plugins.item
          const ConfigRow = guard('row', (ownerProps) => h(ConfigPage, {
            view: ownerProps?.view === 'summary' ? 'summary' : 'page',
            controller: form,
            pageForm: ownerProps?.form,
            catalogStore,
          }))
          const ConfigItem = guard('item', (ownerProps) => h(ConfigPage, {
            view: ownerProps?.view === 'summary' ? 'summary' : 'page',
            controller: form,
            pageForm: ownerProps?.form,
            catalogStore,
          }))

          ctx.effect(() => ctx.configForms.whileServed([NS], () => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
            name: 'plugins.row.config',
            key: ROW_CONFIG_KEY,
          }, ConfigRow))))

          ctx.effect(() => ctx.configForms.whileServed([NS], () => ctx.slots.inject('plugins.item', () => ctx.slots.register({
            name: 'plugins.item',
            id: NS,
            order: 85,
            label: () => '双模型编排 Orchestrator',
          }, ConfigItem))))

          if (window.__DSH_ORCHESTRATOR_CLIENT__ !== undefined) {
            window.__DSH_ORCHESTRATOR_CLIENT__.registered.push(ROW_CONFIG_KEY, `item:${NS}`)
          }

          // 2 & 3. Session UI surfaces: Model menu row + Composer active chip
          // Note: Cordis requires declaring both 'remote' and 'remote.commands' before reading `scoped.remote.commands`.
          ctx.inject(['remote', 'remote.commands'], (scoped) => {
            const makeCommandRunner = (sessionId) => async (line) => {
              const result = await scoped.remote.commands.execute(sessionId, line, [])
              if (!result || result.ok !== true) {
                const msg = result?.error?.message ?? 'command failed'
                const code = result?.error?.code ? ` (${result.error.code})` : ''
                return `${msg}${code}`
              }
              if (result.value === undefined) {
                return `unknown command: ${line}`
              }
              if (result.value?.result?.kind === 'error') {
                return result.value.result.text || 'command returned error'
              }
              return null
            }

            const MenuRow = guard('model-menu', (ownerProps) => h(OrchestratorModelMenuOption, {
              ...ownerProps,
              catalogStore,
              configController: form,
            }))
            const Chip = guard('composer-chip', (ownerProps) => h(OrchestratorChip, ownerProps))

            scoped.effect(() => scoped.slots.inject('conversation.input.model.options', () => scoped.slots.register({
              name: 'conversation.input.model.options',
              id: PLUGIN_NAME,
              order: 50,
              inject: (sessionId) => ({ runCommand: makeCommandRunner(sessionId) }),
            }, MenuRow)))

            scoped.effect(() => scoped.slots.inject('conversation.input.left', () => scoped.slots.register({
              name: 'conversation.input.left',
              id: PLUGIN_NAME,
              order: 50,
              inject: (sessionId) => ({ runCommand: makeCommandRunner(sessionId) }),
            }, Chip)))

            if (window.__DSH_ORCHESTRATOR_CLIENT__ !== undefined) {
              window.__DSH_ORCHESTRATOR_CLIENT__.registered.push(
                'conversation.input.model.options',
                'conversation.input.left',
              )
            }
          })
        } catch (error) {
          noteError('apply', error)
        }
      },
    }
  },
})

})();
