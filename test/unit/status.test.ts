import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  addFailure,
  applySessionEvent,
  createRuntime,
  deriveHardStatus,
  foldSession,
  parseReportStatus,
  repeatedToolCalls,
} from '../../src/status.js'

function event(type: string, time: number, data: any = {}, seq?: number) {
  return { type, time, data, seq }
}

function toolCall(time: number, callId: string, name: string, args: any, seq?: number) {
  return event('tool/call', time, { callId, name, arguments: JSON.stringify(args) }, seq)
}

function toolResult(
  time: number,
  callId: string,
  text: string,
  options: { isError?: boolean; code?: string; error?: any } = {},
) {
  return event('tool/result', time, {
    message: {
      toolCallId: callId,
      isError: options.isError ?? false,
      content: [{ type: 'text', text }],
    },
    error: options.error ?? (options.code ? { code: options.code } : undefined),
  })
}

test('turn/start records the open turn and activity timestamps', () => {
  const runtime = foldSession('s1', [event('turn/start', 1_000, {}, 7)])
  assert.equal(runtime.openTurnStartSeq, 7)
  assert.equal(runtime.lastActivityAt, 1_000)
  assert.equal(runtime.lastEventAt, 1_000)
  assert.equal(runtime.eventCount, 1)
})

test('turn/end closes the open turn and records completion', () => {
  const runtime = foldSession('s1', [
    event('turn/start', 1_000, {}, 7),
    event('turn/end', 2_000, { reason: { kind: 'completed' } }),
  ])
  assert.equal(runtime.openTurnStartSeq, null)
  assert.deepEqual(runtime.lastTurnEnd, { kind: 'completed', at: 2_000, error: undefined, errorCode: undefined })
})

test('turn/end with an error records an error failure', () => {
  const runtime = foldSession('s1', [
    event('turn/end', 2_000, {
      reason: { kind: 'error', error: { code: 'E_BOOM', message: 'boom' } },
    }),
  ])
  assert.equal(runtime.lastTurnEnd?.kind, 'error')
  assert.equal(runtime.lastTurnEnd?.errorCode, 'E_BOOM')
  const [failure] = runtime.failureRing
  assert.equal(failure.toolName, 'turn')
  assert.equal(failure.subkind, 'error')
  assert.equal(failure.summary, 'boom')
  assert.match(failure.signature, /^turn:[0-9a-f]{16}$/)
})

test('approval/asked adds a pending approval and approval/decided removes it', () => {
  const runtime = foldSession('s1', [
    event('approval/asked', 1_000, { id: 'ap1', toolName: 'bash', callId: 'c1', reason: 'rm' }),
    event('approval/decided', 2_000, { id: 'ap1' }),
  ])
  assert.equal(runtime.approvals.size, 0)
  assert.equal(runtime.lastActivityAt, 2_000)

  const pending = foldSession('s1', [
    event('approval/asked', 1_000, { id: 'ap1', toolName: 'bash', callId: 'c1', reason: 'rm' }),
  ])
  assert.equal(pending.approvals.size, 1)
  assert.equal(pending.approvals.get('ap1')?.toolName, 'bash')
  assert.equal(pending.approvals.get('ap1')?.at, 1_000)
})

test('user/message events only advance activity counters', () => {
  const runtime = foldSession('s1', [
    event('user/message', 5_000, { message: { content: 'hello' } }),
  ])
  assert.equal(runtime.lastActivityAt, 5_000)
  assert.equal(runtime.eventCount, 1)
  assert.equal(runtime.openTurnStartSeq, null)
  assert.equal(runtime.failureRing.length, 0)
})

test('butler_report_status tool calls update the soft status', () => {
  const runtime = foldSession('s1', [
    toolCall(3_000, 'c1', 'butler_report_status', {
      goal: 'ship the feature',
      done: ['step one'],
      next: ['step two'],
      blockers: [],
      decisions: ['use A'],
    }),
  ])
  assert.ok(runtime.softStatus)
  assert.equal(runtime.softStatus!.goal, 'ship the feature')
  assert.deepEqual(runtime.softStatus!.done, ['step one'])
  assert.deepEqual(runtime.softStatus!.next, ['step two'])
  assert.deepEqual(runtime.softStatus!.decisions, ['use A'])
  assert.equal(runtime.softStatus!.reportedAt, 3_000)
  assert.equal(runtime.softStatus!.source, 'tool')
})

