import type { Config, WorkerModelTier } from './types.js';
export declare function parseModelRoute(route: string): {
    provider: string;
    model: string;
};
export interface WorkerModel {
    modelTier: WorkerModelTier;
    modelRoute: string;
}
export declare function workerModel(config: Config, tier?: WorkerModelTier): WorkerModel | undefined;
