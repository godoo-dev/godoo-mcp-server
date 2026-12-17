# godoo-mcp-server

Operational MCP access to Odoo through record, discovery, chatter, activity,
action, attachment, general model-method and user tools, native sandboxed client/introspection Code Mode, plus bundled workflow
guidance. The TypeScript server uses `@godoo-dev/client` and each caller's Odoo permissions.

This is the operational Odoo MCP. The commercial OAuth/SSO gateway is a separate product.
The public [organization overview](https://github.com/godoo-dev/.github/blob/main/profile/README.md)
describes the product family. This repository owns its source, documentation and
[GitHub work](https://github.com/godoo-dev/godoo-mcp-server/issues); see
[project ownership](docs/ownership.md). Normal use does not require fetching the
organization overview.

## Run from source

Use Node 24+ with corepack (`corepack pnpm` provides pnpm 11.1.3). From the checkout root:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
HOST=127.0.0.1 PORT=8000 corepack pnpm start
```

The Streamable HTTP endpoint is `/mcp`, record attachments are served over
WebDAV at `/webdav/<model>/<id>/`, and `/healthz` is an unauthenticated health
check. Supply Odoo credentials on each MCP or WebDAV request, or set the
environment variables below before starting the server. The CLI also accepts
`--version`.
Package installation uses `npm install -g @godoo-dev/mcp-server`; confirm the selected
published version separately from this checkout.

## Credentials and network boundary

Each nonempty request header overrides its environment fallback:

| Credential | Header | Environment fallback |
| --- | --- | --- |
| Odoo origin | `X-Odoo-Url` | `ODOO_URL` |
| Database | `X-Odoo-Database` | `ODOO_DATABASE`, then `ODOO_DB` |
| Username | `X-Odoo-Username` | `ODOO_USERNAME`, then `ODOO_USER` |
| Password/API key | `X-Odoo-Password` | `ODOO_PASSWORD` |

Missing credentials produce HTTP 401 with the missing field names. Odoo
authenticates supplied credentials when a tool opens its client. This server
does not authenticate an external identity, issue tokens or implement OAuth.
Any caller reaching it can supply an Odoo target and credentials, or use configured
fallback credentials. Restrict ingress to trusted callers; a managed gateway must
enforce identity and replace caller-supplied credential headers.

`HOST` defaults to `0.0.0.0` and `PORT` to `8000`. The [Dockerfile](Dockerfile)
installs the candidate npm tarball and runs as a non-root user. Use the
[native candidate checks](docs/development.md#native-candidate-checks) to prepare its
build context. Its health check probes port 8000;
configure a matching probe when overriding the container port.

## Native Cloudflare Workers

`dist/worker.mjs` uses native Web APIs without `nodejs_compat`. The checked-in
`wrangler.jsonc` selects that bundle, enables incoming request cancellation and
configures a minute-based scheduled cleanup handler. Build with `pnpm build`;
use `pnpm exec wrangler dev` for local development. Before an authorized deployment,
set the account-specific R2 bucket and endpoint, and supply secrets through Wrangler.
No deployment is performed by the build or CI.
Workers can detect a disconnected quiet SSE caller on the next heartbeat
(up to 15 seconds); the operation timeout remains a separate upper bound.

The `EXPORTS` R2 binding handles native object operations. Download URLs still
need `ODOO_EXPORT_BUCKET`, `ODOO_EXPORT_ENDPOINT`, `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY`: an R2 binding alone cannot issue external signed URLs,
including the PUT URLs from `attachments_upload_prepare`.
Workers accepts string configuration through its bindings; use
`GOOGLE_SERVICE_ACCOUNT_KEY` rather than a mounted file for GCS. Node additionally
supports the AWS default credential provider chain and mounted GCS key files.
Choose S3 or GCS explicitly to use those providers even when an R2 binding remains.

## Native Godoo Code Mode

`code_reference` discovers SDK signatures and examples. `code_execute` runs an async
JavaScript body with the native Godoo client and Introspector inside a fresh WASM
sandbox. Each actual RPC is checked against operator-controlled target/user/effect
grants in `ODOO_CODE_POLICY`; no policy means no RPC authority. Guest code cannot
access credentials or grant itself writes. Inspect the returned ledger before
following up on mutations; there is no automatic replay or multi-RPC rollback.
See [Code Mode authorization, examples and limits](docs/api.md#server-side-code-mode).
Final results use the same inline/private-storage delivery described below,
including operator inline delivery.

## Field audience metadata

The Node server uses a matching `@godoo-dev/introspection` build that provides
`odoo-introspect audience-manifest`. A locally packed build works in a
container with the package installed. Configure one Node server per private
persistent directory:

| Environment variable | Value |
| --- | --- |
| `ODOO_METADATA_DIR` | Absolute directory owned by the server UID with mode `0700` |
| `ODOO_METADATA_EXECUTABLE` | Absolute path to `odoo-introspect` |
| `ODOO_METADATA_URL` and `ODOO_METADATA_DATABASE` | Odoo base URL and exact database |
| `ODOO_METADATA_USERNAME` and `ODOO_METADATA_PASSWORD` | Dedicated login with access to the database UUID, installed modules, task fields and combined QWeb views |

Store the scanner credential in deployment secrets. Stock Odoo Settings grants
these reads alongside broader access. Keep the scanner UID out of Code Mode
policy targets and use a separate default MCP login.

Enqueue as the server UID with `docker exec <container> godoo-mcp-server refresh-metadata`.
For Code Mode, set `"refreshMetadata": true` for the operator's authenticated
target in `ODOO_CODE_POLICY`:

```json
{"code":"return await refreshMetadata();","effects":["mutate"],"max_return_bytes":null}
```

The background job writes the private `audience.json` manifest, which is also
readable by the client libraries. The server checks freshness periodically and
rechecks the database identity after restarting. See [field discovery and
write responses](docs/api.md#field-audience).

## Configure artifact storage

Set storage variables in the server process environment (or the deployment's
container environment and secret settings), alongside the Odoo credentials above.
The server does not load a `.env` file automatically.

`record_search` and `record_read` return private JSON download URLs when their
result exceeds `max_return_bytes` (default **500 UTF-8 JSON bytes**). Use `0` to
always request a URL, or `null` to return the full result inline. Small inline
results need no storage; an oversized result without working storage fails safely.
Unless the operator selects inline delivery (below), attachment bytes never pass
through MCP JSON-RPC tool messages (direct HTTP attachment transfers use
[WebDAV](#webdav-record-attachments)).
`attachments_download` uses this storage
for nonempty attachments, returning a signed URL and file metadata, unless the
caller supplies its own `upload_url`. `attachments_upload_prepare` issues a
short-lived presigned PUT URL for staging an upload; `attachments_upload` then
takes its `upload_key`, or a caller-owned `source_url`. See
[attachment transfers](docs/exports.md#attachment-transfers).

`ODOO_ATTACHMENT_MAX_BYTES` bounds attachment transfers (default 100 MiB on Node,
25 MiB on Workers, never above 100 MiB).

Behind an MCP client or gateway that stores binary and large tool results
outside model context, set `ODOO_EXPORT_PROVIDER=inline` instead of a bucket.
Results then come back in the tool result itself, up to
`ODOO_ATTACHMENT_MAX_BYTES`; see [inline delivery](docs/exports.md#inline-delivery).

`ODOO_UPLOAD_URL_TTL_MINUTES` sets the upload URL lifetime (default 15, range
1–60).

Caller-supplied URLs must be public HTTPS without credentials; private, loopback,
link-local and internal addresses are refused and redirects are not followed.
Node pins each connection to a validated DNS answer. Workers cannot pin DNS, so
on Workers a public hostname whose DNS points at a private address is a residual
risk; deploy where such addresses are unreachable or keep to managed staging.

For **Cloudflare R2** storage:

```sh
export ODOO_EXPORT_PROVIDER=r2
export ODOO_EXPORT_BUCKET=private-exports
export ODOO_EXPORT_ENDPOINT=https://YOUR_ACCOUNT_ID.r2.cloudflarestorage.com
export ODOO_EXPORT_URL_TTL_MINUTES=60
export ODOO_EXPORT_CLEANUP_GRACE_MINUTES=30
# Supply AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY through deployment secrets.
godoo-mcp-server
```

Create a private bucket and a bucket-scoped R2 S3 API key with object read/write,
delete and list access. Use the account's S3 endpoint; keep public access disabled.
R2 uses region `auto` and path-style addressing automatically.

| Provider | Server configuration | Credentials supplied privately |
| --- | --- | --- |
| R2 | `ODOO_EXPORT_PROVIDER=r2`, `ODOO_EXPORT_BUCKET`, `ODOO_EXPORT_ENDPOINT` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` |
| S3 | `ODOO_EXPORT_PROVIDER=s3`, `ODOO_EXPORT_BUCKET`, `AWS_REGION` | AWS key pair, optional `AWS_SESSION_TOKEN`, or supported workload identity |
| GCS | `ODOO_EXPORT_PROVIDER=gcs`, `ODOO_EXPORT_BUCKET` | `GOOGLE_SERVICE_ACCOUNT` pointing to a mounted signing service-account JSON file, or `GOOGLE_SERVICE_ACCOUNT_KEY` containing that JSON |

For S3-compatible services, `ODOO_EXPORT_ENDPOINT` accepts a reachable HTTPS API
endpoint. Downloads must be reachable from the caller's calculation environment.

The timing settings are optional: URL lifetime defaults to **60 minutes** and
cleanup grace to **30 minutes**. Objects become eligible for deletion after
**90 minutes** by default; Node sweeps every minute and resumes after restart; Workers uses the configured scheduled trigger.
URLs are reusable bearer links until expiry. Expiring a URL does not delete its
object. See [private result delivery](docs/exports.md) for permissions, cleanup
limits and download examples.

## WebDAV record attachments

`/webdav/<model>/<id>/` exposes a single Odoo record's binary attachments over
WebDAV on both Node and Cloudflare Workers, reusing the same `X-Odoo-*` headers
(and `ODOO_*` environment fallbacks) and `ODOO_ATTACHMENT_MAX_BYTES` limit as
`/mcp`.

### Layout and methods

- **Detached files:** `/webdav/<model>/<id>/<filename>` — binary
  `ir.attachment` records on `(res_model, res_id)` with `res_field = false` not
  linked to any visible `mail.message` on that record. Supports `OPTIONS`,
  `PROPFIND` (`Depth: 0` or `1`; `infinity` is rejected with `403`), `GET`
  (including `Range`), `HEAD`, and in RW mode `PUT`, `DELETE`, and free-name
  `MOVE` within the same record's detached root.
- **Chatter-linked files:**
  `/webdav/<model>/<id>/<YYYY-MM-DD>-<mail.message.id>/<filename>` — grouped by
  visible `mail.message` records that have binary attachments (empty messages
  are omitted). Supports `OPTIONS`, `PROPFIND`, `GET`, `HEAD`, and in RW mode
  `DELETE` (unlinks the `ir.attachment`, removing it from every message sharing
  it). `PUT` and `MOVE` into or out of chatter directories are rejected.
- **Collisions and timestamps:** unique names stay clean; colliding names within
  the same bucket (or a detached file colliding with a chatter directory name)
  are disambiguated with the attachment ID (`invoice (123).pdf`). `PROPFIND`
  reads metadata only (never `datas`) and emits UTC `getlastmodified` and
  `creationdate` from `ir.attachment` and `mail.message`.
- **Unsupported mutations and concurrency:** `MKCOL` returns `403` when
  attempting to create a new collection and `405` (with `Allow`) when the
  target already exists. `MOVE` onto an occupied destination is rejected (`412`
  for
  `Overwrite: F`, `409` for `Overwrite: T`) rather than performing a non-atomic
  delete+rename. `PUT` and `MOVE` also reject filenames that collide with
  existing duplicate attachment base names (`409`). Because stock Odoo RPC runs
  listing/lookup and write/rename as separate calls, concurrent writers outside
  this request can still race between lookup and mutation.
- **Odoo visibility note:** stock Odoo stores message-attachment links only on
  `mail.message.attachment_ids`, which is filtered by the caller's Odoo user
  visibility. An accessible attachment linked only to a message hidden from that
  user appears under the detached root; Odoo's `ir.attachment` ACLs still govern
  every read and write.

### Read-only / read-write opt-in

WebDAV is **read-only by default** (`ro`) and fails closed on invalid settings
(`503` for invalid `ODOO_WEBDAV_MODE`, `400` for invalid `X-Odoo-Webdav-Mode`):

| `ODOO_WEBDAV_MODE` (config/env) | `X-Odoo-Webdav-Mode` (header) | Effective mode |
| --- | --- | --- |
| unset / empty / `ro` | unset / `ro` / `rw` | `ro` (hard ceiling; header cannot escalate) |
| `header` | unset / `ro` | `ro` |
| `header` | `rw` | `rw` |
| `rw` | unset / `rw` | `rw` |
| `rw` | `ro` | `ro` |

Enabling `ODOO_WEBDAV_MODE=header` or `ODOO_WEBDAV_MODE=rw` is an explicit
operator choice. Restrict ingress to trusted callers or a gateway that strips
and sets `X-Odoo-Webdav-Mode`, especially when fallback `ODOO_*` credentials are
configured.

### Mounting with `rclone`

Read-only browsing example using custom headers (recommended default):

```sh
rclone lsf :webdav: \
  --webdav-url http://127.0.0.1:8000/webdav/res.partner/42/ \
  --webdav-headers "X-Odoo-Url,https://odoo.example,X-Odoo-Database,prod,X-Odoo-Username,alice,X-Odoo-Password,api-key"
```

When mounting (for example with `rclone mount` or `rclone serve nfs`), pass
`--read-only` and set `--dir-cache-time` to `10s`–`30s`:

```sh
rclone mount :webdav: /mnt/odoo-partner-42 \
  --read-only \
  --dir-cache-time 30s \
  --webdav-url http://127.0.0.1:8000/webdav/res.partner/42/ \
  --webdav-headers "X-Odoo-Url,https://odoo.example,X-Odoo-Database,prod,X-Odoo-Username,alice,X-Odoo-Password,api-key"
```

- **Set `--dir-cache-time` to `10s`–`30s`:** each WebDAV HTTP request opens and
  closes a stateless Odoo session, so very short cache windows (such as `250ms`)
  generate frequent `PROPFIND` and authentication RPCs.
- **RW mount caveat with `rclone`:** `rclone`'s generic WebDAV backend issues a
  `DELETE` after a failed simple `PUT` (for example, an oversized overwrite or a
  rejected `PUT` into a chatter directory where `DELETE` is allowed). Keep
  mounts read-only unless writes are specifically needed.

## Use and develop

- [MCP API](docs/api.md): protocol, exact tool arguments and resource limits.
- [Private result delivery](docs/exports.md): R2, S3 and GCS configuration for record and attachment downloads.
- [Development](docs/development.md): checks, source layout, packaging and candidate validation.
- [Bundled Odoo guidance](src/godoo_mcp_server/skills/SKILL.md): consumer workflows,
  also available through `guidance_get()` and `skill://odoo/SKILL.md`.
  Topics include [Discuss](src/godoo_mcp_server/skills/mail/discuss.md),
  [module workflows](src/godoo_mcp_server/skills/modules/workflows.md) and
  [MIS Builder](src/godoo_mcp_server/skills/oca/mis-builder.md) for inspecting
  installed schemas, making scoped changes and checking their outcomes.
- [Guidance provenance](src/godoo_mcp_server/skills/PROVENANCE.md): adapted sources and licensing.
- [Maintainer skills](.agents/skills/): [verification](.agents/skills/mcp-verification/SKILL.md),
  [consumer guidance authoring](.agents/skills/mcp-guidance-authoring/SKILL.md),
  [knowledge placement and docs](.agents/skills/mcp-docs/SKILL.md) and
  [work capture](.agents/skills/mcp-capture/SKILL.md). These are not served to MCP consumers.
- [Changelog](CHANGELOG.md) and [license](LICENSE).

Tool annotations are hints, not write permission. Guidance cannot override client
policy; host/database names do not establish an environment's safety. These docs
describe this checkout's source, not an installed client version, published
artifact, deployed service or user acceptance.
