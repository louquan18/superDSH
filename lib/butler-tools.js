import { defineTool, STRING_ARRAY } from './tools.js';
import { extractText, firstLine, truncate } from './util.js';
function ensureButler(service, exec) {
    if (!service.isButlerAgentSession(exec?.agent)) {
        return { error: 'butler tools are only available to the SuperAgent butler session' };
    }
    return undefined;
}
function digestOf(events, limit) {
    const messages = [];
    const toolCalls = [];
    const errors = [];
    for (const event of events) {
        if (event.type === 'user/message') {
            const text = extractText(event.data?.content);
            if (text)
                messages.push({ role: 'user', text: truncate(text, 400), at: event.time });
        }
        if (event.type === 'assistant/message') {
            const text = extractText(event.data?.message?.content);
            if (text)
                messages.push({ role: 'assistant', text: truncate(text, 400), at: event.time });
        }
        if (event.type === 'tool/call') {
            toolCalls.push({
                name: String(event.data?.name ?? ''),
                args: truncate(String(event.data?.arguments ?? ''), 200),
                at: event.time,
            });
        }
        if (event.type === 'tool/result') {
            const call = toolCalls[toolCalls.length - 1];
            if (call)
                call.ok = !event.data?.message?.isError;
        }
        if (event.type === 'turn/end' && event.data?.reason?.kind === 'error') {
            errors.push({
                message: truncate(String(event.data.reason.error?.message ?? 'turn error'), 300),
                at: event.time,
            });
        }
    }
    return {
        messages: messages.slice(-limit),
        toolCalls: toolCalls.slice(-limit),
        errors: errors.slice(-limit),
    };
}
export function createButlerTools(service) {
    const status = defineTool({
        name: 'butler_status',
        description: 'Read your dispatched workers and their hard/soft status. Use this for status questions before answering the user. Optionally filter by project or one session.',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string' },
                projectKey: { type: 'string' },
                includeSoft: { type: 'boolean' },
                includeBlockers: { type: 'boolean' },
            },
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            const snapshot = await service.snapshot(String(exec.agent.id));
            let sessions = snapshot.sessions;
            if (args?.sessionId)
                sessions = sessions.filter((s) => s.sessionId === args.sessionId);
            if (args?.projectKey)
                sessions = sessions.filter((s) => s.projectKey === args.projectKey);
            return {
                butler: snapshot.butler,
                sessions: sessions.map((session) => ({
                    sessionId: session.sessionId,
                    title: session.title,
                    projectKey: session.projectKey,
                    mode: session.mode,
                    hardStatus: session.hardStatus,
                    running: session.running,
                    lastActivityAt: session.lastActivityAt,
                    queuedCount: session.queuedCount,
                    softStatus: args?.includeSoft === false ? undefined : session.softStatus,
                    openBlockerKinds: args?.includeBlockers === false ? undefined : session.openBlockerKinds,
                    openBlockerCount: session.openBlockerCount,
                    isButler: session.isButler,
                })),
            };
        },
    });
    const inbox = defineTool({
        name: 'butler_inbox',
        description: 'Read pending approvals, unanswered questions, plans awaiting review, and blockers from your dispatched workers. Use this for "what needs me" questions.',
        parameters: {
            type: 'object',
            properties: {
                kind: { type: 'string' },
                limit: { type: 'number' },
            },
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            const snapshot = await service.snapshot(String(exec.agent.id));
            const limit = Math.max(1, Math.min(50, Number(args?.limit ?? 20)));
            const kind = args?.kind ? String(args.kind) : undefined;
            return {
                blockers: snapshot.blockers
                    .filter((blocker) => !kind || blocker.kind === kind)
                    .slice(0, limit),
                approvals: snapshot.approvals.slice(0, limit),
                plans: snapshot.plans
                    .filter((plan) => plan.status === 'pending_review')
                    .slice(0, limit),
                dispatches: snapshot.dispatches.slice(0, limit),
            };
        },
    });
    const readSession = defineTool({
        name: 'butler_session_read',
        description: 'Read a worker you dispatched. Ownership is checked before reading session content. A session owned by another butler or without a dispatch owner returns worker_not_owned. mode=digest returns recent messages/tool calls/errors and mode=events returns a bounded raw event window. Use this to judge routing or summarize your worker when no soft status was reported. Unknown sessions return session_not_found. An owned source that exposes no content returns source_read_unsupported. Readable results include a "source" field. Guest source content is a read-only digest.',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string' },
                mode: { type: 'string', enum: ['digest', 'events'] },
                limit: { type: 'number' },
            },
            required: ['sessionId'],
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            const sessionId = String(args?.sessionId ?? '');
            const limit = Math.max(1, Math.min(30, Number(args?.limit ?? 8)));
            if (!service.canManageWorker(String(exec.agent.id), sessionId)) {
                const sessions = await service.listSessions();
                return {
                    ok: false,
                    error: sessions.some((session) => session.sessionId === sessionId)
                        ? 'worker_not_owned'
                        : 'session_not_found',
                    sessionId,
                };
            }
            // I-18：按来源能力分流。三种结果必须可区分，不能都回「不存在或不可读」。
            const kind = service.sourceKindOf(sessionId);
            const owner = service.sources.get(kind);
            if (!owner)
                return { error: 'session_not_found', sessionId, source: kind };
            const capabilities = owner.capabilities;
            if (!capabilities.readEvents && !capabilities.readDigest) {
                return {
                    error: 'source_read_unsupported',
                    sessionId,
                    source: kind,
                    hint: '该来源只提供状态，不提供内容读取；只能看它在跑什么，看不到具体内容',
                };
            }
            // dsh 保持原来的单源观察路径（行为不变）；来宾来源回退到它自己的来源。
            const observed = (kind === 'dsh' ? await service.source.observe(sessionId) : undefined) ??
                (await owner.observe(sessionId));
            if (!observed)
                return { error: 'session_not_found', sessionId, source: kind };
            const events = Array.isArray(observed.events) ? observed.events : [];
            const digest = digestOf(events, limit);
            const session = observed.session ?? observed.header;
            return {
                sessionId,
                source: kind,
                title: String(session?.title ?? session?.cwd ?? sessionId),
                cwd: session?.cwd,
                lastActivityAt: events.length ? Number(events[events.length - 1].time ?? 0) : 0,
                lastTurnEndKind: [...events].reverse().find((event) => event.type === 'turn/end')?.data
                    ?.reason?.kind,
                ...(String(args?.mode ?? 'digest') === 'events'
                    ? { events: events.slice(-limit) }
                    : digest),
            };
        },
    });
    const dispatch = defineTool({
        name: 'butler_dispatch',
        description: 'Route a user request to a dsh worker you dispatched, or create a new worker owned by your butler session. First call WITHOUT decision to get the workspace and your candidate workers (with features). Then call again WITH decision to execute. The Host validates it strictly and its error message names the keys you actually sent.\n\n'
            + 'decision contract — the discriminator is `kind`, NOT `mode`:\n'
            + '  {"kind":"reuse","sessionId":"session-…","reason":"why this one"}  — continue on an existing candidate; use `sessionId` (not `targetSessionId`)\n'
            + '  {"kind":"new","cwd":"/abs/path","reason":"why new"}               — create a session; omit cwd to inherit this butler’s current directory, or specify an existing absolute directory when the user requests another project\n'
            + '  {"kind":"clarify","reason":"what you need from the user"}         — ask the user instead of guessing\n'
            + 'Minimum usable call: {"kind":"new"} or {"kind":"reuse","sessionId":"session-…"}; `reason` is recommended on new/reuse.\n\n'
            + 'Choose `decision.modelTier` for new or reuse based on what the task requires. Use `vision` first when the worker must inspect an image, screenshot, or other visual material, even for complex tasks. For supplied images, pass a worker-accessible path in `text`; for live screen operations, describe what to open, capture and inspect. For tasks that can be completed from text or code, use `complex` for substantial reasoning, such as diagnosing a subtle bug or planning a cross-module change, and `default` for routine work.\n\n'
            + 'Use a running worker when the task is a continuation; it queues the message. Optional watchdog {expectedMinutes, pollMinutes, quiet} sets how long the task may stay quiet before the butler is asked to check in; omitted means it is estimated from the task text. Do not use this for status questions.',
        parameters: {
            type: 'object',
            properties: {
                text: { type: 'string' },
                workspaceKey: { type: 'string' },
                cwd: { type: 'string' },
                decision: {
                    type: 'object',
                    // 保持 additionalProperties: true 只为了兼容旧写法（mode/targetSessionId）——
                    // 服务端会归一化，但归一后仍按 kind 严格校验，不放松任何判定。
                    additionalProperties: true,
                    properties: {
                        kind: { type: 'string', enum: ['new', 'reuse', 'clarify'] },
                        cwd: { type: 'string', description: '新建时默认使用管家当前目录；指定其他目录时传绝对路径' },
                        sessionId: { type: 'string', description: 'kind=reuse 时必填' },
                        reason: { type: 'string' },
                        projectKey: { type: 'string' },
                        modelTier: {
                            type: 'string',
                            enum: ['default', 'complex', 'vision'],
                            description: 'Optional for new or reuse. Choose vision whenever visual inspection is required. Otherwise choose complex for substantial reasoning or default for routine work.',
                        },
                    },
                },
                watchdog: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        expectedMinutes: { type: 'number' },
                        pollMinutes: { type: 'number' },
                        quiet: { type: 'boolean' },
                    },
                },
            },
            required: ['text'],
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            const text = String(args?.text ?? '').trim();
            if (!text)
                return { error: 'text is required' };
            if (!args?.decision) {
                return service.dispatchCandidates(text, args?.workspaceKey ? String(args.workspaceKey) : undefined, args?.cwd ? String(args.cwd) : undefined, String(exec.agent.id));
            }
            return service.dispatchExecute(args.decision, text, String(exec.agent.id), args?.watchdog, ...(args?.cwd || args?.workspaceKey ? [{ cwd: args.cwd, workspaceKey: args.workspaceKey }] : []));
        },
    });
    const send = defineTool({
        name: 'butler_send',
        description: 'Send a message to one specific dsh worker you dispatched. Use it to forward a user answer or a short instruction within an existing dispatch. Ownership is checked before delivery. Returns worker_not_owned for another butler’s worker or an unassigned session, session_not_found for an unknown sessionId, and target_read_only for an owned read-only source.',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string' },
                text: { type: 'string' },
            },
            required: ['sessionId', 'text'],
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            const sessionId = String(args?.sessionId ?? '').trim();
            const owned = service.canManageWorker(String(exec.agent.id), sessionId);
            // 先校验再投递：写错的 id 以前会静默返回 ok，消息丢了调用方还以为发出去了
            // （2026-11-09 的真实事故：sessionId 结尾抄错，butler_status 查不到，但 butler_send 报成功）。
            const sessions = await service.listSessions();
            if (!sessions.some((session) => session.sessionId === sessionId)) {
                return { ok: false, error: 'session_not_found', sessionId };
            }
            if (!owned)
                return { ok: false, error: 'worker_not_owned', sessionId };
            if (service.capabilitiesOf(sessionId).send !== true) {
                return { ok: false, error: 'target_read_only', sessionId };
            }
            await service.sendToSession(sessionId, String(args.text));
            return { ok: true };
        },
    });
    const reassign = defineTool({
        name: 'butler_reassign',
        description: 'Reassign one of your dispatches to another worker you own. If the original message is still queued, it is removed and resent; if already delivered, a new dispatch is created and the old worker is asked to stop.',
        parameters: {
            type: 'object',
            properties: {
                dispatchId: { type: 'string' },
                targetSessionId: { type: 'string' },
            },
            required: ['dispatchId', 'targetSessionId'],
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            return service.reassign(String(args.dispatchId), String(args.targetSessionId), String(exec.agent.id));
        },
    });
    const dispatchMark = defineTool({
        name: 'butler_dispatch_mark',
        description: 'Close one of your in-progress dispatches, and only on the user’s explicit instruction: outcome=completed when the user says the work is done, failed when the user gives it up. A system reminder, a stalled status, a finished-looking summary, or your own judgement is NOT an instruction — ask the user first. Cancels that dispatch’s pending plan and lifts the plan gate immediately.',
        parameters: {
            type: 'object',
            properties: {
                dispatchId: { type: 'string' },
                outcome: { type: 'string', enum: ['completed', 'failed'] },
                note: { type: 'string' },
            },
            required: ['dispatchId', 'outcome'],
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            return service.markDispatch(String(args.dispatchId), String(args.outcome), args.note ? String(args.note) : undefined, 'butler-chat', String(exec.agent.id));
        },
    });
    const thread = defineTool({
        name: 'butler_thread',
        description: 'Look at, or close, one of your "pieces of work" (threads). action=list shows your open threads with state, session count, open dispatches and open blockers. action=close settles one thread — and only on the user’s explicit instruction: outcome=done when the user says that work is really finished, abandoned when the user drops it. Closing archives that thread’s open blockers; it does not touch plans of other threads. A finished-looking worker summary is NOT the user’s instruction — ask first.',
        parameters: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['list', 'close'] },
                threadId: { type: 'string' },
                outcome: { type: 'string', enum: ['done', 'abandoned'] },
                note: { type: 'string' },
            },
            required: ['action'],
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            if (String(args.action) === 'list')
                return service.listThreadsView(String(exec.agent.id));
            const outcome = String(args.outcome ?? 'done') === 'abandoned' ? 'abandoned' : 'done';
            return service.closeThread(String(args.threadId ?? ''), outcome, 'butler', String(exec.agent.id));
        },
    });
    const resolve = defineTool({
        name: 'butler_resolve',
        description: 'Handle one blocker from your dispatched workers on the user’s behalf after the user has answered in the butler chat. action=approve|reject|answer|dismiss|retry. The user’s reply must appear in the conversation; never invent a decision from a system notice.',
        parameters: {
            type: 'object',
            properties: {
                blockerId: { type: 'string' },
                action: { type: 'string', enum: ['approve', 'reject', 'answer', 'dismiss', 'retry'] },
                text: { type: 'string' },
            },
            required: ['blockerId', 'action'],
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            return service.resolveBlocker(String(args.blockerId), args.action, args.text ? String(args.text) : undefined, 'butler-chat', String(exec.agent.id));
        },
    });
    const mode = defineTool({
        name: 'butler_mode',
        description: 'Read effective project modes for your workers and your butler workspace. Omit mode to list projects. Set a butler-specific override between plan_review and gate_confirm for a project containing your workers or matching your butler session’s workspace. Other projects return project_not_owned. Shared projects support your own mode override. Switching to gate_confirm cancels your workers’ pending plans and releases their plan gates. Future dispatches use your override.',
        parameters: {
            type: 'object',
            properties: {
                projectKey: { type: 'string' },
                mode: { type: 'string', enum: ['plan_review', 'gate_confirm'] },
            },
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            if (!args?.mode) {
                const snapshot = await service.snapshot(String(exec.agent.id));
                return {
                    projects: snapshot.projects,
                    butler: snapshot.butler,
                };
            }
            if (!args?.projectKey)
                return { error: 'projectKey is required when setting mode' };
            return service.setMode(String(args.projectKey), args.mode, String(exec.agent.id));
        },
    });
    const audit = defineTool({
        name: 'butler_audit',
        description: 'Read approval, plan, dispatch, and mode audit entries for your dispatched workers. Filter by session and limit.',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string' },
                limit: { type: 'number' },
            },
            additionalProperties: false,
        },
        async execute(args, exec) {
            const denied = ensureButler(service, exec);
            if (denied)
                return denied;
            const snapshot = await service.snapshot(String(exec.agent.id));
            const limit = Math.max(1, Math.min(100, Number(args?.limit ?? 30)));
            return {
                entries: snapshot.audit
                    .filter((entry) => !args?.sessionId || entry.sessionId === args.sessionId)
                    .slice(0, limit),
            };
        },
    });
    return [status, inbox, readSession, dispatch, send, reassign, dispatchMark, thread, resolve, mode, audit];
}
export function butlerToolSchemaSummary() {
    return 'butler_status, butler_inbox, butler_session_read, butler_dispatch, butler_send, butler_reassign, butler_dispatch_mark, butler_thread, butler_resolve, butler_mode, butler_audit';
}
export function planScopeSchema() {
    return {
        type: 'object',
        properties: {
            items: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        id: { type: 'string' },
                        description: { type: 'string' },
                        paths: STRING_ARRAY,
                        commands: STRING_ARRAY,
                        network: { type: 'boolean' },
                    },
                    required: ['id', 'description'],
                    additionalProperties: false,
                },
            },
        },
        required: ['items'],
        additionalProperties: false,
    };
}
export function normalizeScopeItems(items) {
    if (!Array.isArray(items))
        return [];
    return items.map((item, index) => ({
        id: String(item?.id ?? `P${index + 1}`),
        description: String(item?.description ?? ''),
        paths: Array.isArray(item?.paths) ? item.paths.map(String) : undefined,
        commands: Array.isArray(item?.commands) ? item.commands.map(String) : undefined,
        network: item?.network === true,
    }));
}
export function shortDigest(events, limit) {
    return digestOf(events, limit)
        .messages.map((message) => `${message.role}: ${firstLine(message.text, 160)}`)
        .join('\n');
}
