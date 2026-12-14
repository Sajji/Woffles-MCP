/**
 * Shared shape of the user-administration write tools (manage_users,
 * manage_user_groups, manage_roles, manage_responsibilities, user_lifecycle):
 * each builds a plan (changes, blockers, warnings) for both the preview and
 * the apply call, so an apply re-checks everything against current state.
 */
import type { InverseOp } from '../utils/audit.js';
import { ok, okPretty } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';

export interface AdminPlan {
  changes: unknown[];
  blockers: string[];
  warnings: string[];
  /** Already in the requested state; nothing to do for these. */
  skipped?: unknown[];
}

export function previewResult(tool: string, action: string, plan: AdminPlan, extra: Record<string, unknown> = {}): ToolResult {
  const status = plan.blockers.length ? 'blocked' : plan.changes.length ? 'ready' : 'nothing_to_do';
  return okPretty({
    mode: 'PREVIEW — nothing changed',
    tool,
    action,
    status,
    ...extra,
    changes: plan.changes,
    ...(plan.skipped?.length ? { skipped: plan.skipped } : {}),
    ...(plan.blockers.length ? { blockers: plan.blockers } : {}),
    ...(plan.warnings.length ? { warnings: plan.warnings } : {}),
    instructions:
      status === 'blocked'
        ? 'Resolve the blockers above; nothing can be applied until they are gone.'
        : status === 'nothing_to_do'
          ? 'Everything is already in the requested state.'
          : 'Review these changes with the user. Call again with the same arguments and confirm=true to apply them.',
  });
}

/** The apply call found blockers (state may have changed since the preview). */
export function refusedResult(instance: string, plan: AdminPlan): ToolResult {
  return ok({ error: true, instance, status: 'blocked', message: `Nothing was changed: ${plan.blockers.join(' ')}`, blockers: plan.blockers });
}

/**
 * The applied result. `undo` lists the inverse REST calls of what succeeded,
 * in the order to apply them; auditedExecute moves them into the audit log.
 * Partial success is reported as such, never as a plain error.
 */
export function appliedResult(
  action: string,
  applied: unknown[],
  errors: string[],
  undo: InverseOp[],
  extra: Record<string, unknown> = {},
): ToolResult {
  const failedAll = errors.length > 0 && applied.length === 0;
  return okPretty({
    mode: 'APPLIED',
    action,
    ...(errors.length ? { status: failedAll ? 'error' : 'partial', error: failedAll, ...(failedAll ? { message: errors[0] } : {}) } : {}),
    applied,
    ...(errors.length ? { errors } : {}),
    ...extra,
    ...(undo.length ? { _undo: undo } : {}),
  });
}

/** Run one step; record a success or an error message. */
export async function attempt<T>(label: string, errors: string[], fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (error) {
    errors.push(`${label}: ${(error as Error).message}`);
    return undefined;
  }
}
