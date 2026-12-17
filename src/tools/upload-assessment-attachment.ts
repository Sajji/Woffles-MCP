import { basename } from 'path';
import { okPretty, okWithNext } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { clientFor } from './_context.js';
import { buildMultipartBody } from '../utils/multipart.js';
import { ASSESSMENTS_BASE, getAssessment } from '../utils/assessments.js';

/** Largest file accepted, decoded. Base64 in a tool call costs ~4/3 of this in tokens. */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', htm: 'text/html', xml: 'application/xml',
  json: 'application/json', yaml: 'application/yaml', yml: 'application/yaml', pdf: 'application/pdf', zip: 'application/zip',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export const uploadAssessmentAttachmentTool = {
  name: 'upload_assessment_attachment',
  description:
    'Upload a file (evidence) to an assessment. The file is given as base64 content (content_base64) with its file name; ' +
    `at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. The returned attachment id (or the file name) can then be used in an ATTACHMENTS answer ` +
    'with edit_assessment set_answer (attachments: [...]). Uploads cannot be undone (the API has no attachment delete). ' +
    'Two-step safety: confirm=false (default) previews; confirm=true uploads.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: { type: 'string', description: 'The Collibra instance name (as defined in config.json)' },
      assessment_id: { type: 'string', description: 'UUID of the assessment to attach the file to.' },
      file_name: { type: 'string', description: 'File name, with extension (e.g. "dpia-evidence.pdf").' },
      content_base64: { type: 'string', description: 'The file content, base64-encoded (a data: URL prefix is accepted).' },
      content_type: { type: 'string', description: 'MIME type. Default: derived from the file extension, else application/octet-stream.' },
      confirm: { type: 'boolean', description: 'When false (default), returns a preview. Set true to upload.', default: false },
    },
    required: ['instance_name', 'assessment_id', 'file_name', 'content_base64'],
  },
  outputSchema: {
    type: 'object',
    description: 'PREVIEW: what will be uploaded. APPLIED: the created attachment (id, fileName).',
    additionalProperties: true,
  },
};

/** Decode base64 strictly: a malformed string is an error, not silently garbled bytes. */
function decodeBase64(input: string): Buffer {
  const text = input.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
  if (!text || text.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new Error('content_base64 is not valid base64.');
  }
  return Buffer.from(text, 'base64');
}

export async function executeUploadAssessmentAttachment(args: any): Promise<ToolResult> {
  const { instance_name, assessment_id, file_name, content_base64, content_type, confirm = false } = args;
  const fileName = basename(String(file_name).replace(/\\/g, '/')).trim();
  if (!fileName || /[\r\n"]/.test(fileName)) throw new Error('file_name must be a plain file name without line breaks or double quotes.');
  const data = decodeBase64(content_base64);
  if (data.length === 0) throw new Error('The file is empty.');
  if (data.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(`The file is ${data.length} bytes; the limit is ${MAX_ATTACHMENT_BYTES} bytes.`);
  }
  const extension = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : '';
  const contentType = content_type || CONTENT_TYPES[extension] || 'application/octet-stream';

  const { client } = clientFor(instance_name);
  const assessment = await getAssessment(client, assessment_id);
  const existing: any[] = await client.restCall<any>(`${ASSESSMENTS_BASE}/assessments/${encodeURIComponent(assessment_id)}/attachments`);
  const sameName = (Array.isArray(existing) ? existing : []).filter((f) => String(f.fileName).toLowerCase() === fileName.toLowerCase());
  const target = { id: assessment.id, name: assessment.name, status: assessment.status };
  const file = { fileName, contentType, bytes: data.length };

  if (!confirm) {
    return okPretty({
      mode: 'PREVIEW — nothing uploaded',
      assessment: target,
      file,
      ...(sameName.length
        ? { warnings: [`The assessment already has ${sameName.length} attachment(s) named "${fileName}"; another one will be added.`] }
        : {}),
      instructions: 'To upload, call again with confirm=true.',
    });
  }

  const { body, contentType: multipartType } = buildMultipartBody({}, { field: 'file', filename: fileName, contentType, content: data });
  const { data: responseBody } = await client.restCallBinary(`${ASSESSMENTS_BASE}/assessments/${encodeURIComponent(assessment_id)}/attachments`, {
    method: 'POST',
    headers: { 'Content-Type': multipartType, Accept: 'application/json' },
    body,
  });
  const attachment = JSON.parse(responseBody.toString('utf8') || '{}');

  return okWithNext(
    { mode: 'APPLIED', assessment: target, attachment, file },
    [
      {
        tool: 'edit_assessment',
        args: {
          instance_name,
          assessment_id,
          operations: [{ op: 'set_answer', question_id: '<ATTACHMENTS question id>', attachments: [attachment.id ?? fileName] }],
        },
        why: 'Attach the file to a question as its answer.',
      },
    ],
    true,
  );
}
