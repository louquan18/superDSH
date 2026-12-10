import path from 'node:path';
import { resolveConfig } from './config.js';
import { DshSource, digestText } from './source.js';
import { SourceRegistry } from './sources/registry.js';
import { ClaudeSource } from './sources/claude.js';
import { CodexSource } from './sources/codex.js';
import { SOURCE_KINDS, sourceOf, } from './sources/types.js';
import { Store } from './store.js';
import { ResultDelivery } from './result-delivery.js';
import { computeStats, decidePolicy, ruleMeta } from './policy.js';
import { labelDecisions } from './label.js';
import { resolveVersion } from './version.js';
import { applySessionEvent, createRuntime as newRuntime, deriveHardStatus, foldSession, parseReportStatus } from './status.js';
import { NOTICE_KIND_LABEL, detectBlockers, buildBlockerNotice, noticeSource, } from './blockers.js';
import { mcpParts, classifyTool } from './risk.js';
import { buildCandidates, deliveryFor, parseExplicitPath, parseExplicitTarget, parseWorkspaceMention, validateDecision, } from './router.js';
import { planSummary, planExcerpt, planRequiredFor, } from './plans.js';
import { NOTIFIED_LIMIT, advanceCursor, detectProgress, initialCursor, isOpenDispatch, milestoneSignature, resolveWatchdog, seedCursor, seedDispatchCursor, decideWake, } from './progress.js';
import { asText, canonicalPath, firstLine, hash, isDirectory, isInside, isRecoverableTurnError, now, extractText, shortId, summarizeArgs, truncate, uuid, } from './util.js';
import { createWorkerTools } from './worker-tools.js';
import { BashReviewer } from './bash-review.js';
import { parseModelRoute, workerModel } from './models.js';
const MANAGED_SOURCE = 'dsh';
const BUTLER_PRESET = 'superagent-butler';
export const WORKER_PROMPT = `You are a worker managed by the SuperAgent butler. The butler is a read-only router; it does not do the work. Report your state at the start, at major milestones, before ending a turn, when blocked, and when you need a user decision, using butler_report_status. Keep the report short and factual.

For a 【管家派发】 task, copy dispatchId from that task's message into each report. Use outcome="progress" while working, blocked or waiting for plan approval. When you have finished the requested work, call butler_report_status before your final reply with outcome="delivered", the same dispatchId, and the complete user-facing conclusion in result. Include artifacts and verification where relevant. User acceptance and optional follow-up may remain in next. For an older dispatch message without an ID, omit outcome and result, put the final conclusion in done and leave next empty when the work is finished.

If you are working on a task dispatched by the butler (marked 【管家派发】) and the project is in plan-review mode, do not edit files or run mutating commands before your plan for this task is approved. Call butler_submit_plan with a complete plan and a structured scope (paths/commands). Then end the turn and wait. The host enforces this: a mutating tool call without an approved plan is denied. Do not try to bypass a denial; submit a plan or ask the butler.

If this project is in gate-confirm mode, proceed directly. High-risk or out-of-plan operations will be held for the user; low-risk operations may be approved automatically.`;
export class SuperagentService {
    ctx;
    config;
    store;
    source;
    results;
    /** 多来源注册表；P0 只注册 dsh，P1 起按配置注册 claude。 */
    sources;
    /** P0 版本戳：本次运行的代码版本与配置指纹。 */
    version;
    claude;
    codex;
    meta;
    butlerId = null;
    butlerModel;
    butlerModelOverrides = new WeakMap();
    runtimes = new Map();
    /** P1：规则准确率的缓存（30s），避免每条决策都全量扫审计。 */
    statsCache = null;
    modeUpdates = new Map();
    lastLabelAt = 0;
    runtimeLoadedAt = new Map();
    installed = new Map();
    removeApprovalBridge;
    intents = new Map();
    approvalWaiters = new Map();
    questionWaiters = new Map();
    nativePlanQuestions = new Map();
    /** 管家离线时暂存的提醒，只由所属管家恢复。 */
    pendingButlerNotices = new Map();
    hub = new Set();
    timers = new Set();
    evaluateTimers = new Map();
    evaluations = new Map();
    emitTimer = null;
    disposed = false;
    sessionsCache = null;
    lastSnapshotAt = 0;
    progressTimers = new Map();
    progressPending = new Map();
    progressTarget = new Map();
    progressLastAt = new Map();
    progressKeys = new Set();
    planStartNotified = new Set();
    /** 每条 dispatch 已唤醒管家的次数（与落盘的 woke 签名一起构成有界唤醒）。 */
    wakeCounts = new Map();
    /** 全局上一次唤醒时间，用于 minGapMs 节流。 */
    lastWakeAt = 0;
    /** 卡点真唤醒的节流时间（按 dispatch / blocker），进程内即可：签名本身已落盘去重。 */
    lastBlockerWakeAt = new Map();
    /**
     * 唤醒后「必须开口」的监测（I-37）：唤醒时登记，管家 turn 结束时检查这一轮有没有
     * 产生过用户可见的助手消息；没有就写 `wake_silent` 审计（可查、可统计）。
     */
    wakeWatch = new Map();
    /**
     * 落盘写入串行化：多次 `persistWakeWatch()` 并发时，旧快照不能盖掉新快照
     * （否则盘上可能永远停在 `spoke:false`，让对账把「已开口」误记成缺陷）。
     */
    wakeWatchWrite = Promise.resolve();
    bashReviewer;
    /** 本进程内看到的 `agent-preset/selected`：会话在第一轮前切换 preset 时，header 不会更新。 */
    selectedPresets = new Map();
    /** 每个来源的健康状态：来宾源坏掉只影响它自己，核心永远可用。 */
    sourceHealth = new Map();
    constructor(options) {
        this.ctx = options.ctx;
        this.config = options.config;
        const butlerModel = this.config.butler.model;
        this.butlerModel = butlerModel === undefined ? undefined : parseModelRoute(butlerModel);
        this.store = options.store;
        this.version = resolveVersion(this.config);
        this.store.setVersion(this.version);
        this.source = new DshSource({ ctx: options.ctx });
        this.results = new ResultDelivery(this.store, this.source, owner => {
            const agent = this.agentOf(owner);
            return this.isButlerAgent(agent) ? agent : undefined;
        }, async (session) => {
            const sessions = typeof this.ctx.get === 'function' ? this.ctx.get('sessions') : this.ctx.sessions;
            await sessions?.flush?.(session);
        });
        this.sources = new SourceRegistry();
        this.sources.register(this.source);
        this.sourceHealth.set('dsh', { enabled: true, available: true, at: now() });
        const claudeConfig = this.config.sources?.claude;
        if (claudeConfig?.enabled) {
            // 来宾源：构造/启动/首次扫描任何一步失败都只把它标成不可用，绝不冒泡到 init()
            this.registerGuestSource('claude', () => {
                this.claude = new ClaudeSource({
                    config: claudeConfig,
                    onChange: () => this.invalidateSources(),
                });
                this.claude.start();
                return this.claude;
            });
        }
        const codexConfig = this.config.sources?.codex;
        if (codexConfig?.enabled) {
            this.registerGuestSource('codex', () => {
                this.codex = new CodexSource({
                    config: codexConfig,
                    onChange: () => this.invalidateSources(),
                });
                return this.codex;
            });
        }
        this.bashReviewer = new BashReviewer({
            llm: () => {
                try {
                    return typeof this.ctx.get === 'function' ? this.ctx.get('llm') : this.ctx.llm;
                }
                catch {
                    return undefined;
                }
            },
        });
    }
    static async create(ctx, rawConfig) {
        const config = resolveConfig(rawConfig);
        const store = await Store.open(ctx);
        const service = new SuperagentService({ ctx, config, store });
        await service.init();
        return service;
    }
    async init() {
        await this.restorePendingNotices();
        // I-37 2A：先把「唤醒过但没看到开口」的记录补记掉（跨重启不漏账）
        await this.reconcileWakeWatch();
        // I-36 A：重启后内存 waiter 归零，凡是仍在的待答提问都只能去界面回答。
        for (const item of this.store.listPendingQuestions()) {
            await this.markQuestionNeedsUiAnswer(item.callId, '进程重启：内存中的应答句柄已丢失');
        }
        this.meta = await this.store.getMeta();
        this.meta.startedAt = this.version.startedAt;
        await this.store.saveMeta(this.meta);
        this.butlerId = this.meta.butlerSessionId;
        this.registerEvents();
        this.installExistingAgents();
        this.startTimers();
        await this.recover();
        await this.runLabeling();
        this.emit();
    }
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        this.results.stop();
        for (const timer of this.timers)
            clearInterval(timer);
        this.timers.clear();
        for (const timer of this.evaluateTimers.values())
            clearTimeout(timer);
        this.evaluateTimers.clear();
        this.claude?.dispose();
        this.codex?.dispose();
        for (const timer of this.progressTimers.values())
            clearTimeout(timer);
        this.progressTimers.clear();
        this.progressPending.clear();
        if (this.emitTimer)
            clearTimeout(this.emitTimer);
        for (const dispose of this.installed.values()) {
            try {
                dispose();
            }
            catch {
                // best effort
            }
        }
        this.installed.clear();
        this.removeApprovalBridge?.();
        for (const waiter of this.approvalWaiters.values()) {
            try {
                waiter.resolve('cancelled');
            }
            catch {
                // ignore
            }
        }
        this.approvalWaiters.clear();
        for (const waiter of this.questionWaiters.values()) {
            try {
                waiter.reject(new Error('superagent disposed'));
            }
            catch {
                // ignore
            }
        }
        this.questionWaiters.clear();
        void this.store.close();
    }
    registerEvents() {
        const ctx = this.ctx;
        const bus = ctx[Symbol.for('cordis.root')] ?? ctx;
        this.removeApprovalBridge = bus.on('approval/request', (request, next) => this.routeApproval(request, next), { prepend: true });
        ctx.on('session/event', (session, event) => {
            this.handleSessionEvent(session, event);
        });
        ctx.on('agent/status', (payload) => {
            this.handleAgentStatus(payload?.agent, payload?.status);
        });
        ctx.on('agent/created', (payload) => {
            this.handleAgentCreated(payload?.agent, payload?.source);
        });
        ctx.on('agent/disposed', (payload) => {
            const id = String(payload?.agent?.id ?? '');
            if (!id)
                return;
            const dispose = this.installed.get(id);
            if (dispose) {
                try {
                    dispose();
                }
                catch {
                    // ignore
                }
                this.installed.delete(id);
            }
            this.runtimes.delete(id);
            this.runtimeLoadedAt.delete(id);
        });
        ctx.on('api-session/removed', (sessionId) => {
            this.runtimes.delete(String(sessionId));
            this.runtimeLoadedAt.delete(String(sessionId));
            this.queueEmit();
        });
    }
    installExistingAgents() {
        let roots;
        try {
            roots = this.ctx.agents.roots() ?? [];
        }
        catch {
            // registry may not be ready; agent/created covers later
            return;
        }
        for (const agent of roots) {
            if (this.isButlerAgent(agent)) {
                this.applyButlerModel(agent);
                this.flushButlerNotices(agent);
                this.results.retry(String(agent.id));
            }
            else {
                this.installWorker(agent);
            }
        }
    }
    handleAgentCreated(agent, _source) {
        if (!agent)
            return;
        // 新 session 立刻可见：否则 snapshot/routing 会拿 5 秒前的缓存漏掉刚建的管家/worker。
        this.sessionsCache = null;
        if (this.isButlerAgent(agent)) {
            this.applyButlerModel(agent);
            this.flushButlerNotices(agent);
            this.results.retry(String(agent.id));
            return;
        }
        this.installWorker(agent);
        void this.ensureRuntime(String(agent.id));
        this.scheduleEvaluate(String(agent.id));
    }
    handleAgentStatus(agent, status) {
        if (!agent)
            return;
        const id = String(agent.id);
        if (status === 'idle' && this.isButlerAgent(agent))
            this.results.retry(id);
        const runtime = this.runtimes.get(id) ?? this.createRuntime(id);
        runtime.running = status === 'running';
        runtime.lastActivityAt = Math.max(runtime.lastActivityAt, now());
        this.runtimes.set(id, runtime);
        this.scheduleEvaluate(id);
        this.queueEmit();
    }
    handleSessionEvent(session, event) {
        const id = String(session?.id ?? '');
        if (!id)
            return;
        const runtime = this.runtimes.get(id) ?? this.createRuntime(id);
        runtime.running = Boolean(this.agentOf(id)?.status === 'running');
        this.runtimes.set(id, runtime);
        const type = String(event?.type ?? '');
        const data = event?.data ?? {};
        if (type === 'agent-preset/selected' && data?.agentPreset) {
            this.handlePresetSelected(id, String(data.agentPreset));
        }
        // I-37：唤醒后的「必须开口」监测
        const watch = this.wakeWatch.get(id);
        if (watch) {
            if (type === 'assistant/message') {
                const text = extractText(data?.message?.content ?? data?.content);
                if (text.trim().length > 0 && !watch.spoke) {
                    watch.spoke = true;
                    void this.persistWakeWatch();
                }
            }
            if (type === 'turn/end') {
                // 先写审计、再清落盘记录（见 settleWakeWatch 的顺序说明）
                void this.settleWakeWatch(id, watch);
            }
        }
        if (type === 'user/message' && data?.source?.rpcId) {
            this.results.onUserMessage(id, data.source, session);
            const requestId = String(data.source.rpcId);
            const dispatch = this.store.findDispatchByRequestId(requestId);
            if (dispatch?.targetSessionId === id && (dispatch.status === 'accepted' || dispatch.status === 'routing')) {
                dispatch.status = 'delivered';
                dispatch.deliveredAt = now();
                void this.store.putDispatch(dispatch).then(() => this.queueEmit());
            }
        }
        const callId = String(data?.callId ?? data?.message?.toolCallId ?? '');
        if (type === 'tool/result' && callId) {
            this.intents.get(id)?.delete(callId);
        }
        applySessionEvent(runtime, event, { now: now() });
        if (type === 'turn/end')
            this.noteTurnEnd(id, data);
        this.scheduleEvaluate(id);
    }
    createRuntime(id) {
        const runtime = newRuntime(id);
        runtime.running = Boolean(this.agentOf(id)?.status === 'running');
        return runtime;
    }
    scheduleEvaluate(id) {
        if (this.disposed)
            return;
        const existing = this.evaluateTimers.get(id);
        if (existing)
            clearTimeout(existing);
        const timer = setTimeout(() => {
            this.evaluateTimers.delete(id);
            void this.evaluateSession(id).catch(() => { });
        }, 250);
        this.evaluateTimers.set(id, timer);
    }
    async ensureRuntime(id, force = false) {
        if (this.sources.ownerOf(id).kind !== 'dsh') {
            // 外部来源不参与 dsh 的事件折叠/门禁；状态由适配器给（见 snapshot）
            const empty = this.runtimes.get(id) ?? this.createRuntime(id);
            this.runtimes.set(id, empty);
            return empty;
        }
        const existing = this.runtimes.get(id);
        const loadedAt = this.runtimeLoadedAt.get(id) ?? 0;
        const live = this.agentOf(id);
        if (existing && !force) {
            if (live)
                return existing;
            if (now() - loadedAt < this.config.statusTtlMs)
                return existing;
        }
        if (existing && force && !live && now() - loadedAt < 5000)
            return existing;
        const observed = await this.source.observe(id);
        const events = Array.isArray(observed?.events) ? observed.events : [];
        const runtime = foldSession(id, events, { now: now() });
        runtime.running = Boolean(live?.status === 'running');
        runtime.lastActivityAt = Math.max(runtime.lastActivityAt, Number(observed?.header?.createdAt ?? 0));
        const userQuestions = observed?.projections?.values?.userQuestions;
        if (userQuestions?.active && Array.isArray(userQuestions.active)) {
            for (const question of userQuestions.active) {
                const callId = String(question.callId ?? '');
                if (!callId)
                    continue;
                runtime.questions.set(callId, {
                    callId,
                    questions: question.questions ?? [],
                    at: now(),
                    state: question.state === 'continued' ? 'continued' : 'open',
                });
            }
        }
        this.runtimes.set(id, runtime);
        this.runtimeLoadedAt.set(id, now());
        return runtime;
    }
    liveInfo(id) {
        const agent = this.agentOf(id);
        return { available: Boolean(agent), running: Boolean(agent?.status === 'running') };
    }
    hardStatusFor(id) {
        const runtime = this.runtimes.get(id);
        return deriveHardStatus(runtime, this.liveInfo(id));
    }
    agentOf(id) {
        try {
            return this.ctx.agents.get(id);
        }
        catch {
            return undefined;
        }
    }
    isButlerAgent(agent) {
        if (!agent)
            return false;
        if (this.butlerId && String(agent.id) === this.butlerId)
            return true;
        return this.presetOf(agent) === BUTLER_PRESET;
    }
    applyButlerModel(agent) {
        const route = this.butlerModel;
        if (!route)
            return;
        const model = agent?.model;
        if (typeof model?.current !== 'function' || typeof model.select !== 'function') {
            throw new Error('宿主未提供管家会话的模型选择 API');
        }
        const current = model.current();
        if (current?.provider === route.provider && current.model === route.model)
            return;
        model.select(route);
        this.butlerModelOverrides.set(agent, {
            restore() {
                const selected = model.current();
                if (current?.provider && current.model
                    && selected?.provider === route.provider && selected.model === route.model) {
                    model.select(current);
                }
            },
        });
    }
    restoreButlerModel(agent) {
        const override = this.butlerModelOverrides.get(agent);
        if (!override)
            return;
        override.restore();
        this.butlerModelOverrides.delete(agent);
    }
    updateButlerModelAfterPresetSelection(agent) {
        if (!this.butlerModel)
            return;
        // model.select appends an event. The host rejects nested appends from session/event.
        queueMicrotask(() => {
            if (this.disposed || this.agentOf(String(agent.id)) !== agent)
                return;
            try {
                if (this.isButlerAgent(agent))
                    this.applyButlerModel(agent);
                else
                    this.restoreButlerModel(agent);
            }
            catch (error) {
                console.warn(`[superagent-butler] 无法更新会话 ${agent.id} 的模型:`, asText(error));
            }
        });
    }
    /**
     * 会话当前的 preset。先建普通会话、第一轮前再切到管家时，session header 仍是旧 preset，
     * 所以以 preset 注册表记录的最新选择为准，读不到再退回 header。
     */
    presetOf(agent) {
        const id = String(agent?.id ?? '');
        const selected = this.selectedPresets.get(id);
        if (selected)
            return selected;
        try {
            const registry = typeof this.ctx.get === 'function' ? this.ctx.get('agentPresets') : this.ctx.agentPresets;
            const recorded = registry?.presetForSession?.(agent.session);
            if (recorded)
                return String(recorded);
        }
        catch {
            // registry not available
        }
        const header = agent?.session?.header?.agentPreset;
        return header ? String(header) : undefined;
    }
    /** 会话切换 preset：切到管家就卸掉 worker 注入并当管家；切走就按 worker 安装。 */
    handlePresetSelected(sessionId, preset) {
        this.selectedPresets.set(sessionId, preset);
        this.sessionsCache = null;
        const agent = this.agentOf(sessionId);
        const managed = this.store.getSession(sessionId);
        if (agent)
            this.updateButlerModelAfterPresetSelection(agent);
        if (preset === BUTLER_PRESET) {
            const dispose = this.installed.get(sessionId);
            if (dispose) {
                try {
                    dispose();
                }
                catch {
                    // ignore
                }
                this.installed.delete(sessionId);
            }
            this.intents.delete(sessionId);
            if (managed && !managed.isButler)
                void this.store.putSession({ ...managed, isButler: true });
            if (agent)
                this.flushButlerNotices(agent);
            this.results.retry(sessionId);
        }
        else {
            if (managed?.isButler && sessionId !== this.butlerId) {
                void this.store.putSession({ ...managed, isButler: false });
            }
            if (agent)
                this.installWorker(agent);
        }
        this.queueEmit();
    }
    isRootAgent(agent) {
        const header = agent?.session?.header;
        if (!header)
            return false;
        if (header.origin === 'subagent')
            return false;
        if (header.parentSession)
            return false;
        return true;
    }
    installWorker(agent) {
        if (!agent)
            return;
        const id = String(agent.id);
        if (this.installed.has(id))
            return;
        if (this.isButlerAgent(agent))
            return;
        if (!this.isRootAgent(agent))
            return;
        const disposers = [];
        try {
            const report = createWorkerTools(this, agent);
            disposers.push(agent.ctx.tools.register(report.reportStatus));
            disposers.push(agent.ctx.tools.register(report.submitPlan));
            disposers.push(agent.ctx.systemPrompt.section({
                name: 'superagent:worker',
                order: 900,
                text: WORKER_PROMPT,
            }));
            disposers.push(agent.ctx.on('tools/pre-execute', async (exec, next) => this.gate(agent, exec, next), { prepend: true }));
            disposers.push(agent.ctx.on('user-questions/request', async (request, next) => this.answerQuestion(agent, request, next), { prepend: true }));
        }
        catch (error) {
            for (const dispose of disposers.reverse()) {
                try {
                    dispose();
                }
                catch {
                    // ignore
                }
            }
            return;
        }
        const dispose = () => {
            for (const item of disposers.reverse()) {
                try {
                    item();
                }
                catch {
                    // ignore
                }
            }
        };
        this.installed.set(id, dispose);
        void this.ensureRuntime(id);
    }
    currentProjectForSession(sessionId, cwd) {
        const existing = this.store.listSessions().find((session) => session.sessionId === sessionId);
        if (existing?.projectKey) {
            const project = this.store.getProject(existing.projectKey);
            if (project)
                return project;
        }
        return this.ensureProjectForCwd(cwd ?? this.defaultCwd());
    }
    defaultCwd() {
        const configured = this.config.butler.cwd;
        if (configured)
            return configured;
        try {
            return String(this.ctx.workingDirectory?.defaultDirectory ?? process.cwd());
        }
        catch {
            return process.cwd();
        }
    }
    workspaceList() {
        try {
            const workspaces = this.ctx.workspaceRegistry?.list?.() ?? [];
            return workspaces.map((workspace) => ({
                key: `ws_${String(workspace.id)}`,
                cwd: String(workspace.path),
                title: String(workspace.title ?? workspace.path),
                workspaceId: String(workspace.id),
            }));
        }
        catch {
            return [];
        }
    }
    ensureProjectForCwd(cwd) {
        const absolute = path.resolve(cwd);
        const workspaces = this.workspaceList();
        const matching = workspaces
            .filter((workspace) => isInside(workspace.cwd, absolute))
            .sort((a, b) => b.cwd.length - a.cwd.length);
        const match = matching[0];
        const key = match?.key ?? `cwd_${hash(absolute)}`;
        const existing = this.store.getProject(key);
        if (existing)
            return existing;
        const project = {
            key,
            workspaceId: match?.workspaceId,
            cwd: match?.cwd ?? absolute,
            title: match?.title ?? path.basename(absolute) ?? absolute,
            mode: 'plan_review',
            createdAt: now(),
            updatedAt: now(),
        };
        void this.store.putProject(project);
        return project;
    }
    async listSessions(force = false) {
        if (!force && this.sessionsCache && now() - this.sessionsCache.at < 5000) {
            return this.sessionsCache.value;
        }
        const value = await this.sources.list({
            onError: (kind, error) => {
                this.markSourceHealth(kind, error);
                console.warn(`[superagent-butler] source "${kind}" list failed:`, String(error?.message ?? error));
            },
        });
        for (const kind of this.sources.kinds())
            this.markSourceHealth(kind);
        this.sessionsCache = { at: now(), value };
        for (const session of value) {
            if (!session.cwd)
                continue;
            const project = this.ensureProjectForCwd(session.cwd);
            const existing = this.store.getSession(session.sessionId);
            const managed = {
                sessionId: session.sessionId,
                title: session.title,
                cwd: session.cwd,
                projectKey: project.key,
                source: session.source ?? MANAGED_SOURCE,
                isButler: this.isButlerSessionRow(session),
                lastKnownSummary: {
                    running: session.running,
                    agentAvailable: session.agentAvailable,
                    updatedAt: session.updatedAt,
                    blank: session.blank,
                },
                softStatus: existing?.softStatus ?? session.softStatus,
                lastTaskId: existing?.lastTaskId,
                firstSeenAt: existing?.firstSeenAt ?? now(),
                lastSeenAt: now(),
            };
            try {
                await this.store.putSession(managed);
            }
            catch (error) {
                // 外部来源的 id/字段可能不合 storage 约束：跳过持久化，会话照常返回
                console.warn(`[superagent-butler] skip persisting session ${session.sessionId}:`, String(error?.message ?? error));
            }
        }
        return value;
    }
    /** 外部来源有变化：清缓存并让面板刷新（不出提醒，只更新列表）。 */
    invalidateSources() {
        this.sessionsCache = null;
        this.queueEmit();
    }
    /**
     * 注册一个来宾来源（claude / codex）。
     *
     * 构造、`start()`、首次 `list()` 都可能因为外部数据格式/权限出问题；任何一步失败都只把
     * 这个来源标成不可用并记下原因，**不允许冒泡到 init()** —— 否则 `provide('superagent')`
     * 不会执行，管家 preset 挂不上，整个管家的工具全没了（2026-11-09 的 P0 就是这么炸的）。
     */
    registerGuestSource(kind, factory) {
        try {
            const source = factory();
            this.sources.register(source);
            this.sourceHealth.set(kind, { enabled: true, available: true, at: now() });
        }
        catch (error) {
            const message = String(error?.message ?? error);
            this.sourceHealth.set(kind, {
                enabled: true,
                available: false,
                error: message,
                at: now(),
            });
            console.warn(`[superagent-butler] source "${kind}" unavailable at startup:`, message);
        }
    }
    /** 来源健康状态（快照里给面板看，不静默）。 */
    sourceStatus() {
        return SOURCE_KINDS.map((kind) => {
            const health = this.sourceHealth.get(kind);
            return {
                kind,
                enabled: health?.enabled ?? false,
                available: health?.available ?? false,
                error: health?.error,
                at: health?.at ?? 0,
            };
        });
    }
    markSourceHealth(kind, error) {
        if (error === undefined) {
            const previous = this.sourceHealth.get(kind);
            this.sourceHealth.set(kind, {
                enabled: previous?.enabled ?? true,
                available: true,
                at: now(),
            });
            return;
        }
        const message = String(error?.message ?? error);
        this.sourceHealth.set(kind, { enabled: true, available: false, error: message, at: now() });
    }
    /** 某个会话属于哪个来源；缺省 dsh（旧记录兼容）。 */
    sourceKindOf(sessionId) {
        const managed = this.store.getSession(String(sessionId));
        if (managed)
            return sourceOf(managed);
        return this.sources.ownerOf(String(sessionId)).kind;
    }
    /** 某个会话所属来源的能力表。 */
    capabilitiesOf(sessionId) {
        return this.sources.ownerOf(String(sessionId)).capabilities;
    }
    async ensureButler() {
        const existingId = this.butlerId;
        if (existingId && (this.store.getSession(existingId) || this.agentOf(existingId))) {
            if (this.butlerModel)
                this.applyButlerModel(await this.resolveAgentFor(existingId));
            return existingId;
        }
        const cwd = this.config.butler.cwd ?? this.defaultCwd();
        const created = await this.ctx.sessionController.create({
            cwd,
            agentPreset: BUTLER_PRESET,
        });
        const id = String(created.sessionId);
        if (this.butlerModel)
            this.applyButlerModel(await this.resolveAgentFor(id));
        this.butlerId = id;
        this.meta.butlerSessionId = id;
        await this.store.saveMeta(this.meta);
        await this.source.rename(id, this.config.butler.title);
        this.store.putSession({
            sessionId: id,
            title: this.config.butler.title,
            cwd,
            projectKey: this.ensureProjectForCwd(cwd).key,
            source: MANAGED_SOURCE,
            isButler: true,
            lastKnownSummary: {
                running: false,
                agentAvailable: true,
                updatedAt: now(),
                blank: true,
            },
            firstSeenAt: now(),
            lastSeenAt: now(),
        });
        this.queueEmit();
        return id;
    }
    get butlerSessionId() {
        return this.butlerId;
    }
    isButlerSessionId(id) {
        return Boolean(this.butlerId && id === this.butlerId);
    }
    /**
     * 管家判定：既认本服务创建的那个管家会话，也认任何以 superagent-butler 预设启动的会话。
     * butler_* 工具与只读护栏都用这一处，避免两处判定不一致。
     */
    isButlerAgentSession(agent) {
        return this.isButlerAgent(agent);
    }
    /** 已结束的派发也保留 worker 归属，兼容已有的派发记录。 */
    workerOwner(sessionId) {
        return this.store
            .listDispatches()
            .filter((dispatch) => dispatch.targetSessionId === sessionId && dispatch.fromButlerSessionId)
            .sort((a, b) => b.createdAt - a.createdAt)[0]?.fromButlerSessionId;
    }
    canManageWorker(butlerSessionId, sessionId) {
        if (!butlerSessionId || this.isButlerSessionRow({ sessionId }))
            return false;
        return this.workerOwner(sessionId) === butlerSessionId;
    }
    ownsDispatch(butlerSessionId, dispatch) {
        return dispatch.fromButlerSessionId === butlerSessionId &&
            this.canManageWorker(butlerSessionId, dispatch.targetSessionId);
    }
    ownsThread(butlerSessionId, thread) {
        return thread.participantSessionIds.every((id) => this.canManageWorker(butlerSessionId, id)) &&
            thread.dispatchIds.length > 0 && thread.dispatchIds.every((id) => {
            const dispatch = this.store.getDispatch(id);
            return dispatch !== undefined && this.ownsDispatch(butlerSessionId, dispatch);
        });
    }
    ownsBlocker(butlerSessionId, blocker) {
        if (!this.canManageWorker(butlerSessionId, blocker.sessionId))
            return false;
        const plan = blocker.relatedPlanId ? this.store.getPlan(blocker.relatedPlanId) : undefined;
        const approval = blocker.relatedApprovalId ? this.store.getApproval(blocker.relatedApprovalId) : undefined;
        const question = blocker.relatedCallId
            ? this.questionWaiters.get(blocker.relatedCallId) ??
                this.store.listPendingQuestions().find((item) => item.callId === blocker.relatedCallId)
            : undefined;
        if ([plan, approval, question].some((item) => item && !this.canManageWorker(butlerSessionId, item.sessionId)))
            return false;
        const dispatchId = plan?.dispatchId ?? blocker.evidence?.dispatchId;
        const dispatch = dispatchId ? this.store.getDispatch(String(dispatchId)) : undefined;
        return !dispatch || this.ownsDispatch(butlerSessionId, dispatch);
    }
    workerNotOwned(sessionId) {
        return { ok: false, error: 'worker_not_owned', sessionId, message: '只能管理自己派出的 worker' };
    }
    projectForButler(project, butlerSessionId) {
        if (!butlerSessionId)
            return project;
        const { butlerModes, ...shared } = project;
        return { ...shared, mode: butlerModes?.[butlerSessionId] ?? project.mode };
    }
    /**
     * 列表行的管家判定，依次看：本进程看到的 preset 切换、live agent 的当前 preset、
     * 已登记的管家标记（重启后冷 session 靠它）、session header。
     */
    isButlerSessionRow(session) {
        const id = session.sessionId;
        if (this.isButlerSessionId(id))
            return true;
        const selected = this.selectedPresets.get(id);
        if (selected)
            return selected === BUTLER_PRESET;
        const live = this.agentOf(id);
        if (live)
            return this.isButlerAgent(live);
        if (this.store.getSession(id)?.isButler)
            return true;
        return session.agentPreset === BUTLER_PRESET;
    }
    /** Which dispatch message had this worker actually consumed when it made the tool call? */
    async reportRequestId(agent, callId, history) {
        const requests = new Set(history.map(item => item.requestId));
        let observed;
        try {
            const events = agent.session?.snapshotEvents?.() ?? (observed = await this.source.observe(String(agent.id)))?.events;
            let requestId;
            for (const event of events ?? []) {
                if (event.type === 'tool/call' && event.data?.callId === callId)
                    return requestId;
                const source = event.data?.source;
                if (event.type === 'user/message' && source?.kind === 'user' && requests.has(source.rpcId))
                    requestId = source.rpcId;
            }
        }
        finally {
            observed?.[Symbol.dispose]?.();
        }
        return undefined;
    }
    async noteReport(agent, args, callId) {
        const sessionId = String(agent.id);
        const soft = parseReportStatus(args, now());
        if (!soft)
            return { ok: false, error: '报告需包含 goal 或 done/next。outcome 可为 progress 或 delivered；delivered 必须同时提供派发消息中的 dispatchId 和非空 result。' };
        // Capture the dispatch before any await. A queued reuse can replace it mid-report.
        const current = this.store.currentDispatch(sessionId);
        const dispatch = soft.dispatchId ? this.store.getDispatch(soft.dispatchId) : current;
        const mismatch = { ok: false, error: 'dispatch_mismatch', message: '该报告与本会话正在执行的派发不匹配。请核对原派发消息。' };
        if (soft.dispatchId && dispatch?.targetSessionId !== sessionId)
            return mismatch;
        const ack = { ok: true, at: soft.reportedAt, ...(dispatch && { dispatchId: dispatch.id }) };
        if (soft.outcome === 'delivered' && !dispatch?.fromButlerSessionId) {
            return { ok: false, error: 'dispatch_unowned', message: '这条派发没有原管家，无法投递结果。' };
        }
        if (soft.outcome === 'delivered' && dispatch?.fromButlerSessionId && this.results.hasResult(dispatch.fromButlerSessionId, dispatch.id))
            return ack;
        if (dispatch && dispatch.id !== current?.id && !(callId && soft.outcome === 'delivered' && dispatch.status === 'superseded'))
            return mismatch;
        if (dispatch && callId) {
            const history = this.store.listDispatches().filter(item => item.targetSessionId === sessionId);
            if (history.length > 1 && await this.reportRequestId(agent, callId, history) !== dispatch.requestId)
                return mismatch;
        }
        if (dispatch)
            soft.dispatchId = dispatch.id;
        if (soft.outcome === 'delivered' && dispatch) {
            // A delivery is evidence for the owner. It never settles a dispatch, plan or thread.
            const latest = this.store.getDispatch(dispatch.id);
            if (!latest || (!isOpenDispatch(latest) && latest.status !== 'superseded'))
                return mismatch;
            await this.results.queue(dispatch, soft.result);
        }
        const runtime = this.runtimes.get(sessionId) ?? (await this.ensureRuntime(sessionId));
        if (this.store.currentDispatch(sessionId)?.id !== dispatch?.id)
            return soft.outcome === 'delivered' ? ack : mismatch;
        runtime.softStatus = soft;
        const managed = this.store.getSession(sessionId) ?? {
            sessionId,
            title: String(agent?.session?.header?.cwd ?? sessionId.slice(0, 8)),
            cwd: agent?.session?.header?.cwd,
            projectKey: this.ensureProjectForCwd(String(agent?.session?.header?.cwd ?? this.defaultCwd())).key,
            source: MANAGED_SOURCE,
            isButler: false,
            firstSeenAt: now(),
            lastSeenAt: now(),
        };
        managed.softStatus = soft;
        await this.store.putSession(managed);
        if (dispatch && this.store.currentDispatch(sessionId)?.id === dispatch.id && soft.outcome !== 'delivered') {
            await this.noteProgress(dispatch, soft);
        }
        this.queueEmit();
        this.scheduleEvaluate(sessionId);
        return ack;
    }
    async sendToButler(text) {
        const id = await this.ensureButler();
        await this.source.prompt(id, text, this.source.newRequestId());
        return { sessionId: id, accepted: true };
    }
    /** 所有已知的管家会话：默认管家 + 以管家 preset 运行或登记过的会话。 */
    butlerSessionIds() {
        const ids = new Set();
        if (this.butlerId)
            ids.add(this.butlerId);
        for (const session of this.store.listSessions()) {
            if (session.isButler)
                ids.add(session.sessionId);
        }
        try {
            for (const agent of this.ctx.agents.roots() ?? []) {
                if (this.isButlerAgent(agent))
                    ids.add(String(agent.id));
            }
        }
        catch {
            // registry not ready
        }
        return [...ids];
    }
    /** 提醒与唤醒只投给 worker 的所属管家，离线时保留原目标。 */
    resolveButlerTarget(preferred) {
        if (preferred && this.isButlerAgent(this.agentOf(preferred))) {
            return { target: preferred, reason: 'preferred-alive' };
        }
        return { reason: 'owner-offline' };
    }
    noticeBelongsTo(butlerSessionId, payload) {
        if (payload.butlerSessionId && payload.butlerSessionId !== butlerSessionId)
            return false;
        const card = payload.source?.notice;
        if (card?.sessionId && !this.canManageWorker(butlerSessionId, card.sessionId))
            return false;
        const blocker = card?.blockerId ? this.store.getBlocker(card.blockerId) : undefined;
        if (blocker && !this.ownsBlocker(butlerSessionId, blocker))
            return false;
        if (card?.kind === 'summary' && !payload.butlerSessionId)
            return false;
        return (payload.source?.dispatchNotices ?? []).every((notice) => Boolean(notice.sessionId && this.canManageWorker(butlerSessionId, notice.sessionId)));
    }
    async injectButlerNotice(payload, butlerSessionId) {
        const notice = typeof payload === 'string'
            ? { text: payload, butlerSessionId }
            : { ...payload, butlerSessionId: payload.butlerSessionId ?? butlerSessionId };
        const sessionId = notice.source?.notice?.sessionId;
        const owner = sessionId ? this.workerOwner(sessionId) : notice.butlerSessionId;
        if (!owner || !this.noticeBelongsTo(owner, notice)) {
            return { delivered: false, queued: false, targets: 0 };
        }
        notice.butlerSessionId = owner;
        const resolved = this.resolveButlerTarget(owner);
        if (!resolved.target) {
            this.queueButlerNotice(owner, notice);
            await this.store.appendAudit({
                kind: 'blocker',
                action: 'notify_queued',
                by: 'butler-auto',
                sessionId,
                toButlerId: owner,
                note: `所属管家离线，已排队等待 ${owner.slice(0, 20)}`,
            });
            return { delivered: false, queued: true, targets: 0 };
        }
        const delivered = this.injectMessage(this.agentOf(owner), notice.text, notice.source);
        return { delivered, queued: !delivered, targets: 1 };
    }
    queueButlerNotice(butlerSessionId, notice) {
        const queue = this.pendingButlerNotices.get(butlerSessionId) ?? [];
        const approvalBlockerId = (payload) => {
            const card = payload.source?.notice;
            return card?.kind === 'blocker' && card.category === 'approval' ? card.blockerId : undefined;
        };
        const blockerId = approvalBlockerId(notice);
        if (blockerId) {
            if (queue.some(item => approvalBlockerId(item) === blockerId))
                return;
        }
        else if (queue.length >= 20) {
            const ordinary = queue.filter(item => !approvalBlockerId(item));
            if (ordinary.length >= 20)
                queue.splice(queue.indexOf(ordinary[0]), 1);
        }
        queue.push(notice);
        this.pendingButlerNotices.set(butlerSessionId, queue);
        // I-34：落盘再投递。进程重启后由 restorePendingNotices() 重建，不再丢。
        this.persistPendingNotices();
    }
    /** 把内存队列整份写进存储（meta.pendingNotices）。失败只记日志，不影响主链路。 */
    persistPendingNotices() {
        const items = [];
        for (const [butlerSessionId, queue] of this.pendingButlerNotices) {
            for (const payload of queue)
                items.push({ butlerSessionId, payload });
        }
        void this.store.savePendingNotices(items).catch(() => undefined);
    }
    /** 启动时从存储重建未读队列（I-34）。 */
    async restorePendingNotices() {
        const items = this.store.listPendingNotices();
        if (items.length === 0)
            return;
        for (const item of items) {
            const key = String(item?.butlerSessionId ?? '*');
            if (key === '*')
                continue;
            const queue = this.pendingButlerNotices.get(key) ?? [];
            if (item?.payload && this.noticeBelongsTo(key, item.payload))
                queue.push(item.payload);
            this.pendingButlerNotices.set(key, queue);
        }
    }
    /** 通知来源的工作区（从 notice.sessionId → managed session.projectKey 取，不新造字段）。 */
    noticeProjectKey(payload) {
        const sessionId = payload?.source?.notice?.sessionId;
        if (!sessionId)
            return undefined;
        return this.store.getSession(String(sessionId))?.projectKey;
    }
    injectMessage(agent, text, source) {
        try {
            const message = {
                id: uuid(),
                role: 'user',
                content: [{ type: 'text', text }],
                source: source ?? { kind: 'user' },
            };
            agent.inject(message);
            return true;
        }
        catch {
            const butlerSessionId = String(agent?.id ?? '*');
            this.queueButlerNotice(butlerSessionId, { text, source, butlerSessionId });
            return false;
        }
    }
    /** 未送达的提醒按所属管家分组，供快照与面板展示。 */
    pendingNoticesView(butlerSessionId) {
        const rows = [];
        for (const [target, pending] of this.pendingButlerNotices) {
            if (target === '*')
                continue;
            if (butlerSessionId && target !== butlerSessionId)
                continue;
            const queue = pending.filter((payload) => this.noticeBelongsTo(target, payload));
            if (queue.length === 0)
                continue;
            const projectKey = queue.map((item) => this.noticeProjectKey(item)).find(Boolean);
            rows.push({
                targetButlerId: target,
                count: queue.length,
                targetAlive: target !== '*' && Boolean(this.agentOf(target)),
                ...(projectKey ? { projectKey } : {}),
                sample: firstLine(queue[queue.length - 1]?.text ?? '', 80),
            });
        }
        if (rows.length === 0)
            return undefined;
        return rows.sort((a, b) => b.count - a.count);
    }
    /** 快照里的待答提问（I-36 A）：带正文与选项，needsUiAnswer 明确标出。 */
    pendingQuestionsView(butlerSessionId) {
        const items = this.store
            .listPendingQuestions()
            .filter((item) => !butlerSessionId || this.canManageWorker(butlerSessionId, item.sessionId))
            .filter((item) => this.store
            .listBlockers()
            .some((blocker) => blocker.relatedCallId === item.callId &&
            (blocker.status === 'open' || blocker.status === 'notified')));
        return items.length > 0 ? items : undefined;
    }
    flushButlerNotices(agent) {
        const id = String(agent.id);
        const own = this.pendingButlerNotices.get(id) ?? [];
        this.pendingButlerNotices.delete(id);
        this.pendingButlerNotices.delete('*');
        const replayed = new Set();
        const notices = [];
        const replay = (payload) => {
            const card = payload.source?.notice;
            if (!this.noticeBelongsTo(id, payload))
                return;
            if (card?.kind !== 'blocker' || card.category !== 'approval' || !card.blockerId) {
                notices.push(payload);
                return;
            }
            if (replayed.has(card.blockerId))
                return;
            const blocker = this.store.getBlocker(card.blockerId);
            if (blocker?.kind !== 'approval' || (blocker.status !== 'open' && blocker.status !== 'notified'))
                return;
            const approvalId = blocker.relatedApprovalId ?? card.approvalId;
            if (approvalId) {
                // 启动时可能先回放后 recover，此时落盘仍是 pending，但原请求已无法应答。
                const waiter = this.approvalWaiters.get(approvalId);
                if (!waiter || waiter.signal?.aborted || this.store.getApproval(approvalId)?.status !== 'pending')
                    return;
            }
            replayed.add(card.blockerId);
            this.injectMessage(agent, payload.text, payload.source);
        };
        for (const payload of own)
            replay(payload);
        this.persistPendingNotices();
        if (notices.length === 0)
            return;
        const summary = `【SuperAgent 提醒】重启/离线期间新增 ${notices.length} 条提醒（已落盘，重启不丢）：\n${notices
            .slice(-5)
            .map((notice) => `- ${firstLine(notice.text, 120)}`)
            .join('\n')}\n供恢复上下文。查 butler_inbox 确认当前状态，只向用户报告新的决定、待拍板事项或结果。`;
        const notice = {
            id: uuid(),
            at: now(),
            kind: 'summary',
            category: 'restart',
            severity: 'info',
            title: `重启/离线期间新增 ${notices.length} 条提醒`,
            detail: notices
                .slice(-5)
                .map((item) => firstLine(item.text, 80))
                .join(' / '),
            actions: [],
        };
        const dispatchNotices = notices.flatMap(({ source }) => {
            const item = source?.notice;
            if (item?.kind === 'progress' && item.category === 'dispatch')
                return [item];
            return source?.dispatchNotices ?? [];
        });
        this.injectMessage(agent, summary, {
            ...noticeSource(notice),
            modelOnly: true,
            ...(dispatchNotices.length ? { dispatchNotices } : {}),
        });
    }
    /** §6.4：只对管家派发的任务推进度，手动 session 只更新面板。 */
    async noteProgress(dispatch, soft) {
        const sessionId = dispatch.targetSessionId;
        if (!isOpenDispatch(dispatch))
            return;
        if (dispatch.fromButlerSessionId && this.results.hasResult(dispatch.fromButlerSessionId, dispatch.id)) {
            if (this.results.isLegacyCompletion(dispatch.fromButlerSessionId, dispatch.id) &&
                !soft.outcome && !soft.next.length && soft.done.length)
                await this.completeDispatch(dispatch, soft);
            return;
        }
        const title = this.store.getSession(sessionId)?.title ?? sessionId.slice(0, 8);
        // 上报本身就是「有进展」，同时把 done 签名落进持久化游标，扫描路径据此不重复报。
        this.markReported(dispatch, soft.done ?? [], now());
        if (this.store.approvedPlan(dispatch.id) && !this.planStartNotified.has(dispatch.id)) {
            this.planStartNotified.add(dispatch.id);
            this.queueProgress(sessionId, `【SuperAgent 进度】\n- ${title}：计划已获批，开始执行`, dispatch.fromButlerSessionId, this.progressNotice(sessionId, `${title}：计划已获批，开始执行`, undefined));
        }
        const fresh = [];
        for (const item of soft.done ?? []) {
            const key = `${dispatch.id}:${item}`;
            if (this.progressKeys.has(key))
                continue;
            this.progressKeys.add(key);
            fresh.push(item);
        }
        if (this.progressKeys.size > 4000)
            this.progressKeys.clear();
        if (fresh.length > 0 && this.config.progress.notifyMilestones) {
            const next = soft.next?.[0];
            this.queueProgress(sessionId, [
                '【SuperAgent 进度】',
                `- ${title}：完成 ${fresh.length} 项`,
                ...fresh.slice(-3).map((item) => `- ${truncate(item, 100)}`),
                next ? `- 下一步：${truncate(next, 100)}` : '',
            ]
                .filter(Boolean)
                .join('\n'), dispatch.fromButlerSessionId, this.progressNotice(sessionId, `${title}：完成 ${fresh.length} 项`, [...fresh.slice(-3), ...(next ? [`下一步：${next}`] : [])].join('；')));
        }
        // 交过计划但还没批（含待审、被要求修改）时，「done 非空 + next 为空」只是交完计划，不算任务完成。
        // 一次计划都没交过的不受影响：只读型派发任务本来就不需要计划，必须能正常收尾。
        if (soft.outcome === 'progress' || soft.next.length || !soft.done.length)
            return;
        // I-28(2)：worker 自己报完（done 非空 / next 空 / 无 blocker）= 一条可核对的事实。
        // 只记在 dispatch 上，不据此销账；建议销账和 watchdog 文案都读它。
        if ((soft.blockers?.length ?? 0) === 0 &&
            !dispatch.suspectDoneAt) {
            dispatch.suspectDoneAt = now();
            dispatch.suspectDoneReason = 'report';
            void this.store.putDispatch(dispatch);
        }
        await this.completeDispatch(dispatch, soft);
    }
    /** 新开一条活。标题取派发首行，参与者先放目标会话。 */
    async openThreadForDispatch(dispatch) {
        const at = now();
        const thread = {
            id: shortId('thd'),
            title: firstLine(dispatch.text, 60),
            state: 'active',
            participantSessionIds: [dispatch.targetSessionId],
            dispatchIds: [dispatch.id],
            createdAt: at,
            lastEventAt: at,
        };
        await this.store.putThread(thread);
        return thread;
    }
    /** 沿用已有活：补上派发与会话。 */
    async attachDispatchToThread(thread, dispatch) {
        if (!thread.dispatchIds.includes(dispatch.id))
            thread.dispatchIds.push(dispatch.id);
        if (!thread.participantSessionIds.includes(dispatch.targetSessionId)) {
            thread.participantSessionIds.push(dispatch.targetSessionId);
        }
        thread.state = 'active';
        thread.lastEventAt = now();
        await this.store.putThread(thread);
        return thread.id;
    }
    /**
     * I-28 第 1 层：判断某条派发是不是「看起来干完了但没人收尾」。
     *
     * 证据优先级：dispatch.suspectDoneAt（事实）→ cursor.stageEnds（阶段结束过）。
     * 返回一条 `settle_suggest` 卡点，交给现有提醒通道渲染成可点卡片。
     */
    settleSuggestBlocker(input) {
        if (!this.config.settleSuggest.enabled)
            return undefined;
        const dispatch = input.dispatch;
        if (!dispatch || !isOpenDispatch(dispatch))
            return undefined;
        // 只有真的静下来了才建议（运行中不打扰）
        if (input.hardStatus !== 'idle')
            return undefined;
        if ((input.soft?.next?.length ?? 0) > 0)
            return undefined;
        const stageEnded = (dispatch.progress?.stageEnds ?? 0) >= 1;
        if (!dispatch.suspectDoneAt && !stageEnded)
            return undefined;
        const signature = `settle:${dispatch.id}`;
        const cooldown = this.config.settleSuggest.cooldownMs;
        const dismissedRecently = this.store.listBlockers().some((item) => item.signature === signature &&
            item.status === 'dismissed' &&
            (item.resolvedAt ?? 0) > now() - cooldown);
        if (dismissedRecently)
            return undefined;
        return {
            kind: 'settle_suggest',
            severity: 'info',
            signature,
            summary: `${input.sessionTitle}：看起来已经干完，要不要销账？`,
            neededAction: '确认无误就点「确认完成，销账」；还在干就点「继续观察」',
            evidence: {
                dispatchId: dispatch.id,
                suspectDoneAt: dispatch.suspectDoneAt,
                suspectDoneReason: dispatch.suspectDoneReason ?? (stageEnded ? 'stage_end' : undefined),
                stageEnds: dispatch.progress?.stageEnds ?? 0,
            },
        };
    }
    /**
     * 派发收尾后重算活的状态。
     *
     * 注意：**不做自动销账**。没有进行中的派发就停在 `waiting_human`，等人（或管家）确认，
     * 因为销账会取消待审计划并解除 plan gate，自动做风险太大。
     */
    async settleThread(threadId) {
        if (!this.config.thread.enabled || !threadId)
            return;
        const thread = this.store.getThread(threadId);
        if (!thread)
            return;
        if (thread.state === 'done' || thread.state === 'abandoned')
            return;
        const open = thread.dispatchIds
            .map((id) => this.store.getDispatch(id))
            .filter((item) => Boolean(item) && isOpenDispatch(item));
        thread.state = open.length > 0 ? 'active' : 'waiting_human';
        thread.lastEventAt = now();
        await this.store.putThread(thread);
    }
    /** 管家工具 `butler_thread action=list` 的返回：只看还有意义的活。 */
    listThreadsView(butlerSessionId) {
        const threads = this.store
            .listThreads()
            .filter((thread) => !butlerSessionId || this.ownsThread(butlerSessionId, thread))
            .filter((thread) => thread.state === 'active' || thread.state === 'waiting_human')
            .sort((a, b) => b.lastEventAt - a.lastEventAt)
            .slice(0, 30)
            .map((thread) => ({
            threadId: thread.id,
            title: thread.title,
            state: thread.state,
            sessions: thread.participantSessionIds.length,
            dispatches: thread.dispatchIds.length,
            openDispatches: thread.dispatchIds
                .map((id) => this.store.getDispatch(id))
                .filter((item) => Boolean(item) && isOpenDispatch(item)).length,
            openBlockers: this.store
                .listBlockers()
                .filter((item) => item.threadId === thread.id &&
                (item.status === 'open' || item.status === 'notified')).length,
            lastEventAt: thread.lastEventAt,
        }));
        return { threads, count: threads.length };
    }
    /** 销账（或放弃）一条活：状态落定 + 名下卡点随之归档。 */
    async closeThread(threadId, state, by = 'user', butlerSessionId) {
        if (!this.config.thread.enabled)
            return { ok: false, message: 'thread 功能未开启' };
        const thread = this.store.getThread(threadId);
        if (!thread)
            return { ok: false, message: 'thread 不存在' };
        if (butlerSessionId && !this.ownsThread(butlerSessionId, thread)) {
            return { ok: false, error: 'worker_not_owned', message: '只能管理自己派出的任务' };
        }
        if (thread.state === 'done' || thread.state === 'abandoned') {
            return { ok: false, message: `这条活已经结束（${thread.state}）` };
        }
        const open = thread.dispatchIds
            .map((id) => this.store.getDispatch(id))
            .filter((item) => Boolean(item) && isOpenDispatch(item));
        if (open.length > 0) {
            return { ok: false, message: `还有 ${open.length} 条派发没结束，先收尾派发` };
        }
        const before = this.store
            .listBlockers()
            .filter((item) => item.threadId === threadId && (item.status === 'open' || item.status === 'notified')).length;
        thread.state = state;
        thread.closedAt = now();
        thread.closedBy = by;
        thread.lastEventAt = now();
        await this.store.putThread(thread);
        await this.resolveBlockersBy((blocker) => blocker.threadId === threadId, state === 'done' ? '活已销账' : '活已放弃');
        await this.store.appendAudit({
            sessionId: thread.participantSessionIds[0],
            kind: 'dispatch',
            action: state === 'done' ? 'thread_done' : 'thread_abandoned',
            threadId,
            by: by === 'user' ? 'user' : by === 'butler' ? 'butler-chat' : 'butler-auto',
            note: `${thread.title}（归档卡点 ${before} 条）`,
        });
        this.queueEmit();
        return { ok: true, threadId, state, archivedBlockers: before };
    }
    canCompleteReport(dispatch) {
        if (this.store.currentDispatch(dispatch.targetSessionId)?.id !== dispatch.id)
            return false;
        const plans = this.store.listPlans().filter(plan => plan.dispatchId === dispatch.id);
        if (plans.some(plan => plan.status === 'pending_review'))
            return false;
        return !plans.length || !this.planRequired(dispatch) || Boolean(this.store.approvedPlan(dispatch.id));
    }
    async completeDispatch(dispatch, soft) {
        if (!this.canCompleteReport(dispatch))
            return;
        if (dispatch.fromButlerSessionId) {
            // A crash or failed write before durable enqueue must leave the legacy report retryable.
            await this.results.queue(dispatch, soft.done.join('\n'), true);
            if (!this.results.isLegacyCompletion(dispatch.fromButlerSessionId, dispatch.id) || !this.canCompleteReport(dispatch))
                return;
        }
        await this.store.putDispatch({ ...this.store.getDispatch(dispatch.id), status: 'completed' });
        await this.settleThread(dispatch.threadId);
        await this.store.appendAudit({
            sessionId: dispatch.targetSessionId,
            kind: 'dispatch',
            action: 'completed',
            dispatchId: dispatch.id,
            threadId: dispatch.threadId,
            decision: 'completed',
            by: 'butler-auto',
            note: firstLine(soft.goal ?? dispatch.text, 120),
        });
        this.queueEmit();
    }
    noteTurnEnd(sessionId, data) {
        const kind = String(data?.reason?.kind ?? '');
        const dispatch = this.store.currentDispatch(sessionId);
        if (!dispatch)
            return;
        if (kind !== 'error' &&
            kind !== 'interrupted') {
            // 上一轮报错、这一轮正常结束：把派发从 error 恢复成正常进行中。
            if (dispatch.status === 'error' && kind === 'completed') {
                dispatch.status = 'delivered';
                void this.store.putDispatch(dispatch).catch(() => { });
            }
            return;
        }
        if (dispatch.status !== 'accepted' &&
            dispatch.status !== 'delivered' &&
            dispatch.status !== 'error') {
            return;
        }
        const title = this.store.getSession(sessionId)?.title ?? sessionId.slice(0, 8);
        const errorRaw = data?.reason?.error;
        dispatch.error =
            kind === 'error'
                ? String(errorRaw?.message ?? errorRaw ?? 'turn error')
                : 'turn interrupted';
        // 工具参数/输出格式类错误改一下就能继续：派发标 error（可恢复），不判终态 failed。
        const recoverable = kind === 'error' && isRecoverableTurnError(dispatch.error, String(errorRaw?.code ?? ''));
        dispatch.status = recoverable ? 'error' : 'failed';
        void this.store
            .putDispatch(dispatch)
            .then(() => {
            this.queueProgress(sessionId, `【SuperAgent 进度】\n- ${title}：${recoverable ? '上一轮报错（可恢复）' : '任务失败'}（${truncate(dispatch.error ?? kind, 120)}）`, dispatch.fromButlerSessionId, this.progressNotice(sessionId, `${title}：${recoverable ? '上一轮报错（可恢复）' : '任务失败'}`, truncate(dispatch.error ?? kind, 200), {
                category: 'dispatch',
                severity: recoverable ? 'warning' : 'critical',
            }), { urgent: true });
            this.queueEmit();
        })
            .catch(() => { });
    }
    /**
     * 同一 session 的进度提醒 60 秒合并一次，避免刷屏。
     *
     * `urgent` 用于「任务完成 / 失败」这类关键事件：不等合并，立刻发出去。
     */
    queueProgress(sessionId, text, butlerSessionId, notice, options = {}) {
        this.progressTarget.set(sessionId, butlerSessionId);
        const pending = this.progressPending.get(sessionId) ?? [];
        pending.push({
            text,
            source: notice ? noticeSource(notice) : undefined,
            butlerSessionId,
        });
        this.progressPending.set(sessionId, pending);
        if (options.urgent) {
            this.flushProgress(sessionId);
            return;
        }
        const last = this.progressLastAt.get(sessionId) ?? 0;
        const wait = 60_000 - (now() - last);
        if (wait <= 0) {
            this.flushProgress(sessionId);
            return;
        }
        if (this.progressTimers.has(sessionId))
            return;
        const timer = setTimeout(() => {
            this.progressTimers.delete(sessionId);
            this.flushProgress(sessionId);
        }, wait);
        timer.unref?.();
        this.progressTimers.set(sessionId, timer);
    }
    /** 造一条进度/里程碑提醒（无阻塞动作，最多带一个「打开会话」）。 */
    progressNotice(sessionId, title, detail, options = {}) {
        const sessionTitle = this.store.getSession(sessionId)?.title ?? sessionId.slice(0, 8);
        return {
            id: uuid(),
            at: now(),
            kind: 'progress',
            category: options.category ?? 'milestone',
            severity: options.severity ?? 'info',
            sessionId,
            sessionTitle,
            source: this.sourceKindOf(sessionId),
            title,
            detail,
            actions: [{ verb: 'open_session', label: '打开会话' }],
        };
    }
    flushProgress(sessionId) {
        const pending = this.progressPending.get(sessionId);
        if (!pending || pending.length === 0)
            return;
        this.progressPending.delete(sessionId);
        this.progressLastAt.set(sessionId, now());
        const text = pending.length === 1
            ? pending[0].text
            : `${pending[0].text}\n（另有 ${pending.length - 1} 条进度更新）`;
        const first = pending[0];
        // 进度已有面板载体（snapshot.progressNotices），注入这份只给模型看：
        // 打 modelOnly 标记，客户端不再把它渲成卡片，用户就不会看到两遍。
        const withModelOnly = (source) => source ? { ...source, modelOnly: true } : source;
        const source = pending.length === 1
            ? withModelOnly(first.source)
            : withModelOnly(noticeSource(this.progressNotice(sessionId, `${this.store.getSession(sessionId)?.title ?? sessionId.slice(0, 8)}：${pending.length} 条进度更新`, pending
                .slice(-3)
                .map((item) => firstLine(item.text, 80))
                .join(' / '))));
        void this.injectButlerNotice({
            text,
            source,
            butlerSessionId: this.progressTarget.get(sessionId),
        });
    }
    /**
     * worker 上报后：把这次上报算成「有进展」，并把 done 签名落进持久化游标，
     * 让扫描路径（evaluateProgress）不会把同一批里程碑再报一遍。
     */
    markReported(dispatch, done, at) {
        const cursor = dispatch.progress ?? initialCursor(at);
        const notified = [...(cursor.notified ?? [])];
        for (const item of done) {
            const text = String(item ?? '').trim();
            if (!text)
                continue;
            const signature = milestoneSignature(text);
            if (!notified.includes(signature))
                notified.push(signature);
        }
        dispatch.progress = {
            ...cursor,
            notified: notified.slice(-NOTIFIED_LIMIT),
            lastProgressAt: at,
            lastMilestoneAt: at,
        };
        void this.store.putDispatch(dispatch).catch(() => { });
    }
    /**
     * 扫描态进度检测（A1 里程碑 / A2 阶段结束 / A3 卡点消失 / B watchdog）。
     *
     * progress 是通知：不进 blocker、不进待办条、不需要用户点按钮。
     * 只对管家派发的任务推送（§6.4）；手动 session 的软状态变化仍然只刷新面板。
     */
    async evaluateProgress(input) {
        const dispatch = input.dispatch;
        // 收尾（completed/failed/superseded）后不再推进度，也不再问 watchdog。
        if (!dispatch || !isOpenDispatch(dispatch))
            return;
        const at = now();
        const doneCount = input.soft?.done?.length ?? 0;
        // 升级前创建的老派发没有游标：第一次扫描只播种，不补报历史 done。
        if (!dispatch.progress) {
            dispatch.progress = seedCursor(at, input.soft, input.running);
            dispatch.progress.lastTurnEndAt = this.runtimes.get(input.sessionId)?.lastTurnEnd?.at ?? at;
            await this.store.putDispatch(dispatch);
            return;
        }
        const lastTurnEnd = this.runtimes.get(input.sessionId)?.lastTurnEnd ?? undefined;
        const events = detectProgress({
            title: input.title,
            dispatch,
            soft: input.soft,
            running: input.running,
            lastActivityAt: input.lastActivityAt,
            resolved: input.resolved,
            lastTurnEnd,
            // I-19：等审批/等回答期间不许报「没进展」
            hardStatus: this.hardStatusFor(input.sessionId),
            config: this.config,
            now: at,
        });
        // I-28(2)：阶段结束也是一条「疑似完成」的事实依据，写进 dispatch 而不是每次重新推断。
        if (events.some((event) => event.kind === 'stage_end') && !dispatch.suspectDoneAt) {
            dispatch.suspectDoneAt = at;
            dispatch.suspectDoneReason = 'stage_end';
            await this.store.putDispatch(dispatch);
        }
        const before = JSON.stringify(dispatch.progress);
        dispatch.progress = advanceCursor({
            cursor: dispatch.progress,
            events,
            running: input.running,
            doneCount,
            now: at,
            lastTurnEndAt: lastTurnEnd?.at,
        });
        if (JSON.stringify(dispatch.progress) !== before)
            await this.store.putDispatch(dispatch);
        if (events.length === 0)
            return;
        // P1：watchdog 是自动决策，先过策略引擎。shadow 时只记台账，不发通知、不唤醒管家。
        const emitted = [];
        for (const event of events) {
            if (event.kind !== 'watchdog') {
                emitted.push(event);
                continue;
            }
            const decision = this.policyFor('watchdog_stall');
            const shadow = decision.mode === 'shadow';
            await this.store.appendAudit({
                sessionId: input.sessionId,
                kind: 'dispatch',
                action: 'watchdog_remind',
                dispatchId: dispatch.id,
                ruleId: 'watchdog_stall',
                shadow,
                note: `${shadow ? 'shadow：本会提醒' : 'watchdog'}「${event.title}」（${decision.reason}）`,
            });
            this.statsCache = null;
            if (!shadow)
                emitted.push(event);
        }
        // 游标已经推进过（watchdog 不会因为被 shadow 掉而下一轮重发），这里只决定"要不要说出去"
        if (emitted.length === 0)
            return;
        const first = emitted[0];
        const notice = this.progressNotice(input.sessionId, emitted.length === 1 ? first.title : `${input.title}：${emitted.length} 条进度更新`, emitted.length === 1
            ? first.detail
            : emitted
                .map((event) => event.title)
                .slice(-3)
                .join(' / '), { category: first.category });
        const text = [
            '【SuperAgent 进度】',
            ...emitted
                .slice(-4)
                .map((event) => `- ${event.title}${event.detail ? `｜${truncate(event.detail, 80)}` : ''}`),
        ].join('\n');
        this.queueProgress(input.sessionId, text, dispatch.fromButlerSessionId, notice);
        // B-1：先落盘（面板 2 秒轮询就能看到，不再依赖用户先说话），再看要不要唤醒管家。
        await this.recordProgressNotices(input.sessionId, input.title, dispatch, emitted);
        await this.maybeWakeButler(dispatch, emitted);
    }
    /**
     * 快照里可见的进度通知：只留 open 且没过期的，并借这次读把过期项标成 expired 落盘。
     *
     * 与 `blockerNotices` 完全分开：这里绝不返回 blocker，也绝不进待办条。
     */
    visibleProgressNotices(butlerSessionId) {
        const config = this.config.progress;
        const at = now();
        const stored = this.store.listProgressNotices();
        const expired = stored.filter((item) => item.status === 'open' && item.expiresAt <= at);
        const visible = stored.filter((item) => item.status === 'open' && item.expiresAt > at &&
            (!butlerSessionId || this.canManageWorker(butlerSessionId, item.sessionId)));
        if (expired.length > 0) {
            const expiredIds = new Set(expired.map((item) => item.id));
            void this.store
                .saveProgressNotices(stored.map((item) => expiredIds.has(item.id) ? { ...item, status: 'expired' } : item))
                .catch(() => { });
        }
        return visible.slice(0, config.queueLimit).map((item) => ({
            id: item.id,
            at: item.at,
            kind: 'progress',
            category: item.category,
            severity: item.severity,
            sessionId: item.sessionId,
            sessionTitle: item.sessionTitle,
            source: item.source,
            title: item.title,
            detail: item.detail,
            dispatchId: item.dispatchId,
            status: item.status,
            expiresAt: item.expiresAt,
            // 只读来源不能跳转（dsh 里没有它的会话），就不渲染任何按钮（R6）
            actions: item.source && item.source !== 'dsh' ? [] : [{ verb: 'open_session', label: '打开会话' }],
        }));
    }
    /** 把这一批进度事件写进持久化队列（快照 progressNotices 的来源）。 */
    async recordProgressNotices(sessionId, sessionTitle, dispatch, events) {
        const config = this.config.progress;
        const at = now();
        const source = this.sourceKindOf(sessionId);
        const fresh = events.map((event) => ({
            id: shortId('png'),
            at,
            sessionId,
            sessionTitle,
            source,
            kind: event.kind,
            category: event.category,
            severity: event.kind === 'watchdog' ? 'warning' : 'info',
            title: event.title,
            detail: event.detail,
            dispatchId: dispatch.id,
            signatures: event.signatures,
            status: 'open',
            expiresAt: at + config.ttlMs,
        }));
        const existing = this.store.listProgressNotices();
        const seen = new Set(existing.flatMap((item) => item.signatures));
        const deduped = fresh.filter((item) => !item.signatures.some((signature) => seen.has(signature)));
        if (deduped.length === 0)
            return;
        const merged = [...deduped, ...existing]
            .filter((item) => item.status === 'open' && item.expiresAt > at)
            .slice(0, config.queueLimit);
        await this.store.saveProgressNotices(merged);
        this.queueEmit();
    }
    /**
     * B-1 §5：有界唤醒管家。
     *
     * 有界性论证见 `decideWake`：类型闸 + 签名闸 + 每 dispatch 配额 + 全局节流 + 管家忙时不唤醒。
     * 额外保证：**先落盘 woke 签名与计数，再发 prompt**——即使 prompt 失败也不会重试成二次唤醒。
     */
    async maybeWakeButler(dispatch, events) {
        const config = this.config.progress.wake;
        if (!config.enabled)
            return;
        if (!isOpenDispatch(dispatch))
            return;
        const butlerId = dispatch.fromButlerSessionId;
        // 已交付但仍待用户销账的派发，由结果消息负责唤醒。
        if (!butlerId || this.results.hasResult(butlerId, dispatch.id))
            return;
        if (!this.canManageWorker(butlerId, dispatch.targetSessionId) ||
            !this.resolveButlerTarget(butlerId).target)
            return;
        const wakeCount = this.wakeCounts.get(dispatch.id) ?? 0;
        const decision = decideWake({
            enabled: config.enabled,
            kinds: config.kinds,
            maxPerDispatch: config.maxPerDispatch,
            minGapMs: config.minGapMs,
            events,
            woke: dispatch.progress?.woke ?? [],
            wakeCount,
            lastWakeAt: this.lastWakeAt,
            butlerRunning: this.agentOf(butlerId)?.status === 'running',
            now: now(),
        });
        if (!decision.wake)
            return;
        const cursor = dispatch.progress ?? initialCursor(now());
        dispatch.progress = {
            ...cursor,
            woke: [...(cursor.woke ?? []), decision.signature].slice(-NOTIFIED_LIMIT),
        };
        await this.store.putDispatch(dispatch);
        this.wakeCounts.set(dispatch.id, wakeCount + 1);
        this.lastWakeAt = now();
        await this.store.appendAudit({
            sessionId: dispatch.targetSessionId,
            kind: 'dispatch',
            action: 'wake',
            decision: decision.kind,
            by: 'butler-auto',
            note: decision.title,
        });
        await this.wakeSession(butlerId, [
            '【管家·自动唤醒】',
            `派发 ${dispatch.id} 有新进展：${decision.title}`,
            `目标会话：${this.store.getSession(dispatch.targetSessionId)?.title ?? dispatch.targetSessionId}`,
            '这是内部进度通知。按既有授权继续工作，普通进度留在面板。',
            '有结果、需要用户拍板或发生必须告知的故障时再发消息。无需确认收到，也不要再次唤醒自己。',
        ].join('\n'));
    }
    async evaluateSession(sessionId) {
        // 日志事件、审批和定时巡检可能同时到达；串行重读状态，避免一条审批建两张卡。
        const previous = this.evaluations.get(sessionId);
        const evaluate = () => this.disposed ? Promise.resolve() : this.evaluateCurrentSession(sessionId);
        const pending = previous ? previous.then(evaluate, evaluate) : evaluate();
        this.evaluations.set(sessionId, pending);
        try {
            await pending;
        }
        finally {
            if (this.evaluations.get(sessionId) === pending)
                this.evaluations.delete(sessionId);
        }
    }
    async evaluateCurrentSession(sessionId) {
        const runtime = this.runtimes.get(sessionId) ?? (await this.ensureRuntime(sessionId));
        const live = this.liveInfo(sessionId);
        const hardStatus = deriveHardStatus(runtime, live);
        const managed = this.store.getSession(sessionId);
        const sessionTitle = managed?.title ?? sessionId.slice(0, 8);
        const project = managed?.projectKey ? this.store.getProject(managed.projectKey) : undefined;
        const currentDispatch = this.store.currentDispatch(sessionId);
        // 没有进行中的派发时，看看是不是最近一条派发已经中止（failed）：要出「中止但没审计划」的卡点。
        const abortedDispatch = currentDispatch
            ? undefined
            : (() => {
                const latest = this.store.latestDispatch(sessionId);
                if (!latest || latest.status !== 'failed')
                    return undefined;
                if (now() - latest.createdAt > 24 * 60 * 60_000)
                    return undefined;
                return latest;
            })();
        const pendingPlan = this.store.pendingPlan(sessionId);
        const pendingApprovals = this.store
            .listApprovals()
            .filter((approval) => approval.sessionId === sessionId && approval.status === 'pending');
        const detected = detectBlockers({
            sessionId,
            sessionTitle,
            runtime,
            live,
            hardStatus,
            currentDispatch,
            abortedDispatch,
            pendingPlan,
            pendingApprovals,
            config: this.config,
            now: now(),
            lastActivityAt: Math.max(runtime.lastActivityAt, managed?.lastSeenAt ?? 0),
        });
        // I-28(1)：活看起来干完了，**只建议、不擅自销账**。
        const settleSuggest = this.settleSuggestBlocker({
            sessionId,
            sessionTitle,
            hardStatus,
            dispatch: currentDispatch,
            soft: runtime.softStatus ?? managed?.softStatus,
        });
        if (settleSuggest)
            detected.push(settleSuggest);
        const resolved = await this.syncBlockers(sessionId, detected);
        await this.evaluateProgress({
            sessionId,
            title: sessionTitle,
            dispatch: currentDispatch,
            soft: runtime.softStatus ?? managed?.softStatus,
            running: live.running,
            // 只用 runtime 的活动时间，不用 managed.lastSeenAt：后者每次 listSessions 扫描都会刷新，
            // 拿它当活动会让 watchdog 永远不触发。
            lastActivityAt: runtime.lastActivityAt,
            resolved,
        });
        void project;
    }
    async syncBlockers(sessionId, detected) {
        const existing = this.store.listBlockers().filter((blocker) => blocker.sessionId === sessionId &&
            (blocker.status === 'open' || blocker.status === 'notified'));
        const detectedSignatures = new Set(detected.map((item) => item.signature));
        let changed = false;
        for (const item of detected) {
            const current = this.store.findOpenBlocker(sessionId, item.signature);
            if (current) {
                current.summary = item.summary;
                current.neededAction = item.neededAction;
                current.evidence = item.evidence;
                current.lastSeenAt = now();
                current.severity = item.severity;
                await this.store.putBlocker(current);
                changed = true;
                await this.maybeRemind(current);
                continue;
            }
            const blocker = {
                id: shortId('blk'),
                sessionId,
                kind: item.kind,
                subkind: item.subkind,
                severity: item.severity,
                status: 'open',
                signature: item.signature,
                summary: item.summary,
                neededAction: item.neededAction,
                evidence: item.evidence,
                detectedAt: now(),
                lastSeenAt: now(),
                reminderCount: 0,
                threadId: this.config.thread.enabled
                    ? (this.store.currentDispatch(sessionId)?.threadId ??
                        this.store.activeThreadForSession(sessionId)?.id)
                    : undefined,
                relatedPlanId: item.relatedPlanId,
                relatedApprovalId: item.relatedApprovalId,
                relatedCallId: item.relatedCallId,
                relatedTurn: item.relatedTurn,
            };
            await this.store.putBlocker(blocker);
            changed = true;
            await this.maybeRemind(blocker);
            await this.store.appendAudit({
                sessionId,
                kind: 'blocker',
                action: 'open',
                blockerId: blocker.id,
                note: blocker.summary,
            });
        }
        // 刚消失的卡点：交给进度检测发一条「卡点已解除」的通知（卡点本身仍走 blocker 表）。
        const resolved = [];
        for (const blocker of existing) {
            if (detectedSignatures.has(blocker.signature))
                continue;
            blocker.status = 'auto_resolved';
            blocker.resolvedAt = now();
            blocker.resolution = '条件已消失';
            await this.store.putBlocker(blocker);
            changed = true;
            resolved.push({ signature: blocker.signature, summary: blocker.summary });
            await this.store.appendAudit({
                sessionId,
                kind: 'blocker',
                action: 'auto_resolve',
                blockerId: blocker.id,
                note: blocker.summary,
            });
        }
        if (changed)
            this.queueEmit();
        return resolved;
    }
    /** 审批按卡点独立唤醒，其他卡点共享派发配额。忙碌的管家先收卡。 */
    shouldWakeForBlocker(blocker, dispatch) {
        const config = this.config.blockerWake;
        const signature = `blockerwake:${blocker.kind}:${blocker.id}`;
        if (!config.enabled)
            return { wake: false, reason: 'disabled', signature };
        if (!config.kinds.includes(blocker.kind)) {
            return { wake: false, reason: `kind:${blocker.kind}`, signature };
        }
        if (this.isButlerSessionId(blocker.sessionId)) {
            return { wake: false, reason: 'butler-self', signature };
        }
        const owner = this.workerOwner(blocker.sessionId);
        if (!owner || !this.canManageWorker(owner, blocker.sessionId)) {
            return { wake: false, reason: 'worker-unowned', signature };
        }
        const resolved = this.resolveButlerTarget(owner);
        const butlerId = resolved.target;
        if (!butlerId)
            return { wake: false, reason: 'no-online-butler', signature };
        if (this.agentOf(butlerId)?.status === 'running') {
            return { wake: false, reason: 'butler-running', signature };
        }
        if (blocker.kind === 'approval') {
            // 旧版本把成功签名记在派发上，升级后也识别它。
            const sent = blocker.woke?.includes(signature) || dispatch?.progress?.woke?.includes(signature);
            return { wake: !sent, reason: sent ? 'already-woke' : 'ok', signature, butlerId };
        }
        const woke = dispatch?.progress?.woke ?? blocker.woke ?? [];
        if (woke.includes(signature))
            return { wake: false, reason: 'already-woke', signature };
        const used = woke.filter((item) => item.startsWith('blockerwake:')).length;
        // 没有派发的卡点没有「每派发配额」可言，最多唤一次
        const limit = dispatch ? config.maxPerDispatch : 1;
        if (used >= limit)
            return { wake: false, reason: `quota:${used}/${limit}`, signature };
        const key = dispatch?.id ?? blocker.id;
        const last = this.lastBlockerWakeAt.get(key) ?? 0;
        if (last > 0 && now() - last < config.minGapMs) {
            return { wake: false, reason: 'throttled', signature };
        }
        return { wake: true, reason: 'ok', signature, butlerId };
    }
    /** 先落盘签名，再发送：签名在，就不会因为发送失败而陷入「醒了没成功→下一轮再醒」的环。 */
    async recordBlockerWake(blocker, dispatch, signature) {
        const key = dispatch?.id ?? blocker.id;
        if (dispatch) {
            const current = this.store.getDispatch(dispatch.id) ?? dispatch;
            const cursor = current.progress ?? initialCursor(now());
            const woke = [...(cursor.woke ?? []), signature].slice(-NOTIFIED_LIMIT);
            current.progress = { ...cursor, woke };
            dispatch.progress = current.progress;
            await this.store.putDispatch(current);
        }
        else {
            const current = this.store.getBlocker(blocker.id) ?? blocker;
            current.woke = [...(current.woke ?? []), signature].slice(-NOTIFIED_LIMIT);
            blocker.woke = current.woke;
            await this.store.putBlocker(current);
        }
        if (blocker.kind !== 'approval')
            this.lastBlockerWakeAt.set(key, now());
    }
    /** 内存态监测的落盘形态。 */
    snapshotWakeWatch() {
        return [...this.wakeWatch.entries()].map(([butlerSessionId, item]) => ({
            butlerSessionId,
            at: item.at,
            kind: item.kind,
            ...(item.id ? { blockerId: item.id } : {}),
            spoke: item.spoke,
        }));
    }
    /**
     * 把内存里的开口监测整份落盘（I-37 2A）。
     * 写入串行化，避免旧快照覆盖新快照；返回的 promise 可 await 以确认「已落盘」。
     */
    persistWakeWatch() {
        const items = this.snapshotWakeWatch();
        this.wakeWatchWrite = this.wakeWatchWrite
            .then(() => this.store.saveWakeWatch(items))
            .catch(() => undefined);
        return this.wakeWatchWrite;
    }
    /**
     * `turn/end` 结算（I-37 2A）：**先写审计、再清落盘记录**。
     *
     * 顺序不能反：若先清记录再写审计，正好在这两步之间重启，就变成「记录没了、缺陷也没记」——
     * 那正是本任务要堵的静默漏账。现在即使在这里挂掉，记录还在盘上，启动对账会补记
     * （`reconcileWakeWatch` 幂等，审计已写过就只清记录，不会重复记）。
     * 审计本身写失败时不删记录，留给下次启动再补。
     */
    async settleWakeWatch(sessionId, watch) {
        if (!watch.spoke) {
            try {
                await this.store.appendAudit({
                    sessionId,
                    kind: 'blocker',
                    action: 'wake_silent',
                    by: 'butler-auto',
                    ...(watch.id ? { blockerId: watch.id } : {}),
                    note: `唤醒后没有任何用户可见消息（${watch.kind} / ${watch.id}）——违反「必须开口」`,
                });
            }
            catch {
                // 审计没写成功：保留落盘记录，下次启动对账再补记
                return;
            }
        }
        // 期间可能又来了新的唤醒（覆盖了同一会话的记录）：只清自己那一条
        if (this.wakeWatch.get(sessionId) !== watch)
            return;
        this.wakeWatch.delete(sessionId);
        await this.persistWakeWatch();
    }
    /**
     * 启动对账（I-37 2A）：把「唤醒过但没看到开口」的记录补记成 `wake_silent`。
     *
     * 语义说明（不假装精确）：重启后**无法确知**上一轮有没有开口——
     * 能用的信号是会话事件里有没有该时间的 `assistant/message`。能读到就按实际判定；
     * 读不到（来源不支持 / 读取失败）就**宁可补记**，并在 note 里写明是重启补记，
     * 避免「只查不说」因为一次重启就彻底漏账。
     *
     * 幂等：`turn/end` 结算可能「审计已写、记录未清」就被重启，这里用
     * (会话, 卡点, 时间) 查重，避免同一条静默被记两次。
     */
    async reconcileWakeWatch() {
        const items = this.store.listWakeWatch();
        if (items.length === 0)
            return;
        const audits = this.store.listAudit();
        const remaining = [];
        for (const item of items) {
            let spoke = item.spoke === true;
            if (!spoke) {
                try {
                    const readEvents = this.source?.readEvents;
                    if (typeof readEvents === 'function') {
                        const events = (await readEvents.call(this.source, item.butlerSessionId)) ?? [];
                        spoke = events.some((event) => {
                            if (String(event?.type ?? '') !== 'assistant/message')
                                return false;
                            if (Number(event?.time ?? 0) < item.at)
                                return false;
                            const text = extractText(event?.data?.message?.content ?? event?.data?.content);
                            return text.trim().length > 0;
                        });
                    }
                }
                catch {
                    spoke = false;
                }
            }
            if (spoke)
                continue;
            const alreadyRecorded = audits.some((entry) => entry.action === 'wake_silent' &&
                entry.sessionId === item.butlerSessionId &&
                String(entry.blockerId ?? '') === String(item.blockerId ?? '') &&
                Number(entry.at) >= item.at);
            if (alreadyRecorded)
                continue;
            try {
                const created = await this.store.appendAudit({
                    sessionId: item.butlerSessionId,
                    kind: 'blocker',
                    action: 'wake_silent',
                    by: 'butler-auto',
                    ...(item.blockerId ? { blockerId: item.blockerId } : {}),
                    note: `唤醒后没有观察到用户可见消息（${item.kind} / ${item.blockerId ?? '-'}）——进程重启补记，未能确知该轮是否开口`,
                });
                audits.push(created);
            }
            catch {
                // 审计没写成功：记录留在盘上，下次启动再试（宁可多留，不可漏账）
                remaining.push(item);
            }
        }
        await this.store.saveWakeWatch(remaining);
    }
    /** 会真正起 turn 的投递（与 inject 相对）。返回是否送出去。 */
    async wakeSession(sessionId, text, key) {
        try {
            await this.source.promptWake(sessionId, text, key);
            return true;
        }
        catch {
            return false;
        }
    }
    async maybeRemind(blocker) {
        if (blocker.status !== 'open' && blocker.status !== 'notified')
            return;
        const owner = this.workerOwner(blocker.sessionId);
        if (!owner || !this.canManageWorker(owner, blocker.sessionId))
            return;
        const dispatch = this.store.currentDispatch(blocker.sessionId);
        const wake = this.shouldWakeForBlocker(blocker, dispatch);
        const approval = blocker.kind === 'approval';
        if (approval) {
            if (this.config.maxRemindersPerBlocker === 0 || (blocker.approvalCardSentAt && !wake.wake))
                return;
        }
        else {
            if (blocker.reminderCount >= this.config.maxRemindersPerBlocker)
                return;
            if (blocker.lastRemindedAt && now() - blocker.lastRemindedAt < this.config.reminderCooldownMs)
                return;
        }
        const ruleId = this.reminderRuleFor(blocker);
        const decision = ruleId ? this.policyFor(ruleId) : undefined;
        if (ruleId && decision?.mode === 'shadow') {
            // shadow：只记账、不发提醒。仍然推进节流时间，否则每轮扫描都会刷一条审计。
            blocker.lastRemindedAt = now();
            await this.store.putBlocker(blocker);
            await this.store.appendAudit({
                sessionId: blocker.sessionId,
                kind: 'blocker',
                action: 'remind',
                blockerId: blocker.id,
                ruleId,
                shadow: true,
                note: `shadow：本会提醒「${blocker.summary}」（${decision.reason}）`,
            });
            this.statsCache = null;
            return;
        }
        const dispatchInProgress = Boolean(dispatch &&
            (dispatch.status === 'accepted' ||
                dispatch.status === 'delivered' ||
                dispatch.status === 'error'));
        const notice = buildBlockerNotice(blocker, {
            sessionTitle: this.store.getSession(blocker.sessionId)?.title,
            dispatchId: dispatch?.id,
            dispatchInProgress,
        });
        const text = [
            '【SuperAgent 提醒】',
            `- ${blocker.summary}`,
            `- 需要你：${blocker.neededAction}`,
            `- 用户会在对话里点按钮处理；这条只是通知，不是你的指令。`,
        ].join('\n');
        const payload = { text, source: noticeSource(notice), butlerSessionId: owner };
        if (approval && !blocker.approvalCardSentAt) {
            const delivery = await this.injectButlerNotice(payload);
            if (!delivery.delivered && !delivery.queued)
                return;
            blocker.approvalCardSentAt = now();
            await this.finishReminderAccounting(blocker, ruleId, delivery.delivered ? 'injected' : 'queued');
        }
        if (wake.wake && wake.butlerId) {
            if (!approval)
                await this.recordBlockerWake(blocker, dispatch, wake.signature);
            const woke = await this.wakeSession(wake.butlerId, [
                '【管家·自动唤醒】',
                `有一个${blocker.kind === 'approval' ? '审批' : blocker.kind === 'question' ? '问题' : blocker.kind === 'decision' ? '决策' : '故障'}需要你处理，不是用户的新指令：`,
                `- ${blocker.summary}`,
                `- 需要你：${blocker.neededAction}`,
                `先查 butler_inbox 核实卡点 ${blocker.id} 的当前状态。`,
                approval
                    ? '用户可以在这次审批的卡片上操作。只有用户在对话中明确答复了这次请求时，才对这个卡点调用 butler_resolve。以前的答复只对各自的请求有效。'
                    : '需要用户拍板时，使用 ask_user_question 提问。worker 问题保留原有选项，并追加「其他」。用户选择后再调用 butler_resolve。',
                '已处理且没有新结论时无需回复。省略唤醒回执和普通进度。',
            ].join('\n'), approval ? blocker.id : undefined);
            if (woke && approval)
                await this.recordBlockerWake(blocker, undefined, wake.signature);
            await this.store.appendAudit({
                sessionId: blocker.sessionId,
                kind: 'blocker',
                action: 'wake',
                blockerId: blocker.id,
                by: 'butler-auto',
                note: `${blocker.kind} 真唤醒 → ${String(wake.butlerId).slice(0, 20)}（${woke ? '已送达' : '投递失败，转提醒队列'}）：${blocker.summary}`,
            });
            if (woke) {
                // I-37：唤醒后必须开口——登记，turn 结束时检查
                this.wakeWatch.set(String(wake.butlerId), {
                    at: now(),
                    kind: blocker.kind,
                    id: blocker.id,
                    spoke: false,
                });
                // 等落盘确认再继续：这样「唤醒已发生」这件事在崩溃后仍然可见
                await this.persistWakeWatch();
            }
            if (woke) {
                if (!approval)
                    await this.finishReminderAccounting(blocker, ruleId, 'wake');
                return;
            }
        }
        if (approval)
            return;
        // I-34：先投递、拿到结果再记账。
        // 「已注入」= 真的送到管家上下文；「进队列」= 进了持久化队列，管家回来会补投。
        // 两者都不是时（理论上只在目标全挂时出现）**不记账**，保持 open 等下一轮重试，
        // 否则就会出现「账上有、内容没了，于是既不重发也不重算」。
        const delivery = await this.injectButlerNotice(payload);
        if (!delivery.delivered && !delivery.queued) {
            await this.store.appendAudit({
                sessionId: blocker.sessionId,
                kind: 'blocker',
                action: 'notify_deferred',
                blockerId: blocker.id,
                ...(ruleId ? { ruleId } : {}),
                note: `投递失败（${delivery.targets} 个目标都不可用），保持待提醒，下一轮重试：${blocker.summary}`,
            });
            return;
        }
        await this.finishReminderAccounting(blocker, ruleId, delivery.delivered ? 'injected' : 'queued');
    }
    /**
     * 提醒记账（两条路径共用）：唤醒成功与注入/入队都算「这一轮提醒发出去了」。
     * 只有「既没唤醒也没注入、连队列都没进」才不记账（由调用方提前 return）。
     */
    async finishReminderAccounting(blocker, ruleId, mode) {
        const current = this.store.getBlocker(blocker.id);
        if (current && current.status !== 'open' && current.status !== 'notified')
            return;
        blocker.status = 'notified';
        blocker.notifiedAt = blocker.notifiedAt ?? now();
        blocker.lastRemindedAt = now();
        blocker.reminderCount += 1;
        await this.store.putBlocker(blocker);
        await this.store.appendAudit({
            sessionId: blocker.sessionId,
            kind: 'blocker',
            action: 'remind',
            blockerId: blocker.id,
            ...(ruleId ? { ruleId } : {}),
            note: mode === 'wake'
                ? `${blocker.summary}（已真唤醒管家）`
                : mode === 'injected'
                    ? blocker.summary
                    : `${blocker.summary}（管家离线，已落盘排队，回来补投）`,
        });
        if (ruleId)
            this.statsCache = null;
    }
    /** 卡点提醒归属于哪条规则；不可迁移的硬卡点（审批/提问/计划/决策）不参与策略引擎。 */
    reminderRuleFor(blocker) {
        if (blocker.kind !== 'repeated_failure')
            return undefined;
        return blocker.subkind === 'edit_thrash' ? 'blocker_edit_thrash' : 'blocker_repeat_failure';
    }
    /** 规则命中率（30s 缓存）：每条决策都全量扫审计太浪费。 */
    ruleStats() {
        const at = now();
        if (this.statsCache && at - this.statsCache.at < 30_000)
            return this.statsCache.stats;
        const stats = computeStats(this.store.listAudit(), this.config.policy.windowDays, at);
        this.statsCache = { at, stats };
        return stats;
    }
    policyFor(ruleId) {
        const stat = this.ruleStats().find((item) => item.ruleId === ruleId);
        return decidePolicy(ruleId, stat, this.config.policy);
    }
    /**
     * 跑一轮决策标注（P1）。
     *
     * 只回填还没有 outcome 的审计；标注失败绝不影响主链路（门禁、提醒照常）。
     */
    async runLabeling() {
        if (!this.config.policy.enabled)
            return;
        const at = now();
        try {
            const updates = labelDecisions({
                audits: this.store.listAudit(),
                blockers: this.store.listBlockers(),
                dispatches: this.store.listDispatches(),
                notices: this.store.listProgressNotices(),
                now: at,
                standard: this.config.policy.standard,
            });
            for (const update of updates) {
                await this.store.updateAudit(update.auditId, {
                    outcome: update.outcome,
                    outcomeRule: update.outcomeRule,
                    outcomeAt: update.outcomeAt,
                });
            }
            if (updates.length > 0) {
                this.statsCache = null;
                this.queueEmit();
            }
        }
        catch {
            // 标注是旁路，坏掉也不能影响门禁/提醒
        }
        this.lastLabelAt = at;
    }
    /** 面板用的准确率视图：规则元信息 + 统计 + 当前模式，一次给全。 */
    policyStatsView(butlerSessionId) {
        const at = now();
        const stats = butlerSessionId
            ? computeStats(this.store.listAudit().filter((entry) => entry.sessionId && this.canManageWorker(butlerSessionId, entry.sessionId)), this.config.policy.windowDays, at)
            : this.ruleStats();
        return {
            generatedAt: at,
            windowDays: this.config.policy.windowDays,
            standard: this.config.policy.standard,
            minSamples: this.config.policy.minSamples,
            rules: stats.map((stat) => {
                const meta = ruleMeta(stat.ruleId);
                const decision = decidePolicy(stat.ruleId, stat, this.config.policy);
                return {
                    ruleId: stat.ruleId,
                    label: meta?.label ?? stat.ruleId,
                    group: meta?.group ?? 'other',
                    fpBasis: meta?.fpBasis ?? '',
                    n: stat.n,
                    tp: stat.tp,
                    fp: stat.fp,
                    fn: stat.fn,
                    unknown: stat.unknown,
                    precision: stat.precision,
                    precisionLB: stat.precisionLB,
                    mode: decision.mode,
                    reason: decision.reason,
                    lastAt: stat.lastAt,
                };
            }),
        };
    }
    intentFor(sessionId) {
        let map = this.intents.get(sessionId);
        if (!map) {
            map = new Map();
            this.intents.set(sessionId, map);
        }
        return map;
    }
    riskContext(agent) {
        const sessionId = String(agent.id);
        const cwd = String(agent?.session?.header?.cwd ?? this.defaultCwd());
        const currentDispatch = this.store.currentDispatch(sessionId);
        const project = (currentDispatch && this.store.getProject(currentDispatch.workspaceKey)) ??
            this.currentProjectForSession(sessionId, cwd);
        const gated = Boolean(currentDispatch && this.planRequired(currentDispatch));
        const plan = currentDispatch ? this.store.approvedPlan(currentDispatch.id) : undefined;
        return {
            projectRoot: project.cwd,
            cwd,
            gated,
            policy: gated ? 'plan' : 'whitelist',
            plan,
            allowReadOnlyBash: this.config.planReview.allowReadOnlyBash,
        };
    }
    /**
     * §4.4：派发时与当前都是计划审查，这个 dispatch 才要求计划。
     * 项目取 dispatch 自己的 workspaceKey：新开的 session 还没进 store，不能按 session 反查。
     */
    planRequired(dispatch) {
        const project = this.store.getProject(dispatch.workspaceKey);
        return planRequiredFor(dispatch, project
            ? this.projectForButler(project, dispatch.fromButlerSessionId)
            : undefined);
    }
    /** §7.3：没有进行中的管家派发 = 手动 session，审批完全交给原生流程。 */
    hasActiveDispatch(sessionId) {
        return Boolean(this.store.currentDispatch(sessionId));
    }
    classify(agent, toolName, args) {
        const context = this.riskContext(agent);
        const result = classifyTool(toolName, args, context);
        return {
            toolName,
            callId: undefined,
            argsSummary: summarizeArgs(toolName, args),
            risk: result.risk,
            gated: context.gated,
            policy: context.policy,
            planId: result.planId,
            planItemId: result.planItemId,
            deny: result.deny,
            reason: result.reason,
            review: result.review,
            flags: result.flags,
        };
    }
    /**
     * 规则判不了的 bash 交给管家模型看一眼：没风险就放行并写审计；有风险或审查失败返回 false，
     * 由调用方按原流程拒绝 / 转用户。只在管家派发的任务里调用。
     */
    async reviewBash(agent, exec, intent) {
        if (!this.config.bashReview.enabled || !intent.review)
            return false;
        if (intent.toolName !== 'bash' && intent.toolName !== 'pwsh')
            return false;
        const command = String(exec?.arguments?.command ?? '').trim();
        if (!command)
            return false;
        const context = this.riskContext(agent);
        const verdict = await this.bashReviewer.review(agent, {
            command,
            mode: intent.review,
            cwd: context.cwd ?? context.projectRoot,
            projectRoot: context.projectRoot,
            flags: intent.flags ?? [],
        }, exec?.signal);
        const sessionId = String(agent.id);
        await this.store.appendAudit({
            sessionId,
            kind: 'approval',
            action: verdict.allow
                ? 'bash_review_allow'
                : verdict.failed
                    ? 'bash_review_failed'
                    : 'bash_review_deny',
            risk: verdict.allow ? 'low' : 'high',
            decision: verdict.allow ? 'allowed-once' : 'escalated',
            by: 'butler-auto',
            toolName: intent.toolName,
            callId: intent.callId,
            argsSummary: intent.argsSummary,
            // P1：拒绝是一次自动决策，要进台账；允许不单独成规则（漏报方向由 L3 反查）
            ...(verdict.allow ? {} : { ruleId: 'bash_deny' }),
            note: `${intent.review === 'readonly' ? '只读审查' : '危险审查'}：${verdict.reason}`,
        });
        if (!verdict.allow) {
            // 转给用户的理由只写管家给出的具体危险，或者说清楚是审查没跑成；不再写「含 shell 元字符」这类规则名。
            intent.reason = verdict.failed
                ? `管家没能完成审查（${verdict.reason}），无法确认是否危险，请你判断`
                : intent.deny
                    ? `${intent.reason ?? '先交计划'}；管家审查：${verdict.reason}`
                    : `危险原因：${verdict.reason}`;
            return false;
        }
        intent.risk = 'low';
        intent.deny = false;
        intent.reason = `管家审查放行：${verdict.reason}`;
        await this.store.putApproval({
            id: shortId('apv'),
            sessionId,
            toolName: intent.toolName,
            callId: intent.callId,
            argsSummary: intent.argsSummary,
            risk: 'low',
            reason: intent.reason,
            status: 'auto_approved',
            decidedBy: 'butler-auto',
            createdAt: now(),
            decidedAt: now(),
        });
        this.queueEmit();
        return true;
    }
    /**
     * `job_kill` 的归属判定：只有「本会话启动的 job」免审批。
     *
     * 宿主 `ctx.jobs.get(id, caller)` 自带 owner 围栏——别人的或不存在 job 会抛错，
     * 所以这里不需要自己维护 job→session 表。拿不到 job registry 时返回否定结论：
     * 读不到归属就要求审批，绝不把「未知」当成「属于本会话」。
     */
    jobKillVerdict(sessionId, jobId) {
        if (!jobId)
            return { allow: false, reason: 'job_kill 缺少 job_id' };
        let jobs;
        try {
            jobs = typeof this.ctx.get === 'function' ? this.ctx.get('jobs') : this.ctx.jobs;
        }
        catch {
            jobs = undefined;
        }
        if (!jobs || typeof jobs.get !== 'function') {
            return {
                allow: false,
                reason: '宿主没有暴露 job registry，无法确认该 job 属于本会话，需要审批',
            };
        }
        try {
            const job = jobs.get(jobId, sessionId);
            if (job && String(job.owner ?? '') === sessionId)
                return { allow: true };
        }
        catch {
            // 别人的 job / 不存在的 id：get 会直接抛错，按「不属于本会话」处理。
        }
        return { allow: false, reason: '该 job 不属于本会话' };
    }
    /** 本会话是否已经批准过同一 MCP 工具（同 server 同方法）。 */
    mcpAlreadyApproved(sessionId, toolName) {
        if (!this.config.mcp.batchApprove)
            return false;
        if (!mcpParts(toolName))
            return false;
        return this.store
            .listApprovals()
            .some((approval) => approval.sessionId === sessionId &&
            !approval.requestSessionId &&
            approval.toolName === toolName &&
            (approval.status === 'user_approved' || approval.status === 'auto_approved'));
    }
    // tool/result 和下一次 gate 都会移除或替换 intent，授权只属于这次执行。
    sandboxConsents = new WeakMap();
    async gate(agent, exec, next) {
        const downstream = await next();
        if (this.isButlerAgent(agent))
            return downstream;
        if (!this.hasActiveDispatch(String(agent.id)))
            return downstream;
        const toolName = String(exec.name ?? '');
        const args = exec.arguments ?? {};
        const intent = this.classify(agent, toolName, args);
        intent.callId = exec.callId ? String(exec.callId) : undefined;
        if (intent.callId)
            this.intentFor(String(agent.id)).set(intent.callId, intent);
        if (downstream?.kind === 'deny' || downstream?.kind === 'cancel')
            return downstream;
        if (intent.deny) {
            if (args.sandbox_permissions === undefined && await this.reviewBash(agent, exec, intent)) {
                return downstream ?? { kind: 'allow' };
            }
            return {
                kind: 'deny',
                reason: intent.reason ?? `${toolName} blocked by SuperAgent plan gate`,
            };
        }
        // worker 杀掉「自己这个会话启动的」job 不需要逐次审批；别人的 job（或读不到归属）
        // 仍然要求审批。只针对 job_kill，不能顺带放行 bash/write 等其它工具。
        if (toolName === 'job_kill') {
            const verdict = this.jobKillVerdict(String(agent.id), String(args?.job_id ?? '').trim());
            if (verdict.allow)
                return downstream ?? { kind: 'allow' };
            return { kind: 'ask', reason: verdict.reason ?? '该 job 不属于本会话' };
        }
        if (downstream?.kind === 'ask')
            return downstream;
        const mode = args.sandbox_permissions;
        if ((mode === 'workspace-write' || mode === 'danger-full-access') &&
            ['bash', 'pwsh', 'write', 'edit'].includes(toolName) &&
            typeof args.justification === 'string' && args.justification.trim() &&
            intent.callId && exec.agent === agent && exec.signal && !exec.signal.aborted) {
            const turn = this.runtimes.get(agent.id)?.openTurnStartSeq;
            const dispatch = this.store.currentDispatch(agent.id);
            if (turn != null && dispatch) {
                const gateReason = `仅本次 ${toolName} 调用：同时允许执行操作和使用沙箱模式 ${mode}。理由：${args.justification}`;
                this.sandboxConsents.set(intent, {
                    exec, argumentsJson: JSON.stringify(args), signal: exec.signal, turn, dispatchId: dispatch.id, gateReason,
                    nativeReason: `escalate sandbox to ${mode}: ${args.justification}`,
                    phase: 'gate',
                });
                return { kind: 'ask', reason: gateReason };
            }
        }
        // I-31(c)：同 server 同方法在本会话内已经批准过，就不再逐次问。
        // 依据是**已落盘的审批记录**（不是内存），重启后依然有效。
        if (mcpParts(toolName) && this.mcpAlreadyApproved(String(agent.id), toolName)) {
            await this.store.appendAudit({
                sessionId: String(agent.id),
                kind: 'approval',
                action: 'mcp_batch_allow',
                by: 'butler-auto',
                toolName,
                risk: intent.risk,
                note: `${toolName}：本会话已批准过同类调用，按批量放行`,
            });
            return downstream ?? { kind: 'allow' };
        }
        if (intent.risk === 'high' || intent.risk === 'unknown') {
            if (await this.reviewBash(agent, exec, intent))
                return downstream ?? { kind: 'allow' };
            return {
                kind: 'ask',
                reason: intent.reason ?? `${toolName} requires approval`,
            };
        }
        return downstream ?? { kind: 'allow' };
    }
    routeApproval(request, next) {
        const agent = request?.agent;
        if (!agent || this.disposed || this.isButlerAgent(agent))
            return next();
        if (this.isRootAgent(agent))
            return this.answerApproval(agent, request, next);
        // 只沿宿主标记的子任务溯源，普通 fork 的 parentSession 不能授予管家审批权。
        let owner = agent;
        const visited = new Set();
        while (owner?.session?.header?.origin === 'subagent') {
            if (visited.has(owner.id))
                return next();
            visited.add(owner.id);
            owner = this.agentOf(owner.session.header.parentSession);
        }
        if (!this.isRootAgent(owner) || this.isButlerAgent(owner) || !this.hasActiveDispatch(owner.id)) {
            return next();
        }
        const toolName = String(request.toolName ?? 'unknown');
        const call = this.runtimes.get(agent.id)?.toolCalls.get(request.callId);
        const args = call?.name === toolName ? summarizeArgs(toolName, call.args) : '';
        return this.holdApproval(owner, request, {
            toolName,
            callId: request.callId,
            argsSummary: `子任务 ${agent.id}${args ? ` · ${args}` : ''}`,
            risk: 'unknown',
            gated: false,
            policy: 'whitelist',
        });
    }
    async answerApproval(agent, request, next) {
        if (this.isButlerAgent(agent) || !this.isRootAgent(agent))
            return next();
        const sessionId = String(agent.id);
        if (!this.hasActiveDispatch(sessionId))
            return next();
        const callId = request?.callId ? String(request.callId) : '';
        let intent = callId ? this.intentFor(sessionId).get(callId) : undefined;
        if (!intent && callId) {
            const runtime = this.runtimes.get(sessionId);
            const call = runtime?.toolCalls.get(callId);
            if (call) {
                intent = this.classify(agent, call.name, call.args);
                intent.callId = callId;
                this.intentFor(sessionId).set(callId, intent);
            }
        }
        if (!intent || (request?.toolName && request.toolName !== intent.toolName)) {
            if (intent)
                this.sandboxConsents.delete(intent);
            // Unknown request: always route to the user, never guess.
            return this.holdApproval(agent, request, {
                toolName: String(request?.toolName ?? 'unknown'),
                argsSummary: '（未能关联到工具参数）',
                risk: 'unknown',
                gated: false,
                policy: 'whitelist',
            });
        }
        if (intent.deny)
            return 'rejected';
        const consent = this.sandboxConsents.get(intent);
        if (consent) {
            // 同步取走；任何不匹配的后继请求都不能留下可重放的授权。
            this.sandboxConsents.delete(intent);
            if (consent.exec.agent === request.agent && consent.exec.callId === request.callId &&
                consent.exec.name === request.toolName && request.toolName === intent.toolName &&
                request.signal && request.signal === consent.exec.signal && !request.signal.aborted && !consent.signal.aborted &&
                this.runtimes.get(sessionId)?.openTurnStartSeq === consent.turn &&
                this.store.currentDispatch(sessionId)?.id === consent.dispatchId &&
                JSON.stringify(consent.exec.arguments) === consent.argumentsJson) {
                if (consent.phase === 'native' && request.reason === consent.nativeReason)
                    return 'allowed-once';
                if (consent.phase === 'gate' && request.reason === consent.gateReason) {
                    consent.phase = 'waiting';
                    this.sandboxConsents.set(intent, consent);
                    const outcome = await this.holdApproval(agent, request, intent);
                    if (this.sandboxConsents.get(intent) === consent) {
                        if (outcome === 'allowed-once')
                            consent.phase = 'native';
                        else
                            this.sandboxConsents.delete(intent);
                    }
                    return outcome;
                }
            }
        }
        // 宿主的工具内部请求和 pre-execute 可共用 callId，但有独立的决策。
        if (String(request?.reason ?? '').startsWith('escalate sandbox to ')) {
            return this.holdApproval(agent, request, { ...intent, risk: 'high' });
        }
        const auto = intent.risk === 'low' &&
            ((intent.policy === 'plan' && Boolean(intent.planItemId)) ||
                (intent.policy === 'whitelist' && Boolean(intent.argsSummary)));
        if (auto) {
            const approval = {
                id: shortId('apv'),
                sessionId,
                toolName: intent.toolName,
                callId: intent.callId,
                argsSummary: intent.argsSummary,
                risk: intent.risk,
                planId: intent.planId,
                planItemId: intent.planItemId,
                reason: intent.reason,
                status: 'auto_approved',
                decidedBy: 'butler-auto',
                createdAt: now(),
                decidedAt: now(),
            };
            await this.store.putApproval(approval);
            await this.store.appendAudit({
                sessionId,
                kind: 'approval',
                action: 'auto_approve',
                risk: intent.risk,
                decision: 'allowed-once',
                by: 'butler-auto',
                planId: intent.planId,
                planItemId: intent.planItemId,
                toolName: intent.toolName,
                callId: intent.callId,
                argsSummary: intent.argsSummary,
            });
            this.queueEmit();
            return 'allowed-once';
        }
        return this.holdApproval(agent, request, intent);
    }
    async holdApproval(agent, request, intent) {
        const sessionId = String(agent.id);
        const requestSessionId = request?.agent?.id;
        const signal = request?.signal;
        if (signal?.aborted || this.disposed)
            return 'cancelled';
        const approval = {
            id: shortId('apv'),
            sessionId,
            toolName: intent.toolName,
            callId: intent.callId ?? request?.callId,
            ...(requestSessionId && requestSessionId !== sessionId ? { requestSessionId } : {}),
            argsSummary: intent.argsSummary,
            risk: intent.risk,
            planId: intent.planId,
            planItemId: intent.planItemId,
            reason: request?.reason ? String(request.reason) : intent.reason,
            status: 'pending',
            createdAt: now(),
        };
        const outcome = new Promise((resolve, reject) => {
            this.approvalWaiters.set(approval.id, { approvalId: approval.id, resolve, reject, signal });
        });
        const onAbort = () => {
            if (!this.approvalWaiters.has(approval.id))
                return;
            void this.settleHeldApproval(approval.id, 'cancelled', 'system', 'signal aborted')
                .catch(error => console.warn('[superagent-butler] 未能记录审批取消', approval.id, error));
        };
        try {
            await this.store.putApproval(approval);
            if (signal?.aborted)
                onAbort();
            if (this.approvalWaiters.has(approval.id)) {
                signal?.addEventListener('abort', onAbort, { once: true });
                this.queueEmit();
                void this.evaluateSession(sessionId);
            }
            return await outcome;
        }
        finally {
            signal?.removeEventListener('abort', onAbort);
            this.approvalWaiters.delete(approval.id);
        }
    }
    settlingApprovals = new Set();
    async settleHeldApproval(id, status, by, note) {
        this.settlingApprovals.add(id);
        try {
            const waiter = this.approvalWaiters.get(id);
            if (waiter) {
                this.approvalWaiters.delete(id);
                const outcome = status === 'user_approved' ? 'allowed-once'
                    : status === 'user_rejected' ? 'rejected' : 'cancelled';
                waiter.resolve(outcome);
            }
            await this.finishApproval(id, status, by, note);
        }
        finally {
            this.settlingApprovals.delete(id);
        }
    }
    async decideApproval(approvalId, decision, by = 'user', note) {
        if (this.settlingApprovals.has(approvalId))
            return { ok: false, message: '该审批正在处理。' };
        const approval = this.store.getApproval(approvalId);
        if (!approval)
            return { ok: false, message: 'approval 不存在' };
        const expired = { ok: false, reason: 'approval_expired', message: '审批已失效，请让 worker 重新发起操作。' };
        if (approval.status === 'expired')
            return expired;
        if (approval.status !== 'pending')
            return { ok: false, message: `approval 已是 ${approval.status}` };
        const waiter = this.approvalWaiters.get(approvalId);
        if (!waiter) {
            await this.settleHeldApproval(approvalId, 'expired', 'system', expired.message);
            return expired;
        }
        if (waiter.signal?.aborted) {
            await this.settleHeldApproval(approvalId, 'cancelled', 'system', 'signal aborted');
            return { ok: false, message: '宿主已取消这次审批。' };
        }
        await this.settleHeldApproval(approvalId, decision === 'allow' ? 'user_approved' : 'user_rejected', by, note);
        return { ok: true, message: decision === 'allow' ? '已允许一次' : '已拒绝' };
    }
    async finishApproval(approvalId, status, by, note) {
        const approval = this.store.getApproval(approvalId);
        if (!approval)
            return;
        approval.status = status;
        approval.decidedBy = by;
        approval.decisionNote = note;
        approval.decidedAt = now();
        await this.store.putApproval(approval);
        await this.resolveBlockersBy((blocker) => blocker.relatedApprovalId === approvalId, status === 'expired' ? note ?? '审批已失效，请让 worker 重试' : '审批已处理');
        await this.store.appendAudit({
            sessionId: approval.sessionId,
            kind: 'approval',
            action: status,
            risk: approval.risk,
            decision: status,
            by,
            planId: approval.planId,
            planItemId: approval.planItemId,
            toolName: approval.toolName,
            callId: approval.callId,
            argsSummary: approval.argsSummary,
            note,
        });
        this.queueEmit();
    }
    /** 收到提问就落盘（I-36 A）：重启后据此知道「有这么个提问没答」。 */
    async rememberPendingQuestion(input) {
        const items = this.store
            .listPendingQuestions()
            .filter((item) => item.callId !== input.callId);
        items.push({
            callId: input.callId,
            sessionId: input.sessionId,
            at: now(),
            questions: (input.questions ?? []).map((question) => ({
                id: question?.id,
                question: question?.question,
                header: question?.header,
                options: (question?.options ?? []).map((option) => ({
                    label: option?.label,
                    description: option?.description,
                })),
            })),
        });
        await this.store.savePendingQuestions(items.slice(-50));
    }
    /** 已答/已取消：从落盘记录里摘掉。 */
    async forgetPendingQuestion(callId) {
        const items = this.store.listPendingQuestions().filter((item) => item.callId !== callId);
        await this.store.savePendingQuestions(items);
    }
    /**
     * 标记「只能到界面回答」（I-36 A）。
     *
     * 触发：本进程不持有该提问句柄（重启后 / 非本进程发起），宿主 answer() 又拒绝。
     * 效果：落盘记录标 needsUiAnswer，对应卡点写进 evidence 并改 neededAction，
     * 面板/明细页可见——绝不静默。
     */
    async markQuestionNeedsUiAnswer(callId, reason) {
        const items = this.store.listPendingQuestions();
        const index = items.findIndex((item) => item.callId === callId);
        if (index >= 0 && !items[index].needsUiAnswer) {
            items[index] = { ...items[index], needsUiAnswer: true };
            await this.store.savePendingQuestions(items);
        }
        for (const blocker of this.store.listBlockers()) {
            if (blocker.relatedCallId !== callId)
                continue;
            if (blocker.status !== 'open' && blocker.status !== 'notified')
                continue;
            const evidence = { ...(blocker.evidence ?? {}), needsUiAnswer: true, needsUiAnswerReason: reason };
            blocker.evidence = evidence;
            blocker.neededAction = '该提问只能到界面上回答（管家代答通道够不着）';
            await this.store.putBlocker(blocker);
        }
        this.queueEmit();
    }
    async answerQuestion(agent, request, next) {
        if (this.isButlerAgent(agent) || !this.isRootAgent(agent))
            return next();
        const sessionId = String(agent.id);
        const callId = String(request?.wait?.callId ?? '');
        if (!callId)
            return next();
        const questions = Array.isArray(request?.questions) ? request.questions : [];
        const planIntent = questions.find((item) => item?.intent?.kind === 'plan-review');
        if (planIntent) {
            const current = this.store.currentDispatch(sessionId);
            const plan = {
                id: shortId('plan'),
                sessionId,
                dispatchId: current?.id ?? `native_${callId}`,
                title: firstLine(String(planIntent.question ?? '计划审查'), 80),
                markdown: String(planIntent.detail ?? ''),
                scope: { items: [] },
                status: 'pending_review',
                submittedAt: now(),
                source: 'native_plan_mode',
            };
            await this.store.putPlan(plan);
            this.nativePlanQuestions.set(plan.id, {
                callId,
                questionId: String(planIntent.id ?? 'plan'),
                approve: String(planIntent.intent?.approve ?? 'Approve'),
            });
            await this.rememberPendingQuestion({ callId, sessionId, questions });
            this.queueEmit();
            void this.evaluateSession(sessionId);
            return new Promise((resolve, reject) => {
                this.questionWaiters.set(callId, {
                    callId,
                    sessionId,
                    resolve,
                    reject,
                    signal: request?.signal,
                });
                if (request?.signal) {
                    request.signal.addEventListener('abort', () => {
                        const waiter = this.questionWaiters.get(callId);
                        if (waiter) {
                            this.questionWaiters.delete(callId);
                            const runtime = this.runtimes.get(waiter.sessionId);
                            runtime?.questions.delete(callId);
                            void this.resolveBlockersBy((blocker) => blocker.relatedCallId === callId, '问题已取消');
                            waiter.reject(new Error('question aborted'));
                        }
                    }, { once: true });
                }
            });
        }
        await this.rememberPendingQuestion({ callId, sessionId, questions });
        const runtime = this.runtimes.get(sessionId) ?? (await this.ensureRuntime(sessionId));
        runtime.questions.set(callId, { callId, questions, at: now(), state: 'open' });
        return new Promise((resolve, reject) => {
            this.questionWaiters.set(callId, {
                callId,
                sessionId,
                resolve,
                reject,
                signal: request?.signal,
            });
            if (request?.signal) {
                request.signal.addEventListener('abort', () => {
                    const waiter = this.questionWaiters.get(callId);
                    if (waiter) {
                        this.questionWaiters.delete(callId);
                        void this.resolveBlockersBy((blocker) => blocker.relatedCallId === callId, '问题已取消');
                        waiter.reject(new Error('question aborted'));
                    }
                }, { once: true });
            }
            void this.evaluateSession(sessionId);
        });
    }
    async answerQuestionByCall(callId, answer, by = 'user') {
        // 既接受「结构化批次」，也接受管家给的一句话（下面按问题 id 归一）
        const rawText = typeof answer === 'string' ? answer : String(answer?.text ?? answer?.rawText ?? '');
        const waiter = this.questionWaiters.get(callId);
        if (waiter) {
            this.questionWaiters.delete(callId);
            const runtime = this.runtimes.get(waiter.sessionId);
            const pending = runtime?.questions.get(callId);
            runtime?.questions.delete(callId);
            // I-36：按问题自己的 id 组包（answer 传进来的是原始文本时在这里归一）
            const payload = Array.isArray(answer?.answers)
                ? answer
                : answerForQuestions(pending?.questions, rawText);
            waiter.resolve(payload);
            await this.forgetPendingQuestion(callId);
            await this.resolveBlockersBy((blocker) => blocker.relatedCallId === callId, '问题已回答');
            this.scheduleEvaluate(waiter.sessionId);
            await this.store.appendAudit({
                kind: 'blocker',
                action: 'answer_question',
                decision: 'answered',
                by,
                callId,
            });
            this.queueEmit();
            return { ok: true, message: '已回答' };
        }
        const blocker = this.store
            .listBlockers()
            .find((item) => item.relatedCallId === callId &&
            (item.status === 'open' || item.status === 'notified'));
        if (!blocker)
            return { ok: false, message: '问题不存在或已处理' };
        const agent = await this.resolveAgentFor(blocker.sessionId);
        if (!agent)
            return { ok: false, message: 'session 无法恢复' };
        try {
            // I-36：`answer()` 只对 **continued**（超时后转后续轮次）的提问有效，
            // 找不到就 `return false` 且不抛错。以前忽略返回值 → 报「已回答」但什么都没发生。
            const payload = Array.isArray(answer?.answers)
                ? answer
                : answerForQuestions(blocker.evidence?.questions, rawText);
            const accepted = await this.ctx.userQuestions.answer(agent, callId, payload);
            if (accepted === false) {
                // I-36 A：本进程不持有这个提问 → 落盘标记 + 卡点标「到界面回答」，不清卡点。
                await this.markQuestionNeedsUiAnswer(callId, '本进程没有持有该提问的应答句柄（重启前发起或非本进程发起）');
                // 绝不能当成功：不清卡点、返回可执行的原因。
                await this.store.appendAudit({
                    sessionId: blocker.sessionId,
                    kind: 'blocker',
                    action: 'answer_question_failed',
                    decision: 'not_pending',
                    by,
                    callId,
                    note: '该提问不是「continued」状态，宿主拒绝；提问仍在前台等待，需在界面上回答或取消提问',
                });
                return {
                    ok: false,
                    reason: 'question_not_held',
                    message: '该提问不由本进程持有（可能是重启前发起的），管家代答送不进去。请在界面上直接回答；卡点已标注「到界面回答」，并带上提问正文与选项。',
                };
            }
            await this.resolveBlockersBy((item) => item.relatedCallId === callId, '问题已回答');
            await this.store.appendAudit({
                sessionId: blocker.sessionId,
                kind: 'blocker',
                action: 'answer_question',
                decision: 'answered',
                by,
                callId,
            });
            this.queueEmit();
            return { ok: true, message: '已回答' };
        }
        catch (error) {
            return { ok: false, message: asText(error) };
        }
    }
    async resolveAgentFor(sessionId) {
        const live = this.agentOf(sessionId);
        if (live)
            return live;
        try {
            const result = await this.ctx.sessionController.resolveAgent(sessionId);
            return result?.agent;
        }
        catch {
            return undefined;
        }
    }
    async resolveBlockersBy(predicate, resolution) {
        for (const blocker of this.store.listBlockers()) {
            if (!predicate(blocker))
                continue;
            if (blocker.status !== 'open' && blocker.status !== 'notified')
                continue;
            blocker.status = 'auto_resolved';
            blocker.resolvedAt = now();
            blocker.resolution = resolution;
            await this.store.putBlocker(blocker);
        }
        this.queueEmit();
    }
    async submitPlan(agent, args) {
        const sessionId = String(agent.id);
        const title = String(args?.title ?? '').trim();
        const markdown = String(args?.plan ?? '').trim();
        const scope = normalizeScope(args?.scope);
        // R1：派发可能因为上一轮报错变成 error / failed，此时 currentDispatch 仍然找得到
        // （error 算进行中）；就算已经 failed，也要回退到这条派发记录，不能让方案静默消失。
        const current = this.store.currentDispatch(sessionId) ?? this.store.latestDispatch(sessionId);
        const finished = current != null &&
            (current.status === 'completed' ||
                current.status === 'superseded' ||
                current.status === 'reassigned');
        const needsReview = Boolean(current) && !finished && this.planRequired(current);
        if (!needsReview) {
            // R2：不需要审查也要把正文落盘，并让派发方知道方案在哪。
            if (!title || !markdown) {
                return {
                    status: 'not_required',
                    reason: !current
                        ? 'manual_session'
                        : finished
                            ? 'dispatch_finished'
                            : current.modeAtDispatch !== 'plan_review'
                                ? 'dispatch_started_in_gate_confirm'
                                : 'gate_confirm',
                    stored: false,
                };
            }
            const reason = !current
                ? 'manual_session'
                : finished
                    ? 'dispatch_finished'
                    : current.modeAtDispatch !== 'plan_review'
                        ? 'dispatch_started_in_gate_confirm'
                        : 'gate_confirm';
            const stored = await this.recordSkippedPlan(sessionId, current, { title, markdown, scope }, reason);
            return { status: 'not_required', reason, planId: stored.id, stored: true };
        }
        const existing = this.store.approvedPlan(current.id);
        if (existing)
            return { status: 'already_approved', planId: existing.id };
        if (!title || !markdown)
            return { error: 'plan 需要 title 和 markdown' };
        if (scope.items.length === 0)
            return { error: 'plan 需要至少一个 scope.items 条目' };
        for (const plan of this.store.listPlans()) {
            if (plan.sessionId === sessionId && plan.status === 'pending_review') {
                plan.status = 'superseded';
                await this.store.putPlan(plan);
                await this.resolveBlockersBy((blocker) => blocker.relatedPlanId === plan.id, '被新计划替代');
            }
        }
        const plan = {
            id: shortId('plan'),
            sessionId,
            dispatchId: current.id,
            title,
            markdown,
            scope,
            status: 'pending_review',
            submittedAt: now(),
            source: 'butler_submit_plan',
        };
        await this.store.putPlan(plan);
        await this.store.appendAudit({
            sessionId,
            kind: 'plan',
            action: 'submit',
            planId: plan.id,
            note: title,
        });
        this.queueEmit();
        void this.evaluateSession(sessionId);
        return { status: 'pending_review', planId: plan.id };
    }
    /**
     * R2：不需要审查的方案也要落盘。
     *
     * 之前 not_required 直接返回，方案正文只存在于工具参数里——工具调用一过就没了。
     * 现在写进 plans 表（status=skipped），并给派发方发一条带 planId 的通知。
     */
    async recordSkippedPlan(sessionId, dispatch, input, reason) {
        const plan = {
            id: shortId('plan'),
            sessionId,
            dispatchId: dispatch?.id ?? '',
            title: input.title,
            markdown: input.markdown,
            scope: input.scope,
            status: 'skipped',
            submittedAt: now(),
            source: 'butler_submit_plan',
        };
        await this.store.putPlan(plan);
        await this.store.appendAudit({
            sessionId,
            kind: 'plan',
            action: 'submit_skipped',
            planId: plan.id,
            note: `${reason}: ${input.title}`,
        });
        const title = this.store.getSession(sessionId)?.title ?? sessionId.slice(0, 8);
        const notice = this.progressNotice(sessionId, `${title}：提交了方案（不需要审查）`, `${planExcerpt(plan, 200)}｜planId ${plan.id}｜原因 ${reason}`, { category: 'dispatch' });
        await this.injectButlerNotice({
            text: [
                // I-33(4)：不能只留一句系统提示。要说清「不阻塞」+ 方案在哪 + 规模。
                `【SuperAgent 进度】本次不阻塞：${title} 提交了方案（${reason}）`,
                `- ${planSummary(plan)}`,
                `- ${truncate(planExcerpt(plan, 160), 200)}`,
                `- 方案已落盘：planId ${plan.id}（侧栏「明细」可看全文）`,
            ].join('\n'),
            source: noticeSource(notice),
            butlerSessionId: dispatch?.fromButlerSessionId,
        });
        this.queueEmit();
        return plan;
    }
    async reviewPlan(planId, decision, feedback, by = 'user') {
        const plan = this.store.getPlan(planId);
        if (!plan)
            return { ok: false, message: '计划不存在' };
        if (plan.status !== 'pending_review') {
            return { ok: false, message: `计划已是 ${plan.status}` };
        }
        plan.status =
            decision === 'approve'
                ? 'approved'
                : decision === 'changes'
                    ? 'changes_requested'
                    : 'rejected';
        plan.feedback = feedback;
        plan.reviewedAt = now();
        plan.reviewedBy = by === 'butler-chat' ? 'butler-chat' : 'user';
        await this.store.putPlan(plan);
        await this.resolveBlockersBy((blocker) => blocker.relatedPlanId === plan.id, decision === 'approve' ? '计划已批准' : '计划已驳回');
        const native = this.nativePlanQuestions.get(plan.id);
        if (native) {
            this.nativePlanQuestions.delete(plan.id);
            const waiter = this.questionWaiters.get(native.callId);
            if (waiter) {
                this.questionWaiters.delete(native.callId);
                const answer = decision === 'approve'
                    ? { answers: [{ id: native.questionId, selected: [native.approve] }] }
                    : {
                        answers: [
                            {
                                id: native.questionId,
                                selected: [],
                                custom: feedback ?? (decision === 'changes' ? 'keep planning' : 'rejected'),
                            },
                        ],
                    };
                waiter.resolve(answer);
            }
            await this.store.appendAudit({
                sessionId: plan.sessionId,
                kind: 'plan',
                action: decision,
                decision: plan.status,
                by,
                planId: plan.id,
                note: feedback,
            });
            this.queueEmit();
            return {
                ok: true,
                message: decision === 'approve' ? '已批准原生计划' : '已退回原生计划',
            };
        }
        const message = decision === 'approve'
            ? `【管家】计划已批准（${plan.title}）。按 scope 执行；高风险/计划外仍需审批。`
            : decision === 'changes'
                ? `【管家】计划需要修改（${plan.title}）：${feedback ?? '请补充/调整后重新提交'}`
                : `【管家】计划被驳回（${plan.title}）：${feedback ?? '请停止该任务'}`;
        await this.sendToSession(plan.sessionId, message);
        await this.store.appendAudit({
            sessionId: plan.sessionId,
            kind: 'plan',
            action: decision,
            decision: plan.status,
            by,
            planId: plan.id,
            note: feedback,
        });
        this.queueEmit();
        return { ok: true, message };
    }
    async setMode(projectKey, mode, butlerSessionId) {
        const previous = this.modeUpdates.get(projectKey) ?? Promise.resolve();
        const update = previous.catch(() => undefined).then(() => this.updateMode(projectKey, mode, butlerSessionId));
        this.modeUpdates.set(projectKey, update);
        try {
            return await update;
        }
        finally {
            if (this.modeUpdates.get(projectKey) === update)
                this.modeUpdates.delete(projectKey);
        }
    }
    async updateMode(projectKey, mode, butlerSessionId) {
        const existing = this.store.getProject(projectKey);
        if (!existing)
            return { ok: false, message: '项目不存在' };
        const project = { ...existing };
        if (butlerSessionId) {
            await this.listSessions();
            const hasWorker = this.store.listDispatches().some((dispatch) => dispatch.workspaceKey === projectKey && this.ownsDispatch(butlerSessionId, dispatch));
            if (!hasWorker && this.store.getSession(butlerSessionId)?.projectKey !== projectKey) {
                return { ok: false, error: 'project_not_owned', message: '只能切换自己 worker 所属项目或管家工作区的模式' };
            }
        }
        const plansToCancel = mode === 'gate_confirm' ? this.store.listPlans().filter((plan) => {
            if (plan.status !== 'pending_review')
                return false;
            const dispatch = this.store.getDispatch(plan.dispatchId);
            if (butlerSessionId && (!dispatch || !this.ownsDispatch(butlerSessionId, dispatch)))
                return false;
            const session = this.store.getSession(plan.sessionId);
            return (dispatch?.workspaceKey ?? session?.projectKey) === projectKey;
        }) : [];
        const modeChanged = this.projectForButler(project, butlerSessionId).mode !== mode ||
            (!butlerSessionId && Boolean(project.butlerModes));
        if (!modeChanged && plansToCancel.length === 0)
            return { ok: true, message: '模式未变' };
        if (butlerSessionId) {
            project.butlerModes = { ...project.butlerModes, [butlerSessionId]: mode };
        }
        else {
            project.mode = mode;
            delete project.butlerModes;
        }
        await this.store.putProject(project);
        for (const storedPlan of plansToCancel) {
            const plan = { ...storedPlan, status: 'cancelled' };
            await this.store.putPlan(plan);
            await this.resolveBlockersBy((blocker) => blocker.relatedPlanId === plan.id, '模式切换到卡点确认');
            await this.sendToSession(plan.sessionId, '【管家】当前任务已切换到卡点确认模式；计划不再阻塞，可直接执行。');
        }
        await this.store.appendAudit({
            kind: 'mode',
            action: mode,
            decision: mode,
            by: butlerSessionId ? 'butler-chat' : 'user',
            sessionId: butlerSessionId,
            note: projectKey,
        });
        this.queueEmit();
        return { ok: true, message: `已切换到 ${mode}` };
    }
    async dispatchCandidates(text, workspaceKey, cwd, butlerSessionId) {
        const directory = await this.dispatchDirectory(text, workspaceKey, cwd, butlerSessionId);
        if (!directory) {
            return {
                kind: 'clarify',
                reason: 'workspace_ambiguous',
                projects: this.store.listProjects().filter((project) => !butlerSessionId ||
                    this.store.listDispatches().some((dispatch) => this.ownsDispatch(butlerSessionId, dispatch) && dispatch.workspaceKey === project.key)),
            };
        }
        const workerCwd = await canonicalPath(directory);
        const project = this.ensureProjectForCwd(workerCwd);
        const sessions = await this.listSessions();
        const archived = new Set((() => {
            try {
                return this.ctx.workspaceRegistry?.archivedSessionIds ?? [];
            }
            catch {
                return [];
            }
        })());
        const routerSessions = [];
        for (const session of sessions) {
            if (butlerSessionId && !this.canManageWorker(butlerSessionId, session.sessionId))
                continue;
            if (!session.cwd)
                continue;
            // §9.4：外部来源只读，不进候选（否则管家会把任务派给送不进去的会话）
            if (this.sources.ownerOf(session.sessionId).capabilities.send !== true)
                continue;
            const effective = await this.sessionDirectory(this.agentOf(session.sessionId), session.cwd);
            const sessionCwd = await canonicalPath(effective ?? session.cwd);
            const sessionProject = this.ensureProjectForCwd(sessionCwd);
            const runtime = this.runtimes.get(session.sessionId);
            const hardStatus = this.hardStatusFor(session.sessionId);
            const dispatch = this.store.currentDispatch(session.sessionId);
            routerSessions.push({
                sessionId: session.sessionId,
                title: session.title,
                cwd: sessionCwd,
                projectKey: sessionProject.key,
                isButler: this.isButlerSessionRow(session),
                isRoot: session.origin !== 'subagent' && !session.parentSessionId,
                archived: archived.has(session.sessionId),
                blank: session.blank,
                running: session.running,
                hardStatus,
                lastActivityAt: session.updatedAt,
                queueCount: this.queuedCount(session.sessionId),
                softStatus: runtime?.softStatus ?? this.store.getSession(session.sessionId)?.softStatus,
                recentUserMessages: [],
                openDispatch: dispatch ? { id: dispatch.id, text: dispatch.text } : undefined,
                openBlockerKinds: this.openBlockerKinds(session.sessionId),
            });
        }
        const candidates = buildCandidates({
            projectKey: project.key,
            sessions: butlerSessionId ? routerSessions.filter(session => session.cwd === workerCwd) : routerSessions,
            windowDays: this.config.routingWindowDays,
            maxCandidates: this.config.routingMaxCandidates,
            now: now(),
            topicRecentMessages: this.config.topicRecentMessages,
        });
        const explicit = parseExplicitTarget(text, routerSessions.map((session) => ({ sessionId: session.sessionId, title: session.title })));
        if (explicit && !candidates.some((candidate) => candidate.sessionId === explicit)) {
            const target = routerSessions.find((session) => session.sessionId === explicit);
            if (target && target.isRoot && !target.isButler && !target.archived) {
                candidates.unshift({
                    sessionId: target.sessionId,
                    title: target.title,
                    projectKey: target.projectKey ?? project.key,
                    hardStatus: target.hardStatus,
                    lastActivityAt: target.lastActivityAt,
                    queuedCount: target.queueCount,
                    softStatus: target.softStatus,
                    recentUserMessages: [],
                    openDispatch: target.openDispatch,
                    openBlockerKinds: target.openBlockerKinds,
                });
            }
        }
        await Promise.all(candidates.map(async (candidate) => {
            candidate.recentUserMessages = await this.source.readUserMessages(candidate.sessionId, this.config.topicRecentMessages);
        }));
        return {
            kind: 'candidates',
            project: this.projectForButler(project, butlerSessionId),
            workspace: workerCwd,
            explicitTargetId: explicit,
            candidates,
        };
    }
    async sessionDirectory(agent, fallback) {
        if (!agent?.session)
            return fallback;
        const service = typeof this.ctx.get === 'function' ? this.ctx.get('workingDirectory') : this.ctx.workingDirectory;
        return service?.get?.(agent.session) ?? await service?.ensure?.(agent) ?? agent.session.header?.cwd ?? fallback;
    }
    async dispatchDirectory(text, workspaceKey, cwd, butlerSessionId) {
        const agent = butlerSessionId ? this.agentOf(butlerSessionId) : undefined;
        const ownerCwd = butlerSessionId ? await this.sessionDirectory(agent, this.store.getSession(butlerSessionId)?.cwd) : undefined;
        if (cwd) {
            const directory = await canonicalPath(cwd, ownerCwd);
            return await isDirectory(directory) ? directory : undefined;
        }
        if (workspaceKey) {
            const project = this.store.getProject(workspaceKey);
            if (project)
                return project.cwd;
        }
        const explicitPath = parseExplicitPath(text);
        if (explicitPath) {
            const directory = await canonicalPath(explicitPath, ownerCwd);
            if (await isDirectory(directory))
                return directory;
        }
        const mention = parseWorkspaceMention(text, this.workspaceList());
        if (mention)
            return mention.cwd;
        if (ownerCwd) {
            const directory = await canonicalPath(ownerCwd);
            return await isDirectory(directory) ? directory : undefined;
        }
        const recentDispatch = this.store
            .listDispatches()
            .filter((dispatch) => !butlerSessionId || this.ownsDispatch(butlerSessionId, dispatch))
            .sort((a, b) => b.createdAt - a.createdAt)
            .find((dispatch) => dispatch.workspaceKey);
        if (recentDispatch) {
            const project = this.store.getProject(recentDispatch.workspaceKey);
            if (project)
                return project.cwd;
        }
        const projects = this.store.listProjects().filter((project) => !butlerSessionId ||
            this.store.listDispatches().some((dispatch) => this.ownsDispatch(butlerSessionId, dispatch) && dispatch.workspaceKey === project.key));
        if (projects.length === 1)
            return projects[0].cwd;
        const defaultCwd = this.defaultCwd();
        if (await isDirectory(defaultCwd)) {
            return canonicalPath(defaultCwd);
        }
        return undefined;
    }
    /**
     * I-29：把常见的字段误用归一化（`mode`→`kind`、`targetSessionId`→`sessionId`），
     * 但**不放松校验**——归一之后仍然只接受 kind 语义。
     * 报错必须能自我纠正：带上实际收到的键名和最小可用示例。
     */
    normalizeDecision(raw) {
        const input = (raw ?? {});
        const keys = Object.keys(input);
        const kind = input.kind ?? input.mode;
        const sessionId = input.sessionId ?? input.targetSessionId;
        const decision = { ...input, kind, sessionId };
        delete decision.mode;
        delete decision.targetSessionId;
        const received = keys.length > 0 ? keys.join(', ') : '无';
        const example = `新建会话：{"kind":"new","cwd":"/abs/path"}；复用会话：{"kind":"reuse","sessionId":"session-…"}`;
        if (!['new', 'reuse', 'clarify', 'status_query'].includes(String(kind))) {
            return {
                decision,
                error: `decision.kind 必须是 'new' | 'reuse' | 'clarify'（实际收到 ${kind == null ? '空' : JSON.stringify(kind)}；收到键：${received}）。${example}`,
            };
        }
        if (kind === 'new' && input.cwd !== undefined && (typeof input.cwd !== 'string' || !path.isAbsolute(input.cwd))) {
            return {
                decision,
                error: `decision.kind='new' 需要 cwd 绝对路径（收到键：${received}）。${example}`,
            };
        }
        if (kind === 'reuse' && typeof sessionId !== 'string') {
            return {
                decision,
                error: `decision.kind='reuse' 需要 sessionId（不是 targetSessionId；收到键：${received}）。${example}`,
            };
        }
        return { decision };
    }
    modelDispatches = new Set();
    async checkWorkerModel(selection) {
        const { provider, model } = parseModelRoute(selection.modelRoute);
        const llm = typeof this.ctx.get === 'function' ? this.ctx.get('llm') : this.ctx.llm;
        if (!llm?.resolveModelInfo)
            throw new Error('宿主未提供模型目录');
        const info = await llm.resolveModelInfo(provider, model);
        if (!info)
            throw new Error(`模型不可用：${selection.modelRoute}`);
        if (selection.modelTier === 'vision' && !info.inputModalities?.includes('image')) {
            throw new Error(`模型 ${selection.modelRoute} 未声明支持图片输入，请检查 workerModels.vision`);
        }
    }
    async selectWorkerModel(sessionId, selection) {
        const agent = await this.resolveAgentFor(sessionId);
        if (!agent?.model?.select)
            throw new Error(`无法为会话 ${sessionId} 设置模型`);
        if (this.isButlerAgent(agent) || !this.isRootAgent(agent))
            throw new Error('请选择普通 worker 会话');
        const next = parseModelRoute(selection.modelRoute);
        const current = agent.model.current();
        if (current?.provider === next.provider && current.model === next.model)
            return;
        if (agent.status === 'running' || agent.inbox?.hasPending || this.queuedCount(sessionId) > 0) {
            throw new Error('目标 worker 有正在执行或排队的任务，请使用匹配该模型的 worker 或新建会话');
        }
        agent.model.select(next);
    }
    async dispatchExecute(decision, text, fromButlerSessionId, watchdog, route) {
        const normalized = this.normalizeDecision(decision);
        if (normalized.error) {
            return { kind: 'clarify', reason: 'invalid_decision', message: normalized.error };
        }
        decision = normalized.decision;
        if (decision.kind === 'clarify')
            return decision;
        if (decision.kind === 'status_query')
            return decision;
        if (fromButlerSessionId && decision.kind === 'new') {
            const foreign = decision.relatedSessionIds?.find((sessionId) => !this.canManageWorker(fromButlerSessionId, sessionId));
            if (foreign) {
                return { kind: 'clarify', reason: 'worker_not_owned', sessionId: foreign };
            }
        }
        let selection;
        try {
            selection = workerModel(this.config, decision.modelTier);
            if (selection)
                await this.checkWorkerModel(selection);
        }
        catch (error) {
            return { kind: 'clarify', reason: 'worker_model_unavailable', message: asText(error) };
        }
        const lock = decision.kind === 'reuse' ? decision.sessionId : undefined;
        if (lock && this.modelDispatches.has(lock)) {
            return { kind: 'clarify', reason: 'worker_busy', message: '目标 worker 正在接收派发，请重试或新建会话' };
        }
        if (lock)
            this.modelDispatches.add(lock);
        try {
            return await this.dispatchToWorker(decision, text, fromButlerSessionId, watchdog, selection, route);
        }
        finally {
            if (lock)
                this.modelDispatches.delete(lock);
        }
    }
    async dispatchToWorker(decision, text, fromButlerSessionId, watchdog, selection, route) {
        if (decision.kind === 'new') {
            const owner = fromButlerSessionId && this.isButlerSessionRow({ sessionId: fromButlerSessionId });
            if (!decision.cwd && !owner && !route?.cwd && !route?.workspaceKey) {
                return { kind: 'clarify', reason: 'invalid_decision', message: '新建 worker 需要工作目录 cwd。' };
            }
            const directory = decision.cwd ?? await this.dispatchDirectory(text, route?.workspaceKey, route?.cwd, fromButlerSessionId);
            if (!directory)
                return { kind: 'clarify', reason: 'workspace_missing' };
            const canonical = await canonicalPath(directory);
            if (!(await isDirectory(canonical))) {
                return { kind: 'clarify', reason: 'workspace_missing' };
            }
            const project = this.ensureProjectForCwd(canonical);
            if (decision.projectKey && decision.projectKey !== project.key) {
                return { kind: 'clarify', reason: 'workspace_ambiguous' };
            }
            const targetSessionId = await this.source.create(canonical);
            this.sessionsCache = null;
            if (this.modelDispatches.has(targetSessionId))
                return { kind: 'clarify', reason: 'worker_busy' };
            this.modelDispatches.add(targetSessionId);
            try {
                if (selection) {
                    try {
                        await this.selectWorkerModel(targetSessionId, selection);
                    }
                    catch (error) {
                        return { kind: 'clarify', reason: 'worker_model_unavailable', sessionId: targetSessionId, message: asText(error) };
                    }
                }
                await this.source.rename(targetSessionId, firstLine(text, 60));
                const dispatch = await this.startDispatch({
                    selection,
                    text,
                    targetSessionId,
                    cwd: canonical,
                    project,
                    mode: 'new',
                    reason: decision.reason,
                    relatedSessionIds: decision.relatedSessionIds ?? [],
                    fromButlerSessionId,
                    watchdog,
                });
                return {
                    kind: 'reuse',
                    sessionId: targetSessionId,
                    reason: decision.reason,
                    dispatchId: dispatch.id,
                    delivery: dispatch.delivery,
                    ...selection,
                };
            }
            finally {
                this.modelDispatches.delete(targetSessionId);
            }
        }
        // 归一化之后仍可能是别的 kind（例如缺少必填字段被上游放过）：这里兜一层，报错要说清收到什么。
        if (decision.kind !== 'reuse') {
            return {
                kind: 'clarify',
                reason: 'target_ambiguous',
                message: `只接受 decision.kind='reuse' 或 'new'（实际收到 ${JSON.stringify(decision.kind)}）。复用会话请传 {"kind":"reuse","sessionId":"session-…"}。`,
            };
        }
        const sessions = await this.listSessions();
        const target = sessions.find((session) => session.sessionId === decision.sessionId);
        if (!target) {
            return {
                kind: 'clarify',
                reason: 'target_ambiguous',
                message: `decision.sessionId 不在当前候选里（收到 ${JSON.stringify(String(decision.sessionId ?? ''))}）：请先不带 decision 调一次 butler_dispatch 拿候选 sessionId。`,
            };
        }
        if (this.sources.ownerOf(target.sessionId).capabilities.send !== true) {
            return { kind: 'clarify', reason: 'target_read_only' };
        }
        const owner = this.workerOwner(target.sessionId);
        if (fromButlerSessionId && owner && owner !== fromButlerSessionId) {
            return { kind: 'clarify', reason: 'worker_not_owned', sessionId: target.sessionId };
        }
        const targetAgent = this.agentOf(target.sessionId);
        let targetCwd = await this.sessionDirectory(targetAgent, target.cwd);
        if (!targetAgent && fromButlerSessionId) {
            const observed = await this.source.observe(target.sessionId);
            try {
                targetCwd = observed?.projections?.values?.workingDirectory ?? targetCwd;
            }
            finally {
                observed?.[Symbol.dispose]?.();
            }
        }
        targetCwd ??= this.defaultCwd();
        const project = this.ensureProjectForCwd(targetCwd);
        const routerSessions = sessions.map((session) => ({
            sessionId: session.sessionId,
            title: session.title,
            cwd: session.cwd,
            projectKey: session.sessionId === target.sessionId ? project.key : session.cwd ? this.ensureProjectForCwd(session.cwd).key : undefined,
            isButler: this.isButlerSessionRow(session),
            isRoot: session.origin !== 'subagent' && !session.parentSessionId,
            archived: false,
            blank: session.blank,
            running: session.running,
            hardStatus: this.hardStatusFor(session.sessionId),
            lastActivityAt: session.updatedAt,
            queueCount: this.queuedCount(session.sessionId),
            softStatus: this.store.getSession(session.sessionId)?.softStatus,
            recentUserMessages: [],
            openDispatch: this.store.currentDispatch(session.sessionId)
                ? {
                    id: this.store.currentDispatch(session.sessionId).id,
                    text: this.store.currentDispatch(session.sessionId).text,
                }
                : undefined,
            openBlockerKinds: this.openBlockerKinds(session.sessionId),
        }));
        const candidates = buildCandidates({
            projectKey: project.key,
            sessions: routerSessions,
            windowDays: this.config.routingWindowDays,
            maxCandidates: this.config.routingMaxCandidates,
            now: now(),
            topicRecentMessages: this.config.topicRecentMessages,
        });
        const explicit = route?.explicitTargetId ?? parseExplicitTarget(text, sessions.map((session) => ({ sessionId: session.sessionId, title: session.title })));
        if (fromButlerSessionId && explicit !== target.sessionId) {
            const directory = await this.dispatchDirectory(text, route?.workspaceKey, route?.cwd, fromButlerSessionId);
            if (!directory || await canonicalPath(directory) !== await canonicalPath(targetCwd)) {
                return { kind: 'clarify', reason: 'workspace_ambiguous', message: '目标 worker 的工作目录与本次派发不符，请在目标目录新建 worker。' };
            }
        }
        const validation = validateDecision({
            decision,
            candidates,
            sessions: routerSessions,
            projectKey: project.key,
            explicitTargets: explicit ? [explicit] : [],
        });
        if (!validation.ok)
            return { kind: 'clarify', reason: 'target_ambiguous', message: validation.reason };
        if (selection) {
            try {
                await this.selectWorkerModel(target.sessionId, selection);
            }
            catch (error) {
                return { kind: 'clarify', reason: 'worker_model_unavailable', message: asText(error) };
            }
        }
        const previous = this.store.currentDispatch(decision.sessionId);
        if (previous) {
            previous.status = 'superseded';
            await this.store.putDispatch(previous);
            await this.settleThread(previous.threadId);
            for (const plan of this.store.listPlans()) {
                if (plan.dispatchId === previous.id && plan.status === 'pending_review') {
                    plan.status = 'superseded';
                    await this.store.putPlan(plan);
                }
            }
        }
        const dispatch = await this.startDispatch({
            selection,
            text,
            targetSessionId: decision.sessionId,
            cwd: targetCwd,
            project,
            mode: 'reuse',
            // 取代了上一条派发 = 同一件活，沿用它的 thread
            reuseThreadId: previous?.fromButlerSessionId === (fromButlerSessionId ?? owner)
                ? previous?.threadId
                : undefined,
            reason: decision.reason,
            relatedSessionIds: [],
            fromButlerSessionId: fromButlerSessionId ?? owner,
            watchdog,
        });
        return {
            kind: 'reuse',
            sessionId: decision.sessionId,
            reason: decision.reason,
            dispatchId: dispatch.id,
            delivery: dispatch.delivery,
            ...selection,
        };
    }
    async startDispatch(input) {
        const requestId = this.source.newRequestId();
        const status = this.hardStatusFor(input.targetSessionId);
        const delivery = deliveryFor(status);
        const at = now();
        // 用目标会话「当前」的软状态播种游标：上一轮任务的 done 不是这次任务的进展。
        // runtime 优先（noteReport 刚写过），没有再退回 store 里上一次扫描/上报的结果。
        const soft = this.runtimes.get(input.targetSessionId)?.softStatus ??
            this.store.getSession(input.targetSessionId)?.softStatus;
        const dispatch = {
            ...input.selection,
            id: shortId('dsp'),
            text: input.text,
            targetSessionId: input.targetSessionId,
            targetTitle: this.store.getSession(input.targetSessionId)?.title,
            workspaceKey: input.project.key,
            mode: input.mode,
            modeAtDispatch: this.projectForButler(input.project, input.fromButlerSessionId).mode,
            requestId,
            status: 'routing',
            reason: input.reason,
            relatedSessionIds: input.relatedSessionIds,
            fromButlerSessionId: input.fromButlerSessionId,
            createdAt: at,
            watchdog: resolveWatchdog(input.watchdog, input.text, this.config.watchdog),
            progress: seedDispatchCursor(at, soft?.done),
        };
        // P2：派发挂到「一件活」上。有前一条派发（被取代/改派）就沿用它的活，否则新开一条。
        if (this.config.thread.enabled) {
            const thread = input.reuseThreadId
                ? this.store.getThread(input.reuseThreadId)
                : undefined;
            dispatch.threadId = thread
                ? await this.attachDispatchToThread(thread, dispatch)
                : (await this.openThreadForDispatch(dispatch)).id;
        }
        // 报告路径（noteProgress）用进程内的 progressKeys 去重。把目标会话的历史 done 按这条
        // 派发的 key 预先登记：worker 首次上报若原样带回上一轮的 done，不会被当成新里程碑再推一遍
        // （noteProgress 所在区域由另一条会话维护，这里不动它，只在派发创建处登记）。
        for (const item of soft?.done ?? []) {
            if (String(item ?? '').trim())
                this.progressKeys.add(`${dispatch.id}:${item}`);
        }
        await this.store.putDispatch(dispatch);
        let related = '';
        for (const relatedId of input.relatedSessionIds.slice(0, 2)) {
            const digest = await this.source.readDigest(relatedId);
            const text = digestText(digest, 600);
            if (text)
                related += `\n相关背景（${relatedId}）：\n${text}`;
        }
        const message = `【管家派发】\ndispatchId: ${dispatch.id}\n任务：${input.text}\n工作区：${input.cwd ?? input.project.cwd}${related ? `\n${related}` : ''}\n要求：先确认目标；按当前项目模式执行（计划审查/卡点确认）。`;
        let sendError;
        try {
            await this.source.prompt(input.targetSessionId, message, requestId);
        }
        catch (error) {
            sendError = asText(error);
        }
        // The worker may have already consumed the message, reported or been reassigned.
        const persisted = this.store.getDispatch(dispatch.id);
        if (persisted.status === 'routing') {
            if (sendError !== undefined) {
                persisted.status = 'failed';
                persisted.error = sendError;
            }
            else {
                persisted.status = 'accepted';
                persisted.acceptedAt = now();
            }
            await this.store.putDispatch(persisted);
        }
        await this.store.appendAudit({
            sessionId: input.targetSessionId,
            kind: 'dispatch',
            action: persisted.status === 'failed' ? 'dispatch_failed' : 'dispatch',
            decision: persisted.status,
            by: 'butler-chat',
            dispatchId: dispatch.id,
            ruleId: 'dispatch_route',
            note: input.reason,
        });
        this.queueEmit();
        return { ...persisted, delivery };
    }
    async sendToSession(sessionId, text) {
        try {
            await this.source.prompt(sessionId, text, this.source.newRequestId());
        }
        catch {
            // best effort
        }
    }
    /**
     * 设计 §4.2 的「用户标记完成」：把一条进行中的派发收尾。
     *
     * 只允许 accepted/delivered；结束时同步做四件事——写审计、关掉这条派发的待审计划、
     * 解除计划门禁（门禁只看 currentDispatch，状态一变就失效）、失败时告诉 worker 别干了。
     */
    async markDispatch(dispatchId, outcome, note, by = 'user', butlerSessionId) {
        if (outcome !== 'completed' && outcome !== 'failed') {
            return { ok: false, message: "outcome 只能是 'completed' 或 'failed'" };
        }
        const dispatch = this.store.getDispatch(dispatchId);
        if (!dispatch)
            return { ok: false, message: 'dispatch 不存在' };
        if (butlerSessionId && !this.ownsDispatch(butlerSessionId, dispatch)) {
            return this.workerNotOwned(dispatch.targetSessionId);
        }
        if (dispatch.status !== 'accepted' &&
            dispatch.status !== 'delivered' &&
            // 上一轮报错的派发也要能被用户收尾。
            dispatch.status !== 'error') {
            return { ok: false, message: `这条派发已经结束（${dispatch.status}），不能再标记` };
        }
        dispatch.status = outcome;
        dispatch.suspectDoneAt = undefined;
        dispatch.suspectDoneReason = undefined;
        if (outcome === 'failed')
            dispatch.error = note ? String(note) : '用户放弃';
        await this.store.putDispatch(dispatch);
        await this.settleThread(dispatch.threadId);
        // P2：人工把派发标成完成，就是对「这件活」的确认 → 顺势销账；
        // 标记失败只是重算状态（活可能还要重派），不销账。
        if (outcome === 'completed' && dispatch.threadId) {
            await this.closeThread(dispatch.threadId, 'done', by === 'user' ? 'user' : 'butler', butlerSessionId);
        }
        let cancelledPlans = 0;
        for (const plan of this.store.listPlans()) {
            if (plan.dispatchId !== dispatch.id)
                continue;
            if (butlerSessionId && !this.canManageWorker(butlerSessionId, plan.sessionId))
                continue;
            if (plan.status !== 'pending_review' && plan.status !== 'changes_requested')
                continue;
            plan.status = 'cancelled';
            await this.store.putPlan(plan);
            cancelledPlans += 1;
            await this.resolveBlockersBy((blocker) => blocker.relatedPlanId === plan.id, '计划已随派发关闭');
        }
        // 收尾之后，这个 session 上一批「因为任务还在跑」才成立的卡点也该跟着结束；
        // 审批 / 提问 / 待审计划不在此列——它们各有自己的处理入口，不能被顺手清掉。
        await this.resolveBlockersBy((blocker) => blocker.sessionId === dispatch.targetSessionId &&
            (blocker.kind === 'stall' ||
                blocker.kind === 'interrupted' ||
                blocker.kind === 'repeated_failure' ||
                blocker.kind === 'decision' ||
                blocker.kind === 'settle_suggest'), '派发已收尾');
        await this.store.appendAudit({
            sessionId: dispatch.targetSessionId,
            kind: 'dispatch',
            action: outcome === 'completed' ? 'mark_completed' : 'mark_abandoned',
            decision: outcome,
            by,
            note: note ?? (outcome === 'completed' ? '用户标记完成' : '用户放弃'),
        });
        if (outcome === 'failed') {
            await this.sendToSession(dispatch.targetSessionId, `【管家】这条任务已经结束，你不需要继续：${note ? String(note) : '用户已放弃'}。有新的安排我会再派给你。`);
        }
        this.queueEmit();
        this.scheduleEvaluate(dispatch.targetSessionId);
        return { ok: true, dispatchId: dispatch.id, status: dispatch.status, cancelledPlans };
    }
    async reassign(dispatchId, targetSessionId, butlerSessionId) {
        const old = this.store.getDispatch(dispatchId);
        if (!old)
            return { ok: false, message: 'dispatch 不存在' };
        if (butlerSessionId && !this.ownsDispatch(butlerSessionId, old)) {
            return this.workerNotOwned(old.targetSessionId);
        }
        if (butlerSessionId) {
            const foreign = old.relatedSessionIds.find((id) => !this.canManageWorker(butlerSessionId, id));
            if (foreign)
                return this.workerNotOwned(foreign);
        }
        const target = (await this.listSessions()).find((session) => session.sessionId === targetSessionId);
        if (!target) {
            return {
                ok: false,
                error: 'session_not_found',
                sessionId: targetSessionId,
                message: '目标 session 不存在',
            };
        }
        // 与 butler_send / dispatchExecute 同一条约束：只读来源不能改派进去。
        // 校验必须发生在任何状态变更之前，失败时不留副作用。
        if (this.sources.ownerOf(target.sessionId).capabilities.send !== true) {
            return {
                ok: false,
                error: 'target_read_only',
                sessionId: targetSessionId,
                message: '目标 session 是只读来源，不能改派',
            };
        }
        const selection = old.modelRoute
            ? { modelTier: old.modelTier ?? 'default', modelRoute: old.modelRoute }
            : undefined;
        if (this.modelDispatches.has(targetSessionId))
            return { ok: false, message: '目标 worker 正在接收派发，请重试' };
        this.modelDispatches.add(targetSessionId);
        try {
            const owner = this.workerOwner(targetSessionId);
            const dispatchOwner = old.fromButlerSessionId ?? this.workerOwner(old.targetSessionId);
            if (this.isButlerSessionRow(target) || target.origin === 'subagent' || target.parentSessionId) {
                return { ok: false, error: 'target_invalid', message: '改派目标必须是 worker 主会话' };
            }
            if (owner && owner !== dispatchOwner)
                return this.workerNotOwned(targetSessionId);
            if (selection) {
                await this.checkWorkerModel(selection);
                await this.selectWorkerModel(targetSessionId, selection);
            }
            return await this.moveDispatch(old, target, selection);
        }
        catch (error) {
            return { ok: false, message: asText(error) };
        }
        finally {
            this.modelDispatches.delete(targetSessionId);
        }
    }
    async moveDispatch(old, target, selection) {
        const targetSessionId = target.sessionId;
        if (old.status === 'accepted') {
            const queued = await this.source.findQueuedMessage(old.targetSessionId, old.requestId);
            if (queued)
                await this.source.removeQueued(old.targetSessionId, queued.id);
            old.status = 'reassigned';
            await this.store.putDispatch(old);
            const project = this.ensureProjectForCwd(target.cwd ?? this.defaultCwd());
            const next = await this.startDispatch({
                selection,
                text: old.text,
                targetSessionId,
                project,
                mode: 'reuse',
                reason: '用户改派',
                relatedSessionIds: old.relatedSessionIds,
                fromButlerSessionId: old.fromButlerSessionId,
                watchdog: old.watchdog,
            });
            await this.store.appendAudit({
                sessionId: targetSessionId,
                kind: 'dispatch',
                action: 'reassign',
                decision: 'reassigned',
                by: 'user',
                note: `from ${old.targetSessionId}`,
            });
            return { ok: true, dispatch: next };
        }
        old.status = 'superseded';
        await this.store.putDispatch(old);
        const project = this.ensureProjectForCwd(target.cwd ?? this.defaultCwd());
        const next = await this.startDispatch({
            selection,
            text: old.text,
            targetSessionId,
            project,
            mode: 'reuse',
            reason: '用户改派（旧任务已投递）',
            relatedSessionIds: old.relatedSessionIds,
            fromButlerSessionId: old.fromButlerSessionId,
        });
        await this.sendToSession(old.targetSessionId, '【管家】任务已改派，若已开始请停止并汇报现状。');
        await this.store.appendAudit({
            sessionId: targetSessionId,
            kind: 'dispatch',
            action: 'reassign',
            decision: 'superseded_old',
            by: 'user',
            note: `from ${old.targetSessionId}`,
        });
        return { ok: true, dispatch: next };
    }
    /**
     * 把一条文本转发给 worker 会话，并如实返回有没有送到。
     *
     * `sendToSession` 是 best-effort（吞掉错误），答复类动作不能静默失败——用户点了「回答」
     * 却什么也没发生，比不给按钮更糟。
     */
    async forwardToSession(sessionId, text) {
        const managed = this.store.getSession(sessionId);
        if (!managed && !this.agentOf(sessionId))
            return false;
        try {
            await this.source.prompt(sessionId, text, this.source.newRequestId());
            return true;
        }
        catch {
            return false;
        }
    }
    /**
     * 决策被用户回答后，从已存的软状态里摘掉它。
     *
     * 否则下一次扫描会按同一条 `decisions` 重新生成一个一模一样的卡点，
     * 用户会看到「刚答完又冒出来」。
     */
    async consumeDecision(blocker) {
        const prefix = 'decision:';
        if (!blocker.signature.startsWith(prefix))
            return;
        const signature = blocker.signature;
        const prune = (soft) => {
            if (!soft?.decisions?.length)
                return false;
            const kept = soft.decisions.filter((item) => `decision:${hash(item)}` !== signature);
            if (kept.length === soft.decisions.length)
                return false;
            soft.decisions = kept;
            return true;
        };
        const managed = this.store.getSession(blocker.sessionId);
        if (managed?.softStatus && prune(managed.softStatus)) {
            await this.store.putSession(managed);
        }
        const runtime = this.runtimes.get(blocker.sessionId);
        if (runtime?.softStatus)
            prune(runtime.softStatus);
    }
    async resolveBlocker(blockerId, action, text, by = 'user', butlerSessionId) {
        const blocker = this.store.getBlocker(blockerId);
        if (!blocker)
            return { ok: false, message: '卡点不存在' };
        if (butlerSessionId && !this.ownsBlocker(butlerSessionId, blocker)) {
            return this.workerNotOwned(blocker.sessionId);
        }
        if (blocker.kind === 'approval' && blocker.evidence?.hostApprovalId) {
            return { ok: false, message: blocker.neededAction };
        }
        if (blocker.kind === 'approval' && blocker.relatedApprovalId) {
            if (action === 'approve')
                return this.decideApproval(blocker.relatedApprovalId, 'allow', by, text);
            if (action === 'reject')
                return this.decideApproval(blocker.relatedApprovalId, 'deny', by, text);
            if (action === 'dismiss') {
                blocker.status = 'dismissed';
                blocker.resolvedAt = now();
                await this.store.putBlocker(blocker);
                this.queueEmit();
                return { ok: true, message: '已忽略' };
            }
        }
        if (blocker.kind === 'question' && !blocker.relatedCallId && action === 'answer') {
            return { ok: false, message: '这条提问卡点缺少 callId，无法回答；可以让 worker 重新提一次' };
        }
        if (blocker.kind === 'question' && blocker.relatedCallId) {
            if (action === 'answer' || action === 'resolve' || action === 'approve') {
                // 传原始文本：由 answerQuestionByCall 按问题 id 组包（I-36）
                return this.answerQuestionByCall(blocker.relatedCallId, String(text ?? ''), by);
            }
            if (action === 'dismiss') {
                blocker.status = 'dismissed';
                blocker.resolvedAt = now();
                await this.store.putBlocker(blocker);
                this.queueEmit();
                return { ok: true, message: '已忽略' };
            }
        }
        if (blocker.kind === 'settle_suggest') {
            const dispatchId = String(blocker.evidence?.dispatchId ?? '');
            if (action === 'approve' || action === 'resolve' || action === 'retry') {
                if (!dispatchId)
                    return { ok: false, message: '这条建议缺少 dispatchId，只能忽略后人工收尾' };
                return this.markDispatch(dispatchId, 'completed', '用户确认销账', by, butlerSessionId);
            }
            if (action === 'dismiss') {
                blocker.status = 'dismissed';
                blocker.resolvedAt = now();
                blocker.resolution = '继续观察';
                await this.store.putBlocker(blocker);
                this.queueEmit();
                return { ok: true, message: '已忽略，冷却期内不再提醒' };
            }
        }
        if (blocker.kind === 'plan_review' && blocker.relatedPlanId) {
            if (action === 'approve')
                return this.reviewPlan(blocker.relatedPlanId, 'approve', text, by);
            if (action === 'reject')
                return this.reviewPlan(blocker.relatedPlanId, 'reject', text, by);
            if (action === 'answer')
                return this.reviewPlan(blocker.relatedPlanId, 'changes', text, by);
            if (action === 'dismiss') {
                blocker.status = 'dismissed';
                blocker.resolvedAt = now();
                await this.store.putBlocker(blocker);
                this.queueEmit();
                return { ok: true, message: '已忽略' };
            }
        }
        // 决策卡点（worker 通过 butler_report_status 报上来的 decisions）必须能回答：
        // 把答复转给 worker，再把卡点收掉。之前这里直接落到「不支持的操作」，卡片上的
        // 「回答」按钮点了不生效，只能手工 butler_send 补发。
        if (blocker.kind === 'decision' && action === 'answer') {
            const answer = String(text ?? '').trim();
            if (!answer)
                return { ok: false, message: '回答不能为空' };
            const delivered = await this.forwardToSession(blocker.sessionId, `【管家】用户答复：${answer}`);
            if (!delivered) {
                return {
                    ok: false,
                    message: '这个卡点对应的会话已不存在，答复发不出去；先忽略它或重派任务',
                };
            }
            await this.consumeDecision(blocker);
            blocker.status = 'resolved';
            blocker.resolvedAt = now();
            blocker.resolution = answer;
            await this.store.putBlocker(blocker);
            await this.store.appendAudit({
                sessionId: blocker.sessionId,
                kind: 'blocker',
                action: 'answer',
                decision: 'resolved',
                by,
                note: answer,
            });
            this.queueEmit();
            return { ok: true, message: '已把答复转发给该会话' };
        }
        if (action === 'dismiss') {
            blocker.status = 'dismissed';
            blocker.resolvedAt = now();
            await this.store.putBlocker(blocker);
            this.queueEmit();
            return { ok: true, message: '已忽略' };
        }
        if (action === 'retry' || action === 'resolve') {
            if (blocker.kind === 'interrupted' || blocker.kind === 'stall') {
                await this.sendToSession(blocker.sessionId, text
                    ? `【管家】${text}`
                    : '【管家】请继续/重试当前任务，并先用 butler_report_status 汇报现状。');
            }
            blocker.status = 'resolved';
            blocker.resolvedAt = now();
            blocker.resolution = text ?? '用户标记处理';
            await this.store.putBlocker(blocker);
            await this.store.appendAudit({
                sessionId: blocker.sessionId,
                kind: 'blocker',
                action,
                decision: 'resolved',
                by,
                note: text,
            });
            this.queueEmit();
            return { ok: true, message: '已处理' };
        }
        if (action === 'answer') {
            // 和客户端渲染的按钮同源：不能回答的类型不给「回答」，这里也不能装作支持。
            const label = NOTICE_KIND_LABEL[blocker.kind] ?? blocker.kind;
            return {
                ok: false,
                message: `${label} 卡点不支持回答；可以「忽略」或「重试」`,
            };
        }
        return { ok: false, message: `不支持的操作：${action}` };
    }
    queuedCount(sessionId) {
        const agent = this.agentOf(sessionId);
        if (!agent?.inbox)
            return 0;
        try {
            return (agent.inbox.nextTurn?.length ?? 0) + (agent.inbox.nextStep?.length ?? 0);
        }
        catch {
            return 0;
        }
    }
    openBlockerKinds(sessionId) {
        const kinds = new Set();
        for (const blocker of this.store.listBlockers()) {
            if (blocker.sessionId !== sessionId)
                continue;
            if (blocker.status === 'open' || blocker.status === 'notified')
                kinds.add(blocker.kind);
        }
        return [...kinds];
    }
    /** 运行期自检：面板/CLI 用来确认门禁和 worker 工具真的挂到了真实 agent 上。 */
    diagnostics() {
        let roots = [];
        try {
            roots = this.ctx.agents?.roots?.() ?? [];
        }
        catch {
            roots = [];
        }
        return {
            version: this.version,
            butlerSessionId: this.butlerId,
            agents: roots.map((agent) => ({
                id: String(agent?.id ?? ''),
                preset: agent?.session?.header?.agentPreset,
                status: agent?.status,
                isButler: this.isButlerAgent(agent),
                installed: this.installed.has(String(agent?.id ?? '')),
            })),
            installedCount: this.installed.size,
            pendingNotices: [...this.pendingButlerNotices.values()].reduce((sum, queue) => sum + queue.length, 0),
            butlerSessionIds: this.butlerSessionIds(),
            runtimes: this.runtimes.size,
            counts: {
                projects: this.store.listProjects().length,
                sessions: this.store.listSessions().length,
                dispatches: this.store.listDispatches().length,
                plans: this.store.listPlans().length,
                blockers: this.store.listBlockers().length,
                approvals: this.store.listApprovals().length,
                audit: this.store.listAudit().length,
                threads: this.store.listThreads().length,
            },
        };
    }
    async snapshot(butlerSessionId) {
        const visibleSession = (sessionId) => !butlerSessionId || this.canManageWorker(butlerSessionId, sessionId);
        const sessions = (await this.listSessions()).filter((session) => visibleSession(session.sessionId) || session.sessionId === butlerSessionId);
        const managed = new Map(this.store.listSessions().map((session) => [session.sessionId, session]));
        const views = [];
        for (const session of sessions) {
            const managedSession = managed.get(session.sessionId);
            const runtime = this.runtimes.get(session.sessionId);
            const hardStatus = session.source !== 'dsh'
                ? (session.hardStatus ?? 'unknown')
                : runtime || session.running
                    ? this.hardStatusFor(session.sessionId)
                    : derivedFromLite(session);
            const project = managedSession?.projectKey
                ? this.store.getProject(managedSession.projectKey)
                : undefined;
            views.push({
                sessionId: session.sessionId,
                source: managedSession?.source ?? session.source ?? 'dsh',
                capabilities: this.capabilitiesOf(session.sessionId),
                title: session.title,
                cwd: session.cwd,
                projectKey: project?.key,
                mode: project ? this.projectForButler(project, this.workerOwner(session.sessionId)).mode : undefined,
                hardStatus,
                running: session.running,
                lastActivityAt: session.updatedAt,
                queuedCount: this.queuedCount(session.sessionId),
                softStatus: runtime?.softStatus ?? managedSession?.softStatus,
                openBlockerKinds: this.openBlockerKinds(session.sessionId),
                openBlockerCount: this.store
                    .listBlockers()
                    .filter((blocker) => blocker.sessionId === session.sessionId &&
                    (blocker.status === 'open' || blocker.status === 'notified')).length,
                isButler: this.isButlerSessionRow(session),
            });
        }
        const currentButlerId = butlerSessionId ?? this.butlerId;
        const butlerRuntime = currentButlerId ? this.runtimes.get(currentButlerId) : undefined;
        const butlerStatus = currentButlerId
            ? deriveHardStatus(butlerRuntime, this.liveInfo(currentButlerId))
            : 'idle';
        const blockers = this.store
            .listBlockers()
            .filter((blocker) => !butlerSessionId || this.ownsBlocker(butlerSessionId, blocker))
            .filter((blocker) => blocker.status === 'open' || blocker.status === 'notified')
            .sort((a, b) => Number(b.kind === 'approval') - Number(a.kind === 'approval') || b.lastSeenAt - a.lastSeenAt);
        const plans = this.store
            .listPlans()
            .filter((plan) => {
            if (!butlerSessionId)
                return true;
            const dispatch = this.store.getDispatch(plan.dispatchId);
            return visibleSession(plan.sessionId) &&
                Boolean(dispatch && this.ownsDispatch(butlerSessionId, dispatch));
        })
            .filter((plan) => plan.status === 'pending_review' ||
            plan.status === 'approved' ||
            plan.status === 'changes_requested')
            .sort((a, b) => b.submittedAt - a.submittedAt)
            .slice(0, 30);
        const dispatchHistory = this.store
            .listDispatches()
            .sort((a, b) => b.createdAt - a.createdAt);
        const allDispatches = dispatchHistory.filter((dispatch) => !butlerSessionId || this.ownsDispatch(butlerSessionId, dispatch));
        const activeWorkers = [];
        const seenTargets = new Set();
        for (const dispatch of dispatchHistory) {
            const { targetSessionId, fromButlerSessionId } = dispatch;
            if (!isOpenDispatch(dispatch) || seenTargets.has(targetSessionId))
                continue;
            seenTargets.add(targetSessionId);
            if (!fromButlerSessionId)
                continue;
            if (butlerSessionId && !this.ownsDispatch(butlerSessionId, dispatch))
                continue;
            activeWorkers.push({
                butlerSessionId: fromButlerSessionId,
                sessionId: targetSessionId,
                task: firstLine(dispatch.text.trim(), 60),
                title: managed.get(targetSessionId)?.title || dispatch.targetTitle || targetSessionId,
            });
        }
        const approvals = this.store
            .listApprovals()
            .filter((approval) => visibleSession(approval.sessionId))
            .filter((approval) => approval.status === 'pending')
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, 30);
        const cutoff = now() - 24 * 60 * 60_000;
        for (const approval of approvals) {
            if (approval.createdAt < cutoff)
                approval.stale = true;
        }
        for (const plan of plans) {
            if (plan.status === 'pending_review' && plan.submittedAt < cutoff)
                plan.stale = true;
        }
        const audit = this.store.listAudit().filter((entry) => !butlerSessionId || (entry.sessionId &&
            (visibleSession(entry.sessionId) || entry.sessionId === butlerSessionId))).slice(0, 100).map(({ resultMessage: _payload, ...summary }) => summary);
        const blockerNotices = blockers.map((blocker) => {
            const dispatch = this.store.currentDispatch(blocker.sessionId);
            const dispatchInProgress = Boolean(dispatch &&
                (dispatch.status === 'accepted' ||
                    dispatch.status === 'delivered' ||
                    dispatch.status === 'error'));
            return buildBlockerNotice(blocker, {
                sessionTitle: this.store.getSession(blocker.sessionId)?.title,
                dispatchId: dispatch?.id,
                dispatchInProgress,
            });
        });
        const resolvedBlockers = this.store
            .listBlockers()
            .filter((blocker) => !butlerSessionId || this.ownsBlocker(butlerSessionId, blocker))
            .filter((blocker) => blocker.status === 'resolved' ||
            blocker.status === 'auto_resolved' ||
            blocker.status === 'dismissed' ||
            blocker.status === 'superseded')
            .sort((a, b) => (b.resolvedAt ?? b.lastSeenAt) - (a.resolvedAt ?? a.lastSeenAt))
            .slice(0, 60)
            .map((blocker) => ({
            id: blocker.id,
            kind: blocker.kind,
            status: blocker.status,
            sessionId: blocker.sessionId,
            summary: blocker.summary,
            resolution: blocker.resolution,
            resolvedAt: blocker.resolvedAt,
        }));
        const progressNotices = this.visibleProgressNotices(butlerSessionId);
        const projectKeys = new Set(views.map((session) => session.projectKey));
        this.lastSnapshotAt = now();
        return {
            generatedAt: now(),
            version: this.version,
            butler: {
                sessionId: currentButlerId,
                title: this.config.butler.title,
                status: butlerStatus,
            },
            projects: this.store.listProjects()
                .filter((project) => !butlerSessionId || projectKeys.has(project.key) ||
                allDispatches.some((dispatch) => dispatch.workspaceKey === project.key))
                .sort((a, b) => a.title.localeCompare(b.title))
                .map((project) => this.projectForButler(project, butlerSessionId)),
            sessions: views,
            activeWorkers,
            blockers,
            blockerNotices,
            progressNotices,
            pendingNotices: this.pendingNoticesView(butlerSessionId),
            pendingQuestions: this.pendingQuestionsView(butlerSessionId),
            sources: this.sourceStatus(),
            resolvedBlockers,
            plans,
            dispatches: allDispatches.slice(0, 50),
            approvals,
            audit,
            threads: this.config.thread.enabled
                ? this.store
                    .listThreads()
                    .filter((thread) => !butlerSessionId || this.ownsThread(butlerSessionId, thread))
                    .sort((a, b) => b.lastEventAt - a.lastEventAt)
                    .slice(0, 60)
                    .map((thread) => ({
                    ...thread,
                    openDispatches: thread.dispatchIds
                        .map((id) => this.store.getDispatch(id))
                        .filter((item) => Boolean(item) && isOpenDispatch(item)).length,
                    openBlockers: this.store
                        .listBlockers()
                        .filter((item) => item.threadId === thread.id &&
                        (item.status === 'open' || item.status === 'notified')).length,
                }))
                : [],
            policyStats: this.policyStatsView(butlerSessionId),
        };
    }
    async handleAction(action, payload = {}) {
        switch (action) {
            case 'butler_message':
                return this.sendToButler(String(payload.text ?? ''));
            case 'snapshot':
                return this.snapshot();
            case 'blocker_action':
                return this.resolveBlocker(String(payload.blockerId ?? ''), (payload.action ?? 'resolve'), payload.text, 'user');
            case 'plan_review':
                return this.reviewPlan(String(payload.planId ?? ''), (payload.decision ?? 'approve'), payload.feedback, 'user');
            case 'approval_decide':
                if (payload.decision !== 'allow' && payload.decision !== 'deny') {
                    return { ok: false, message: '审批决定必须是 allow 或 deny' };
                }
                return this.decideApproval(String(payload.approvalId ?? ''), payload.decision, 'user', payload.note);
            case 'project_mode':
                return this.setMode(String(payload.projectKey ?? ''), payload.mode);
            case 'dispatch_reassign':
                return this.reassign(String(payload.dispatchId ?? ''), String(payload.targetSessionId ?? ''));
            case 'dispatch_mark':
                return this.markDispatch(String(payload.dispatchId ?? ''), String(payload.outcome ?? ''), payload.note ? String(payload.note) : undefined, 'user');
            case 'ensure_butler':
                return { sessionId: await this.ensureButler() };
            case 'plan_detail': {
                // I-33：卡片上的「查看完整方案」。只读、按需拉，不进快照轮询。
                const plan = this.store.getPlan(String(payload.planId ?? ''));
                if (!plan)
                    return { error: 'plan_not_found', planId: payload.planId };
                return {
                    planId: plan.id,
                    title: plan.title,
                    status: plan.status,
                    summary: planSummary(plan),
                    markdown: plan.markdown,
                    scope: plan.scope,
                };
            }
            case 'diagnostics':
                return this.diagnostics();
            case 'refresh':
                return this.snapshot();
            default:
                return { ok: false, message: `unknown action: ${action}` };
        }
    }
    subscribe(listener) {
        this.hub.add(listener);
        return () => this.hub.delete(listener);
    }
    queueEmit() {
        if (this.emitTimer)
            return;
        this.emitTimer = setTimeout(() => {
            this.emitTimer = null;
            this.emit();
        }, 80);
    }
    emit() {
        for (const listener of this.hub) {
            try {
                listener();
            }
            catch {
                // ignore
            }
        }
    }
    startTimers() {
        const timer = setInterval(() => {
            void this.scan().catch(() => { });
        }, Math.max(5000, this.config.scanIntervalMs));
        timer.unref?.();
        this.timers.add(timer);
    }
    async scan() {
        if (this.disposed)
            return;
        this.results.retry();
        // 临时注入失败的审批也在离线队列里，在线管家无需重连即可重试。
        for (const [target, queue] of [...this.pendingButlerNotices]) {
            if (!queue.some(item => item.source?.notice?.category === 'approval'))
                continue;
            const agent = this.agentOf(target);
            if (this.isButlerAgent(agent))
                this.flushButlerNotices(agent);
        }
        const sessions = await this.listSessions(true);
        const cutoff = now() - this.config.recoveryScanDays * 24 * 60 * 60_000;
        const recent = sessions
            .filter((session) => session.updatedAt >= cutoff)
            .slice(0, this.config.statusRefreshLimit);
        const pendingSessions = new Set(this.store.listApprovals()
            .filter((approval) => approval.status === 'pending')
            .map((approval) => approval.sessionId));
        for (const blocker of this.store.listBlockers()) {
            if (blocker.kind === 'approval' && (blocker.status === 'open' || blocker.status === 'notified')) {
                pendingSessions.add(blocker.sessionId);
            }
        }
        for (const session of recent) {
            if (this.sources.ownerOf(session.sessionId).kind !== 'dsh')
                continue;
            pendingSessions.delete(session.sessionId);
            const runtime = this.runtimes.get(session.sessionId);
            if (!runtime || (!session.running && now() - (this.runtimeLoadedAt.get(session.sessionId) ?? 0) > this.config.statusTtlMs)) {
                await this.ensureRuntime(session.sessionId).catch(() => undefined);
            }
            await this.evaluateSession(session.sessionId).catch(() => undefined);
        }
        for (const sessionId of pendingSessions) {
            await this.evaluateSession(sessionId).catch(() => undefined);
        }
        // P1：按间隔跑一轮决策标注（默认 5 分钟），把"后来怎么样"回填进台账
        if (now() - this.lastLabelAt >= this.config.policy.labelIntervalMs) {
            await this.runLabeling();
        }
        // P2：长期不动的活标 abandoned。只动 abandoned，**绝不动 done**——
        // 自动销账会解除 plan gate，那件事必须由人确认。
        if (this.config.thread.enabled) {
            const cutoff = now() - this.config.thread.idleAbandonMs;
            for (const thread of this.store.listThreads()) {
                if (thread.state !== 'active' && thread.state !== 'waiting_human')
                    continue;
                if (thread.lastEventAt > cutoff)
                    continue;
                const open = thread.dispatchIds
                    .map((id) => this.store.getDispatch(id))
                    .filter((item) => Boolean(item) && isOpenDispatch(item));
                if (open.length > 0)
                    continue;
                const pendingPlan = this.store.listPlans().some((plan) => thread.dispatchIds.includes(plan.dispatchId) && plan.status === 'pending_review');
                if (pendingPlan)
                    continue;
                await this.closeThread(thread.id, 'abandoned', 'auto_ttl');
            }
        }
        // I-28(3)：TTL 兜底。**默认关闭**；只处理「确认无待审计划 + 长时间无活动」的派发。
        if (this.config.settleTtl.enabled) {
            const ttlMs = Math.max(1, this.config.settleTtl.minutes) * 60_000;
            for (const dispatch of this.store.listDispatches()) {
                if (!isOpenDispatch(dispatch))
                    continue;
                const anchor = Math.max(dispatch.suspectDoneAt ?? 0, dispatch.progress?.lastProgressAt ?? 0, dispatch.acceptedAt ?? dispatch.createdAt);
                if (now() - anchor < ttlMs)
                    continue;
                // 有待审计划绝不能自动销账：销账会取消计划并解除 plan gate。
                if (this.store.pendingPlan(dispatch.targetSessionId)?.dispatchId === dispatch.id)
                    continue;
                const blocking = this.store
                    .listBlockers()
                    .filter((item) => item.sessionId === dispatch.targetSessionId &&
                    (item.status === 'open' || item.status === 'notified') &&
                    item.kind !== 'settle_suggest');
                if (blocking.length > 0)
                    continue;
                await this.markDispatch(dispatch.id, 'completed', 'TTL 兜底自动销账（无待审计划、无活动）', 'butler-auto');
                await this.store.appendAudit({
                    sessionId: dispatch.targetSessionId,
                    kind: 'dispatch',
                    action: 'settle_ttl',
                    dispatchId: dispatch.id,
                    threadId: dispatch.threadId,
                    by: 'butler-auto',
                    note: `超过 ${this.config.settleTtl.minutes} 分钟无活动，自动销账`,
                });
            }
        }
        this.queueEmit();
    }
    async redeliverDispatch(dispatch) {
        if (dispatch.modelRoute) {
            if (await this.source.findQueuedMessage(dispatch.targetSessionId, dispatch.requestId))
                return;
            const selected = { modelTier: dispatch.modelTier ?? 'default', modelRoute: dispatch.modelRoute };
            await this.checkWorkerModel(selected);
            await this.selectWorkerModel(dispatch.targetSessionId, selected);
        }
        await this.source.prompt(dispatch.targetSessionId, `【管家派发】\ndispatchId: ${dispatch.id}\n任务：${dispatch.text}`, dispatch.requestId);
    }
    async recover() {
        for (const approval of this.store.listApprovals()) {
            if (approval.status !== 'pending' || this.approvalWaiters.has(approval.id) ||
                this.settlingApprovals.has(approval.id))
                continue;
            approval.recovered = true;
            await this.settleHeldApproval(approval.id, 'expired', 'system', '进程重启，审批已失效，请让 worker 重新发起操作。');
        }
        const sessions = await this.listSessions(true);
        const cutoff = now() - this.config.recoveryScanDays * 24 * 60 * 60_000;
        const recent = sessions
            .filter((session) => session.updatedAt >= cutoff)
            .slice(0, this.config.statusRefreshLimit);
        for (const session of recent) {
            if (this.sources.ownerOf(session.sessionId).kind !== 'dsh')
                continue;
            await this.ensureRuntime(session.sessionId).catch(() => undefined);
            await this.evaluateSession(session.sessionId).catch(() => undefined);
        }
        for (const dispatch of this.store.listDispatches()) {
            if (dispatch.status === 'accepted') {
                const delivered = await this.source
                    .findDelivered(dispatch.targetSessionId, dispatch.requestId)
                    .catch(() => false);
                if (this.store.getDispatch(dispatch.id)?.status !== 'accepted')
                    continue;
                if (delivered) {
                    dispatch.status = 'delivered';
                    dispatch.deliveredAt = now();
                    await this.store.putDispatch(dispatch);
                    continue;
                }
                let retried = false;
                for (let attempt = 0; attempt < this.config.dispatchRetryLimit; attempt += 1) {
                    try {
                        await this.redeliverDispatch(dispatch);
                        retried = true;
                        break;
                    }
                    catch {
                        // retry
                    }
                }
                if (!retried && this.store.getDispatch(dispatch.id)?.status === 'accepted') {
                    dispatch.status = 'failed';
                    dispatch.error = '重启后重试投递失败';
                    await this.store.putDispatch(dispatch);
                }
            }
            else if (dispatch.status === 'routing') {
                const targetExists = sessions.some((session) => session.sessionId === dispatch.targetSessionId);
                if (targetExists) {
                    try {
                        await this.redeliverDispatch(dispatch);
                        if (this.store.getDispatch(dispatch.id)?.status !== 'routing')
                            continue;
                        dispatch.status = 'accepted';
                        dispatch.acceptedAt = now();
                    }
                    catch {
                        if (this.store.getDispatch(dispatch.id)?.status !== 'routing')
                            continue;
                        dispatch.status = 'failed';
                        dispatch.error = '重启后重试投递失败';
                    }
                    await this.store.putDispatch(dispatch);
                }
                else {
                    dispatch.status = 'failed';
                    dispatch.error = '目标 session 不存在';
                    await this.store.putDispatch(dispatch);
                }
            }
        }
        const open = this.store
            .listBlockers()
            .filter((blocker) => blocker.status === 'open' || blocker.status === 'notified');
        const byOwner = new Map();
        for (const blocker of open) {
            const owner = this.workerOwner(blocker.sessionId);
            if (!owner || !this.canManageWorker(owner, blocker.sessionId))
                continue;
            const owned = byOwner.get(owner) ?? [];
            owned.push(blocker);
            byOwner.set(owner, owned);
        }
        for (const [owner, blockers] of byOwner) {
            const notice = {
                id: uuid(),
                at: now(),
                kind: 'summary',
                category: 'restart',
                severity: 'warning',
                title: `重启后仍有 ${blockers.length} 个未处理卡点`,
                detail: blockers
                    .slice(0, 5)
                    .map((blocker) => blocker.summary)
                    .join(' / '),
                actions: [],
            };
            await this.injectButlerNotice({
                text: `【SuperAgent 提醒】重启后仍有 ${blockers.length} 个未处理卡点；在管家对话里点按钮处理。`,
                source: noticeSource(notice),
                butlerSessionId: owner,
            });
        }
        this.meta.lastRecoveryAt = now();
        await this.store.saveMeta(this.meta);
        await this.store.appendAudit({
            kind: 'recovery',
            action: 'startup',
            note: `恢复 ${recent.length} 个 session，${open.length} 个未处理卡点`,
        });
    }
}
function derivedFromLite(session) {
    if (session.running)
        return 'running';
    return 'idle';
}
function normalizeScope(input) {
    const items = Array.isArray(input?.items) ? input.items : [];
    const out = [];
    let index = 0;
    for (const item of items) {
        index += 1;
        if (!item || typeof item !== 'object')
            continue;
        const paths = Array.isArray(item.paths)
            ? item.paths.filter((value) => typeof value === 'string' && value.length > 0)
            : undefined;
        const commands = Array.isArray(item.commands)
            ? item.commands.filter((value) => typeof value === 'string' && value.length > 0)
            : undefined;
        out.push({
            id: String(item.id ?? `P${index}`),
            description: String(item.description ?? ''),
            paths,
            commands,
            network: item.network === true,
        });
    }
    return { items: out };
}
/**
 * 把管家的一句话回答，转成宿主 `ask_user_question` 认识的**结构化应答批次**。
 *
 * 关键点（I-36）：`answer` 的 `id` 必须是**问题自己的 id**（模型靠它对应问题），
 * 以前写死成 `id:'answer'` 会让模型看到一个对不上号的答复。
 * 另外：文本正好等于某个选项标签时放进 `selected`（模型和 UI 都更好处理），
 * 否则放进 `custom`；多问题时只答第一个，其余显式留空（宿主语义 = 跳过）。
 */
export function answerForQuestions(questions, text) {
    const trimmed = String(text ?? '').trim();
    const list = Array.isArray(questions) ? questions : [];
    if (list.length === 0) {
        return { answers: [{ id: 'answer', selected: trimmed ? [trimmed] : [], custom: trimmed || undefined }] };
    }
    return {
        answers: list.map((question, index) => {
            const id = String(question?.id ?? `q${index + 1}`);
            if (index > 0)
                return { id, selected: [] };
            const labels = (question?.options ?? []).map((option) => String(option?.label ?? '')).filter(Boolean);
            const matched = labels.find((label) => label.trim() === trimmed);
            if (matched)
                return { id, selected: [matched] };
            return { id, selected: [], ...(trimmed ? { custom: trimmed } : {}) };
        }),
    };
}
