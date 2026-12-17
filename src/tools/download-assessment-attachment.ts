import { okWithNext } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { clientFor } from './_context.js';
import { ASSESSMENTS_BASE } from '../utils/assessments.js';
import { MAX_ATTACHMENT_BYTES } from './upload-assessment-attachment.js';

const TEXT_TYPE = /^(text\/|application\/(json|xml|yaml|x-yaml|csv|javascript)|[^;]*\+(json|xml))/i;

export const downloadAssessmentAttachmentTool = {
  name: 'download_assessment_attachment',
  description:
    'Download a file attached to an assessment, identified by attachment_id or file_name (see list_assessment_attachments). ' +
    'Text files (text/*, JSON, XML, YAML, CSV) are returned as text (encoding "utf8"), other files as base64 (encoding "base64"). ' +
    `Files over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB return their metadata only.`,
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The Collibra instance name (as defined in config.json)' },
      assessment_id: { type: 'string', description: 'UUID of the assessment.' },
      attachment_id: { type: 'string', description: 'UUID of the attachment.' },
      file_name: { type: 'string', description: 'Alternative to attachment_id: the attachment file name (case-insensitive).' },
    },
    required: ['instance_name', 'assessment_id'],
    anyOf: [{ required: ['attachment_id'] }, { required: ['file_name'] }],
  },
  outputSchema: {
    type: 'object',
    description: 'Attachment metadata, and its content as utf8 text or base64.',
    additionalProperties: true,
  },
};

export async function executeDownloadAssessmentAttachment(args: any): Promise<ToolResult> {
  const { instance_name, assessment_id, attachment_id, file_name } = args;
  const { client } = clientFor(instance_name);
  const base = `${ASSESSMENTS_BASE}/assessments/${encodeURIComponent(assessment_id)}/attachments`;

  const list = await client.restCall<any>(base);
  const files: any[] = Array.isArray(list) ? list : [];
  const matches = attachment_id
    ? files.filter((f) => f.id === attachment_id)
    : files.filter((f) => String(f.fileName).toLowerCase() === String(file_name).toLowerCase());
  if (matches.length !== 1) {
    const which = attachment_id ? `id ${attachment_id}` : `name "${file_name}"`;
    throw new Error(
      (matches.length ? `${matches.length} attachments have the ${which}: use attachment_id.` : `No attachment with ${which} on this assessment.`) +
        (files.length ? ` Attachments: ${files.map((f) => `${f.fileName} (${f.id})`).join('; ')}.` : ' It has no attachments.'),
    );
  }
  const attachment = matches[0];

  const { data, contentType } = await client.restCallBinary(`${base}/${encodeURIComponent(attachment.id)}/file`);
  const type = contentType ?? 'application/octet-stream';
  const meta = { id: attachment.id, fileName: attachment.fileName, contentType: type, bytes: data.length, createdOn: attachment.createdOn };
  const content =
    data.length > MAX_ATTACHMENT_BYTES
      ? { content: null, note: `The file is larger than ${MAX_ATTACHMENT_BYTES} bytes; content omitted.` }
      : TEXT_TYPE.test(type)
        ? { encoding: 'utf8', content: data.toString('utf8') }
        : { encoding: 'base64', content: data.toString('base64') };

  return okWithNext({ instance: instance_name, assessment_id, attachment: meta, ...content }, [
    { tool: 'list_assessment_attachments', args: { instance_name, assessment_id }, why: 'See the other attachments.' },
  ]);
}
