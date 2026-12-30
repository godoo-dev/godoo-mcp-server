# Develop the operational MCP server

Use Node 24.22.2 with corepack, uv and the committed lockfiles. pnpm 11.1.3
comes from `packageManager` through corepack and `just` from the `rust-just`
devDependency; after `corepack pnpm install --frozen-lockfile`, run recipes with
`corepack pnpm exec just <recipe>`.
The independent Odoo acceptance driver uses Python 3.14.7 and uv 0.12.5;
its separate frozen project lives in `tests/acceptance/`. Python is not part of
the deployed MCP runtime.

```sh
pnpm install --frozen-lockfile
pnpm check
node --test .github/testing/candidate.test.mjs
```

`pnpm check` runs strict TypeScript, Biome, runtime builds and Vitest. `just lint`
adds Ruff format and lint for `tests/acceptance`. Complexity is blocking: Biome
`noExcessiveCognitiveComplexity` at its default 15, Ruff `C901` at 10.
`just setup-nav` sets up semantic navigation (Claude Code TypeScript LSP plugin,
Serena for Codex).
Tests cover public schemas, friendly properties, storage signatures and rollback,
request isolation and the actual built Worker in Miniflare without `nodejs_compat`.
`just r2` selects storage/artifact/native Worker checks. OpenSSL is required by
the disposable TLS S3 adapter. Live provider permissions and expiry remain rollout
acceptance. For documentation-only edits, check affected links and `git diff --check`.

## Full check

The full check needs Docker and an empty directory outside the checkout:

```sh
just check "$dir"
```

It runs these stages in order and stops at the first failure; each stage can
also be run on its own while diagnosing:

```sh
just offline "$dir/offline"
just package "$dir/candidate" local "$dir/offline"
just image "$dir/candidate"
just odoo "$dir/candidate" 18
just odoo "$dir/candidate" 19
just archive "$dir/candidate"
```

`offline` runs the commands above plus the real-HTTP probe against the built
server. The package step consumes that build, packs one npm tarball, installs it
in a consumer outside source and drives real Streamable HTTP. The Dockerfile
installs that exact tarball into a pinned non-root Node image. Each Odoo major
runs the full external acceptance suite through source, installed package and
the same candidate image, provisioning only disposable Odoo and Postgres
containers. The archive stage checks hashes, reports, observed majors and
teardown, then reloads the same image archive. Empty or skipped suites, wrong
majors and unavailable Docker fail.

The candidate manifest records version, lock and tool identities, and bundle,
tarball and image hashes; later source changes invalidate it, and release
promotion uses only the candidate built from the selected tagged commit. Stage
commands live in `justfile`; compiler, fixture and candidate support lives under
`.github/`. Never prune the shared Docker daemon or delete another run's
resources.

## Guidance workflow acceptance

The external Python MCP SDK drives a loopback MCP process and disposable Odoo.
The suite retrieves all guidance routes, resolves recipient partner IDs, posts
formatted chatter and independently reads back body/audience in Odoo. Admin and
portal callers demonstrate actual permission differences and correlated denials.
The acceptance driver is a separate implementation and imports no production MCP
Python code. It also verifies friendly property creation and real private downloads.

Interrupted-write cases forward real Odoo mutations and withhold only replies.
Dropped replies, caller disconnects, process replacement and SSE keepalive each
require independent readback of exactly one committed row and one forwarded write.
Do not retry a possibly committed mutation to obtain a successful reply.

