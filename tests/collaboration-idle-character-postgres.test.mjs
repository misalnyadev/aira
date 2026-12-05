import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { acquireLegacyWriter, releaseLegacyWriter } from '../src/lib/collaborationQueue/legacyWriterGate.ts';
import { createQueue, finalizeQueueContinuity } from '../src/lib/collaborationQueue/store.ts';
import { deleteIdleCharacter, tryLockOwnerMembership } from '../src/lib/collaborationQueue/idleCharacterMutation.ts';

const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const db = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) || !db.pathname.endsWith('_test') || db.search || db.hash || !['postgres:', 'postgresql:'].includes(db.protocol)) throw new Error('Only a disposable local _test database is allowed');
}

test('local character deletion prototype fails closed on active or locked rooms and owner lock', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const [admin, a, b] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const user = randomUUID(), charId = randomUUID(), room1 = randomUUID(), room2 = randomUUID();
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    for (const c of [admin, a, b]) await c.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL, scene_canonical boolean NOT NULL DEFAULT false, title text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE characters(id uuid PRIMARY KEY, user_id uuid NOT NULL, name text NOT NULL, memory_enabled boolean NOT NULL);
      CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE, character_id uuid NOT NULL REFERENCES characters(id) ON DELETE CASCADE);
      CREATE TABLE character_continuity_memories(id uuid PRIMARY KEY, user_id uuid NOT NULL, character_id uuid NOT NULL, source_room_id uuid NOT NULL, source_message_id uuid NOT NULL, source_mode text NOT NULL, continuity_status text NOT NULL, title text NOT NULL, summary text NOT NULL, occurred_at timestamptz NOT NULL, UNIQUE(character_id,source_message_id));
      CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE, role text NOT NULL, character_id uuid, content text, image_url text, attachment_name text, attachment_text text, emotion text, created_at timestamptz NOT NULL DEFAULT now())`);
    await admin.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    await admin.query("INSERT INTO characters VALUES($1,$2,'dummy',false)", [charId, user]);
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$3,'scene'),($2,$3,'scene')", [room1, room2, user]);
    await admin.query('INSERT INTO brainstorm_room_members VALUES($1,$3),($2,$3)', [room1, room2, charId]);
    await assert.rejects(deleteIdleCharacter(a, charId, randomUUID()), /Character not found/);
    const gate = await acquireLegacyWriter(a, room1, user);
    assert.equal((await deleteIdleCharacter(b, charId, user)).kind, 'room_active');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE character_id=$1', [charId])).rows[0].n, 2);
    assert.equal(await releaseLegacyWriter(a, room1, user, gate.token), true);
    // Malformed cross-owner membership must not hide an active room.
    const foreignOwner = randomUUID(), foreignRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [foreignRoom, foreignOwner]);
    await admin.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [foreignRoom, charId]);
    const foreignGate = await acquireLegacyWriter(a, foreignRoom, foreignOwner);
    assert.equal((await deleteIdleCharacter(b, charId, user)).kind, 'room_active');
    assert.equal(await releaseLegacyWriter(a, foreignRoom, foreignOwner, foreignGate.token), true);
    await admin.query('DELETE FROM brainstorm_room_members WHERE room_id=$1', [foreignRoom]);
    const jobId = randomUUID();
    await createQueue(a, { id: jobId, roomId: room2, userId: user, content: 'dummy', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] });
    assert.equal((await deleteIdleCharacter(b, charId, user)).kind, 'room_active');
    assert.equal((await finalizeQueueContinuity(a, jobId, user)).kind, 'finalized');
    await a.query('BEGIN');
    assert.equal(await tryLockOwnerMembership(a, user), true);
    assert.equal((await deleteIdleCharacter(b, charId, user)).kind, 'busy');
    await a.query('ROLLBACK');
    await a.query('BEGIN');
    await a.query('SELECT id FROM brainstorm_rooms WHERE id=$1 FOR UPDATE', [room2]);
    assert.equal((await deleteIdleCharacter(b, charId, user)).kind, 'busy');
    await a.query('ROLLBACK');
    await a.query('BEGIN');
    await a.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [charId]);
    assert.equal((await deleteIdleCharacter(b, charId, user)).kind, 'busy');
    await a.query('ROLLBACK');
    const failing = { query: async (text, values) => {
      const result = await b.query(text, values);
      if (text.startsWith('DELETE FROM characters')) throw new Error('injected rollback');
      return result;
    } };
    await assert.rejects(deleteIdleCharacter(failing, charId, user), /injected rollback/);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE character_id=$1', [charId])).rows[0].n, 2);
    assert.equal((await deleteIdleCharacter(b, charId, user)).kind, 'deleted');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM characters WHERE id=$1', [charId])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE character_id=$1', [charId])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE id=ANY($1::uuid[])', [[room1, room2]])).rows[0].n, 2);
  } finally {
    for (const c of [a, b]) await c.query('ROLLBACK').catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const c of [admin, a, b]) c.release();
    await pool.end();
  }
});
