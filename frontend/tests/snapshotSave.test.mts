import assert from 'node:assert/strict';
import test from 'node:test';
import { restoredSnapshotIssue, saveSnapshotDraft } from '../src/lib/snapshotSave.ts';

const options = {
  snapshot: { month: '2026-10', data: '{"comment":"Recovered"}', duration_seconds: 42 },
  originalMonth: '2026-08',
  revision: 'original-revision',
  confirmReplacement: () => assert.fail('Recovery must never offer an overwrite')
};

test('detects a deleted source and saves its draft as a new snapshot', async () => {
  const lost = await saveSnapshotDraft({ ...options, intent: 'save' }, async (url, init) => {
    assert.equal(url, '/snapshots/2026-08');
    assert.equal(init?.method, 'PUT');
    assert.equal(JSON.parse(String(init?.body)).expectedRevision, 'original-revision');
    return Response.json({ code: 'snapshot_missing' }, { status: 409 });
  });
  assert.equal(lost.status === 'failed' && lost.issue.sourceMissing, true);

  const recovered = await saveSnapshotDraft({ ...options, intent: 'create' }, async (url, init) => {
    assert.equal(url, '/snapshots');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), options.snapshot);
    return Response.json({ status: 'ok' });
  });
  assert.equal(recovered.status, 'saved');
});

test('a source that disappears before a confirmed overwrite can be recovered', async () => {
  const result = await saveSnapshotDraft({ ...options, intent: 'replace' }, async (url, init) => {
    assert.equal(url, '/snapshots/2026-08');
    assert.equal(init?.method, undefined);
    return Response.json({ error: 'missing' }, { status: 404 });
  });
  assert.equal(result.status === 'failed' && result.issue.sourceMissing, true);
});

test('a reloaded draft can be saved separately when the original month has a replacement', async () => {
  const issue = restoredSnapshotIssue('2026-08', 'replacement-revision', 'original-revision');
  assert.equal(issue?.reviewMonth, '2026-08');
  assert.equal(restoredSnapshotIssue('2026-08', 'replacement-revision')?.reviewMonth, '2026-08');
  assert.equal(restoredSnapshotIssue('2026-08', 'original-revision', 'original-revision'), null);
  assert.equal(restoredSnapshotIssue('2026-08', null, 'original-revision'), null);

  const months: string[] = [];
  const create: typeof fetch = async (url, init) => {
    assert.equal(url, '/snapshots');
    assert.equal(init?.method, 'POST');
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.expectedRevision, undefined);
    assert.equal(payload.data, options.snapshot.data);
    months.push(payload.month);
    return payload.month === issue?.reviewMonth
      ? Response.json({}, { status: 409 })
      : Response.json({ status: 'ok' });
  };
  const occupied = await saveSnapshotDraft({ ...options, intent: 'create', snapshot: { ...options.snapshot, month: '2026-08' } }, create);
  assert.deepEqual(occupied, {
    status: 'failed',
    issue: { message: 'A snapshot for 2026-08 already exists. Choose another month.' }
  });
  const saved = await saveSnapshotDraft({ ...options, intent: 'create' }, create);
  assert.equal(saved.status, 'saved');
  assert.deepEqual(months, ['2026-08', '2026-10']);
});

test('a database mismatch during replacement stops before confirmation or saving', async () => {
  let reads = 0;
  const result = await saveSnapshotDraft({ ...options, intent: 'replace' }, async (_url, init) => {
    assert.equal(init?.method, undefined);
    reads++;
    return Response.json({ error: 'Database changed' }, { status: 412 });
  });
  assert.equal(reads, 1);
  assert.deepEqual(result, { status: 'failed', issue: { message: 'Database changed' } });
});
