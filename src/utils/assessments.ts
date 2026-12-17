/**
 * Shared helpers for the Assessments v2 API tools.
 *
 * The public API exposes no question metadata: a template has no questions, and
 * an assessment's unanswered question carries only its id, name and
 * description. Answer types and choice lists are therefore learned from the
 * answers given in other assessments of the same template version.
 *
 * Verified API behaviour the helpers rely on:
 *   - PATCH `content` merges by question id; an entry must carry an `answer`.
 *   - An unknown question id is silently ignored, so ids are checked here.
 *   - ITEMS answers are `[{id, value}]` matched by choice id; an unknown id is
 *     stored as the free-text choice `other`.
 *   - Text answers clear to "", list answers clear to []. BOOLEAN, NUMBER and
 *     DATE answers cannot be cleared.
 */
import type { CollibraClient } from './collibra-client.js';
import { resolveUser } from './name-resolution.js';
import { resolveGroup } from './principals.js';
import { currentContext } from './request-context.js';
import { isUuid } from './validation.js';

export const ASSESSMENTS_BASE = '/rest/assessments/v2';

/** Expected shapes for JSON-string arguments, quoted in error messages. */
export const ASSESSMENT_JSON_FORMATS = {
  assignees: '[{"type":"USER","id":"uuid"}]',
  content: '[{"id":"questionId","answer":{"type":"BOOLEAN","value":true}}]',
} as const;

/**
 * Parse a JSON-string tool argument (assignees / content). Throws a descriptive
 * error on invalid JSON; the dispatcher reports it as a standard error result.
 */
export function parseJsonArg(name: keyof typeof ASSESSMENT_JSON_FORMATS, value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`Invalid JSON in ${name} field. Expected format: ${ASSESSMENT_JSON_FORMATS[name]}`);
  }
}

export const ANSWER_TYPES = ['TEXT', 'HTML', 'DATE', 'BOOLEAN', 'ITEMS', 'NUMBER', 'EXPRESSION', 'ASSETS', 'USERORGROUPS', 'ATTACHMENTS'] as const;
const LIST_TYPES = new Set(['ITEMS', 'ASSETS', 'USERORGROUPS', 'ATTACHMENTS']);
const TEXT_TYPES = new Set(['TEXT', 'HTML', 'EXPRESSION']);

export interface Answer {
  type: string;
  value: unknown;
}

/** A real answer: cleared text ("") and cleared lists ([]) count as unanswered. */
export function isAnswered(answer: any): boolean {
  if (!answer || answer.value === undefined || answer.value === null) return false;
  if (typeof answer.value === 'string') return answer.value.trim() !== '';
  if (Array.isArray(answer.value)) return answer.value.length > 0;
  return true;
}

/** The answer that clears a question of this type, or null when the API cannot clear it. */
export function clearedAnswer(type: string): Answer | null {
  if (TEXT_TYPES.has(type)) return { type, value: '' };
  if (LIST_TYPES.has(type)) return { type, value: [] };
  return null;
}

/**
 * Why a question cannot be written through the API, or undefined when it can.
 * Verified live: any answer to the AI Foundry project question of the
 * "Data and AI Models" template fails with HTTP 500 and leaves the assessment
 * unreadable, which also fails every assessment list that would include it.
 */
export function unwritableQuestionReason(question: { id?: string; name?: string }): string | undefined {
  if (question.id === 'project_id' && /foundry/i.test(question.name ?? '')) {
    return (
      `Question "${question.id}" (AI Foundry project) cannot be written through the API: Collibra fails the write with HTTP 500 ` +
      'and the assessment can no longer be read, which also breaks assessment lists for every user. Answer it in the Collibra UI.'
    );
  }
  return undefined;
}

/** Fetch an assessment by id. */
export function getAssessment(client: CollibraClient, id: string): Promise<any> {
  return client.restCall<any>(`${ASSESSMENTS_BASE}/assessments/${encodeURIComponent(id)}`);
}

// ---------------------------------------------------------------------------
// Question metadata, mined from other assessments of the same template version
// ---------------------------------------------------------------------------

export interface QuestionMeta {
  /** Answer types seen for this question, with how often. */
  types: Record<string, number>;
  /** ITEMS choices seen (the free-text `other` choice excluded). */
  choices: { id: string; label: string }[];
  /** Some answer used the free-text `other` choice. */
  allowsOther: boolean;
}

export interface TemplateMeta {
  /** How many assessments were sampled. */
  sampled: number;
  questions: Map<string, QuestionMeta>;
  /** An Assessment Review asset of a submitted sample, to suggest a review domain. */
  reviewAssetId?: string;
  error?: string;
}

