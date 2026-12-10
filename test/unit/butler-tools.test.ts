import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createButlerTools } from '../../src/butler-tools.js'
import { DSH_CAPABILITIES, READ_ONLY_CAPABILITIES } from '../../src/sources/types.js'
import { isLosslessJson, findLossyPath } from '../lossless.js'

/**
 * 缺陷复现（2026-11-06）：`butler_status` / `butler_dispatch` 的输出里带显式 `undefined`，
 * dsh 0.2.2 的 `snapshotJsonValue` 会判 `value is not lossless JSON`，工具调用整体失败。
 *
 * 触发条件：全量枚举里只要有一条 session 没有软状态（管家自己就没有）、没有 projectKey/mode，
 * 或者候选 session 没有进行中的派发（`openDispatch: undefined`）。
 */

/** 管家自己：没有 softStatus、没有 projectKey/mode —— 正是全量枚举必挂的原因。 */
function sessionWithoutSoftStatus(): any {
  return {
    sessionId: 'session-butler',
    title: 'SuperAgent 管家',
    cwd: '/tmp/ws',
    projectKey: undefined,
    mode: undefined,
    hardStatus: 'idle',
    running: false,
    lastActivityAt: 1_700_000_000_000,
    queuedCount: 0,
    softStatus: undefined,
    openBlockerKinds: [],
    openBlockerCount: 0,
    isButler: true,
  }
}

function healthySession(): any {
  return {
    sessionId: 'session-worker',
    title: 'worker',
    cwd: '/tmp/ws',
    projectKey: 'cwd_demo',
    mode: 'plan_review',
    hardStatus: 'idle',
    running: false,
    lastActivityAt: 1_700_000_000_000,
    queuedCount: 0,
    softStatus: { goal: '改 bug', done: ['定位'], next: ['修复'], blockers: [], decisions: [], reportedAt: 1 },
    openBlockerKinds: [],
    openBlockerCount: 0,
    isButler: false,
  }
}

function stubService(overrides: any = {}): any {
  return {
    isButlerAgentSession: () => true,
    canManageWorker: (butlerSessionId: string, sessionId: string) =>
      butlerSessionId === exec.agent.id && sessionId === 'session-worker',
    snapshot: async () => ({
      generatedAt: 1,
      butler: { sessionId: 'session-butler', title: 'SuperAgent 管家', status: 'idle' },
      projects: [],
      sessions: [sessionWithoutSoftStatus(), healthySession()],
      blockers: [],
      plans: [],
      dispatches: [],
      approvals: [],
      audit: [],
    }),
    ...overrides,
  }
}

const exec: any = { agent: { id: 'session-butler' } }

function tool(service: any, name: string): any {
  const found = createButlerTools(service).find((item: any) => item.name === name)
  assert.ok(found, `${name} must exist`)
  return found
}

test('复现：原始映射形状（带 undefined）本身就不是 lossless JSON', () => {
  const session = sessionWithoutSoftStatus()
  const raw = {
    butler: { sessionId: 'session-butler', title: 'SuperAgent 管家', status: 'idle' },
    sessions: [
      {
        sessionId: session.sessionId,
        title: session.title,
        projectKey: session.projectKey,
        mode: session.mode,
        hardStatus: session.hardStatus,
        running: session.running,
        lastActivityAt: session.lastActivityAt,
        queuedCount: session.queuedCount,
        softStatus: session.softStatus,
        openBlockerKinds: session.openBlockerKinds,
        openBlockerCount: session.openBlockerCount,
        isButler: session.isButler,
      },
    ],
  }
  assert.equal(isLosslessJson(raw), false)
  assert.match(String(findLossyPath(raw)), /projectKey is undefined/)
})

test('butler_status 全量枚举的返回值能过 lossless 校验', async () => {
  const result = await tool(stubService(), 'butler_status').execute({}, exec)
  assert.equal(findLossyPath(result), null)
  assert.equal(isLosslessJson(result), true)
  assert.equal(result.sessions.length, 2)
  // 有值的字段必须原样保留，不能被「清理」掉
  assert.equal(result.sessions[1].softStatus.goal, '改 bug')
  assert.equal(result.sessions[0].isButler, true)
  assert.equal('softStatus' in result.sessions[0], false)
})

