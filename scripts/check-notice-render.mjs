#!/usr/bin/env node
/**
 * 提醒卡片 / 只读面板的渲染自检（不需要浏览器）。
 *
 * `lib/client/index.js` 是纯脚本，React 从平台模块表取。这里给一个最小假 React，
 * 把 `apply()` 注册的组件**真的调用一遍**，序列化成文本后断言：
 * 1. 有按钮的提醒 → 渲染出按钮文案，未处理时可点；
 * 2. 已处理的卡点 → 显示「✓」且不再渲染动作按钮；
 * 3. 面板是 概览/日志/明细，且面板树里没有任何改变状态的按钮文案；
 * 4. 全流程不抛异常。
 */
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'

const here = path.dirname(fileURLToPath(import.meta.url))
const file = path.resolve(here, '../lib/client/index.js')
const source = readFileSync(file, 'utf8')

function createElement(type, props, ...children) {
  const merged = { ...(props ?? {}) }
  merged.children = children.length > 0 ? children : merged.children
  return { type, props: merged }
}

const fakeReact = {
  createElement,
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
  useCallback: (fn) => fn,
  Fragment: 'Fragment',
  Children: { toArray: (value) => (Array.isArray(value) ? value : value == null ? [] : [value]) },
}

const registrations = []
const definitions = []
const style = { setAttribute() {}, textContent: '' }
const document = {
  createElement: () => style,
  head: { appendChild() {}, removeChild() {} },
}
const window = { __ModuleLoader__: { load: (item) => registrations.push(item) } }
const sandbox = {
  window,
  document,
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  EventSource: undefined,
  fetch: async () => ({ ok: true, json: async () => ({}) }),
}
sandbox.globalThis = sandbox
createContext(sandbox)
runInContext(source, sandbox, { filename: file })

assert.equal(registrations.length, 1)
const registration = registrations[0]
const exports = registration.factory((specifier) => {
  if (specifier === 'react') return fakeReact
  throw new Error(`unexpected external module: ${specifier}`)
})
assert.equal(typeof exports.apply, 'function')

const slots = []
const ctx = {
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  slots: {
    inject(name, callback) {
      callback()
      return () => {}
    },
    register(definition, component) {
      slots.push({ definition, component })
      return () => {}
    },
  },
  layout: { selectPanel() {} },
  uiWorkspace: { openSession() {} },
  uiConversation: { events: { register: (definition) => definitions.push(definition) } },
}
exports.apply(ctx)

// ---------------------------------------------------------------- 假数据

const NOW = Date.now()
const openBlocker = {
  id: 'bl_open',
  sessionId: 'session-demo',
  kind: 'approval',
  severity: 'critical',
  status: 'notified',
  summary: 'demo worker 在等审批：bash rm -rf build',
  neededAction: '允许或拒绝 bash',
  evidence: { toolName: 'bash', argsSummary: 'rm -rf build' },
  detectedAt: NOW - 30_000,
  lastSeenAt: NOW - 30_000,
  reminderCount: 1,
}

const openNotice = {
  id: 'notice_open',
  at: NOW - 30_000,
  kind: 'blocker',
  category: 'approval',
  severity: 'critical',
  sessionId: 'session-demo',
  sessionTitle: 'demo worker',
  title: 'demo worker · 等审批',
  detail: 'rm -rf build',
  neededAction: '允许或拒绝 bash',
  blockerId: 'bl_open',
  actions: [
    { verb: 'approve', label: '允许一次', style: 'primary' },
    { verb: 'reject', label: '拒绝', style: 'danger' },
    { verb: 'dismiss', label: '忽略' },
  ],
}

const settledNotice = {
  id: 'notice_settled',
  at: NOW - 300_000,
  kind: 'blocker',
  category: 'plan_review',
  severity: 'warning',
  sessionId: 'session-demo',
  sessionTitle: 'demo worker',
  title: 'demo worker · 计划待审',
  blockerId: 'bl_settled',
  actions: [
    { verb: 'approve', label: '批准', style: 'primary' },
    { verb: 'dismiss', label: '忽略' },
  ],
}

