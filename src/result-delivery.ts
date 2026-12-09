import { resultRequestPrefix, type DshSource } from './source.js'
import type { Store } from './store.js'
import type { AuditEntry, Dispatch } from './types.js'

// The three append-only records are both the delivery journal and its audit trail.
// Only the first record needs the body. A dispatch or worker can change state while it is offline.
type Stage = 'result_queued' | 'result_accepted' | 'result_processed'

interface Result {
  owner: string
  dispatchId: string
  message: string
  stage: Stage
  retryAfter: number
  reconcile: boolean
}

const retryDelayMs = 15_000

function keyOf(owner: string, dispatchId: string): string {
  return JSON.stringify([owner, dispatchId])
}

export class ResultDelivery {
  private readonly pending = new Map<string, Result>()
  private readonly processed = new Set<string>()
  private readonly legacyCompletions = new Set<string>()
  private readonly work = new Map<string, Promise<void>>()
  private readonly sending = new Set<string>()
  private stopped = false

  constructor(
    private readonly store: Store,
    private readonly source: DshSource,
    private readonly liveOwner: (owner: string) => any,
    private readonly flushSession: (session: any) => Promise<void>,
  ) {
    // Fold by stage, independent of wall-clock order and same-millisecond timestamps.
    const accepted = new Set<string>()
    for (const entry of store.listAudit()) {
      if (!entry.toButlerId || !entry.dispatchId || entry.kind !== 'dispatch') continue
      const key = keyOf(entry.toButlerId, entry.dispatchId)
      if (entry.action === 'result_processed') this.processed.add(key)
      if (entry.action === 'result_accepted') accepted.add(key)
      if (entry.action === 'result_queued' && entry.resultMessage) {
        if (entry.decision === 'legacy_completed') this.legacyCompletions.add(key)
        this.pending.set(key, {
          owner: entry.toButlerId, dispatchId: entry.dispatchId,
          message: entry.resultMessage, stage: 'result_queued', retryAfter: 0, reconcile: true,
        })
      }
    }
    for (const key of this.processed) this.pending.delete(key)
    for (const [key, result] of this.pending) {
      if (accepted.has(key)) result.stage = 'result_accepted'
    }
  }

  stop(): void {
    this.stopped = true
  }

  hasResult(owner: string, dispatchId: string): boolean {
    const key = keyOf(owner, dispatchId)
    return this.pending.has(key) || this.processed.has(key)
  }

  isLegacyCompletion(owner: string, dispatchId: string): boolean {
    return this.legacyCompletions.has(keyOf(owner, dispatchId))
  }

  // Enqueue, RPC receipt and user/message may race (the event can precede the RPC return).
  private serialize(key: string, task: () => Promise<void>): Promise<void> {
    const previous = this.work.get(key) ?? Promise.resolve()
    const next = previous.then(task, task).finally(() => {
      if (this.work.get(key) === next) this.work.delete(key)
    })
    this.work.set(key, next)
    return next
  }

  async queue(dispatch: Dispatch, resultText: string, legacyCompletion = false): Promise<void> {
    const owner = dispatch.fromButlerSessionId
    if (!owner || !dispatch.id || !resultText.trim()) throw new Error('交付结果需要原管家、派发 ID 和结果正文')
    if (this.stopped) throw new Error('结果投递服务已关闭')
    // A repeated worker report only needs the durable enqueue, even with an RPC in flight.
    if (this.hasResult(owner, dispatch.id)) return
    const key = keyOf(owner, dispatch.id)
    await this.serialize(key, async () => {
      if (this.stopped) throw new Error('结果投递服务已关闭')
      if (this.processed.has(key) || this.pending.has(key)) return
      const body = {
        dispatchId: dispatch.id,
        sessionId: dispatch.targetSessionId,
        sessionTitle: dispatch.targetTitle || this.store.getSession(dispatch.targetSessionId)?.title || dispatch.targetSessionId,
        result: resultText,
      }
      const result: Result = {
        owner, dispatchId: dispatch.id, message: `【管家·交付结果】\n${JSON.stringify(body)}`,
        stage: 'result_queued', retryAfter: 0, reconcile: false,
      }
      await this.record(result, 'result_queued', '结果已持久化，等待投递给原管家', legacyCompletion ? 'legacy_completed' : 'delivered')
      if (legacyCompletion) this.legacyCompletions.add(key)
      this.pending.set(key, result)
    })
    const result = this.pending.get(key)
    if (result) this.schedule(key, result)
  }

