// Runs inside a container on the test network (see image-test.sh). Talks to the
// server image over HTTP the way an MCP client does, then asks the stub API
// what it received. Exits non-zero on the first thing that is wrong.
import assert from "node:assert/strict";

const MCP = process.env.MCP_URL;   // http://mcp:8787
const STUB = process.env.STUB_URL; // http://stub:9000
const KEY = "cap_dev_stub_key_0123456789";

async function rpc(method, params, auth = `Bearer ${KEY}`) {
  const res = await fetch(`${MCP}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(auth ? { Authorization: auth } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  return { status: res.status, message: data.length ? JSON.parse(data.at(-1)) : JSON.parse(text) };
}

const health = await (await fetch(`${MCP}/health`)).json();
assert.equal(health.status, "healthy");
assert.equal(health.edition, "byoc");
assert.equal(health.oauth, false);

const tools = (await rpc("tools/list")).message.result.tools;
assert.equal(tools.length, health.tools);
assert.ok(!tools.some((t) => t.name === "captain_index_youtube"));

assert.equal((await rpc("tools/list", undefined, null)).status, 401);
assert.equal((await fetch(`${MCP}/.well-known/oauth-protected-resource/mcp`)).status, 404);

const call = await rpc("tools/call", { name: "captain_list_collections", arguments: {} });
assert.notEqual(call.message.result.isError, true, JSON.stringify(call.message));
assert.match(call.message.result.content[0].text, /stub-collection/);

const seen = await (await fetch(`${STUB}/__requests`)).json();
assert.equal(seen.length, 1);
assert.equal(seen[0].method, "GET");
assert.equal(seen[0].path, "/v2/collections");
assert.equal(seen[0].authorization, `Bearer ${KEY}`);

console.log(`IMAGE OK: health ${JSON.stringify(health)}; ${tools.length} tools; `
  + `one tool call reached the stub API as ${seen[0].method} ${seen[0].path} with the caller's key`);
