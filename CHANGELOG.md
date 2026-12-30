# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Releases now publish `server.json` to the official MCP Registry with GitHub
  OIDC, after the npm package and image are published.

## [0.8.5]

### Added

- npm keywords, homepage, issue tracker, author and `mcpName`, and OCI image
  labels, so registries can describe the package and image and verify who owns them.
- Discovery manifests for the official MCP Registry (`server.json`), Glama
  (`glama.json`) and Smithery (`smithery.yaml`).

## [0.8.4]

### Changed

- Updated dependencies to `@godoo-dev/client@0.13.3` and
  `@godoo-dev/testcontainers@1.1.8`.

### Fixed

- Sign-in now reports `auth_server_error` with "Odoo authentication could not
  complete; check the database name and the Odoo server" when Odoo answers with
  a server error, such as a wrong database name or a database outage. It
  previously reported `auth_failed`, which now means only that Odoo refused the
  login.

## [0.8.3]

### Fixed

- Sign-in now reports `auth_connection_failed` when Odoo is unreachable, returns
  an HTTP error such as 502, or sends an invalid RPC response. A refused login
  still reports `auth_failed`.
- `record_create`, `record_update` and `document_save` check readonly fields and
  nested relation commands even with `validate=false`. Raw commands require
  three positions. Direct invoice creation can set readonly `account.move.move_type`.
- Removed the incorrect safety guard claim from `model_call`.

## [0.8.2]

### Changed

- Updated bundled Odoo 19 guidance for `mail/activities` (explicit `user_id`
  when an assignee is needed) and `discovery_list_menus` (menu search visibility
  changes on Odoo 19).
- Updated dependencies to `@godoo-dev/client@0.12.0`,
  `@godoo-dev/testcontainers@1.1.4`, and `godoo-py` `0.6.3` (`godoo-client`,
  `godoo-testcontainers`).

### Fixed

- Fixed Odoo 19 numeric (`integer`/`float`) dynamic property clearing in
  `record_update` to send `null` instead of `false`, while preserving `false` on
  create and in domains.

## [0.8.1]

### Fixed

- `model_call` on a method that returns `None` in Odoo now returns
  `{"result": null}` instead of reporting an unknown write outcome
  (`unknown_write`), after adopting `@godoo-dev/client` 0.11.2.
- Corrected bundled guidance on scheduled-activity type defaults and archive
  writes, and the `action_execute_action` description, which now states that
  `result` is `false` when the server action produces no action.

## [0.8.0]

### Added

- Read version 2 audience metadata on Odoo 18 and 19 while retaining version 1
  support. Writes now warn about possible exposure through mail templates, reports,
  change tracking or public attachments across covered models.
- Search bundled guidance with `guidance_search` and browse section headings
  and line numbers in `skill://index.json`.

### Changed

- Split module workflows into six topics under `concerns/`. The old tool and
  resource path returns a migration guide. `guidance_get` lists all supported paths.

## [0.7.1]

### Added

- Document workflows for CRM leads, quotations, projects and tasks, including
  how to check analytic allocations and project accounts.

## [0.7.0]

### Added

- Read and save nested records with `document_read`, `document_search_read`,
  `document_schema` and `document_save`. Saves validate fields by default.

### Fixed

- Friendly reads and updates accept unset properties when Odoo 19 returns a
  matching property entry without a `value` key.

### Removed

- **Breaking:** Retired Code Mode, including `code_execute`, `code_reference`,
  `skill://sdk/`, `ODOO_CODE_POLICY`, the `Runtime.executeCode` hook and the
  `./code-node` export. For an early metadata scan, use
  `godoo-mcp-server refresh-metadata`.

