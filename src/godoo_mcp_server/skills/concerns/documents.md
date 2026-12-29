# Documents

<!-- atlas: base/web-document-read-save -->

Use one `document_save` when a parent and its lines must change together.
Separate calls have no shared rollback. Replace sample IDs with records
resolved for the caller and company.

## Read and save related records

1. Call `document_schema(model=...)` on the chosen model and any relation
   you plan to edit. Use `depth=1` for related fields. Stop if the model is
   inaccessible. Check field types, relation targets and selection keys.
   Resolve missing or readonly fields before writing.
2. Call `document_search_read` with a narrow `domain`, small `limit` and
   a `specification` such as `{"name":{},"child_ids":{"fields":{"name":{}}}}`.
   Check `records` and `length` for ambiguity. With a known ID, call
   `document_read` with `ids=[id]` and the same specification. A nested
   limit can leave only an ID in a row. Resolve ambiguity before writing.
3. For an authorized change, call `document_save` with the model, `values`
   and specification. The server always checks fields. Pass the parent's `id` for
   an update and omit it for a create. To add a child without replacing
   existing contacts, include this command in `values`.

   ```json
   {"child_ids":{"$commands":[{"op":"create","values":{"name":"Child"}}]}}
   ```

4. Verify values and relationships with `document_read` on the returned ID.
   After a lost reply, read back independently before retrying. For a create,
   search for the intended record to avoid duplicates.

## Leads, quotations, projects and tasks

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