test('ask_user_question opens and closes a pending question', () => {
  const questions = [{ header: 'Choose', question: 'A or B?' }]
  const runtime = foldSession('s1', [toolCall(1_000, 'q1', 'ask_user_question', { questions })])
  assert.equal(runtime.questions.size, 1)
  assert.deepEqual(runtime.questions.get('q1')?.questions, questions)

  applySessionEvent(runtime, toolResult(2_000, 'q1', 'A'))
  assert.equal(runtime.questions.size, 0)
})

test('显式交付保留完整结果正文与用户验收步骤，允许 done 为空', () => {
  const result = `接口检查通过；附核验记录\n\n${'明细'.repeat(260)}\n\n[报告](reports/check.md)`
  const soft = parseReportStatus({
    goal: '核对接口', dispatchId: 'dsp_A', outcome: 'delivered', result, next: '用户真机验收',
  }, 123)
  assert.deepEqual(soft, {
    goal: '核对接口', dispatchId: 'dsp_A', outcome: 'delivered', result,
    done: [], next: ['用户真机验收'], decisions: [], blockers: [], source: 'tool', reportedAt: 123,
  })
})

test('相同 done/next 在显式进度和旧报告中保留各自语义', () => {
  const items = { goal: '交审', done: ['已提交计划'], next: [] }
  const legacy = parseReportStatus(items, 1)!
  const progress = parseReportStatus({ ...items, outcome: 'progress', dispatchId: 'dsp_A' }, 1)!
  assert.equal(Object.hasOwn(legacy, 'outcome'), false)
  assert.equal(Object.hasOwn(legacy, 'result'), false)
  assert.deepEqual(progress, { ...legacy, outcome: 'progress', dispatchId: 'dsp_A' })
})

test('不完整或冲突的交付字段不能回退为旧式完工', () => {
  const legacyDone = { goal: '检查接口', done: '已检查', next: [] }
  for (const fields of [
    { outcome: 'delivered', result: '已完成' },
    { outcome: 'delivered', dispatchId: '  ', result: '已完成' },
    { outcome: 'delivered', dispatchId: 123, result: '已完成' },
    { outcome: 'delivered', dispatchId: 'dsp_A' },
    { outcome: 'delivered', dispatchId: 'dsp_A', result: '\n ' },
    { outcome: 'delivered', dispatchId: 'dsp_A', result: ['已完成'] },
    { outcome: 'complete', dispatchId: 'dsp_A', result: '已完成' },
    { outcome: 'progress', result: '已完成' },
    { dispatchId: 'dsp_A', result: '已完成' },
  ]) {
    assert.equal(parseReportStatus({ ...legacyDone, ...fields }), undefined, JSON.stringify(fields))
  }
})

test('回放旧报告恢复状态，尚未核验归属的上报只登记工具调用', () => {
  const report = 'butler_report_status'
  const current = { goal: '当前派发 B', done: ['已阅读文档'], next: ['核对实现'] }
  const runtime = foldSession('worker', [toolCall(1, 'legacy', report, current)])
  for (const args of [
    { goal: '历史派发 A', dispatchId: 'dsp_A', outcome: 'delivered', result: 'A 的结果' },
    { goal: '历史派发 A', dispatchId: 'dsp_A', done: ['A 已完成'] },
    { goal: '历史派发 A', outcome: 'progress', decisions: ['A 的决策'] },
  ]) {
    applySessionEvent(runtime, toolCall(2, 'late-call', report, args))
    assert.deepEqual(runtime.toolCalls.get('late-call')?.args, args)
    assert.deepEqual(runtime.softStatus, parseReportStatus(current, 1))
  }
})

test('write tool calls append to the edit ring', () => {
  const runtime = foldSession('s1', [
    toolCall(1_000, 'w1', 'write', { file_path: '/proj/src/a.ts', content: 'x' }),
    toolCall(2_000, 'w2', 'edit', { path: '/proj/src/a.ts', new_string: 'y' }),
  ])
  assert.deepEqual(
    runtime.editRing.map((entry) => entry.path),
    ['/proj/src/a.ts', '/proj/src/a.ts'],
  )
})

test('failed bash results enter the failure ring with a test subkind when relevant', () => {
  const runtime = foldSession('s1', [
    toolCall(1_000, 'c1', 'bash', { command: 'npm test' }),
    toolResult(2_000, 'c1', 'FAIL src/a.test.ts\n[exit code: 2]'),
  ])
  assert.equal(runtime.failureRing.length, 1)
  const [failure] = runtime.failureRing
  assert.equal(failure.toolName, 'bash')
  assert.equal(failure.subkind, 'test')
  assert.match(failure.summary, /exit 2/)
  assert.match(failure.signature, /^bash:[0-9a-f]{16}:2:[0-9a-f]{16}$/)
})

