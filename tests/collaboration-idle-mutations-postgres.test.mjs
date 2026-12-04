import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createQueue, finalizeQueueContinuity } from '../src/lib/collaborationQueue/store.ts';
import { acquireLegacyWriter, releaseLegacyWriter } from '../src/lib/collaborationQueue/legacyWriterGate.ts';
import { clearIdleRoomHistory, deleteIdleRoom } from '../src/lib/collaborationQueue/idleRoomMutations.ts';

const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const parsed = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) || !parsed.pathname.endsWith('_test') || parsed.search || parsed.hash || !['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('Only a disposable local _test database is allowed');
}

test('idle history and room mutations serialize with queue and writer gates', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const [admin, a, b] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const userId = randomUUID(), room = randomUUID(), otherRoom = randomUUID();
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    for (const client of [admin, a, b]) await client.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL, scene_canonical boolean NOT NULL DEFAULT false, title text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL, character_id uuid NOT NULL);
      CREATE TABLE characters(id uuid PRIMARY KEY, user_id uuid NOT NULL, name text NOT NULL, memory_enabled boolean NOT NULL);
      CREATE TABLE character_continuity_memories(id uuid PRIMARY KEY, user_id uuid NOT NULL, character_id uuid NOT NULL, source_room_id uuid NOT NULL, source_message_id uuid NOT NULL, source_mode text NOT NULL, continuity_status text NOT NULL, title text NOT NULL, summary text NOT NULL, occurred_at timestamptz NOT NULL, UNIQUE(character_id,source_message_id));
      CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE, role text NOT NULL, character_id uuid, content text, image_url text, attachment_name text, attachment_text text, emotion text, created_at timestamptz NOT NULL DEFAULT now())`);
    await admin.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$3,'scene'),($2,$3,'brainstorm')", [room, otherRoom, userId]);
    const insertMessage = async (id) => admin.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','history dummy')", [randomUUID(), id]);
    const countMessages = async (id) => (await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [id])).rows[0].n;
    const input = (id, roomId = room) => ({ id, roomId, userId, content: 'queue dummy', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] });
    await insertMessage(room); await insertMessage(otherRoom);
    await assert.rejects(clearIdleRoomHistory(a, room, randomUUID()), /Room not found/);
    await assert.rejects(deleteIdleRoom(a, room, randomUUID()), /Room not found/);
    const gate = await acquireLegacyWriter(a, room, userId);
    assert.equal(gate.kind, 'acquired');
    assert.equal((await clearIdleRoomHistory(b, room, userId)).kind, 'writer_active');
    assert.equal((await deleteIdleRoom(b, room, userId)).kind, 'writer_active');
    assert.equal(await countMessages(room), 1);
    assert.equal((await clearIdleRoomHistory(b, otherRoom, userId)).kind, 'completed');
    assert.equal(await releaseLegacyWriter(a, room, userId, gate.token), true);
    const job = randomUUID();
    await createQueue(a, input(job)); // no mention is completed but not yet finalized
    assert.equal((await clearIdleRoomHistory(b, room, userId)).kind, 'queue_active');
    assert.equal((await deleteIdleRoom(b, room, userId)).kind, 'queue_active');
    assert.equal(await countMessages(room), 2);
    assert.equal((await finalizeQueueContinuity(a, job, userId)).kind, 'finalized');
    const failUpdate = { query: async (text, values) => {
      if (text.startsWith('UPDATE brainstorm_rooms')) throw new Error('injected update failure');
      return b.query(text, values);
    } };
    await assert.rejects(clearIdleRoomHistory(failUpdate, room, userId), /injected update failure/);
    assert.equal(await countMessages(room), 2);
    assert.equal((await clearIdleRoomHistory(b, room, userId)).kind, 'completed');
    assert.equal(await countMessages(room), 0);

    // Hold the room lock after a real idle check starts, and confirm both a
    // queued creation and a legacy acquisition actually wait for that lock.
    for (const contender of ['queue', 'legacy']) {
      await insertMessage(room);
      let resume, signal;
      const paused = new Promise(resolve => { resume = resolve; });
      const locked = new Promise(resolve => { signal = resolve; });
      const delayed = { query: async (text, values) => {
        const result = await a.query(text, values);
        if (text.includes('FROM brainstorm_rooms') && text.includes('FOR UPDATE')) { signal(); await paused; }
        return result;
      } };
      const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const clear = clearIdleRoomHistory(delayed, room, userId);
      let pending;
      try {
        await locked;
        pending = contender === 'queue' ? createQueue(b, input(randomUUID())) : acquireLegacyWriter(b, room, userId);
        let blocked = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n) { blocked = true; break; }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(blocked, true);
      } finally { resume(); }
      assert.equal((await clear).kind, 'completed');
      const result = await pending;
      if (contender === 'queue') {
        assert.equal(result.existing, false);
        assert.equal(await countMessages(room), 1);
        assert.equal((await clearIdleRoomHistory(a, room, userId)).kind, 'queue_active');
        assert.equal((await finalizeQueueContinuity(b, result.jobId, userId)).kind, 'finalized');
        assert.equal((await clearIdleRoomHistory(a, room, userId)).kind, 'completed');
      } else {
        assert.equal(result.kind, 'acquired');
        assert.equal(await countMessages(room), 0);
        assert.equal((await deleteIdleRoom(a, room, userId)).kind, 'writer_active');
        assert.equal(await releaseLegacyWriter(b, room, userId, result.token), true);
      }
    }
    // In the reverse order, an active gate or queue wins while the deletion
    // waits on the row lock and is then rejected without touching history.
    for (const winner of ['queue', 'legacy']) {
      await insertMessage(room);
      let resume, signal;
      const paused = new Promise(resolve => { resume = resolve; });
      const locked = new Promise(resolve => { signal = resolve; });
      const delayed = { query: async (text, values) => {
        const result = await a.query(text, values);
        if (text.includes('FROM brainstorm_rooms') && text.includes('FOR UPDATE')) { signal(); await paused; }
        return result;
      } };
      const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const first = winner === 'queue' ? createQueue(delayed, input(randomUUID())) : acquireLegacyWriter(delayed, room, userId);
      let second;
      try {
        await locked;
        second = clearIdleRoomHistory(b, room, userId);
        let blocked = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n) { blocked = true; break; }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(blocked, true);
      } finally { resume(); }
      const result = await first;
      assert.equal((await second).kind, winner === 'queue' ? 'queue_active' : 'writer_active');
      assert.equal(await countMessages(room), winner === 'queue' ? 2 : 1);
      if (winner === 'queue') assert.equal((await finalizeQueueContinuity(a, result.jobId, userId)).kind, 'finalized');
      else assert.equal(await releaseLegacyWriter(a, room, userId, result.token), true);
      assert.equal((await clearIdleRoomHistory(b, room, userId)).kind, 'completed');
    }
    assert.equal((await deleteIdleRoom(a, room, userId)).kind, 'completed');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE id=$1', [room])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE id=$1', [otherRoom])).rows[0].n, 1);
  } finally {
    for (const client of [a, b]) await client.query('ROLLBACK').catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const client of [admin, a, b]) client.release();
    await pool.end();
  }
});