  retry(owner?: string): void {
    if (this.stopped) return
    for (const [key, result] of this.pending) {
      if (!owner || result.owner === owner) this.schedule(key, result)
    }
  }

  private schedule(key: string, result: Result): void {
    if (this.stopped || this.sending.has(key) || Date.now() < result.retryAfter) return
    const agent = this.liveOwner(result.owner)
    if (!agent || agent.status === 'running') return
    this.sending.add(key)
    void this.serialize(key, async () => {
      if (this.stopped || !this.pending.has(key)) return
      await this.deliver(key, result)
    }).catch(error => {
      // A failed admission is still pending; a lost receipt reuses the same host requestId.
      console.warn(`[superagent-butler] 结果 ${result.dispatchId} 待补投`, error)
    }).finally(() => this.sending.delete(key))
  }

  private async deliver(key: string, result: Result): Promise<void> {
    const { owner } = result
    const agent = this.liveOwner(owner)
    if (!agent || agent.status === 'running') return
    const requestId = resultRequestPrefix + result.dispatchId
    if (result.reconcile && await this.consumed(owner, agent, requestId)) {
      await this.finish(key, result, agent.session)
      return
    }

    if (this.stopped || this.liveOwner(owner) !== agent || agent.status === 'running') return
    // After a crash an idle host can have a restored, unwoken next-turn item. The host
    // would acknowledge a matching prompt without starting the driver. Re-admit only that
    // item; the durable result covers a crash between removal and the fresh admission.
    const matches = (item: any) => item.source?.kind === 'user' && item.source.rpcId === requestId
    const parked = agent.inbox?.nextTurn?.find(matches) ?? agent.inbox?.nextStep?.find(matches)
    if (parked) {
      if (!await this.source.removeQueued(owner, parked.id)) return
      if (this.stopped || this.liveOwner(owner) !== agent || agent.status === 'running') return
    }
    result.reconcile = true
    await this.source.prompt(owner, result.message, requestId)
    result.retryAfter = Date.now() + retryDelayMs
    await this.accept(result)
  }

  private async consumed(owner: string, agent: any, requestId: string): Promise<boolean> {
    let observed
    try {
      const events = agent.session?.snapshotEvents?.() ?? (observed = await this.source.observe(owner))?.events
      return Array.isArray(events) && events.some(event => event.type === 'user/message' &&
        event.data?.source?.kind === 'user' && event.data.source.rpcId === requestId)
    } catch {
      // The host also checks its own inbox and history before admitting this requestId.
      return false
    } finally {
      observed?.[Symbol.dispose]?.()
    }
  }

  onUserMessage(owner: string, source: any, session: any): void {
    if (this.stopped || source?.kind !== 'user' || typeof source.rpcId !== 'string' ||
        !source.rpcId.startsWith(resultRequestPrefix)) return
    const key = keyOf(owner, source.rpcId.slice(resultRequestPrefix.length))
    const result = this.pending.get(key)
    if (!result) return
    void this.serialize(key, () => this.finish(key, result, session)).catch(error => {
      console.warn(`[superagent-butler] 结果 ${result.dispatchId} 的会话回执待核对`, error)
    })
  }

  private async finish(key: string, result: Result, session: any): Promise<void> {
    if (this.stopped || !this.pending.has(key)) return
    await this.flushSession(session)
    await this.accept(result)
    await this.record(result, 'result_processed', '已从宿主队列进入原管家回合（user/message）')
    this.processed.add(key)
    this.pending.delete(key)
  }

  private async accept(result: Result): Promise<void> {
    if (result.stage === 'result_accepted') return
    await this.record(result, 'result_accepted', '宿主已接收结果 prompt')
    result.stage = 'result_accepted'
  }

  private async record(result: Result, stage: Stage, note: string, decision?: string): Promise<void> {
    const entry: Omit<AuditEntry, 'id' | 'at'> = {
      kind: 'dispatch', action: stage, by: 'butler-auto', dispatchId: result.dispatchId,
      sessionId: result.owner, toButlerId: result.owner, note,
      ...(stage === 'result_queued' ? { resultMessage: result.message, decision } : {}),
    }
    await this.store.appendAudit(entry)
  }
}
