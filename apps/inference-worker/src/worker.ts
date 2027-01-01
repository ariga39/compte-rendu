import { WorkerEntrypoint } from 'cloudflare:workers';
import type {
  IssueGrantInput,
  IssueGrantV2Result,
  RevokeGrantInput,
  RevokeGrantResult,
} from './grants.ts';
import { InferenceService, type InferenceWorkerEnv } from './service';

export type { InferenceWorkerEnv } from './service';

export class InferenceWorker extends WorkerEntrypoint<InferenceWorkerEnv> {
  readonly #service: InferenceService;

  constructor(ctx: ExecutionContext, env: InferenceWorkerEnv) {
    super(ctx, env);
    this.#service = new InferenceService(env, (task) => ctx.waitUntil(task));
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.#service.fetch(request);
  }

  catalog(input: unknown = {}) {
    return this.#service.catalog(input);
  }

  refreshCatalog(scheduledTime: number) {
    return this.#service.refreshCatalog(scheduledTime);
  }

  issueV2(input: IssueGrantInput): Promise<IssueGrantV2Result> {
    return this.#service.issueV2(input);
  }

  revoke(input: RevokeGrantInput): Promise<RevokeGrantResult> {
    return this.#service.revoke(input);
  }

  usage(input: { readonly jobId: string }) {
    return this.#service.usage(input);
  }

  effortDetails(input: {
    readonly jobId: string;
    readonly cursor?: string;
    readonly route?: string;
  }) {
    return this.#service.effortDetails(input);
  }

  sweep(): Promise<number> {
    return this.#service.sweep();
  }

  scheduled(): Promise<void> {
    return this.#service.scheduled();
  }
}

export default InferenceWorker;
