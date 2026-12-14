import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { installLocalQueueSchema } from '../src/lib/collaborationQueue/localSchemaInstall.ts';
import { createQueue } from '../src/lib/collaborationQueue/store.ts';

// Opt in only to a disposable local database; this test creates and drops random schemas.
const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const db = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) || !db.pathname.endsWith('_test') || db.search || db.hash || !['postgres:', 'postgresql:'].includes(db.protocol)) {
    throw new Error('Requires an isolated local database ending in _test');
  }
}

test('isolated schema installation is atomic, repeatable and serialized across PostgreSQL connections', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const [admin, a, b] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  const schemas = Array.from({ length: 3 }, () => `queue_test_${randomUUID().replaceAll('-', '')}`);
  const [target, failing, conflict] = schemas;
  const sql = await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8');
  try {
    for (const schema of schemas) {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await admin.query(`CREATE TABLE "${schema}".brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL);
        CREATE TABLE "${schema}".brainstorm_room_members(room_id uuid NOT NULL, character_id uuid NOT NULL);
        CREATE TABLE "${schema}".brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES "${schema}".brainstorm_rooms(id) ON DELETE CASCADE,
          role text NOT NULL, character_id uuid, content text, image_url text, attachment_name text, attachment_text text, created_at timestamptz NOT NULL DEFAULT now())`);
    }
    await assert.rejects(installLocalQueueSchema(a, 'public', sql), /Invalid isolated test schema/);
    const results = await Promise.all([installLocalQueueSchema(a, target, sql), installLocalQueueSchema(b, target, sql)]);
    assert.deepEqual(results.map((result) => result.kind).sort(), ['already_installed', 'installed']);
    await a.query(`SET search_path TO "${target}"`);
    const userId = randomUUID(), roomId = randomUUID(), jobId = randomUUID();
    await a.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [roomId, userId]);
    await createQueue(a, { id: jobId, userId, roomId, content: 'pesan dummy', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] });
    assert.equal((await installLocalQueueSchema(a, target, sql)).kind, 'already_installed');
    assert.equal((await a.query('SELECT count(*)::int AS n FROM collaboration_jobs')).rows[0].n, 1);
    await assert.rejects(installLocalQueueSchema(a, target, sql + '\n-- changed'), /Incompatible/);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM collaboration_jobs')).rows[0].n, 1);

    // An error after DDL must roll back every created object and marker.
    await assert.rejects(installLocalQueueSchema(a, failing, sql + '\nSELECT missing_column FROM non_existing_test_table;'));
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2', [failing, 'collaboration_jobs'])).rows[0].n, 0);
    assert.equal((await installLocalQueueSchema(a, failing, sql)).kind, 'installed');

    // Existing unmanaged or partially removed objects are never adopted or repaired silently.
    await admin.query(`CREATE TABLE "${conflict}".collaboration_jobs(id uuid PRIMARY KEY)`);
    await assert.rejects(installLocalQueueSchema(a, conflict, sql), /Unmanaged/);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2', [conflict, 'collaboration_jobs'])).rows[0].n, 1);
    await admin.query(`DROP INDEX "${target}".collaboration_jobs_one_active_room`);
    await assert.rejects(installLocalQueueSchema(a, target, sql), /incomplete/);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM collaboration_jobs')).rows[0].n, 1);
  } finally {
    for (const client of [a, b]) await client.query('ROLLBACK').catch(() => {});
    for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const client of [admin, a, b]) client.release();
    await pool.end();
  }
});
