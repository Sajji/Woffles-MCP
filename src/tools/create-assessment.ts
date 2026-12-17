import { okWithNext } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { clientFor } from './_context.js';
import { userIdFor } from '../utils/name-resolution.js';
import {
  ANSWER_INPUT_PROPERTIES,
  ASSESSMENTS_BASE,
  buildQuestionnaire,
  mineTemplateMetadata,
  parseJsonArg,
  reviewDomainHint,
} from '../utils/assessments.js';
import { patchAssessment, planAssessmentEdit, storedAnswerWarnings } from './edit-assessment.js';

export const createAssessmentTool = {
  name: 'create_assessment',
  description:
    'Create (start) a new assessment in the Collibra Assessments application. ' +
    'Requires a templateId (use list_assessment_templates to find one). ' +
    'Providing an assetId links the assessment to an existing Collibra asset (e.g., an AI Use Case); ' +
    'when an asset is provided, the asset\'s name is used as the assessment name. ' +
    'If no assetId is provided, a name is required. ' +
    'Set assessment_review_domain_id now (the domain where the Assessment Review asset is created on submit) — submitting fails without one. ' +
    'Initial answers: prefer answers (typed, same fields as edit_assessment set_answer; question ids from get_assessment_questionnaire of ' +
    'another assessment of the template, or answer after creating). The assessment is created first; if an answer cannot be resolved it ' +
    'stays an unanswered DRAFT and the errors are returned. ' +
    'content (raw JSON string) is the legacy alternative: [{"id":"questionId","answer":{"type":"BOOLEAN","value":true},"comments":"optional"}]. ' +
    'The assignees field accepts a raw JSON string: [{"type":"USER","id":"uuid"},{"type":"GROUP","id":"uuid"}]. ' +
    'If owner_id is omitted, the authenticated user becomes the owner.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: {
        type: 'string',
        description: 'The name of the Collibra instance to use (as defined in config.json)',
      },
      template_id: {
        type: 'string',
        description: 'UUID of the assessment template to use. Use list_assessment_templates to find available templates.',
      },
      asset_id: {
        type: 'string',
        description: 'Optional: UUID of the Collibra asset (e.g., AI Use Case) to link this assessment to. When provided, the asset\'s name is used as the assessment name.',
      },
      name: {
        type: 'string',
        description: 'Optional: Name for the assessment. Required if asset_id is not provided. Ignored when asset_id is provided (asset name is used instead).',
      },
      status: {
        type: 'string',
        description: 'Optional: Initial status of the assessment. Possible values: DRAFT, SUBMITTED. Defaults to DRAFT.',
      },
      owner_id: {
        type: 'string',
        description: 'Optional: The Collibra user to set as the assessment owner (UUID, username, email address or full name). Defaults to the authenticated user.',
      },
      assignees: {
        type: 'string',
        description: 'Optional: Raw JSON string of assignees array. Example: [{"type":"USER","id":"uuid1"},{"type":"GROUP","id":"uuid2"}]',
      },
      is_visible_to_everyone: {
        type: 'boolean',
        description: 'Optional: When true, the assessment is visible to everyone. When false, only owner and assignees can access it. Default: false.',
        default: false,
      },
      assessment_review_domain_id: {
        type: 'string',
        description: 'Optional: UUID of the Collibra domain where the Assessment Review asset will be created. Needed to submit.',
      },
      answers: {
        type: 'array',
        description: 'Optional: typed initial answers, applied right after creation (same fields as edit_assessment set_answer).',
        items: { type: 'object', properties: ANSWER_INPUT_PROPERTIES, required: ['question_id'] },
      },
      content: {
        type: 'string',
        description: 'Optional (legacy, prefer answers): Raw JSON string of initial Q&A answers. Example: [{"id":"questionId","answer":{"type":"BOOLEAN","value":true},"comments":"comment"}]',
      },
    },
    required: ['instance_name', 'template_id'],
  },
  outputSchema: {
    type: 'object',
    description: 'Structured result payload. Fields vary by tool; see inline JSON for details.',
    additionalProperties: true,
  },
};

