import { okPretty, okWithNext } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { CollibraClient, CollibraHttpError } from '../utils/collibra-client.js';
import { clientFor } from './_context.js';
import { resolveUser } from '../utils/name-resolution.js';
import type { InverseOp } from '../utils/audit.js';
import {
  ANSWER_INPUT_PROPERTIES,
  ASSESSMENTS_BASE,
  buildQuestionnaire,
  clearedAnswer,
  getAssessment,
  hasAnswerValue,
  isAnswered,
  mineTemplateMetadata,
  resolveAnswer,
  reviewDomainHint,
  unwritableQuestionReason,
  type Answer,
  type TemplateMeta,
} from '../utils/assessments.js';

/**
 * `edit_assessment` — answers questions and edits a conducted assessment
 * through typed operations, sent as a SINGLE atomic PATCH (all-or-nothing).
 * Only the edited questions are sent: Collibra merges content by question id.
 */
export const editAssessmentTool = {
  name: 'edit_assessment',
  description:
    'Answer questions on and edit a conducted assessment via typed operations, applied as a single atomic PATCH (all-or-nothing). ' +
    'Identify the assessment by UUID (assessment_id) or by exact name (assessment_name). ' +
    'Ops: set_answer (question_id plus value, items, assets, users_or_groups or attachments, optional comments; the answer type comes from ' +
    'the current answer or is learned from other assessments of the template — see get_assessment_questionnaire — otherwise pass answer_type), ' +
    'clear_answer, set_status (DRAFT → SUBMITTED → OBSOLETE; submitting needs an Assessment Review domain and cannot be undone), ' +
    'set_name, set_owner (user UUID, username, email address or full name), set_assignees (replace the list), ' +
    'set_visibility (visible to everyone true/false), set_review_domain (domain of the Assessment Review asset). ' +
    'Unedited questions keep their answers. Answer types: TEXT, HTML, DATE, BOOLEAN, ITEMS, NUMBER, EXPRESSION, ASSETS, USERORGROUPS, ATTACHMENTS. ' +
    'Two-step safety: confirm=false (default) previews every resolved op; confirm=true applies. ' +
    'Answer, name, owner, assignee and visibility changes can be reversed with undo_write.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The Collibra instance name (as defined in config.json)' },
      assessment_id: { type: 'string', description: 'UUID of the assessment to edit (preferred).' },
      assessment_name: {
        type: 'string',
        description: 'Exact name of the assessment (used when assessment_id is not known). Ambiguous names return candidates.',
      },
      operations: {
        type: 'array',
        minItems: 1,
        description: 'Ordered list of typed edit operations.',
        items: {
          type: 'object',
          properties: {
            op: {
              type: 'string',
              enum: ['set_answer', 'clear_answer', 'set_status', 'set_name', 'set_owner', 'set_assignees', 'set_visibility', 'set_review_domain'],
            },
            ...ANSWER_INPUT_PROPERTIES,
            question_id: { type: 'string', description: 'For set_answer / clear_answer: the question id (from get_assessment_questionnaire).' },
            value: {
              description:
                'For set_answer: TEXT/HTML/EXPRESSION a string, NUMBER a number, BOOLEAN true/false, DATE "yyyy-MM-dd". ' +
                'For set_status: DRAFT, SUBMITTED or OBSOLETE. For set_name: the new name.',
            },
            owner_id: { type: 'string', description: 'For set_owner: the new owner (UUID, username, email address or full name).' },
            assignees: {
              type: 'array',
              description: 'For set_assignees: full replacement list of assignees.',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: ['USER', 'GROUP'] },
                  id: { type: 'string', description: 'A user (UUID, username, email address or full name), or a group UUID.' },
                },
                required: ['type', 'id'],
              },
            },
            visible: { type: 'boolean', description: 'For set_visibility: true = visible to everyone.' },
            domain_id: { type: 'string', description: 'For set_review_domain: UUID of the domain for the Assessment Review asset.' },
          },
          required: ['op'],
        },
      },
      confirm: {
        type: 'boolean',
        description: 'When false (default), returns a preview. Set true to apply.',
        default: false,
      },
    },
    required: ['instance_name', 'operations'],
  },
  outputSchema: {
    type: 'object',
    description: 'PREVIEW: resolved ops with current vs proposed values. APPLIED: PATCH result.',
    additionalProperties: true,
  },
};

