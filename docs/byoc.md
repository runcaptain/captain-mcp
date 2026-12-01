# Customer-cloud edition (`CAPTAIN_EDITION=byoc`)

In a customer-cloud install, Captain runs inside the customer's own Kubernetes cluster. The MCP server runs there
too, as a second container in the API's pod. This page is the contract between this image and the install's chart.

With `CAPTAIN_EDITION` unset, or set to anything but `byoc`, none of this applies and the server behaves as the
hosted one does.

## What the edition changes

- **API keys only.** A request must carry `Authorization: Bearer cap_...`. The key is passed through to the API
  unchanged, with `X-Organization-ID` when the caller sent one. Anything else gets a 401. The server holds no
  credentials of its own.
- **No OAuth.** No discovery route, no token check, no sign-in provider. `/.well-known/*` and `/oauth/*` answer 404.
  `CAPTAIN_OAUTH_ENABLED` and the other OAuth settings are ignored.
- **One outbound host.** The server calls the API named in `CAPTAIN_API_URL` and nothing else. Any other outbound
  request is refused inside the process. There is no default address: without `CAPTAIN_API_URL` the server does not
  start.
- **A shorter tool list.** Tools for features the edition does not offer are not registered. The count on `/health`
  and in the start-up log is the real one (68 of the hosted 83).
- **No model access**, as in the hosted server: every tool is a call to the Captain API.
- **No hosted links.** No tool description names a Captain address or documentation page. The wizard, which reads
  Captain's public documentation, is one of the tools left out.
- **Cloud Storage without a key file.** `service_account_json` is optional on `captain_index_gcs` and
  `captain_create_gcs_sync`. Left out, the install's API reads the bucket with its own identity. Every other
  name and schema is the hosted one.
- **Idle connections stay open 620 seconds** (`CAPTAIN_SERVER_KEEP_ALIVE_SECONDS`), longer than Google's load
  balancer keeps an idle backend connection (600). Node's default of 5 seconds made the load balancer send requests
  on connections this server had just closed, and the caller got a 502. Hosted keeps Node's default.

## Settings

Every environment variable the server reads in this edition. None is a secret.

| Variable | Required | Value | Notes |
|---|---|---|---|
| `CAPTAIN_EDITION` | yes | `byoc` | Selects this edition. |
| `CAPTAIN_API_URL` | yes | for example `http://localhost:8000` | Base address of the API container or the API service, without `/v2`. `CAPTAIN_API_HOST` is read when this is unset. |
| `PORT` | no | default `8080` | Port the server listens on. The chart sets `8787`. |
| `CAPTAIN_MCP_AUTH_MODE` | no | `api-key` | The only mode there is. Any other value stops the server at start, so a wrong setting is seen at once. |
| `CAPTAIN_MCP_MAX_BODY_MB` | no | default `25` | Largest request body, in megabytes. See "Request size" below. |
| `CAPTAIN_SERVER_KEEP_ALIVE_SECONDS` | no | default `620` | How long an idle connection stays open. Keep it above the load balancer's idle limit (600 on Google). |
| `NODE_ENV` | no | `production` | Set in the image. |

Not read in this edition, and safe to leave out: `CAPTAIN_OAUTH_ENABLED`, `CAPTAIN_OAUTH_ISSUER`,
`CAPTAIN_OAUTH_TOKEN_ISSUER`, `CAPTAIN_JWKS_URL`, `CAPTAIN_MCP_PUBLIC_URL`, `CAPTAIN_MCP_PUBLIC_URLS`. Do not set
`CAPTAIN_API_KEY` or `CAPTAIN_ORGANIZATION_ID`: each request brings its own key. `CAPTAIN_MCP_ALLOW_LOCAL_FILES` is
always `false` in the HTTP server.

## Container

| | |
|---|---|
| Platform | `linux/amd64` |
| Command | `node dist/httpServer.js` (the image default) |
| User | `1000:1000`, not root. Works with `runAsNonRoot: true`. |
| Filesystem | Writes nothing. Works with `readOnlyRootFilesystem: true`. |
| Capabilities | None needed. Works with `drop: [ALL]` and `allowPrivilegeEscalation: false`. |
| Health | `GET /health` (also `/healthz`) answers 200 with JSON. It does not call the API, so it is safe for both probes. |
| Stop | Exits on `SIGTERM` once open requests finish, or after 10 seconds. |
| State | None. Any number of replicas. |
| Outbound network | The API address only. A network policy can deny everything else. |

Health body:

```json
{"status": "healthy", "service": "captain-mcp", "version": "0.9.0", "tools": 68, "oauth": false, "edition": "byoc"}
```

Suggested probes and security context for the container:

```yaml
readinessProbe:
  httpGet: {path: /health, port: mcp}
  periodSeconds: 5
livenessProbe:
  httpGet: {path: /health, port: mcp}
  initialDelaySeconds: 10
  periodSeconds: 30
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  readOnlyRootFilesystem: true
  allowPrivilegeEscalation: false
  capabilities: {drop: [ALL]}
```

### Request size