test('butler_status 带 includeSoft/includeBlockers 也不产生 undefined', async () => {
  const service = stubService()
  for (const args of [{}, { includeSoft: true }, { includeBlockers: true }, { projectKey: 'cwd_demo' }]) {
    const result = await tool(service, 'butler_status').execute(args, exec)
    assert.equal(findLossyPath(result), null, JSON.stringify(args))
  }
  // includeSoft:false 时字段应当整键消失，而不是变成 undefined
  const without = await tool(service, 'butler_status').execute({ includeSoft: false }, exec)
  assert.equal('softStatus' in without.sessions[1], false)
  assert.equal('openBlockerKinds' in without.sessions[1], true)
})

test('butler_dispatch 候选输出的 undefined 也被清掉', async () => {
  const service = stubService({
    dispatchCandidates: async () => ({
      kind: 'candidates',
      project: { key: 'cwd_demo', cwd: '/tmp/ws', title: 'ws', mode: 'plan_review', createdAt: 1, updatedAt: 1 },
      workspace: '/tmp/ws',
      explicitTargetId: undefined,
      candidates: [
        {
          sessionId: 'session-worker',
          title: 'worker',
          projectKey: 'cwd_demo',
          hardStatus: 'idle',
          lastActivityAt: 1,
          queuedCount: 0,
          softStatus: undefined,
          recentUserMessages: [],
          openDispatch: undefined,
          openBlockerKinds: [],
        },
      ],
    }),
  })
  const result = await tool(service, 'butler_dispatch').execute({ text: '继续改 bug' }, exec)
  assert.equal(findLossyPath(result), null)
  assert.equal(isLosslessJson(result), true)
  assert.equal(result.candidates[0].sessionId, 'session-worker')
  assert.equal('openDispatch' in result.candidates[0], false)
})

test('错误分支返回的普通对象同样没有 undefined', async () => {
  const result = await tool(stubService(), 'butler_dispatch').execute({ text: '   ' }, exec)
  assert.equal(isLosslessJson(result), true)
  assert.deepEqual(result, { error: 'text is required' })
})

// ---------------------------------------------------------------- butler_send 校验

function sessionLite(sessionId: string, source = 'dsh'): any {
  return {
    sessionId,
    source,
    title: `title-${sessionId}`,
    cwd: '/tmp/ws',
    live: true,
    persisted: true,
    blank: false,
    running: false,
    agentAvailable: true,
    updatedAt: 1,
  }
}

function sendService(overrides: any = {}): any {
  const sent: Array<{ sessionId: string; text: string }> = []
  return {
    isButlerAgentSession: () => true,
    canManageWorker: (butlerSessionId: string, sessionId: string) =>
      butlerSessionId === exec.agent.id && ['worker-1', 'claude-1'].includes(sessionId),
    listSessions: async () => [],
    capabilitiesOf: () => DSH_CAPABILITIES,
    async sendToSession(sessionId: string, text: string) {
      sent.push({ sessionId, text })
    },
    sent,
    ...overrides,
  }
}

test('butler_send 不存在的会话：返回 session_not_found，不投递', async () => {
  const service = sendService()
  const badId = 'session-98da5e2e-39fa-4b46-a2cd-36e8664e064e'
  const result = await tool(service, 'butler_send').execute({ sessionId: badId, text: '你好' }, exec)
  assert.deepEqual(result, { ok: false, error: 'session_not_found', sessionId: badId })
  assert.equal(service.sent.length, 0, '校验失败不能投递')
})