- **Breaking:** Removed `/webdav` on Node and Cloudflare Workers, including
  `ODOO_WEBDAV_MODE` and `X-Odoo-Webdav-Mode`. For file access to Odoo records,
  use the [godoo-rclone backend](https://github.com/godoo-dev/godoo-rclone).

## [0.6.0]

### Added

- `ODOO_EXPORT_PROVIDER=inline` returns results in the tool result instead of
  private storage, for clients or gateways that keep binary and large results
  out of model context. `attachments_download` returns an inline receipt and
  one embedded resource block carrying the bytes; `record_search`,
  `record_read` and `code_execute` return their results inline regardless of
  `max_return_bytes`. `ODOO_ATTACHMENT_MAX_BYTES` caps inline attachments and
  record results. Unset or unrecognized providers still fail safely without
  storage.

## [0.5.1]

### Fixed

- Accept stateless MCP `2025-03-26`, `2025-06-18`, and `2025-11-25` clients
  alongside `2026-07-28` (`legacy: "stateless"` and explicit
  `supportedProtocolVersions`), fixing HTTP 400 (`-32022`) `initialize`
  rejections for MCP v1 clients such as Claude Code.

## [0.5.0]

## [0.4.0]

### Changed

- Record links in `web_url` / `web_urls` now come from `@godoo-dev/client`'s
  `formatRecordUrl` (`/mail/view?model=…&res_id=…`) instead of the hand-rolled
  `/web#model=…&id=…` helper, which is removed. Records whose model or ID cannot
  form a valid link are omitted rather than failing the call.
- Adopt `@godoo-dev/client` 0.10.0, `@godoo-dev/introspection` 0.3.1 and
  `@godoo-dev/testcontainers` 1.1.0.
- **Breaking:** `attachments_upload` no longer accepts `content_base64`; file
  bytes never pass through MCP. Supply exactly one of `upload_key` (from
  `attachments_upload_prepare`) or `source_url`, a caller-owned HTTPS URL the
  server fetches. It returns `id`, `size_bytes` and `sha256`.
- `attachments_download` accepts an optional `upload_url`: the server PUTs the
  bytes there with the attachment `Content-Type` and returns an external receipt
  instead of a managed download URL. Its annotations now mark it destructive
  because the PUT overwrites the caller's destination. Missing attachments return
  `attachment_not_found`; oversized attachments are refused before their content
  is read.
- `attachments_download`, `attachments_upload` and `attachments_upload_prepare`
  publish strict output schemas.
- Conditional `"."` package export now routes Node consumers to `dist/index-node.mjs`
  so `createHandler` defaults to the DNS-pinned external transport, while
  `workerd`/`worker`/`browser`/`default` stay on `dist/index.mjs`.

### Added

- `attachments_upload_prepare` issues a short-lived presigned PUT URL and a
  random staging key under `uploads/v1/`; staged objects are deleted after the
  attachment is created, and the cleanup sweep removes abandoned ones.
- `ODOO_ATTACHMENT_MAX_BYTES` bounds attachment transfers in both directions
  (default 100 MiB on Node, 25 MiB on Workers, never above 100 MiB).
- `ODOO_UPLOAD_URL_TTL_MINUTES` sets the upload URL lifetime (default 15, 1–60).

### Security

- Caller-supplied `source_url` and `upload_url` must be HTTPS without
  credentials. Loopback, private, link-local, CGNAT, unique-local, unspecified,
  `.local`, `.internal` and single-label hosts, including numeric and IPv4-mapped
  forms, are refused, redirects are never followed and URLs are not echoed in
  errors or logs. Node resolves the hostname once, requires every answer to be
  public and connects to the validated address. Workers cannot pin DNS answers,
  so a hostname that resolves to a private address remains a residual risk there.

## [0.3.1] - 2026-11-20

Version 0.3.0 was tagged but never published.

### Added

- Served Discuss, module workflow and MIS Builder guidance with schema discovery,
  bounded operations and outcome checks.

### Changed

- MCP now bundles the published Godoo client 0.9.0 and introspection 0.3.0.
  Odoo acceptance tests use Godoo testcontainers 1.0.1 with the same client.

- Clarify served guidance for record relations, chatter recipients, activity defaults and tool boundaries.

### Fixed

- Added the package repository URL so npm can verify release provenance.

## [0.2.0] - 2026-10-31

### Changed

- Adopt production PyPI `godoo-client==0.4.0` with a frozen registry lock.
- Target MCP 2026-07-28 and independent stateless HTTP requests.
- Format chatter bodies as Markdown, HTML or literal text.
- Deliver oversized record results through private artifact storage.
- Qualify installed wheels and exact images against Odoo 18 and 19 before promotion.

### Added

- General `model_call` tool for invoking installed Odoo model methods with native
  arguments, request context and unchanged results.
- Friendly dynamic property names and choices through existing discovery, read,
  update and scoped search tools, including sparse single-record changes.
- Friendly properties during record creation, with parent-specific preflight,
  defaults, explicit clears and uncertain-write handling.

## [0.1.0] - 2026-06-03

### Added

- Stateless Streamable HTTP MCP server built on `fastmcp` and `uvicorn`
- Raw Odoo primitives exposed as MCP tools:
  - `record.*` — search, read, create, update, delete records
  - `discovery.*` — list models, get fields, list menus
  - `users.*` — whoami, search users
  - `mail.*` — post message, log note, list messages, schedule activity, list activities, mark activity done
  - `action.*` — execute action, list actions
  - `attachments.*` — list, upload, download attachments
- Skill Markdown files served as MCP Resources for agent discovery
- Per-request credential resolution from `X-Odoo-*` request headers with `ODOO_*` environment variable fallback
- In-process LRU + TTL catalog cache with schema-hash invalidation
- Docker image based on `python:3.14-slim` (`ghcr.io/godoo-dev/godoo-mcp-server`)
- `pip install godoo-mcp-server` installable package with `godoo-mcp-server` console script
- `/healthz` unauthenticated health check endpoint
