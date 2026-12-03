import assert from 'node:assert/strict';
import test from 'node:test';
import { registerCaptainTools } from '../dist/tools.js';
import { runWithConfig } from '../dist/captainClient.js';

// captain_job_status shows the API's eta block: the typical value with both bounds when
// eta.display is "typical", only the bound when it is "upper_bound", and the old single
// figure when eta is null.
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

test('typical display prints the typical value with both bounds', async (t) => {
  respond(t, { ...running, eta: { remaining_seconds: remaining, display: 'typical', model: 'main/serve-v1' } });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, /Estimated remaining: about 12s \(90% within 18s, 99% within 40s\)/);
});

test('upper_bound display prints only the bounds', async (t) => {
  respond(t, { ...running, eta: { remaining_seconds: remaining, display: 'upper_bound', model: 'main/serve-v1' } });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, /Estimated remaining: within 18s \(99% within 40s\)/);
  assert.doesNotMatch(out, /about 12s/);
});

test('a null eta keeps the old single figure', async (t) => {
  respond(t, { ...running, eta: null });
  const out = await text({ job_id: 'job_1' });
  assert.match(out, /Estimated remaining: 12s/);
  assert.doesNotMatch(out, /within/);
});
