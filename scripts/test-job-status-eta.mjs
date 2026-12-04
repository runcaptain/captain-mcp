import assert from 'node:assert/strict';
import test from 'node:test';
import { registerCaptainTools } from '../dist/tools.js';
import { runWithConfig } from '../dist/captainClient.js';

// captain_job_status shows the API's eta block as the typical value with both bounds, whether or
// not the response carries eta.display (older API versions sent it; it is ignored), and the old
// single figure when eta is null.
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

test('the current API shape (no display) prints the typical value with both bounds', async (t) => {
  respond(t, { ...running, eta: { remaining_seconds: remaining } });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, /Estimated remaining: about 12s \(90% within 18s, 99% within 40s\)/);
});

test('an older response with display "typical" prints the same line', async (t) => {
  respond(t, { ...running, eta: { remaining_seconds: remaining, display: 'typical', model: 'main/serve-v1' } });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, /Estimated remaining: about 12s \(90% within 18s, 99% within 40s\)/);
});

test('an older response with display "upper_bound" still leads with the typical value', async (t) => {
  respond(t, { ...running, eta: { remaining_seconds: remaining, display: 'upper_bound', model: 'main/serve-v1' } });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, /Estimated remaining: about 12s \(90% within 18s, 99% within 40s\)/);
  assert.doesNotMatch(out, /Estimated remaining: within/);
});

test('a null eta keeps the old single figure', async (t) => {
  respond(t, { ...running, eta: null });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, /Estimated remaining: 12s/);
  assert.doesNotMatch(out, /within/);
});
