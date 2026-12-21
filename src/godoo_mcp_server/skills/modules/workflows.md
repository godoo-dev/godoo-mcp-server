# Module workflows

Installed addons, their revisions and the caller's access determine which of
these workflows is available. Use `discovery_get_fields` to inspect candidate
models, then `record_search` with explicit fields and small limits. Confirm
record identity and company scope before a change. Discovery describes fields;
use `model_call` only with a trusted installed method signature, following the
[tool boundaries](../SKILL.md#tool-boundaries).

The pointers below identify version-sensitive questions to resolve against the
installed system. They do not certify optional addons on this target.

## Leads, quotations, projects and tasks

Use the [document tools](../base/record-changes.md#read-or-save-a-document)
when the answer depends on related records. In the examples below, replace
sample IDs with IDs you resolved for the caller and company.

1. Call `document_schema(model=...)` on the chosen model and any relation you
   plan to edit. Stop if the model is inaccessible. Check field types,
   relation targets and selection keys. Resolve missing or readonly fields
   before writing.
2. To find an existing record, call `document_search_read` with that model,
   a narrow `domain`, a small `limit` and the relevant `specification` below.
   Check `records` and `length` for ambiguity. With a known ID, call
   `document_read` with `ids=[id]` and the same specification. Resolve ambiguous
   matches before writing.
3. For an authorized change, call `document_save` with the model, `values` and
   specification. Include the parent record's `id` for an update. Omit it for
   a create. Keep validation enabled. Use `document_read` on the returned ID
   to verify the relationships and values. If a create reply is lost, search
   for the intended record before considering a retry.

### Link a lead to a contact

<!-- atlas: modules/document-crm-lead -->
For `crm.lead`, check that `type` offers `lead` before saving
`{"name":"Workshop request","type":"lead","partner_id":12}`.
Use `{"name":{},"type":{},"partner_id":{"fields":{"name":{}}}}` to check
both the contact ID and name. Do not infer an analytic account from the
contact or assume a direct analytic field on the lead.

### Allocate a quotation line

<!-- atlas: modules/document-sale-order -->
For `sale.order`, inspect `sale.order.line` separately. To create a draft
quotation for customer 12 with one product, pass these `values` to `document_save`.

```json
{
  "partner_id": 12,
  "order_line": {
    "$commands": [
      {"op": "create", "values": {"product_id": 34, "analytic_distribution": {"56": 100}}}
    ]
  }
}
```

Here the line allocates 100 percent to analytic account 56. Use the account
ID as a string key. Read the distribution as one JSON value with
`{"state":{},"order_line":{"fields":{"analytic_distribution":{}}}}`.
Check for `draft` and identify the intended line by ID before editing it.
To revise line 78, pass the order ID to `document_save` and use
`{"order_line":{"$commands":[{"op":"update","id":78,"values":{"analytic_distribution":{"56":75}}}]}}`.
Supply the complete intended distribution and check that the same line
changed. Leave the quotation unconfirmed.

### Link a project to an analytic account

<!-- atlas: modules/document-project -->
For `project.project`, resolve an existing `account.analytic.account` in the
intended project plan. For a new project, use
`{"name":"Site survey","account_id":56}` as the save values.
Use `{"account_id":{"fields":{"name":{}}}}` to verify the account ID and name.

### Tag a task and check its project's account

<!-- atlas: modules/document-task -->
For `project.task`, use the project ID in `project_id`. Link an existing
`project.tags` record without replacing other tags by saving
`{"name":"Measure site","project_id":90,"tag_ids":{"$commands":[{"op":"link","id":23}]}}`
on create. Read the account through the project with this specification.
Changing that shared link is a separate project edit.

```json
{
  "project_id": {"fields": {"account_id": {"fields": {"name": {}}}}},
  "tag_ids": {"fields": {"name": {}}}
}
```

Check the project ID, its account and the returned tag IDs.

## Accounting

<!-- atlas: modules/accounting-filter-posted-state -->
Inspect the installed entry-state field and choices before selecting the posted
entries relevant to the user's request. Keep inspection bounded by company and
an explicit period or record set.

<!-- atlas: modules/accounting-cash-account-discovery-via-journals -->
<!-- atlas: modules/accounting-account-code-company-context -->
Resolve the intended journal, company and associated accounts from permitted
records. Inspect the installed account/company representation instead of guessing
account codes or using sample IDs. Read the selected entries and lines before
an authorized operation, then read them again to confirm the resulting state.
Do not infer accounting policy from this procedure.

## Attendance

Resolve the employee explicitly and inspect available attendance fields and
matching records before choosing a change.

<!-- atlas: modules/attendance-one-open-per-employee -->
Check the installed system's treatment of open attendance before creating or
closing a record; inspect existing candidates and resolve ambiguity first.

<!-- atlas: modules/attendance-datetimes-utc -->
Confirm the installed datetime contract and the intended instants before supplying
check-in or check-out values. Make only the authorized change and read back the
employee and timestamps. Do not guess an employee from the current login.

## Contracts

<!-- atlas: modules/contracts-recurring-billing-models -->
Discover the installed contract models, fields and permitted records; do not
assume an OCA addon or recurring operation is present.

<!-- atlas: base/search-active-domain-override -->
When archived data matters, inspect the active field and use a deliberate domain
and context for that query. Check their interaction on this target rather than
assuming every archived record was included.

<!-- atlas: modules/contracts-price-per-billing-cycle-not-monthly -->
Inspect billing frequency, applicable dates and the installed price semantics
before interpreting an amount or authorizing billing. Do not substitute a monthly
estimate for the configured cycle. Obtain a trusted signature for any billing
method and read back the affected contract and generated records afterward.

## Product configuration

<!-- atlas: modules/product-configurator-variant-creation-modes -->
Inspect the installed template, attribute, value and variant relationships and
available creation-mode choices. Read the affected records before proposing a
configuration change.

<!-- atlas: modules/product-configurator-create-variant-immutable-after-use -->
Check the installed restrictions on changing creation mode after use. Do not
promise that changing an attribute will regenerate existing variants. Apply only
the requested edit, then inspect the actual affected configuration and variants.

## Timesheets

<!-- atlas: modules/timesheets-project-task-domain-gating -->
Resolve the intended project, task and employee using the installed fields and
selection constraints; do not infer a valid combination from separate matches.
Inspect existing entries for the requested work before creating another.

For an authorized entry, supply the user's explicit hours, date and description
through the discovered schema. Read back those values and their associations.

<!-- atlas: modules/timesheets-cost-amount-computed-from-employee -->
Inspect how this installation derives cost amounts before considering an amount
edit; do not replace an installed computation with a guessed rate.

For every workflow, inspect `model_call` results rather than executing returned
actions automatically. An empty fixture does not demonstrate the requested
business outcome. A denied write ends the operation; a lost mutation reply calls
for independent readback before any retry.