const snapshot = {
  generatedAt: NOW,
  butler: { sessionId: 'session-butler', title: 'SuperAgent 管家', status: 'idle' },
  projects: [{ key: 'cwd_demo', cwd: '/tmp/demo', title: 'demo', mode: 'plan_review' }],
  sessions: [
    {
      sessionId: 'session-demo',
      title: 'demo worker',
      hardStatus: 'awaiting_approval',
      running: false,
      lastActivityAt: NOW - 60_000,
      queuedCount: 0,
      openBlockerKinds: ['approval'],
      openBlockerCount: 1,
      isButler: false,
    },
    {
      sessionId: 'session-butler',
      title: 'SuperAgent 管家',
      hardStatus: 'idle',
      running: false,
      lastActivityAt: NOW - 30_000,
      queuedCount: 0,
      openBlockerKinds: [],
      openBlockerCount: 0,
      isButler: true,
    },
  ],
  blockers: [openBlocker],
  blockerNotices: [openNotice],
  resolvedBlockers: [
    {
      id: 'bl_settled',
      kind: 'plan_review',
      status: 'dismissed',
      sessionId: 'session-demo',
      summary: 'demo worker 提交了计划',
      resolution: '用户忽略',
      resolvedAt: NOW - 100_000,
    },
  ],
  plans: [
    {
      id: 'plan_demo',
      sessionId: 'session-demo',
      dispatchId: 'dsp_demo',
      title: '把测试跑一遍',
      markdown: '# 计划',
      scope: { items: [{ id: 'i1', description: '跑测试', commands: ['npm test'] }] },
      status: 'pending_review',
      submittedAt: NOW - 90_000,
    },
  ],
  dispatches: [
    {
      id: 'dsp_demo',
      text: '演示任务',
      targetSessionId: 'session-demo',
      targetTitle: 'demo worker',
      workspaceKey: 'cwd_demo',
      mode: 'reuse',
      modeAtDispatch: 'plan_review',
      requestId: 'req',
      status: 'accepted',
      reason: '演示',
      relatedSessionIds: [],
      createdAt: NOW - 90_000,
    },
  ],
  approvals: [],
  audit: [
    {
      id: 'audit_1',
      at: NOW - 60_000,
      sessionId: 'session-demo',
      kind: 'blocker',
      action: 'create',
      decision: 'open',
      by: 'system',
      note: '等审批',
    },
  ],
}

const state = { snapshot, error: null, loading: false }
const store = {
  get: () => state,
  subscribe: () => () => {},
  refresh: async () => {},
}
const calls = []
const api = {
  action: async (action, payload) => {
    calls.push({ action, payload })
    return { ok: true }
  },
  getState: async () => snapshot,
}
const nav = { openSession: () => {} }

// ---------------------------------------------------------------- 渲染器

/** 把 createElement 树摊平成文本；遇到组件就直接调用它。 */
function render(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(render).join('')
  if (typeof node !== 'object') return ''
  const { type, props } = node
  if (typeof type === 'function') return render(type(props))
  if (typeof type === 'string') return render(props?.children)
  return ''
}

/** 收集树里所有真正渲染出来的按钮文案（`Button` 组件渲染成 button.sab-btn）。 */
function collectButtons(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out
  if (typeof node === 'string' || typeof node === 'number') return out
  if (Array.isArray(node)) {
    for (const item of node) collectButtons(item, out)
    return out
  }
  if (typeof node !== 'object') return out
  const { type, props } = node
  if (typeof type === 'function') {
    collectButtons(type(props), out)
    return out
  }
  if (type === 'button' && String(props?.className ?? '').includes('sab-btn')) {
    out.push(render(props?.children))
  }
  collectButtons(props?.children, out)
  return out
}

/** 收集按钮元素本身（保留 onClick），用来真的点一下。 */
function collectButtonNodes(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') {
    if (Array.isArray(node)) for (const item of node) collectButtonNodes(item, out)
    return out
  }
  if (Array.isArray(node)) {
    for (const item of node) collectButtonNodes(item, out)
    return out
  }
  const { type, props } = node
  if (typeof type === 'function') {
    collectButtonNodes(type(props), out)
    return out
  }
  if (type === 'button' && String(props?.className ?? '').includes('sab-btn')) {
    out.push({ text: render(props?.children), onClick: props?.onClick })
  }
  collectButtonNodes(props?.children, out)
  return out
}

const bySlot = (name) => {
  const found = slots.filter((item) => item.definition.name === name)
  assert.ok(found.length > 0, `slot ${name} is registered`)
  return found
}
const nodeSlot = bySlot('conversation.chat.node').find(
  (item) => item.definition.key === 'superagent-notice',
)
const panelSlot = bySlot('main')[0]
assert.equal(
  slots.some((item) => item.definition.name === 'conversation.input.dock'),
  false,
  'conversation.input.dock is not registered',
)

