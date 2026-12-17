import { enrichResponseUrls } from '../utils/collibra-client.js';
import { okWithNext, stripAuditFields } from '../utils/tool-result.js';
import type { ToolResult } from '../types.js';
import { clientFor } from './_context.js';

export const searchAssetsByNameTool = {
  name: 'search_assets_by_name',
  description: 'Search for resources across a Collibra instance using the advanced POST search endpoint. ' +
    'Supports keyword-based search with wildcard matching, and filtering by resource type ' +
    '(Asset, Domain, Community, User, UserGroup), community, domain, asset type, and status. ' +
    'Returns matching resources with highlights and relevance scoring.',
  inputSchema: {
    type: 'object',
    properties: {
      instance_name: {
        type: 'string',
        description: 'The name of the Collibra instance to query (as defined in config.json)',
      },
      search_term: {
        type: 'string',
        description: 'The keyword(s) to search for. Wildcards (*) are automatically added for partial matching.',
      },
      resource_types: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional: Filter by resource types. Valid values: Asset, Domain, Community, User, UserGroup. Default: all types.',
      },
      community_id: {
        type: 'string',
        description: 'Optional: Filter results to a specific community UUID (use community_ids for multiple)',
      },
      community_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional: Filter results to multiple community UUIDs',
      },
      domain_id: {
        type: 'string',
        description: 'Optional: Filter results to a specific domain UUID (use domain_ids for multiple)',
      },
      domain_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional: Filter results to multiple domain UUIDs',
      },
      asset_type_id: {
        type: 'string',
        description: 'Optional: Filter results by asset type UUID',
      },
      domain_type_filter: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional: Filter results by one or more domain type UUIDs',
      },
      created_by_filter: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional: Filter results by creator user UUIDs',
      },
      status_id: {
        type: 'string',
        description: 'Optional: Filter results by status UUID',
      },
      limit: {
        type: 'number',
        description: 'Optional: Maximum number of results to return (default: 100, max: 1000)',
        default: 100,
      },
      offset: {
        type: 'number',
        description: 'Optional: Number of results to skip for pagination (default: 0)',
        default: 0,
      },
    },
    required: ['instance_name', 'search_term'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      instance: { type: 'string' },
      searchTerm: { type: 'string' },
      keywords: { type: 'string', description: 'The wildcard-wrapped keyword string sent to Collibra.' },
      filters: {
        description: 'Filter set applied to the search, or the string "none".',
        oneOf: [
          { type: 'string', enum: ['none'] },
          {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                field: { type: 'string' },
                values: { type: 'array', items: { type: 'string' } },
              },
              required: ['field', 'values'],
            },
          },
        ],
      },
      resourceTypes: { type: 'array', items: { type: 'string' }, description: 'Resource types the search was restricted to, when resource_types was given.' },
      total: { type: 'number', description: 'Total matching resources reported by Collibra.' },
      returned: { type: 'number', description: 'Number of results returned on this page.' },
      offset: { type: 'number' },
      results: { type: 'array', items: { type: 'object', additionalProperties: true } },
      error: { type: 'boolean' },
      message: { type: 'string' },
    },
    required: ['instance'],
  },
};

interface SearchFilter {
  field: string;
  values: string[];
}

interface SearchInField {
  resourceType: string;
  fields: string[];
}

// The Search API has no resource-type filter field; resource types are scoped via
// searchInFields. These field lists cover everything the default search matches on,
// so restricting the type does not otherwise narrow the search.
const SEARCH_IN_FIELDS: Record<string, SearchInField> = {
  asset: { resourceType: 'asset', fields: ['name', 'displayName', 'comments', 'tags', 'dataClassification', 'attributes'] },
  community: { resourceType: 'community', fields: ['name', 'comments'] },
  domain: { resourceType: 'domain', fields: ['name', 'comments'] },
  user: { resourceType: 'user', fields: ['name'] },
  usergroup: { resourceType: 'userGroup', fields: ['name'] },
};

export async function executeSearchAssetsByName(args: any): Promise<ToolResult> {
  const {
    instance_name,
    search_term,
    resource_types,
    community_id,
    community_ids,
    domain_id,
    domain_ids,
    asset_type_id,
    domain_type_filter,
    created_by_filter,
    status_id,
    limit = 100,
    offset = 0,
  } = args;

  try {
    const { instance, client } = clientFor(instance_name);

    // Build search request body (chip pattern: wrap with wildcards)
    const keywords = search_term.includes('*') ? search_term : `*${search_term}*`;

    let searchInFields: SearchInField[] | undefined;
    if (resource_types && resource_types.length > 0) {
      const unknown = resource_types.filter((t: string) => !SEARCH_IN_FIELDS[String(t).toLowerCase()]);
      if (unknown.length > 0) {
        throw new Error(`Unsupported resource_types: ${unknown.join(', ')}. Valid values: Asset, Domain, Community, User, UserGroup.`);
      }
      searchInFields = [...new Set(resource_types.map((t: string) => String(t).toLowerCase()))]
        .map((t) => SEARCH_IN_FIELDS[t as string]);
    }

    const filters: SearchFilter[] = [];
    const communityValues = [...(community_ids || []), ...(community_id ? [community_id] : [])];
    if (communityValues.length > 0) {
      filters.push({ field: 'community', values: communityValues });
    }
    const domainValues = [...(domain_ids || []), ...(domain_id ? [domain_id] : [])];
    if (domainValues.length > 0) {
      filters.push({ field: 'domain', values: domainValues });
    }
    if (asset_type_id) {
      filters.push({ field: 'assetType', values: [asset_type_id] });
    }
    if (domain_type_filter && domain_type_filter.length > 0) {
      filters.push({ field: 'domainType', values: domain_type_filter });
    }
    if (created_by_filter && created_by_filter.length > 0) {
      filters.push({ field: 'createdBy', values: created_by_filter });
    }
    if (status_id) {
      filters.push({ field: 'status', values: [status_id] });
    }

    const searchBody: any = {
      keywords,
      limit: Math.min(limit, 1000),
      offset,
    };

    if (filters.length > 0) {
      searchBody.filters = filters;
    }
    if (searchInFields) {
      searchBody.searchInFields = searchInFields;
    }

    const response = await client.restCallWithBody<any>(
      '/rest/2.0/search',
      'POST',
      searchBody,
    );

    const structured = enrichResponseUrls(instance.baseUrl, {
      instance: instance_name,
      searchTerm: search_term,
      keywords,
      filters: filters.length > 0 ? filters : 'none',
      ...(searchInFields ? { resourceTypes: searchInFields.map((s) => s.resourceType) } : {}),
      total: response.total || 0,
      returned: response.results?.length || 0,
      offset,
      results: stripAuditFields(response.results || []),
    }) as Record<string, unknown>;
    return okWithNext(structured, [
      { tool: 'get_asset_by_id', args: { instance_name, asset_id: '<id from results>' }, why: 'Fetch full details for a search hit.' },
      { tool: 'query_assets', args: { instance_name, asset_type_name: '<type>' }, why: 'Browse all assets of a particular type.' },
    ]);

  } catch (error) {
    const structured = {
      instance: instance_name,
      searchTerm: search_term,
      error: true,
      message: (error as Error).message,
    };
    return { text: JSON.stringify(structured), structured };
  }
}
