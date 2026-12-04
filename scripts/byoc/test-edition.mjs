// Customer-cloud edition (CAPTAIN_EDITION=byoc), tested through the real HTTP
// server as a child process, against a stub API. Run with `npm run test:byoc`.
// Nothing here reaches a real Captain API, and every value is made up.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import http from "node:http";
import { startStub } from "./stub-api.mjs";
import {
  CUT_FEATURES, HIDDEN_TOOLS, STRIPPED_PARAMS, STRIPPED_TOOL_PARAMS, cutFeatureForPath, cutWordingFor,
} from "../../dist/edition.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const RECORDER = join(here, "record-connections.cjs");
const KEY = "cap_dev_stub_key_0123456789";

// The whole tool list of this edition. Adding or removing a tool means editing
// this list on purpose.
const ALLOWED = `
captain_batch_chunk_metadata captain_batch_chunk_relations captain_batch_document_metadata captain_cancel_job
captain_cancel_parse_job captain_change_environment captain_copy_collection captain_create_asset_urls captain_create_azure_sync
captain_create_backblaze_sync captain_create_chunk_relation captain_create_collection captain_create_eval_upload
captain_create_gcs_sync captain_create_r2_sync captain_create_s3_sync captain_create_supabase_sync
captain_delete_chunk_metadata captain_delete_chunk_relation captain_delete_collection captain_delete_document
captain_delete_sync captain_eval captain_find captain_get_chunk captain_get_chunk_metadata captain_get_document
captain_get_document_page captain_get_eval_results captain_get_parse_job captain_get_query captain_get_query_latency
captain_get_sync captain_index_azure captain_index_backblaze captain_index_file captain_index_gcs captain_index_r2
captain_index_s3 captain_index_supabase captain_index_text captain_job_status captain_list_chunk_relations
captain_list_chunks captain_list_collections captain_list_documents captain_list_evals captain_list_jobs
captain_list_queries captain_list_syncs captain_parse_document captain_parse_spreadsheet captain_parse_upload
captain_reconcile_sync captain_rollback_job captain_run_eval captain_save captain_search captain_search_v3
captain_search_v3_multi captain_set_chunk_metadata captain_set_document_metadata captain_subscribe_sync_webhook
captain_update_chunk_metadata captain_update_document_metadata captain_update_sync captain_validate_parsing_script
captain_validate_sync captain_wipe_documents
captain_monitoring_summary captain_monitoring_usage captain_monitoring_infra captain_monitoring_traces captain_monitoring_trace
captain_monitoring_alerts captain_monitoring_health_report`.trim().split(/\s+/).sort();
const BYOC_ONLY = 7;   // the install's monitoring tools (src/monitoringTools.ts)

const HIDDEN = `
captain_index_youtube captain_index_instagram captain_index_tiktok captain_index_url captain_index_gdrive
captain_index_sharepoint captain_index_onedrive captain_index_dropbox captain_index_confluence
captain_get_pii_report captain_delete_pii_report captain_webhook_setup
captain_webhook_events captain_wizard`.trim().split(/\s+/).sort();

