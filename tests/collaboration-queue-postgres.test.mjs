import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createQueue, claimNextTurn, finishTurn, readQueueStatus, resolveUncertainTurn } from '../src/lib/collaborationQueue/store.ts';

// Explicit opt-in: only an isolated local PostgreSQL server, never DATABASE_URL.
const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw new Error('Only a local test database is allowed');
}

test('PostgreSQL: concurrent submissions, claims and stale completions', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 6 });
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const admin = await pool.connect();
  const clients = [];
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL);
      CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL REFERENCES brainstorm_rooms(id), character_id uuid NOT NULL);
      CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
        role text NOT NULL, character_id uuid, content text, image_url text, attachment_name text, attachment_text text,
        emotion text, created_at timestamptz NOT NULL DEFAULT now());`);
    await admin.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    for (let i = 0; i < 3; i++) {
      const client = await pool.connect();
      clients.push(client);
      await client.query(`SET search_path TO "${schema}"`);
    }
    const [a, b, lock] = clients;
    const userId = randomUUID(), roomId = randomUUID(), characterIds = [randomUUID(), randomUUID()];
    await admin.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [roomId, userId]);
    for (const id of characterIds) await admin.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [roomId, id]);
    const input = { id: randomUUID(), roomId, userId, characterIds, content: '@all hi', imageUrl: null, attachmentName: null, attachmentText: null };
    const created = await Promise.all([createQueue(a, input), createQueue(b, input)]);
    assert.equal(created[0].userMessageId, created[1].userMessageId);
    assert.deepEqual(created.map((x) => x.existing).sort(), [false, true]);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages')).rows[0].n, 1);
    const claims = await Promise.all([claimNextTurn(a, input.id, userId), claimNextTurn(b, input.id, userId)]);
    assert.deepEqual(claims.map((x) => x.kind).sort(), ['claimed', 'running']);
    const claim = claims.find((x) => x.kind === 'claimed');
    const payload = { jobId: input.id, userId, ordinal: 0, claimId: claim.claimId, outcome: { kind: 'success', bubbles: [{ content: 'first', emotion: null }] } };
    const results = await Promise.all([finishTurn(a, payload), finishTurn(b, payload)]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE role='assistant'")).rows[0].n, 1);
    const second = await claimNextTurn(a, input.id, userId);
    assert.equal(second.characterId, characterIds[1]);

    // Start a transaction that holds the job lock. The competing worker starts
    // before its lease is changed, then waits; expiry must be evaluated after
    // it acquires the lock, not against its transaction start time.
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM collaboration_jobs WHERE id=$1 FOR UPDATE', [input.id]);
    const workerPid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const pending = finishTurn(b, { jobId: input.id, userId, ordinal: 1, claimId: second.claimId, outcome: { kind: 'success', bubbles: [{ content: 'late', emotion: null }] } });
    let blocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [workerPid])).rows[0].n > 0) {
        blocked = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(blocked, true, 'worker must have started and be waiting for the lock');
    await lock.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 millisecond' WHERE job_id=$1 AND ordinal=1", [input.id]);
    await lock.query('COMMIT');
    assert.equal(await pending, false);
    const views = await Promise.all([readQueueStatus(a, input.id, userId), readQueueStatus(b, input.id, userId)]);
    assert.ok(views.every((view) => view.turns[1].status === 'uncertain' && view.turns[1].uncertaintyVersion === 1));
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE content='late'")).rows[0].n, 0);
    const decisions = await Promise.all([
      resolveUncertainTurn(a, input.id, userId, 1, 'retry', 1),
      resolveUncertainTurn(b, input.id, userId, 1, 'skip', 1),
    ]);
    assert.deepEqual(decisions.sort(), [false, true]);
  } finally {
    if (clients[2]) await clients[2].query('ROLLBACK').catch(() => {});
    for (const client of clients) client.release();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    admin.release();
    await pool.end();
  }
});
