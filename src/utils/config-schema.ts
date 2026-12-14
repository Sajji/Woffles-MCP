/**
 * Shape checks for the configuration, driven by config.schema.json (the same
 * file editors use for completion and hover help).
 *
 * A wrong type is an error. A key the schema does not know is only reported:
 * it is usually a typo, but refusing to start over one would break
 * configurations that carry notes or settings for other tools.
 */
import Ajv from 'ajv';
import { readFileSync } from 'fs';

let schema: any | null | undefined;

function loadSchema(): any | null {
  if (schema === undefined) {
    try {
      schema = JSON.parse(readFileSync(new URL('../../config.schema.json', import.meta.url), 'utf-8'));
    } catch {
      schema = null;
    }
  }
  return schema;
}

/** Keys that are notes rather than settings: `$schema` and anything starting with an underscore. */
const isNote = (key: string): boolean => key === '$schema' || key.startsWith('_');

function findUnknownKeys(value: unknown, node: any, path: string, out: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => findUnknownKeys(item, node?.items, `${path}[${i}]`, out));
    return;
  }
  if (!value || typeof value !== 'object' || !node?.properties) return;
  for (const [key, child] of Object.entries(value)) {
    if (isNote(key)) continue;
    const at = path ? `${path}.${key}` : key;
    if (key in node.properties) findUnknownKeys(child, node.properties[key], at, out);
    else out.push(at);
  }
}

export interface ConfigShapeReport {
  /** Values of the wrong type or outside their allowed range. */
  errors: string[];
  /** Keys the server does not recognise (ignored, but probably a mistake). */
  unknownKeys: string[];
}

export function checkConfigShape(config: unknown): ConfigShapeReport {
  const definition = loadSchema();
  if (!definition) return { errors: [], unknownKeys: [] };
  const validate = new (Ajv as any)({ allErrors: true, strict: false, allowUnionTypes: true }).compile(definition);
  const errors: string[] = validate(config)
    ? []
    : (validate.errors as any[]).map((e) => {
        const at = e.instancePath ? e.instancePath.slice(1).replace(/\/(\d+)/g, '[$1]').replace(/\//g, '.') : 'config';
        return e.keyword === 'enum' ? `${at} must be one of: ${e.params.allowedValues.join(', ')}` : `${at} ${e.message}`;
      });
  const unknownKeys: string[] = [];
  findUnknownKeys(config, definition, '', unknownKeys);
  return { errors: [...new Set(errors)], unknownKeys };
}
