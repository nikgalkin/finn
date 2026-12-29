import assert from 'node:assert/strict';
import test from 'node:test';
import { createApi } from '../src/lib/api.ts';
import { saveSnapshotDraft } from '../src/lib/snapshotSave.ts';

test('concurrent reads and writes wait for one live database scope and preserve request options', async () => {
  const calls: Array<[string, RequestInit]> = [];
  const { apiFetch, getInitialSettings } = createApi(async (url, options = {}) => {
    calls.push([String(url), options]);
    if (url === '/api/settings' && !options.method) return Response.json({ databaseScope: 'first' });
    return Response.json({});
  });
  const headers = new Headers({ 'Content-Type': 'application/json', 'x-finn-database': 'other' });
  const signal = new AbortController().signal;
  await Promise.all([
    getInitialSettings(),
    apiFetch('/snapshots'),
    apiFetch('/settings', { method: 'POST', headers, body: '{}', signal }),
    apiFetch('/flows/months/2026-07', { method: 'PUT' }),
    apiFetch('/snapshots/2026-07/comment', { method: 'PATCH' }),
    apiFetch('/flows/1', { method: 'DELETE' })
  ]);
  assert.deepEqual(calls[0], ['/api/settings', { cache: 'no-store' }]);
  assert.equal(calls.length, 6);
  for (const [, options] of calls.slice(1)) {
    assert.equal(new Headers(options.headers).get('X-Finn-Database'), 'first');
  }
  const post = calls.find(([, options]) => options.method === 'POST')![1];
  assert.equal(new Headers(post.headers).get('Content-Type'), 'application/json');
  assert.equal(headers.get('X-Finn-Database'), 'other');
  assert.equal(post.body, '{}');
  assert.equal(post.signal, signal);
});

test('an unidentified database cannot receive writes', async () => {
  const calls: string[] = [];
  const { apiFetch } = createApi(async url => {
    calls.push(String(url));
    return Response.json({ value: '{}' });
  });
  await assert.rejects(apiFetch('/sql/exec', { method: 'POST' }), /identify the database/);
  assert.deepEqual(calls, ['/api/settings']);
});

test('a settings error still allows scoped repair tools', async () => {
  const { apiFetch } = createApi(async (url, init) => {
    if (url === '/api/settings') return Response.json({ error: 'Invalid settings', databaseScope: 'first' }, { status: 500 });
    assert.equal(url, '/api/sql/exec');
    assert.equal(new Headers(init?.headers).get('X-Finn-Database'), 'first');
    return Response.json({});
  });
  assert.ok((await apiFetch('/sql/exec', { method: 'POST' })).ok);
});

test('a stale tab never rebinds to a new database or retries a rejected write', async () => {
  const calls: string[] = [];
  const { apiFetch, getInitialSettings } = createApi(async (url, init) => {
    calls.push(String(url));
    if (url === '/api/settings') return Response.json({ databaseScope: 'first' });
    assert.equal(new Headers(init?.headers).get('X-Finn-Database'), 'first');
    return Response.json({ error: 'Database changed' }, { status: 412 });
  });
  await getInitialSettings();
  const saved = await saveSnapshotDraft({
    snapshot: { month: '2026-07', data: '{}', duration_seconds: 1 },
    intent: 'create', revision: null, confirmReplacement: () => assert.fail()
  }, apiFetch);
  assert.equal(saved.status, 'failed');
  assert.equal(saved.issue.message, 'Database changed');
  assert.equal((await apiFetch('/flows/1', { method: 'DELETE' })).status, 412);
  assert.deepEqual(calls, ['/api/settings', '/api/snapshots', '/api/flows/1']);
});
