import assert from 'node:assert/strict';
import test from 'node:test';
import { registerCaptainTools } from '../dist/tools.js';
import { runWithConfig } from '../dist/captainClient.js';
import { etaLine, resetEtaCountdowns, ETA_COUNTDOWN_LIMITS } from '../dist/etaCountdown.js';

// captain_job_status shows the job's ETA as a countdown that never goes up: "estimating" before the
// job has listed its files, "about Ns" from eta.remaining_seconds (a number now, { typical } in
// older API versions), and "taking longer than usual" once eta.overdue is true. A higher reading on
// a later check holds the countdown instead of raising it.
function jobStatus() {
  const map = new Map();
  registerCaptainTools({ registerTool: (name, definition, handler) => map.set(name, handler) });
  return map.get('captain_job_status');
}

function respond(t, body) {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body), { status: 200 }));
}

async function text(args, apiKey = 'synthetic') {
  const out = await runWithConfig({ apiKey }, () => jobStatus()(args));
  return out.content.map((c) => c.text).join('\n');
}

test.beforeEach(() => resetEtaCountdowns());

const running = { status: 'running', estimated_time_remaining_seconds: 12 };
const flat = (s, extra = {}) => ({ remaining_seconds: s, estimated_completion: '2026-12-04T18:00:12Z', ...extra });

test('the flat shape prints about Ns', async (t) => {
  respond(t, { ...running, job_id: 'job_1', eta: flat(12.4) });
  assert.match(await text({ job_id: 'job_1' }), /^Estimated remaining: about 12s$/m);
});

test('the older object shape prints the typical value only', async (t) => {
  respond(t, { ...running, job_id: 'job_2', eta: { remaining_seconds: { typical: 12.4, p90: 18.1, p99: 40.2 }, display: 'upper_bound' } });
  const out = await text({ job_id: 'job_2' });
  assert.match(out, /^Estimated remaining: about 12s$/m);
  assert.doesNotMatch(out, /within/);
});

test('a running job with no eta says estimating, not a fixed figure', async (t) => {
  respond(t, { status: 'running', job_id: 'job_3', eta: null, estimated_time_remaining_seconds: 30 });
  const out = await text({ job_id: 'job_3' });
  assert.match(out, /^Estimated remaining: estimating/m);
  assert.doesNotMatch(out, /30s/);
});

test('overdue says taking longer than usual', async (t) => {
  respond(t, { ...running, job_id: 'job_4', eta: flat(5, { overdue: true }) });
  assert.match(await text({ job_id: 'job_4' }), /^Estimated remaining: taking longer than usual$/m);
});

test('a finished job keeps the old single figure', async (t) => {
  respond(t, { status: 'completed', job_id: 'job_5', eta: null, estimated_time_remaining_seconds: 0 });
  assert.match(await text({ job_id: 'job_5' }), /^Estimated remaining: 0s$/m);
});

test('the countdown never goes up between checks', () => {
  const t0 = Date.parse('2026-12-04T12:00:00Z');
  const at = (s, remaining) => etaLine('k', 'job_6', { status: 'running', eta: flat(remaining) }, t0 + s * 1000);
  assert.equal(at(0, 60), 'Estimated remaining: about 60s');
  assert.equal(at(10, 70), 'Estimated remaining: about 50s'); // would be 70: held
  assert.equal(at(20, 20), 'Estimated remaining: about 20s'); // a lower reading moves it earlier
  assert.equal(at(25, 40), 'Estimated remaining: about 15s');
  assert.equal(at(50, 30), 'Estimated remaining: about 0s');
});

test('callers and jobs keep separate countdowns, and a finished job is forgotten', () => {
  const t0 = Date.parse('2026-12-04T12:00:00Z');
  assert.equal(etaLine('a', 'job_7', { status: 'running', eta: flat(10) }, t0), 'Estimated remaining: about 10s');
  assert.equal(etaLine('b', 'job_7', { status: 'running', eta: flat(90) }, t0), 'Estimated remaining: about 90s');
  assert.equal(etaLine('a', 'job_8', { status: 'running', eta: flat(90) }, t0), 'Estimated remaining: about 90s');
  etaLine('a', 'job_7', { status: 'completed', estimated_time_remaining_seconds: 0 }, t0 + 1000);
  assert.equal(etaLine('a', 'job_7', { status: 'running', eta: flat(90) }, t0 + 2000), 'Estimated remaining: about 90s');
});

test('the memory is bounded and expires', () => {
  const t0 = Date.parse('2026-12-04T12:00:00Z');
  const { MAX_JOBS, TTL_MS } = ETA_COUNTDOWN_LIMITS;
  etaLine('k', 'first', { status: 'running', eta: flat(10) }, t0);
  for (let i = 0; i < MAX_JOBS; i++) etaLine('k', `j${i}`, { status: 'running', eta: flat(10) }, t0);
  // "first" was dropped as the oldest, so a higher reading is shown as-is
  assert.equal(etaLine('k', 'first', { status: 'running', eta: flat(500) }, t0), 'Estimated remaining: about 500s');
  // after the TTL a job's held finish time is forgotten
  etaLine('k', 'ttl', { status: 'running', eta: flat(10) }, t0);
  assert.equal(etaLine('k', 'ttl', { status: 'running', eta: flat(500) }, t0 + TTL_MS + 1), 'Estimated remaining: about 500s');
});