// 生产里 `inject` 面给的是插件自己创建的 store；这里换成测试用的假 store，
// 键名和形状与生产一致（store.get() / store.subscribe / store.refresh）。
const props = (extra = {}) => ({ store, api, nav, ...extra })

const workersSlot = bySlot('conversation.session.header.actions').find(item => item.definition.id === 'superagent-workers')
const opened = []
const workerProps = {
  ...workersSlot.definition.inject(),
  store,
  nav: { openSession: id => opened.push(id) },
  sessionId: 'session-butler',
}
assert.equal(workersSlot.component(workerProps), null)
snapshot.activeWorkers = [
  { butlerSessionId: 'session-butler', sessionId: 'session-demo', task: '检查构建' },
  { butlerSessionId: 'session-other', sessionId: 'foreign', task: '另一项任务' },
]
const picker = workersSlot.component(workerProps)
assert.equal(picker.type, 'select')
assert.equal(render(picker), 'Worker · 0/1 运行中demo worker · 等审批 · 检查构建')
snapshot.sessions[0].hardStatus = 'running'
assert.match(render(workersSlot.component(workerProps)), /Worker · 1\/1 运行中/)
snapshot.sessions[0].hardStatus = 'awaiting_approval'
picker.props.onChange({ currentTarget: { value: 'session-demo' } })
assert.deepEqual(opened, ['session-demo'])
assert.equal(workersSlot.component({ ...workerProps, sessionId: 'session-demo' }), null)
snapshot.activeWorkers = []
assert.equal(workersSlot.component(workerProps), null)

const definition = definitions.find((item) => item.kind === 'superagent-notice')
const wakeId = 'superagent-butler:wake:3d654e0a-3284-4579-997d-7404d849d831'
const message = (source) => ({
  type: 'user/message', surfaceOp: 'append', seq: 12, time: NOW,
  data: { id: 'm1', source, content: [{ type: 'text', text: '【管家·自动唤醒】' }] },
})
function project(source, event = message(source)) {
  const match = definition.match(event)
  assert.equal(match?.exclusive, true)
  const start = { event, location: { kind: 'unresolved' } }
  const state = definition.start({}, start)
  return definition.buildViewNode({ id: match.id, key: 'notice/m1', start, state })
}
for (const source of [{ kind: 'user' }, { kind: 'user', rpcId: 'normal-id' }, { kind: 'user-approval' }, { kind: 'subagent-settled' }]) {
  assert.equal(definition.match(message(source)), null, `${source.kind} keeps its host renderer`)
}
const wake = { kind: 'user', rpcId: wakeId }
assert.equal(project(wake), null, 'internal wake has no chat node')
assert.equal(definition.match({ ...message(wake), type: 'assistant/message' }), null)
assert.equal(definition.match({ ...message(wake), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } }), null)
const noticeSource = (notice) => ({ kind: 'superagent-notice', form: 'notice', notice })
const progress = { ...openNotice, kind: 'progress', category: 'dispatch', title: 'demo worker：阶段结束', actions: [] }
const summary = noticeSource({ kind: 'summary', category: 'restart', title: '离线汇总' })
assert.equal(project(noticeSource(progress)), null, 'older progress with no modelOnly flag stays quiet')
assert.equal(project({ ...noticeSource(progress), modelOnly: true }), null)
assert.equal(project(summary), null, 'replayed offline summary has no chat node')
assert.match(render(nodeSlot.component(props({ node: project(noticeSource(openNotice)) }))), /允许一次/)
const result = { ...progress, title: 'demo worker：任务完成' }
assert.match(render(nodeSlot.component(props({ node: project({ ...noticeSource(result), modelOnly: true }) }))), /任务完成/)
const recovered = project({ ...summary, modelOnly: true, dispatchNotices: [progress, result] })
const recoveredText = render(nodeSlot.component(props({ node: recovered })))
assert.match(recoveredText, /任务完成/)
assert.doesNotMatch(recoveredText, /阶段结束|离线汇总/)

