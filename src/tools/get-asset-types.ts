import { okWithNext } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { clientFor } from './_context.js';

export const getAssetTypesTool = {
  name: 'get_asset_types',
  description:
    'List the asset types of a Collibra instance as id and name. ' +
    'Filter by name, public_id or product; each filter is a case-insensitive partial match and they combine with AND. ' +
    'With a filter, each result also carries its public ID, product and parent type. ' +
    'An instance has hundreds of asset types, so filter when you are looking for one (e.g. name="term") and call ' +
    'without filters only when the full list is needed.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: {
        type: 'string',
        description: 'The name of the Collibra instance to query (as defined in config.json)',
      },
      name: { type: 'string', description: 'Keep asset types whose name contains this text.' },
      public_id: { type: 'string', description: 'Keep asset types whose public ID contains this text (e.g. "BusinessTerm").' },
      product: { type: 'string', description: 'Keep asset types belonging to this product (e.g. "GLOSSARY", "CATALOG").' },
    },
    required: ['instance_name'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      instance: { type: 'string', description: 'The Collibra instance name that was queried.' },
      total: { type: 'number', description: 'Number of asset types in the instance.' },
      returned: { type: 'number', description: 'Number of asset types matching the filters.' },
      assetTypes: {
        type: 'array',
        description: 'Matching asset types, sorted by name.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Asset type UUID.' },
            name: { type: 'string', description: 'Asset type display name.' },
            publicId: { type: 'string', description: 'Public ID (filtered results only).' },
            product: { type: 'string', description: 'Owning product (filtered results only).' },
            parent: { type: 'string', description: 'Parent asset type name (filtered results only).' },
          },
          required: ['id', 'name'],
        },
      },
      error: { type: 'boolean', description: 'Present and true when the call failed.' },
      message: { type: 'string', description: 'Error message when error=true.' },
    },
    required: ['instance'],
  },
};

const contains = (value: unknown, filter: string): boolean =>
  typeof value === 'string' && value.toLowerCase().includes(filter.trim().toLowerCase());

export async function executeGetAssetTypes(args: any): Promise<ToolResult> {
  const { instance_name, name, public_id, product } = args;
  const { client } = clientFor(instance_name);

  const all = await client.getAssetTypeList();
  const filtered = !!(name || public_id || product);
  const matches = all.filter(
    (t) => (!name || contains(t.name, name)) && (!public_id || contains(t.publicId, public_id)) && (!product || contains(t.product, product)),
  );

  return okWithNext(
    {
      instance: instance_name,
      total: all.length,
      returned: matches.length,
      assetTypes: matches.map((t) => ({
        id: t.id,
        name: t.name,
        ...(filtered ? { publicId: t.publicId, product: t.product, ...(t.parent?.name ? { parent: t.parent.name } : {}) } : {}),
      })),
    },
    [
      { tool: 'describe_asset_type', args: { instance_name, name: '<pick from assetTypes>' }, why: 'See assignable attributes, relations, and eligible statuses for an asset type.' },
      { tool: 'prepare_create_asset', args: { instance_name, asset_name: '<name>', asset_type_name: '<pick from assetTypes>', domain_name: '<domain>' }, why: 'Plan a creation that conforms to the operating model.' },
    ],
  );
}
