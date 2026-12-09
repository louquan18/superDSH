import { defineTool, STRING_OR_ARRAY } from './tools.js';
import { planScopeSchema } from './butler-tools.js';
export function createWorkerTools(service, agent) {
    const reportStatus = defineTool({
        name: 'butler_report_status',
        description: [
            'Report your current task state to the SuperAgent butler. Call at the start, at major milestones, before ending a turn, when blocked, and when you need a user decision. Keep it short and factual. This is not a request to the user; the butler reads it and surfaces progress.',
            '',
            'Arguments MUST be valid JSON. Report progress, blockers and pending plans with outcome="progress". Include the dispatchId from your 【管家派发】 message when present:',
            '{"goal":"修复 I-39 的入参","outcome":"progress","done":"读完清单；定位到 parseReportStatus","next":"改 schema；加测试","decisions":[]}',
            'When the requested work is ready for the user, report outcome="delivered" with that dispatchId and the complete user-facing result. Put optional follow-up or user acceptance in next. If an older dispatch message has no ID, use the legacy format: omit outcome and result, put the conclusion in done and use next: [] when your work is finished.',
            '{"goal":"修复 I-39 的入参","dispatchId":"dsp_example","outcome":"delivered","result":"已修复入参解析，10 项回归测试通过。","next":["用户验收"]}',
            '',
            '"done" / "next" / "blockers" / "decisions" accept EITHER a single string (one item per line, or items separated by "；") OR an array of strings. The string form is preferred: it is much easier to keep valid. If you use an array, EVERY element must be wrapped in double quotes — {"done":["step one","step two"]}, never {"done":["step one", step two]}.',
        ].join('\n'),
        parameters: {
            type: 'object',
            properties: {
                goal: { type: 'string', description: 'Current goal in one sentence.' },
                dispatchId: { type: 'string', description: 'Copy the ID from the dispatch you are reporting on. Required for delivered.' },
                outcome: { type: 'string', enum: ['progress', 'delivered'], description: 'Use progress while executing, blocked or waiting for plan approval. Use delivered for the final result of this dispatch.' },
                result: { type: 'string', minLength: 1, description: 'Required with delivered. The user-facing conclusion, artifacts, checks and any user acceptance needed. Markdown and line breaks are preserved.' },
                done: { ...STRING_OR_ARRAY, description: 'Completed work items: one string (one item per line or "；"-separated) or an array of strings.' },
                next: { ...STRING_OR_ARRAY, description: 'Next planned steps: one string (one item per line or "；"-separated) or an array of strings.' },
                blockers: { ...STRING_OR_ARRAY, description: 'What is blocking you, if anything: one string or an array of strings.' },
                decisions: { ...STRING_OR_ARRAY, description: 'Decisions that need the user: one string or an array of strings.' },
            },
            required: ['goal'],
            additionalProperties: false,
        },
        async execute(args, exec) {
            if (String(exec?.agent?.id ?? '') !== String(agent.id)) {
                return { ok: false, error: 'wrong agent for this tool' };
            }
            return service.noteReport(exec.agent, args, exec.callId);
        },
    });
    const submitPlan = defineTool({
        name: 'butler_submit_plan',
        description: 'Submit a plan for the current butler-dispatched task in a plan-review project. Include a complete markdown plan and a structured scope (paths/commands). The plan must be approved before mutating tools are allowed. Use only when the task was dispatched by the butler (marked 【管家派发】); otherwise this returns not_required.',
        parameters: {
            type: 'object',
            properties: {
                title: { type: 'string' },
                plan: { type: 'string', description: 'Complete markdown plan.' },
                scope: planScopeSchema(),
            },
            required: ['title', 'plan', 'scope'],
            additionalProperties: false,
        },
        async execute(args, exec) {
            if (String(exec?.agent?.id ?? '') !== String(agent.id)) {
                return { status: 'error', error: 'wrong agent for this tool' };
            }
            return service.submitPlan(exec.agent, args);
        },
    });
    return { reportStatus, submitPlan };
}
