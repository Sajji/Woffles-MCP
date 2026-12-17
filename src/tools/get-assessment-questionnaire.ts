import { okPretty, okWithNext } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { clientFor } from './_context.js';
import { buildQuestionnaire, mineTemplateMetadata, reviewDomainHint } from '../utils/assessments.js';
import { resolveAssessment } from './edit-assessment.js';

export const getAssessmentQuestionnaireTool = {
  name: 'get_assessment_questionnaire',
  description:
    'The fill-out view of an assessment: every question with its id, text, current answer and comments, the answer type to use and, ' +
    'for choice (ITEMS) questions, the known choices — plus progress (answered / total and the unanswered question ids). ' +
    'Collibra does not publish question types or choices, so they are learned from other assessments of the same template version: ' +
    'answerTypeSource is "current" (already answered), "observed" (learned) or "unknown" (pass answer_type when answering), and ' +
    'knownChoices lists only choices someone has picked. Required and conditional questions are not reported. ' +
    'A question marked uiOnly cannot be answered through the API; the user must answer it in the Collibra UI. ' +
    'For a DRAFT, suggestedReviewDomain names where submitted reviews of this template go (needed to submit). ' +
    'Use before answering with edit_assessment.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The Collibra instance name (as defined in config.json)' },
      assessment_id: { type: 'string', description: 'UUID of the assessment (preferred).' },
      assessment_name: { type: 'string', description: 'Exact name of the assessment, when the id is not known.' },
      unanswered_only: { type: 'boolean', description: 'Only list unanswered questions. Default false.', default: false },
    },
    required: ['instance_name'],
  },
  outputSchema: {
    type: 'object',
    description: 'Assessment summary, progress, questions with answer types and known choices.',
    additionalProperties: true,
  },
};

export async function executeGetAssessmentQuestionnaire(args: any): Promise<ToolResult> {
  const { instance_name, assessment_id, assessment_name, unanswered_only = false } = args;
  const { client } = clientFor(instance_name);

  const target = await resolveAssessment(client, assessment_id, assessment_name);
  if ('needsInput' in target) return target.needsInput;
  const assessment = target.assessment;
  if (!assessment.template?.id) return okPretty({ error: true, message: `Assessment ${assessment.id} has no template.` });

  const meta = await mineTemplateMetadata(client, instance_name, assessment.template.id, assessment.template.version);
  const { progress, questions } = buildQuestionnaire(assessment, meta);
  const reviewDomain = assessment.status === 'DRAFT' ? await reviewDomainHint(client, meta) : undefined;
  const nextToAnswer = questions.find((q) => !q.answered && !('uiOnly' in q))?.id;

  return okWithNext(
    {
      instance: instance_name,
      assessment: {
        id: assessment.id,
        name: assessment.name,
        status: assessment.status,
        template: { id: assessment.template.id, name: assessment.template.name, version: assessment.template.version },
        ...(assessment.asset?.id ? { asset: assessment.asset } : {}),
      },
      progress,
      questions: unanswered_only ? questions.filter((q) => !q.answered) : questions,
      learnedFrom: {
        assessmentsSampled: meta.sampled,
        ...(meta.error ? { error: `Could not sample other assessments: ${meta.error}` } : {}),
      },
      ...(reviewDomain ? { suggestedReviewDomain: reviewDomain } : {}),
    },
    [
      {
        tool: 'edit_assessment',
        args: {
          instance_name,
          assessment_id: assessment.id,
          operations: [{ op: 'set_answer', question_id: nextToAnswer ?? '<question id>', value: '<answer>' }],
        },
        why: 'Answer questions (batch many set_answer ops in one call).',
      },
    ],
  );
}
