import assert from 'node:assert/strict';
import test from 'node:test';
import { registerCaptainTools } from '../dist/tools.js';
import { runWithConfig } from '../dist/captainClient.js';

// captain_job_status prints the API's typical estimate as "about Ns", from eta.remaining_seconds
// as a number (current API) or as an object with `typical` (older versions, whose p90, p99, display
// and model are ignored), and the old single figure when eta is null.
function jobStatus() {
  const map = new Map();
  registerCaptainTools({ registerTool: (name, definition, handler) => map.set(name, handler) });
  return map.get('captain_job_status');
}

function respond(t, body) {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body), { status: 200 }));
}

async function text(args) {
  const out = await runWithConfig({ apiKey: 'synthetic' }, () => jobStatus()(args));
  return out.content.map((c) => c.text).join('\n');
}

const running = { job_id: 'job_1', status: 'running', estimated_time_remaining_seconds: 12 };
const remaining = { typical: 12.4, p90: 18.1, p99: 40.2 };

const LINE = /Estimated remaining: about 12s$/m;

test('the flat shape (remaining_seconds is a number) prints the typical value', async (t) => {
  respond(t, { ...running, eta: { remaining_seconds: 12.4, estimated_completion: '2026-12-03T18:00:12Z' } });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, LINE);
  assert.doesNotMatch(out, /within/);
});

test('a flat remaining_seconds of 0 still prints the estimate', async (t) => {
  respond(t, { ...running, estimated_time_remaining_seconds: 0, eta: { remaining_seconds: 0, estimated_completion: '2026-12-03T18:00:00Z' } });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, /Estimated remaining: about 0s$/m);
});

test('the object shape prints the typical value only', async (t) => {
  respond(t, { ...running, eta: { remaining_seconds: remaining } });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, LINE);
  assert.doesNotMatch(out, /within/);
});

test('an older response with display "upper_bound" still prints the typical value', async (t) => {
  respond(t, { ...running, eta: { remaining_seconds: remaining, display: 'upper_bound', model: 'main/serve-v1' } });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, LINE);
  assert.doesNotMatch(out, /within/);
});

test('a null eta keeps the old single figure', async (t) => {
  respond(t, { ...running, eta: null });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, /Estimated remaining: 12s/);
  assert.doesNotMatch(out, /within/);
});