const MINE_PAGE_SIZE = 50;
const MINE_MAX_PAGES = 4;
const MINE_TTL_MS = 2 * 60_000;
const mineCache = new Map<string, { at: number; meta: Promise<TemplateMeta> }>();

/**
 * Answer types and choices per question of a template version, learned from up
 * to 200 assessments the caller can see. Cached briefly per instance and user;
 * never throws (an unreadable sample yields empty metadata with `error`).
 */
export function mineTemplateMetadata(
  client: CollibraClient,
  instanceName: string,
  templateId: string,
  version: string | number,
): Promise<TemplateMeta> {
  const key = [instanceName, currentContext().credentials?.username ?? '', templateId, String(version)].join('|');
  const hit = mineCache.get(key);
  if (hit && Date.now() - hit.at < MINE_TTL_MS) return hit.meta;
  const meta = mine(client, templateId, String(version)).catch(
    (error): TemplateMeta => ({ sampled: 0, questions: new Map(), error: (error as Error).message }),
  );
  mineCache.set(key, { at: Date.now(), meta });
  return meta;
}

/** Forget mined metadata (tests). */
export function clearTemplateMetadataCache(): void {
  mineCache.clear();
}

async function mine(client: CollibraClient, templateId: string, version: string): Promise<TemplateMeta> {
  const questions = new Map<string, QuestionMeta>();
  let sampled = 0;
  let reviewAssetId: string | undefined;
  let cursor = '';
  for (let page = 0; page < MINE_MAX_PAGES; page++) {
    const params = new URLSearchParams({ templateId, templateVersion: version, limit: String(MINE_PAGE_SIZE) });
    if (cursor) params.set('cursor', cursor);
    const resp = await client.restCall<any>(`${ASSESSMENTS_BASE}/assessments?${params.toString()}`);
    for (const a of resp.results ?? []) {
      sampled++;
      if (!reviewAssetId && a.assessmentReview?.id) reviewAssetId = a.assessmentReview.id;
      for (const q of a.content ?? []) {
        if (!isAnswered(q.answer) || typeof q.answer.type !== 'string') continue;
        let m = questions.get(q.id);
        if (!m) questions.set(q.id, (m = { types: {}, choices: [], allowsOther: false }));
        m.types[q.answer.type] = (m.types[q.answer.type] ?? 0) + 1;
        if (q.answer.type !== 'ITEMS' || !Array.isArray(q.answer.value)) continue;
        for (const item of q.answer.value) {
          if (item?.id === 'other') m.allowsOther = true;
          else if (typeof item?.id === 'string' && !m.choices.some((c) => c.id === item.id)) {
            m.choices.push({ id: item.id, label: String(item.value ?? item.id) });
          }
        }
      }
    }
    if (!resp.nextCursor) break;
    cursor = resp.nextCursor;
  }
  return { sampled, questions, ...(reviewAssetId ? { reviewAssetId } : {}) };
}

/** The most often observed answer type, and every type seen when there were several. */
export function observedType(meta?: QuestionMeta): { type: string; alternatives: string[] } | null {
  const seen = Object.entries(meta?.types ?? {}).sort((a, b) => b[1] - a[1]);
  return seen.length ? { type: seen[0][0], alternatives: seen.map(([t]) => t) } : null;
}