const HOSTED_TOOL_COUNT = 83;

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** Start dist/httpServer.js with exactly this environment (nothing inherited but PATH). */
async function startServer(env, { record = false } = {}) {
  const port = await freePort();
  const connectionLog = join(mkdtempSync(join(tmpdir(), "mcp-conn-")), "connections.log");
  const child = spawn(process.execPath, [...(record ? ["--require", RECORDER] : []), "dist/httpServer.js"], {
    cwd: root,
    env: { PATH: process.env.PATH, PORT: String(port), CONNECTION_LOG: connectionLog, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  let up = false;
  while (Date.now() < deadline && child.exitCode === null) {
    try { if ((await fetch(`${url}/health`)).ok) { up = true; break; } } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    url, up, exited, port, pid: child.pid, stderr: () => stderr,
    connections: () => (existsSync(connectionLog) ? readFileSync(connectionLog, "utf8").split("\n").filter(Boolean) : []),
    stop: async () => { child.kill("SIGTERM"); return exited; },
  };
}

/** One JSON-RPC message to /mcp. Returns { status, headers, message }. */
async function rpc(server, method, params, { auth = `Bearer ${KEY}`, headers = {} } = {}) {
  const res = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(auth ? { Authorization: auth } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let message = null;
  if ((res.headers.get("content-type") || "").includes("text/event-stream")) {
    const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
    message = data.length ? JSON.parse(data[data.length - 1]) : null;
  } else if (text) {
    message = JSON.parse(text);
  }
  return { status: res.status, headers: res.headers, message };
}

const callTool = (server, name, args, opts) => rpc(server, "tools/call", { name, arguments: args }, opts);
const textOf = (r) => (r.message?.result?.content ?? []).map((c) => c.text).join("\n");

/** Smallest arguments that satisfy a tool's JSON schema. */
function sample(schema) {
  if (!schema || typeof schema !== "object") return "x";
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const alt = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alt)) return sample(alt[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object" || schema.properties) {
    const out = {};
    for (const key of schema.required ?? []) out[key] = sample(schema.properties?.[key]);
    return out;
  }
  if (type === "array") return Array.from({ length: Math.max(1, schema.minItems ?? 1) }, () => sample(schema.items));
  if (type === "number" || type === "integer") return schema.minimum ?? 1;
  if (type === "boolean") return false;
  if (schema.pattern === "\\.ndjson$") return "cases.ndjson";
  return "x".repeat(Math.max(1, schema.minLength ?? 1));
}

function descriptionsOf(tool) {
  const out = [];
  if (tool.title) out.push(["title", tool.title]);
  if (tool.description) out.push(["description", tool.description]);
  const walk = (node, path) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.description === "string") out.push([path, node.description]);
    for (const [k, v] of Object.entries(node)) if (k !== "description") walk(v, `${path}.${k}`);
  };
  walk(tool.inputSchema, "inputSchema");
  return out;
}

function propertyNamesOf(schema, found = new Set()) {
  if (!schema || typeof schema !== "object") return found;
  if (schema.properties) for (const k of Object.keys(schema.properties)) found.add(k);
  for (const v of Object.values(schema)) propertyNamesOf(v, found);
  return found;
}

let stub; let trap; let byoc; let hosted; let byocTools; let hostedTools;

before(async () => {
  stub = await startStub();
  trap = await startStub(); // a second host: nothing may ever reach it
  byoc = await startServer({
    CAPTAIN_EDITION: "byoc",
    CAPTAIN_MCP_AUTH_MODE: "api-key",
    CAPTAIN_API_URL: stub.url,
    // Hosted OAuth settings left behind by mistake must change nothing: they
    // point at the trap, which must stay silent.
    CAPTAIN_OAUTH_ENABLED: "true",
    CAPTAIN_OAUTH_ISSUER: trap.url,
    CAPTAIN_JWKS_URL: `${trap.url}/.well-known/jwks.json`,
  }, { record: true });
  hosted = await startServer({ CAPTAIN_API_HOST: stub.url });
  assert.ok(byoc.up, `customer-cloud server did not start: ${byoc.stderr()}`);
  assert.ok(hosted.up, `hosted server did not start: ${hosted.stderr()}`);
  byocTools = (await rpc(byoc, "tools/list")).message.result.tools;
  hostedTools = (await rpc(hosted, "tools/list")).message.result.tools;
});

after(async () => {
  await byoc?.stop();
  await hosted?.stop();
  await stub?.close();
  await trap?.close();
});

test("hosted mode is unchanged: every tool, the PII options and the environment argument", async () => {
  assert.equal(hostedTools.length, HOSTED_TOOL_COUNT);
  const names = hostedTools.map((t) => t.name);
  for (const name of HIDDEN) assert.ok(names.includes(name), `${name} missing from hosted`);
  const s3 = hostedTools.find((t) => t.name === "captain_index_s3").inputSchema.properties;
  for (const p of ["mask_pii", "pii_engine", "pii_fallback", "pii_fields", "pii_instructions", "transcription_language", "environment"]) {
    assert.ok(p in s3, `hosted captain_index_s3 lost ${p}`);
  }
  const file = hostedTools.find((t) => t.name === "captain_index_file").inputSchema.properties;
  assert.ok("urls" in file && "paths" in file);
  const health = await (await fetch(`${hosted.url}/health`)).json();
  assert.deepEqual(health, { status: "healthy", service: "captain-mcp", version: health.version, tools: HOSTED_TOOL_COUNT, oauth: false });
  // Flag-off hosted contract: any Bearer is passed through, as before.
  const r = await callTool(hosted, "captain_list_collections", {}, { auth: "Bearer not-a-cap-key" });
  assert.equal(r.status, 200);
  assert.equal(stub.requests.at(-1).authorization, "Bearer not-a-cap-key");
});

test("the copy of the API's cut list is the one this test pins", () => {
  assert.deepEqual(CUT_FEATURES, {
    pii_masking: "PII masking", audio_video: "Audio and video indexing", youtube: "YouTube sources",
    social_video: "Social video sources", web_pages: "Web page sources", connectors: "Sign-in connector sources",
    webhooks: "Webhooks", query_translation: "Query translation",
    billing: "Billing and plans", side_products: "This API",
  });
  assert.deepEqual(Object.keys(HIDDEN_TOOLS).sort(), HIDDEN);
  for (const feature of Object.values(HIDDEN_TOOLS)) assert.ok(feature in CUT_FEATURES, feature);
  for (const [path, feature] of [
    ["/v2/collections/c/index/youtube", "youtube"], ["/v2/collections/c/index/tiktok", "social_video"],
    ["/v2/collections/c/index/instagram", "social_video"], ["/v2/collections/c/index/url", "web_pages"],
    ["/v2/collections/c/index/gdrive/file", "connectors"], ["/v2/collections/c/index/sharepoint", "connectors"],
    ["/v2/collections/c/index/onedrive/directory", "connectors"], ["/v2/collections/c/index/dropbox", "connectors"],
    ["/v2/collections/c/index/confluence/space", "connectors"], ["/v2/collections/c/copy", null],
    ["/v2/jobs/j/pii", "pii_masking"], ["/v2/webhooks/endpoints", "webhooks"],
    ["/v2/collections/c/index/s3", null], ["/v2/collections/c/index/gcs/file", null], ["/v2/syncs/s/webhooks", null],
    ["/v3/collections/c/query", null], ["/v2/jobs/j", null], ["/v3/parse/documents", null],
  ]) assert.equal(cutFeatureForPath(path), feature, path);
});

test("the tool list is exactly the allowed set, and the advertised count matches it", async () => {
  assert.deepEqual(byocTools.map((t) => t.name).sort(), ALLOWED);
  assert.equal(ALLOWED.length, HOSTED_TOOL_COUNT - HIDDEN.length + BYOC_ONLY);
  const health = await (await fetch(`${byoc.url}/health`)).json();
  assert.equal(health.status, "healthy");
  assert.equal(health.tools, byocTools.length);
  assert.equal(health.edition, "byoc");
  assert.equal(health.oauth, false);
  assert.match(byoc.stderr(), new RegExp(`\\(${ALLOWED.length} tools, oauth=off, edition=byoc, max body 25 MB\\)`));
});

test("no tool that stays keeps a cut parameter", () => {
  for (const tool of byocTools) {
    const props = propertyNamesOf(tool.inputSchema);
    for (const p of Object.keys(STRIPPED_PARAMS)) assert.ok(!props.has(p), `${tool.name} still has ${p}`);
    for (const p of STRIPPED_TOOL_PARAMS[tool.name] ?? []) {
      assert.ok(!(p in (tool.inputSchema.properties ?? {})), `${tool.name} still has ${p}`);
    }
    // The per-call `environment` argument exists for OAuth connections only.
    assert.ok(!/OAuth/i.test(tool.inputSchema.properties?.environment?.description ?? ""),
      `${tool.name} has the OAuth-only environment argument`);
  }
});

test("no tool that stays describes a cut feature", () => {
  const changed = [];
  for (const tool of byocTools) {
    const cut = cutWordingFor(tool.name);
    const hosted = hostedTools.find((t) => t.name === tool.name);   // none for this edition's own tools
    const before = new Map(hosted ? descriptionsOf(hosted) : []);
    for (const [where, text] of descriptionsOf(tool)) {
      assert.ok(!cut.test(text), `${tool.name} ${where} names a cut feature: ${text}`);
      assert.ok(text.trim().length > 0, `${tool.name} ${where} is empty`);
      if (before.has(where) && before.get(where) !== text) changed.push(`${tool.name} ${where}\n    hosted: ${before.get(where)}\n    here:   ${text}`);
    }
    assert.ok(tool.description && tool.description.length > 20, `${tool.name} lost its description`);
  }
  // Printed so a reviewer can read every sentence this edition words differently.
  console.log(`WORDING CHANGES (${changed.length}):\n${changed.join("\n")}`);
});

test("a hidden tool cannot be called by name, and the API is never asked", async () => {
  const seen = stub.requests.length;
  for (const name of HIDDEN) {
    const hostedTool = hostedTools.find((t) => t.name === name);
    const r = await callTool(byoc, name, sample(hostedTool.inputSchema));
    assert.equal(r.status, 200);
    assert.equal(r.message.result.isError, true, name);
    assert.match(textOf(r), /is not offered in this edition of Captain\./, name);
    assert.match(textOf(r), new RegExp(`^${name} is not available\\.`), name);
  }
  assert.equal(stub.requests.length, seen, "a hidden tool reached the API");
});

test("a cut option is refused, not dropped; switched off it goes through without the option", async () => {
  const base = sample(byocTools.find((t) => t.name === "captain_index_s3").inputSchema);
  let seen = stub.requests.length;
  for (const [extra, wording] of [
    [{ mask_pii: true }, /^PII masking is not offered in this edition of Captain\. Remove mask_pii from the request\.$/],
    [{ pii_engine: "kev" }, /Remove pii_engine from the request\./],
    [{ pii_fields: [{ name: "EMPLOYEE_ID", description: "badge number" }] }, /Remove pii_fields from the request\./],
    [{ file_path: "recordings/all-hands.MP4" }, /^Audio and video indexing is not offered in this edition of Captain\./],
  ]) {
    const r = await callTool(byoc, "captain_index_s3", { ...base, ...extra });
    assert.equal(r.message.result.isError, true);
    assert.match(textOf(r), wording);
  }
  const q = await callTool(byoc, "captain_search_v3", { collection: "c", query: "q", translate_query: true });
  assert.match(textOf(q), /^Query translation is not offered in this edition of Captain\./);
  for (const [tool, args, wording] of [
    ["captain_index_file", { collection: "c", urls: ["https://files.elsewhere.invalid/a.pdf"] }, /`urls` is not available in this edition/],
    ["captain_index_file", { collection: "c", paths: "/etc/hostname" }, /`paths` is not available in this edition/],
    ["captain_parse_document", { path: "/etc/hostname" }, /`path` is not available in this edition/],
    ["captain_index_file", { collection: "c", files: [{ name: "call.mp3", content_base64: "AAAA" }] }, /^Audio and video indexing is not offered/],
  ]) {
    const r = await callTool(byoc, tool, args);
    assert.equal(r.message.result.isError, true, `${tool} ${JSON.stringify(args)}`);
    assert.match(textOf(r), wording);
  }
  assert.equal(stub.requests.length, seen, "a refused call reached the API");

  seen = stub.requests.length;
  const ok = await callTool(byoc, "captain_index_text", { collection: "c", text: "a made-up note", mask_pii: false });
  assert.notEqual(ok.message.result.isError, true, textOf(ok));
  assert.equal(stub.requests.length, seen + 1);
  const sent = stub.requests.at(-1);
  assert.equal(sent.path, "/v2/collections/c/index/text");
  assert.deepEqual(sent.body, { content: "a made-up note" });
});

test("OAuth routes do not exist, even with hosted OAuth settings present", async () => {
  for (const [method, path] of [
    ["GET", "/.well-known/oauth-protected-resource/mcp"], ["GET", "/.well-known/oauth-protected-resource"],
    ["GET", "/.well-known/oauth-authorization-server"], ["GET", "/.well-known/openid-configuration"],
    ["GET", "/oauth/authorize"], ["POST", "/oauth/token"], ["POST", "/oauth/register"], ["POST", "/oauth/revoke"],
    ["POST", "/register"], ["GET", "/authorize"], ["POST", "/token"],
  ]) {
    const res = await fetch(`${byoc.url}${path}`, { method });
    assert.equal(res.status, 404, `${method} ${path}`);
  }
});

test("only a cap_ key is accepted, and the 401 offers no OAuth discovery", async () => {
  for (const auth of [null, "Bearer eyJhbGciOiJSUzI1NiJ9.e30.c2ln", "Basic Y2FwX2Rldjp4", "Bearer", "cap_dev_no_scheme"]) {
    const seen = stub.requests.length;
    const r = await rpc(byoc, "tools/list", undefined, { auth });
    assert.equal(r.status, 401, String(auth));
    assert.equal(r.headers.get("www-authenticate"), null);
    assert.equal(r.message.error.code, -32001);
    assert.equal(stub.requests.length, seen);
  }
});

test("no tool names a Captain address or links to Captain's hosted docs", () => {
  // Captain's own hosts only: Azure's account URL shape and "an https:// download link" are not hosted Captain.
  const hostedAddress = /runcaptain\.com|captain\.dev/i;
  for (const tool of byocTools) {
    for (const [where, text] of descriptionsOf(tool)) {
      assert.ok(!hostedAddress.test(text), `${tool.name} ${where} names an address: ${text}`);
    }
  }
});

test("a Cloud Storage key is optional here and required in hosted, nothing else in those schemas moves", () => {
  for (const name of ["captain_index_gcs", "captain_create_gcs_sync"]) {
    const here = byocTools.find((t) => t.name === name);
    const there = hostedTools.find((t) => t.name === name);
    assert.ok(here && there, name);
    assert.ok(there.inputSchema.required.includes("service_account_json"), `${name}: hosted lost the required key`);
    assert.ok(!here.inputSchema.required.includes("service_account_json"), `${name}: still requires a key here`);
    assert.deepEqual(here.inputSchema.required, there.inputSchema.required.filter((k) => k !== "service_account_json"));
    assert.equal(here.inputSchema.properties.service_account_json.type, "string");
    assert.match(here.inputSchema.properties.service_account_json.description, /install's own identity/);
  }
});

test("a Cloud Storage call with no key reaches the API with no key field", async () => {
  for (const [name, args, path] of [
    ["captain_index_gcs", { collection: "c", bucket_name: "customer-documents", directory_path: "contracts/" }, "/v2/collections/c/index/gcs/directory"],
    ["captain_create_gcs_sync", { collection: "c", bucket: "customer-documents" }, "/v2/collections/c/sync/gcs"],
  ]) {
    const seen = stub.requests.length;
    const r = await callTool(byoc, name, args);
    assert.notEqual(r.message.result?.isError, true, `${name}: ${textOf(r)}`);
    const sent = stub.requests.slice(seen).find((q) => q.path === path);
    assert.ok(sent, `${name} did not call ${path}: ${JSON.stringify(stub.requests.slice(seen).map((q) => q.path))}`);
    assert.ok(!("service_account_json" in (sent.body ?? {})), `${name} sent a key field: ${JSON.stringify(sent.body)}`);
  }
});

/** Two GETs of /health on one raw connection, `idleSeconds` apart. Says whether the second was answered on it. */
async function sameConnectionAfter(server, idleSeconds) {
  const { port } = new URL(server.url);
  const socket = net.connect(Number(port), "127.0.0.1");
  let received = ""; let closed = false;
  socket.on("data", (d) => { received += d.toString("latin1"); });
  socket.on("close", () => { closed = true; });
  await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  const ask = () => socket.write("GET /health HTTP/1.1\r\nHost: mcp\r\nConnection: keep-alive\r\n\r\n");
  const answers = () => (received.match(/HTTP\/1\.1 200/g) ?? []).length;
  ask();
  for (let i = 0; i < 50 && answers() < 1; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(answers(), 1, "no answer to the first request");
  await new Promise((r) => setTimeout(r, idleSeconds * 1000));
  const closedWhileIdle = closed;
  if (!closed) ask();
  for (let i = 0; i < 50 && !closed && answers() < 2; i++) await new Promise((r) => setTimeout(r, 100));
  socket.destroy();
  return { closedWhileIdle, answeredTwice: answers() === 2 };
}

test("an idle connection stays open past Node's 5 seconds here; hosted keeps Node's default", async () => {
  const here = await sameConnectionAfter(byoc, 6);
  assert.deepEqual(here, { closedWhileIdle: false, answeredTwice: true });
  const there = await sameConnectionAfter(hosted, 6);
  assert.equal(there.closedWhileIdle, true, "hosted no longer closes an idle connection at Node's default");
});

test("the keep-alive is a setting: CAPTAIN_SERVER_KEEP_ALIVE_SECONDS=2 closes an idle connection at 2 seconds", async () => {
  const short = await startServer({
    CAPTAIN_EDITION: "byoc", CAPTAIN_MCP_AUTH_MODE: "api-key", CAPTAIN_API_URL: stub.url,
    CAPTAIN_SERVER_KEEP_ALIVE_SECONDS: "2",
  });
  try {
    assert.ok(short.up, short.stderr());
    assert.equal((await sameConnectionAfter(short, 3)).closedWhileIdle, true);
  } finally {
    await short.stop();
  }
});

test("a cap_ key is passed through to the API, byte for byte, with the organization header", async () => {
  const seen = stub.requests.length;
  const r = await callTool(byoc, "captain_list_collections", {}, { headers: { "X-Organization-ID": "org_stub" } });
  assert.notEqual(r.message.result.isError, true, textOf(r));
  assert.match(textOf(r), /stub-collection/);
  assert.equal(stub.requests.length, seen + 1);
  const sent = stub.requests.at(-1);
  assert.equal(sent.method, "GET");
  assert.equal(sent.path, "/v2/collections"); // the API-key routes, never /mcp-app
  assert.equal(sent.query, "");
  assert.equal(sent.authorization, `Bearer ${KEY}`);
  assert.equal(sent.organization, "org_stub");
});

test("an upload link that names another host is followed on the configured API", async () => {
  const seen = stub.requests.length;
  const r = await callTool(byoc, "captain_create_eval_upload", {
    collection: "c", cases: [{ query: "what is the stub?", expected_files: ["stub.pdf"] }],
  });
  assert.notEqual(r.message.result.isError, true, textOf(r));
  const [mint, put] = stub.requests.slice(seen);
  assert.equal(mint.path, "/v3/collections/c/evals/uploads");
  assert.equal(put.method, "PUT");
  assert.equal(put.path, "/uploads/evals/org_stub/evu_stub.ndjson");
  assert.equal(put.query, "?sig=stub");
  assert.ok(put.bytes > 0);
});

test("every tool, called once: the server connects to the configured API and to nothing else", async () => {
  const seen = stub.requests.length;
  let reachedApi = 0; const quiet = [];
  for (const tool of byocTools) {
    const before = stub.requests.length;
    const r = await callTool(byoc, tool.name, sample(tool.inputSchema));
    assert.equal(r.status, 200, tool.name);
    assert.ok(!/Request refused: this edition/.test(textOf(r)), `${tool.name} tried another host`);
    if (stub.requests.length > before) reachedApi++; else quiet.push(tool.name);
  }
  console.log(`SWEEP: ${byocTools.length} tools called, ${reachedApi} reached the stub API, `
    + `${stub.requests.length - seen} requests; no API request from: ${quiet.join(", ") || "none"}`);
  // Nearly every tool is one API call. A sweep that reached few of them proved nothing.
  assert.ok(reachedApi >= byocTools.length - 12, `only ${reachedApi} tools reached the stub`);
  for (const req of stub.requests) assert.equal(req.host, `127.0.0.1:${stub.port}`);

  const targets = new Set(byoc.connections());
  console.log(`CONNECTIONS opened by the customer-cloud server: ${[...targets].join(", ")}`);
  assert.deepEqual([...targets], [`127.0.0.1:${stub.port}`]);
  assert.equal(trap.requests.length, 0, "the second host received a request");
});

test("control: the connection recorder does see a second host", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "mcp-ctl-")), "connections.log");
  const child = spawn(process.execPath, ["--require", RECORDER, "-e",
    `fetch("${trap.url}/control").then(() => process.exit(0), () => process.exit(0))`],
  { env: { PATH: process.env.PATH, CONNECTION_LOG: log }, stdio: "ignore" });
  await new Promise((resolve) => child.on("exit", resolve));
  assert.deepEqual([...new Set(readFileSync(log, "utf8").split("\n").filter(Boolean))], [`127.0.0.1:${trap.port}`]);
  assert.equal(trap.requests.length, 1);
  trap.requests.length = 0;
});

