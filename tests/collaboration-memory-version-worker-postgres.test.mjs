import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createQueue, resolveUncertainTurn } from '../src/lib/collaborationQueue/store.ts';
import { processQueuedTurn } from '../src/lib/collaborationQueue/worker.ts';
import { ProviderPreflightError } from '../src/lib/ai/providerPreflight.ts';

const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Only a local test database is allowed');

test('isolated revision harness blocks old identity correction after toggle off-on', { skip: !url, timeout: 20000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const admin = await pool.connect();
  let releaseFirst;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`SET search_path TO "${schema}", pg_catalog`);
    await admin.query(`CREATE TABLE characters(id uuid PRIMARY KEY,user_id uuid NOT NULL,name text NOT NULL,memory_enabled boolean NOT NULL,memory_summary text NOT NULL);
      CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY,user_id uuid NOT NULL,mode text NOT NULL);
      CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL REFERENCES brainstorm_rooms(id),character_id uuid NOT NULL);
      CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY,room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
        role text NOT NULL,character_id uuid,content text,image_url text,attachment_name text,attachment_text text,emotion text,created_at timestamptz NOT NULL DEFAULT now());`);
    await admin.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    await admin.query(await readFile(new URL('./fixtures/memory-toggle-version.sql', import.meta.url), 'utf8'));
    const userId = randomUUID(), roomId = randomUUID(), id = randomUUID(), characterId = randomUUID(), otherId = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [roomId, userId]);
    await admin.query("INSERT INTO characters VALUES($1,$2,'Sherly',true,'DUMMY_OLD'),($3,$2,'Arka',false,'')", [characterId, userId, otherId]);
    await admin.query('INSERT INTO brainstorm_room_members VALUES($1,$2),($1,$3)', [roomId, characterId, otherId]);
    await createQueue(admin, { id, roomId, userId, characterIds: [characterId], content: '@Sherly dummy', imageUrl: null, attachmentName: null, attachmentText: null });
    const withClient = async (fn) => {
      const client = await pool.connect();
      try { await client.query(`SET search_path TO "${schema}", pg_catalog`); return await fn(client); }
      finally { client.release(); }
    };
    let snapshotVersion, calls = 0, notifyFirst;
    const firstCalled = new Promise((resolve) => { notifyFirst = resolve; });
    const firstHeld = new Promise((resolve) => { releaseFirst = resolve; });
    const prompts = [];
    const deps = {
      withClient,
      loadRoom: async () => {
        const rows = await withClient((client) => client.query(`SELECT c.id,c.name,c.memory_enabled,c.memory_summary,coalesce(v.revision,0)::text AS revision
          FROM characters c LEFT JOIN test_memory_toggle_versions v ON v.character_id=c.id WHERE c.user_id=$1 ORDER BY c.name`, [userId]));
        const members = rows.rows.map((c) => ({ id: c.id, name: c.name, memoryEnabled: c.memory_enabled, memorySummary: c.memory_summary,
          gender: '', personality: '', shortBio: '', providerId: null }));
        snapshotVersion = rows.rows.find((c) => c.id === characterId).revision;
        return { members, mode: 'scene', sceneCanonical: false, profile: null, autoFallback: false };
      },
      loadImage: async () => null,
      turnDeps: {
        pickProviderCandidates: async () => [{ id: 'dummy' }],
        buildMemoryExtrasForTurn: async ({ character }) => ({ memorySummary: character.memorySummary }),
        buildTeamMemoryContext: async () => '',
        // Harness only: inject candidate revision check before dummy dispatch.
        // The application worker does NOT yet implement this check.
        generateBubbles: async (args) => {
          if (!await args.beforeProviderRequest()) throw new ProviderPreflightError(true);
          const valid = await withClient((client) => client.query(`SELECT 1 FROM characters c LEFT JOIN test_memory_toggle_versions v ON v.character_id=c.id
            WHERE c.id=$1 AND c.user_id=$2 AND c.memory_enabled=true AND coalesce(v.revision,0)::text=$3`, [characterId, userId, snapshotVersion]));
          if (!valid.rows.length) throw new ProviderPreflightError(false);
          calls++; prompts.push(args.memoryExtras.memorySummary);
          if (calls === 1) { notifyFirst(); await firstHeld; return { bubbles: ['[Arka]: wrong'], fallbackUsed: false, keyRotated: false }; }
          return { bubbles: ['[Sherly]: fresh'], fallbackUsed: false, keyRotated: false };
        },
      },
    };
    const first = processQueuedTurn(id, userId, deps, { ordinal: 0, uncertaintyVersion: 0 });
    let timer;
    try { await Promise.race([firstCalled, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('dummy dispatch not reached')), 5000); })]); }
    finally { clearTimeout(timer); }
    await admin.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [characterId]);
    await admin.query("UPDATE characters SET memory_enabled=true,memory_summary='DUMMY_NEW' WHERE id=$1", [characterId]);
    releaseFirst();
    assert.equal((await first).kind, 'uncertain');
    assert.equal(calls, 1);
    assert.deepEqual(prompts, ['DUMMY_OLD']);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [id])).rows[0].n, 0);
    assert.equal(await resolveUncertainTurn(admin, id, userId, 0, 'retry', 1), true);
    assert.equal((await processQueuedTurn(id, userId, deps, { ordinal: 0, uncertaintyVersion: 1 })).kind, 'succeeded');
    assert.deepEqual(prompts, ['DUMMY_OLD', 'DUMMY_NEW']);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [id])).rows[0].n, 1);
  } finally {
    if (releaseFirst) releaseFirst();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    admin.release(); await pool.end();
  }
});