const EMPTY_META: TemplateMeta = { sampled: 0, questions: new Map() };
const STATUSES = ['DRAFT', 'SUBMITTED', 'OBSOLETE'];
const listed = (xs: string[], max = 25) => xs.slice(0, max).join(', ') + (xs.length > max ? `, … (${xs.length - max} more)` : '');

/** Resolve the assessment by id or exact name; ambiguity returns candidates. */
export async function resolveAssessment(
  client: CollibraClient,
  assessmentId?: string,
  assessmentName?: string,
): Promise<{ assessment: any } | { needsInput: ToolResult }> {
  if (assessmentId) return { assessment: await getAssessment(client, assessmentId) };
  if (!assessmentName) {
    return { needsInput: okPretty({ error: true, message: 'Provide assessment_id (UUID) or assessment_name.' }) };
  }
  const list = await client.restCall<any>(`${ASSESSMENTS_BASE}/assessments?name=${encodeURIComponent(assessmentName)}&limit=50`);
  const results: any[] = list.results || [];
  const exact = results.filter((a) => (a.name || '').toLowerCase() === assessmentName.toLowerCase());
  if (exact.length === 1) return { assessment: await getAssessment(client, exact[0].id) };
  return {
    needsInput: okPretty({
      status: 'needs_input',
      message:
        exact.length === 0
          ? `No assessment found with the exact name "${assessmentName}".`
          : `Multiple assessments named "${assessmentName}" — re-call with the assessment_id of the intended one.`,
      candidates: results.slice(0, 10).map((a) => ({ id: a.id, name: a.name, status: a.status })),
    }),
  };
}

export interface AssessmentEditPlan {
  /** The PATCH body. */
  body: Record<string, any>;
  /** Each op resolved (current vs proposed), or with `error`. */
  operations: any[];
  failed: number;
  warnings: string[];
  /** What undo_write will not revert. */
  undoNotes: string[];
  /** The PATCH body that reverses this edit (empty when nothing is reversible). */
  inverseBody: Record<string, any>;
  suggestedReviewDomain?: { id: string; name: string };
}

/**
 * Resolve typed operations against an assessment into one PATCH body, its
 * inverse, and a preview. Shared by edit_assessment and create_assessment.
 */
