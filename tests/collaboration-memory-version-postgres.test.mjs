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