export async function executeCreateAssessment(args: any): Promise<ToolResult> {
  const {
    instance_name,
    template_id,
    asset_id,
    name,
    status,
    owner_id,
    assignees,
    is_visible_to_everyone,
    assessment_review_domain_id,
    answers,
    content,
  } = args;

  if (content && answers?.length) throw new Error('Give either answers (typed) or content (raw JSON), not both.');

  const { client } = clientFor(instance_name);

  const body: any = {
    template: { id: template_id },
  };

  if (asset_id) body.asset = { id: asset_id };
  if (name) body.name = name;
  // With typed answers the assessment starts as a DRAFT; the status is applied together with the answers.
  if (status && !answers?.length) body.status = status;
  if (owner_id) body.owner = { id: await userIdFor(client, owner_id) };
  if (is_visible_to_everyone !== undefined) body.isVisibleToEveryone = is_visible_to_everyone;
  if (assessment_review_domain_id) body.assessmentReviewDomain = { id: assessment_review_domain_id };

  if (assignees) {
    body.assignees = parseJsonArg('assignees', assignees);
  }

  if (content) {
    body.content = parseJsonArg('content', content);
    // Question names are not known before the assessment exists, so the raw path refuses the id outright.
    if (Array.isArray(body.content) && body.content.some((entry: any) => entry?.id === 'project_id')) {
      throw new Error(
        'content answers "project_id": on the "Data and AI Models" template that is the AI Foundry project question, which ' +
          'Collibra cannot store through the API (the assessment becomes unreadable). Answer it in the Collibra UI, or use the ' +
          'typed answers argument, which checks the question first.',
      );
    }
  }

  let assessment = await client.restCallWithBody<any>(
    `${ASSESSMENTS_BASE}/assessments`,
    'POST',
    body
  );

  let answerResult: Record<string, unknown> | undefined;
  let statusResult: Record<string, unknown> | undefined;
  if (answers?.length) {
    const plan = await planAssessmentEdit(client, instance_name, assessment, answers.map((a: any) => ({ ...a, op: 'set_answer' })));
    if (plan.failed > 0) {
      answerResult = {
        applied: false,
        message:
          `The assessment was created, but ${plan.failed} answer(s) could not be resolved, so none were applied` +
          `${status && status !== 'DRAFT' ? ` and it was left a DRAFT (not ${status})` : ''}. Fix them and answer with edit_assessment.`,
        errors: plan.operations.filter((o) => o.error),
      };
    } else {
      try {
        assessment = await patchAssessment(client, assessment.id, plan.body);
        const warnings = [...plan.warnings, ...storedAnswerWarnings(assessment, plan.body.content ?? [])];
        answerResult = { applied: answers.length, ...(warnings.length ? { warnings } : {}) };
      } catch (error) {
        answerResult = {
          applied: false,
          message: `The assessment was created, but applying the answers failed: ${(error as Error).message}`,
        };
      }
    }
    // The status goes in its own PATCH, so a refused status change never loses the answers.
    if (status && status !== 'DRAFT' && answerResult.applied !== false) {
      const statusBody: Record<string, unknown> = { status };
      if (assessment_review_domain_id) statusBody.assessmentReviewDomain = { id: assessment_review_domain_id };
      try {
        assessment = await patchAssessment(client, assessment.id, statusBody);
        statusResult = { status: assessment.status };
      } catch (error) {
        statusResult = {
          applied: false,
          message: `The answers were saved, but changing the status to ${status} failed: ${(error as Error).message}`,
        };
      }
    }
  }

  const reviewDomain =
    !assessment_review_domain_id && assessment.template?.version !== undefined
      ? await reviewDomainHint(client, await mineTemplateMetadata(client, instance_name, template_id, assessment.template.version))
      : undefined;
  const id = assessment.id ?? '<id from response>';

  return okWithNext({
    ...assessment, // API fields first; our keys below take precedence
    instance: instance_name,
    created: true,
    ...(Array.isArray(assessment.content) ? { progress: buildQuestionnaire(assessment, { sampled: 0, questions: new Map() }).progress } : {}),
    ...(answerResult ? { answers: answerResult } : {}),
    ...(statusResult ? { statusChange: statusResult } : {}),
    ...(reviewDomain
      ? {
          reviewDomainHint:
            `No assessment_review_domain_id was given; submitting needs one. Other assessments of this template are reviewed in ` +
            `"${reviewDomain.name}" (domain_id ${reviewDomain.id}): use edit_assessment set_review_domain.`,
        }
      : {}),
  }, [
    { tool: 'get_assessment_questionnaire', args: { instance_name, assessment_id: id }, why: 'See the questions, their answer types and known choices.' },
    { tool: 'edit_assessment', args: { instance_name, assessment_id: id, operations: [{ op: 'set_answer', question_id: '<question id>', value: '<answer>' }] }, why: 'Answer questions.' },
  ]);
}
