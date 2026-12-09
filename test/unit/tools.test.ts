import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineTool } from '../../src/tools.js'
import { createWorkerTools } from '../../src/worker-tools.js'
import { parseReportStatus } from '../../src/status.js'
import { isLosslessJson, findLossyPath } from '../lossless.js'

test('defineTool strips undefined from tool results', async () => {
  const tool = defineTool({
    name: 'demo',
    description: 'demo',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return { ok: true, missing: undefined, nested: { deeper: undefined, kept: 1 } }
    },
  })
  const value = await tool.execute({}, {})
  assert.deepEqual(value, { ok: true, nested: { kept: 1 } })
  assert.equal(isLosslessJson(value), true)
})

test('defineTool keeps arrays dense and undefined-free', async () => {
  const tool = defineTool({
    name: 'demo2',
    description: 'demo',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return { items: [{ a: undefined, b: 1 }, undefined] }
    },
  })
  const value = await tool.execute({}, {})
  assert.equal(findLossyPath(value), null)
  assert.deepEqual(value, { items: [{ b: 1 }, null] })
})

test('I-39 butler_report_status 的四个列表字段接受字符串或字符串数组', () => {
  const tools = createWorkerTools({} as any, { id: 'agent-1' })
  const params = tools.reportStatus.parameters

  for (const field of ['done', 'next', 'blockers', 'decisions']) {
    assert.deepEqual(
      params.properties[field].anyOf,
      [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      `${field} 必须同时接受字符串和数组`,
    )
  }
  assert.deepEqual(params.required, ['goal'], '除 goal 外都应是可选')
  assert.equal(params.additionalProperties, false)
  assert.equal(tools.reportStatus.name, 'butler_report_status', '工具名不能改（别的会话在跑）')

  // 说明里要有一条「照抄就能用」的示例，且示例本身必须是合法 JSON
  const description = String(tools.reportStatus.description)
  assert.match(description, /double quotes/, '要写明数组元素必须带双引号')
  const example = description.split('\n').find((line: string) => line.trim().startsWith('{"goal"'))
  assert.ok(example, '说明里必须有示例')
  const parsed = JSON.parse(example!)
  assert.equal(typeof parsed.goal, 'string')
  assert.equal(typeof parsed.done, 'string', '示例优先用字符串形式（最不容易写坏）')
  assert.ok(!JSON.stringify(parsed).includes('undefined'))
})

test('worker 工具声明交付字段，提示中的两种 JSON 示例均能解析', () => {
  const { reportStatus } = createWorkerTools({} as any, { id: 'worker' })
  const { outcome, result, dispatchId } = reportStatus.parameters.properties
  assert.deepEqual(outcome.enum, ['progress', 'delivered'])
  assert.equal(result.type, 'string')
  assert.equal(dispatchId.type, 'string')
  const examples = String(reportStatus.description).split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => parseReportStatus(JSON.parse(line)))
  assert.ok(examples.some(example => example?.outcome === 'progress'))
  assert.ok(examples.some(example => example?.outcome === 'delivered' && example.dispatchId && example.result))
})

test('仅本 worker 能上报，转发时保留原始宿主 callId 和 dispatchId', async t => {
  const agent = { id: 'worker-A' }
  const args = { goal: '交付', dispatchId: 'dsp_A', outcome: 'delivered', result: '核验通过' }
  const noteReport = t.mock.fn(async (_agent: unknown, _args: unknown, _callId: string) => ({ ok: true }))
  const { reportStatus } = createWorkerTools({ noteReport } as any, agent)
  const rejected = await reportStatus.execute(args, { agent: { id: 'worker-B' }, callId: 'wrong-call' })
  assert.equal(rejected.ok, false)
  assert.equal(noteReport.mock.callCount(), 0)
  assert.deepEqual(await reportStatus.execute(args, { agent, callId: 'call-A' }), { ok: true })
  assert.deepEqual(noteReport.mock.calls[0].arguments.slice(0, 3), [agent, args, 'call-A'])
})