test('a passing test bash call records success and clears the edit ring', () => {
  const runtime = foldSession('s1', [
    toolCall(1_000, 'w1', 'write', { file_path: '/proj/src/a.ts', content: 'x' }),
    toolCall(2_000, 'c1', 'bash', { command: 'npm test' }),
    toolResult(3_000, 'c1', 'all green [exit code: 0]'),
  ])
  assert.equal(runtime.lastTestSuccessAt, 3_000)
  assert.deepEqual(runtime.editRing, [])
  assert.equal(runtime.failureRing.length, 0)
})

test('errored tool results enter the failure ring', () => {
  const runtime = foldSession('s1', [
    toolCall(1_000, 'r1', 'read', { file_path: '/proj/missing.ts' }),
    toolResult(2_000, 'r1', 'ENOENT: no such file', { isError: true }),
  ])
  assert.equal(runtime.failureRing.length, 1)
  const [failure] = runtime.failureRing
  assert.equal(failure.toolName, 'read')
  assert.equal(failure.subkind, 'error')
  assert.match(failure.signature, /^tool:read:/)
})

test('repeatedToolCalls groups identical unfinished calls and ignores successes', () => {
  const args = { file_path: '/proj/src/a.ts' }
  const runtime = foldSession('s1', [
    toolCall(1_000, 'c1', 'read', args),
    toolCall(2_000, 'c2', 'read', args),
    toolCall(3_000, 'c3', 'read', args),
  ])
  const groups = repeatedToolCalls(runtime, 600_000, 3, 10_000)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].count, 3)
  assert.equal(groups[0].call.callId, 'c3')
  assert.match(groups[0].signature, /^read:[0-9a-f]{16}$/)

  // A successful call is not a loop candidate.
  applySessionEvent(runtime, toolResult(4_000, 'c1', 'ok'))
  assert.equal(repeatedToolCalls(runtime, 600_000, 3, 10_000).length, 0)
  assert.equal(repeatedToolCalls(runtime, 60, 3, 10_000).length, 0)
})

test('addFailure keeps recent failures and prunes entries older than 30 minutes', () => {
  const runtime = createRuntime('s1')
  addFailure(runtime, { signature: 'old', toolName: 'bash', summary: 'old', at: 0 })
  assert.equal(runtime.failureRing.length, 1)
  addFailure(runtime, { signature: 'new', toolName: 'bash', summary: 'new', at: 3_000_000 })
  assert.equal(runtime.failureRing.length, 1)
  assert.equal(runtime.failureRing[0].signature, 'new')
})

test('deriveHardStatus reports waiting, running, interrupted and error states', () => {
  const waiting = createRuntime('s1')
  waiting.approvals.set('a1', { id: 'a1', toolName: 'bash', at: 1 })
  assert.equal(deriveHardStatus(waiting, { available: true, running: true }), 'awaiting_approval')

  const answered = createRuntime('s1')
  answered.questions.set('q1', { callId: 'q1', questions: [], at: 1, state: 'open' })
  assert.equal(deriveHardStatus(answered, { available: true, running: false }), 'awaiting_answer')

  const interrupted = createRuntime('s1')
  interrupted.openTurnStartSeq = 3
  assert.equal(deriveHardStatus(interrupted, { available: false, running: false }), 'interrupted')

  const interruptedEnd = createRuntime('s1')
  interruptedEnd.lastTurnEnd = { kind: 'interrupted', at: 5 }
  assert.equal(deriveHardStatus(interruptedEnd, { available: true, running: false }), 'interrupted')

  const errored = createRuntime('s1')
  errored.lastTurnEnd = { kind: 'error', at: 5, error: 'boom' }
  assert.equal(deriveHardStatus(errored, { available: true, running: false }), 'error')

  assert.equal(deriveHardStatus(createRuntime('s1'), { available: true, running: true }), 'running')
  assert.equal(deriveHardStatus(createRuntime('s1'), { available: true, running: false }), 'idle')
  assert.equal(deriveHardStatus(undefined, { available: true, running: true }), 'running')
  assert.equal(deriveHardStatus(undefined, { available: true, running: false }), 'idle')
})

