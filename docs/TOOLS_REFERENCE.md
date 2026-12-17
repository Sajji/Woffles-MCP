# Tools Reference

Complete reference for the tools provided by the Collibra MCP Server: 97 advertised tools, 3 chip-compatible aliases, and 18 legacy tools that remain callable (see below).

> **Chip-compatible aliases:** `list_asset_types`, `search_asset_keyword`, and `get_asset_details` are additive aliases for `get_asset_types`, `search_assets_by_name`, and `get_asset_by_id` respectively — for interoperability with the official Collibra [`chip`](https://github.com/collibra/chip) server. They behave identically to their canonical counterparts.

## Consolidated tools and legacy names

Overlapping tools were consolidated. The legacy names below are **still callable** with their original arguments — existing prompts, scripts and skills keep working — but they are not advertised in `tools/list` (this keeps every client's context smaller). Set `"listLegacyTools": true` in `config.json` to advertise them again; they are then marked `[Legacy — prefer …]`.

| Legacy tool | Use instead |
|---|---|
| `get_lineage_upstream`, `get_lineage_downstream` | `get_lineage` with `direction` |
| `get_table_semantics`, `get_column_semantics`, `get_business_term_data`, `get_measure_data` | `get_asset_semantics` (detects the asset kind) |
| `update_asset_attribute`, `update_asset_description` | `edit_asset` (op `update_attribute`) |
| `bulk_update_asset_descriptions` | `bulk_update_asset_attributes` (Description type `00000000-0000-0000-0000-000000003114`) |
| `create_asset`, `add_business_term` | `bulk_create_assets` (single-element array works) |
| `prepare_add_business_term`, `plan_asset_creation` | `prepare_create_asset` (now also returns required attributes, eligible statuses and a suggested status) |
| `update_assessment` | `edit_assessment` (new op `set_review_domain`) |
| `get_assessment_by_review` | `get_assessment` with `assessment_review_id` |
| `init_data_contract` | `push_data_contract_manifest` with `mode: "init"` |
| `search_star_wars` | `search_subject` |
| `plan_write_operation` | the tool descriptions (bulk tools for many items, `edit_asset` for many changes to one asset) |

The legacy sections further down are kept for reference.

---

## Discovery & Navigation

### get_instances

List the Collibra instances configured for this server. Each instance reports whether it is read-only.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `include_capabilities` | No | `true` to also check each instance live: its Collibra version and which optional features it has (technical lineage, Semantic Blueprint, assessments, data contracts, classification, GraphQL). Default `false`, which makes no Collibra request. |

A tool that needs a feature its instance lacks is refused up front with the reason (turn this off with `"capabilityChecks": false`).

**Tip:** Call this first, before any other tool — every other tool requires an `instance_name` and there is no other way to discover the valid values.

---

### get_asset_types

List the asset types of a Collibra instance (Data Set, Column, Table, etc.) as `id` and `name`. Filters are case-insensitive partial matches and combine with AND; filtered results also carry `publicId`, `product` and `parent`.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name from config.json |
| `name` | No | Keep asset types whose name contains this text |
| `public_id` | No | Keep asset types whose public ID contains this text (e.g. `BusinessTerm`) |
| `product` | No | Keep asset types belonging to this product (e.g. `GLOSSARY`, `CATALOG`) |

**Tip:** An instance has hundreds of asset types. Filter when looking for one; call without filters only when the full list is needed.

---

### get_communities

List communities with automatic hierarchy building.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `parent_id` | No | Get children of a specific community |
| `name` | No | Filter by community name |
| `show_hierarchy` | No | Organize hierarchically (default: true) |
| `limit` | No | Max results (default: 1000) |

---

### get_domains

List domains (organizational containers for assets), auto-grouped by community.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `community_id` | No | Filter to a specific community |
| `name` | No | Filter by domain name |
| `limit` | No | Max results (default: 1000) |

---

### get_relation_types

Discover available relationship types in the Collibra operating model. Helps understand how asset types relate to each other.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `source_type_name` | No | Filter by source asset type name (case-insensitive partial match) |
| `target_type_name` | No | Filter by target asset type name (case-insensitive partial match) |
| `role` | No | Filter by role or co-role label (case-insensitive partial match) |

---

### get_domain_types

Retrieve all domain types from a Collibra instance. Domain types define the kind of content a domain holds (e.g. Glossary, Physical Data Dictionary, Report Catalog, Data Product Catalog, Technology Asset Domain, Policy Domain). Use this before `create_domain` to find the correct `type_id` for a target instance.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | No | Filter by name (partial match) |

---

### get_asset_statuses

Retrieve all asset workflow statuses from a Collibra instance. Returns the `id` and `name` of every status (e.g. Candidate, Accepted, Deprecated). Use this when migrating assets cross-instance to map status names to the correct UUIDs before calling `create_asset` with `status_id`.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | No | Filter by status name (partial match) |

---

### get_api_catalog

Traverse the REST API catalog hierarchy in a Collibra instance: **REST API → REST API Version → REST API Endpoint → REST API Operation**. Returns a structured tree showing all cataloged APIs, their versioned releases, endpoint paths, and the HTTP operations on each path.

> **Prerequisite:** The REST API operating model must be configured in the target instance.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `api_name` | No | Filter to a specific REST API by name (partial match, case-insensitive). Omit to list all APIs. |
| `include_operations` | No | Whether to include REST API Operations in the response (default: `true`). Set to `false` for a compact API + Version + Endpoint summary. |
| `limit` | No | Maximum number of top-level REST API assets to return (default: 50) |

**Returns:** Each REST API with `baseUrl`, `lifecycleStatus`, `classificationLevel`, `authType`, `apiCategory`, `contactEmail`, nested versions (with `versionNumber`, `oasSpecVersion`), nested endpoints (with `pathTemplate`, `supportedMethods`), and optionally nested operations (with `httpMethod`, `operationId`, `summary`, `isDeprecated`).

---

## Search & Retrieval

### search_assets_by_name

Advanced search using the POST `/rest/2.0/search` endpoint. Supports keyword matching with automatic wildcard wrapping, and filtering by resource type, community, domain, asset type, and status.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `search_term` | Yes | Keyword(s) to search for (wildcards auto-added) |
| `resource_types` | No | Filter by resource types: `Asset`, `Domain`, `Community`, `User`, `UserGroup` |
| `community_id` | No | Filter to a specific community UUID |
| `domain_id` | No | Filter to a specific domain UUID |
| `asset_type_id` | No | Filter by asset type UUID |
| `status_id` | No | Filter by status UUID |
| `limit` | No | Max results (default: 100, max: 1000) |
| `offset` | No | Skip results for pagination (default: 0) |
| `community_ids` | No | Array of community UUIDs to filter by (multi-select alternative to `community_id`) |
| `domain_ids` | No | Array of domain UUIDs to filter by (multi-select alternative to `domain_id`) |
| `domain_type_filter` | No | Array of domain type names to filter by (e.g. `["Glossary", "Data Asset Domain"]`) |
| `created_by_filter` | No | Array of creator usernames or UUIDs |

---

### query_assets

Query assets using GraphQL with automatic pagination. Returns attributes and direct responsibilities.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_type_name` | No | Filter by asset type name (exact match) |
| `detail_level` | No | `"summary"` (default) or `"full"`. Summary returns fullName, displayName, and Description — up to 5000 per page. Full returns all attributes, responsibilities, and tags — defaults to 100 per page. |
| `limit` | No | Results per page. Defaults to 5000 for summary, 100 for full. |
| `offset` | No | Pagination offset (default: 0). Use `next_offset` from a previous response to fetch the next page. |

---

### get_asset_by_id

Get complete details for a single asset via a single GraphQL query. Returns all attribute types (string, boolean, numeric, date), incoming/outgoing relations with cursor-based pagination, and responsibilities (direct + inherited with full user names).

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_id` | Yes | UUID of the asset |
| `include_inherited` | No | Include inherited responsibilities (default: true) |
| `include_assignable_schema` | No | Also return the asset type's assignable schema — every attribute it can hold (incl. empty ones), each flagged required/populated, plus assignable relation types and eligible statuses (default: false) |
| `outgoing_relations_cursor` | No | Cursor (relation ID) to fetch next page of outgoing relations |
| `incoming_relations_cursor` | No | Cursor (relation ID) to fetch next page of incoming relations |

**Pagination:** Relations return 50 per page. If `hasMoreOutgoing` or `hasMoreIncoming` is `true`, pass the `nextOutgoingCursor` or `nextIncomingCursor` from the response as the cursor parameter to get the next page.

**Responsibilities:** Fetched via REST in parallel with the GraphQL query. Categorized as:
- **Direct** — assigned directly to the asset
- **Inherited from Domain** — assigned at the domain level
- **Inherited from Community** — assigned at the community level

All user/group owners are resolved to full names, emails, and usernames via batch API calls.

---

## External Sources (Multi-Source)

These tools demonstrate that the server is a **federation layer**, not just a Collibra
wrapper: it can query non-Collibra REST APIs (here, the public Star Wars API) on their own
or alongside every configured Collibra instance in a single call.

Configure external sources via the optional `externalSources` block in `config.json`
(see `config.example.json`). The Star Wars source is opt-in: it is disabled (and `search_star_wars`
is not advertised) unless `externalSources.starWars.enabled` is `true`.

### search_star_wars

Search the public Star Wars API (swapi.tech) for characters, planets, starships, vehicles, species, and films by name.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `search_term` | Yes | Subject to search for, e.g. "Luke Skywalker", "Tatooine", "X-wing" |
| `resources` | No | Which resource types to search: `people`, `planets`, `starships`, `vehicles`, `species`, `films` (default: all) |
| `limit` | No | Max hits per resource type (default: 10) |

**Note:** `films` are matched by title; every other resource is matched by name. No API key or authentication is required. Results are grouped by resource type under `data.byResource`.

---

### search_subject

Federated search: look up a subject across **every configured Collibra instance AND** the Star Wars API in one call. Results are grouped by source under `data.sources`, each tagged `collibra` or `starwars`. A failure in one source never blocks the others (each source is queried independently and captured with an `error` field if it fails).

| Parameter | Required | Description |
|-----------|----------|-------------|
| `subject` | Yes | Subject to look up across all sources, e.g. "Luke Skywalker" |
| `instance_names` | No | Restrict the Collibra fan-out to these instance names (default: all instances) |
| `include_star_wars` | No | Include the Star Wars API source (default: true; ignored unless the source is enabled in config) |
| `star_wars_resources` | No | Which Star Wars resource types to include (default: all) |
| `limit` | No | Max hits per source (default: 10) |

**Tip:** Use `search_subject` for a one-shot "tell me everything about X" query, then drill into a single source with `search_star_wars` or `search_assets_by_name`.

---

## Relationships & Governance


### get_asset_relations

Get all incoming and outgoing relationships for an asset via GraphQL with offset-based pagination.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_id` | Yes | UUID of the asset |
| `relation_limit` | No | Max relations per direction (default: 100) |
| `relation_offset` | No | Offset for paginating relations per direction (default: 0) |

---

### get_asset_responsibilities

Detailed responsibility analysis with grouping by role and owner, including inherited responsibilities.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_id` | Yes | UUID of the asset |
| `include_inherited` | No | Include inherited responsibilities (default: true) |
| `role_name` | No | Filter by role name |

---

### get_attribute_types

Discover attribute types available in a Collibra instance. Use this to find the attribute type ID needed for `update_asset_attribute`.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | No | Filter by name (partial match by default) |
| `name_match_mode` | No | `START`, `END`, `ANYWHERE` (default), `EXACT` |
| `kind` | No | `BOOLEAN`, `STRING`, `NUMERIC`, `DATE`, `SINGLE_VALUE_LIST`, `MULTI_VALUE_LIST`, `SCRIPT` |
| `limit` | No | Max results (default: 100, max: 1000) |

---

## Semantic Traversal

These tools traverse the Collibra operating model using well-known relationship types to connect physical data to business meaning.

### get_asset_semantics

Business meaning of a physical asset, or the physical data behind a business asset. Detects the kind from the asset's type hierarchy (subtypes such as Database View count as Table) and runs the matching traversal; the result includes `kind`.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_id` | Yes | UUID of a Table, Column, Business Term or Measure (or subtype) |

**Returns:** Table → columns with data attributes and measures; Column → data attributes, business terms, measures and parent table; Business Term / Measure → data attributes → columns → tables.

---

### get_table_semantics *(legacy — use `get_asset_semantics`)*

Discover the business meaning of a database Table by following: **Table → Columns → Data Attributes → Measures**.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `table_asset_id` | Yes | UUID of the Table asset to analyze |

**Returns:** Each column with its linked data attributes and associated measures, all with clickable Collibra URLs.

---

### get_business_term_data

Trace a Business Term or Measure back to physical data by following: **Term → Data Attributes → Columns → Tables**.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `term_asset_id` | Yes | UUID of the Business Term or Measure to trace |

**Returns:** Each linked data attribute with its columns and parent tables, answering "Where does this business concept live in the actual data?"

---

### get_column_semantics

Trace a Column asset to its business meaning: **Column → Data Attributes → Business Terms / Measures**.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `column_asset_id` | Yes | UUID of the Column asset |

**Returns:** Data attributes linked to the column, with their associated business terms and measures.

---

### get_measure_data

Trace a Measure back to its physical data: **Measure → Data Attributes → Columns → Tables**.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `measure_asset_id` | Yes | UUID of the Measure asset |

**Returns:** Data attributes linked to the measure, with their columns and parent tables.

---

## Technical Lineage

These tools work with Collibra's Technical Lineage module to trace data flow. Lineage entities have their own IDs separate from DGC asset UUIDs — use `search_lineage_entities` to bridge between them.

### search_lineage_entities

Search for technical lineage entities by name, type, or DGC asset UUID.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name_contains` | No | Search by partial name |
| `entity_type` | No | Filter by type: `Column`, `Table`, `Database`, `Schema`, `Process` |
| `dgc_asset_id` | No | Find the lineage entity linked to a Collibra asset UUID |
| `limit` | No | Max results (default: 20, max: 100) |
| `cursor` | No | Pagination cursor from previous response |

---

### get_lineage_entity

Get details about a single technical lineage entity.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `entity_id` | Yes | Technical lineage entity ID |

---

### get_lineage

Traverse lineage from an entity. `direction: "upstream"` = what flows INTO it; `"downstream"` = what it flows INTO.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `entity_id` | Yes | Technical lineage entity ID |
| `direction` | Yes | `upstream` or `downstream` |
| `entity_type` | No | Filter results by entity type (e.g. `Column`, `Table`) |
| `limit` | No | Max results (default: 20, max: 100) |
| `cursor` | No | Pagination cursor from previous response |

---

### get_lineage_upstream *(legacy — use `get_lineage`)*

Get upstream lineage — what data flows INTO an entity.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `entity_id` | Yes | Technical lineage entity ID |
| `entity_type` | No | Filter results by entity type (e.g. `Column`, `Table`, `Database`) |
| `limit` | No | Max results (default: 20, max: 100) |
| `cursor` | No | Pagination cursor from previous response |

---

### get_lineage_downstream

Get downstream lineage — where an entity's data flows TO.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `entity_id` | Yes | Technical lineage entity ID |
| `entity_type` | No | Filter results by entity type (e.g. `Column`, `Table`, `Database`) |
| `limit` | No | Max results (default: 20, max: 100) |
| `cursor` | No | Pagination cursor from previous response |

---

### get_lineage_transformation

Retrieve the SQL or script body for a technical lineage transformation by ID.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `transformation_id` | Yes | Technical lineage transformation ID |

**Returns:** Transformation name, description, and the full SQL/script text.

---

### search_lineage_transformations

Search technical lineage transformations by name.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name_contains` | No | Partial name to filter transformations |
| `limit` | No | Max results (default: 20, max: 100) |
| `cursor` | No | Pagination cursor from previous response |

---

## Asset Creation

Use the two-step `prepare` → `create` workflow. `prepare_create_asset` resolves names to IDs and catches duplicates before any write occurs.

### prepare_create_asset

Pre-flight check before creating a new asset. Resolves asset type and domain by name or UUID, checks for duplicates, and returns a readiness status.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_name` | Yes | Name of the asset to create |
| `asset_type_id` | No* | UUID of the asset type (`*` provide either this or `asset_type_name`) |
| `asset_type_name` | No* | Name of the asset type (e.g. `Business Term`, `Table`) |
| `domain_id` | No* | UUID of the target domain (`*` provide either this or `domain_name`) |
| `domain_name` | No* | Name of the target domain |

**Returns:** Status (`ready` / `incomplete` / `needs_clarification` / `duplicate_found`), resolved type/domain IDs, and any duplicate details.

---

### create_asset

Create any Collibra asset with optional attribute values.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | Yes | Asset name |
| `asset_type_id` | Yes | UUID of the asset type |
| `domain_id` | Yes | UUID of the target domain |
| `status_id` | No | UUID of the initial workflow status (e.g. Candidate). Use `get_asset_statuses` to find valid IDs. |
| `display_name` | No | Optional display name (defaults to `name`) |
| `attributes` | No | Object mapping attribute type UUIDs to their values |
| `allow_duplicate` | No | `false` (default) blocks creation when a same-name asset already exists in the same domain and type; set `true` to override |

**Required-attribute enforcement:** if the asset type's own assignment declares mandatory attributes that are not supplied in `attributes`, the call is rejected (with the list of missing attributes) before anything is created.

**Returns:** New asset ID, name, Collibra URL, type, domain, and any attribute creation results.

---

## Business Term Creation

### prepare_add_business_term

Pre-flight check before adding a Business Term. Resolves the glossary domain, checks for duplicate terms, and hydrates the available attribute schema.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | Yes | Name of the business term to create |
| `domain_id` | No* | UUID of the target glossary domain |
| `domain_name` | No* | Name of the target glossary domain |

**Returns:** Status (`ready` / `duplicate_found` / `incomplete`), resolved domain ID, and available attribute types.

---

### add_business_term

Create a Business Term in a Collibra Glossary domain with an optional definition and additional attributes.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | Yes | Business term name |
| `domain_id` | Yes | UUID of the target glossary domain |
| `definition` | No | Definition text (written to the standard Definition attribute) |
| `attributes` | No | Array of `{ type_id, value }` objects for additional attributes |

**Returns:** New term ID, name, Collibra URL, and attribute creation results.

---

## Operating Model Management

These write tools create or find communities, domains, asset relations, and operating model definitions (asset types, relation types). All are **idempotent** — if the item already exists it is returned unchanged without creating a duplicate.

### create_community

Create a community or sub-community. If a community with the same name already exists under the same parent, the existing community is returned.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|--------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | Yes | Name of the community to create |
| `description` | No | Description for the community |
| `parent_id` | No | UUID of the parent community. Omit for a top-level community; provide to create a sub-community. |

**Returns:** `action` (`created` or `existing`), community `id`, `name`, `description`, and `parent`.

---

### create_domain

Create a domain inside a community. If a domain with the same name already exists in the same community, the existing domain is returned.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|--------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | Yes | Name of the domain |
| `community_id` | Yes | UUID of the community that owns the domain |
| `type_id` | Yes | UUID of the domain type (from `get_domain_types`). Determines content kind (Glossary, Physical Data Dictionary, etc.) |
| `description` | No | Description for the domain |

**Returns:** `action` (`created` or `existing`), domain `id`, `name`, `type`, and `community`.

---

### create_relation

Create a typed relationship between two assets. If a relation of the same type already exists between the two assets, the existing relation is returned.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|--------------|
| `instance_name` | Yes | Collibra instance name |
| `source_asset_id` | Yes | UUID of the source asset (the "role" side of the relation type) |
| `target_asset_id` | Yes | UUID of the target asset (the "co-role" side of the relation type) |
| `relation_type_id` | One of the two | UUID of the relation type |
| `relation_role` | One of the two | The relation's role as read from source to target (e.g. `is synonym of`). The asset types of the two assets pick the matching relation type; an ambiguous or inapplicable role is refused with the candidates. |

**Returns:** `action` (`created` or `existing`), relation `id`, `type` (role/co-role), `source`, and `target`.

---

### create_asset_type

Create an asset type in the operating model. If an asset type with the same name already exists, the existing type is returned.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|--------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | Yes | Name of the new asset type |
| `description` | No | Description for the asset type |
| `parent_id` | No | UUID of the parent asset type (for sub-types). Use `get_asset_types` to find parent UUIDs. |
| `color` | No | Hex color code for the asset type icon (e.g. `#0078D4`) |
| `symbol_type` | No | Symbol/icon identifier for the asset type |

**Returns:** `action` (`created` or `existing`), asset type `id`, `name`, `description`, `publicId`, and `parent`.

---

### create_relation_type

Create a relation type in the operating model. If a relation type with the same role, co-role, source type, and target type already exists, the existing type is returned.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|--------------|
| `instance_name` | Yes | Collibra instance name |
| `role` | Yes | Label for the relation in the source→target direction (e.g. `contains`) |
| `corole` | Yes | Label for the relation in the target→source direction (e.g. `is contained by`) |
| `source_asset_type_id` | Yes | UUID of the source asset type. Use `get_asset_types` to find this. |
| `target_asset_type_id` | Yes | UUID of the target asset type. Use `get_asset_types` to find this. |
| `description` | No | Description for the relation type |

**Returns:** `action` (`created` or `existing`), relation type `id`, `role`, `corole`, `sourceType`, and `targetType`.

---

### create_attribute_type

Create an attribute type (characteristic) in the operating model. If an attribute type with the same name already exists, the existing type is returned.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|--------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | Yes | Name of the new attribute type (unique across all attribute types) |
| `kind` | No | One of `STRING`, `SINGLE_VALUE_LIST`, `MULTI_VALUE_LIST`, `NUMERIC`, `DATE`, `BOOLEAN`, `SCRIPT` (default: `STRING`) |
| `description` | No | Description for the attribute type |
| `allowed_values` | No | For `SINGLE_VALUE_LIST` / `MULTI_VALUE_LIST` kinds: the permitted values |
| `string_type` | No | For `STRING` kind: `PLAIN_TEXT` (default) or `RICH_TEXT` |
| `is_integer` | No | For `NUMERIC` kind: whether the value is an integer |
| `statistics_enabled` | No | For `NUMERIC` / `BOOLEAN` kind: whether statistics are enabled |
| `public_id` | No | Public id (must start with an uppercase ASCII letter and end with `_C`) |

**Returns:** `action` (`created` or `existing`), attribute type `id`, `name`, `kind`, and `description`.

---

### assign_attribute_to_asset_type

Assign an existing attribute type to an asset type so assets of that type can carry the attribute. An asset type may have multiple assignments (one per eligible domain type); by default the attribute is added to all of them. Idempotent — if the attribute is already assigned everywhere, no change is made.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|--------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_type_id` | Yes | UUID of the asset type. Use `get_asset_types` to find this. |
| `attribute_type_id` | Yes | UUID of the attribute type. Use `get_attribute_types` or `create_attribute_type` to find this. |
| `assignment_id` | No | Target a single assignment by id (default: all assignments of the asset type) |
| `minimum_occurrences` | No | Minimum occurrences for the attribute (default: 0) |
| `maximum_occurrences` | No | Maximum occurrences (default: 1; omit for no limit) |
| `dry_run` | No | Preview the merged characteristic list without writing (default: false) |

**Returns:** `action` (`created` or `existing`), the `assetType`, and the `attributeType` assigned.

---

## Data Classification

### search_data_class

Search Collibra data classes from the Classification service.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | No | Filter by data class name (partial match) |
| `description` | No | Filter by description (partial match) |
| `contains_rules` | No | `true` to return only data classes that have classification rules |
| `limit` | No | Max results (default: 50) |
| `offset` | No | Skip results for pagination (default: 0) |

---

### add_data_classification_match

Associate a data class with a Collibra asset.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_id` | Yes | UUID of the asset to classify |
| `classification_id` | Yes | UUID of the data class to associate |

---

### search_data_classification_match

Search existing classification matches with optional filters.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_ids` | No | Array of asset UUIDs to filter by |
| `statuses` | No | Array of statuses: `ACCEPTED`, `REJECTED`, `SUGGESTED` |
| `classification_ids` | No | Array of data class UUIDs to filter by |
| `asset_type_ids` | No | Array of asset type UUIDs to filter by |
| `limit` | No | Max results (default: 50) |
| `offset` | No | Skip results for pagination (default: 0) |

---

### remove_data_classification_match

Remove a classification match from an asset. Uses the two-step preview/confirm pattern.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `classification_match_id` | Yes | UUID of the classification match to remove |
| `confirm` | No | `true` to delete, `false` to preview (default) |

---

## Data Contracts

### list_data_contract

List data contracts with cursor-based pagination.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `manifest_id` | No | Filter by manifest ID |
| `cursor` | No | Pagination cursor from previous response |
| `limit` | No | Max results (default: 100, max: 500) |

---

### pull_data_contract_manifest

Download the active YAML manifest for a data contract.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `data_contract_id` | Yes | UUID of the data contract |

**Returns:** Raw YAML manifest text of the active version.

---

### push_data_contract_manifest

Upload a new version of a data contract manifest. Supports the Open Data Contract Standard (ODCS) — manifest ID and version are auto-parsed from ODCS files.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `manifest` | Yes | Full content of the manifest file (YAML) |
| `manifest_id` | No | Data contract UUID (auto-parsed from ODCS manifests) |
| `version` | No | Version string (auto-parsed from ODCS manifests) |
| `force` | No | `true` to overwrite an existing version with the same version value (default: false) |
| `active` | No | `true` to make this the active version (default: true) |

---

### init_data_contract

Initialize a data contract asset and link it to its initial manifest — the first step in creating a data contract. Governs a Data Product Port. Idempotent by governed port: if an uninitialized contract already governs the port, that contract is initialized rather than duplicated. Provide a manifest to upload, or omit it to auto-generate the manifest from the governed port's existing Collibra metadata. After initialization, use `push_data_contract_manifest` to add further manifest versions.

> **Write operation** — set `"readOnly": false` in `config.json` to enable. Requires the `dgc.data-contract` permission.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `governed_asset_id` | Yes | UUID of the Data Product Port asset to be governed |
| `manifest` | No | Manifest content to upload (YAML). Omit to auto-generate from the governed port's metadata |
| `manifest_id` | No | Data contract identifier (auto-parsed from ODCS manifests; defaults to the contract asset UUID) |
| `version` | No | Initial manifest version (auto-parsed from ODCS; defaults to `0.0.1`) |
| `name` | No | Custom name for the contract (auto-parsed from ODCS; defaults to the governed asset's name) |
| `domain_id` | No | Domain to create the contract in (must support the data contract asset type; defaults to the governed asset's domain) |

**Returns:** Contract `id`, `name`, `manifestId`, `domainId`/`domainName`, `activeVersion`, and manifest `format` (ODCS, DCS, or CUSTOM).

---

## Assessments

These tools integrate with the Collibra Assessments REST API (`/rest/assessments/v2`). Assessments capture structured Q&A against a template and are commonly linked to AI Use Case assets.

### list_assessments

List assessments, sorted by `lastModifiedOn` descending. Use `asset_id` to retrieve all assessments linked to a specific asset (e.g., an AI Use Case UUID).

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name from config.json |
| `asset_id` | No | UUID of the linked asset (e.g., AI Use Case) to filter by |
| `status` | No | Filter by status: `DRAFT`, `SUBMITTED`, or `OBSOLETE` (case-insensitive) |
| `name` | No | Filter by assessment name (case-insensitive contains match) |
| `template_id` | No | UUID of the assessment template to filter by |
| `template_version` | No | Template version string — use with `template_id`. Use `LATEST` for the latest version. |
| `last_modified_from` | No | ISO 8601 start of the lastModifiedOn range (inclusive). Example: `2023-07-10T15:03:10.433Z` |
| `last_modified_to` | No | ISO 8601 end of the lastModifiedOn range (exclusive) |
| `limit` | No | Max results per page (default: 10, max: 50) |
| `cursor` | No | Pagination cursor from `nextCursor` of a previous response |

**Tip:** To find all assessments for an AI Use Case, call `list_assessments` with `asset_id=<AI Use Case UUID>`. Then use `get_assessment` to read the full Q&A answers for any result.

---

### get_assessment

Retrieve full details of a single assessment by UUID, including all Q&A content with question names, answer values, and comments.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `assessment_id` | Yes | UUID of the assessment |

**Returns:** `id`, `name`, `status`, `template` (name, version, assetType), `asset`, `owner`, `assignees`, `isVisibleToEveryone`, `content[]` (questions + answers), `createdOn`, `createdBy`, `lastModifiedOn`, `lastModifiedBy`, `submittedOn`, `submittedBy`, `assessmentReview` asset ID, and `originAssessment` if this is a retake.

---

### get_assessment_questionnaire

The fill-out view of an assessment, for answering it with `edit_assessment`. Collibra does not publish question types or choices (a template has no questions; an unanswered question has only its id, name and description), so they are learned from up to 200 other assessments of the same template version.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `assessment_id` | No* | UUID of the assessment (*or `assessment_name`) |
| `assessment_name` | No* | Exact assessment name |
| `unanswered_only` | No | Only list unanswered questions (default `false`) |

**Returns:** the assessment summary; `progress` (`answered`, `total`, `unanswered` ids); `questions[]` with `id`, `name`, `description`, `answered`, `answer`, `comments`, `answerType`, `answerTypeSource` (`current`, `observed` or `unknown` — pass `answer_type` for unknown), `knownChoices` (`{id, label}` — only choices someone has picked) and `allowsOther`; `learnedFrom.assessmentsSampled`; and for a DRAFT, `suggestedReviewDomain` (where submitted reviews of this template go). Required and conditional questions are not reported by Collibra.

---

### get_assessment_by_review

Reverse lookup — find an assessment by its associated Assessment Review asset UUID in the Collibra catalog.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `assessment_review_id` | Yes | UUID of the Assessment Review asset in Collibra |

**Returns:** Same full assessment structure as `get_assessment`.

---

### list_assessment_templates

Browse available assessment templates. Use this to find a `template_id` before creating a new assessment.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | No | Filter by template name (case-insensitive contains match) |
| `status` | No | Filter by template status: `DRAFT`, `PUBLISHED`, or `OBSOLETE` |
| `asset_type_id` | No | UUID of an asset type — returns templates applicable to that type (e.g., the AI Use Case asset type UUID) |
| `latest_version_only` | No | `true` to return only the latest version of each template (default: false) |
| `limit` | No | Max results per page (default: 10, max: 50) |
| `cursor` | No | Pagination cursor from `nextCursor` of a previous response |

**Returns:** Template list sorted alphabetically by name, each with `id`, `name`, `version`, `status`, `assetType`, `notification`, and `retakePermission`.

---

### get_assessment_template

Get full details of a single assessment template.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `template_id` | Yes | UUID of the template |

**Returns:** `id`, `name`, `version`, `status`, `assetType`, `notification` (boolean), `retakePermission` (`All` / `Owner` / `OwnerAndAssignees`).

---

### list_assessment_attachments

List file attachments for a specific assessment.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `assessment_id` | Yes | UUID of the assessment |

**Returns:** Array of attachment objects each with `id`, `fileName`, `createdBy` (user UUID), and `createdOn` timestamp.

---

### upload_assessment_attachment

Upload a file (evidence) to an assessment; use the returned attachment id (or the file name) in an ATTACHMENTS answer with `edit_assessment`.

> **Write operation** — previews with `confirm=false`; uploads with `confirm=true` and the preview's `previewToken`. Not undoable (the API has no attachment delete).

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `assessment_id` | Yes | UUID of the assessment |
| `file_name` | Yes | File name with extension |
| `content_base64` | Yes | File content, base64-encoded (a `data:` URL prefix is accepted). At most 5 MB decoded. |
| `content_type` | No | MIME type. Default: from the file extension, else `application/octet-stream`. |
| `confirm` | No | `false` (default) = preview; `true` = upload |

---

### download_assessment_attachment

Download an attachment of an assessment by `attachment_id` or `file_name`. Text files (text/*, JSON, XML, YAML, CSV) come back as `encoding: "utf8"` text, others as `encoding: "base64"`. Files over 5 MB return metadata only.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `assessment_id` | Yes | UUID of the assessment |
| `attachment_id` | No* | UUID of the attachment (*or `file_name`) |
| `file_name` | No* | Attachment file name (case-insensitive) |

---

### create_assessment

Create a new assessment from a template, optionally linked to a Collibra asset.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `template_id` | Yes | UUID of the template to use. Find IDs with `list_assessment_templates`. |
| `asset_id` | No | UUID of the Collibra asset to link (e.g., AI Use Case). When provided, the asset's name is used as the assessment name. |
| `name` | No | Assessment name. Required when `asset_id` is not provided. |
| `status` | No | Initial status: `DRAFT` (default) or `SUBMITTED` |
| `owner_id` | No | The assessment owner (UUID, username, email address or full name). Defaults to the authenticated user. |
| `assignees` | No | Raw JSON string. Example: `[{"type":"USER","id":"uuid"},{"type":"GROUP","id":"uuid"}]` |
| `is_visible_to_everyone` | No | `true` to make visible to all users. Default: `false` (owner + assignees only). |
| `assessment_review_domain_id` | No | UUID of the domain where the Assessment Review asset will be created. Needed to submit; when omitted, the result's `reviewDomainHint` names the domain other assessments of the template use. |
| `answers` | No | Typed initial answers, same fields as `edit_assessment` `set_answer` (`question_id`, `value` / `items` / `assets` / `users_or_groups`, `answer_type`, `comments`). Applied right after creation; if one cannot be resolved, none are applied and `answers.errors` explains why (the assessment stays an unanswered DRAFT). |
| `content` | No | Legacy alternative to `answers`: raw JSON string of initial Q&A answers. Example: `[{"id":"questionId","answer":{"type":"BOOLEAN","value":true},"comments":"note"}]` |

**Answer types:** `TEXT`, `HTML`, `DATE` (yyyy-MM-dd), `BOOLEAN`, `ITEMS`, `NUMBER`, `EXPRESSION`, `ASSETS`, `USERORGROUPS`, `ATTACHMENTS`.

**Returns:** the created assessment, `progress` (answered / total, unanswered ids), and `answers` when typed answers were given. With typed answers and a `status`, the status is applied in a separate request after the answers, and the result is reported in `statusChange`, so a refused status change never loses the answers.

---

### update_assessment

Update an existing assessment. All fields are optional — only provided fields are changed.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `assessment_id` | Yes | UUID of the assessment to update |
| `status` | No | New status: `DRAFT`, `SUBMITTED`, or `OBSOLETE` |
| `name` | No | New assessment name |
| `owner_id` | No | UUID of the new owner |
| `assignees` | No | Raw JSON string replacing all assignees. Example: `[{"type":"USER","id":"uuid"}]` |
| `is_visible_to_everyone` | No | Update visibility (`true` / `false`) |
| `assessment_review_domain_id` | No | UUID of the domain for the Assessment Review asset |
| `content` | No | Raw JSON string replacing all Q&A answers |

---

### retake_assessment

Start a new revision of an existing assessment. Creates a new assessment referencing the original via `originAssessment`.

> **Write operation** — set `"readOnly": false` in `config.json` to enable.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `assessment_id` | Yes | UUID of the assessment to retake |
| `owner_id` | No | The owner of the new assessment (UUID, username, email address or full name). Defaults to the authenticated user. |
| `asset_id` | No | UUID of the asset to link to the new assessment. Defaults to the original's asset. |

**Note:** The template's `retakePermission` policy (`All`, `Owner`, or `OwnerAndAssignees`) governs who can call this.

---

## Write Operations

> **Read-Only Mode:** If `"readOnly": true` is set in `config.json`, none of the tools in this section will appear in the AI's tool list. They are hidden at the protocol level and cannot be called. Set `"readOnly": false` to enable them.

Write tools that have a `confirm` parameter use a **two-step preview/confirm** pattern:
1. Call with `confirm=false` (default) to see current vs. proposed values. The preview returns a `previewToken`.
2. Repeat the same call with `confirm=true` and `preview_token` set to that token.

The token is valid only for the tool and arguments that were previewed, and expires after 15 minutes (`previewToken.ttlSeconds`). A `confirm=true` call without it, or with changed arguments, is refused. Create tools without a `confirm` parameter (for example `create_relation`, `create_domain`, `add_comment`) apply immediately.

Writes are also refused on an instance marked `"readOnly": true`, even when the server as a whole is writable.

**Names instead of UUIDs:** wherever a tool takes a user, give a UUID, username, email address or full name. `edit_asset`, `bulk_create_assets`, `create_relation` and `bulk_create_relations` also accept asset type, domain, status, attribute and relation role by name. A name that is unknown, or shared by several items, fails with the candidates listed.

### update_asset_description

Update the Description attribute of a single asset.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_id` | Yes | UUID of the asset |
| `new_description` | Yes | New description text |
| `confirm` | No | `true` to apply, `false` to preview (default) |

---

### bulk_update_asset_descriptions

Update descriptions for multiple assets in a single bulk operation.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `updates` | Yes | Array of `{ asset_id, new_description }` objects |
| `confirm` | No | `true` to apply, `false` to preview (default) |

---

### update_asset_attribute

Update any attribute on a single asset by specifying the attribute type ID.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_id` | Yes | UUID of the asset |
| `attribute_type_id` | Yes | UUID of the attribute type (use `get_attribute_types` to find) |
| `new_value` | Yes | New value as string (`"true"`/`"false"` for booleans, etc.) |
| `confirm` | No | `true` to apply, `false` to preview (default) |

---

### bulk_update_asset_attributes

Update the same attribute type across multiple assets in one bulk operation.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `attribute_type_id` | Yes | UUID of the attribute type |
| `updates` | Yes | Array of `{ asset_id, new_value }` objects |
| `confirm` | No | `true` to apply, `false` to preview (default) |

---

### create_asset

See full reference in the [Asset Creation](#asset-creation) section.

---

### add_business_term

See full reference in the [Business Term Creation](#business-term-creation) section.

---

### add_data_classification_match

See full reference in the [Data Classification](#data-classification) section.

---

### remove_data_classification_match

See full reference in the [Data Classification](#data-classification) section.

---

### push_data_contract_manifest

See full reference in the [Data Contracts](#data-contracts) section.

---

### init_data_contract

See full reference in the [Data Contracts](#data-contracts) section.

---

### create_assessment

See full reference in the [Assessments](#assessments) section.

---

### update_assessment

See full reference in the [Assessments](#assessments) section.

---

### retake_assessment

See full reference in the [Assessments](#assessments) section.

---

### create_community

See full reference in the [Operating Model Management](#operating-model-management) section.

---

### create_domain

See full reference in the [Operating Model Management](#operating-model-management) section.

---

### create_relation

See full reference in the [Operating Model Management](#operating-model-management) section.

---

### create_asset_type

See full reference in the [Operating Model Management](#operating-model-management) section.

---

### create_relation_type

See full reference in the [Operating Model Management](#operating-model-management) section.

---

## Operating Model Intelligence

These tools rely on a local operating model cache. Call `refresh_operating_model` once per session (or when the model changes) before using the other tools in this section.

### refresh_operating_model

Crawl a Collibra instance and persist an operating model snapshot to a local cache.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `force` | No | Re-crawl even if a cache already exists (default: false) |
| `max_age_hours` | No | Reuse existing cache if younger than this (default: 24 hours) |

**Returns:** Snapshot counts (asset types, domain types, attribute types, relation types, statuses), snapshot hash, `refreshedAt` timestamp, and whether an existing cache was reused.

---

### get_operating_model_summary

Return a compact, AI-friendly digest of the cached operating model.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |

**Returns:** Top-level asset type families (by child count), attribute-type kind distribution, status names, domain types, and total relation type count. Ideal for cheap context priming at conversation start.

---

### describe_asset_type

Full description of a specific asset type from the cache, including on-demand assignment data fetched from the live instance.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_type_id` | No* | UUID of the asset type (`*` provide this or `name`) |
| `name` | No* | Asset type name — case-insensitive contains match |

**Returns:** Parent/sub types, list of assignable attribute types (id, name, kind, description), assignable relation types (with direction, role/co-role label, and the other asset type), eligible workflow statuses.

---

### describe_domain_type

Describe a domain type from the cache and list asset type families whose names overlap with it.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `domain_type_id` | No* | UUID of the domain type (`*` provide this or `name`) |
| `name` | No* | Domain type name — case-insensitive contains match |

**Returns:** Domain type metadata plus a heuristic list of likely asset types for that domain.

---

### resolve_model_term

Fuzzy-resolve a free-text term against every kind of element in the cached model.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `term` | Yes | Free-text term to resolve (case-insensitive contains match) |
| `categories` | No | Restrict to: `assetType`, `domainType`, `attributeType`, `relationType`, `status`. Default: all. |
| `limit_per_category` | No | Max matches per category (default: 10) |

**Returns:** Ranked candidate matches per category, each with UUID, name, and match score.

---

### plan_asset_creation

Produce a portable, executable plan for creating an asset that conforms to the instance's operating model. Makes no API calls when reading from cache.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_name` | Yes | Proposed asset name |
| `asset_type_id` | No* | UUID of the asset type (`*` provide this or `asset_type_name`) |
| `asset_type_name` | No* | Asset type name (case-insensitive contains match) |
| `domain_id` | No* | UUID of the target domain (`*` provide this or `domain_name`) |
| `domain_name` | No* | Domain name (case-insensitive contains match) |
| `domain_type_id` | No | Domain type UUID hint when domain is not yet chosen |
| `preferred_status_name` | No | Preferred initial status name (e.g. `"Candidate"`) |

**Returns:** Resolved asset type UUID, domain UUID, assignable attribute types, recommended status, and a `nextAction` pointing at `prepare_create_asset` / `create_asset` with all resolved IDs.

---

### find_traversal_path

Find the shortest sequence of relation types connecting two asset types in the cached model.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `source_asset_type_id` | No* | UUID of the source asset type (`*` provide ID or name) |
| `source_asset_type_name` | No* | Source asset type name (case-insensitive contains match) |
| `target_asset_type_id` | No* | UUID of the target asset type |
| `target_asset_type_name` | No* | Target asset type name |
| `max_depth` | No | Maximum path length to consider (default: 5) |
| `max_paths` | No | Maximum number of paths to return (default: 3) |

**Returns:** Up to `max_paths` shortest paths. Each path is an ordered list of steps: `fromType`, `toType`, `relationTypeId`, `role`, `direction` (OUTGOING/INCOMING).

---

### validate_against_model

Pre-flight a proposed write against the cached model and return violations before any API call.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `proposal_type` | Yes | `asset`, `relation`, or `attribute` |
| `asset_type_id` | No | For `asset`: UUID to validate |
| `status_id` | No | For `asset`: status UUID to validate |
| `attribute_type_ids` | No | For `asset`: array of attribute type UUIDs to validate |
| `relation_type_id` | No | For `relation`: UUID to validate |
| `source_asset_type_id` | No | For `relation`: source asset type UUID |
| `target_asset_type_id` | No | For `relation`: target asset type UUID |
| `attribute_type_id` | No | For `attribute`: UUID to validate |

**Returns:** `valid: true/false`, list of violations (if any) with descriptions.

---

### plan_write_operation

Pure-logic decision helper — returns the recommended write tool and rationale. Makes no API calls.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `kind` | Yes | One of: `create_asset`, `create_relation`, `create_community`, `create_domain`, `update_attribute`, `update_description`, `add_business_term`, `delete_asset`, `delete_relation`, `multi_op_one_asset` |
| `items_count` | Yes | Number of items the operation involves |
| `same_target_type` | No | For `update_attribute`: are all updates targeting the same `attribute_type_id`? (default: true) |
| `affects_single_asset` | No | For `multi_op_one_asset`: confirm all ops target the same asset UUID (default: false) |

**Returns:** Recommended tool name plus rationale (why single vs. bulk vs. `edit_asset` is preferred for that combination).

---

## Bulk Operations

All bulk tools use the two-step **preview/confirm** pattern: call with `confirm=false` (default) to preview, then repeat the call with `confirm=true` and `preview_token` set to the preview's `previewToken`.

> **Write operation** — all bulk tools are hidden when `"readOnly": true`.

### bulk_create_assets

Create multiple Collibra assets in a single `POST /rest/2.0/assets/bulk` call with an optional `POST /rest/2.0/attributes/bulk` pass for attributes. Far more efficient than calling `create_asset` N times.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `assets` | Yes | Array of assets to create. Each entry: `name` (req); `asset_type_id` or `asset_type` (name or public ID); `domain_id` or `domain` (exact name); optional `display_name`; optional `status_id` or `status` (name); `attributes` (map of attribute name or type UUID → value). An unresolved name creates nothing and lists the candidates. |
| `confirm` | No | `true` to apply, `false` to preview (default). Preview detects existing `(domain_id, name)` pairs. |
| `skip_existing` | No | Skip assets whose `(domain_id, name)` already exists in confirm mode (default: true) |

---

### bulk_create_relations

Create multiple typed relations in a single `POST /rest/2.0/relations/bulk` call. Idempotent — existing `(source, target, type)` triples are detected in preview and skipped on apply.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `relations` | Yes | Array of relations to create. Each entry: `source_asset_id` (req), `target_asset_id` (req), and `relation_type_id` or `relation_role` (the role read from source to target) |
| `confirm` | No | `true` to apply, `false` to preview (default). Preview classifies each as NEW or EXISTING. |

---

### bulk_delete_assets

Permanently delete multiple assets in a single `DELETE /rest/2.0/assets/bulk` call.

> **DESTRUCTIVE** — all attributes, relations, attachments, and comments for each asset are removed. Cannot be undone.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_ids` | Yes | Array of asset UUIDs to delete |
| `confirm` | No | `true` to delete, `false` to preview (default). Preview shows name, type, domain, and URL for each asset. |

---

### bulk_delete_relations

Permanently delete multiple relations in a single `DELETE /rest/2.0/relations/bulk` call.

> **DESTRUCTIVE** — relations are removed permanently; linked assets are untouched.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `relation_ids` | Yes | Array of relation UUIDs to delete |
| `confirm` | No | `true` to delete, `false` to preview (default). Preview shows source asset, target asset, and relation type for each. |

---

### edit_asset

Apply a list of typed edits to a single asset in one tool call. Attribute changes are batched via `/attributes/bulk`; relation changes are batched via `/relations/bulk`.

> **Write operation** — hidden when `"readOnly": true`.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_id` | Yes | UUID of the asset to edit |
| `operations` | Yes | Ordered list of edit operations (see below) |
| `confirm` | No | `true` to apply, `false` to preview (default). Preview shows current vs. proposed value for each op. |

**Operation types:**

| `op` | Required extra fields | Description |
|------|-----------------------|-------------|
| `update_attribute` | `attribute_type_id` or `attribute_name`, `value` | PATCH existing attribute; POST if not present |
| `add_attribute` | `attribute_type_id` or `attribute_name`, `value` | Always POST a new attribute value |
| `remove_attribute` | `attribute_type_id` or `attribute_name` | DELETE all attribute values for that type on this asset |
| `update_property` | `property` (`name`/`displayName`/`statusId`/`domainId`), `value` | PATCH the asset's top-level property. For `statusId` the value may be a status UUID or name. `domainId` moves the asset to another domain; the value may be a domain UUID or exact name. |
| `add_relation` | `target_asset_id`, `relation_type_id` or `relation_role` | Create a typed relation from this asset (idempotent) |
| `remove_relation` | `target_asset_id`, `relation_type_id` or `relation_role` | Delete a typed relation |
| `add_tag` | `tag` | Append a free-text tag without replacing existing tags (idempotent) |
| `set_responsibility` | `role`, `owner` | Assign a user (username, email address, full name or UUID) or group (name or UUID) to a resource role such as Steward or Owner (idempotent) |
| `remove_responsibility` | `role`, `owner` | Unassign a directly-assigned responsibility (inherited ones are not affected) |

---

## Common Workflows

### Data Discovery
```
get_communities → get_domains → search_assets_by_name → get_asset_by_id
```

### Understand a Table's Business Meaning
```
search_assets_by_name (find the table) → get_table_semantics
```

### Find Where a Business Term Lives in Data
```
search_assets_by_name (find the term) → get_business_term_data
```

### Trace Data Lineage
```
search_lineage_entities (find entity ID) → get_lineage_upstream / get_lineage_downstream
```

### Governance Audit
```
get_asset_by_id (includes responsibilities) or get_asset_responsibilities (with include_inherited=true)
```

### AI Use Case — Find and Read Assessments
```
search_assets_by_name (find the AI Use Case) → list_assessments (asset_id=<uuid>) → get_assessment (read Q&A)
```

### AI Use Case — Create, Fill Out and Submit an Assessment
```
list_assessment_templates (find template) → create_assessment (template_id, asset_id, assessment_review_domain_id)
  → get_assessment_questionnaire (question ids, answer types, known choices)
  → edit_assessment (set_answer ops, preview → confirm) → edit_assessment (set_status SUBMITTED)
```

### Bulk Attribute Update
```
get_attribute_types (find type ID) → bulk_update_asset_attributes (preview) → bulk_update_asset_attributes (confirm)
```

### Operating Model — Prime Context Before Writing
```
refresh_operating_model → get_operating_model_summary → describe_asset_type (or resolve_model_term)
```

### Discover How Two Asset Types Relate
```
refresh_operating_model → find_traversal_path (source_asset_type_name, target_asset_type_name)
```

### Plan and Validate an Asset Before Creating It
```
refresh_operating_model → plan_asset_creation → validate_against_model → prepare_create_asset → create_asset
```

### Bulk-Create Assets from a List
```
plan_write_operation (kind=create_asset, items_count=N) → bulk_create_assets (confirm=false) → bulk_create_assets (confirm=true, preview_token)
```

### Multi-Op Edit on a Single Asset
```
plan_write_operation (kind=multi_op_one_asset) → edit_asset (confirm=false preview) → edit_asset (confirm=true, preview_token)
```

---

## Catalog Metadata Search

### search_catalog_columns

Find catalog Column assets by metadata keyword search can't filter on. All supplied filters are AND-combined into one Knowledge Graph GraphQL query. Requires the Knowledge Graph GraphQL API to be enabled.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `description_contains` | No | Description attribute contains this text |
| `data_type_contains` | No | Data Type attribute contains this text (e.g. `VARCHAR`) |
| `steward_name_contains` | No | Has a Data Steward whose full name contains this text |
| `related_to_name` | No | Related (either direction) to an asset whose name contains this text |
| `related_to_types` | No | Type names the related asset may have (default: Business Term, Business Rule, Data Element, Data Attribute) |
| `domain_id` | No | Restrict to a domain UUID |
| `asset_type_public_id` | No | Asset type public ID to search (default: `Column`) |
| `limit` / `offset` | No | Pagination (default 50 / 0) |

At least one of the four content filters is required. String matching is case-sensitive `contains`.

---

## Assessments — Typed Editing

### edit_assessment *(write)*

Edit a conducted assessment via typed operations applied as a **single atomic PATCH** (all-or-nothing). Prefer this over the deprecated `update_assessment`. Only the edited questions are sent; Collibra merges them, so unedited questions keep their answers.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `assessment_id` | No* | UUID of the assessment (*or `assessment_name`) |
| `assessment_name` | No* | Exact assessment name (ambiguity returns candidates) |
| `operations` | Yes | Ordered list of typed ops (below) |
| `confirm` | No | `false` (default) = preview; `true` = apply |

**Operations:**
- `set_answer` — `question_id` plus one of:
  - `value` — TEXT / HTML / EXPRESSION (string), NUMBER, BOOLEAN, DATE (`yyyy-MM-dd`)
  - `items` — ITEMS: choice labels or ids, matched against the known choices; `{id, value}` for a choice nobody has picked yet; `{id: "other", value: "<text>"}` for a free-text Other
  - `assets` — ASSETS: asset UUIDs or exact names
  - `users_or_groups` — USERORGROUPS: `{type: USER, id: UUID / username / email / full name}` or `{type: GROUP, id: UUID / name}`
  - `attachments` — ATTACHMENTS: attachment UUIDs or file names already uploaded to the assessment

  Optional `comments` (alone, it keeps the current answer). The answer type is taken from the current answer, else learned from other assessments of the template version, else from the field used (`items`, `assets`, …, boolean or number `value`); otherwise pass `answer_type` (free text is usually `HTML`).
- `clear_answer` — `question_id`. TEXT/HTML/EXPRESSION clear to empty and list types are removed; BOOLEAN, NUMBER and DATE answers cannot be cleared.
- `set_status` — `value`: DRAFT, SUBMITTED, or OBSOLETE. Collibra only moves forward (DRAFT → SUBMITTED → OBSOLETE). Submitting needs an Assessment Review domain — without one Collibra fails with HTTP 500 — so the preview warns and suggests the domain other assessments of the template use, and lists unanswered questions.
- `set_name` — `value`: the new name
- `set_owner` — `owner_id`: the new owner (UUID, username, email address or full name)
- `set_assignees` — `assignees`: full replacement list of `{type: USER|GROUP, id}`; a USER `id` may be a UUID, username, email address or full name, a GROUP `id` must be a UUID
- `set_visibility` — `visible`: boolean
- `set_review_domain` — `domain_id`: UUID of the domain where the Assessment Review asset is created on submit

Unknown question ids and unknown choices are refused before anything is sent (Collibra would silently ignore the first and store the second as "other"). After applying, any answer Collibra stored differently from what was sent is reported in `warnings`. The preview's `undo` says what `undo_write` can reverse: answers, comments, name, owner, assignees and visibility — not status or review domain changes.

The AI Foundry project question (`project_id` on the "Data and AI Models" template) is refused: Collibra fails any answer to it with HTTP 500 and the assessment can no longer be read, which also breaks every assessment list that includes it. Answer it in the Collibra UI. When any other PATCH fails with a server error, the tool re-reads the assessment and reports if it has become unreadable, so it can be deleted and recreated.

---

## Workflows

Collibra has two kinds of workflow definition, reported as `trigger`:
- **`user`**: started on request, with `start_workflow_instance`.
- **`event`**: started by Collibra when one of the definition's `startEvents` happens (e.g. `ASSET_STATUS_CHANGED`). To trigger one, make the change with the matching write tool. Write-tool previews list the event workflows a change will start under `workflowsTriggered`.

The `collibra/workflows` skill walks through both.

### find_workflow_definitions

List deployed workflow definitions (approval, review, onboarding processes). Each row has `trigger`, `startEvents`, `scope` (ASSET, DOMAIN, COMMUNITY, USER or GLOBAL), `enabled`, `startLabel`, `formRequired` and `exclusivity`; empty fields are omitted.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | No | Filter by name (partial match) |
| `trigger` | No | `user`, `event` or `any` (default) |
| `start_event` | No | Only definitions that start on this event |
| `enabled` | No | Filter by enabled state |
| `business_item_id` | No | Only definitions that apply to this asset/domain/community |
| `business_item_type` | No | `ASSET` (default), `DOMAIN`, or `COMMUNITY` |
| `limit` / `offset` | No | Pagination (default 100 / 0). `trigger` and `start_event` filter within the page. |

### find_workflow_tasks

List open workflow tasks (the human to-do items generated by running workflows).

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `title` | No | Filter by task title |
| `business_item_id` | No | UUID of the related asset/domain/community |
| `user_id` | No | Tasks assigned to / claimable by this user (UUID, username, email address or full name) |
| `limit` / `offset` | No | Pagination (default 100 / 0) |

### find_workflow_instances

Find running or finished workflow instances, e.g. after `start_workflow_instance` or after a write that fires an event workflow. Each row has `ended`, `inError`/`errorMessage` (when in error), `createdAssetId`, and `openTasks` (id, title, owner, candidate users).

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `workflow_instance_id` | No | Instance ID (or part of it) |
| `workflow_definition_id` | No | UUID of the definition |
| `workflow_definition_name` | No | Definition name (partial match) |
| `business_item_id` | No | UUID of the item the workflow runs on |
| `business_item_name` | No | Display name of the item |
| `parent_workflow_instance_id` | No | Returns the sub-process instances of this instance |
| `limit` / `offset` | No | Pagination (default 50 / 0) |

### start_workflow_instance *(write)*

Start a user-triggered workflow against one or more business items, or globally. **The preview reports a `status`:**
- `ready`: the workflow can be started.
- `blocked`: `blockers` lists why. Possible reasons: the definition is disabled, it isn't assigned to some of the items, or required start-form fields are missing (listed in `missingRequiredFields`).
- `event_triggered`: the definition starts on events. `eventTrigger.howToTrigger` names the write tool that causes each event. A `confirm=true` call is refused unless `allow_event_triggered=true`.

`confirm=true`, sent with the preview's `previewToken` as `preview_token`, runs the same checks and starts nothing if any fail. Starting a workflow can create tasks and send notifications to real users.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `workflow_definition_id` | No* | UUID of the definition (*or `workflow_definition_name`) |
| `workflow_definition_name` | No* | Exact definition name |
| `business_item_ids` | No | UUIDs of the target resources (omit for global workflows) |
| `business_item_type` | No | `ASSET` (default), `DOMAIN`, `COMMUNITY`, `USER`, or `GLOBAL` |
| `form_properties` | No | Start-form values keyed by form property ID |
| `send_notification` | No | Default: true |
| `allow_event_triggered` | No | Allow a manual start of an event-triggered definition (default: false) |
| `confirm` | No | `false` (default) = preview; `true` = start |

### complete_workflow_task *(write)*

Complete an open workflow task (e.g. approve/reject a review step). The preview surfaces the task-form fields.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `task_id` | Yes | UUID of the task (from find_workflow_tasks) |
| `form_properties` | No | Task-form values keyed by form property ID |
| `confirm` | No | `false` (default) = preview; `true` = complete |

---

## Collaboration & Audit

### find_comments

Find comments on assets/domains/communities.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `base_resource_id` | No | UUID of the commented resource |
| `user_id` | No | Author (UUID, username, email address or full name) |
| `parent_id` | No | Comment UUID — returns its replies |
| `root_only` | No | Only root comments |
| `resolved` | No | Filter by resolved state |
| `sort_order` | No | `ASC` / `DESC` (default DESC on creation date) |
| `limit` / `offset` | No | Pagination (default 100 / 0) |

### add_comment *(write)*

Add a comment to a resource, or reply to a comment. Markdown is auto-converted to HTML.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `content` | Yes | Comment text (Markdown or HTML) |
| `resource_id` | No* | UUID of the resource (new root comment) |
| `resource_type` | No | `Asset` (default), `Domain`, `Community` |
| `parent_id` | No* | Comment UUID to reply to |

### get_activities

The audit trail: who changed what and when.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `context_id` | No | UUID of the resource whose activities to fetch |
| `performed_by_user_id` | No | Acting user (UUID, username, email address or full name) |
| `categories` | No | e.g. `ATTRIBUTE`, `RELATION`, `STATUS`, `WORKFLOW`, `RESPONSIBILITY`, `TAGS` |
| `resource_discriminators` | No | e.g. `Asset`, `Domain`, `Community` |
| `start_date` / `end_date` | No | ISO 8601 date range |
| `limit` / `offset` | No | Pagination (default 100 / 0) |

### find_ratings

User ratings (1–5 stars + review text) on assets, with a computed average when filtered to one asset.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_id` | No | Asset UUID |
| `user_id` | No | Author (UUID, username, email address or full name) |
| `limit` / `offset` | No | Pagination (default 100 / 0) |

### get_asset_view_stats

Navigation statistics: most-viewed assets (all users) or recently-viewed (service account).

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `mode` | No | `most_viewed` (default) or `recently_viewed` |
| `limit` / `offset` | No | Pagination (default 25 / 0) |

---

## Usage Analytics

Time-bounded usage and adoption data, matching Collibra's **Usage Analytics** app (`/apps/usage-analytics/usage` and `/users`). These tools call the **undocumented** internal APIs `/rest/usageAnalyticsUsage/v1` and `/rest/usageAnalyticsUsers/v1`, so they may change between Collibra releases. They require:

- Usage Analytics enabled on the instance.
- A user with Insights / Usage Analytics view permission.
- **Session authentication.** These APIs reject Basic auth (403). The client logs in automatically via `POST /rest/2.0/auth/sessions` and sends the session cookie and `X-CSRF-TOKEN`.

Every response includes `period`, `filters` (resolved values) and `lastRefreshed` (when Collibra last aggregated the analytics data).

**Common parameters** (all three tools):

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `start_date` / `end_date` | No | `YYYY-MM-DD`, inclusive. Default: the 30 days ending yesterday |
| `granularity` | No | `Day` (default), `Week`, `Month` or `Quarter`. `get_user_usage` `usage_rate` does not support `Day` and uses `Week` instead |
| `exclude_admin` / `exclude_disabled_users` | No | Default false |
| `user_groups` / `user_roles` | No | Arrays of names or IDs. Names are matched case-insensitively |
| `license_types` | No | Array of license types (e.g. `Creator`) |
| `organizations` / `asset_types` | No | Arrays of community/domain or asset type names or IDs. Content and asset tools only |

### get_content_usage

Visits to assets, domains, communities, dashboards and diagrams.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `view` | No | `summary` (default): visits per type plus a previous-period comparison. `trend`: visits per bucket per type. `top`: most visited items. `filters`: valid filter values |
| `visit_type` | No | For `top`: `Asset` (default), `Domain`, `Community`, `Dashboard` or `Diagram` |
| `limit` | No | For `top` (default 10, max 100) |
| `compare_previous_period` | No | For `summary` (default true) |
| `enrich` | No | For `top` with `Asset`: add asset type, domain and community (default true) |

### get_user_usage

User adoption metrics.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `view` | No | `summary` (default): Active/Inactive/New counts plus a previous-period comparison. `top`: most active users. `usage_rate`: High/Medium/Low per bucket. `retention`: Acquired/Retained/Returning per bucket. `license_types`: users per license type per bucket |
| `user_type` | No | For `license_types`: `Active` (default), `Inactive` or `New` |
| `limit` | No | For `top` (default 10, max 100) |
| `compare_previous_period` | No | For `summary` (default true) |

### get_asset_usage

Usage for a single asset:
- All-time totals: visits, unique visitors and first visit date.
- Visit trend over the date range.
- Top visitors, with names resolved.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `asset_id` | One of | Asset UUID |
| `asset_name` | One of | Exact asset name. If several assets match, the error lists the candidates |
| `visitor_limit` | No | Top visitors (default 10, max 100) |

**Example:** the top 5 assets visited by Consumers in Q3, by week:
```
get_content_usage(instance_name="Production", view="top", visit_type="Asset", limit=5,
                  start_date="2026-07-01", end_date="2026-09-30", granularity="Week",
                  user_groups=["Consumers"])
```

---

## Tags, Mappings, Users & Complex Relations

### find_tags

List tags, optionally with the assets carrying each tag.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | No | Filter by tag name |
| `include_assets` | No | Also fetch assets per tag (default false) |
| `assets_per_tag` | No | Cap per tag (default 25) |
| `limit` / `offset` | No | Pagination (default 100 / 0) |

### find_mappings

Find external-system mappings: links between an external entity ID and a Collibra resource. Filter by `external_system_id`, `external_entity_id` or `mapped_resource_id`.

### add_mapping *(write)*

Add an external-system mapping. Idempotent by (system, entity) pair.

Key parameters: `external_system_id`, `external_entity_id`, `mapped_resource_id` (+ optional `description`, `external_entity_url`).

### remove_mapping *(write)*

Remove a mapping (preview → confirm). Accepts a mapping UUID or the (system, entity) pair.

### find_users

Search users by name fragment (username/first/last/email), or list the members of a group. Tools that take a user already accept a username, email address or full name, so this is for when you only have part of a name.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `name` | No | Name fragment |
| `name_search_fields` | No | `USERNAME`, `FIRSTNAME`, `LASTNAME`, `EMAIL` |
| `group_id` | No | Only members of this user group |
| `only_enabled` | No | Only active users |
| `limit` / `offset` | No | Pagination (default 50 / 0) |

### find_complex_relations

Multi-leg relations connecting 3+ assets (legs with role/co-role + attributes).

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `asset_id` | No | Only complex relations involving this asset |
| `type_public_ids` | No | Complex relation type public IDs |
| `limit` / `offset` | No | Pagination (default 100 / 0) |

---

## User Administration

Manage users, groups, roles and responsibilities through Core REST with Basic or session auth. OAuth and Collibra AI are not needed, so this works on CPSH and Collibra for Government. Wherever a tool takes a user, it accepts a username, email address, full name or UUID. Groups, roles, communities and domains are accepted by name or UUID, and assets by UUID.

Users, groups and roles are **never deleted**: users and roles are disabled instead. Every write tool previews with `confirm=false`, then applies with `confirm=true` plus the preview's `previewToken`. When auditing is on, an applied change can be reverted with `undo_write` using the `undo.seq` in the result.

Built-in guards on every write:
- System groups (Everyone) and system roles (Sysadmin) are refused.
- The service account cannot disable or offboard itself.
- The service account cannot lose its own administration rights (by role change, responsibility removal or group removal).
- The preview warns when the account lacks `USER_ADMINISTRATION` / `SYSTEM_ADMINISTRATION`.

### get_user_access

Everything one user can do: profile (enabled, activated, source), groups, global roles with the permissions they grant (direct or via a group), resource responsibilities (direct or via a group, with resource names) and the effective license type (`CONSUMER`, `AUTHOR`, `CREATOR`, … depending on the pricebook). Disabled users are found too.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `user` | Yes | Username, email, full name or UUID |
| `include_resource_responsibilities` | No | List community/domain/asset responsibilities (default true) |
| `responsibility_limit` | No | Max listed (default 100); totals are always reported |

### find_user_groups

Groups by name fragment or by member (`user`), optionally with members (`include_members`, `member_limit`) and the Everyone group (`include_everyone`). `limit` / `offset` paginate.

### find_roles

Roles by `name` fragment, `type` (`ALL` / `GLOBAL` / `RESOURCE`), a `permission` the role grants (e.g. `USER_ADMINISTRATION`), or `holder` (user or group, including roles held through groups). Each role reports `permissionCount` and `grantsAdministration`; `include_permissions=true` lists the permissions. `list_known_permissions=true` returns the permission names this server knows (from the Core REST schema).

### find_responsibilities

Who holds which role where. Filters: `owner` (+ `owner_type`; for a user, their groups' responsibilities are included and marked `viaGroup` unless `include_group_responsibilities=false`), `role`, `resource_type` (`GLOBAL`, `COMMUNITY`, `DOMAIN`, `ASSET`) + `resource`. `include_inherited` defaults to true when a resource is given.

### access_review

Read-only instance review. `checks` (default all):

| Check | Finds |
|-------|-------|
| `administrators` | Users with `SYSTEM_ADMINISTRATION` or `USER_ADMINISTRATION` through a global role, directly or via a group |
| `disabled_with_responsibilities` | Disabled accounts that still own responsibilities |
| `pending_activation` | Enabled accounts never activated |
| `empty_groups` | Groups without members, with how many responsibilities they still hold |
| `unused_roles` | Non-system roles nobody holds |
| `license_summary` | Counts per license type (`CONSUMER`, `AUTHOR`, `CREATOR`, … depending on the pricebook) over enabled users, and every user above `CONSUMER`. This makes one call per user, capped by `max_users` (default 300). |

Per-user last-login dates are not available through Core REST. For active and inactive counts, use `get_user_usage`.

### manage_users *(write)*

| Action | Parameters |
|--------|------------|
| `create` | `new_users`: 1–100 × `{user_name, email, first_name?, last_name?, title?, department?, language?, groups?}`. Existing usernames or emails, including disabled accounts, are refused. New internal users have no password; they set one through Collibra's activation / password-reset email. Undo disables the created users. |
| `update` | `user` + `changes` (same profile fields). Only differing fields are sent. Undo restores the previous values. |
| `enable` / `disable` | `users` (list). Disabling warns when the user still holds responsibilities. |

### manage_user_groups *(write)*

| Action | Parameters |
|--------|------------|
| `create` | `names`. Existing groups are skipped. Creating a group cannot be undone, because groups are never deleted. |
| `rename` | `group` + `new_name` |
| `add_members` / `remove_members` | `group` + `users`. Users already in or out are skipped. |
| `set_user_groups` | `user` + `groups`: the exact memberships, shown as added/removed in the preview |

### manage_roles *(write)*

| Action | Parameters |
|--------|------------|
| `create` | `name`, `scope` (`GLOBAL` / `RESOURCE`), `permissions`, `description?`. Undo disables the role. |
| `update` | `role` + `new_name?`, `description?`, `permissions?`. `permissions` replaces the whole set. |
| `add_permissions` / `remove_permissions` | `role` + `permissions`. The rest of the set is kept. |
| `enable` / `disable` | `role` |

Permission names are normalized (`"asset add"` → `ASSET_ADD`). Unknown names produce a warning, and Collibra rejects names it does not have. The preview says how many responsibilities use the role, because a permission change applies to all of them at once.

### manage_responsibilities *(write)*

`action` `assign` or `remove`, with `assignments`: `[{role, owner, owner_type?, resource_type, resource?}]`. For `remove`, you can give `responsibility_ids` instead.
- A global role must be assigned `GLOBAL`, and a resource role on a community, domain or asset.
- Existing assignments are skipped.
- Bulk endpoints are used (500 per call).
- The preview shows the current license of affected users, and the result lists any license changes.

### user_lifecycle *(write)*

| Action | What it does |
|--------|--------------|
| `onboard` | Create `new_user` (or take an existing `user`), add `groups`, `global_roles` and `responsibilities` (`[{role, resource_type, resource}]`) in one plan |
| `clone_access` | Give `target_user` the groups, global roles and resource responsibilities `source_user` holds directly. `include` limits what is copied. |
| `offboard` | Hand the user's resource responsibilities to `transfer_to` (user or group) first, then remove them and the global roles (`remove_global_roles`), remove all group memberships (`remove_from_groups`) and disable (`disable`). Without `transfer_to`, resource responsibilities stay unless `remove_resource_responsibilities=true`. |

If the hand-over fails, the user's resource responsibilities are not removed. `undo_write` reverses the applied plan in reverse order.

---

## Output Module

### export_output_module

Run an Output Module TableViewConfig/ViewConfig JSON query and return the results inline — Collibra's report-style query engine (one call joins assets with attributes, relations, domain, status).

| Parameter | Required | Description |
|-----------|----------|-------------|
| `instance_name` | Yes | Collibra instance name |
| `view_config` | Yes | Object with a top-level `TableViewConfig` or `ViewConfig` key |
| `validate` | No | Server-side syntax validation before executing (default false) |

---

## Skills

### list_collibra_skills

List the available workflow guides (no Collibra connection needed). Embedded skills: `collibra/operating-model`, `collibra/cross-instance-migration`, `collibra/assessments`, `collibra/discovery-lineage`, `collibra/workflows`. Add your own via the `skillsDir` config key or `COLLIBRA_MCP_SKILLS_DIR` (layout: `<dir>/<namespace>/<name>/SKILL.md`); same-name external skills replace embedded ones.

### load_collibra_skill

Load a skill guide by `namespace` + `name` (optional `reference` file). Read it fully before attempting the corresponding workflow.

---

## Context Specifications (Semantic Blueprint)

### list_context_specifications

List Context Specifications — definitions of how to extract governed metadata starting from an asset, shaped for a target system (Snowflake, Databricks, or custom AI-agent shapes). Filter by `asset_id` or `asset_type_public_id`. Requires the Semantic Blueprint capability.

### get_context_specification

Retrieve one Context Specification by UUID, including its full `mappingYaml`.

**Related:** `get_asset_by_id` accepts `context_specification_id` to generate the asset's structured YAML context (`POST /rest/contextEngine/v1/contexts/generate`), and `include_breadcrumb` to return the community/domain path.

---

## Audit Trail & Undo

Available when auditing is enabled (`"audit": {"enabled": true}` in config.json, or `complianceMode`). Entries live in a local hash-chained JSONL file (default `<config dir>/logs/audit.jsonl`), not in Collibra.

### get_audit_log

Read this server's own audit trail. Newest first. Each entry records the tool, the instance, the Collibra user, the arguments (secrets masked), preview vs. apply, the outcome and the duration.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `limit` | No | Max entries (default 20, max 500) |
| `tool` | No | Only entries for this tool |
| `instance_name` | No | Only entries for this instance |
| `writes_only` | No | Only applied writes and undos |
| `seq` | No | Return one entry, including its full pre-write snapshot |
| `verify` | No | Also verify the hash chain (detects edited, deleted or reordered lines) |

### undo_write *(write)*

Revert an earlier applied write by its audit `seq`. It restores asset name, display name, status and attribute values from the pre-write snapshot for these tools:
- `update_asset_description`
- `update_asset_attribute`
- `bulk_update_asset_descriptions`
- `bulk_update_asset_attributes`
- `edit_asset`

It also deletes assets created by `create_asset`, `add_business_term` and `bulk_create_assets`, and reverses user administration changes from `manage_users`, `manage_user_groups`, `manage_roles`, `manage_responsibilities` and `user_lifecycle` by replaying the inverse REST calls recorded with the write. Created users and roles are disabled, not deleted. If one recorded call fails, the later ones are skipped and reported, so an offboard hand-over is never removed before the original owner is back.

`edit_assessment` answer, comment, name, owner, assignee and visibility changes are reverted the same way (a PATCH restoring the previous values; a newly answered question is cleared again, except BOOLEAN, NUMBER and DATE answers, which Collibra cannot clear).

Not reverted: relations, tags, `edit_asset` responsibilities, deletions, workflows, assessment creation, status changes, review domains and attachment uploads, group creation and operating-model changes. The restore is diffed against the current state, so later edits to the same attributes are overwritten. Two-step: `confirm=false` (default) previews the exact actions; `confirm=true` with the preview's `previewToken` as `preview_token` applies them. An entry can only be undone once.

| Parameter | Required | Description |
|-----------|----------|-------------|
| `seq` | Yes | Audit entry to revert |
| `confirm` | No | `true` to apply (default: preview) |

---

## Transports & Server Options

- **stdio** (default) — standard MCP stdio transport.
- **Streamable HTTP** — start with `--http[=port]`, `COLLIBRA_MCP_HTTP_PORT`, or `"http": {"enabled": true, "port": 3399}` in config.json. Stateless (one server per request), binds to `127.0.0.1` by default and uses the server-configured credentials. To share one server across users (per-caller credentials via `"auth": "passthrough"`, bearer token, TLS), see [DEPLOYMENT.md](DEPLOYMENT.md).
- **`validateOutput: true`** — warn-only ajv validation of every tool's `structuredContent` against its `outputSchema` (logged to stderr).
- **Markdown→HTML** — write tools (`create_asset`, `bulk_create_assets`, `add_business_term`, `edit_asset`, `add_comment`) automatically convert Markdown values targeting RICH_TEXT attributes into HTML.
