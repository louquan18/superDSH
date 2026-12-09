import { type DshSource } from './source.js';
import type { Store } from './store.js';
import type { Dispatch } from './types.js';
export declare class ResultDelivery {
    private readonly store;
    private readonly source;
    private readonly liveOwner;
    private readonly flushSession;
    private readonly pending;
    private readonly processed;
    private readonly legacyCompletions;
    private readonly work;
    private readonly sending;
    private stopped;
    constructor(store: Store, source: DshSource, liveOwner: (owner: string) => any, flushSession: (session: any) => Promise<void>);
    stop(): void;
    hasResult(owner: string, dispatchId: string): boolean;
    isLegacyCompletion(owner: string, dispatchId: string): boolean;
    private serialize;
    queue(dispatch: Dispatch, resultText: string, legacyCompletion?: boolean): Promise<void>;
    retry(owner?: string): void;
    private schedule;
    private deliver;
    private consumed;
    onUserMessage(owner: string, source: any, session: any): void;
    private finish;
    private accept;
    private record;
}