/**
 * POST `totalBytes` of filler to /mcp. `declared` sends a Content-Length;
 * otherwise the body is chunked, with no length. Resolves with the status as
 * soon as the server answers, and how much had been written by then.
 */
function upload(server, totalBytes, { declared }) {
  return new Promise((resolve, reject) => {
    const chunk = Buffer.alloc(1024 * 1024, 0x20);
    let sent = 0; let done = false;
    const req = http.request({
      host: "127.0.0.1", port: server.port, path: "/mcp", method: "POST",
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${KEY}`, ...(declared ? { "Content-Length": String(totalBytes) } : {}),
      },
    });
    req.on("response", (res) => {
      let text = "";
      res.on("data", (d) => { text += d; });
      res.on("end", () => { done = true; resolve({ status: res.statusCode, text, sent }); req.destroy(); });
    });
    req.on("error", (e) => { if (!done) reject(e); }); // a reset after the answer is expected
    const pump = () => {
      while (!done && sent < totalBytes) {
        sent += chunk.length;
        if (!req.write(chunk)) return void req.once("drain", pump);
      }
      if (!done) req.end();
    };
    pump();
  });
}

/** Peak resident memory of a process since it started, in MB (Linux). */
const peakRssMb = (pid) => Number(/VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024;

test("a body over the limit is refused with 413: declared length, and chunked with memory flat", async () => {
  const MB = 1024 * 1024;
  const seen = stub.requests.length;

  // Under the limit: a 20 MB call goes through to the API.
  const ok = await callTool(byoc, "captain_index_text", { collection: "c", text: "n".repeat(20 * MB) });
  assert.notEqual(ok.message.result.isError, true, textOf(ok).slice(0, 200));
  assert.ok(stub.requests.at(-1).bytes > 20 * MB);
  assert.equal(stub.requests.length, seen + 1);

  // A fresh server, so its peak memory is the refusals' and nothing else's.
  const fresh = await startServer({ CAPTAIN_EDITION: "byoc", CAPTAIN_API_URL: stub.url });
  assert.ok(fresh.up, fresh.stderr());

  // Declared length over the limit: refused on the header.
  const declared = await upload(fresh, 26 * MB, { declared: true });
  assert.equal(declared.status, 413);
  assert.match(declared.text, /larger than the 25 MB limit/);

  // No declared length: 300 MB offered, cut off at the limit.
  const chunked = await upload(fresh, 300 * MB, { declared: false });
  assert.equal(chunked.status, 413);
  assert.match(chunked.text, /larger than the 25 MB limit/);
  const peak = peakRssMb(fresh.pid);
  console.log(`BODY LIMIT: chunked upload answered 413 after ${Math.round(chunked.sent / MB)} MB of 300 MB written; `
    + `server peak memory ${Math.round(peak)} MB`);
  // Bound: peak memory stays under 200 MB, well inside the container's 512 Mi.
  // Holding the 300 MB upload would break it.
  assert.ok(peak < 200, `peak memory ${peak} MB`);
  assert.equal(stub.requests.length, seen + 1, "a refused body reached the API");

  // The server is still serving.
  assert.equal((await rpc(fresh, "tools/list")).status, 200);
  await fresh.stop();
});

test("the limit is a setting; hosted keeps 200 MB and its old answer", async () => {
  const small = await startServer({ CAPTAIN_EDITION: "byoc", CAPTAIN_API_URL: stub.url, CAPTAIN_MCP_MAX_BODY_MB: "1" });
  const r = await upload(small, 2 * 1024 * 1024, { declared: true });
  assert.equal(r.status, 413);
  assert.match(r.text, /larger than the 1 MB limit/);
  await small.stop();
  // Hosted, setting absent: a 26 MB body is read in full (it then fails as JSON), never a 413.
  const h = await upload(hosted, 26 * 1024 * 1024, { declared: true });
  assert.notEqual(h.status, 413);
  assert.equal(h.sent, 26 * 1024 * 1024);
});

test("it refuses to start without an API address, or in any other auth mode", async () => {
  const noUrl = await startServer({ CAPTAIN_EDITION: "byoc" });
  assert.equal(noUrl.up, false);
  assert.notEqual(await noUrl.exited, 0);
  assert.match(noUrl.stderr(), /CAPTAIN_API_URL is required/);
  const oauth = await startServer({ CAPTAIN_EDITION: "byoc", CAPTAIN_API_URL: stub.url, CAPTAIN_MCP_AUTH_MODE: "oauth" });
  assert.equal(oauth.up, false);
  assert.equal(await oauth.exited, 1);
  assert.match(oauth.stderr(), /CAPTAIN_MCP_AUTH_MODE must be 'api-key'/);
});

test("the health report tool takes a date range and sends it as start and end", async () => {
  const tool = byocTools.find((t) => t.name === "captain_monitoring_health_report");
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["end", "start"]);
  assert.deepEqual(tool.inputSchema.required ?? [], []);
  assert.match(tool.description, /31 days back/);
  let seen = stub.requests.length;
  let r = await callTool(byoc, "captain_monitoring_health_report", { start: "2026-12-01", end: "2026-12-04T18:00:00Z" });
  assert.notEqual(r.message.result?.isError, true, textOf(r));
  const sent = stub.requests.slice(seen).find((q) => q.path === "/v2/install/monitoring/health-report");
  assert.ok(sent, JSON.stringify(stub.requests.slice(seen).map((q) => q.path)));
  assert.equal(sent.query, "?start=2026-12-01&end=2026-12-04T18%3A00%3A00Z");
  // Neither: the report of now, no query.
  seen = stub.requests.length;
  r = await callTool(byoc, "captain_monitoring_health_report", {});
  assert.equal(stub.requests.slice(seen).find((q) => q.path === "/v2/install/monitoring/health-report")?.query, "");
  // Half a range is refused here, before the API.
  seen = stub.requests.length;
  r = await callTool(byoc, "captain_monitoring_health_report", { start: "2026-12-01" });
  assert.equal(r.message.result?.isError, true);
  assert.match(textOf(r), /both start and end/);
  assert.equal(stub.requests.length, seen, "half a range reached the API");
});

test("the summary tool reads the Monitoring page's overview", async () => {
  const seen = stub.requests.length;
  const r = await callTool(byoc, "captain_monitoring_summary", { window: "day" });
  assert.notEqual(r.message.result?.isError, true, textOf(r));
  const sent = stub.requests.slice(seen).find((q) => q.path === "/v2/install/monitoring/summary");
  assert.ok(sent, JSON.stringify(stub.requests.slice(seen).map((q) => q.path)));
  assert.equal(sent.query, "?window=day");
});