test('butler_send 只读来源：返回 target_read_only，不投递', async () => {
  const service = sendService({
    listSessions: async () => [sessionLite('claude-1', 'claude')],
    capabilitiesOf: () => READ_ONLY_CAPABILITIES,
  })
  const result = await tool(service, 'butler_send').execute(
    { sessionId: 'claude-1', text: '你好' },
    exec,
  )
  assert.deepEqual(result, { ok: false, error: 'target_read_only', sessionId: 'claude-1' })
  assert.equal(service.sent.length, 0, '只读来源不能投递')
})

test('butler_send 存在的可写会话照常投递', async () => {
  const service = sendService({
    listSessions: async () => [sessionLite('worker-1')],
    capabilitiesOf: () => DSH_CAPABILITIES,
  })
  const result = await tool(service, 'butler_send').execute(
    { sessionId: 'worker-1', text: '继续' },
    exec,
  )
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(service.sent, [{ sessionId: 'worker-1', text: '继续' }])
})

// ---------------------------------------------------------------- I-18 / I-29

/** 只读来宾来源（claude）的桩：能读内容。 */
function guestService(overrides: any = {}): any {
  const claude = {
    kind: 'claude',
    capabilities: { ...READ_ONLY_CAPABILITIES, readEvents: true, readDigest: true },
    observe: async () => ({
      header: { id: 'c-1', cwd: '/tmp/claude-proj', title: 'Claude 会话' },
      events: [
        { type: 'user/message', time: 1_700_000_000_000, data: { content: '把 util 的 bug 修了' } },
        { type: 'assistant/message', time: 1_700_000_001_000, data: { message: { content: '好的' } } },
      ],
    }),
  }
  return {
    isButlerAgentSession: () => true,
    canManageWorker: (butlerSessionId: string, sessionId: string) =>
      butlerSessionId === exec.agent.id && sessionId === 'c-1',
    listSessions: async () => [sessionLite('c-1', 'claude')],
    sourceKindOf: (id: string) => (id === 'c-1' ? 'claude' : 'dsh'),
    sources: {
      get: (kind: string) => (kind === 'claude' ? claude : undefined),
    },
    source: { observe: async () => undefined }, // dsh 单源：没有这个会话
    ...overrides,
  }
}

test('I-18：只读来源的会话能读到内容，并标明来自哪个来源', async () => {
  const read = tool(guestService(), 'butler_session_read')
  const result = await read.execute({ sessionId: 'c-1', mode: 'digest' }, exec)
  assert.equal(result.error, undefined, '能读就不该报错')
  assert.equal(result.source, 'claude')
  assert.ok(
    (result.messages ?? []).some((item: any) => String(item.text).includes('util')),
    '要真的读到内容，不能是空壳',
  )
})

test('I-18：来源不支持读内容时，错误要和「会话不存在」区分开', async () => {
  const service = guestService()
  // 把能力改成「只能看状态、不提供内容」
  const source = service.sources.get('claude')
  source.capabilities.readEvents = false
  source.capabilities.readDigest = false

  const read = tool(service, 'butler_session_read')
  const unsupported = await read.execute({ sessionId: 'c-1' }, exec)
  assert.equal(unsupported.error, 'source_read_unsupported')
  assert.equal(unsupported.source, 'claude')

  const missing = await read.execute({ sessionId: 'nope-1' }, exec)
  assert.equal(missing.error, 'session_not_found')
  assert.notEqual(missing.error, unsupported.error, '两种情况必须能分开，否则管家无从判断')
})

test('I-29：butler_dispatch 的说明写清 kind 契约与最小示例', () => {
  const dispatch = tool(guestService(), 'butler_dispatch')
  const description = String(dispatch.description)
  assert.match(description, /kind/)
  assert.match(description, /"kind":"new","cwd"/)
  assert.match(description, /"kind":"reuse","sessionId"/)
  // 说明里要点明 sessionId ≠ targetSessionId 这个历史坑
  assert.match(description, /targetSessionId/)
})

