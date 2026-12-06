import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createQueue, claimNextTurn, finishTurn, readQueueStatus, resolveUncertainTurn, finalizeQueueContinuity, markTurnUncertain, promoteClaimedProviderKey, healClaimedProviderModel } from '../src/lib/collaborationQueue/store.ts';

// Explicit opt-in: only an isolated local PostgreSQL server, never DATABASE_URL.
const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw new Error('Only a local test database is allowed');
}

test('PostgreSQL: concurrent submissions, claims and stale completions', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 6 });
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const admin = await pool.connect();
  const clients = [];
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL, scene_canonical boolean NOT NULL DEFAULT false, title text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE characters(id uuid PRIMARY KEY, user_id uuid NOT NULL, name text NOT NULL, memory_enabled boolean NOT NULL);
      CREATE TABLE character_continuity_memories(id uuid PRIMARY KEY, user_id uuid NOT NULL, character_id uuid NOT NULL, source_room_id uuid NOT NULL, source_message_id uuid NOT NULL, source_mode text NOT NULL, continuity_status text NOT NULL, title text NOT NULL, summary text NOT NULL, occurred_at timestamptz NOT NULL, UNIQUE(character_id,source_message_id));
      CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL REFERENCES brainstorm_rooms(id), character_id uuid NOT NULL);
      CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
        role text NOT NULL, character_id uuid, content text, image_url text, attachment_name text, attachment_text text,
        emotion text, created_at timestamptz NOT NULL DEFAULT now());`);
    await admin.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    for (let i = 0; i < 3; i++) {
      const client = await pool.connect();
      clients.push(client);
      await client.query(`SET search_path TO "${schema}"`);
    }
    const [a, b, lock] = clients;
    const userId = randomUUID(), roomId = randomUUID(), characterIds = [randomUUID(), randomUUID()];
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [roomId, userId]);
    for (const id of characterIds) {
      await admin.query('INSERT INTO characters VALUES($1,$2,$3,true)', [id, userId, 'Test talent']);
      await admin.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [roomId, id]);
    }
    const input = { id: randomUUID(), roomId, userId, characterIds, content: '@all hi', imageUrl: null, attachmentName: null, attachmentText: null };
    const created = await Promise.all([createQueue(a, input), createQueue(b, input)]);
    assert.equal(created[0].userMessageId, created[1].userMessageId);
    assert.deepEqual(created.map((x) => x.existing).sort(), [false, true]);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages')).rows[0].n, 1);
    const claims = await Promise.all([claimNextTurn(a, input.id, userId), claimNextTurn(b, input.id, userId)]);
    assert.deepEqual(claims.map((x) => x.kind).sort(), ['claimed', 'running']);
    const claim = claims.find((x) => x.kind === 'claimed');
    const payload = { jobId: input.id, userId, ordinal: 0, claimId: claim.claimId, outcome: { kind: 'success', bubbles: [{ content: 'first', emotion: null }] } };
    const results = await Promise.all([finishTurn(a, payload), finishTurn(b, payload)]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE role='assistant'")).rows[0].n, 1);
    const second = await claimNextTurn(a, input.id, userId);
    assert.equal(second.characterId, characterIds[1]);

    // Start a transaction that holds the job lock. The competing worker starts
    // before its lease is changed, then waits; expiry must be evaluated after
    // it acquires the lock, not against its transaction start time.
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM collaboration_jobs WHERE id=$1 FOR UPDATE', [input.id]);
    const workerPid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const pending = finishTurn(b, { jobId: input.id, userId, ordinal: 1, claimId: second.claimId, outcome: { kind: 'success', bubbles: [{ content: 'late', emotion: null }] } });
    let blocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [workerPid])).rows[0].n > 0) {
        blocked = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(blocked, true, 'worker must have started and be waiting for the lock');
    await lock.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 millisecond' WHERE job_id=$1 AND ordinal=1", [input.id]);
    await lock.query('COMMIT');
    assert.equal(await pending, false);
    const views = await Promise.all([readQueueStatus(a, input.id, userId), readQueueStatus(b, input.id, userId)]);
    assert.ok(views.every((view) => view.turns[1].status === 'uncertain' && view.turns[1].uncertaintyVersion === 1));
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE content='late'")).rows[0].n, 0);
    const decisions = await Promise.all([
      resolveUncertainTurn(a, input.id, userId, 1, 'retry', 1),
      resolveUncertainTurn(b, input.id, userId, 1, 'skip', 1),
    ]);
    assert.deepEqual(decisions.sort(), [false, true]);
    const next = await claimNextTurn(a, input.id, userId);
    if (next.kind === 'claimed') {
      assert.equal(await finishTurn(a, { jobId: input.id, userId, ordinal: 1, claimId: next.claimId, outcome: { kind: 'failed' } }), true);
    } else assert.equal(next.kind, 'done');

    // A toggle update in progress wins before finalization reads the toggle.
    await lock.query('BEGIN');
    await lock.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [characterIds[0]]);
    const finalizerPid = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const finalizePending = finalizeQueueContinuity(a, input.id, userId);
    let toggleBlocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [finalizerPid])).rows[0].n > 0) { toggleBlocked = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(toggleBlocked, true, 'finalization must wait for the toggle update');
    const secondFinalizerPid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const secondFinalize = finalizeQueueContinuity(b, input.id, userId);
    let secondBlocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await admin.query('SELECT $2 = ANY(pg_blocking_pids($1)) AS blocked', [secondFinalizerPid, finalizerPid])).rows[0].blocked) { secondBlocked = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(secondBlocked, true, 'second finalizer must wait for the first job lock');
    await lock.query('COMMIT');
    assert.equal((await finalizePending).kind, 'finalized');
    assert.equal((await secondFinalize).kind, 'already_finalized');
    assert.deepEqual((await admin.query('SELECT character_id FROM character_continuity_memories')).rows.map((r) => r.character_id), [characterIds[1]]);

    // Conversely, a later toggle waits until an already-started finalization
    // finishes writing with the locked enabled value.
    const nextInput = { ...input, id: randomUUID() };
    await createQueue(a, nextInput);
    for (let ordinal = 0; ordinal < 2; ordinal++) {
      const nextClaim = await claimNextTurn(a, nextInput.id, userId);
      assert.equal(await finishTurn(a, { jobId: nextInput.id, userId, ordinal, claimId: nextClaim.claimId,
        outcome: { kind: 'success', bubbles: [{ content: `second ${ordinal}`, emotion: null }] } }), true);
    }
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE character_continuity_memories IN SHARE MODE');
    const firstFinalization = finalizeQueueContinuity(a, nextInput.id, userId);
    let insertBlocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [finalizerPid])).rows[0].n > 0) { insertBlocked = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(insertBlocked, true, 'finalizer must reach the memory insert while holding character locks');
    const lateToggle = b.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [characterIds[1]]);
    let lateBlocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await admin.query('SELECT $2 = ANY(pg_blocking_pids($1)) AS blocked', [secondFinalizerPid, finalizerPid])).rows[0].blocked) { lateBlocked = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(lateBlocked, true, 'toggle must wait for finalization character lock');
    await lock.query('COMMIT');
    assert.equal((await firstFinalization).kind, 'finalized');
    await lateToggle;
    const saved = await admin.query('SELECT character_id,source_message_id FROM character_continuity_memories ORDER BY occurred_at');
    assert.equal(saved.rows.length, 2);
    assert.ok(saved.rows.every((row) => row.character_id === characterIds[1]));
    assert.notEqual(saved.rows[0].source_message_id, saved.rows[1].source_message_id);
    assert.equal((await admin.query('SELECT memory_enabled FROM characters WHERE id=$1', [characterIds[1]])).rows[0].memory_enabled, false);
  } finally {
    if (clients[2]) await clients[2].query('ROLLBACK').catch(() => {});
    for (const client of clients) client.release();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    admin.release();
    await pool.end();
  }
});


test('PostgreSQL: fenced writes recheck lease after waiting on row locks', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const admin = await pool.connect();
  const clients = [];
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL);
      CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL REFERENCES brainstorm_rooms(id), character_id uuid NOT NULL);
      CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY,room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
        role text NOT NULL,character_id uuid,content text,image_url text,attachment_name text,attachment_text text,emotion text,created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE api_providers(id uuid PRIMARY KEY,user_id uuid,type text,base_url text,api_key text,backup_keys text,model text,updated_at timestamptz);
      CREATE TABLE characters(id uuid PRIMARY KEY,user_id uuid,provider_id uuid,model text,updated_at timestamptz);`);
    await admin.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    for (let i = 0; i < 2; i++) { const client = await pool.connect(); clients.push(client); await client.query(`SET search_path TO "${schema}"`); }
    const [worker, locker] = clients;
    const userId = randomUUID(), roomId = randomUUID(), characterId = randomUUID(), providerId = randomUUID(), jobId = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [roomId,userId]);
    await admin.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [roomId,characterId]);
    await admin.query("INSERT INTO api_providers VALUES($1,$2,'custom','http://dummy','primary','[\"backup\"]','old',now())", [providerId,userId]);
    await admin.query("INSERT INTO characters VALUES($1,$2,$3,'old',now())", [characterId,userId,providerId]);
    await createQueue(admin, { id: jobId, userId, roomId, characterIds: [characterId], content: '@x', imageUrl: null, attachmentName: null, attachmentText: null });
    const claim = await claimNextTurn(admin, jobId, userId, 120, { ordinal: 0, uncertaintyVersion: 0 });
    const key = { jobId,userId,ordinal: 0,claimId: claim.claimId };
    const promotion = { ...key,providerId,expectedKey:'primary',expectedBackups:'["backup"]',expectedType:'custom',expectedBaseUrl:'http://dummy',expectedModel:'old',newKey:'backup',newBackups:'["primary"]' };
    const healing = { ...key,providerId,providerType:'custom',providerBaseUrl:'http://dummy',providerKey:'primary',providerBackups:'["backup"]',providerModel:'old',
      characterId,characterProviderId:providerId,characterModel:'old',deadModel:'old',replacement:'new' };
    for (const [label, table, rowId, run] of [['key promotion', 'api_providers', providerId, () => promoteClaimedProviderKey(worker,promotion)], ['model healing provider', 'api_providers', providerId, () => healClaimedProviderModel(worker,healing)], ['model healing character', 'characters', characterId, () => healClaimedProviderModel(worker,healing)]]) {
      await admin.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()+interval '2 seconds' WHERE job_id=$1 AND ordinal=0", [jobId]);
      await locker.query('BEGIN');
      await locker.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [rowId]);
      const pid = (await worker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const pending = run();
      let blocked = false;
      for (let i = 0; i < 100; i++) {
        if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n > 0) { blocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(blocked, true, `${label} must wait on settings row`);
      await admin.query('SELECT pg_sleep(2.1)');
      await locker.query('COMMIT');
      assert.equal(await pending, false, `${label} must not write after lease expires`);
      const p = (await admin.query('SELECT api_key,backup_keys,model FROM api_providers WHERE id=$1', [providerId])).rows[0];
      assert.deepEqual(p, { api_key:'primary',backup_keys:'["backup"]',model:'old' });
      assert.equal((await admin.query('SELECT model FROM characters WHERE id=$1', [characterId])).rows[0].model, 'old');
    }
    for (const [label, run] of [
      ['successful finish', () => finishTurn(worker, { ...key, outcome: { kind: 'success', bubbles: [{ content: 'late', emotion: null }] } })],
      ['failed finish', () => finishTurn(worker, { ...key, outcome: { kind: 'failed', reason: 'payment' } })],
      ['uncertain transition', () => markTurnUncertain(worker, key)],
    ]) {
      await admin.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()+interval '2 seconds' WHERE job_id=$1 AND ordinal=0", [jobId]);
      await locker.query('BEGIN');
      await locker.query('SELECT ordinal FROM collaboration_turns WHERE job_id=$1 AND ordinal=0 FOR UPDATE', [jobId]);
      const pid = (await worker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const pending = run();
      let blocked = false;
      for (let i = 0; i < 100; i++) {
        if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n > 0) { blocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(blocked, true, `${label} must wait on turn row`);
      await admin.query('SELECT pg_sleep(2.1)');
      await locker.query('COMMIT');
      assert.equal(await pending, false, `${label} must not change an expired claim`);
      const turn = (await admin.query('SELECT status,uncertainty_version FROM collaboration_turns WHERE job_id=$1', [jobId])).rows[0];
      assert.deepEqual(turn, { status: 'running', uncertainty_version: 0 });
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE role='assistant'")).rows[0].n, 0);
    }
    const recovered = await readQueueStatus(worker, jobId, userId);
    assert.equal(recovered.turns[0].status, 'uncertain');
    assert.equal(recovered.turns[0].uncertaintyVersion, 1);
    assert.equal((await readQueueStatus(worker, jobId, userId)).turns[0].uncertaintyVersion, 1);
  } finally {
    if (clients[1]) await clients[1].query('ROLLBACK').catch(() => {});
    for (const client of clients) client.release();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    admin.release(); await pool.end();
  }
});
