# Collibra MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server for Collibra. Connect any MCP-compatible AI assistant (Claude Desktop, VS Code Copilot, etc.) to one or more Collibra instances to search, explore, and update your data catalog through natural language.

## Features

- **Not just Collibra — a true multi-API federation layer.** A single MCP server can integrate *many* APIs, not only Collibra ones. It ships with the public [Star Wars API](https://www.swapi.tech) built in as a live proof point, so `search_subject` can answer a question from **every configured Collibra instance _and_ an external public API in one call**. Add your own REST APIs the same way. ([details below](#not-just-collibra-multi-api-federation))
- **97 advertised tools** (plus 3 chip-compatible aliases, and 18 legacy names kept callable — see [Consolidated tools](docs/TOOLS_REFERENCE.md#consolidated-tools-and-legacy-names)) covering discovery, governance, semantic traversal, lineage, asset creation, operating model management, operating model intelligence, API catalog traversal, data classification, data contracts, assessments, workflows, comments, activities, ratings, usage analytics, tags, mappings, Output Module exports, context specifications, skills, bulk operations, write operations, multi-source federation (including the opt-in public Star Wars API), and a tamper-evident audit trail with undo
- **Multi-instance** support — connect to production, dev, and UAT simultaneously
- **REST + GraphQL** — uses whichever Collibra API is best for each operation
- **Full user name resolution** — responsibilities show real names and emails, not UUIDs
- **Inherited responsibilities** — see who is responsible at asset, domain, and community levels
- **Semantic traversal** — trace Table → Column → Data Attribute → Business Term and back, or start from a Column or Measure directly
- **Technical lineage** — upstream/downstream data flow analysis with transformation SQL/script retrieval
- **Asset & term creation** — `bulk_create_assets` creates one or many assets of any type, naming type, domain, status and attributes by name or UUID; `prepare_create_asset` optionally shows what a type requires in a domain
- **Operating model intelligence** — cache the full operating model once (`refresh_operating_model`), then use `describe_asset_type`, `find_traversal_path`, and `validate_against_model` for customer-agnostic guidance without extra API calls; `prepare_create_asset` plans creates live from the applicable assignment
- **Bulk operations** — `bulk_create_assets`, `bulk_create_relations`, `bulk_delete_assets`, `bulk_delete_relations` replace N singleton calls with 1–2 API round trips; all with preview/confirm safety
- **Compound asset editing** — `edit_asset` applies a list of typed ops (attribute updates, property changes, relation add/remove, tag add, responsibility assign/unassign) to a single asset in one tool call
- **Data classification** — search data classes, add/remove classification matches on assets
- **Data contracts** — initialize, list, pull, and push data contract manifests
- **Assessments** — list, retrieve, create, update, and retake assessments; browse templates and attachments (integrates with the Collibra Assessments REST API at `/rest/assessments/v2`)
- **Read-only mode** — set `"readOnly": true` in `config.json` to hide all write tools from the AI entirely; safe by default. Individual instances can also be read-only, so Production stays protected while Sandbox is writable
- **Names instead of UUIDs** — write tools accept asset types, domains, statuses, attributes and relation roles by name, and users by username, email address or full name; an unknown or ambiguous name is refused with the candidates
- **Feature detection** — each instance is checked for technical lineage, Semantic Blueprint, assessments, data contracts, classification and GraphQL; a tool that cannot work there is refused with the reason
- **Per-user identity without OAuth** — over HTTP, each caller's own Collibra username and password can be used for their calls and recorded in the audit log (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md))
- **Resilient transport** — request timeouts, retries for throttled reads, proxy support and cancellation of Collibra requests when the client cancels a tool call
- **Claude Desktop extension** — `npm run pack:mcpb` builds a one-click `.mcpb` bundle
- **Per-tool enable/disable** — narrow the exposed surface with `enabledTools` (allowlist) or `disabledTools` (denylist) in `config.json`, or the `COLLIBRA_ENABLED_TOOLS` / `COLLIBRA_DISABLED_TOOLS` environment variables
- **Chip-compatible aliases** — the official Collibra `chip` tool names `list_asset_types`, `search_asset_keyword`, and `get_asset_details` are exposed as additive aliases so prompts built against `chip` work unchanged
- **Two-step safety for writes** — update, delete and bulk tools preview changes first, and applying requires the token that preview returned
- **Clickable URLs** — all responses include direct links to assets, domains, and communities in Collibra
- **AI Use Case assessments** — retrieve assessments linked to any AI Use Case asset by its UUID; read full Q&A content, create new assessments, and submit them
- **Structured tool output** — every tool ships an MCP `outputSchema` and returns `structuredContent` alongside the human-readable text, so structured-aware clients can parse responses directly without re-parsing JSON out of the text block

## Not Just Collibra: Multi-API Federation

> **This server is a federation layer, not a single-API wrapper.** One MCP server can front *multiple* back-end APIs at once — Collibra instances **and** arbitrary external REST APIs — and present them to an AI assistant as one unified tool surface.

To prove the point out of the box, the server integrates the public **[Star Wars API](https://www.swapi.tech)** (no API key required) right alongside your Collibra instances. Ask an assistant about a subject and the server fans the query out to **every source in parallel**, grouping the results by source. A failure in any one source never blocks the others.

```mermaid
flowchart LR
    AI["AI assistant"] -->|search_subject| MCP["Collibra MCP Server<br/>(federation layer)"]
    MCP --> C1["Collibra: Production"]
    MCP --> C2["Collibra: Sandbox"]
    MCP --> SW["Star Wars API<br/>(external, public)"]
    MCP -.->|add your own| EXT["Any REST API"]
```

Two tools showcase the pattern:

| Tool | What it does |
|------|--------------|
| `search_subject` | **Federated search** — fans one query across **all Collibra instances + the Star Wars API** in a single call, grouping hits by source and tagging each `collibra` or `starwars`. Per-source failures are isolated. |
| `search_star_wars` | Searches only the Star Wars API (people, planets, starships, vehicles, species, films). *(legacy — use `search_subject`)* |

The Star Wars source is **opt-in** (set `enabled: true` under the optional `externalSources` block in `config.json`; see [Configuration](#beyond-collibra-external-sources)). The same registration pattern extends to any additional public or internal REST API — Collibra is simply the first, richest integration, not the only one.

## Available Tools

### Multi-Source Federation

| Tool | Description |
|------|-------------|
| `search_subject` | Federated search across **every Collibra instance + the Star Wars API** in one call; results grouped by source, per-source failures isolated |
| `search_star_wars` | Search the public Star Wars API only (people, planets, starships, vehicles, species, films) *(legacy — use `search_subject`)* |

### Discovery & Navigation

| Tool | Description |
|------|-------------|
| `get_instances` | List the Collibra instances configured in `config.json` and whether each is read-only — call this first, every other tool requires an `instance_name`. `include_capabilities=true` adds each instance's version and optional features |
| `get_asset_types` | List asset types (Data Set, Column, Table, etc.), optionally filtered by name, public ID or product |
| `get_asset_statuses` | List all workflow statuses and their UUIDs (Candidate, Accepted, Deprecated, etc.) |
| `get_communities` | List communities with automatic hierarchy building |
| `get_domains` | List domains, optionally filtered by community |
| `get_domain_types` | List all domain types and their UUIDs (Glossary, Physical Data Dictionary, etc.) |
| `get_relation_types` | Discover relationship types (filter by source/target type, role) |
| `get_api_catalog` | Traverse the REST API catalog hierarchy: REST API → Version → Endpoint → Operation |

### Search & Retrieval

| Tool | Description |
|------|-------------|
| `search_assets_by_name` | Advanced POST search with keyword matching and filters (resource type, community, domain, domain type, status, created-by) |
| `query_assets` | GraphQL-based asset query with automatic pagination |
| `get_asset_by_id` | Full asset details via GraphQL: all attributes, relations (cursor-paginated), and responsibilities |

### Relationships & Governance

| Tool | Description |
|------|-------------|
| `get_asset_relations` | All incoming/outgoing relationships via GraphQL with cursor pagination |
| `get_asset_responsibilities` | Responsibility analysis with role/owner grouping and inheritance |
| `get_attribute_types` | Discover attribute types and their IDs (filter by name or kind) |

### Asset Creation

| Tool | Description |
|------|-------------|
| `prepare_create_asset` | Pre-flight check before creating an asset — resolves type/domain, checks for duplicates |
| `create_asset` | Create any Collibra asset — enforces required attributes and gates on duplicate name *(write)* *(legacy — use `bulk_create_assets`)* |

### Business Term Creation

| Tool | Description |
|------|-------------|
| `prepare_add_business_term` | Pre-flight check before adding a business term — resolves domain, checks for duplicates *(legacy — use `prepare_create_asset`)* |
| `add_business_term` | Create a Business Term with optional definition and attributes *(write)* *(legacy — use `bulk_create_assets`)* |

### Operating Model Management

| Tool | Description |
|------|-------------|
| `create_community` | Create or find a community / sub-community — idempotent *(write)* |
| `create_domain` | Create or find a domain inside a community — idempotent *(write)* |
| `create_relation` | Create a typed relationship between two assets, by relation type UUID or role name — idempotent *(write)* |
| `create_asset_type` | Create an asset type in the operating model — idempotent *(write)* |
| `create_relation_type` | Create a relation type in the operating model — idempotent *(write)* |
| `create_attribute_type` | Create an attribute type (characteristic) in the operating model — idempotent *(write)* |
| `assign_attribute_to_asset_type` | Assign an existing attribute type to an asset type — idempotent *(write)* |

### Data Classification

| Tool | Description |
|------|-------------|
| `search_data_class` | Search data classes from the Collibra Classification service |
| `add_data_classification_match` | Associate a data class with an asset *(write)* |
| `search_data_classification_match` | Search classification matches by asset, status, or classification ID |
| `remove_data_classification_match` | Remove a classification match (preview → confirm) *(write)* |

### Data Contracts

| Tool | Description |
|------|-------------|
| `init_data_contract` | Initialize a data contract governing a Data Product Port, with an optional initial manifest — the first step in creating a contract *(write)* *(legacy — use `push_data_contract_manifest` (mode init))* |
| `list_data_contract` | List data contracts with cursor-based pagination |
| `pull_data_contract_manifest` | Download the active manifest for a data contract |
| `push_data_contract_manifest` | Upload a new data contract manifest version *(write)* |

### Semantic Traversal

| Tool | Description |
|------|-------------|
| `get_asset_semantics` | Business meaning of a Table / Column / Business Term / Measure — detects the asset kind and runs the matching traversal |
| `get_table_semantics` | Trace Table → Columns → Data Attributes → Measures *(legacy — use `get_asset_semantics`)* |
| `get_business_term_data` | Trace Business Term → Data Attributes → Columns → Tables *(legacy — use `get_asset_semantics`)* |
| `get_column_semantics` | Trace Column → Data Attributes → Business Terms / Measures *(legacy — use `get_asset_semantics`)* |
| `get_measure_data` | Trace Measure → Data Attributes → Columns → Tables *(legacy — use `get_asset_semantics`)* |

### Technical Lineage

| Tool | Description |
|------|-------------|
| `search_lineage_entities` | Find lineage entities by name, type, or DGC asset UUID |
| `get_lineage_entity` | Get details about a single lineage entity |
| `get_lineage` | Lineage traversal from an entity — `direction` upstream (what feeds it) or downstream (what it feeds) |
| `get_lineage_upstream` | Upstream data flow — what feeds into an entity (filterable by type, paginated) *(legacy — use `get_lineage`)* |
| `get_lineage_downstream` | Downstream data flow — where an entity's data goes (filterable by type, paginated) *(legacy — use `get_lineage`)* |
| `get_lineage_transformation` | Fetch the SQL or script body for a lineage transformation |
| `search_lineage_transformations` | Search lineage transformations by name |

### Assessments

| Tool | Description |
|------|-------------|
| `list_assessments` | List assessments — filter by assetId (e.g. AI Use Case UUID), status, templateId, name, or date range |
| `get_assessment` | Full assessment details: Q&A content, owner, assignees, status, template, dates, and review asset link |
| `get_assessment_questionnaire` | Fill-out view: each question's answer type and known choices (learned from other assessments of the template), current answers, and progress |
| `get_assessment_by_review` | Reverse lookup — find an assessment by its associated Assessment Review asset UUID *(legacy — use `get_assessment`)* |
| `list_assessment_templates` | Browse available templates — filter by name, status, or assetTypeId |
| `get_assessment_template` | Full template details: version, assetType, retakePermission policy, notification settings |
| `list_assessment_attachments` | List file attachments for an assessment (IDs, filenames, upload metadata) |
| `download_assessment_attachment` | Download an attachment (text inline, other files as base64) |
| `upload_assessment_attachment` | Upload an evidence file (base64) for an ATTACHMENTS answer *(write)* |
| `create_assessment` | Start a new assessment linked to an asset, with optional typed initial answers *(write)* |
| `edit_assessment` | Answer questions (every answer type), clear answers, submit, and change owner, assignees or visibility — one atomic, previewed, undoable PATCH *(write)* |
| `update_assessment` | Update status, answers, owner, assignees, or visibility of an assessment *(write)* *(legacy — use `edit_assessment`)* |
| `retake_assessment` | Start a new revision of a submitted assessment *(write)* |

### Operating Model Intelligence

Cache the operating model once and use these tools for customer-agnostic guidance without extra API calls.

| Tool | Description |
|------|-------------|
| `refresh_operating_model` | Crawl + cache asset types, domain types, attribute types, relation types, and statuses |
| `get_operating_model_summary` | Compact digest of the cached model — asset type families, attribute kind distribution, status names |
| `describe_asset_type` | Full description of an asset type: sub-types, assignable attributes, relation types, eligible statuses |
| `describe_domain_type` | Describe a domain type and its overlapping asset type families |
| `resolve_model_term` | Fuzzy-resolve a free-text term against all model elements; returns ranked candidates with UUIDs |
| `plan_asset_creation` | Plan an asset creation: resolves type + domain, lists assignable attributes, emits a `nextAction` *(legacy — use `prepare_create_asset`)* |
| `find_traversal_path` | Find the shortest relation-type path between two asset types in the cached model |
| `validate_against_model` | Pre-flight a proposed write against the cached model; returns violations before any API call |
| `plan_write_operation` | Decision helper — returns the recommended tool (single/bulk/edit_asset) given the kind and count of writes *(legacy — use `the` tool descriptions)* |

### Bulk Operations

| Tool | Description |
|------|-------------|
| `bulk_create_assets` | Create multiple assets in one call — mixed types and domains supported *(write)* |
| `bulk_create_relations` | Create multiple typed relations in one call — idempotent *(write)* |
| `bulk_delete_assets` | Delete multiple assets permanently (preview → confirm) *(write)* |
| `bulk_delete_relations` | Delete multiple relations permanently (preview → confirm) *(write)* |
| `edit_asset` | Apply multiple typed edits to one asset in one call: attribute ops, property changes, relation ops, tag add, responsibility assign/unassign *(write)* |

### User Administration

Works with Basic or session auth (no OAuth or Collibra AI needed). Users, groups and roles are disabled, never deleted. Every write is previewed first and can be reverted with `undo_write`.

| Tool | Description |
|------|-------------|
| `get_user_access` | One user's profile, groups, global roles and permissions, resource responsibilities (direct or via groups) and license type |
| `find_user_groups` | Find groups by name or by member, optionally with their members |
| `find_roles` | Find global/resource roles by name, granted permission or holder; list known permission names |
| `find_responsibilities` | Who holds which role where — by owner (incl. their groups), role or resource |
| `access_review` | Administrators, disabled accounts that still own things, never-activated accounts, empty groups, unused roles, license-type counts |
| `manage_users` | Create (bulk, with groups), update, enable, disable users *(write)* |
| `manage_user_groups` | Create/rename groups, add/remove members, set a user's groups *(write)* |
| `manage_roles` | Create roles, change name/description/permissions, enable/disable *(write)* |
| `manage_responsibilities` | Assign or remove global and resource roles for users and groups, in bulk *(write)* |
| `user_lifecycle` | Onboard (create + groups + roles), clone another user's access, offboard (hand over responsibilities, remove access, disable) *(write)* |

### Catalog Metadata Search

| Tool | Description |
|------|-------------|
| `search_catalog_columns` | Find Column assets by description, data type, steward, or related business asset — filters keyword search can't express (Knowledge Graph GraphQL) |

### Workflows

| Tool | Description |
|------|-------------|
| `find_workflow_definitions` | List deployed workflow definitions — user- or event-triggered, start events, scope, enabled state |
| `find_workflow_tasks` | List open workflow tasks, by title, business item, or assigned/claimable user |
| `find_workflow_instances` | Find running or finished workflow instances, with errors, created assets, and open tasks |
| `start_workflow_instance` | Start a user-triggered workflow on business items or globally; the preview reports blockers and missing form fields *(write)* |
| `complete_workflow_task` | Complete an open workflow task (e.g. approve/reject); the preview shows the task-form fields *(write)* |

### Collaboration & Activity

| Tool | Description |
|------|-------------|
| `find_comments` | Find comments and replies on assets, domains, and communities |
| `add_comment` | Add a comment or reply; Markdown is converted to HTML *(write)* |
| `find_ratings` | User ratings (1–5 stars + review text) on assets, with an average for one asset |
| `get_activities` | Collibra's activity stream — who changed what and when, by resource, user, category, or date range |

### Usage Analytics

| Tool | Description |
|------|-------------|
| `get_asset_view_stats` | Most-viewed assets (all users) or recently viewed assets (service account) |
| `get_content_usage` | Visits to assets, domains, communities, dashboards, and diagrams over a date range: summary, trend, or top items |
| `get_user_usage` | User adoption: active/inactive/new, top users, usage rate, retention, and license types |
| `get_asset_usage` | One asset's all-time visits and unique visitors, visit trend, and top visitors |

Usage Analytics tools other than `get_asset_view_stats` use Collibra's internal Usage Analytics APIs, which need session auth and the Usage Analytics app.

### Tags, Mappings, Users & Complex Relations

| Tool | Description |
|------|-------------|
| `find_tags` | List tags, optionally with the assets carrying each tag |
| `find_mappings` | Find external-system mappings (external entity ID ↔ Collibra resource) |
| `add_mapping` | Add an external-system mapping — idempotent by (system, entity) pair *(write)* |
| `remove_mapping` | Remove a mapping by UUID or (system, entity) pair (preview → confirm) *(write)* |
| `find_users` | Search users by a name fragment, or list a group's members |
| `find_complex_relations` | Multi-leg relations connecting 3+ assets, with legs and attributes |

### Output Module

| Tool | Description |
|------|-------------|
| `export_output_module` | Run an Output Module TableViewConfig/ViewConfig query and return the results inline |

### Skills

| Tool | Description |
|------|-------------|
| `list_collibra_skills` | List the embedded workflow guides (plus any from `skillsDir`) |
| `load_collibra_skill` | Load a skill guide by namespace and name before running that workflow |

### Context Specifications (Semantic Blueprint)

| Tool | Description |
|------|-------------|
| `list_context_specifications` | List Context Specifications, filtered by asset or asset type |
| `get_context_specification` | Retrieve one Context Specification, including its full `mappingYaml` |

### Audit Log Tools

Available when auditing is enabled (see [Audit Trail & Undo](#audit-trail--undo)).

| Tool | Description |
|------|-------------|
| `get_audit_log` | Read this server's own audit trail, newest first; `verify=true` checks the hash chain |
| `undo_write` | Revert an earlier applied write by its audit `seq` (preview → confirm) *(write)* |

### Write Operations

Every write tool, across all categories above. Write tools are hidden when `readOnly` is `true`.

| Tool | Description |
|------|-------------|
| `update_asset_description` | Update a single asset's description (preview → confirm) *(legacy — use `edit_asset`)* |
| `bulk_update_asset_descriptions` | Update descriptions for multiple assets at once *(legacy — use `bulk_update_asset_attributes`)* |
| `update_asset_attribute` | Update any attribute on an asset by type ID (preview → confirm) *(legacy — use `edit_asset`)* |
| `bulk_update_asset_attributes` | Update any attribute across multiple assets at once |
| `create_asset` | Create any Collibra asset with optional attribute values *(legacy — use `bulk_create_assets`)* |
| `bulk_create_assets` | Create multiple assets in one bulk call |
| `add_business_term` | Create a Business Term with optional definition and attributes *(legacy — use `bulk_create_assets`)* |
| `create_community` | Create or find a community / sub-community (idempotent) |
| `create_domain` | Create or find a domain inside a community (idempotent) |
| `create_relation` | Create a typed relationship between two assets (idempotent) |
| `bulk_create_relations` | Create multiple typed relations in one bulk call |
| `create_asset_type` | Create an asset type in the operating model (idempotent) |
| `create_relation_type` | Create a relation type in the operating model (idempotent) |
| `create_attribute_type` | Create an attribute type in the operating model (idempotent) |
| `assign_attribute_to_asset_type` | Assign an attribute type to an asset type (idempotent) |
| `add_data_classification_match` | Associate a data class with an asset |
| `remove_data_classification_match` | Remove a classification match (preview → confirm) |
| `init_data_contract` | Initialize a data contract governing a Data Product Port (optional initial manifest) *(legacy — use `push_data_contract_manifest` (mode init))* |
| `push_data_contract_manifest` | Upload a new data contract manifest version |
| `create_assessment` | Create a new assessment linked to an asset or template, with optional typed answers |
| `edit_assessment` | Answer questions and edit or submit an assessment (preview → confirm) |
| `upload_assessment_attachment` | Upload an evidence file to an assessment (preview → confirm) |
| `update_assessment` | Update status, answers, owner, assignees, or visibility *(legacy — use `edit_assessment`)* |
| `retake_assessment` | Start a new revision of a submitted assessment |
| `edit_asset` | Multi-op edit on a single asset (attribute updates, property changes, relation ops, tag add, responsibility assign/unassign) |
| `bulk_delete_assets` | Delete multiple assets permanently (preview → confirm) |
| `bulk_delete_relations` | Delete multiple relations permanently (preview → confirm) |
| `start_workflow_instance` | Start a user-triggered workflow (preview → confirm) |
| `complete_workflow_task` | Complete an open workflow task (preview → confirm) |
| `add_comment` | Add a comment or reply to a comment |
| `add_mapping` | Add an external-system mapping (idempotent) |
| `remove_mapping` | Remove an external-system mapping (preview → confirm) |
| `manage_users` | Create, update, enable, or disable users (preview → confirm) |
| `manage_user_groups` | Create/rename groups and manage members (preview → confirm) |
| `manage_roles` | Create roles, change permissions, enable/disable (preview → confirm) |
| `manage_responsibilities` | Assign or remove global and resource roles in bulk (preview → confirm) |
| `user_lifecycle` | Onboard, clone access, or offboard a user (preview → confirm) |
| `undo_write` | Revert an earlier applied write by audit `seq` (preview → confirm) |

> Write tools with a `confirm` parameter use a **preview/confirm** pattern — call with `confirm=false` (default) to see what will change, then repeat the call with `confirm=true` and `preview_token` set to the `previewToken` the preview returned. Create tools without a `confirm` parameter (for example `create_relation`, `create_domain`) apply immediately.

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Create your configuration
cp config.example.json config.json
# Edit config.json with your Collibra instance URL and credentials

# 3. Build
npm run build

# 4. Run
npm start
```

See [INSTALL.md](INSTALL.md) for detailed setup instructions and MCP client configuration.

## Configuration

Copy `config.example.json` to `config.json` and add your Collibra instances:

```json
{
  "readOnly": true,
  "instances": [
    {
      "name": "Production",
      "baseUrl": "https://your-instance.collibra.com",
      "username": "your-username",
      "password": "your-password"
    }
  ]
}
```

You can add multiple instances and reference them by name when calling any tool. `config.example.json` points at [config.schema.json](config.schema.json), so editors offer completion and descriptions for every setting; a value of the wrong type stops startup, and an unrecognised key is reported.

### Where Configuration Comes From

The server uses the first of these it finds:

1. the file named by `COLLIBRA_CONFIG_PATH` (it must exist)
2. `config.json` in the working directory
3. `config.json` in the user configuration directory: `%APPDATA%\woffles-mcp` on Windows, `~/.config/woffles-mcp` elsewhere
4. environment variables, for a single instance

The environment variables use the names Collibra's own `chip` server uses:

| Variable | Purpose |
|----------|---------|
| `COLLIBRA_MCP_API_URL` | Collibra URL (required) |
| `COLLIBRA_MCP_API_USR`, `COLLIBRA_MCP_API_PWD` | Account every call runs as. Without them, callers supply their own over HTTP (passthrough). |
| `COLLIBRA_MCP_READ_ONLY` | `false` to enable write tools. Anything else, or unset, is read-only. |
| `COLLIBRA_MCP_INSTANCE_NAME` | Instance name used in tool calls (default `Collibra`) |
| `COLLIBRA_MCP_API_CA_FILE`, `COLLIBRA_MCP_API_PROXY`, `COLLIBRA_MCP_API_SKIP_TLS_VERIFY` | Custom CA file, proxy, and (development only) skipping certificate checks |

### Per-Instance Settings

| Setting | Default | Purpose |
|---------|---------|---------|
| `readOnly` | `false` | Write tools refuse this instance, even when the server as a whole is writable |
| `proxy` | none | HTTP(S) proxy for this instance. Otherwise `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` apply. |
| `timeoutMs` | 60000 | How long to wait for a Collibra response |
| `maxRetries` | 2 | Retries for read requests that Collibra throttled (429) or briefly could not serve (502, 503, 504). Writes are never retried. |

### Preview Tokens

A tool with a `confirm` parameter returns a `previewToken` from its preview. Applying it means repeating the same call with `confirm=true` and `preview_token` set to that token. The token is tied to the tool and its arguments and expires after `previewToken.ttlSeconds` (default 900), so a change cannot be applied without first being previewed. Set `previewToken.secret` (a secret reference) only when several server processes must accept each other's tokens.

### Feature Detection

Not every instance has every Collibra feature. The first time a tool that needs technical lineage, Semantic Blueprint, assessments, data contracts, classification or GraphQL is used on an instance, the server checks that the feature's API answers and remembers the result. A tool whose feature is missing is refused with the reason instead of a raw 401 or 404. A permission error never blocks a tool. `get_instances` with `include_capabilities=true` shows each instance's version and features. Set `"capabilityChecks": false` to turn the checks off, or `"hideUnavailableTools": true` (single instance only) to also leave such tools out of the tool list.

### HTTP Mode and Shared Deployment

`--http[=port]`, `COLLIBRA_MCP_HTTP_PORT` or `"http": { "enabled": true }` serves MCP over streamable HTTP instead of stdio. By default it listens on localhost only. [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) covers running one shared server inside your network, where each caller signs in with their own Collibra username and password.

### Claude Desktop Extension

`npm run pack:mcpb` builds `build/woffles-collibra-<version>.mcpb`. Opening that file in Claude Desktop installs the server and asks for the Collibra URL, username, password and whether to stay read-only; the password is kept in the operating system's secure storage. It configures one instance. For several instances, use a configuration file instead.

### Authentication & TLS (FedRAMP / Self-Hosted)

Woffles does **not** use OAuth, so it works where OAuth isn't available, including FedRAMP and Collibra Platform Self-Hosted (CPSH). Each instance can set:

| Setting | Values | Purpose |
|---------|--------|---------|
| `auth.type` | `basic` (default), `session` | `basic` sends HTTP Basic on every request. `session` logs in once via `POST /rest/2.0/auth/sessions`, reuses the session cookie and CSRF token, and logs in again automatically when the session expires. |
| `tls.caFile` | PEM path | Trusts a custom or agency CA. Prefer this to `insecure`. |
| `tls.clientCertFile` + `tls.clientKeyFile` (+ optional `tls.clientKeyPassphrase`) | PEM paths | Mutual TLS, for instances behind a PKI-authenticating proxy. |
| `insecure` | `true` | Skips certificate verification. **Development only.** |

TLS 1.2 is the minimum. Usage Analytics tools always use session auth, because those APIs reject Basic.

### Keeping Credentials Out of `config.json`

Any config value can be a **secret reference** instead of plaintext. The reference must be the whole value:

| Reference | Source |
|-----------|--------|
| `${env:NAME}` | Environment variable |
| `${file:/run/secrets/collibra_pw}` | File contents (one trailing newline trimmed). Works with Docker/Kubernetes secrets. |
| `${keychain:target}` | OS credential store. **Windows:** a Credential Manager generic credential (`cmdkey /generic:target /user:svc /pass:...`). **macOS:** a Keychain generic password with service `target`. **Linux:** a libsecret item with `service=target` (`secret-tool store --label=... service target`). |

References are resolved once at startup. If one can't be resolved, startup fails with a clear message that never includes the secret. The server warns at startup about any instance that still has a plaintext password. Instance passwords are also masked (`***`) in all tool output and error messages. For FedRAMP and CPSH deployments, use a dedicated least-privilege service account per instance.

Credentials are only ever sent to the configured instance's own origin. A request to any other host is refused.

### Audit Trail & Undo

Enable a local, tamper-evident audit trail with `"audit": { "enabled": true }`. Optional keys:

| Key | Default | Purpose |
|-----|---------|---------|
| `path` | `<config dir>/logs/audit.jsonl` | Log file location |
| `logReads` | `false` (`true` in compliance mode) | Also record read tools |
| `maxBytes` | 52428800 (50 MB) | Rotate the file at this size; the hash chain continues across files |

Every write call is logged, preview or applied. Each entry records the time, instance, Collibra user, tool, arguments (secrets masked, long values truncated), outcome and duration. Each entry is SHA-256 chained to the previous one, so edits, deletions and reordering are detectable. `get_audit_log` with `verify=true` checks the chain.

Before an applied update, the affected assets' properties and attributes are snapshotted, and created asset IDs are recorded. The user-administration write tools record the exact REST calls that reverse their change. `undo_write` uses this to revert a write after a preview. Point a SIEM at the JSONL file for central retention. Each server process should have its own audit file.

### Compliance Mode (FedRAMP)

Set `"complianceMode": "fedramp"` to turn deployment rules into startup checks. The server refuses to start, listing every violation, unless:

- every instance uses `https` and verifies certificates (no `insecure`; use `tls.caFile` for agency CAs)
- every password is a secret reference (`${env:…}`, `${file:…}`, `${keychain:…}`), not plaintext
- external (internet) sources are disabled

Compliance mode also forces the audit trail on, including reads unless `audit.logReads` is `false`. `get_instances` reports the effective posture under `security`.

**FIPS:** compliance mode checks whether Node's crypto runs in FIPS mode. A missing FIPS mode is a warning by default, or a startup error with `"requireFips": true`. The server's own cryptography (audit hash chain, TLS) uses FIPS-approved algorithms only (SHA-256, TLS 1.2+). FIPS mode needs a Node.js build with a FIPS-validated OpenSSL 3 provider, started with `node --enable-fips`. The standard Node.js installers do **not** include the FIPS provider; use a FIPS-enabled distribution such as Red Hat UBI Node.js images, or build OpenSSL's FIPS module and point `OPENSSL_CONF` at it.

```json
{
  "name": "SelfHosted",
  "baseUrl": "https://collibra.agency.example",
  "username": "svc-collibra-mcp",
  "password": "your-password",
  "auth": { "type": "session" },
  "tls": { "caFile": "C:/certs/agency-root-ca.pem" }
}
```

### `readOnly` Mode

Instances can also set their own `"readOnly": true`. Write tools then stay listed (another instance is writable) but refuse that instance, previews included.

| Value | behavior |
|-------|-----------|
| `true` (default) | Write tools are **hidden from the AI** — they do not appear in the tool list and cannot be called. 66 read tools are advertised (plus 3 chip aliases) |
| `false` | All tools are available (97 advertised + 18 legacy), including 38 write tools (31 advertised, 7 legacy) |

Counts are for the defaults: `enabledTools` / `disabledTools`, `listLegacyTools` and `hideUnavailableTools` change what is listed.

Set `"readOnly": false` only when you personally need to make changes, then switch back to `true` when done.

> **Security:** `config.json` is in `.gitignore` — never commit credentials to version control.

### Limiting Which Tools Are Exposed

Beyond `readOnly`, you can narrow the exposed tool surface:

| Setting | behavior |
|---------|-----------|
| `enabledTools` | **Allowlist** — when set to a non-empty array, ONLY those tools are exposed. Takes precedence over `disabledTools`. |
| `disabledTools` | **Denylist** — any tool named here is hidden. Ignored when `enabledTools` is set. |

```json
{
  "disabledTools": ["bulk_delete_assets", "bulk_delete_relations"]
}
```

The environment variables `COLLIBRA_ENABLED_TOOLS` and `COLLIBRA_DISABLED_TOOLS` (comma-separated tool names) override the config-file values when set. These toggles apply on top of `readOnly`.

### Chip-Compatible Aliases

For interoperability with the official Collibra [`chip`](https://github.com/collibra/chip) server, three read tools are also exposed under their `chip` names (additive — the canonical names remain primary):

| Alias | Canonical tool |
|-------|----------------|
| `list_asset_types` | `get_asset_types` |
| `search_asset_keyword` | `search_assets_by_name` |
| `get_asset_details` | `get_asset_by_id` |

### Beyond Collibra: External Sources

The server is a **federation layer**, not just a Collibra wrapper — it can query non-Collibra
REST APIs alongside your Collibra instances. As a built-in illustration, it integrates the
public [Star Wars API](https://www.swapi.tech), so asking an LLM about a subject like
"Luke Skywalker" checks **every configured Collibra instance _and_ the Star Wars API** at once.

External sources are declared in the optional `externalSources` block of `config.json`:

```json
{
  "externalSources": {
    "starWars": {
      "enabled": true,
      "baseUrl": "https://www.swapi.tech/api"
    }
  }
}
```

The Star Wars source is **opt-in** (disabled unless `enabled: true` is set). Leave it off in
FedRAMP or other restricted-egress environments, since it calls a public internet API. When it
is off, `search_subject` searches Collibra only and `search_star_wars` is never listed. (`search_star_wars`
is a legacy tool, so even with the source on it is listed only when `"listLegacyTools": true`.) Two tools use it:

| Tool | What it does |
|------|--------------|
| `search_star_wars` | Searches only the Star Wars API (people, planets, starships, vehicles, species, films) *(legacy — use `search_subject`)* |
| `search_subject` | Federated search: fans out across **all Collibra instances + the Star Wars API** in one call, grouping results by source. A failure in one source never blocks the others. |

This pattern is designed to be extended — additional public or internal REST APIs can be
registered the same way.

## Documentation

| Guide | Description |
|-------|-------------|
| [INSTALL.md](INSTALL.md) | Full installation and MCP client configuration |
| [docs/CLAUDE_DESKTOP_SETUP.md](docs/CLAUDE_DESKTOP_SETUP.md) | Claude Desktop integration step-by-step |
| [docs/TOOLS_REFERENCE.md](docs/TOOLS_REFERENCE.md) | Detailed parameter reference for all tools, including the legacy-name mapping |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Running one shared server over HTTP, with each caller's own Collibra credentials |
| [config.schema.json](config.schema.json) | Every configuration setting, with descriptions |

## Project Structure

```
├── src/
│   ├── index.ts              # Process entry point (stdio or HTTP)
│   ├── server.ts             # createServer(config): builds the MCP server
│   ├── http.ts               # Streamable HTTP transport (passthrough auth, health check)
│   ├── config.ts             # Configuration loader (file, user config dir, or env vars)
│   ├── types.ts              # Shared TypeScript types
│   ├── tools/
│   │   ├── index.ts          # Tool registry: every tool, chip aliases, legacy names, enable/disable rules
│   │   ├── annotations.ts    # Which tools write, and their MCP annotation hints
│   │   ├── _context.ts, _admin.ts  # Shared helpers for tools and user administration
│   │   └── <tool-name>.ts    # One file per tool (e.g. get-asset-by-id.ts, edit-asset.ts)
│   └── utils/
│       ├── collibra-client.ts       # REST + GraphQL client with URL helpers
│       ├── auth.ts                  # Basic/session auth, TLS, proxy, timeouts (undici)
│       ├── capabilities.ts          # Per-instance feature detection
│       ├── name-resolution.ts       # Names → UUIDs (types, domains, statuses, attributes, roles, users)
│       ├── preview-token.ts         # Tokens tying an applied write to its preview
│       ├── audit.ts, audited-execute.ts, write-snapshots.ts  # Audit trail and undo
│       ├── secrets.ts, compliance.ts                        # Secret references, FedRAMP checks
│       ├── operating-model-cache.ts # Local operating model snapshot store
│       └── …                        # Assessments, workflows, principals, usage analytics, etc.
├── skills/collibra/          # Embedded skills: assessments, cross-instance-migration, discovery-lineage, operating-model, workflows
├── docs/                     # Tools reference, Claude Desktop setup, deployment, guides
├── deploy/                   # Shared-server example config and docker-compose
├── mcpb/                     # Claude Desktop extension manifest and build script
├── test/                     # Vitest suites, fixtures, helpers
├── config.example.json       # Configuration template
├── config.schema.json        # Configuration schema
├── Dockerfile
└── package.json
```

To add a tool, create `src/tools/<tool-name>.ts`, register it in `src/tools/index.ts`, add it to `WRITE_TOOL_HINTS` in `annotations.ts` if it writes, and document it in this README and [docs/TOOLS_REFERENCE.md](docs/TOOLS_REFERENCE.md) (`test/docs.test.ts` checks this).

## Prerequisites

- **Node.js** 20.18.1 or later
- Access to a Collibra instance with valid credentials
- An MCP-compatible AI client (Claude Desktop, VS Code with Copilot, etc.)

## License

MIT