test('butler_dispatch 暴露可选模型档位并转发 new 和 reuse 决策', async () => {
  const calls: unknown[][] = []
  const dispatch = tool(stubService({
    dispatchExecute: async (...args: unknown[]) => {
      calls.push(args)
      return { ok: true }
    },
  }), 'butler_dispatch')
  const schema = dispatch.parameters.properties.decision
  assert.equal(schema.properties.modelTier.type, 'string')
  assert.deepEqual(schema.properties.modelTier.enum, ['default', 'complex', 'vision'])
  assert.ok(!schema.required?.includes('modelTier'))

  const decisions = [
    { kind: 'new', cwd: '/tmp/ws', modelTier: 'vision' },
    { kind: 'reuse', sessionId: 'session-worker', modelTier: 'complex' },
    { kind: 'new', cwd: '/tmp/ws' },
  ]
  for (const decision of decisions) {
    await dispatch.execute({ text: '继续任务', decision }, exec)
  }
  assert.deepEqual(calls, decisions.map((decision) => [decision, '继续任务', exec.agent.id, undefined]))
})

test('管家读取工具将实际 caller id 传给 snapshot', async () => {
  const callers = [{ agent: { id: 'butler-a' } }, { agent: { id: 'butler-b' } }]
  for (const caller of callers) {
    for (const name of ['butler_status', 'butler_inbox', 'butler_mode', 'butler_audit']) {
      const calls: unknown[][] = []
      const snapshot = await stubService().snapshot()
      const service = stubService({
        snapshot: async (...args: unknown[]) => {
          calls.push(args)
          return snapshot
        },
      })
      await tool(service, name).execute({}, caller)
      assert.deepEqual(calls, [[caller.agent.id]], name)
    }
  }
})

test('butler_dispatch 候选与执行都传实际 caller id 并保留原参数', async () => {
  const caller = { agent: { id: 'butler-current' } }
  const candidatesCalls: unknown[][] = []
  const executeCalls: unknown[][] = []
  const service = stubService({
    dispatchCandidates: async (...args: unknown[]) => {
      candidatesCalls.push(args)
      return { kind: 'candidates', candidates: [] }
    },
    dispatchExecute: async (...args: unknown[]) => {
      executeCalls.push(args)
      return { ok: true }
    },
  })
  const dispatch = tool(service, 'butler_dispatch')
  await dispatch.execute({ text: '  修复问题  ' }, caller)
  await dispatch.execute({ text: '修复问题', workspaceKey: 'project-a', cwd: '/tmp/ws' }, caller)
  assert.deepEqual(candidatesCalls, [
    ['修复问题', undefined, undefined, caller.agent.id],
    ['修复问题', 'project-a', '/tmp/ws', caller.agent.id],
  ])

  const watchdog = { expectedMinutes: 10, pollMinutes: 2, quiet: true }
  const decisions = [
    { kind: 'new', cwd: '/tmp/ws' },
    { kind: 'reuse', sessionId: 'worker-owned' },
  ]
  for (const decision of decisions) {
    await dispatch.execute({ text: '修复问题', decision, watchdog }, caller)
  }
  assert.deepEqual(executeCalls, decisions.map((decision) => [
    decision, '修复问题', caller.agent.id, watchdog,
  ]))

  const decision = { kind: 'new' }
  for (const route of [
    { cwd: '/tmp/ws' },
    { workspaceKey: 'project-a' },
    { cwd: '/tmp/ws', workspaceKey: 'project-a' },
  ]) {
    executeCalls.length = 0
    await dispatch.execute({ text: '修复问题', decision, watchdog, ...route }, caller)
    assert.deepEqual(executeCalls, [[
      decision, '修复问题', caller.agent.id, watchdog,
      { cwd: route.cwd, workspaceKey: route.workspaceKey },
    ]])
  }
})

test('butler_thread 列表将实际 caller id 传给服务', async () => {
  const caller = { agent: { id: 'butler-current' } }
  const calls: unknown[][] = []
  const service = stubService({
    listThreadsView: (...args: unknown[]) => {
      calls.push(args)
      return { threads: [], count: 0 }
    },
  })
  const result = await tool(service, 'butler_thread').execute({ action: 'list' }, caller)
  assert.deepEqual(calls, [[caller.agent.id]])
  assert.deepEqual(result, { threads: [], count: 0 })
})

