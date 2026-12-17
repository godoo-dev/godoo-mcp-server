# Configure private result artifacts

Configure an existing private bucket for artifact delivery from
[`record_search` and `record_read`](api.md#private-result-delivery). Their
`max_return_bytes` argument defaults to 500 bytes; larger results use storage.
`0` forces artifact delivery and `null` returns the full result inline. The server uses Web API storage adapters for uploads and temporary
signed GET URLs across R2, S3 and GCS. Workers can use a native R2 binding for object operations. Credentials are server configuration;
callers cannot select providers, buckets, object keys or credentials.
`attachments_download` uses the same configuration for every nonempty attachment.
Deployments behind a gateway that stores large results itself can use
[inline delivery](#inline-delivery) instead of a bucket.

The configuration below is a source-level setup example. No live provider or
deployed caller path has been qualified by this change.

## Bucket access and retention

Two optional server settings control the timing, in whole minutes:

- `ODOO_EXPORT_URL_TTL_MINUTES`: signed URL lifetime, default `60`; allowed range
  `1`–`10080` (the providers' seven-day signing limit).
- `ODOO_EXPORT_CLEANUP_GRACE_MINUTES`: time retained beyond the URL lifetime,
  default `30`; zero or a positive integer.

With the defaults, objects become eligible for deletion 90 minutes after upload.
Signed GET URLs remain reusable until expiry; they are not single-use links.
The signing clock starts immediately before upload. Retention starts from the
provider's completed-upload timestamp, so a slow upload cannot cause deletion
before the URL expires plus the configured grace. Receipts include `delete_after`.

Node lists its versioned `exports/v1/` and `uploads/v1/` namespaces at startup and every minute,
deleting eligible managed objects. Workers runs the same sweep through its
configured scheduled trigger. Each key records its original
retention duration; the provider timestamp completes the durable deadline.
Restarting the process or reducing the configuration does not shorten retention
for existing exports. Cleanup logs safe failure events and retries on later sweeps. Under normal operation deletion occurs within
roughly a minute of eligibility, plus sweep duration. Downtime or provider errors
delay deletion; overdue objects are retried after recovery. If you change buckets
or providers, keep cleanup running for the old bucket until its exports are gone.

Keep public access disabled and restrict the server identity to the selected
bucket's `exports/` and `uploads/` prefixes. It needs upload, read/sign, metadata, delete, and
prefix-scoped list permissions. No bucket creation or public ACL is requested. Use a dedicated,
unversioned export bucket; versioned buckets can retain older bytes after deletion.
Keep the bucket private even after URLs expire.

Optional bucket lifecycle rules can provide a coarse fallback during prolonged
downtime and abort incomplete multipart uploads. Their day-based/asynchronous
deletion is not the 90-minute cleanup mechanism. The server does not install or
inspect lifecycle rules. URL expiry itself does not delete data. The server holds bounded artifact bytes in memory and attempts to remove
this request's object after delivery failure or caller cancellation. Interrupted processes leave managed
objects for the next sweep; incomplete multipart uploads require the provider's
abort policy. Missing provider/bucket or invalid timing settings fail closed.

## Cloudflare R2

Use the R2 S3 API endpoint, rather than a public bucket URL or custom domain.
Supply an R2 API access key with the bucket scope described above through the
deployment's secret mechanism. Example nonsecret configuration:

```sh
export ODOO_EXPORT_PROVIDER=r2
export ODOO_EXPORT_BUCKET=private-exports
export ODOO_EXPORT_ENDPOINT=https://YOUR_ACCOUNT_ID.r2.cloudflarestorage.com
export ODOO_EXPORT_URL_TTL_MINUTES=60
export ODOO_EXPORT_CLEANUP_GRACE_MINUTES=30
```

Set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` privately. R2 selects region
`auto` and path-style addressing. The signed URL uses the same HTTPS endpoint
and must be reachable by the caller's calculation environment. No public access
or custom download gateway is required.

## Amazon S3

```sh
export ODOO_EXPORT_PROVIDER=s3
export ODOO_EXPORT_BUCKET=private-exports
export AWS_REGION=eu-west-1
export ODOO_EXPORT_URL_TTL_MINUTES=60
export ODOO_EXPORT_CLEANUP_GRACE_MINUTES=30
```

Supply private `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and, for
temporary credentials, `AWS_SESSION_TOKEN`, or, on Node, the AWS SDK default credential provider chain. Workers requires explicit key credentials.
Ensure credentials remain valid for the download lifetime. For another compatible
S3 service, set `ODOO_EXPORT_ENDPOINT` to its reachable HTTPS API endpoint.
It overrides the SDK's environment endpoint settings. Clear any inherited endpoint
variables when targeting Amazon's service directly. Anonymous signing is disabled.

## Google Cloud Storage

```sh
export ODOO_EXPORT_PROVIDER=gcs
export ODOO_EXPORT_BUCKET=private-exports
export ODOO_EXPORT_URL_TTL_MINUTES=60
export ODOO_EXPORT_CLEANUP_GRACE_MINUTES=30
export GOOGLE_SERVICE_ACCOUNT=/run/secrets/export-service-account.json
```

Mount a service-account JSON file with signing credentials and the required bucket
permissions. `GOOGLE_SERVICE_ACCOUNT_KEY` accepts the JSON through the secret
mechanism on both runtimes; mounted files are supported on Node only. A credential that can upload does not necessarily support
URL signing; a static OAuth bearer token alone is insufficient for this flow.
Anonymous signing is disabled.

## Download in calculation code

Have the host pass the receipt as a code input without persisting its signed URL
in evidence. This Python example assumes `receipt` contains that tool result and
`destination` is a workspace `pathlib.Path` selected by the calculation code:

```python
import hashlib
import urllib.request

digest = hashlib.sha256()
size = 0
try:
    with urllib.request.urlopen(receipt["download_url"], timeout=60) as response:
        with destination.open("wb") as output:
            while chunk := response.read(1024 * 1024):
                size += len(chunk)
                if size > receipt["size_bytes"]:
                    raise ValueError("Export size mismatch")
                digest.update(chunk)
                output.write(chunk)
    if size != receipt["size_bytes"] or digest.hexdigest() != receipt["sha256"]:
        raise ValueError("Export integrity check failed")
except Exception:
    destination.unlink(missing_ok=True)
    raise RuntimeError("Export download failed") from None
```

Do not print the receipt, URL, response body or dataset. Parse saved record JSON or
process the saved attachment in calculation code, returning only the requested
summary or bounded records. Choose `destination` yourself; do not treat the
attachment's `name` as a trusted filesystem path.
A successful download proves those bytes were reachable at that moment; it does
not prove expiry or access isolation. Before rollout, qualify the selected live
provider and host: checksum/count agreement, private access rejection without a
capability, a different object's rejection, bearer-access scope, actual configured
expiry, timed deletion/recovery, and absence of rows in the calling model's context.

## Inline delivery

`ODOO_EXPORT_PROVIDER=inline` is for deployments behind an MCP client or gateway
that stores binary and large tool results outside model context. It needs no
bucket; bucket, credential, TTL and grace settings are unused, no objects are
stored and the cleanup sweep does nothing. It is never selected implicitly: an
unset or unrecognized provider still fails safely when storage is needed.

- `record_search` and `record_read` return the normal result inline whatever
  `max_return_bytes` says. A result whose compact JSON exceeds
  `ODOO_ATTACHMENT_MAX_BYTES` fails with `export_failed`; it is never truncated.
- `code_execute` returns its final value inline; the sandbox already bounds it
  to 1 MiB.
- `attachments_download` without `upload_url` returns the receipt
  `{"delivery":"inline","id","name","mimetype","size_bytes","sha256","source"}`
  as `structuredContent` and as a text block, followed by one embedded resource
  block `{"type":"resource","resource":{"uri":"odoo://attachment/<id>/<name>","mimeType":...,"blob":<base64>}}`.
  The URI only identifies the file; it cannot be read back. With `upload_url`,
  the caller's PUT destination is used as before.
- Uploads still need managed storage for `upload_key`; `source_url` works.

The bytes reach the client: without a gateway that intercepts embedded resource
blobs, they enter the model's context. An inline download holds several copies
of the file in memory; on Workers (128 MiB isolates) set
`ODOO_ATTACHMENT_MAX_BYTES` to about 10 MiB rather than the 25 MiB default.

## Attachment transfers

With managed storage, attachment bytes never pass through MCP JSON-RPC tool
messages in either direction. For file access to Odoo records, use the
[godoo-rclone backend](https://github.com/godoo-dev/godoo-rclone).

`ODOO_ATTACHMENT_MAX_BYTES` bounds every MCP attachment transfer: default
100 MiB on Node and 25 MiB on Workers, and never above the 100 MiB artifact
limit.

### Downloads

`attachments_download(attachment_id=123)` uses the same private storage and
60 + 30 minute defaults for the original binary. Its receipt includes `id`,
`name`, `mimetype`, `size_bytes`, `sha256`, `download_url` and expiry/cleanup
information. Download the URL from calculation code and verify the checksum.
Storage is required for nonempty attachments unless the caller supplies
`upload_url`. Empty content returns `attachment_has_no_content`.
The signed response uses the attachment MIME type (or `application/octet-stream`)
and an attachment disposition with a safely encoded filename. Objects use random
`.bin` keys alongside record `.json` keys in the managed namespace; cleanup handles
both, including objects from earlier processes.

With `attachments_download(attachment_id=123, upload_url=...)` the server PUTs
the bytes, with `Content-Type` set to the attachment MIME type, to a URL the caller
already controls, such as its own presigned S3, R2 or GCS PUT URL. No managed copy
is created. The destination's access control is the caller's responsibility.

### Uploads

1. Call `attachments_upload_prepare`. It returns a presigned `upload_url`, an
   `upload_key`, `expires_at` and `max_bytes`.
2. PUT the raw bytes to `upload_url` before it expires.
3. Call `attachments_upload(name=..., res_model=..., res_id=..., upload_key=...)`.
   It returns `id`, `size_bytes` and `sha256`.

`ODOO_UPLOAD_URL_TTL_MINUTES` sets the upload URL lifetime: default `15`, range
`1`–`60`. Staging keys are `uploads/v1/<retention>/<64 hex>.bin`, where retention
is the upload TTL plus `ODOO_EXPORT_CLEANUP_GRACE_MINUTES`. The server deletes the
staged object after the attachment is created. If creation fails, the object stays
so the call can be retried before expiry; the cleanup sweep deletes abandoned
objects from `uploads/v1/` just as it does for `exports/v1/`.

A caller that already stores the file can instead pass `source_url`, an HTTPS URL
the server can GET. The server never deletes caller objects.

### Caller URLs

`source_url` and `upload_url` must be HTTPS without credentials. Loopback,
private, link-local, CGNAT, unique-local, unspecified, `.local`, `.internal` and
single-label hosts are refused, including numeric, trailing-dot and IPv4-mapped
IPv6 spellings. Redirects are never followed. Bodies are read with a running byte
count and abandoned as soon as they exceed the limit. URLs are never echoed in
errors or logs. On Node the server resolves the hostname once, requires every DNS
answer to be public and connects to the validated address with the original
`Host` header and TLS server name. Workers cannot pin DNS answers, so a public
hostname whose DNS answer is private is not detected there; this is a residual
risk of Worker deployments.
