import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-call state that outbound Collibra requests need but tool executors
 * should not have to pass around: the MCP request's abort signal and, in HTTP
 * passthrough mode, the caller's own Collibra credentials.
 */
export interface RequestContext {
  /** Aborted when the MCP client cancels the tool call. */
  signal?: AbortSignal;
  /** Caller-supplied credentials; override the instance's configured account. */
  credentials?: { username: string; password: string };
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentContext(): RequestContext {
  return storage.getStore() ?? {};
}
