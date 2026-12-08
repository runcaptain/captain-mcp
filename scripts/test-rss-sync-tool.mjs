import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { registerSyncTools } from '../dist/syncTools.js';
import { runWithConfig } from '../dist/captainClient.js';

function handlers() {
  const map = new Map();
  registerSyncTools({ registerTool: (name, definition, handler) => map.set(name, { definition, handler }) });
  return map;
}
const call = (name, args) => runWithConfig({ apiKey: 'synthetic' }, () => handlers().get(name).handler(args));

const SYNC = {
  sync_id: 'sync_1', collection_name: 'news', storage_type: 'rss', bucket: 'https://example.com/feed',
  feed_url: 'https://example.com/feed', feed_title: 'Example News', fetch_full_text: 'auto',
  status: 'active', sync_state: 'idle', environment: 'production', sync_interval_minutes: 15,
  last_poll: { at: '2026-12-08T00:00:00Z', http_status: 200, items_new: 3, items_updated: 0, items_unchanged: 7, job_id: 'job_1' },
};

function captureFetch(t, response) {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    seen.push({ url: String(url), method: options.method, body: options.body ? JSON.parse(options.body) : undefined });
    return new Response(JSON.stringify(response), { status: 200 });
  });
  return seen;
}

test('captain_create_rss_sync posts only the fields given', async (t) => {
  const seen = captureFetch(t, SYNC);
  const out = await call('captain_create_rss_sync', { collection: 'news', feed_url: 'https://example.com/feed' });
  assert.match(seen[0].url, /\/v2\/collections\/news\/sync\/rss$/);
  assert.equal(seen[0].method, 'POST');
  assert.deepEqual(seen[0].body, { feed_url: 'https://example.com/feed' });
  const text = out.content[0].text;
  assert.match(text, /Feed: https:\/\/example.com\/feed \(Example News\)/);
  assert.match(text, /new 3, updated 0, unchanged 7, job job_1/);
});

test('captain_create_rss_sync passes options, including an explicit null cadence', async (t) => {
  const seen = captureFetch(t, SYNC);
  await call('captain_create_rss_sync', {
    collection: 'news', feed_url: 'https://example.com/feed', fetch_full_text: 'never',
    custom_metadata: { kind: 'news' }, sync_interval_minutes: null,
  });
  assert.deepEqual(seen[0].body, {
    feed_url: 'https://example.com/feed', fetch_full_text: 'never', custom_metadata: { kind: 'news' },
    sync_interval_minutes: null,
  });
});

test('input schema rejects a non-URL feed and an unknown full-text mode', () => {
  const schema = z.object(handlers().get('captain_create_rss_sync').definition.inputSchema);
  assert.ok(schema.safeParse({ collection: 'c', feed_url: 'https://example.com/feed' }).success);
  assert.equal(schema.safeParse({ collection: 'c', feed_url: 'not a url' }).success, false);
  assert.equal(schema.safeParse({ collection: 'c', feed_url: 'https://e.com/f', fetch_full_text: 'some' }).success, false);
});

test('reconcile shows the RSS poll summary', async (t) => {
  captureFetch(t, { sync_id: 'sync_1', job_id: 'job_2', added: 2, modified: 1, removed: 0, unchanged: 5,
    poll: { at: 'x', http_status: 200, items_new: 2, items_updated: 0, items_retried: 1, items_unchanged: 5, job_id: 'job_2' } });
  const out = await call('captain_reconcile_sync', { sync_id: 'sync_1' });
  assert.match(out.content[0].text, /RSS poll: x, HTTP 200, new 2, updated 0, unchanged 5, retried 1, job job_2/);
});

test('get_sync renders RSS syncs with their feed', async (t) => {
  captureFetch(t, SYNC);
  const out = await call('captain_get_sync', { sync_id: 'sync_1' });
  assert.ok(out.content[0].text.includes('example.com/feed'));
});
