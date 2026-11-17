import { stripUndefined } from './util.js'

export interface ToolDef {
  name: string
  description: string
  parameters: any
  output: {
    schema: any
    render: (args: any, value: any) => any[]
  }
  execute: (args: any, exec: any) => Promise<any>
}

export function textContent(value: any): any[] {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 0)
  return [{ type: 'text', text: text ?? '' }]
}

export function objectOutput(): any {
  return {
    type: 'object',
    additionalProperties: true,
  }
}

export function defineTool(input: {
  name: string
  description: string
  parameters: any
  execute: (args: any, exec: any) => Promise<any>
}): ToolDef {
  return {
    name: input.name,
    description: input.description,
    parameters: input.parameters,
    output: {
      schema: objectOutput(),
      render: (_args, value) => textContent(value),
    },
    // 单点兜底：任何工具都不许把显式 undefined 交给 dsh 的输出校验。
    execute: async (args, exec) => stripUndefined(await input.execute(args, exec)),
  }
}

export const STRING_ARRAY = {
  type: 'array',
  items: { type: 'string' },
} as const

/**
 * 「字符串或字符串数组」（I-39）。
 *
 * 模型的死因是长中文列表里漏引号（`done: 开始排查` → 整个 turn 因 JSON 解析失败挂掉）。
 * 允许直接给一个字符串，等于把「必须写嵌套数组」降成「写一句话」，坏 JSON 的概率显著下降；
 * 同时保留数组形式，老调用不受影响。插件内部统一归一化成数组（`parseReportStatus`）。
 */
export const STRING_OR_ARRAY = {
  anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
} as const
