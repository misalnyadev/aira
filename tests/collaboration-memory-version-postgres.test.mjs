import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

// Only explicitly supplied local PostgreSQL; no production DATABASE_URL.
const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Only a local test database is allowed');

test('isolated prototype detects memory off-on revisions and rolls back with toggle', { skip: !url, timeout: 20000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const a = await pool.connect(), b = await pool.connect();
  try {
    await a.query(`CREATE SCHEMA "${schema}"`);
    await a.query(`SET search_path TO "${schema}", pg_catalog`);
    await b.query(`SET search_path TO "${schema}", pg_catalog`);
    await a.query('CREATE TABLE characters(id uuid PRIMARY KEY,user_id uuid NOT NULL,memory_enabled boolean NOT NULL,memory_summary text NOT NULL)');
    await a.query(await readFile(new URL('./fixtures/memory-toggle-version.sql', import.meta.url), 'utf8'));
    const owner = randomUUID(), stranger = randomUUID(), id = randomUUID();
    await a.query("INSERT INTO characters VALUES($1,$2,true,'synthetic old memory')", [id, owner]);
    // Version and memory snapshot are read together in a single statement.
    const snapshot = async (client, userId) => (await client.query(`SELECT c.memory_enabled,c.memory_summary,coalesce(v.revision,0)::text AS revision
      FROM characters c LEFT JOIN test_memory_toggle_versions v ON v.character_id=c.id WHERE c.id=$1 AND c.user_id=$2`, [id, userId])).rows[0];
    const check = async (client, userId, revision) => (await client.query(`SELECT 1 FROM characters c
      LEFT JOIN test_memory_toggle_versions v ON v.character_id=c.id WHERE c.id=$1 AND c.user_id=$2 AND c.memory_enabled=true
        AND coalesce(v.revision,0)::text=$3`, [id, userId, revision])).rows.length === 1;
    const initial = await snapshot(a, owner);
    assert.deepEqual(initial, { memory_enabled: true, memory_summary: 'synthetic old memory', revision: '0' });
    assert.equal(await check(a, stranger, initial.revision), false);
    await a.query('UPDATE characters SET memory_enabled=true WHERE id=$1', [id]);
    assert.equal(await check(a, owner, initial.revision), true, 'unchanged toggle does not invalidate');
    await b.query('BEGIN');
    await b.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [id]);
    assert.equal(await check(a, owner, initial.revision), true, 'uncommitted toggle is not yet visible');
    await b.query('ROLLBACK');
    assert.equal(await check(a, owner, initial.revision), true, 'rolled back toggle has no revision');
    await b.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [id]);
    assert.equal(await check(a, owner, initial.revision), false);
    await b.query('UPDATE characters SET memory_enabled=true,memory_summary=$2 WHERE id=$1', [id, 'synthetic new memory']);
    assert.equal(await check(a, owner, initial.revision), false, 'off-on must invalidate old prompt');
    const updated = await snapshot(a, owner);
    assert.deepEqual(updated, { memory_enabled: true, memory_summary: 'synthetic new memory', revision: '2' });
    assert.equal(await check(a, owner, updated.revision), true);
    await a.query('DELETE FROM characters WHERE id=$1', [id]);
    assert.equal(await check(a, owner, updated.revision), false);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM test_memory_toggle_versions')).rows[0].n, 0);
  } finally {
    await b.query('ROLLBACK').catch(() => {});
    await a.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    a.release(); b.release(); await pool.end();
  }
});

test('isolated prototype serializes toggle writers and needs fresh read snapshots', { skip: !url, timeout: 20000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const a = await pool.connect(), b = await pool.connect(), c = await pool.connect();
  try {
    await a.query(`CREATE SCHEMA "${schema}"`);
    for (const client of [a, b, c]) await client.query(`SET search_path TO "${schema}", pg_catalog`);
    await a.query('CREATE TABLE characters(id uuid PRIMARY KEY,user_id uuid NOT NULL,memory_enabled boolean NOT NULL,memory_summary text NOT NULL)');
    await a.query(await readFile(new URL('./fixtures/memory-toggle-version.sql', import.meta.url), 'utf8'));
    const owner = randomUUID(), id = randomUUID();
    await a.query("INSERT INTO characters VALUES($1,$2,true,'marker')", [id, owner]);
    const read = async (client) => (await client.query(`SELECT c.memory_enabled,coalesce(v.revision,0)::text AS revision
      FROM characters c LEFT JOIN test_memory_toggle_versions v ON v.character_id=c.id WHERE c.id=$1 AND c.user_id=$2`, [id, owner])).rows[0];
    // A plain snapshot reader does not lock the toggle, even when its
    // transaction remains open. Writer b changes it before a commits.
    await a.query('BEGIN');
    assert.deepEqual(await read(a), { memory_enabled: true, revision: '0' });
    await b.query("SET statement_timeout='3s'");
    await b.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [id]);
    assert.deepEqual(await read(a), { memory_enabled: false, revision: '1' });
    await a.query('COMMIT');
    await b.query('UPDATE characters SET memory_enabled=true WHERE id=$1', [id]);
    // Under REPEATABLE READ, even a subsequent query in the same transaction
    // sees the old toggle. This is deliberately a demonstration, not safety.
    await a.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    assert.deepEqual(await read(a), { memory_enabled: true, revision: '2' });
    await b.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [id]);
    assert.deepEqual(await read(a), { memory_enabled: true, revision: '2' });
    await a.query('COMMIT');
    assert.deepEqual(await read(a), { memory_enabled: false, revision: '3' });
    await b.query('UPDATE characters SET memory_enabled=true WHERE id=$1', [id]);
    // Two real concurrent writers serialize via the character row; both
    // revisions survive when the later writer flips the toggle back on.
    await b.query('BEGIN');
    await b.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [id]);
    const bPid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const cPid = (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const pending = c.query('UPDATE characters SET memory_enabled=true WHERE id=$1', [id]);
    let blocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await a.query('SELECT $2=ANY(pg_blocking_pids($1)) AS blocked', [cPid, bPid])).rows[0].blocked) { blocked = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(blocked, true, 'second writer must wait on the first writer');
    assert.deepEqual(await read(a), { memory_enabled: true, revision: '4' }, 'uncommitted change is invisible');
    await b.query('COMMIT');
    await pending;
    assert.deepEqual(await read(a), { memory_enabled: true, revision: '6' });
  } finally {
    await b.query('ROLLBACK').catch(() => {});
    await a.query('ROLLBACK').catch(() => {});
    await a.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    a.release(); b.release(); c.release(); await pool.end();
  }
});
