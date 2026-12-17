# Assessments Lifecycle Workflow

Start, fill in, and submit Collibra assessments (e.g. AI use-case reviews, privacy impact assessments, DPIAs).

## When to use

- The user wants to run/conduct an assessment against an asset
- Answering, reviewing or attaching evidence to questions on an existing assessment
- Submitting or retaking an assessment

## Steps

1. **`list_assessment_templates`**: find the template (filter by name or `asset_type_id`; note `retakePermission`).
2. **`create_assessment`**: start it from the template, linked to the asset (e.g. an AI Use Case). Pass `assessment_review_domain_id`: submitting fails without one. If you don't know the domain, leave it out; the result's `reviewDomainHint` names the domain other assessments of the template use.
3. **`get_assessment_questionnaire`**: list every question with `answerType`, `knownChoices` and `progress`. Collibra publishes no question types, so these come from other assessments of the same template version:
   - `answerTypeSource: "current"` or `"observed"`: the type is known, so leave out `answer_type`.
   - `"unknown"`: pass `answer_type`. Free text is usually `HTML`.
   - `knownChoices` lists only the choices someone has already picked.
4. **Draft the answers.** Use what the catalog already knows (`get_asset_details`, `get_asset_relations`, `get_asset_semantics`, lineage) and what the user tells you. Show the drafted answers to the user and let them correct them. Don't invent facts: leave a question for the user rather than guessing.
5. **`edit_assessment`**: send ALL the answers as `set_answer` ops in ONE call (one atomic PATCH). Preview it (`confirm=false`), show the user the preview, then apply with `confirm=true` and `preview_token`.
6. Evidence files: **`upload_assessment_attachment`** (base64), then a `set_answer` with `attachments: ["<file name or id>"]`.
7. Check **`get_assessment_questionnaire`** again (`unanswered_only: true`).
8. Submit: **`edit_assessment`** with `set_status` `SUBMITTED` (add `set_review_domain` if no domain was set). Read the preview's warnings with the user first: submitting can't be undone.
9. To revise a submitted assessment: **`retake_assessment`** (creates a new revision referencing the original).

## Rules

- Answer fields by type:
  - `value` for TEXT, HTML, EXPRESSION, NUMBER, BOOLEAN and DATE (`yyyy-MM-dd`).
  - `items` for ITEMS: choice labels or ids; `{id, value}` for a valid choice nobody has picked yet; `{id: "other", value: "<text>"}` where `allowsOther` is set.
  - `assets` for ASSETS: UUIDs or exact names.
  - `users_or_groups` for USERORGROUPS: `{type: "USER" | "GROUP", id}`, where a user can be a username, email or full name and a group can be a name.
  - `attachments` for ATTACHMENTS.
- `comments` needs an answer. On its own it keeps the current answer.
- `clear_answer` clears text and list answers. BOOLEAN, NUMBER and DATE answers can't be cleared, only changed.
- Collibra doesn't say which questions are required or conditional (for example follow-ups shown only after a "Yes"). Use the question text, and ask the user when unsure.
- An unknown question id or unknown choice is refused before anything is sent. After applying, check `warnings` for anything Collibra stored differently.
- The AI Foundry project question (`project_id` on "Data and AI Models") can't be answered through the API: any answer leaves the assessment unreadable and breaks assessment lists for everyone. The tools refuse it and `get_assessment_questionnaire` marks it `uiOnly`; ask the user to answer it in the Collibra UI.
- If a PATCH fails with HTTP 500 and the error says the assessment "can no longer be read", stop and tell the user: it has to be deleted and recreated, applying answers in smaller batches.
- `undo_write` reverts answers, comments, name, owner, assignees and visibility. It does not revert status changes (DRAFT → SUBMITTED → OBSOLETE is one-way), creation, or uploads.
- To look an assessment up from its Assessment Review asset, use `get_assessment` with `assessment_review_id`.
