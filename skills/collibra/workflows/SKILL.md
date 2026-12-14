# Triggering Collibra Workflows

Start, trigger, and follow Collibra workflows (approvals, reviews, onboarding) from a chat.

## When to use

- The user wants to start a workflow, or asks which workflows can run on an asset
- The user wants a change (status, attribute, relation, comment…) to set off its approval process
- Checking what happened to a workflow, or finishing its tasks

## Two kinds of workflow

Every definition returned by `find_workflow_definitions` has a `trigger`:

- **`user`**: started on request. Use `start_workflow_instance`.
- **`event`**: Collibra starts it automatically when one of its `startEvents` happens (e.g. `ASSET_STATUS_CHANGED`, `ASSET_ADDED`, `COMMENT_ADDED`). Don't start it by hand. Make the change that causes the event, using the write tool the preview names (e.g. `edit_asset` with `update_property statusId`).

## Steps: user-triggered

1. **`find_workflow_definitions`** with `business_item_id` (and `business_item_type`) to list the workflows that apply to the item. Add `trigger: "user"` to hide event workflows.
2. **`start_workflow_instance`** with `confirm=false`. Check `status`:
   - `ready`: fine to start.
   - `blocked`: read `blockers` (disabled definition, items it isn't assigned to, missing required start-form fields). Fill `form_properties` from `missingRequiredFields` and preview again.
   - `event_triggered`: see below.
3. Confirm with the user, then call again with `confirm=true` and `preview_token` set to the `previewToken` from step 2. Starting can create tasks for and notify real users.
4. **`find_workflow_instances`** (by `business_item_id` or `workflow_definition_id`) to check `ended`, `inError`, and `openTasks`.
5. **`complete_workflow_task`** for open tasks the user should act on (preview first).

## Steps: event-triggered

1. Find the definition (`find_workflow_definitions` with `trigger: "event"` or `start_event`). The `nextActions`, or `eventTrigger.howToTrigger` in a `start_workflow_instance` preview, name the tool that causes the event.
2. Preview that write. Its preview lists the workflows it will start under `workflowsTriggered`. If the workflow you expect isn't listed, it doesn't apply to that item.
3. Confirm the write, then use **`find_workflow_instances`** to check the workflow started.

## Rules

- Watch for `workflowsTriggered` on any write preview (`edit_asset`, `bulk_create_assets`, `bulk_update_asset_attributes`, `bulk_create_relations`, `bulk_delete_*`). Tell the user before confirming, even when they didn't ask about workflows.
- Only pass `allow_event_triggered=true` to `start_workflow_instance` when the user explicitly wants a manual start of an event workflow.
- Some events can't be caused from this server (`USER_ADDED`, `DATA_QUALITY_JOB_COMPLETED`, `DATABASE_REGISTRATION_*`, …). Say so instead of trying.
- `undo_write` does not cancel workflows. Once started, a workflow can only be cancelled in Collibra.