export async function planAssessmentEdit(
  client: CollibraClient,
  instanceName: string,
  assessment: any,
  operations: any[],
): Promise<AssessmentEditPlan> {
  const content: any[] = Array.isArray(assessment.content) ? assessment.content : [];
  const byId = new Map<string, any>(content.map((q) => [q.id, q]));
  let metaPromise: Promise<TemplateMeta> | undefined;
  const meta = () =>
    (metaPromise ??= assessment.template?.id
      ? mineTemplateMetadata(client, instanceName, assessment.template.id, assessment.template.version)
      : Promise.resolve(EMPTY_META));
  let attachmentList: Promise<any[]> | undefined;
  const attachments = () =>
    (attachmentList ??= client
      .restCall<any>(`${ASSESSMENTS_BASE}/assessments/${encodeURIComponent(assessment.id)}/attachments`)
      .then((r) => (Array.isArray(r) ? r : [])));

  const body: Record<string, any> = {};
  const inverseBody: Record<string, any> = {};
  const entries = new Map<string, { id: string; answer: Answer; comments?: string }>();
  const operationsOut: any[] = [];
  const warnings: string[] = [];
  const undoNotes: string[] = [];
  const unknownQuestion = (qid: unknown) =>
    `Unknown question id "${String(qid)}". Question ids: ${listed(content.map((q) => q.id))}.`;

  for (const raw of operations) {
    const failOp = (error: string) => operationsOut.push({ op: raw.op, raw, error });
    switch (raw.op) {
      case 'set_answer': {
        const q = byId.get(raw.question_id);
        if (!q) {
          failOp(raw.question_id ? unknownQuestion(raw.question_id) : 'set_answer requires question_id.');
          break;
        }
        const unwritable = unwritableQuestionReason(q);
        if (unwritable) {
          failOp(unwritable);
          break;
        }
        let answer: Answer;
        let typeSource: string;
        if (!hasAnswerValue(raw)) {
          if (raw.comments === undefined) {
            failOp('set_answer requires an answer (value, items, assets, users_or_groups or attachments) or comments.');
            break;
          }
          const existing = entries.get(q.id)?.answer ?? q.answer;
          if (!existing) {
            failOp(`Question "${q.id}" is unanswered, and Collibra stores a comment only with an answer: give the answer too.`);
            break;
          }
          answer = existing;
          typeSource = 'current';
        } else {
          const resolved = await resolveAnswer(
            { ...raw, question_id: q.id },
            { client, current: q.answer, meta: (await meta()).questions.get(q.id), attachments },
          );
          if (!resolved.ok) {
            failOp(resolved.error);
            break;
          }
          warnings.push(...resolved.warnings);
          answer = resolved.answer;
          typeSource = resolved.typeSource;
        }
        const comments = raw.comments ?? entries.get(q.id)?.comments;
        entries.set(q.id, { id: q.id, answer, ...(comments !== undefined ? { comments } : {}) });
        operationsOut.push({
          op: raw.op,
          questionId: q.id,
          question: q.name,
          current: q.answer ?? null,
          proposed: answer,
          answerTypeSource: typeSource,
          ...(raw.comments !== undefined ? { comments: raw.comments } : {}),
        });
        break;
      }
      case 'clear_answer': {
        const q = byId.get(raw.question_id);
        if (!q) {
          failOp(raw.question_id ? unknownQuestion(raw.question_id) : 'clear_answer requires question_id.');
          break;
        }
        const unwritableClear = unwritableQuestionReason(q);
        if (unwritableClear) {
          failOp(unwritableClear);
          break;
        }
        if (!isAnswered(q.answer)) {
          failOp(`Question "${q.id}" is not answered.`);
          break;
        }
        const cleared = clearedAnswer(q.answer.type);
        if (!cleared) {
          failOp(`Question "${q.id}": Collibra cannot clear a ${q.answer.type} answer; set a different answer instead.`);
          break;
        }
        entries.set(q.id, { id: q.id, answer: cleared });
        operationsOut.push({ op: raw.op, questionId: q.id, question: q.name, current: q.answer, proposed: cleared });
        break;
      }
      case 'set_status': {
        const status = String(raw.value ?? raw.status ?? '').toUpperCase();
        if (!STATUSES.includes(status)) {
          failOp('set_status value must be DRAFT, SUBMITTED, or OBSOLETE.');
          break;
        }
        const from = assessment.status;
        if (status !== from && !((from === 'DRAFT' && status === 'SUBMITTED') || (from === 'SUBMITTED' && status === 'OBSOLETE'))) {
          failOp(`Collibra cannot change a ${from} assessment to ${status}: statuses only move DRAFT → SUBMITTED → OBSOLETE.`);
          break;
        }
        body.status = status;
        operationsOut.push({ op: raw.op, current: assessment.status, proposed: status });
        break;
      }
      case 'set_name': {
        if (!raw.value) {
          failOp('set_name requires value (the new name).');
          break;
        }
        body.name = raw.value;
        inverseBody.name = assessment.name;
        operationsOut.push({ op: raw.op, current: assessment.name, proposed: raw.value });
        break;
      }
      case 'set_owner': {
        const ownerRef = raw.owner_id ?? raw.value;
        if (!ownerRef) {
          failOp('set_owner requires owner_id: a user UUID, username, email address or full name.');
          break;
        }
        const owner = await resolveUser(client, String(ownerRef));
        if (!owner.ok) {
          failOp(owner.error);
          break;
        }
        body.owner = { id: owner.value.id };
        if (assessment.owner?.id) inverseBody.owner = { id: assessment.owner.id };
        operationsOut.push({ op: raw.op, current: assessment.owner ?? null, proposed: { id: owner.value.id } });
        break;
      }
      case 'set_assignees': {
        if (!Array.isArray(raw.assignees)) {
          failOp('set_assignees requires an assignees array of {type, id}.');
          break;
        }
        // USER assignees may be given by username, email address or full name; groups stay UUIDs.
        const assignees: { type: string; id: string }[] = [];
        const problems: string[] = [];
        for (const assignee of raw.assignees) {
          if (assignee?.type !== 'USER') {
            assignees.push(assignee);
            continue;
          }
          const user = await resolveUser(client, String(assignee.id));
          if (user.ok) assignees.push({ type: 'USER', id: user.value.id });
          else problems.push(user.error);
        }
        if (problems.length) {
          failOp(problems.join(' '));
          break;
        }
        body.assignees = assignees;
        inverseBody.assignees = (assessment.assignees ?? []).map((a: any) => ({ type: a.type, id: a.id }));
        operationsOut.push({ op: raw.op, current: assessment.assignees ?? [], proposed: assignees });
        break;
      }
      case 'set_visibility': {
        if (typeof raw.visible !== 'boolean') {
          failOp('set_visibility requires visible (boolean).');
          break;
        }
        body.isVisibleToEveryone = raw.visible;
        inverseBody.isVisibleToEveryone = assessment.isVisibleToEveryone ?? false;
        operationsOut.push({ op: raw.op, current: assessment.isVisibleToEveryone ?? null, proposed: raw.visible });
        break;
      }
      case 'set_review_domain': {
        if (typeof raw.domain_id !== 'string' || !raw.domain_id) {
          failOp('set_review_domain requires domain_id (UUID of the domain for the Assessment Review asset).');
          break;
        }
        body.assessmentReviewDomain = { id: raw.domain_id };
        operationsOut.push({ op: raw.op, proposed: raw.domain_id });
        break;
      }
      default:
        failOp(`Unknown op: ${raw.op}`);
    }
  }

  if (entries.size) {
    body.content = [...entries.values()];
    const inverseContent: any[] = [];
    for (const entry of entries.values()) {
      const q = byId.get(entry.id);
      const answer: Answer | null = q.answer ?? clearedAnswer(entry.answer.type);
      if (!answer) {
        undoNotes.push(`Question "${entry.id}": undo cannot remove the new ${entry.answer.type} answer (Collibra cannot clear ${entry.answer.type} answers).`);
        continue;
      }
      const commentsChanged = entry.comments !== undefined && entry.comments !== (q.comments ?? undefined);
      inverseContent.push({ id: entry.id, answer, ...(commentsChanged ? { comments: q.comments ?? '' } : {}) });
    }
    if (inverseContent.length) inverseBody.content = inverseContent;
  }
  if (body.status && body.status !== assessment.status) {
    undoNotes.push(`The status change (${assessment.status} → ${body.status}) cannot be undone: Collibra only moves an assessment forward (DRAFT → SUBMITTED → OBSOLETE).`);
  }
  if (body.assessmentReviewDomain) {
    undoNotes.push('The review domain change is not undone: the API does not report the previous domain.');
  }

  let suggestedReviewDomain: { id: string; name: string } | undefined;
  if (body.status === 'SUBMITTED' && assessment.status !== 'SUBMITTED') {
    const unanswered = content.filter((q) => !isAnswered(entries.get(q.id)?.answer ?? q.answer));
    if (unanswered.length) {
      warnings.push(
        `${unanswered.length} of ${content.length} questions will be unanswered when submitted: ${listed(unanswered.map((q) => q.id), 15)}. ` +
          'Collibra does not report which questions are required; check them before submitting.',
      );
    }
    if (!body.assessmentReviewDomain) {
      suggestedReviewDomain = await reviewDomainHint(client, await meta());
      warnings.push(
        'Submitting needs an Assessment Review domain. If none was set when the assessment was created, Collibra fails the submit ' +
          'with HTTP 500: add a set_review_domain op' +
          (suggestedReviewDomain
            ? ` (other assessments of this template are reviewed in "${suggestedReviewDomain.name}", domain_id ${suggestedReviewDomain.id}).`
            : '.'),
      );
    }
  }

  return {
    body,
    operations: operationsOut,
    failed: operationsOut.filter((o) => o.error).length,
    warnings,
    undoNotes,
    inverseBody,
    ...(suggestedReviewDomain ? { suggestedReviewDomain } : {}),
  };
}