test('管家 mutation 传实际 caller id 并返回服务的归属拒绝', async () => {
  const caller = { agent: { id: 'butler-current' } }
  const cases = [
    {
      name: 'butler_reassign',
      method: 'reassign',
      args: { dispatchId: 'dispatch-a', targetSessionId: 'worker-a' },
      expected: ['dispatch-a', 'worker-a', caller.agent.id],
    },
    {
      name: 'butler_dispatch_mark',
      method: 'markDispatch',
      args: { dispatchId: 'dispatch-a', outcome: 'completed', note: '用户确认' },
      expected: ['dispatch-a', 'completed', '用户确认', 'butler-chat', caller.agent.id],
    },
    {
      name: 'butler_dispatch_mark',
      method: 'markDispatch',
      args: { dispatchId: 'dispatch-a', outcome: 'failed' },
      expected: ['dispatch-a', 'failed', undefined, 'butler-chat', caller.agent.id],
    },
    {
      name: 'butler_thread',
      method: 'closeThread',
      args: { action: 'close', threadId: 'thread-a', outcome: 'done' },
      expected: ['thread-a', 'done', 'butler', caller.agent.id],
    },
    {
      name: 'butler_thread',
      method: 'closeThread',
      args: { action: 'close', threadId: 'thread-a', outcome: 'abandoned' },
      expected: ['thread-a', 'abandoned', 'butler', caller.agent.id],
    },
    {
      name: 'butler_mode',
      method: 'setMode',
      args: { projectKey: 'project-unrelated', mode: 'gate_confirm' },
      expected: ['project-unrelated', 'gate_confirm', caller.agent.id],
    },
    ...['approve', 'reject', 'answer', 'dismiss', 'retry'].map((action) => ({
      name: 'butler_resolve',
      method: 'resolveBlocker',
      args: { blockerId: 'blocker-a', action, text: '用户回答' },
      expected: ['blocker-a', action, '用户回答', 'butler-chat', caller.agent.id],
    })),
    {
      name: 'butler_resolve',
      method: 'resolveBlocker',
      args: { blockerId: 'blocker-a', action: 'dismiss' },
      expected: ['blocker-a', 'dismiss', undefined, 'butler-chat', caller.agent.id],
    },
  ]
  for (const item of cases) {
    const calls: unknown[][] = []
    const rejection = {
      ok: false,
      error: item.method === 'setMode' ? 'project_not_owned' : 'worker_not_owned',
    }
    const service = stubService({
      [item.method]: (...args: unknown[]) => {
        calls.push(args)
        return rejection
      },
    })
    const result = await tool(service, item.name).execute(item.args, caller)
    assert.deepEqual(calls, [item.expected], `${item.name} ${JSON.stringify(item.args)}`)
    assert.deepEqual(result, rejection)
  }
})

test('butler_mode 将共享项目和管家自身工作区模式覆盖交给服务处理', async () => {
  const caller = { agent: { id: 'butler-current' } }
  for (const projectKey of ['project-shared', 'project-butler-workspace']) {
    const calls: unknown[][] = []
    const success = { ok: true, message: '已切换当前管家模式' }
    const service = stubService({
      setMode: async (...args: unknown[]) => {
        calls.push(args)
        return success
      },
    })
    const result = await tool(service, 'butler_mode').execute(
      { projectKey, mode: 'gate_confirm' }, caller,
    )
    assert.deepEqual(calls, [[projectKey, 'gate_confirm', caller.agent.id]])
    assert.deepEqual(result, success)
  }
})

