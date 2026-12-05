import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createRoomWithMembershipLock } from '../src/lib/collaborationQueue/roomCreationPrototype.ts';
import { deleteIdleCharacter } from '../src/lib/collaborationQueue/idleCharacterMutation.ts';
import { acquireLegacyWriter, releaseLegacyWriter } from '../src/lib/collaborationQueue/legacyWriterGate.ts';

const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const db = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) || !db.pathname.endsWith('_test') || db.search || db.hash || !['postgres:', 'postgresql:'].includes(db.protocol)) throw new Error('Only a disposable local _test database is allowed');
}

test('room creation and character deletion coordinate with owner membership lock', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const [admin, a, b] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const user = randomUUID(), charId = randomUUID(), room = randomUUID();
  const input = { roomId: room, userId: user, title: 'dummy', mode: 'scene', sceneCanonical: false, characterIds: [charId] };
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    for (const c of [admin, a, b]) await c.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL, scene_canonical boolean NOT NULL DEFAULT false, title text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE characters(id uuid PRIMARY KEY, user_id uuid NOT NULL, name text NOT NULL, memory_enabled boolean NOT NULL);
      CREATE TABLE brainstorm_room_members(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE, character_id uuid NOT NULL REFERENCES characters(id) ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(room_id,character_id));
      CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE, role text NOT NULL, character_id uuid, content text, image_url text, attachment_name text, attachment_text text, emotion text, created_at timestamptz NOT NULL DEFAULT now())`);
    await admin.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    await admin.query("INSERT INTO characters VALUES($1,$2,'dummy',false)", [charId, user]);
    assert.equal((await createRoomWithMembershipLock(a, { ...input, userId: randomUUID() })).kind, 'character_not_found');
    await assert.rejects(createRoomWithMembershipLock(a, { ...input, characterIds: [charId, charId] }), /Invalid members/);
    const failing = { query: async (text, values) => {
      const result = await a.query(text, values);
      if (text.startsWith('INSERT INTO brainstorm_room_members')) throw new Error('injected failure');
      return result;
    } };
    await assert.rejects(createRoomWithMembershipLock(failing, input), /injected failure/);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_rooms')).rows[0].n, 0);

    // Selection order is intentionally unrelated to UUID sort order. Check
    // PostgreSQL's timestamp precision directly, not JS Date milliseconds.
    const five = Array.from({ length: 5 }, () => randomUUID()).sort().reverse();
    for (const id of five) await admin.query("INSERT INTO characters VALUES($1,$2,'dummy',false)", [id, user]);
    for (const [mode, count] of [['scene', 1], ['brainstorm', 2], ['scene', 5], ['brainstorm', 5]]) {
      const orderedRoom = randomUUID(), selected = five.slice(0, count);
      assert.equal((await createRoomWithMembershipLock(a, { ...input, roomId: orderedRoom, mode, characterIds: selected })).kind, 'created');
      const rows = (await admin.query('SELECT character_id, created_at::text AS exact_time FROM brainstorm_room_members WHERE room_id=$1 ORDER BY created_at', [orderedRoom])).rows;
      assert.deepEqual(rows.map(row => row.character_id), selected);
      assert.equal(new Set(rows.map(row => row.exact_time)).size, count);
    }
    // A failure after multiple inserts rolls back the entire new room.
    const rollbackRoom = randomUUID();
    let inserted = 0;
    const failSecond = { query: async (text, values) => {
      const result = await a.query(text, values);
      if (text.startsWith('INSERT INTO brainstorm_room_members') && ++inserted === 2) throw new Error('second member failure');
      return result;
    } };
    await assert.rejects(createRoomWithMembershipLock(failSecond, { ...input, roomId: rollbackRoom, characterIds: five }), /second member failure/);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE id=$1', [rollbackRoom])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE room_id=$1', [rollbackRoom])).rows[0].n, 0);

    // Idempotent retries are scoped to owner, payload, and the original room.
    const requestId = randomUUID(), idempotentRoom = randomUUID();
    const idem = { ...input, roomId: idempotentRoom, requestId };
    let resumeIdem, signalIdem;
    const lockedIdem = new Promise(r => { signalIdem = r; });
    const waitIdem = new Promise(r => { resumeIdem = r; });
    const delayedIdem = { query: async (text, values) => {
      const result = await a.query(text, values);
      if (text.includes('pg_try_advisory_xact_lock') && result.rows[0].acquired) { signalIdem(); await waitIdem; }
      return result;
    } };
    const firstIdem = createRoomWithMembershipLock(delayedIdem, idem);
    try {
      await lockedIdem;
      assert.equal((await createRoomWithMembershipLock(b, { ...idem, roomId: randomUUID() })).kind, 'busy');
    } finally { resumeIdem(); }
    assert.equal((await firstIdem).kind, 'created');
    assert.deepEqual(await createRoomWithMembershipLock(b, { ...idem, roomId: randomUUID() }), { kind: 'existing', roomId: idempotentRoom });
    assert.equal((await createRoomWithMembershipLock(b, { ...idem, title: 'changed' })).kind, 'request_conflict');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_room_creation_requests WHERE user_id=$1 AND request_id=$2', [user, requestId])).rows[0].n, 1);
    await admin.query('DELETE FROM brainstorm_rooms WHERE id=$1', [idempotentRoom]);
    assert.equal((await createRoomWithMembershipLock(b, { ...idem, roomId: randomUUID() })).kind, 'room_deleted');

    const rollbackId = randomUUID(), rollbackIdemRoom = randomUUID();
    const failLedger = { query: async (text, values) => {
      const result = await a.query(text, values);
      if (text.startsWith('INSERT INTO collaboration_room_creation_requests')) throw new Error('ledger failure');
      return result;
    } };
    await assert.rejects(createRoomWithMembershipLock(failLedger, { ...input, requestId: rollbackId, roomId: rollbackIdemRoom }), /ledger failure/);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE id=$1', [rollbackIdemRoom])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_room_creation_requests WHERE request_id=$1', [rollbackId])).rows[0].n, 0);
    assert.equal((await createRoomWithMembershipLock(b, { ...input, requestId: rollbackId, roomId: rollbackIdemRoom })).kind, 'created');
    await admin.query('DELETE FROM brainstorm_rooms WHERE id=$1', [rollbackIdemRoom]);

    // Pause after taking the owner lock, proving each conflicting operation returns busy.
    const pauseAfterLock = (client) => {
      let resume, signal;
      const wait = new Promise(r => { resume = r; });
      const locked = new Promise(r => { signal = r; });
      return { locked, resume, client: { query: async (text, values) => {
        const result = await client.query(text, values);
        if (text.includes('pg_try_advisory_xact_lock') && result.rows[0].acquired) { signal(); await wait; }
        return result;
      } } };
    };
    let paused = pauseAfterLock(a);
    let creation = createRoomWithMembershipLock(paused.client, input);
    try { await paused.locked; assert.equal((await deleteIdleCharacter(b, charId, user)).kind, 'busy'); }
    finally { paused.resume(); }
    assert.equal((await creation).kind, 'created');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE room_id=$1', [room])).rows[0].n, 1);
    const gate = await acquireLegacyWriter(a, room, user);
    assert.equal((await deleteIdleCharacter(b, charId, user)).kind, 'room_active');
    await releaseLegacyWriter(a, room, user, gate.token);

    paused = pauseAfterLock(a);
    const deletion = deleteIdleCharacter(paused.client, charId, user);
    const secondRoom = randomUUID();
    try { await paused.locked; assert.equal((await createRoomWithMembershipLock(b, { ...input, roomId: secondRoom })).kind, 'busy'); }
    finally { paused.resume(); }
    assert.equal((await deletion).kind, 'deleted');
    assert.equal((await createRoomWithMembershipLock(b, { ...input, roomId: secondRoom })).kind, 'character_not_found');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE id=$1', [secondRoom])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE room_id=$1', [room])).rows[0].n, 0);
  } finally {
    for (const c of [a, b]) await c.query('ROLLBACK').catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const c of [admin, a, b]) c.release();
    await pool.end();
  }
});
