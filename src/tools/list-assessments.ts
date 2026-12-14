import { okWithNext } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { clientFor } from './_context.js';
import { ASSESSMENTS_BASE } from '../utils/assessments.js';

export const listAssessmentsTool = {
  name: 'list_assessments',
  description:
    'List assessments from the Collibra Assessments API. ' +
    'Use assetId to find all assessments linked to a specific asset (e.g., an AI Use Case). ' +
    'Filter by status (DRAFT, SUBMITTED, OBSOLETE), templateId, templateVersion, or name. ' +
    'Results are sorted by lastModifiedOn descending (most recent first). ' +
    'Supports cursor-based pagination — pass the nextCursor from a response as cursor to fetch the next page. ' +
    'Limit defaults to 10; maximum is 50.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: {
        type: 'string',
        description: 'The name of the Collibra instance to query (as defined in config.json)',
      },
      asset_id: {
        type: 'string',
        description: 'Optional: UUID of the asset (e.g., AI Use Case) for which assessments were conducted',
      },
      status: {
        type: 'string',
        description: 'Optional: Filter by assessment status. Possible values: DRAFT, SUBMITTED, OBSOLETE (case-insensitive)',
      },
      name: {
        type: 'string',
        description: 'Optional: Filter by assessment name (case-insensitive contains match)',
      },
      template_id: {
        type: 'string',
        description: 'Optional: UUID of the assessment template to filter by',
      },
      template_version: {
        type: 'string',
        description: 'Optional: Version of the template. Use with template_id. Use LATEST for the latest version.',
      },
      last_modified_from: {
        type: 'string',
        description: 'Optional: ISO 8601 date-time — start of the lastModifiedOn filter range (inclusive). Example: 2023-07-10T15:03:10.433Z',
      },
      last_modified_to: {
        type: 'string',
        description: 'Optional: ISO 8601 date-time — end of the lastModifiedOn filter range (exclusive). Example: 2023-07-10T15:03:10.433Z',
      },
      limit: {
        type: 'number',
        description: 'Optional: Maximum number of assessments to return (default: 10)',
        default: 10,
        maximum: 50,
      },
      cursor: {
        type: 'string',
        description: 'Optional: Pagination cursor from the nextCursor field of a previous response',
      },
      include_content: {
        type: 'boolean',
        description: 'Include each assessment\'s full Q&A content (large — tens of KB per assessment). Default false: a questionCount is returned instead; use get_assessment for one assessment\'s content.',
        default: false,
      },
    },
    required: ['instance_name'],
  },
  outputSchema: {
    type: 'object',
    description: 'Structured result payload. Fields vary by tool; see inline JSON for details.',
    additionalProperties: true,
  },
};

export async function executeListAssessments(args: any): Promise<ToolResult> {
  const {
    instance_name,
    asset_id,
    status,
    name,
    template_id,
    template_version,
    last_modified_from,
    last_modified_to,
    limit = 10,
    include_content = false,
    cursor,
  } = args;

  const { client } = clientFor(instance_name);

  const params = new URLSearchParams();
  if (asset_id) params.append('assetId', asset_id);
  if (status) params.append('status', status);
  if (name) params.append('name', name);
  if (template_id) params.append('templateId', template_id);
  if (template_version) params.append('templateVersion', template_version);
  if (last_modified_from) params.append('lastModifiedFrom', last_modified_from);
  if (last_modified_to) params.append('lastModifiedTo', last_modified_to);
  params.append('limit', String(Math.min(Math.max(1, limit), 50)));
  if (cursor) params.append('cursor', cursor);

  const endpoint = `${ASSESSMENTS_BASE}/assessments?${params.toString()}`;
  const response = await client.restCall<any>(endpoint);

  // The Q&A `content` is ~95% of each row (tens of KB per assessment); a list
  // only needs the summary. get_assessment returns the full content.
  const results = include_content
    ? response.results
    : (response.results ?? []).map(({ content, ...rest }: any) => ({
        ...rest,
        questionCount: Array.isArray(content) ? content.length : null,
      }));

  return okWithNext({
    ...response, // API fields first; our keys below take precedence
    results,
    instance: instance_name,
    filters: { asset_id, status, name, template_id, template_version },
  }, [
    { tool: 'get_assessment', args: { instance_name, assessment_id: '<id from results>' }, why: 'Fetch full assessment detail.' },
    { tool: 'list_assessment_templates', args: { instance_name }, why: 'Browse available templates to filter by templateId.' },
  ]);
}