These checks establish the server-owned behavior from
[issue #18](https://github.com/godoo-dev/godoo-mcp-server/issues/18).
They do not establish whether an external model chooses to consume guidance,
product-specific confirmation UI, email delivery or browser rendering. Such trials
need their own authority, client/version identity and independent observations.
No model subscription or real Odoo credentials are needed for required CI.

## Source map

| Path | Responsibility |
| --- | --- |
| `src/ts/server.ts` | Stateless MCP registration, credentials, request IDs, safe errors and telemetry |
| `src/ts/tools.ts`, `catalog.ts` | Odoo operations and target/user-scoped discovery |
| `src/ts/properties.ts` | Friendly aliases, codecs, projections, preflight and scoped domains |
| `src/ts/artifacts.ts`, `storage.ts` | Private delivery, signing, rollback and durable cleanup |
| `src/ts/node.ts`, `worker.ts` | Node/container and native Workers lifecycle adapters |
| `src/ts/tool-contracts.json` | Advertised contracts retained from the Python implementation |
| `src/ts/guidance.ts` | Guidance manifest, bundling and discovery |
| `src/godoo_mcp_server/skills/` | Preserved consumer Markdown, provenance and CC0 license |
| `tests/acceptance/` | Independent frozen Python SDK/Testcontainers acceptance |
| `.github/testing/candidate.mjs` | Candidate identity, proof gates and promotion checks |
| `.github/build/` | Runtime bundling |
| `justfile`, `.github/workflows/` | Check and stage commands, and CI orchestration |

Adding a guidance file alone does not expose it: a topic also needs an entry in
the manifest in `src/ts/guidance.ts` and a link from the bundle entrypoint.
Preserve the manifest, package paths, provenance and distinct documentation
license.

## Packaging and client dependency

`package.json` defines `@godoo-dev/mcp-server`, the `godoo-mcp-server` CLI and
portable core/Worker exports. `.github/build/build.mjs` bundles runtime dependencies into
`dist/index.mjs`, `dist/index-node.mjs`, `dist/node.mjs` and `dist/worker.mjs`; installation needs no runtime
package resolution. The Node bundle includes its AWS credential provider chain.
The Worker bundle uses native Web APIs and the `enable_request_signal`
compatibility flag. A quiet native SSE connection may report peer disconnection
on its next 15-second heartbeat; native tests distinguish that cancellation from
the longer operation timeout. `wrangler.jsonc` schedules cleanup every minute.

The lockfile resolves `@godoo-dev/client` to 0.11.2 from npm. Its native
request-local `fetch` option lets MCP propagate timeouts and caller cancellation
to Odoo without changing the global `fetch`.

Friendly property preflight freshly loads definitions, encodes all
containers and only then dispatches the final mutation. This does not make the
preflight reads and write atomic.

## CI and release configuration

The [CI workflow](../.github/workflows/ci.yml) runs on PRs targeting main, pushes
to main and manual/reusable invocations. It runs the stages of `just check`, one
step per stage, across four jobs:

- `build` runs offline, package and image once, then passes the candidate and
  `dist/` on as one tar artifact.
- `odoo` runs each Odoo major in parallel. Its matrix mirrors `odoo_majors`.
- `validation` adds both majors' proofs to the candidate, runs `archive` and
  uploads `tested-candidate`.
- `required` is the stable protected check. It fails unless all three jobs
  succeed.

A newer push to a
PR cancels that PR's older run; runs on main, manual runs and publish
revalidation each get their own concurrency group and are never cancelled by
another run. Local runs do not establish hosted permissions, protections or
registry acceptance.

`publish.yml` accepts an optional full `candidate_sha`. When supplied, the release tag must peel to that commit before qualification.

The [manual publish workflow](../.github/workflows/publish.yml) resolves a
version-matching tag reachable from main and validates that immutable source.
`publish=false` is the default. Promotion verifies candidate identities and checks
registry collisions before writes, then consumes the tested tarball and image
archive without recompilation. Existing registry bytes are accepted only when
identity matches; preserve a partial release's candidate before recovery.
No merge or passing check grants publication, deployment or business-write authority.

`server.json` describes the npm package and image to the official MCP Registry.
It repeats the `package.json` version in its top-level `version`, the npm
`version` and the image tag. Update all three when preparing a release. Its
`name` must equal `mcpName` in `package.json` and the
`io.modelcontextprotocol.server.name` label in the [Dockerfile](../Dockerfile).

After npm and GHCR promotion succeeds, the publish workflow's `mcp-registry` job
validates the tagged `server.json` and publishes it to the official MCP Registry.
It uses a checksum-pinned `mcp-publisher` and GitHub OIDC, with no stored secret.
An identical active version is accepted; different content for a published version
fails. The job does not fail the run, so check its own result. To retry it,
re-run only that job once the GitHub Release exists, within GitHub's 30-day limit.

`main` remains the sole long-lived integration/release branch. Changes arrive on
it as commits published from the development hub, and a pull request opened here
is closed automatically. Preserve unique, dirty, active and ambiguous worktrees; release cleanup needs
separate authority and inspection. Maintainers keep work and deferred
observations in the development hub this project is developed from, through that
hub's capture procedure; bug reports and requests from outside belong in this
repository's issues. [Ownership](ownership.md) says where project knowledge
belongs.

`.scratch/` (agent working material) is git-ignored.
