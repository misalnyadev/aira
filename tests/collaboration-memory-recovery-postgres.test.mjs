import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { recoverLocalMissingMemoryRevision } from '../src/lib/collaborationQueue/localMemoryRevisionRecovery.ts';
import { readLocalGuardedMemory } from '../src/lib/collaborationQueue/localMemorySnapshot.ts';

const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Only a local test database is allowed');

test('local missing revision recovery stays fresh, scoped and serialized with toggle', { skip: !url, timeout: 20000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const a = await pool.connect(), b = await pool.connect(), observer = await pool.connect();
  try {
    await a.query(`CREATE SCHEMA "${schema}"`);
    for (const db of [a, b, observer]) await db.query(`SET search_path TO "${schema}", pg_catalog`);
    await a.query(`CREATE TABLE characters(id uuid PRIMARY KEY,user_id uuid NOT NULL,memory_enabled boolean NOT NULL,memory_summary text NOT NULL);
      CREATE TABLE character_continuity_memories(id uuid PRIMARY KEY,user_id uuid NOT NULL,character_id uuid NOT NULL,source_room_id uuid NOT NULL,
        source_mode text NOT NULL,continuity_status text NOT NULL,title text NOT NULL,summary text NOT NULL,occurred_at timestamptz NOT NULL);`);
    await a.query(await readFile(new URL('./fixtures/memory-toggle-version.sql', import.meta.url), 'utf8'));
    const userId = randomUUID(), other = randomUUID(), characterId = randomUUID(), excludeRoomId = randomUUID();
    const input = { userId, characterId }, read = (revision) => readLocalGuardedMemory(a, { ...input, excludeRoomId, revision });
    await a.query("INSERT INTO characters VALUES($1,$2,true,'DUMMY')", [characterId, userId]);
    await a.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [characterId]);
    await a.query('UPDATE characters SET memory_enabled=true WHERE id=$1', [characterId]);
    assert.ok(await read('2'));
    assert.equal(await recoverLocalMissingMemoryRevision(a, input), null, 'never overwrite an existing revision');
    await a.query('DELETE FROM test_memory_toggle_versions WHERE character_id=$1', [characterId]);
    assert.equal(await recoverLocalMissingMemoryRevision(a, { ...input, userId: other }), null);
    await a.query('ALTER TABLE characters DISABLE TRIGGER test_memory_toggle_revision');
    assert.equal(await recoverLocalMissingMemoryRevision(a, input), null);
    await a.query('ALTER TABLE characters ENABLE ALWAYS TRIGGER test_memory_toggle_revision');
    const fresh = await recoverLocalMissingMemoryRevision(a, input);
    assert.equal(fresh, '-1');
    assert.equal(await read('0'), null); assert.equal(await read('2'), null);
    assert.ok(await read(fresh));
    assert.equal(await recoverLocalMissingMemoryRevision(a, input), null);
    await a.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [characterId]);
    await a.query('UPDATE characters SET memory_enabled=true WHERE id=$1', [characterId]);
    assert.equal(await read(fresh), null);
    assert.ok(await read('-3'));
    await a.query('DELETE FROM test_memory_toggle_versions WHERE character_id=$1', [characterId]);
    // A concurrent toggle takes the character row lock first. Recovery waits;
    // it must see its committed outcome, not resurrect the previous revision.
    await b.query('BEGIN');
    await b.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [characterId]);
    const bPid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const aPid = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const pending = recoverLocalMissingMemoryRevision(a, input);
    let blocked = false;
    for (let i = 0; i < 100; i++) {
      if ((await observer.query('SELECT $2=ANY(pg_blocking_pids($1)) AS blocked', [aPid, bPid])).rows[0].blocked) { blocked = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(blocked, true);
    await b.query('COMMIT');
    const second = await pending;
    assert.equal(second, '-4');
    assert.equal(await read(second), null, 'the recovered version does not switch memory on');
    await a.query('UPDATE characters SET memory_enabled=true WHERE id=$1', [characterId]);
    assert.equal(await read(second), null);
    assert.ok(await read('-5'));
    assert.equal(await read('-3'), null);
    await a.query('DELETE FROM test_memory_toggle_versions WHERE character_id=$1', [characterId]);
    const repairs = await Promise.all([recoverLocalMissingMemoryRevision(a, input), recoverLocalMissingMemoryRevision(b, input)]);
    assert.equal(repairs.filter(Boolean).length, 1, 'at most one concurrent repair wins');
    const winner = repairs.find(Boolean);
    assert.ok(BigInt(winner) < -5n);
    assert.ok(await read(winner));
    assert.equal(await read('-5'), null);
    // A rolled-back repair consumes its sequence number; it must not be reused.
    await a.query('DELETE FROM test_memory_toggle_versions WHERE character_id=$1', [characterId]);
    await a.query('BEGIN');
    const rolledBack = await recoverLocalMissingMemoryRevision(a, input);
    await a.query('ROLLBACK');
    const afterRollback = await recoverLocalMissingMemoryRevision(a, input);
    assert.ok(BigInt(afterRollback) < BigInt(rolledBack));
    assert.equal(await read(rolledBack), null);
    assert.ok(await read(afterRollback));
  } finally {
    await b.query('ROLLBACK').catch(() => {});
    await a.query('ROLLBACK').catch(() => {});
    await a.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    a.release(); b.release(); observer.release(); await pool.end();
  }
});
