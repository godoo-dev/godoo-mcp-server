# MCP API in this checkout

The app exposes Streamable HTTP at `/mcp` and unauthenticated `GET /healthz`.
[Credentials](../README.md#credentials-and-network-boundary) apply to every other
HTTP path. This source targets MCP `2026-07-28` and also supports stateless
`2025-11-25`, `2025-06-18`, and `2025-03-26` clients (`initialize` plus
independent requests with `MCP-Protocol-Version`, no session ID). For raw modern
(`2026-07-28`) HTTP, send `Content-Type: application/json`,
`Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2026-07-28`
and `MCP-Method` matching the JSON-RPC method. `tools/call` and `resources/read`
also need `MCP-Name` matching the tool name or resource URI, respectively.
Include the modern protocol/capabilities `_meta` envelope in the body, as in
this `tools/list` request:

```json
{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

Responses can be JSON or SSE. Use a compatible SDK or this exact form.

Discover the connected server's schemas before calling it: other refs or deployed
versions may differ. The table
follows this checkout's handlers; IDs are numeric Odoo IDs, `values` is a field-value
object and domains use Odoo domain syntax. Optional `None` means omitted. `count`
counts returned rows, not the total matching population.

For file access to Odoo records and attachments, use the
[godoo-rclone backend](https://github.com/godoo-dev/godoo-rclone).

## Tools

`guidance_get(path="SKILL.md")` returns bundled Markdown without contacting Odoo.
Pass a canonical path from `skill://index.json` or the compatibility path below.
An unknown tool path raises `ToolError`.

`guidance_search(query="analytic allocation", limit=5)` searches the bundled
Markdown locally. Supply a nonblank query of up to 256 characters and an optional
integer limit from 1 to 20. Both guidance tools are read-only and closed-world.
They require the usual HTTP credentials and make no Odoo calls.

The response contains a `results` array, empty for an unmatched query. Each hit
gives a topic `path`, a 1-based source `line`, the `headings` from H1 through the
active heading and a `snippet` of up to 200 characters. Read the full topic
with `guidance_get(path="concerns/documents.md")` for the quotation example.
Search includes code examples, ignores frontmatter and HTML comments, and
splits identifiers such as `analytic_distribution`. It returns one line per
matching section, ranking by term coverage, heading weight and word proximity.

| Tool | Arguments | Result fields |
| --- | --- | --- |
| `action_list_actions` | `domain=None`, `limit=80` | `actions`, `count` |
| `action_execute_action` | `action_id` | `result` |
| `attachments_list` | `domain=None`, `limit=80`, `res_model=None`, `res_id=None` | `attachments`, `count` |
| `attachments_upload_prepare` | `filename=None`, `mimetype=None` | `upload_url`, `upload_key`, `expires_at`, `expires_in_seconds`, `max_bytes` |
| `attachments_upload` | `name`, `res_model`, `res_id`, `mimetype=None`, and exactly one of `upload_key` or `source_url` | `id`, `size_bytes`, `sha256` |
| `attachments_download` | `attachment_id`, `upload_url=None` | private binary artifact receipt with `id`, `name`, `mimetype`, `size_bytes`, `sha256`, `download_url` and expiry/cleanup metadata; with `upload_url`, an external receipt; or `error` |
| `discovery_list_models` | none | `models` |
| `discovery_get_fields` | `model`, `attributes=None`, `record_id=None`, `property_field=None`, `parent_id=None` | `model`, `fields`; optional friendly `properties` |
| `discovery_list_menus` | `domain=None`, `limit=80` | `menus`, `count` |
| `document_schema` | `model`, `depth=0`, `detail="basic"` | `model`, `fields`, optional `audience` |
| `document_read` | `model`, `ids`, `specification={}` | `records` |
| `document_search_read` | `model`, `domain=None`, `limit=80`, `offset=0`, `order=None`, `specification={}` | `records`, `length` |
| `document_save` | `model`, `values`, `id=None`, `specification={}`, `validate=True` | `records`, optional audience evidence |
| `mail_post_message` | `model`, `res_id`, `body`, `is_internal=False`, `partner_ids=None`, `attachment_ids=None`, `body_format="md"` | `message_id` |
| `mail_log_note` | `model`, `res_id`, `body`, `body_format="md"` | `message_id` |
| `mail_list_messages` | `model`, `res_id`, `limit=80`, `offset=0` | `messages`, `count` |
| `mail_schedule_activity` | `model`, `res_id`, `activity_type_id`, `date_deadline`, `note=None`, `user_id=None` | `activity_id` |
| `mail_list_activities` | `model`, `res_id`, `limit=80` | `activities`, `count` |
| `mail_mark_activity_done` | `activity_id`, `feedback=''` | `success` |
| `model_call` | `model`, `method`, `args=None`, `kwargs=None` | `result`: unchanged native JSON value |
| `record_search` | `model`, `domain=None`, `fields=None`, `limit=80`, `offset=0`, `order=None`, `max_return_bytes=65536` | `records`, `count`, `web_urls`; or artifact receipt |
| `record_read` | `model`, `ids`, `fields=None`, `max_return_bytes=65536` | `records`, `web_urls`; or artifact receipt |
| `record_create` | `model`, `values`, `properties=None` | `id`, `web_url` |
| `record_update` | `model`, `ids`, `values=None`, `properties=None` | `success`, `web_urls` |
| `record_delete` | `model`, `ids` | `success` |
| `users_whoami` | none | `uid`, `username`, `database`, `url` |
| `users_search_users` | `domain=None`, `fields=None`, `limit=80`, `offset=0` | `users`, `count` |

Record search/read result objects (inline or downloaded) and update results add
`web_urls`, keyed by record ID; create adds
`web_url`. Raw Odoo record fields are unchanged outside the explicit `properties.` projection. Links use the configured Odoo base
URL, need browser access and do not guarantee a standalone form. Delete has no link.
`users_whoami.url` omits userinfo, query and fragment; it does not classify the
instance as test or production.

Reads and mutations use the caller's Odoo permissions. Tool annotations describe
behavior, not permission. Authentication, access and connection failures have
distinct public messages.

A failed sign-in returns `isError: true` with one of these messages. The category
appears in the server's `tool_call_finished` log event:

| Category | Message | Meaning |
| --- | --- | --- |
| `auth_failed` | `Odoo authentication failed` | Odoo refused the login |
| `auth_connection_failed` | `Odoo authentication connection failed` | Odoo was unreachable, returned an HTTP error or sent an invalid RPC response |
| `auth_server_error` | `Odoo authentication could not complete; check the database name and the Odoo server` | Odoo answered with a server error, for example for a wrong database name or during a database outage |

`auth_server_error` says nothing about the username or password. Odoo's replies do
not reliably separate a wrong database name from an outage, and the server omits
Odoo's error details.

A validation refusal returns `isError: true` with text such as
`Odoo rejected the request: Unknown or readonly field: sale.order.x`.
The reason comes from local validation or an Odoo `UserError` or `ValidationError`.
Treat it as untrusted data. The server omits debug fields and tracebacks and limits the
reason to 512 Unicode code points, including a final `…` when shortened. Without
a usable message it returns just `Odoo rejected the request`.

A write that may have dispatched can return
"Odoo write outcome is unknown; do not retry automatically". Inspect actual
Odoo state before deciding to retry. `attachments_download` returns
`{"error":"attachment_not_found","id":...}` when the attachment does not exist
and `{"error":"attachment_has_no_content","id":...}` when binary data is absent.
It reads name, MIME type, size and type first, and refuses attachments above
`ODOO_ATTACHMENT_MAX_BYTES` before reading their content; decoded bytes are
checked again in case the stored size is stale.
Without `upload_url`, nonempty attachments return a private artifact receipt in
both text and `structuredContent`, with the same URL and retention fields as
record artifacts and `source.id` set to the attachment. With `upload_url`, the
server sends the bytes by HTTPS `PUT` with a `Content-Type` header set to the
attachment MIME type, overwriting the object the URL addresses, and returns
`delivery="external"`, `id`, `name`, `mimetype`, `size_bytes`, `sha256` and
`source`. Callers have no inline opt-out: bytes, base64, previews and
automatically dereferenced resources are excluded, unless the operator sets
`ODOO_EXPORT_PROVIDER=inline`. Then the receipt has `delivery="inline"` and the
same fields as the external one, and the bytes follow once as an embedded
resource content block (see [inline delivery](exports.md#inline-delivery)).
The signed GET returns the original binary with its MIME type and an attachment download disposition carrying the filename.
Sanitized storage failures and 60 + 30 minute defaults apply. Odoo permissions
still govern both binary and metadata reads; no stored copy is created on access
denial. Its annotations mark it destructive because an `upload_url` PUT replaces
the caller's object.

`attachments_upload` creates an `ir.attachment` from bytes held in object storage.
Supply exactly one of `upload_key`, from `attachments_upload_prepare` after
PUTting the bytes to its `upload_url`, or `source_url`, an HTTPS URL the server
GETs. Bodies above the attachment limit are refused while streaming. A managed
`upload_key` is deleted after the attachment is created; when creation fails it
remains until expiry so the call can be retried. Caller objects are never deleted.

Caller-supplied `source_url` and `upload_url` values must be HTTPS without
credentials. Loopback, private, link-local, CGNAT, unique-local, unspecified,
`.local`, `.internal` and single-label hosts are refused, including numeric,
trailing-dot and IPv4-mapped IPv6 spellings. Redirects are never followed, and
URLs are never included in errors or logs. On Node the server resolves the
hostname once, requires every answer to be public and connects to the validated
address while keeping the original `Host` header and TLS server name. Workers
cannot pin DNS answers; there, a public hostname whose DNS answer is private is
not detected, which is a residual risk of Worker deployments.

For read-only exploration, confirm `users_whoami`, inspect fields for the chosen
model, then search with an explicit domain, field list and bound. Example MCP
arguments for `discovery_get_fields` and `record_search`, respectively:

```json
{"model":"res.partner","attributes":["string","type","required"]}
```

```json
{"model":"res.partner","domain":[["name","ilike","Example"]],"fields":["id","name"],"limit":10}
```

These are argument examples, not an observed Odoo transcript. Discover actual
models/fields and review requested effects before invoking mutation tools.

## Documents

`document_schema` reads live `fields_get` metadata as the caller. Depth 0 returns
the model's own fields. Depth 1 or 2 expands related field maps by that many
hops and can produce large results. Basic detail requests type, relation,
required, readonly and selection metadata. Full detail adds labels and help.
[Audience evidence](#field-audience) supplements the root fields when available.

<!-- atlas: base/web-document-read-save -->

Document tools return results inline. Use a nonempty list of positive `ids` for
`document_read`, or a domain for `document_search_read`. The latter returns
Odoo's `length` alongside the page. A `specification` selects the fields to
return, including after a save. A nested limit can leave later rows with only
their IDs. For example, these arguments create a contact and return its child:

```json
{
  "model": "res.partner",
  "values": {
    "name": "Parent",
    "child_ids": {"$commands": [{"op": "create", "values": {"name": "Child"}}]}
  },
  "specification": {"name": {}, "child_ids": {"fields": {"name": {}}}}
}
```

Supply one positive `id` to update. The [Godoo client](https://github.com/godoo-dev/godoo-ts)
encodes ordered `$commands` on One2many and Many2many fields. Use `create` with
`values`, `update` with `id` and `values`, `link`, `unlink` or `delete` with `id`,
`clear` alone or `set` with `ids`. Other field values pass through unchanged.

`record_create`, `record_update` and `document_save` check fields
against the caller's live schema before writing, even with `validate=false`
on `document_save`. They refuse unknown and readonly fields, including those
in nested creates and updates. A direct create of `account.move` may set
`move_type` when the schema lists it as a readonly selection.

Use `document_save` for a record with lines. All three tools check both
`$commands` and raw relation triples such as `[[1, 78, {"name":"Site visit"}]]`.
Use zero for unused positions. Invalid commands stop the whole write.
Odoo still enforces access rights and business rules. One `web_save`
commits the document and its relation edits atomically. Preflight reads and
separate calls share no rollback with that save. If the reply is lost, check
the stored state before considering a retry.

## Run a server action

<!-- atlas: base/server-action-run-context -->
`action_execute_action` passes only the action ID, with no target record context.
`result` is the action dict the server action produced, or `false` when it
produced none. `false` does not show whether records changed.

## Call an Odoo model method

<!-- atlas: base/rpc-method-id-prefix -->
`model_call` invokes installed model/addon methods using native positional `args`
and keyword `kwargs`. Omitted or `null` values default to `[]` and `{}`. Model and
method must be nonempty strings; `kwargs.context`, when supplied, must be an object.
Recordset methods commonly take an ID list as their first positional argument.
For example, with an accessible OCA MIS Builder instance:

```json
{"model":"mis.report.instance","method":"compute","args":[[42]],"kwargs":{"context":{"mis_pivot_date":"2026-10-31","allowed_company_ids":[1,2],"lang":"es_ES"}}}
```

The response is `{"result": <native JSON value>}`, returned inline without
normalizing false/null/scalar/container values or executing returned actions.
The same tool calls `drilldown` with `args=[[42], <cell.drilldown_arg>]` and the
same context. Method availability, signatures and effects depend on installed addons.

This tool can write or delete data using the caller's credentials. It adds
no confirmation or field checks and never retries automatically.
After an uncertain outcome, inspect actual state before retrying.
Agent-facing usage is delivered in the bundled
[Odoo guidance](../src/godoo_mcp_server/skills/SKILL.md#tool-boundaries).

## Friendly dynamic properties

Property definitions depend on a record's parent. Discover them with
`discovery_get_fields(model="project.task", record_id=42)`, or before a task exists
with `property_field="task_properties", parent_id=7`. The response adds
`properties`, keyed by container field, with ordered definitions containing
`name`, `label`, `type`, optional `comodel`, and selection/tag `values` as
`{"name":"high","label":"High"}` choices. Separators are omitted.

Use the same friendly names in reads, changes and search domains. These are
illustrative arguments; IDs refer to ordinary records, never property definitions:

```json
{"model":"project.task","ids":[42],"fields":["name","properties.task_properties"],"max_return_bytes":null}
```

Each result record contains `properties.task_properties`, for example
`{"priority":"high","estimated_effort":3.5,"channels":["email"]}`. A field path
such as `properties.task_properties.priority` selects one value. Search results
and downloaded artifacts have the same projection. Calls without a `properties.`
field path retain their raw representation.

<!-- atlas: base/properties-unset-value-shapes -->
When a property entry matches its definition but omits `value`, friendly
reads return `null` for scalars (including booleans) and `[]` for tags and
many2many. A boolean returned as `false` stays `false`, even when Odoo 18 uses
it for an unset boolean. Supplied defaults and zero values are preserved.
Missing entries, mismatched definitions and malformed values still fail validation.

For an authorized creation, supply ordinary values and friendly properties together:

```json
{"model":"project.task","values":{"name":"Plan launch","project_id":7},"properties":{"task_properties":{"priority":"high","estimated_effort":0,"channels":[]}}}
```

<!-- atlas: base/properties-create-defaults-and-clearing -->
`record_create` accepts optional `properties` alongside required ordinary
`values`. Supply each container's positive definition-parent ID in `values`;
implicit parent defaults are unsupported for friendly creation. Nonempty containers
are validated together before one create RPC. Omitted properties retain Odoo's
defaults; `null` clears and valid false/zero/empty values are sent without being
replaced by defaults. Odoo can normalize them on storage (for example, an empty
char property reads back as `null`).
Raw property containers cannot be mixed with friendly creation. Creation remains
single-record and returns the existing `id` and `web_url` envelope. A lost create
reply must never be retried automatically; inspect actual Odoo state first.
Definitions can change after preflight; creation is not an atomic schema snapshot.
If readback fails, inspect the existing record with the raw container field
(for example, `fields=["task_properties"]`). Never repeat creation to fix a read.

```json
{"model":"project.task","ids":[42],"properties":{"task_properties":{"priority":"normal","estimated_effort":null}}}
```

`record_update` accepts this `properties` argument alongside optional ordinary
`values`. Supplied property keys are sparse changes; omitted keys remain unchanged,
`null` clears, valid false/zero/empty values are preserved, and tag/relation lists
replace that property's list. Property changes initially require exactly one
record and a nonempty change set. Mixed ordinary/property changes must produce one
Odoo write; changing the definition parent in the same call is rejected. No
automatic uncertain-write retry or atomic read/merge guarantee is provided.

```json
{"model":"project.task","domain":[["project_id","=",7],["properties.task_properties.priority","=","high"]],"fields":["name","properties.task_properties.priority"],"limit":20,"max_return_bytes":null}
```

Friendly predicates require a plain conjunction of leaves and one positive parent
equality for each property container. OR/NOT domains are unsupported. MCP resolves
names and option values, then compiles native Odoo
predicates before ordering, offset and limit. Unsupported operators, property
ordering and ambiguous scopes fail rather than filtering a returned page.
`count` remains the returned page length.

Boolean predicates support `=` and `!=`; numbers, dates and datetimes also support
comparisons. Text supports equality and `ilike`/`not ilike`. Selections and many2one
support equality and `in`/`not in`. Tags and many2many predicates are unsupported
because native array semantics differ between Odoo versions.

Names derive from labels using Unicode normalization, case folding and underscores
for punctuation/whitespace. They are scoped to a parent/container, and choices to
their property. Calls use the `en_US` naming context. Renames require rediscovery;
there is no persistent alias registry. Unknown or ambiguous names fail with friendly
diagnostics rather than exposing Odoo's opaque property/option IDs. Readable children
do not grant access to their definition parent. Read/merge/write cannot preserve
hidden stored keys or prevent concurrent lost updates and moves after preflight.

## Field audience

With [field audience metadata](../README.md#field-audience-metadata)
configured for the database, `discovery_get_fields` and `document_schema` add `audience` alongside
the native `fields`. It reports the scan status, coverage and positive evidence
for visible fields. A fresh, covered scan labels the remaining fields
`no-known-exposure` within that coverage. An uncovered model returns
`not-covered`.

Successful `record_create`, `record_update` and `document_save` calls add advisory
`audience_warnings` for written fields with positive evidence. Evidence
identifies the source and marks template and ORM group conditions.
Stale warnings retain the last verified evidence for covered models.
A task write also reports `audience.status` if the manifest is stale or unavailable.

After a restart, evidence stays `unavailable` until the scanner verifies the
database UUID. If a later scan fails or the last successful check is at least
ten minutes old, previously verified evidence is `stale`. When the scanner
detects a different database UUID, the server stops using the old evidence
even if it cannot save the replacement.

Version 1 covers Odoo 18 task token pages. Version 2 lists the surfaces
scanned per model on Odoo 18 and 19. Token links can expose the task body
and link preview even in employee-only projects.

<!-- atlas: project/task-token-page-description -->

Mail templates, QWeb reports and tracked fields indicate potential exposure.
The scanner does not verify
recipients, subscriptions or message subtypes. Public evidence covers only
anonymous attachment payload downloads when the attachment is public
(`when.public` is true). The server does not evaluate that condition.

## Private result delivery

`record_search` and `record_read` select data exactly as before. Their
`max_return_bytes` argument controls how the result reaches the caller:

- Default `65536` (64 KiB). Results up to this many compact UTF-8
  JSON bytes arrive inline. Larger results return only a private JSON artifact receipt.
- `0`: always return an artifact receipt, including for an empty result.
- A higher or lower nonnegative integer: set the inline byte threshold for this call.
- `null`: disable the byte threshold and explicitly return the full result inline.

The threshold counts the entire normal result object, including `records`,
`web_urls`, and search `count`, serialized without optional whitespace and with
UTF-8 characters unescaped. It excludes MCP envelopes and duplicated protocol
representations. Exactly-at-threshold results stay inline. The small artifact
receipt itself may exceed the threshold. It is a delivery switch, not truncation.

For a calculation, use the usual query and keep rows out of context:

```json
{"model":"res.partner","fields":["name","country_id"],"domain":[["active","=",true]],"limit":1000,"order":"id asc","max_return_bytes":0}
```

For an intentionally inline lookup:

```json
{"model":"res.partner","ids":[7],"fields":["name"],"max_return_bytes":null}
```

The downloaded file is exactly the JSON object that would have been returned
inline: `{"records":[...],"count":N,"web_urls":{...}}` for search, and
`{"records":[...],"web_urls":{...}}` for read. Record fields, ordering, IDs,
permissions, `limit`, `offset` and domain semantics do not change. Delivery does
not fetch extra pages, do another read or request extra field metadata. A search
count still counts that selected page, not the entire matching population.

Artifact delivery requires [server storage configuration](exports.md). Small
inline results and `max_return_bytes=null` need no storage. An oversized result
without working storage returns a safe error; it never falls back to inline rows.
Under operator [inline delivery](exports.md#inline-delivery), every result is
returned inline up to `ODOO_ATTACHMENT_MAX_BYTES`, whatever `max_return_bytes`
says.
Artifact files exceeding 100 MiB fail safely; the explicit inline opt-out has no
artifact size cap. The tools read Odoo only, but can create a temporary stored copy,
so their annotations set `readOnlyHint=false` and `destructiveHint=false`.

Both tool text and `structuredContent` contain only the same artifact receipt,
never rows, base64 or an automatically dereferenced resource:

- `delivery="artifact"`, `artifact_id`: delivery mode and random opaque identity.
- `download_url`, `expires_at`, `expires_in_seconds`: HTTPS GET capability, UTC
  expiry and configured signing lifetime (default 3600 seconds). Signing occurs
  immediately before upload, so upload time consumes part of the lifetime. An
  already-expired upload fails. Credentials or objects can be revoked sooner;
  session credentials must outlast the URL.
- `format="json"`, `encoding="utf-8"`, `schema`: JSON result-envelope schema;
  `records` contains objects with the returned Odoo field values and shapes.
- `row_count`, `size_bytes`, `sha256`: selected row count, exact file length and
  SHA-256 of the stored JSON bytes.
- `retention_seconds`, `cleanup_grace_seconds`, `delete_after`: URL lifetime plus
  cleanup grace (default 5400 seconds), grace alone (default 1800 seconds), and UTC
  deletion eligibility. Retention starts from the completed upload's provider
  timestamp. A background sweep attempts deletion every minute and resumes after
  restart; downtime, errors or a long sweep can delay deletion.
- `source`: originating tool and model. This describes one tool result and does
  not claim that all matching records were extracted or that it is a snapshot.

Signed URLs are reusable bearer capabilities until expiry. Anyone holding one
can download that object without Odoo or MCP credentials. No artifact lookup,
listing or re-sign tool/resource is exposed. Keep receipts out of durable logs
and issue/evidence records. Pass the receipt directly to calculation code, stream
its URL into a workspace file, verify size/checksum and parse the JSON there.
Expose only requested summaries or explicitly bounded records. Do not download
through a tool that returns the response body to model context. The host controls
subsequent downloads/logging; live provider and client acceptance remains open in
[issue #22](https://github.com/godoo-dev/godoo-mcp-server/issues/22).

## Resources and guidance

| URI | Content and limits |
| --- | --- |
| `skill://index.json` | One Odoo skill and canonical topics with path, URL, title, description and `sections` (1-based heading `line` and `headings` array) |
| `skill://odoo/{path}` | Bundled topic Markdown; unknown paths return a Markdown not-found message |
| `odoo://model/{name}` | Model metadata from the cache scoped to authenticated Odoo UID, URL and database; absent entries return `model_not_found` |
| `odoo://action/{id}` | Placeholder returning `action_not_found`; use action tools |
| `odoo://menu/{id}` | Placeholder returning `menu_not_found`; use `discovery_list_menus` |

Start at `skill://odoo/SKILL.md` or `guidance_get()`. The curated topics cover schema,
field formats, queries, record changes, dynamic properties, chatter and activities,
plus Discuss and MIS Builder. Under `concerns/`, use `posted-entries.md`,
`clock-in-out.md`, `recurring-billing.md`, `product-variants.md` and
`time-entries.md` for their respective operations.
Use `concerns/documents.md` for document examples covering lead contacts, quotation
line allocations, project analytic accounts and task tags.
The old `modules/workflows.md` path still returns links to these six topics
through both `guidance_get` and `skill://odoo/modules/workflows.md`.
Search and discovery omit this migration guide.
The [bundle provenance](../src/godoo_mcp_server/skills/PROVENANCE.md) records adapted
sources and their CC0 dedication. Repository maintenance skills are separate.

The catalog cache is in-process, bounded to 32 entries with a one-hour TTL, keyed
by `(url, database, uid, schema_hash)`. Model-resource reads authenticate the user
and query only matching cached snapshots. Use `discovery_get_fields` for live
field metadata; it does not warm the catalog in this checkout. Restart discards
cache state. A resource miss does not establish that a model or addon is absent.

Guidance retrieval does not install a client-native skill or establish that a
client follows it. Current source, passing tests, published artifacts, hosted
runtime and actual client acceptance each need their own evidence.

## Chatter body format

`mail_post_message` and `mail_log_note` accept `body_format="md"|"html"|"txt"`
(default `md`). MCP converts Markdown to HTML before calling the client.
Markdown supports paragraphs, emphasis, lists, links, code, headings, quotes,
tables and strikethrough using basic HTML; line breaks are preserved. Raw HTML
inside Markdown is allowed for compatibility with existing HTML callers.
<!-- atlas: mail/chatter-html-body -->
<!-- atlas: mail/chatter-mention-attributes -->
Use `html` for explicit HTML and structured mention attributes. Odoo sanitizes
HTML; arbitrary tags, styling and attributes are not guaranteed to survive.
Use `txt` to preserve literal tags, Markdown characters and line breaks.
MCP escapes that text into HTML and uses the client's existing HTML posting API.
No format is inferred from the presence of `<`.

For example: `mail_log_note(model="res.partner", res_id=42,
body="**Review**\n\n- Check totals", body_format="md")`.
This changes content formatting only; audience and notification inputs retain
their meaning. No post-then-write workaround or automatic write retry is used.

<!-- atlas: mail/chatter-follower-notifications -->
`partner_ids` contains `res.partner` IDs, not user IDs. Resolve a user's
`partner_id` first. Explicit recipients do not restrict all notification delivery
to that list: followers, subtypes and target customizations can affect it.
<!-- atlas: mail/chatter-note-vs-message -->
<!-- atlas: mail/chatter-note-explicit-recipients -->
`is_internal=true` selects the internal-note subtype intended for internal
audiences; target permissions and Odoo behavior determine visibility. Neither
posting tool guarantees email delivery or zero notifications. `mail_log_note`
has no recipient-list input; choose `mail_post_message(is_internal=true)` when
the authorized note needs explicit partners. A denial does not authorize trying
another tool, and a lost reply needs independent readback before any retry.

Older installations without `body_format` may escape HTML. Inspect the delivered
schema before posting formatted content and report a mismatch; changing a stored
message afterward does not correct notifications already sent.