const deliveredSource = { kind: 'user', rpcId: 'superagent-butler:result:dsp_example' }
const deliveredEvent = message(deliveredSource)
const resultBody = '第一项验证通过\n' + '已验证。'.repeat(120) + '\n第二项仍待用户验收'
deliveredEvent.data.content[0].text = '【管家·交付结果】\n' + JSON.stringify({
  dispatchId: 'dsp_example', sessionId: 'session-demo', sessionTitle: 'demo worker', result: resultBody,
})
const deliveredRow = render(nodeSlot.component(props({ node: project(deliveredSource, deliveredEvent) })))
assert.match(deliveredRow, /demo worker：交付结果/)
assert.ok(deliveredRow.includes(resultBody), 'the card retains the complete multiline result')
assert.doesNotMatch(deliveredRow, /dispatchId|rpcId/)
assert.equal(definition.match({ ...deliveredEvent, data: { ...deliveredEvent.data, source: { kind: 'user' } } }), null)

// 1) 未处理的提醒：有按钮，能点，点了会打 blocker_action
const openRow = render(
  nodeSlot.component(
    props({ node: { data: { source: { notice: openNotice } } } }),
  ),
)
assert.match(openRow, /demo worker · 等审批/, 'renders the notice title')
assert.match(openRow, /rm -rf build/, 'renders the evidence detail')
assert.match(openRow, /允许一次/, 'renders the approve button')
assert.match(openRow, /拒绝/, 'renders the reject button')
assert.match(openRow, /忽略/, 'renders the dismiss button')
assert.doesNotMatch(openRow, /✓/, 'an open notice shows no settled mark')

// 2) 已处理的提醒：显示 ✓，不再渲染动作按钮
const settledRow = render(
  nodeSlot.component(
    props({ node: { data: { source: { notice: settledNotice } } } }),
  ),
)
assert.match(settledRow, /✓/, 'a settled notice shows the check mark')
assert.match(settledRow, /已忽略/, 'a settled notice explains the resolution')
assert.doesNotMatch(settledRow, /批准/, 'a settled notice renders no action button')

// 3) 面板：概览 / 日志 / 明细，全只读
const panel = render(panelSlot.component(props()))
assert.match(panel, /SuperAgent 管家/)
assert.match(panel, /概览/)
assert.match(panel, /日志/)
assert.match(panel, /明细/)
assert.match(panel, /这里只读/, 'panel states it is read-only')
assert.match(panel, /需要关注/, 'overview prioritizes items requiring attention')
assert.match(panel, /交付健康/, 'overview includes delivery health')
assert.match(panel, /任务态势/, 'overview includes task posture')

const FORBIDDEN = [
  '标记完成',
  '放弃任务',
  '批准',
  '驳回',
  '提修改意见',
  '允许一次',
  '拒绝',
  '改派',
  '发送',
  '切到卡点确认',
  '切到计划审查',
  '转发回答',
]
const panelButtons = collectButtons(panelSlot.component(props()))
const forbidden = panelButtons.filter((label) =>
  FORBIDDEN.some((word) => String(label).includes(word)),
)
assert.deepEqual(
  forbidden,
  [],
  `panel must not render state-changing buttons: ${forbidden.join(', ')}`,
)
assert.ok(
  panelButtons.some((label) => String(label).includes('刷新')),
  'panel still offers the refresh button',
)
assert.ok(
  panelButtons.some((label) => String(label).includes('打开管家会话')),
  'panel still offers the open-butler button',
)

// 4) 渲染阶段不产生任何动作请求
assert.deepEqual(calls, [], 'rendering must not call the action API')

// 5) 真的点一下「允许一次」：必须发出 blocker_action/approve
const rowForClick = nodeSlot.component(
  props({ node: { data: { source: { notice: openNotice } } } }),
)
const approveButton = collectButtonNodes(rowForClick).find((item) =>
  item.text.includes('允许一次'),
)
assert.ok(approveButton?.onClick, 'the approve button exposes a click handler')
approveButton.onClick()
await new Promise((resolve) => setTimeout(resolve, 0))
assert.equal(calls.length, 1, 'clicking sends exactly one action')
assert.equal(calls[0].action, 'blocker_action')
assert.equal(calls[0].payload.blockerId, 'bl_open')
assert.equal(calls[0].payload.action, 'approve')

// 6) 已处理的卡片点不动：没有动作按钮可点
const settledButtons = collectButtonNodes(
  nodeSlot.component(props({ node: { data: { source: { notice: settledNotice } } } })),
)
assert.deepEqual(
  settledButtons.filter((item) => item.text.includes('批准')),
  [],
  'a settled notice has no clickable actions',
)

console.log(
  `notice render ok: ${slots.length} slots, ${definitions.length} definitions, ` +
    `panel buttons ${JSON.stringify(panelButtons)}, one wired action click verified`,
)