/** The domain holding a sampled Assessment Review asset: where submitted reviews of this template go. */
export async function reviewDomainHint(client: CollibraClient, meta: TemplateMeta): Promise<{ id: string; name: string } | undefined> {
  if (!meta.reviewAssetId) return undefined;
  try {
    const asset = await client.restCall<any>(`/rest/2.0/assets/${encodeURIComponent(meta.reviewAssetId)}`);
    return asset?.domain?.id ? { id: asset.domain.id, name: asset.domain.name } : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Questionnaire view
// ---------------------------------------------------------------------------

/** Each question with its current answer, its (known or likely) answer type and choices, plus progress. */
export function buildQuestionnaire(assessment: any, meta: TemplateMeta) {
  const content: any[] = Array.isArray(assessment.content) ? assessment.content : [];
  const questions = content.map((q) => {
    const m = meta.questions.get(q.id);
    const observed = observedType(m);
    const answered = isAnswered(q.answer);
    const type = q.answer?.type ?? observed?.type;
    const uiOnly = unwritableQuestionReason(q);
    return {
      id: q.id,
      name: q.name,
      ...(q.description ? { description: q.description } : {}),
      answered,
      ...(answered ? { answer: q.answer } : {}),
      ...(q.comments ? { comments: q.comments } : {}),
      answerType: type ?? null,
      answerTypeSource: q.answer?.type ? 'current' : observed ? 'observed' : 'unknown',
      ...(!q.answer?.type && observed && observed.alternatives.length > 1 ? { observedTypes: observed.alternatives } : {}),
      ...(m?.choices.length ? { knownChoices: m.choices } : {}),
      ...(m?.allowsOther ? { allowsOther: true } : {}),
      ...(uiOnly ? { uiOnly: true, uiOnlyReason: uiOnly } : {}),
    };
  });
  const unanswered = questions.filter((q) => !q.answered);
  return {
    progress: { answered: questions.length - unanswered.length, total: questions.length, unanswered: unanswered.map((q) => q.id) },
    questions,
  };
}

// ---------------------------------------------------------------------------
// Answer resolution
// ---------------------------------------------------------------------------

/** What a caller gives to answer one question. */
export interface AnswerInput {
  question_id: string;
  answer_type?: string;
  value?: unknown;
  items?: Array<string | { id: string; value?: string }>;
  assets?: string[];
  users_or_groups?: Array<{ type: string; id: string } | string>;
  attachments?: string[];
  comments?: string;
}

/** JSON-schema properties of an {@link AnswerInput}, shared by edit_assessment and create_assessment. */
export const ANSWER_INPUT_PROPERTIES = {
  question_id: { type: 'string', description: 'The question id (from get_assessment_questionnaire).' },
  answer_type: {
    type: 'string',
    enum: [...ANSWER_TYPES],
    description:
      'The answer type. Optional when the question is already answered or other assessments of this template answered it ' +
      '(see answerType in get_assessment_questionnaire). Free-text questions are usually HTML.',
  },
  value: {
    description: 'TEXT/HTML/EXPRESSION: a string. NUMBER: a number. BOOLEAN: true/false. DATE: "yyyy-MM-dd".',
  },
  items: {
    type: 'array',
    description:
      'ITEMS (choice) answers: each a choice label or id (matched against knownChoices), or {id, value} for a choice not seen ' +
      'before, or {id: "other", value: "<free text>"} where the question accepts a free-text Other.',
    items: {
      anyOf: [
        { type: 'string' },
        { type: 'object', properties: { id: { type: 'string' }, value: { type: 'string' } }, required: ['id'] },
      ],
    },
  },
  assets: { type: 'array', items: { type: 'string' }, description: 'ASSETS answers: asset UUIDs or exact asset names.' },
  users_or_groups: {
    type: 'array',
    description: 'USERORGROUPS answers: {type: "USER", id: UUID, username, email or full name} or {type: "GROUP", id: UUID or group name}.',
    items: {
      type: 'object',
      properties: { type: { type: 'string', enum: ['USER', 'GROUP'] }, id: { type: 'string' } },
      required: ['type', 'id'],
    },
  },
  attachments: {
    type: 'array',
    items: { type: 'string' },
    description: 'ATTACHMENTS answers: attachment UUIDs or file names of files already uploaded to this assessment (upload_assessment_attachment).',
  },
  comments: { type: 'string', description: 'Optional comment on the answer. Alone (no answer fields) it re-uses the current answer.' },
} as const;

/** Whether the input carries any answer value (as opposed to only a comment). */
export function hasAnswerValue(input: AnswerInput): boolean {
  return ['value', 'items', 'assets', 'users_or_groups', 'attachments'].some((k) => (input as any)[k] !== undefined);
}

export interface AnswerContext {
  client: CollibraClient;
  /** The question's current answer, if any. */
  current?: any;
  meta?: QuestionMeta;
  /** This assessment's attachments, loaded on first use (absent before the assessment exists). */
  attachments?: () => Promise<any[]>;
}

export type AnswerResolution =
  | { ok: true; answer: Answer; typeSource: 'explicit' | 'current' | 'observed' | 'input'; warnings: string[] }
  | { ok: false; error: string };

const norm = (s: unknown) => (typeof s === 'string' ? s.trim().replace(/\s+/g, ' ').toLowerCase() : '');
const asList = (v: unknown): unknown[] | undefined => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);
const listed = (xs: string[], max = 15) => xs.slice(0, max).join('; ') + (xs.length > max ? `; … (${xs.length - max} more)` : '');

/** Turn what the caller gave into the API answer for one question. */
export async function resolveAnswer(input: AnswerInput, ctx: AnswerContext): Promise<AnswerResolution> {
  const qid = input.question_id;
  const warnings: string[] = [];
  const typed = answerTypeFor(input, ctx);
  if ('error' in typed) return { ok: false, error: typed.error };
  if (typed.warning) warnings.push(typed.warning);
  const { type, source } = typed;
  const fail = (error: string): AnswerResolution => ({ ok: false, error: `Question "${qid}" (${type}): ${error}` });

  switch (type) {
    case 'TEXT':
    case 'HTML':
    case 'EXPRESSION': {
      if (typeof input.value !== 'string' && typeof input.value !== 'number') return fail('value must be a string.');
      return { ok: true, answer: { type, value: String(input.value) }, typeSource: source, warnings };
    }
    case 'NUMBER': {
      const n = typeof input.value === 'number' ? input.value : typeof input.value === 'string' && input.value.trim() ? Number(input.value) : NaN;
      if (!Number.isFinite(n)) return fail('value must be a number.');
      return { ok: true, answer: { type, value: n }, typeSource: source, warnings };
    }
    case 'BOOLEAN': {
      const v = input.value;
      const b = typeof v === 'boolean' ? v : ['true', 'yes'].includes(norm(v)) ? true : ['false', 'no'].includes(norm(v)) ? false : undefined;
      if (b === undefined) return fail('value must be true or false.');
      return { ok: true, answer: { type, value: b }, typeSource: source, warnings };
    }
    case 'DATE': {
      const v = input.value;
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) {
        return fail('value must be a date as yyyy-MM-dd.');
      }
      return { ok: true, answer: { type, value: v }, typeSource: source, warnings };
    }
    case 'ITEMS': {
      const list = input.items ?? asList(input.value);
      if (!list?.length) return fail('items must list at least one choice (use clear_answer to remove the answer).');
      const choices = ctx.meta?.choices ?? [];
      const value: { id: string; value: string }[] = [];
      for (const item of list) {
        if (item && typeof item === 'object') {
          const { id, value: label } = item as { id?: unknown; value?: unknown };
          if (typeof id !== 'string' || !id) return fail('each {id, value} item needs an id.');
          const known = choices.find((c) => c.id === id);
          value.push({ id, value: typeof label === 'string' ? label : known?.label ?? id });
          continue;
        }
        if (typeof item !== 'string' || !item.trim()) return fail('each item must be a choice label or id.');
        const match =
          choices.find((c) => c.id === item) ?? choices.find((c) => norm(c.label) === norm(item)) ?? choices.find((c) => norm(c.id) === norm(item));
        if (match) {
          value.push({ id: match.id, value: match.label });
        } else if (choices.length) {
          return fail(
            `"${item}" is not a known choice. Known choices: ${listed(choices.map((c) => (c.id === c.label ? c.label : `${c.label} (id ${c.id})`)))}. ` +
              'For a valid choice nobody has picked yet pass {id: "<choice id>"}' +
              (ctx.meta?.allowsOther ? '; for free text pass {id: "other", value: "<text>"}.' : '.'),
          );
        } else {
          value.push({ id: item, value: item });
          warnings.push(
            `Question "${qid}": its choices are unknown (no other assessment answered it), so "${item}" is sent as the choice id. ` +
              'If that is not a real choice id, Collibra stores it as the free-text choice "other".',
          );
        }
      }
      return { ok: true, answer: { type, value }, typeSource: source, warnings };
    }
    case 'ASSETS': {
      const list = input.assets ?? asList(input.value);
      if (!list?.length) return fail('assets must list at least one asset (use clear_answer to remove the answer).');
      const value: { id: string }[] = [];
      for (const ref of list) {
        if (typeof ref !== 'string' || !ref.trim()) return fail('each asset must be a UUID or an exact asset name.');
        const asset = await resolveAssetRef(ctx.client, ref);
        if (!asset.ok) return fail(asset.error);
        value.push({ id: asset.id });
      }
      return { ok: true, answer: { type, value }, typeSource: source, warnings };
    }
    case 'USERORGROUPS': {
      const list = input.users_or_groups ?? asList(input.value);
      if (!list?.length) return fail('users_or_groups must list at least one user or group (use clear_answer to remove the answer).');
      const value: { type: string; id: string }[] = [];
      for (const raw of list as any[]) {
        const entry = typeof raw === 'string' ? { type: 'USER', id: raw } : raw;
        if (!entry || typeof entry.id !== 'string' || !['USER', 'GROUP'].includes(entry.type)) {
          return fail('each entry must be {type: "USER" | "GROUP", id}.');
        }
        if (entry.type === 'USER') {
          const user = await resolveUser(ctx.client, entry.id);
          if (!user.ok) return fail(user.error);
          value.push({ type: 'USER', id: user.value.id });
        } else {
          const group = await resolveGroup(ctx.client, entry.id);
          if (!group.ok) return fail(group.error);
          value.push({ type: 'GROUP', id: group.value.id });
        }
      }
      return { ok: true, answer: { type, value }, typeSource: source, warnings };
    }
    case 'ATTACHMENTS': {
      const list = input.attachments ?? asList(input.value);
      if (!list?.length) return fail('attachments must list at least one attachment (use clear_answer to remove the answer).');
      if (!ctx.attachments) return fail('upload the files with upload_assessment_attachment first, then answer with edit_assessment.');
      const files = await ctx.attachments();
      const value: { id: string }[] = [];
      for (const ref of list) {
        const file = typeof ref === 'string' ? files.find((f) => f.id === ref) ?? files.find((f) => norm(f.fileName) === norm(ref)) : undefined;
        if (!file) {
          return fail(
            `no attachment "${String(ref)}" on this assessment. ` +
              (files.length ? `Attachments: ${listed(files.map((f) => `${f.fileName} (${f.id})`))}.` : 'It has no attachments: upload with upload_assessment_attachment.'),
          );
        }
        value.push({ id: file.id });
      }
      return { ok: true, answer: { type, value }, typeSource: source, warnings };
    }
    default:
      return fail(`unsupported answer type. Use one of ${ANSWER_TYPES.join(', ')}.`);
  }
}

