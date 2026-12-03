import type { Config, WorkerModelTier } from './types.js'

export function parseModelRoute(route: string): { provider: string; model: string } {
  const parts = typeof route === 'string' ? route.trim() : ''
  const slash = parts.indexOf('/')
  if (slash < 1 || slash === parts.length - 1) throw new Error('模型配置需要使用 provider/model 格式')
  return { provider: parts.slice(0, slash), model: parts.slice(slash + 1) }
}

export interface WorkerModel {
  modelTier: WorkerModelTier
  modelRoute: string
}

export function workerModel(config: Config, tier: WorkerModelTier = 'default'): WorkerModel | undefined {
  if (!['default', 'complex', 'vision'].includes(tier)) throw new Error(`未知的 worker 模型档位 ${tier}`)
  const routes = config.workerModels
  if (!Object.keys(routes).length) return undefined
  const route = routes[tier] ?? routes.default
  if (route === undefined) {
    if (tier === 'vision') throw new Error('请设置 workerModels.vision 或支持图片输入的 workerModels.default')
    return undefined
  }
  parseModelRoute(route)
  return { modelTier: tier, modelRoute: route.trim() }
}
