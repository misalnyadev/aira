import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createQueue, findQueueReplay } from '../src/lib/collaborationQueue/store.ts';

const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const parsed = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) || !parsed.pathname.endsWith('_test') || parsed.search || parsed.hash || !['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('Only a disposable local _test database is allowed');
}

test('mention selection is captured under room and character locks and replay uses the committed snapshot', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const [admin, a, b] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const user = randomUUID(), room = randomUUID(), first = randomUUID(), second = randomUUID(), job = randomUUID();
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    for (const c of [admin, a, b]) await c.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL);
      CREATE TABLE characters(id uuid PRIMARY KEY, user_id uuid NOT NULL, name text NOT NULL);
      CREATE TABLE brainstorm_room_members(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id), character_id uuid NOT NULL REFERENCES characters(id), created_at timestamptz NOT NULL);
      CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE, role text NOT NULL, content text, image_url text, attachment_name text, attachment_text text)`);
    await admin.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    await admin.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'brainstorm')", [room, user]);
    await admin.query("INSERT INTO characters VALUES($1,$3,'Sherly'),($2,$3,'Arka')", [first, second, user]);
    await admin.query("INSERT INTO brainstorm_room_members VALUES($1,$3,$4,now()),($2,$3,$5,now()+interval '1 microsecond')", [randomUUID(), randomUUID(), room, first, second]);
    const input = { id: job, roomId: room, userId: user, content: '@Arka @Novi', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [], resolveMentionsInTransaction: true };
    // Rename wins first. Queue creation must actually wait and then resolve
    // against the committed name and preserve mention order.
    await a.query('BEGIN');
    await a.query("UPDATE characters SET name='Novi' WHERE id=$1", [first]);
    const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    assert.equal(await findQueueReplay(b, input), null);
    const pending = createQueue(b, input);
    try {
      let blocked = false;
      for (let i = 0; i < 100; i++) {
        if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(blocked, true);
    } finally { await a.query('COMMIT'); }
    const created = await pending;
    assert.equal(created.existing, false);
    assert.deepEqual((await admin.query('SELECT character_id FROM collaboration_turns WHERE job_id=$1 ORDER BY ordinal', [job])).rows.map(r => r.character_id), [second, first]);
    await admin.query("UPDATE characters SET name='Sherly' WHERE id=$1", [first]);
    assert.equal((await createQueue(a, input)).existing, true);
    const replay = await findQueueReplay(a, input);
    assert.equal(replay.existing, true);
    assert.equal(replay.userMessageId, created.userMessageId);
    await assert.rejects(findQueueReplay(a, { ...input, userId: randomUUID() }), /Room not found/);
    await assert.rejects(findQueueReplay(a, { ...input, content: 'berbeda' }), /Request ID conflict/);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [room])).rows[0].n, 1);
    await assert.rejects(createQueue(a, { ...input, content: '@all' }), /Request ID conflict/);
    // In the opposite order, a rename waits for the snapshot transaction and
    // the committed turns still reflect the name observed when the lock won.
    const secondRoom = randomUUID(), secondJob = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [secondRoom, user]);
    await admin.query('INSERT INTO brainstorm_room_members VALUES($1,$2,$3,now())', [randomUUID(), secondRoom, first]);
    let resume, signal;
    const paused = new Promise(resolve => { resume = resolve; });
    const captured = new Promise(resolve => { signal = resolve; });
    const delayed = { query: async (text, values) => {
      const result = await b.query(text, values);
      if (text.includes('FOR SHARE OF c')) { signal(); await paused; }
      return result;
    } };
    const secondCreate = createQueue(delayed, { ...input, id: secondJob, roomId: secondRoom, content: '@Sherly' });
    let rename;
    try {
      await captured;
      const renamerPid = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      rename = a.query("UPDATE characters SET name='Novi' WHERE id=$1", [first]);
      let blocked = false;
      for (let i = 0; i < 100; i++) {
        if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [renamerPid])).rows[0].n) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(blocked, true);
    } finally { resume(); }
    assert.equal((await secondCreate).existing, false);
    await rename;
    assert.deepEqual((await admin.query('SELECT character_id FROM collaboration_turns WHERE job_id=$1 ORDER BY ordinal', [secondJob])).rows.map(row => row.character_id), [first]);
    // A malformed foreign member cannot be snapshotted into a new request.
    const otherRoom = randomUUID(), otherCharacter = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [otherRoom, user]);
    await admin.query("INSERT INTO characters VALUES($1,$2,'Foreign')", [otherCharacter, randomUUID()]);
    await admin.query('INSERT INTO brainstorm_room_members VALUES($1,$2,$3,now())', [randomUUID(), otherRoom, otherCharacter]);
    await assert.rejects(createQueue(a, { ...input, id: randomUUID(), roomId: otherRoom }), /Invalid room members/);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [otherRoom])).rows[0].n, 0);
  } finally {
    for (const c of [a, b]) await c.query('ROLLBACK').catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const c of [admin, a, b]) c.release();
    await pool.end();
  }
});