/**
 * PATCH an assessment. A failed submit without a review domain gets the likely
 * cause; any other server error is followed by a read, because Collibra can
 * accept part of a bad PATCH and leave the assessment unreadable.
 */
export async function patchAssessment(client: CollibraClient, id: string, body: Record<string, any>): Promise<any> {
  try {
    return await client.restCallWithBody<any>(`${ASSESSMENTS_BASE}/assessments/${encodeURIComponent(id)}`, 'PATCH', body);
  } catch (error) {
    if (!(error instanceof CollibraHttpError) || error.status < 500) throw error;
    if (body.status === 'SUBMITTED' && !body.assessmentReviewDomain && error.status === 500) {
      throw new Error(
        `${error.message} — Collibra fails a submit with HTTP 500 when the assessment has no Assessment Review domain: ` +
          'retry with a set_review_domain op (domain_id of the domain where Assessment Review assets go).',
      );
    }
    try {
      await getAssessment(client, id);
    } catch (readError) {
      if (readError instanceof CollibraHttpError && readError.status >= 500) {
        throw new Error(
          `${error.message} — the assessment can no longer be read either (GET fails with HTTP ${readError.status}): ` +
            'Collibra stored something it cannot load. While it exists, every assessment list that would include it fails too, ' +
            `for all users. Delete it (DELETE ${ASSESSMENTS_BASE}/assessments/${id}) and recreate it, applying the answers ` +
            'in smaller batches to find the one Collibra rejects.',
        );
      }
    }
    throw error;
  }
}

