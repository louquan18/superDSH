import { resultRequestPrefix } from './source.js';
const retryDelayMs = 15_000;
function keyOf(owner, dispatchId) {
    return JSON.stringify([owner, dispatchId]);
}
export class ResultDelivery {
    store;
    source;
    liveOwner;
    flushSession;
    pending = new Map();
    processed = new Set();
    legacyCompletions = new Set();
    work = new Map();
    sending = new Set();
    stopped = false;
    constructor(store, source, liveOwner, flushSession) {
        this.store = store;
        this.source = source;
        this.liveOwner = liveOwner;
        this.flushSession = flushSession;
        // Fold by stage, independent of wall-clock order and same-millisecond timestamps.
        const accepted = new Set();
        for (const entry of store.listAudit()) {
            if (!entry.toButlerId || !entry.dispatchId || entry.kind !== 'dispatch')
                continue;
            const key = keyOf(entry.toButlerId, entry.dispatchId);
            if (entry.action === 'result_processed')
                this.processed.add(key);
            if (entry.action === 'result_accepted')
                accepted.add(key);
            if (entry.action === 'result_queued' && entry.resultMessage) {
                if (entry.decision === 'legacy_completed')
                    this.legacyCompletions.add(key);
                this.pending.set(key, {
                    owner: entry.toButlerId, dispatchId: entry.dispatchId,
                    message: entry.resultMessage, stage: 'result_queued', retryAfter: 0, reconcile: true,
                });
            }
        }
        for (const key of this.processed)
            this.pending.delete(key);
        for (const [key, result] of this.pending) {
            if (accepted.has(key))
                result.stage = 'result_accepted';
        }
    }
    stop() {
        this.stopped = true;
    }
    hasResult(owner, dispatchId) {
        const key = keyOf(owner, dispatchId);
        return this.pending.has(key) || this.processed.has(key);
    }
    isLegacyCompletion(owner, dispatchId) {
        return this.legacyCompletions.has(keyOf(owner, dispatchId));
    }
    // Enqueue, RPC receipt and user/message may race (the event can precede the RPC return).
    serialize(key, task) {
        const previous = this.work.get(key) ?? Promise.resolve();
        const next = previous.then(task, task).finally(() => {
            if (this.work.get(key) === next)
                this.work.delete(key);
        });
        this.work.set(key, next);
        return next;
    }
    async queue(dispatch, resultText, legacyCompletion = false) {
        const owner = dispatch.fromButlerSessionId;
        if (!owner || !dispatch.id || !resultText.trim())
            throw new Error('交付结果需要原管家、派发 ID 和结果正文');
        if (this.stopped)
            throw new Error('结果投递服务已关闭');
        // A repeated worker report only needs the durable enqueue, even with an RPC in flight.
        if (this.hasResult(owner, dispatch.id))
            return;
        const key = keyOf(owner, dispatch.id);
        await this.serialize(key, async () => {
            if (this.stopped)
                throw new Error('结果投递服务已关闭');
            if (this.processed.has(key) || this.pending.has(key))
                return;
            const body = {
                dispatchId: dispatch.id,
                sessionId: dispatch.targetSessionId,
                sessionTitle: dispatch.targetTitle || this.store.getSession(dispatch.targetSessionId)?.title || dispatch.targetSessionId,
                result: resultText,
            };
            const result = {
                owner, dispatchId: dispatch.id, message: `【管家·交付结果】\n${JSON.stringify(body)}`,
                stage: 'result_queued', retryAfter: 0, reconcile: false,
            };
            await this.record(result, 'result_queued', '结果已持久化，等待投递给原管家', legacyCompletion ? 'legacy_completed' : 'delivered');
            if (legacyCompletion)
                this.legacyCompletions.add(key);
            this.pending.set(key, result);
        });
        const result = this.pending.get(key);
        if (result)
            this.schedule(key, result);
    }
    retry(owner) {
        if (this.stopped)
            return;
        for (const [key, result] of this.pending) {
            if (!owner || result.owner === owner)
                this.schedule(key, result);
        }
    }
    schedule(key, result) {
        if (this.stopped || this.sending.has(key) || Date.now() < result.retryAfter)
            return;
        const agent = this.liveOwner(result.owner);
        if (!agent || agent.status === 'running')
            return;
        this.sending.add(key);
        void this.serialize(key, async () => {
            if (this.stopped || !this.pending.has(key))
                return;
            await this.deliver(key, result);
        }).catch(error => {
            // A failed admission is still pending; a lost receipt reuses the same host requestId.
            console.warn(`[superagent-butler] 结果 ${result.dispatchId} 待补投`, error);
        }).finally(() => this.sending.delete(key));
    }
    async deliver(key, result) {
        const { owner } = result;
        const agent = this.liveOwner(owner);
        if (!agent || agent.status === 'running')
            return;
        const requestId = resultRequestPrefix + result.dispatchId;
        if (result.reconcile && await this.consumed(owner, agent, requestId)) {
            await this.finish(key, result, agent.session);
            return;
        }
        if (this.stopped || this.liveOwner(owner) !== agent || agent.status === 'running')
            return;
        // After a crash an idle host can have a restored, unwoken next-turn item. The host
        // would acknowledge a matching prompt without starting the driver. Re-admit only that
        // item; the durable result covers a crash between removal and the fresh admission.
        const matches = (item) => item.source?.kind === 'user' && item.source.rpcId === requestId;
        const parked = agent.inbox?.nextTurn?.find(matches) ?? agent.inbox?.nextStep?.find(matches);
        if (parked) {
            if (!await this.source.removeQueued(owner, parked.id))
                return;
            if (this.stopped || this.liveOwner(owner) !== agent || agent.status === 'running')
                return;
        }
        result.reconcile = true;
        await this.source.prompt(owner, result.message, requestId);
        result.retryAfter = Date.now() + retryDelayMs;
        await this.accept(result);
    }
    async consumed(owner, agent, requestId) {
        let observed;
        try {
            const events = agent.session?.snapshotEvents?.() ?? (observed = await this.source.observe(owner))?.events;
            return Array.isArray(events) && events.some(event => event.type === 'user/message' &&
                event.data?.source?.kind === 'user' && event.data.source.rpcId === requestId);
        }
        catch {
            // The host also checks its own inbox and history before admitting this requestId.
            return false;
        }
        finally {
            observed?.[Symbol.dispose]?.();
        }
    }
    onUserMessage(owner, source, session) {
        if (this.stopped || source?.kind !== 'user' || typeof source.rpcId !== 'string' ||
            !source.rpcId.startsWith(resultRequestPrefix))
            return;
        const key = keyOf(owner, source.rpcId.slice(resultRequestPrefix.length));
        const result = this.pending.get(key);
        if (!result)
            return;
        void this.serialize(key, () => this.finish(key, result, session)).catch(error => {
            console.warn(`[superagent-butler] 结果 ${result.dispatchId} 的会话回执待核对`, error);
        });
    }
    async finish(key, result, session) {
        if (this.stopped || !this.pending.has(key))
            return;
        await this.flushSession(session);
        await this.accept(result);
        await this.record(result, 'result_processed', '已从宿主队列进入原管家回合（user/message）');
        this.processed.add(key);
        this.pending.delete(key);
    }
    async accept(result) {
        if (result.stage === 'result_accepted')
            return;
        await this.record(result, 'result_accepted', '宿主已接收结果 prompt');
        result.stage = 'result_accepted';
    }
    async record(result, stage, note, decision) {
        const entry = {
            kind: 'dispatch', action: stage, by: 'butler-auto', dispatchId: result.dispatchId,
            sessionId: result.owner, toButlerId: result.owner, note,
            ...(stage === 'result_queued' ? { resultMessage: result.message, decision } : {}),
        };
        await this.store.appendAudit(entry);
    }
}
