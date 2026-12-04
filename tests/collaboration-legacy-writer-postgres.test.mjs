import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createQueue, finalizeQueueContinuity } from '../src/lib/collaborationQueue/store.ts';
import { acquireLegacyWriter, withLegacyWriter, releaseLegacyWriter, readLegacyWriter, revokeLegacyWriter } from '../src/lib/collaborationQueue/legacyWriterGate.ts';

const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const db = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) || !db.pathname.endsWith('_test') || db.search || db.hash || !['postgres:', 'postgresql:'].includes(db.protocol)) throw new Error('Only a disposable local _test database is allowed');
}

test('prototype gate serializes legacy writers with queued creation across connections', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const [admin, legacy, queued] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const userId = randomUUID(), roomId = randomUUID(), jobId = randomUUID();
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    for (const client of [admin, legacy, queued]) await client.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL, scene_canonical boolean NOT NULL DEFAULT false, title text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL, character_id uuid NOT NULL);
      CREATE TABLE characters(id uuid PRIMARY KEY, user_id uuid NOT NULL, name text NOT NULL, memory_enabled boolean NOT NULL);
      CREATE TABLE character_continuity_memories(id uuid PRIMARY KEY, user_id uuid NOT NULL, character_id uuid NOT NULL, source_room_id uuid NOT NULL, source_message_id uuid NOT NULL, source_mode text NOT NULL, continuity_status text NOT NULL, title text NOT NULL, summary text NOT NULL, occurred_at timestamptz NOT NULL, UNIQUE(character_id,source_message_id));
      CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
        role text NOT NULL, character_id uuid, content text, image_url text, attachment_name text, attachment_text text, emotion text, created_at timestamptz NOT NULL DEFAULT now())`);
    await admin.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [roomId, userId]);

    // Force both lock orderings on independent rooms. Pause the first operation
    // only after its real SELECT FOR UPDATE has acquired the room row lock.
    async function forcedRace(winner) {
      const raceRoom = randomUUID(), raceJob = randomUUID();
      await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [raceRoom, userId]);
      const raceInput = { id: raceJob, roomId: raceRoom, userId, content: 'race dummy', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] };
      let release, markLocked;
      const lockHeld = new Promise((resolve) => { markLocked = resolve; });
      const proceed = new Promise((resolve) => { release = resolve; });
      const firstClient = winner === 'legacy' ? legacy : queued;
      const secondClient = winner === 'legacy' ? queued : legacy;
      const paused = { query: async (text, values) => {
        const result = await firstClient.query(text, values);
        if (text.includes('FROM brainstorm_rooms') && text.includes('FOR UPDATE')) { markLocked(); await proceed; }
        return result;
      } };
      const secondPid = (await secondClient.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const first = winner === 'legacy' ? acquireLegacyWriter(paused, raceRoom, userId) : createQueue(paused, raceInput);
      let second;
      try {
        await lockHeld;
        second = winner === 'legacy' ? createQueue(secondClient, raceInput) : acquireLegacyWriter(secondClient, raceRoom, userId);
        // Attach the rejection handler immediately while the lock is held.
        const secondSettled = second.then(value => ({ value }), error => ({ error }));
        let blocked = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [secondPid])).rows[0].n > 0) { blocked = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(blocked, true, `${winner} winner must hold the room lock`);
        release();
        const firstResult = await first, secondResult = await secondSettled;
        if (winner === 'legacy') {
          assert.equal(firstResult.kind, 'acquired');
          assert.match(secondResult.error?.message ?? '', /legacy writer/);
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [raceRoom])).rows[0].n, 0);
          assert.equal(await releaseLegacyWriter(firstClient, raceRoom, userId, firstResult.token), true);
        } else {
          assert.equal(secondResult.value?.kind, 'queue_active');
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [raceRoom])).rows[0].n, 1);
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_writers WHERE room_id=$1', [raceRoom])).rows[0].n, 0);
        }
      } finally {
        release();
        await Promise.allSettled([first, ...(second ? [second] : [])]);
      }
    }
    await forcedRace('legacy');
    await forcedRace('queue');

    const input = { id: jobId, roomId, userId, content: 'queue dummy', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] };
    await assert.rejects(acquireLegacyWriter(legacy, roomId, randomUUID()), /Room not found/);
    const [writerResult, queueResult] = await Promise.allSettled([acquireLegacyWriter(legacy, roomId, userId), createQueue(queued, input)]);
    assert.equal(writerResult.status, 'fulfilled');
    let token;
    if (writerResult.value.kind === 'acquired') {
      token = writerResult.value.token;
      assert.equal(queueResult.status, 'rejected');
      assert.match(queueResult.reason.message, /legacy writer/);
      assert.equal((await acquireLegacyWriter(queued, roomId, userId)).kind, 'writer_active');
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, 0);
      await assert.rejects(withLegacyWriter(legacy, roomId, userId, token, async () => {
        await legacy.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','rolled back')", [randomUUID(), roomId]);
        throw new Error('injected failure');
      }), /injected failure/);
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, 0);
      assert.equal((await withLegacyWriter(legacy, roomId, userId, token, () => legacy.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','legacy dummy')", [randomUUID(), roomId]))).kind, 'written');
      assert.equal(await releaseLegacyWriter(legacy, roomId, userId, randomUUID()), false);
      assert.equal(await releaseLegacyWriter(legacy, roomId, userId, token), true);
      assert.equal((await withLegacyWriter(legacy, roomId, userId, token, async () => { throw new Error('must not run'); })).kind, 'stale');
      await createQueue(queued, input);
    } else {
      assert.equal(writerResult.value.kind, 'queue_active');
      assert.equal(queueResult.status, 'fulfilled');
    }
    assert.equal((await acquireLegacyWriter(legacy, roomId, userId)).kind, 'queue_active');
    // A completed job still blocks the legacy writer until continuity finalizes.
    assert.equal((await finalizeQueueContinuity(queued, jobId, userId)).kind, 'finalized');
    const after = await acquireLegacyWriter(legacy, roomId, userId);
    assert.equal(after.kind, 'acquired');
    assert.equal((await acquireLegacyWriter(queued, roomId, userId)).kind, 'writer_active');
    await assert.rejects(withLegacyWriter(legacy, roomId, userId, after.token, async () => {
      await legacy.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','must roll back')", [randomUUID(), roomId]);
      throw new Error('rollback test');
    }), /rollback test/);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE content='must roll back'")).rows[0].n, 0);
    assert.equal((await withLegacyWriter(legacy, roomId, userId, after.token, () => legacy.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','fenced write')", [randomUUID(), roomId]))).kind, 'written');
    if (token) assert.equal((await withLegacyWriter(queued, roomId, userId, token, async () => { throw new Error('must not run'); })).kind, 'stale');
    await assert.rejects(createQueue(queued, { ...input, id: randomUUID() }), /legacy writer/);
    const status = await readLegacyWriter(legacy, roomId, userId);
    assert.equal(status.gateId, after.gateId);
    assert.ok(status.createdAt instanceof Date);
    assert.equal('token' in status, false);
    await assert.rejects(readLegacyWriter(queued, roomId, randomUUID()), /Room not found/);
    await assert.rejects(revokeLegacyWriter(queued, roomId, userId, status.gateId, false), /confirmation/);
    await assert.rejects(revokeLegacyWriter(queued, roomId, randomUUID(), status.gateId, true), /Room not found/);
    assert.equal((await readLegacyWriter(legacy, roomId, userId)).gateId, status.gateId);
    const revocations = await Promise.all([
      revokeLegacyWriter(legacy, roomId, userId, status.gateId, true),
      revokeLegacyWriter(queued, roomId, userId, status.gateId, true),
    ]);
    assert.deepEqual(revocations.sort(), [false, true]);
    assert.equal((await withLegacyWriter(legacy, roomId, userId, after.token, async () => { throw new Error('must not run'); })).kind, 'stale');
    const newer = await acquireLegacyWriter(legacy, roomId, userId);
    assert.equal(newer.kind, 'acquired');
    assert.notEqual(newer.gateId, status.gateId);
    assert.equal(await revokeLegacyWriter(queued, roomId, userId, status.gateId, true), false);
    assert.equal((await readLegacyWriter(legacy, roomId, userId)).gateId, newer.gateId);
    await assert.rejects(createQueue(queued, { ...input, id: randomUUID() }), /legacy writer/);

    // Revocation waits for an already fenced transaction, then fences all later writes.
    let unblock, started;
    const proceed = new Promise((resolve) => { unblock = resolve; });
    const began = new Promise((resolve) => { started = resolve; });
    const writer = withLegacyWriter(legacy, roomId, userId, newer.token, async () => {
      await legacy.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','in flight')", [randomUUID(), roomId]);
      started(); await proceed;
    });
    let revocation;
    try {
      await began;
      const pid = (await queued.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      revocation = revokeLegacyWriter(queued, roomId, userId, newer.gateId, true);
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n > 0) { blocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(blocked, true);
    } finally { unblock(); }
    assert.equal((await writer).kind, 'written');
    assert.equal(await revocation, true);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE content='in flight'")).rows[0].n, 1);
    assert.equal((await withLegacyWriter(legacy, roomId, userId, newer.token, async () => { throw new Error('must not run'); })).kind, 'stale');
    assert.equal(await readLegacyWriter(queued, roomId, userId), null);
  } finally {
    for (const client of [legacy, queued]) await client.query('ROLLBACK').catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const client of [admin, legacy, queued]) client.release();
    await pool.end();
  }
});