/** Compare what Collibra stored with what was sent: it silently converts unknown choices and mismatched types. */
export function storedAnswerWarnings(response: any, sent: { id: string; answer: Answer }[]): string[] {
  const stored = new Map<string, any>((response?.content ?? []).map((q: any) => [q.id, q.answer]));
  const warnings: string[] = [];
  for (const { id, answer } of sent) {
    const got = stored.get(id);
    if (!got || !isAnswered(answer)) continue;
    if (got.type !== answer.type) {
      warnings.push(`Question "${id}": Collibra stored the ${answer.type} answer as ${got.type}; check it with get_assessment_questionnaire.`);
    } else if (answer.type === 'ITEMS' && Array.isArray(got.value)) {
      const storedIds = new Set(got.value.map((i: any) => i?.id));
      const unrecognised = (answer.value as any[]).filter((i) => i.id !== 'other' && !storedIds.has(i.id)).map((i) => i.value);
      if (unrecognised.length) {
        warnings.push(
          `Question "${id}": Collibra did not recognise the choice(s) ${unrecognised.map((v) => `"${v}"`).join(', ')} and stored them as the free-text choice "other".`,
        );
      }
    }
  }
  return warnings;
}

export async function executeEditAssessment(args: any): Promise<ToolResult> {
  const { instance_name, assessment_id, assessment_name, operations, confirm = false } = args;
  const { client } = clientFor(instance_name);

  const target = await resolveAssessment(client, assessment_id, assessment_name);
  if ('needsInput' in target) return target.needsInput;
  const assessment = target.assessment;
  const summary = {
    id: assessment.id,
    name: assessment.name,
    status: assessment.status,
    ...(assessment.template ? { template: { id: assessment.template.id, name: assessment.template.name, version: assessment.template.version } } : {}),
  };

  const plan = await planAssessmentEdit(client, instance_name, assessment, operations);
  if (plan.failed > 0) {
    return okPretty({
      error: true,
      message: `${plan.failed} operation(s) failed to resolve — nothing was changed (the PATCH is all-or-nothing).`,
      assessment: summary,
      operations: plan.operations,
    });
  }
  const undo = plan.undoNotes.length ? { fullyReversible: false, notes: plan.undoNotes } : { fullyReversible: true };

  if (!confirm) {
    return okPretty({
      mode: 'PREVIEW — no changes made',
      assessment: summary,
      operationCount: plan.operations.length,
      operations: plan.operations,
      ...(plan.warnings.length ? { warnings: plan.warnings } : {}),
      ...(plan.suggestedReviewDomain ? { suggestedReviewDomain: plan.suggestedReviewDomain } : {}),
      undo,
      patchFields: Object.keys(plan.body),
      instructions: 'To apply all operations atomically, call again with confirm=true.',
    });
  }

  const response = await patchAssessment(client, assessment.id, plan.body);
  const warnings = [...plan.warnings, ...storedAnswerWarnings(response, plan.body.content ?? [])];
  const inverseOps: InverseOp[] = Object.keys(plan.inverseBody).length
    ? [
        {
          method: 'PATCH',
          path: `${ASSESSMENTS_BASE}/assessments/${assessment.id}`,
          body: plan.inverseBody,
          description: `Restore ${Object.keys(plan.inverseBody).join(', ')} of assessment "${assessment.name}"`,
        },
      ]
    : [];

  return okWithNext(
    {
      mode: 'APPLIED',
      assessment: { ...summary, name: response?.name ?? assessment.name, status: response?.status ?? assessment.status },
      operationsApplied: plan.operations.length,
      operations: plan.operations,
      ...(warnings.length ? { warnings } : {}),
      ...(Array.isArray(response?.content) ? { progress: buildQuestionnaire(response, EMPTY_META).progress } : {}),
      ...(plan.undoNotes.length ? { notUndoable: plan.undoNotes } : {}),
      ...(inverseOps.length ? { _undo: inverseOps } : {}),
    },
    [{ tool: 'get_assessment_questionnaire', args: { instance_name, assessment_id: assessment.id }, why: 'Review the answers and what is still unanswered.' }],
    true,
  );
}