test('parseReportStatus builds a soft status and rejects empty reports', () => {
  const soft = parseReportStatus(
    {
      goal: 'ship it',
      done: ['a', 1],
      next: ['b'],
      blockers: ['c'],
      decisions: ['d'],
    },
    1_234,
  )
  assert.ok(soft)
  assert.equal(soft!.goal, 'ship it')
  assert.deepEqual(soft!.done, ['a'])
  assert.deepEqual(soft!.next, ['b'])
  assert.deepEqual(soft!.blockers, ['c'])
  assert.deepEqual(soft!.decisions, ['d'])
  assert.equal(soft!.reportedAt, 1_234)
  assert.equal(soft!.source, 'tool')

  assert.equal(parseReportStatus({}, 1), undefined)
  assert.equal(parseReportStatus(null, 1), undefined)
  // 非字符串/非数组的值直接忽略；只有 done 没有 goal 仍算空上报
  assert.deepEqual(parseReportStatus({ goal: 'g', done: 42 }, 1)!.done, [])
  // 只有列表内容、没有 goal 时仍然收下（只是 goal 为空），不整份丢掉
  const noGoal = parseReportStatus({ done: '有内容但没有 goal' }, 1)
  assert.ok(noGoal)
  assert.equal(noGoal!.goal, '')
  assert.deepEqual(noGoal!.done, ['有内容但没有 goal'])

  const capped = parseReportStatus({ done: Array.from({ length: 25 }, (_, i) => `d${i}`) }, 1)
  assert.equal(capped!.done.length, 20)
  const long = parseReportStatus({ goal: 'x'.repeat(2_000) }, 1)
  assert.equal(long!.goal.length, 1_000)
})

test('I-39 parseReportStatus 接受字符串 / 数组 / 混合，并统一归一化成数组', () => {
  // ① 纯字符串：按换行 / 中文分号 / 英文分号拆
  const fromString = parseReportStatus(
    {
      goal: '修复 I-39 入参',
      done: '读完清单\n定位到 parseReportStatus；改 schema',
      next: '1) 加测试\n2) 跑 verify',
      blockers: '等用户拍板，暂不阻塞',
      decisions: '是否顺带改 submit_plan？',
    },
    1,
  )
  assert.ok(fromString)
  assert.deepEqual(fromString!.done, ['读完清单', '定位到 parseReportStatus', '改 schema'])
  assert.deepEqual(fromString!.next, ['加测试', '跑 verify'])
  assert.deepEqual(fromString!.blockers, ['等用户拍板，暂不阻塞'], '中文逗号不能被当成分隔符')
  assert.deepEqual(fromString!.decisions, ['是否顺带改 submit_plan？'])

  // ② 数组形式保持向后兼容
  const fromArray = parseReportStatus({ goal: 'g', done: ['a', 'b'], next: ['c'] }, 1)
  assert.deepEqual(fromArray!.done, ['a', 'b'])
  assert.deepEqual(fromArray!.next, ['c'])
  assert.deepEqual(fromArray!.blockers, [])
  assert.deepEqual(fromArray!.decisions, [])

  // ③ 混合：同一份上报里有的字段字符串、有的数组
  const mixed = parseReportStatus({ goal: 'g', done: 'a；b', next: ['c', 'd'] }, 1)
  assert.deepEqual(mixed!.done, ['a', 'b'])
  assert.deepEqual(mixed!.next, ['c', 'd'])

  // ④ 空 / 缺字段 → 空数组（不报错）
  const bare = parseReportStatus({ goal: 'g' }, 1)
  assert.deepEqual(bare!.done, [])
  assert.deepEqual(bare!.next, [])
  assert.deepEqual(bare!.blockers, [])
  assert.deepEqual(bare!.decisions, [])
  const empties = parseReportStatus(
    { goal: 'g', done: '', next: [], blockers: '   ', decisions: ['', '  '] },
    1,
  )
  assert.deepEqual(empties!.done, [])
  assert.deepEqual(empties!.next, [])
  assert.deepEqual(empties!.blockers, [])
  assert.deepEqual(empties!.decisions, [])

  // ⑤ 中文标点与长文本：按行拆后仍逐条截断到 500 字、最多 20 条，且不切坏中文
  const many = parseReportStatus(
    { goal: 'g', done: Array.from({ length: 25 }, (_, i) => `第 ${i} 项`).join('\n') },
    1,
  )
  assert.equal(many!.done.length, 20)
  const long = parseReportStatus({ goal: 'g', done: '排查：第一，读清单、第二，看日志；' + '啊'.repeat(900) }, 1)
  assert.equal(long!.done.length, 2)
  assert.equal(long!.done[0], '排查：第一，读清单、第二，看日志', '中文标点原样保留')
  assert.equal(long!.done[1]!.length, 500)
  assert.ok(long!.done[1]!.startsWith('啊'), '长中文不能被切坏')
})