The server refuses a request body over `CAPTAIN_MCP_MAX_BODY_MB` megabytes (default 25 in this edition) with HTTP
413 and a message naming the limit. It does not depend on anything in front of it to do this. A request that
declares a larger length is refused before any of it is read. A request with no declared length (chunked) is cut
off when it reaches the limit, and the connection is closed. The server never holds more than the limit of one
request in memory, so the default fits a 512 Mi container. Raise the memory limit along with the setting: allow
about four times the body size per request in flight.

The hosted server keeps its 200 MB limit when the setting is absent.

## Routing

The ingress routes the path prefix `/mcp` on the install's address to this container's port. Do not rewrite the
path: the server serves the endpoint at `/mcp` itself.

- Methods: `POST` carries every call. Pass `GET` and `DELETE` through too.
- Headers that must reach the server: `Authorization`, `X-Organization-ID`, `Content-Type`, `Accept`,
  `Mcp-Session-Id`, `mcp-protocol-version`.
- A response can be a server-sent event stream. Do not buffer it.
- Give the route a timeout of at least 120 seconds. One tool (`captain_get_parse_job`) waits up to 50 seconds for a
  job.
- `/mcp` must match as a path segment, so that `/mcp-app` is not sent here.

A client connects with:

```json
{
  "mcpServers": {
    "captain": {
      "type": "http",
      "url": "https://<the install's address>/mcp",
      "headers": {"Authorization": "Bearer cap_..."}
    }
  }
}
```

## Building the image

```bash
docker build --platform linux/amd64 --target byoc -t captain-mcp:<version> .
```

The `byoc` target writes the edition into the image (an `EDITION` file beside `dist/`). The server reads that file
before any setting, so this image always runs as this edition and never as the hosted server, whatever
`CAPTAIN_EDITION` says. Without `--target` the build is the hosted server, unchanged.

The build needs no secret and no build argument. To take the base image from a mirror, pass
`--build-arg NODE_IMAGE=<registry>/node:22-slim`.

## Tools

The edition has every hosted tool except these 15:

| Not offered | Tools left out |
|---|---|
| YouTube sources | `captain_index_youtube` |
| Social video sources | `captain_index_instagram`, `captain_index_tiktok` |
| Web page sources | `captain_index_url` |
| Sign-in connector sources | `captain_index_gdrive`, `captain_index_sharepoint`, `captain_index_onedrive`, `captain_index_dropbox`, `captain_index_confluence` |
| Copy collection | `captain_copy_collection` |
| PII masking | `captain_get_pii_report`, `captain_delete_pii_report` |
| Webhooks | `captain_webhook_setup`, `captain_webhook_events` |
| Captain's public documentation and feedback | `captain_wizard` |

`captain_subscribe_sync_webhook` stays. It switches on real-time sync for a bucket, which the edition has. It is not
a job webhook.

Parameters removed from the tools that stay:

- PII masking: `mask_pii`, `pii_engine`, `pii_fallback`, `pii_fields`, `pii_instructions`.
- Audio and video: `transcription_language`.
- Query translation: `translate`, `translate_query`, `translation`, `query_language`, `target_language`. No tool has
  these today. They are listed so one cannot appear later without a decision.
- The per-call `environment` argument, which exists for OAuth connections only. The key decides the environment.
- `urls` and `paths` on `captain_index_file`, and `path` on the three parse tools. With these the server itself
  would download a file from another host or read its own disk. Send small files inline, and index larger ones from
  a bucket.

Tool and parameter descriptions are reworded so that none names a feature the edition lacks.

**A call for something that is not offered is refused, never quietly accepted.** Calling a tool that was left out,
passing a removed option (for example `mask_pii: true`), or naming an audio or video file returns a tool error with
the API's own sentence, for example `PII masking is not offered in this edition of Captain. Remove mask_pii from the
request.` The API is not called. `mask_pii: false` is accepted, as it is by the API.

### Where the list lives

The API decides what the edition offers. Its list is in the `captain` repository:

- `api/app/platform/edition.py`: `CUT_FEATURES`, the feature ids and names, and the error sentence.
- `api/app/platform/edition_guard.py`: the refused paths (`_PATH_RULES`, `_CUT_PREFIXES`), the refused request
  fields (`_PII_FIELDS`, `_TRANSLATION_FIELDS`) and the audio and video file types.

This repository holds one copy, in `src/edition.ts`, and nothing else in the server knows what is cut. A change to
the API's list needs the same change there. `scripts/byoc/test-edition.mjs` pins the copy and the exact tool list.

### Evaluation uploads

`captain_create_eval_upload` asks the API for an upload link and then sends the file to it. In this edition the
server keeps the link's path and query but always sends to `CAPTAIN_API_URL`, whatever host the link names. The API
container must therefore serve the path it hands out (it mounts the upload route under `/uploads`).

## Not covered

The edition is for the HTTP server. The stdio entry point (`node dist/server.js`) hides the same tools when
`CAPTAIN_EDITION=byoc` is set, but the refusal of removed options happens in the HTTP server.

## Tests

```bash
npm test                      # the hosted suite, unchanged
npm run test:byoc             # this edition, against a stub API
scripts/byoc/image-test.sh    # builds the image and runs one tool call through it
```

The image test runs the server on a Docker network with no route out, with a read-only root filesystem and no
capabilities.
