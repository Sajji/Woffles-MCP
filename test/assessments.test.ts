/**
 * Filling out assessments against a stateful in-process mock of the
 * Assessments v2 API that behaves like the real one (verified live): PATCH
 * merges content by question id, rejects entries without an answer and
 * bare-string ITEMS, ignores unknown question ids, stores unknown choices as
 * "other", and fails a submit without a review domain with HTTP 500.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { withPreviewToken } from './helpers/preview.js';

const uid = (kind: string, n: number) => `${kind.padEnd(8, '0')}-0000-0000-0000-${String(n).padStart(12, '0')}`;
const A = uid('a1', 1); // the DRAFT being filled out
const B = uid('a1', 2); // a SUBMITTED assessment of the same template version
const TEMPLATE = uid('b1', 1);
const REVIEW = uid('c1', 1);
const DOMAIN = uid('d1', 1);
const MODEL = uid('e1', 1);
const JANE = uid('f1', 1);
const REVIEWERS = uid('f2', 1);
const EVIDENCE = uid('f3', 1);
const API = '/rest/assessments/v2';

const CHOICES: Record<string, string> = { 'Item 1': 'Yes', 'Item 2': 'No', 'Item 3': 'Maybe' };
const QUESTIONS = ['q_text', 'q_choice', 'q_new', 'q_flag', 'q_assets', 'q_people', 'q_files'];
const TYPES: Record<string, string> = {
  q_text: 'HTML', q_choice: 'ITEMS', q_new: 'TEXT', q_flag: 'BOOLEAN', q_assets: 'ASSETS', q_people: 'USERORGROUPS', q_files: 'ATTACHMENTS',
};

const question = (id: string, answer?: any) => ({ id, name: `Question ${id}`, ...(answer ? { answer } : {}) });
function initialState() {
  return {
    assessments: {
      [A]: {
        id: A, name: 'Claims screening', status: 'DRAFT', template: { id: TEMPLATE, name: 'Business Context', version: 3 },
        owner: { id: JANE }, assignees: [], isVisibleToEveryone: false, reviewDomain: null as string | null,
        content: QUESTIONS.map((q) =>
          q === 'q_text' ? question(q, { type: 'HTML', value: 'old' }) : q === 'q_flag' ? question(q, { type: 'BOOLEAN', value: false }) : question(q)),
      },
      [B]: {
        id: B, name: 'Older one', status: 'SUBMITTED', template: { id: TEMPLATE, name: 'Business Context', version: 3 },
        owner: { id: JANE }, assignees: [], assessmentReview: { id: REVIEW }, reviewDomain: DOMAIN,
        content: [
          question('q_text', { type: 'HTML', value: 'text' }),
          question('q_choice', { type: 'ITEMS', value: [{ id: 'Item 2', value: 'No' }] }),
          question('q_new'),
          question('q_flag', { type: 'BOOLEAN', value: true }),
          question('q_assets', { type: 'ASSETS', value: [{ id: MODEL }] }),
          question('q_people', { type: 'USERORGROUPS', value: [{ type: 'USER', id: JANE }] }),
          question('q_files', { type: 'ATTACHMENTS', value: [{ id: uid('f3', 9) }] }),
        ],
      },
    } as Record<string, any>,
    attachments: { [A]: [{ id: EVIDENCE, fileName: 'evidence.txt' }] } as Record<string, any[]>,
    seq: 0,
    // A question whose PATCH leaves the assessment unreadable, as Collibra does for the AI Foundry project question.
    brickOn: null as string | null,
    bricked: new Set<string>(),
  };
}

let server: Server;
let dir: string;
let registry: any;
let state = initialState();
const requests: { method: string; path: string; body?: any; raw: string }[] = [];

const view = ({ reviewDomain, ...a }: any) => a;

function patchAssessment(a: any, body: any): [unknown, number?] {
  if (state.brickOn && (body.content ?? []).some((e: any) => e.id === state.brickOn)) {
    state.bricked.add(a.id);
    return [{ userMessage: 'There was an error processing the request.' }, 500];
  }
  for (const entry of body.content ?? []) {
    const answer = entry.answer;
    if (!answer || typeof answer.type !== 'string') return [{ userMessage: 'The request is not valid.' }, 400];
    if (answer.type === 'ITEMS' && !answer.value.every((i: any) => i && typeof i.id === 'string')) {
      return [{ userMessage: 'The request is not valid.' }, 400];
    }
  }
  if (body.status && body.status !== a.status) {
    const allowed = (a.status === 'DRAFT' && body.status === 'SUBMITTED') || (a.status === 'SUBMITTED' && body.status === 'OBSOLETE');
    if (!allowed) return [{ userMessage: 'The status of the assessment cannot be changed.' }, 400];
    if (body.status === 'SUBMITTED' && !(body.assessmentReviewDomain?.id ?? a.reviewDomain)) {
      return [{ userMessage: 'There was an error processing the request.' }, 500];
    }
  }
  for (const entry of body.content ?? []) {
    const q = a.content.find((x: any) => x.id === entry.id);
    if (!q) continue; // the real API silently ignores unknown question ids
    let answer = { ...entry.answer, type: TYPES[q.id] };
    if (answer.type === 'ITEMS') {
      answer.value = answer.value.map((i: any) => (CHOICES[i.id] ? { id: i.id, value: CHOICES[i.id] } : { id: 'other', value: i.value }));
      if (!answer.value.length) answer = undefined;
    }
    if (answer) q.answer = answer;
    else delete q.answer;
    if (entry.comments !== undefined) q.comments = entry.comments;
  }
  if (body.assessmentReviewDomain) a.reviewDomain = body.assessmentReviewDomain.id;
  for (const key of ['status', 'name', 'owner', 'assignees', 'isVisibleToEveryone']) if (key in body) a[key] = body[key];
  return [view(a)];
}

function handle(method: string, p: string, q: URLSearchParams, body: any, raw: string): [unknown, number?, string?] {
  let m: RegExpMatchArray | null;
  if (p === `${API}/assessments` && method === 'GET') {
    const results = Object.values(state.assessments).filter(
      (a) => (!q.get('templateId') || a.template.id === q.get('templateId')) && (!q.get('templateVersion') || String(a.template.version) === q.get('templateVersion')),
    );
    return [{ results: results.map(view) }];
  }
  if (p === `${API}/assessments` && method === 'POST') {
    const id = uid('a9', ++state.seq);
    const a = {
      id, name: body.name, status: 'DRAFT', template: { id: body.template.id, name: 'Business Context', version: 3 },
      owner: { id: JANE }, assignees: [], reviewDomain: body.assessmentReviewDomain?.id ?? null, content: QUESTIONS.map((x) => question(x)),
    };
    state.assessments[id] = a;
    if (body.content) patchAssessment(a, { content: body.content });
    return [view(a), 201];
  }
  if ((m = p.match(/^\/rest\/assessments\/v2\/assessments\/([^/]+)\/attachments$/))) {
    const list = (state.attachments[m[1]] ??= []);
    if (method === 'GET') return [list];
    const fileName = raw.match(/filename="([^"]+)"/)![1];
    const file = { id: uid('f3', 100 + list.length), fileName };
    list.push(file);
    return [file, 201];
  }
  if ((m = p.match(/^\/rest\/assessments\/v2\/assessments\/([^/]+)\/attachments\/([^/]+)\/file$/))) {
    return ['evidence body', 200, 'text/plain'];
  }
  if ((m = p.match(/^\/rest\/assessments\/v2\/assessments\/([^/]+)$/))) {
    const a = state.assessments[m[1]];
    if (!a) return [{ userMessage: 'Not found' }, 404];
    if (state.bricked.has(a.id)) return [{ userMessage: 'There was an error processing the request.' }, 500];
    return method === 'PATCH' ? patchAssessment(a, body) : [view(a)];
  }
  if (p === `/rest/2.0/assets/${REVIEW}`) return [{ id: REVIEW, name: 'Review', domain: { id: DOMAIN, name: 'AI Assessments Register' } }];
  if (p === '/rest/2.0/assets') {
    const byName: Record<string, any[]> = {
      'Claims Model': [{ id: MODEL, name: 'Claims Model', type: { name: 'AI Model' }, domain: { name: 'Models' } }],
      Twin: [{ id: uid('e1', 2), name: 'Twin', type: { name: 'Table' }, domain: { name: 'X' } }, { id: uid('e1', 3), name: 'Twin', type: { name: 'Table' }, domain: { name: 'Y' } }],
    };
    return [{ results: byName[q.get('name') ?? ''] ?? [] }];
  }
  if (p === '/rest/2.0/users') {
    return [{ results: q.get('name') === 'jane' ? [{ id: JANE, userName: 'jane', firstName: 'Jane', lastName: 'Smith', emailAddress: 'jane@example.gov' }] : [] }];
  }
  if (p === '/rest/2.0/userGroups') return [{ results: q.get('name') === 'Reviewers' ? [{ id: REVIEWERS, name: 'Reviewers' }] : [] }];
  return [{ message: `unmocked ${method} ${p}` }, 404];
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const body = raw && /json/.test(req.headers['content-type'] ?? '') ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method!, path: url.pathname, body, raw });
      const [payload, status = 200, type = 'application/json'] = handle(req.method!, url.pathname, url.searchParams, body, raw);
      res.writeHead(status, { 'Content-Type': type }).end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  dir = mkdtempSync(join(tmpdir(), 'woffles-assessments-'));
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      readOnly: false,
      audit: { enabled: true },
      instances: [{ name: 'Mock', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, username: 'svc', password: 'p' }],
    }),
  );
  process.env.COLLIBRA_CONFIG_PATH = join(dir, 'config.json');
  process.env.COLLIBRA_MCP_CACHE_DIR = dir;
  registry = await import('../src/tools/index.js');
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  state = initialState();
  requests.length = 0;
  (await import('../src/utils/assessments.js')).clearTemplateMetadataCache();
});

const call = async (name: string, args: object) =>
  (await registry.executeTool(name, withPreviewToken(registry, name, { instance_name: 'Mock', ...args }))).structured as any;
const edit = (operations: object[], confirm = false) => call('edit_assessment', { assessment_id: A, operations, confirm });
const patches = () => requests.filter((r) => r.method === 'PATCH');
const answerOf = (id: string) => state.assessments[A].content.find((q: any) => q.id === id).answer;

describe('get_assessment_questionnaire', () => {
  it('reports progress and the answer type and choices learned from other assessments', async () => {
    const res = await call('get_assessment_questionnaire', { assessment_id: A });
    expect(res.progress).toEqual({ answered: 2, total: 7, unanswered: ['q_choice', 'q_new', 'q_assets', 'q_people', 'q_files'] });
    const byId = Object.fromEntries(res.questions.map((q: any) => [q.id, q]));
    expect(byId.q_text).toMatchObject({ answerType: 'HTML', answerTypeSource: 'current' });
    expect(byId.q_choice).toMatchObject({ answerType: 'ITEMS', answerTypeSource: 'observed', knownChoices: [{ id: 'Item 2', label: 'No' }] });
    expect(byId.q_new).toMatchObject({ answerType: null, answerTypeSource: 'unknown' });
    expect(res.suggestedReviewDomain).toEqual({ id: DOMAIN, name: 'AI Assessments Register' });
  });
});

describe('edit_assessment answers', () => {
  it('sends only the edited questions, maps a choice label to its id, and undo restores the previous answers', async () => {
    const ops = [
      { op: 'set_answer', question_id: 'q_choice', items: ['no'], comments: 'checked' },
      { op: 'set_answer', question_id: 'q_text', value: 'new text' },
    ];
    const preview = await edit(ops);
    expect(preview.undo).toEqual({ fullyReversible: true });
    expect(patches()).toHaveLength(0);

    const applied = await edit(ops, true);
    expect(applied.mode).toBe('APPLIED');
    expect(applied.warnings).toBeUndefined();
    expect(patches()[0].body).toEqual({
      content: [
        { id: 'q_choice', answer: { type: 'ITEMS', value: [{ id: 'Item 2', value: 'No' }] }, comments: 'checked' },
        { id: 'q_text', answer: { type: 'HTML', value: 'new text' } },
      ],
    });
    expect(answerOf('q_flag')).toEqual({ type: 'BOOLEAN', value: false });

    await call('undo_write', { seq: applied.undo.seq, confirm: true });
    expect(answerOf('q_choice')).toBeUndefined();
    expect(answerOf('q_text')).toEqual({ type: 'HTML', value: 'old' });
    expect(state.assessments[A].content.find((q: any) => q.id === 'q_choice').comments).toBe('');
  });

  it('refuses an unknown question or choice before sending anything, but takes an unseen choice by id', async () => {
    const res = await edit([
      { op: 'set_answer', question_id: 'q_nope', value: 'x' },
      { op: 'set_answer', question_id: 'q_choice', items: ['Perhaps'] },
    ]);
    expect(res.error).toBe(true);
    expect(res.operations[0].error).toContain('Unknown question id "q_nope"');
    expect(res.operations[1].error).toContain('Known choices: No (id Item 2)');

    await edit([{ op: 'set_answer', question_id: 'q_choice', items: [{ id: 'Item 3' }] }], true);
    expect(answerOf('q_choice')).toEqual({ type: 'ITEMS', value: [{ id: 'Item 3', value: 'Maybe' }] });
  });

  it('needs answer_type when the type cannot be learned or inferred', async () => {
    const res = await edit([{ op: 'set_answer', question_id: 'q_new', value: 'free text' }]);
    expect(res.operations[0].error).toContain('Pass answer_type');
    await edit([{ op: 'set_answer', question_id: 'q_new', answer_type: 'TEXT', value: 'free text' }], true);
    expect(answerOf('q_new')).toEqual({ type: 'TEXT', value: 'free text' });
  });

  it('resolves assets, users, groups and attachments by name', async () => {
    const ambiguous = await edit([{ op: 'set_answer', question_id: 'q_assets', assets: ['Twin'] }]);
    expect(ambiguous.operations[0].error).toContain('ambiguous');

    await edit(
      [
        { op: 'set_answer', question_id: 'q_assets', value: 'Claims Model' },
        { op: 'set_answer', question_id: 'q_people', users_or_groups: [{ type: 'USER', id: 'jane' }, { type: 'GROUP', id: 'Reviewers' }] },
        { op: 'set_answer', question_id: 'q_files', attachments: ['EVIDENCE.txt'] },
      ],
      true,
    );
    expect(answerOf('q_assets')).toEqual({ type: 'ASSETS', value: [{ id: MODEL }] });
    expect(answerOf('q_people')).toEqual({ type: 'USERORGROUPS', value: [{ type: 'USER', id: JANE }, { type: 'GROUP', id: REVIEWERS }] });
    expect(answerOf('q_files')).toEqual({ type: 'ATTACHMENTS', value: [{ id: EVIDENCE }] });
  });

  it('clears a text answer and refuses to clear a BOOLEAN one', async () => {
    const res = await edit([{ op: 'clear_answer', question_id: 'q_flag' }]);
    expect(res.operations[0].error).toContain('cannot clear a BOOLEAN answer');
    await edit([{ op: 'clear_answer', question_id: 'q_text' }], true);
    expect(answerOf('q_text')).toEqual({ type: 'HTML', value: '' });
  });

  it('refuses the AI Foundry project question, which Collibra cannot store, before sending anything', async () => {
    state.assessments[A].content.push(question('project_id'));
    state.assessments[A].content.at(-1).name = 'What project are you using in Al Foundry for this use case?';
    const view = await call('get_assessment_questionnaire', { assessment_id: A });
    expect(view.questions.find((q: any) => q.id === 'project_id').uiOnly).toBe(true);

    const res = await edit([{ op: 'set_answer', question_id: 'project_id', answer_type: 'TEXT', value: 'proj' }]);
    expect(res.error).toBe(true);
    expect(res.operations[0].error).toContain('cannot be written through the API');
    expect(patches()).toHaveLength(0);

    const raw = await call('create_assessment', {
      template_id: TEMPLATE, name: 'x', content: '[{"id":"project_id","answer":{"type":"TEXT","value":"proj"}}]',
    });
    expect(raw.message).toContain('AI Foundry project question');
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('reports an assessment left unreadable by a failed PATCH', async () => {
    state.brickOn = 'q_new';
    const res = await edit([{ op: 'set_answer', question_id: 'q_new', answer_type: 'TEXT', value: 'x' }], true);
    expect(res.message).toContain('can no longer be read either');
    expect(res.message).toContain(`DELETE ${API}/assessments/${A}`);
  });
});

describe('submitting', () => {
  it('warns about unanswered questions and the review domain, and names the cause of the 500', async () => {
    const preview = await edit([{ op: 'set_status', value: 'SUBMITTED' }]);
    expect(preview.warnings.join(' ')).toMatch(/5 of 7 questions will be unanswered/);
    expect(preview.warnings.join(' ')).toMatch(/Assessment Review domain/);
    expect(preview.suggestedReviewDomain).toEqual({ id: DOMAIN, name: 'AI Assessments Register' });
    expect(preview.undo.fullyReversible).toBe(false);

    const failed = await edit([{ op: 'set_status', value: 'SUBMITTED' }], true);
    expect(failed.message).toContain('retry with a set_review_domain op');

    const ok = await edit([{ op: 'set_status', value: 'SUBMITTED' }, { op: 'set_review_domain', domain_id: DOMAIN }], true);
    expect(ok.assessment.status).toBe('SUBMITTED');
    expect(ok.undo).toBeUndefined();

    const back = await edit([{ op: 'set_status', value: 'DRAFT' }]);
    expect(back.operations[0].error).toContain('cannot change a SUBMITTED assessment to DRAFT');
  });
});

describe('create_assessment', () => {
  it('applies typed answers after creating the assessment', async () => {
    const res = await call('create_assessment', {
      template_id: TEMPLATE,
      name: 'New one',
      answers: [{ question_id: 'q_choice', items: ['No'] }],
    });
    expect(res.created).toBe(true);
    expect(res.answers).toEqual({ applied: 1 });
    expect(res.progress.answered).toBe(1);
    expect(requests.find((r) => r.method === 'POST')!.body.content).toBeUndefined();
    expect(patches()[0].body.content).toEqual([{ id: 'q_choice', answer: { type: 'ITEMS', value: [{ id: 'Item 2', value: 'No' }] } }]);
    expect(res.reviewDomainHint).toContain('AI Assessments Register');
  });

  it('keeps the answers when the requested status change fails', async () => {
    const res = await call('create_assessment', {
      template_id: TEMPLATE,
      name: 'Submit me',
      status: 'SUBMITTED',
      answers: [{ question_id: 'q_choice', items: ['No'] }],
    });
    expect(res.answers).toEqual({ applied: 1 });
    expect(res.statusChange.applied).toBe(false);
    expect(res.statusChange.message).toContain('set_review_domain');
    expect(res.status).toBe('DRAFT');
    expect(res.progress.answered).toBe(1);
  });

  it('refuses typed answers together with raw content', async () => {
    const res = await call('create_assessment', { template_id: TEMPLATE, name: 'x', answers: [{ question_id: 'q_text', value: 'a' }], content: '[]' });
    expect(res.message).toContain('not both');
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });
});

describe('attachments', () => {
  it('uploads base64 content as a multipart file and downloads text files as text', async () => {
    const args = { assessment_id: A, file_name: 'report.csv', content_base64: Buffer.from('a,b\n1,2\n').toString('base64') };
    const preview = await call('upload_assessment_attachment', args);
    expect(preview.file).toEqual({ fileName: 'report.csv', contentType: 'text/csv', bytes: 8 });
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    const applied = await call('upload_assessment_attachment', { ...args, confirm: true });
    expect(applied.attachment.fileName).toBe('report.csv');
    const upload = requests.find((r) => r.method === 'POST')!;
    expect(upload.raw).toContain('name="file"; filename="report.csv"');
    expect(upload.raw).toContain('a,b\n1,2\n');

    const down = await call('download_assessment_attachment', { assessment_id: A, file_name: 'evidence.txt' });
    expect(down).toMatchObject({ encoding: 'utf8', content: 'evidence body', attachment: { id: EVIDENCE, contentType: 'text/plain' } });
  });

  it('refuses content that is not base64', async () => {
    const res = await call('upload_assessment_attachment', { assessment_id: A, file_name: 'x.txt', content_base64: 'not base64!' });
    expect(res.message).toContain('not valid base64');
  });
});