for (const sessionId of ['worker-other', 'worker-manual', 'butler-other', 'guest-other']) {
  test(`read/send 拒绝 ${sessionId} 且不访问内容或投递`, async () => {
    const caller = { agent: { id: 'butler-current' } }
    for (const name of ['butler_session_read', 'butler_send']) {
      const calls: unknown[][] = []
      const service = stubService({
        canManageWorker: (...args: unknown[]) => {
          calls.push(['canManageWorker', ...args])
          return false
        },
        listSessions: async () => {
          calls.push(['listSessions'])
          return [sessionLite(sessionId)]
        },
        sourceKindOf: () => assert.fail('越权不能访问来源'),
        capabilitiesOf: () => assert.fail('越权不能读取来源能力'),
        sources: { get: () => assert.fail('越权不能读取来源') },
        source: {
          observe: async () => assert.fail('越权不能 observe'),
          prompt: async () => assert.fail('越权不能 prompt'),
        },
        sendToSession: async () => assert.fail('越权不能投递'),
      })
      const result = await tool(service, name).execute({ sessionId, text: '继续' }, caller)
      assert.deepEqual(result, { ok: false, error: 'worker_not_owned', sessionId })
      assert.deepEqual(calls, [
        ['canManageWorker', caller.agent.id, sessionId],
        ['listSessions'],
      ], name)
    }
  })
}

test('read/send 对未知会话先校验归属且返回 session_not_found', async () => {
  const caller = { agent: { id: 'butler-current' } }
  for (const name of ['butler_session_read', 'butler_send']) {
    const calls: unknown[][] = []
    const service = stubService({
      canManageWorker: (...args: unknown[]) => {
        calls.push(['canManageWorker', ...args])
        return false
      },
      listSessions: async () => {
        calls.push(['listSessions'])
        return []
      },
      sourceKindOf: () => assert.fail('未知会话不能读取来源'),
      capabilitiesOf: () => assert.fail('未知会话不能读取能力'),
      source: {
        observe: async () => assert.fail('未知会话不能 observe'),
        prompt: async () => assert.fail('未知会话不能 prompt'),
      },
      sendToSession: async () => assert.fail('未知会话不能投递'),
    })
    const result = await tool(service, name).execute({ sessionId: 'missing', text: '继续' }, caller)
    assert.deepEqual(result, { ok: false, error: 'session_not_found', sessionId: 'missing' })
    assert.deepEqual(calls, [
      ['canManageWorker', caller.agent.id, 'missing'],
      ['listSessions'],
    ], name)
  }
})

test('read/send 对自己的 worker 使用实际 caller id 校验后正常执行', async () => {
  const caller = { agent: { id: 'butler-current' } }
  const calls: unknown[][] = []
  const observed = {
    session: { title: '自己的 worker', cwd: '/tmp/ws' },
    events: [{ type: 'user/message', time: 1, data: { content: '自己的任务' } }],
  }
  const source = {
    capabilities: DSH_CAPABILITIES,
    observe: async (sessionId: string) => {
      calls.push(['observe', sessionId])
      return observed
    },
    prompt: async (sessionId: string, text: string) => {
      calls.push(['prompt', sessionId, text])
    },
  }
  const service = stubService({
    canManageWorker: (...args: unknown[]) => {
      calls.push(['canManageWorker', ...args])
      return args[0] === caller.agent.id && args[1] === 'worker-owned'
    },
    listSessions: async () => [sessionLite('worker-owned')],
    sourceKindOf: () => 'dsh',
    sources: { get: () => source },
    source,
    capabilitiesOf: () => DSH_CAPABILITIES,
    sendToSession: (sessionId: string, text: string) => source.prompt(sessionId, text),
  })
  const result = await tool(service, 'butler_session_read').execute(
    { sessionId: 'worker-owned' }, caller,
  )
  assert.equal(result.title, '自己的 worker')
  assert.equal(result.messages[0].text, '自己的任务')
  assert.deepEqual(calls, [
    ['canManageWorker', caller.agent.id, 'worker-owned'],
    ['observe', 'worker-owned'],
  ])
  calls.length = 0
  const sent = await tool(service, 'butler_send').execute(
    { sessionId: 'worker-owned', text: '继续' }, caller,
  )
  assert.deepEqual(sent, { ok: true })
  assert.deepEqual(calls, [
    ['canManageWorker', caller.agent.id, 'worker-owned'],
    ['prompt', 'worker-owned', '继续'],
  ])
})