function answerTypeFor(
  input: AnswerInput,
  ctx: AnswerContext,
): { type: string; source: 'explicit' | 'current' | 'observed' | 'input'; warning?: string } | { error: string } {
  const qid = input.question_id;
  const current: string | undefined = ctx.current?.type;
  if (input.answer_type) {
    const type = input.answer_type.toUpperCase();
    if (!(ANSWER_TYPES as readonly string[]).includes(type)) return { error: `Question "${qid}": answer_type must be one of ${ANSWER_TYPES.join(', ')}.` };
    const known = current ?? observedType(ctx.meta)?.type;
    return {
      type,
      source: 'explicit',
      ...(known && known !== type
        ? { warning: `Question "${qid}" is answered as ${known} elsewhere; Collibra converts an answer to the question's own type, which can garble it.` }
        : {}),
    };
  }
  if (current) return { type: current, source: 'current' };
  const observed = observedType(ctx.meta);
  if (observed) {
    return {
      type: observed.type,
      source: 'observed',
      ...(observed.alternatives.length > 1
        ? { warning: `Question "${qid}" was answered with several types (${observed.alternatives.join(', ')}); using ${observed.type}.` }
        : {}),
    };
  }
  if (input.items !== undefined) return { type: 'ITEMS', source: 'input' };
  if (input.assets !== undefined) return { type: 'ASSETS', source: 'input' };
  if (input.users_or_groups !== undefined) return { type: 'USERORGROUPS', source: 'input' };
  if (input.attachments !== undefined) return { type: 'ATTACHMENTS', source: 'input' };
  if (typeof input.value === 'boolean') return { type: 'BOOLEAN', source: 'input' };
  if (typeof input.value === 'number') return { type: 'NUMBER', source: 'input' };
  return {
    error:
      `Question "${qid}": its answer type is unknown (it is unanswered and no other assessment of this template version answered it). ` +
      'Pass answer_type — free-text questions are usually HTML.',
  };
}

/** Asset by UUID or exact name; several assets sharing the name is an error listing them. */
async function resolveAssetRef(client: CollibraClient, ref: string): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const text = ref.trim();
  if (isUuid(text)) return { ok: true, id: text };
  const params = new URLSearchParams({ name: text, nameMatchMode: 'EXACT', limit: '10' });
  const resp = await client.restCall<{ results?: any[] }>(`/rest/2.0/assets?${params.toString()}`);
  const matches = (resp.results ?? []).filter((a) => norm(a.name) === norm(text));
  if (matches.length === 1) return { ok: true, id: matches[0].id };
  if (matches.length > 1) {
    const candidates = matches.map((a) => `${a.name} [${a.type?.name ?? '?'}] in ${a.domain?.name ?? '?'} (${a.id})`);
    return { ok: false, error: `asset name "${ref}" is ambiguous: ${listed(candidates)}. Use the UUID.` };
  }
  return { ok: false, error: `no asset named "${ref}". Use search_assets_by_name to find it.` };
}
