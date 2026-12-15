import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createQueue, finalizeQueueContinuity } from '../src/lib/collaborationQueue/store.ts';
import { acquireLegacyWriter, withLegacyWriter, releaseLegacyWriter, readLegacyWriter, readLegacyResolution, revokeLegacyWriter } from '../src/lib/collaborationQueue/legacyWriterGate.ts';
import { runLegacyWriterPrototype } from '../src/lib/collaborationQueue/legacyWriterPrototype.ts';

const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const db = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) || !db.pathname.endsWith('_test') || db.search || db.hash || !['postgres:', 'postgresql:'].includes(db.protocol)) throw new Error('Only a disposable local _test database is allowed');
}

test('prototype gate serializes legacy writers with queued creation across connections', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const [admin, legacy, queued, observer] = await Promise.all([pool.connect(), pool.connect(), pool.connect(), pool.connect()]);
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const userId = randomUUID(), roomId = randomUUID(), jobId = randomUUID();
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    for (const client of [admin, legacy, queued, observer]) await client.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL, scene_canonical boolean NOT NULL DEFAULT false, title text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE brainstorm_room_members(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), room_id uuid NOT NULL, character_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp());
      CREATE TABLE characters(id uuid PRIMARY KEY, user_id uuid NOT NULL, name text NOT NULL, memory_enabled boolean NOT NULL);
      CREATE TABLE character_continuity_memories(id uuid PRIMARY KEY, user_id uuid NOT NULL, character_id uuid NOT NULL, source_room_id uuid NOT NULL, source_message_id uuid NOT NULL, source_mode text NOT NULL, continuity_status text NOT NULL, title text NOT NULL, summary text NOT NULL, occurred_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(character_id,source_message_id));
      CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
        role text NOT NULL, character_id uuid, content text, image_url text, attachment_name text, attachment_text text, is_voice_note boolean NOT NULL DEFAULT false, emotion text, created_at timestamptz NOT NULL DEFAULT now())`);
    await admin.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [roomId, userId]);

    // Force both lock orderings on independent rooms. Pause the first operation
    // only after its real SELECT FOR UPDATE has acquired the room row lock.
    async function forcedRace(winner) {
      const raceRoom = randomUUID(), raceJob = randomUUID();
      await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [raceRoom, userId]);
      const raceInput = { id: raceJob, roomId: raceRoom, userId, content: 'race dummy', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] };
      let release, markLocked;
      const lockHeld = new Promise((resolve) => { markLocked = resolve; });
      const proceed = new Promise((resolve) => { release = resolve; });
      const firstClient = winner === 'legacy' ? legacy : queued;
      const secondClient = winner === 'legacy' ? queued : legacy;
      const paused = { query: async (text, values) => {
        const result = await firstClient.query(text, values);
        if (text.includes('FROM brainstorm_rooms') && text.includes('FOR UPDATE')) { markLocked(); await proceed; }
        return result;
      } };
      const secondPid = (await secondClient.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const first = winner === 'legacy' ? acquireLegacyWriter(paused, raceRoom, userId) : createQueue(paused, raceInput);
      let second;
      try {
        await lockHeld;
        second = winner === 'legacy' ? createQueue(secondClient, raceInput) : acquireLegacyWriter(secondClient, raceRoom, userId);
        // Attach the rejection handler immediately while the lock is held.
        const secondSettled = second.then(value => ({ value }), error => ({ error }));
        let blocked = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [secondPid])).rows[0].n > 0) { blocked = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(blocked, true, `${winner} winner must hold the room lock`);
        release();
        const firstResult = await first, secondResult = await secondSettled;
        if (winner === 'legacy') {
          assert.equal(firstResult.kind, 'acquired');
          assert.match(secondResult.error?.message ?? '', /legacy writer/);
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [raceRoom])).rows[0].n, 0);
          assert.equal(await releaseLegacyWriter(firstClient, raceRoom, userId, firstResult.token), true);
        } else {
          assert.equal(secondResult.value?.kind, 'queue_active');
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [raceRoom])).rows[0].n, 1);
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_writers WHERE room_id=$1', [raceRoom])).rows[0].n, 0);
        }
      } finally {
        release();
        await Promise.allSettled([first, ...(second ? [second] : [])]);
      }
    }
    await forcedRace('legacy');
    await forcedRace('queue');

    // Simulated workflow uses real fenced transactions but never invokes the actual chat route.
    const simulatedRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [simulatedRoom, userId]);
    let providerCalls = 0, releaseProvider, providerStarted;
    const startedProvider = new Promise(resolve => { providerStarted = resolve; });
    const continueProvider = new Promise(resolve => { releaseProvider = resolve; });
    const deps = {
      withClient: (fn) => fn(legacy),
      saveUser: async (client) => { const id = randomUUID(); await client.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','prototype user')", [id, simulatedRoom]); return id; },
      generate: async () => { providerCalls++; providerStarted(); await continueProvider; return { kind: 'success', reply: 'late reply' }; },
      saveReply: (client, _turn, reply) => client.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'assistant',$3)", [randomUUID(), simulatedRoom, reply]),
      finalize: (client) => client.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'assistant','continuity marker')", [randomUUID(), simulatedRoom]),
    };
    const simulated = runLegacyWriterPrototype(simulatedRoom, userId, ['first', 'second'], deps);
    try {
      await startedProvider;
      const gate = await readLegacyWriter(queued, simulatedRoom, userId);
      assert.ok(gate);
      await assert.rejects(createQueue(queued, { id: randomUUID(), roomId: simulatedRoom, userId, content: 'blocked', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] }), /legacy writer/);
      assert.equal(await revokeLegacyWriter(queued, simulatedRoom, userId, gate.gateId, true), true);
    } finally { releaseProvider(); }
    assert.equal((await simulated).kind, 'stale');
    assert.equal(providerCalls, 1);
    assert.deepEqual((await admin.query('SELECT content FROM brainstorm_messages WHERE room_id=$1', [simulatedRoom])).rows.map(row => row.content), ['prototype user']);

    // The concrete local runner uses the fenced persistence helpers end-to-end.
    process.env.DATABASE_URL = url;
    const { runFencedLegacyLocal } = await import('../src/lib/collaborationQueue/legacyFencedRunner.ts');
    const runnerRoom = randomUUID(), speakers = [randomUUID(), randomUUID(), randomUUID()];
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [runnerRoom, userId]);
    for (const [i, id] of speakers.entries()) {
      await admin.query('INSERT INTO characters(id,user_id,name,memory_enabled) VALUES($1,$2,$3,$4)', [id, userId, `Talent ${i}`, i !== 2]);
      await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [runnerRoom, id]);
    }
    await admin.query("INSERT INTO brainstorm_messages(id,room_id,role,content,attachment_name,attachment_text,created_at) VALUES($1,$2,'user','pesan lama','ref.txt','rujukan',now() - interval '2 minutes')", [randomUUID(), runnerRoom]);
    await admin.query("INSERT INTO brainstorm_messages(id,room_id,role,character_id,content,created_at) VALUES($1,$2,'assistant',$3,'jawaban lama',now() - interval '1 minute')", [randomUUID(), runnerRoom, speakers[0]]);
    await admin.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','ruang lain')", [randomUUID(), simulatedRoom]);
    const runnerInput = { roomId: runnerRoom, userId, mode: 'scene', message: { content: '@all dummy', imageUrl: null, attachmentName: null, attachmentText: null } };
    const runnerCalls = [], contexts = [];
    const runnerDeps = { withClient: fn => fn(legacy), generate: async (characterId, prior, context) => {
      contexts.push(context);
      runnerCalls.push(characterId);
      if (runnerCalls.length === 1) await queued.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','datang belakangan')", [randomUUID(), runnerRoom]);
      assert.deepEqual(prior.map(reply => reply.characterId), runnerCalls.slice(0, -1).filter(id => id !== speakers[1]));
      if (characterId === speakers[1]) return { kind: 'failed' };
      return { kind: 'success', bubbles: [{ content: `reply ${characterId}`, emotion: null, createdAt: new Date() }] };
    } };
    const runResult = await runFencedLegacyLocal(runnerInput, runnerDeps);
    assert.equal(runResult.kind, 'completed');
    assert.deepEqual(runnerCalls, speakers);
    assert.deepEqual(runResult.failed, [speakers[1]]);
    assert.equal(contexts[0].promptText, '@all dummy');
    assert.equal(contexts[0].history.length, 2);
    assert.equal(contexts[0].history[0].content, 'pesan lama' + `\n\nIsi file "ref.txt":\n<isi-file>\nrujukan\n</isi-file>`);
    assert.equal(contexts[0].history[1].content, '[Talent 0]: jawaban lama');
    assert.deepEqual(contexts[1].history, [...contexts[0].history, { role: 'user', content: '@all dummy' }, { role: 'assistant', content: `[Talent 0]: reply ${speakers[0]}` }]);
    assert.deepEqual(contexts[2].history, contexts[1].history);
    assert.equal(JSON.stringify(contexts).includes('datang belakangan'), false);
    assert.equal(JSON.stringify(contexts).includes('ruang lain'), false);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [runnerRoom])).rows[0].n, 3);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [runnerRoom])).rows[0].n, 2);
    assert.equal(await readLegacyResolution(queued, runnerRoom, userId, runResult.gateId), 'finalized');

    // Mention order and selection use the committed participant/name snapshot;
    // later renames do not change this already-selected sequence.
    const mentionRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [mentionRoom, userId]);
    const names = ['Arka Alpha', 'Sherly Beta', 'Kirana Gamma'];
    for (const [i, id] of speakers.entries()) {
      await admin.query('UPDATE characters SET name=$2 WHERE id=$1', [id, names[i]]);
      await admin.query("INSERT INTO brainstorm_room_members(room_id,character_id,created_at) VALUES($1,$2,now() + $3 * interval '1 second')", [mentionRoom, id, i]);
    }
    const mentionCalls = [];
    const mentionResult = await runFencedLegacyLocal({ ...runnerInput, roomId: mentionRoom, message: { ...runnerInput.message, content: '@Sherly @Arka @Sherly' } }, {
      withClient: fn => fn(legacy), generate: async (id, prior) => {
        mentionCalls.push(id);
        if (mentionCalls.length === 1) await queued.query("UPDATE characters SET name='Changed' WHERE id=$1", [speakers[0]]);
        assert.equal(prior.length, mentionCalls.length - 1);
        return { kind: 'success', bubbles: [{ content: 'reply', emotion: null, createdAt: new Date() }] };
      },
    });
    assert.equal(mentionResult.kind, 'completed');
    assert.deepEqual(mentionCalls, [speakers[1], speakers[0]]);
    let noMentionCalls = 0;
    const noMention = await runFencedLegacyLocal({ ...runnerInput, roomId: mentionRoom, message: { ...runnerInput.message, content: 'tanpa mention' } }, {
      withClient: fn => fn(legacy), generate: async () => { noMentionCalls++; throw new Error('must not call'); },
    });
    assert.equal(noMention.kind, 'completed');
    assert.equal(noMentionCalls, 0);
    assert.deepEqual(noMention.replies, []);

    // Rename must wait while source creation holds the character snapshot lock.
    const raceMentionRoom = randomUUID(), raceSpeaker = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [raceMentionRoom, userId]);
    await admin.query("INSERT INTO characters(id,user_id,name,memory_enabled) VALUES($1,$2,'Kirana',false)", [raceSpeaker, userId]);
    await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [raceMentionRoom, raceSpeaker]);
    await admin.query(`CREATE FUNCTION hold_mention_source() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(81235,56790); RETURN NEW; END $$`);
    await admin.query(`CREATE TRIGGER hold_mention BEFORE INSERT ON brainstorm_messages FOR EACH ROW WHEN (NEW.room_id = '${raceMentionRoom}'::uuid) EXECUTE FUNCTION hold_mention_source()`);
    await observer.query('SELECT pg_advisory_lock(81235,56790)');
    let rename, raceRun;
    try {
      const legacyPid = (await legacy.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const queuedPid = (await queued.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const blocked = async pid => {
        for (let i = 0; i < 100; i++) {
          if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n) return true;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        return false;
      };
      raceRun = runFencedLegacyLocal({ ...runnerInput, roomId: raceMentionRoom, message: { ...runnerInput.message, content: '@Kirana' } }, {
        withClient: fn => fn(legacy), generate: async id => ({ kind: 'success', bubbles: [{ content: `reply ${id}`, emotion: null, createdAt: new Date() }] }),
      });
      assert.equal(await blocked(legacyPid), true);
      rename = queued.query("UPDATE characters SET name='Nama Baru' WHERE id=$1", [raceSpeaker]);
      assert.equal(await blocked(queuedPid), true);
    } finally { await observer.query('SELECT pg_advisory_unlock(81235,56790)'); }
    const selectedBeforeRename = await raceRun;
    await rename;
    assert.equal(selectedBeforeRename.kind, 'completed');
    assert.deepEqual(selectedBeforeRename.replies.map(reply => reply.characterId), [raceSpeaker]);
    await admin.query('DROP TRIGGER hold_mention ON brainstorm_messages');
    await admin.query('DROP FUNCTION hold_mention_source()');

    // History is capped like the current route; the current prompt stays
    // separate until a successful reply exists.
    const boundedRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [boundedRoom, userId]);
    await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [boundedRoom, speakers[2]]);
    await admin.query(`INSERT INTO brainstorm_messages(id,room_id,role,content,created_at)
      SELECT gen_random_uuid(),$1,'user','old-' || n,now() - (200-n) * interval '1 second' FROM generate_series(1,125) n`, [boundedRoom]);
    let boundedContext;
    const bounded = await runFencedLegacyLocal({ ...runnerInput, roomId: boundedRoom, message: { content: '@all', imageUrl: '/image', attachmentName: null, attachmentText: null } }, {
      withClient: fn => fn(legacy), generate: async (_id, _prior, context) => { boundedContext = context; return { kind: 'failed' }; },
    });
    assert.equal(bounded.kind, 'completed');
    assert.equal(boundedContext.history.length, 119);
    assert.equal(boundedContext.history[0].content, 'old-7');
    assert.equal(boundedContext.history.at(-1).content, 'old-125');
    assert.equal(boundedContext.promptText, '@all');

    // An uncertain provider outcome leaves the gate and never retries or finalizes.
    let uncertainCalls = 0;
    await assert.rejects(runFencedLegacyLocal(runnerInput, { ...runnerDeps, generate: async () => { uncertainCalls++; throw new Error('uncertain'); } }), /uncertain/);
    assert.equal(uncertainCalls, 1);
    assert.ok(await readLegacyWriter(queued, runnerRoom, userId));
    await assert.rejects(createQueue(queued, { id: randomUUID(), roomId: runnerRoom, userId, content: 'blocked', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] }), /legacy writer/);

    // Revocation while provider is in flight fences its reply and later turns.
    const lateRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [lateRoom, userId]);
    await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [lateRoom, speakers[0]]);
    let resumeLate, startedLate, lateCalls = 0;
    const lateStarted = new Promise(resolve => { startedLate = resolve; });
    const lateContinue = new Promise(resolve => { resumeLate = resolve; });
    const lateRun = runFencedLegacyLocal({ ...runnerInput, roomId: lateRoom }, { withClient: fn => fn(legacy), generate: async () => { lateCalls++; startedLate(); await lateContinue; return { kind: 'success', bubbles: [{ content: 'too late', emotion: null, createdAt: new Date() }] }; } });
    try {
      await lateStarted;
      const active = await readLegacyWriter(queued, lateRoom, userId);
      assert.equal(await revokeLegacyWriter(queued, lateRoom, userId, active.gateId, true), true);
    } finally { resumeLate(); }
    assert.equal((await lateRun).kind, 'stale');
    assert.equal(lateCalls, 1);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [lateRoom])).rows[0].n, 0);

    // The callback rechecks the live gate between individual provider requests.
    const checkedRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [checkedRoom, userId]);
    await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [checkedRoom, speakers[0]]);
    const { checkProviderPreflight } = await import('../src/lib/ai/providerPreflight.ts');
    let startChecked, resumeChecked, checkedCalls = 0;
    const checkedStarted = new Promise(resolve => { startChecked = resolve; });
    const checkedContinue = new Promise(resolve => { resumeChecked = resolve; });
    const checkedRun = runFencedLegacyLocal({ ...runnerInput, roomId: checkedRoom }, { withClient: fn => fn(legacy), generate: async (_id, _prior, context) => {
      await checkProviderPreflight(context.beforeProviderRequest);
      checkedCalls++; startChecked(); await checkedContinue;
      await checkProviderPreflight(context.beforeProviderRequest);
      checkedCalls++;
      return { kind: 'success', bubbles: [{ content: 'unreachable', emotion: null, createdAt: new Date() }] };
    } });
    try {
      await checkedStarted;
      const active = await readLegacyWriter(queued, checkedRoom, userId);
      assert.equal(await revokeLegacyWriter(queued, checkedRoom, userId, active.gateId, true), true);
    } finally { resumeChecked(); }
    assert.equal((await checkedRun).kind, 'stale');
    assert.equal(checkedCalls, 1);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [checkedRoom])).rows[0].n, 0);

    // Corrupt the first saved reply before the second participant starts, or
    // between two provider attempts. A bad snapshot never authorizes another call.
    for (const corruption of ['content', 'deleted', 'between-attempts']) {
      const corruptRoom = randomUUID();
      await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [corruptRoom, userId]);
      for (const id of speakers.slice(0, 2)) await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [corruptRoom, id]);
      let calls = 0, damaged = false;
      const damage = async () => {
        const row = (await queued.query('SELECT message_id FROM collaboration_legacy_bubbles WHERE room_id=$1 ORDER BY turn_order,bubble_index LIMIT 1', [corruptRoom])).rows[0];
        assert.ok(row);
        if (corruption === 'deleted') await queued.query('DELETE FROM collaboration_legacy_bubbles WHERE message_id=$1', [row.message_id]);
        else await queued.query("UPDATE brainstorm_messages SET content='corrupted but nonempty' WHERE id=$1", [row.message_id]);
        damaged = true;
      };
      await assert.rejects(runFencedLegacyLocal({ ...runnerInput, roomId: corruptRoom }, {
        withClient: async fn => {
          const result = await fn(legacy);
          if (!damaged && corruption !== 'between-attempts' && result?.kind === 'written' && Array.isArray(result.value)) await damage();
          return result;
        },
        generate: async (_id, _prior, context) => {
          await checkProviderPreflight(context.beforeProviderRequest);
          calls++;
          if (corruption === 'between-attempts' && calls === 2) {
            await damage();
            await checkProviderPreflight(context.beforeProviderRequest);
            calls++;
          }
          return { kind: 'success', bubbles: [{ content: 'original reply', emotion: null, createdAt: new Date() }] };
        },
      }), /Invalid legacy reply integrity/);
      assert.equal(damaged, true);
      assert.equal(calls, corruption === 'between-attempts' ? 2 : 1);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [corruptRoom])).rows[0].n, 1);
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [corruptRoom])).rows[0].n, 0);
      const held = await readLegacyWriter(queued, corruptRoom, userId);
      assert.ok(held?.gateId);
      assert.equal(await revokeLegacyWriter(queued, corruptRoom, userId, held.gateId, true), true);
    }

    // A thrown provider error is ambiguous: no automatic retry or gate release.
    const errorRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [errorRoom, userId]);
    let errors = 0;
    await assert.rejects(runLegacyWriterPrototype(errorRoom, userId, [1], {
      ...deps, saveUser: async (client) => { await client.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','error user')", [randomUUID(), errorRoom]); return 'user'; },
      generate: async () => { errors++; throw new Error('unknown provider outcome'); },
    }), /unknown provider outcome/);
    assert.equal(errors, 1);
    assert.ok(await readLegacyWriter(queued, errorRoom, userId));
    await assert.rejects(createQueue(queued, { id: randomUUID(), roomId: errorRoom, userId, content: 'blocked', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] }), /legacy writer/);

    // Confirmed failures continue in order, with only persisted replies in later context.
    const completeRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [completeRoom, userId]);
    const seen = [];
    const completed = await runLegacyWriterPrototype(completeRoom, userId, [1, 2, 3], {
      withClient: (fn) => fn(legacy),
      saveUser: async (client) => { await client.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','complete user')", [randomUUID(), completeRoom]); return 'user'; },
      generate: async (turn, _user, prior) => { seen.push([...prior]); return turn === 2 ? { kind: 'failed' } : { kind: 'success', reply: `reply ${turn}` }; },
      saveReply: (client, _turn, reply) => client.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'assistant',$3)", [randomUUID(), completeRoom, reply]),
      finalize: (client, _user, replies) => client.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'assistant',$3)", [randomUUID(), completeRoom, `final ${replies.join(',')}`]),
    });
    assert.equal(completed.kind, 'completed');
    assert.deepEqual(seen, [[], ['reply 1'], ['reply 1']]);
    assert.deepEqual(completed.replies, ['reply 1', 'reply 3']);
    assert.equal(await readLegacyWriter(queued, completeRoom, userId), null);

    const rollbackRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [rollbackRoom, userId]);
    await assert.rejects(runLegacyWriterPrototype(rollbackRoom, userId, [], {
      withClient: (fn) => fn(legacy),
      saveUser: async (client) => { await client.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','rollback user')", [randomUUID(), rollbackRoom]); return 'user'; },
      generate: async () => { throw new Error('not called'); },
      saveReply: async () => { throw new Error('not called'); },
      finalize: async (client) => { await client.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'assistant','partial finalize')", [randomUUID(), rollbackRoom]); throw new Error('finalize failed'); },
    }), /finalize failed/);
    assert.deepEqual((await admin.query('SELECT content FROM brainstorm_messages WHERE room_id=$1', [rollbackRoom])).rows.map(row => row.content), ['rollback user']);
    assert.ok(await readLegacyWriter(queued, rollbackRoom, userId));

    // Real legacy continuity writer participates in the same fenced connection.
    // The global db module is initialized with the disposable local URL; this
    // test supplies a drizzle wrapper on `legacy`, not its default pool.
    process.env.DATABASE_URL = url;
    const { recordRoomTurnContinuityMemories } = await import('../src/lib/continuityMemory.ts');
    const memoryWriter = drizzle(legacy);
    const continuityRoom = randomUUID(), sourceId = randomUUID(), enabledChar = randomUUID(), disabledChar = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [continuityRoom, userId]);
    await admin.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','hello')", [sourceId, continuityRoom]);
    const memoryInput = { userId, roomId: continuityRoom, sourceMessageId: sourceId, sourceMode: 'scene', sceneCanonical: false, roomTitle: ' Demo ', userText: 'hello', hasImage: false, occurredAt: new Date('2025-01-01T00:00:00Z'), participants: [{ characterId: enabledChar, memoryEnabled: true }, { characterId: disabledChar, memoryEnabled: false }], replies: [{ characterId: enabledChar, characterName: 'Talent', content: 'reply' }] };
    const memoryGate = await acquireLegacyWriter(legacy, continuityRoom, userId);
    assert.equal(memoryGate.kind, 'acquired');
    await assert.rejects(withLegacyWriter(legacy, continuityRoom, userId, memoryGate.token, async () => {
      await recordRoomTurnContinuityMemories(memoryInput, memoryWriter);
      throw new Error('memory transaction rollback');
    }), /memory transaction rollback/);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [continuityRoom])).rows[0].n, 0);
    assert.equal((await withLegacyWriter(legacy, continuityRoom, userId, memoryGate.token, () => recordRoomTurnContinuityMemories(memoryInput, memoryWriter))).value, 1);
    assert.equal((await withLegacyWriter(legacy, continuityRoom, userId, memoryGate.token, () => recordRoomTurnContinuityMemories(memoryInput, memoryWriter))).value, 1);
    const storedMemory = (await admin.query('SELECT character_id,continuity_status,title,summary FROM character_continuity_memories WHERE source_room_id=$1', [continuityRoom])).rows;
    assert.deepEqual(storedMemory, [{ character_id: enabledChar, continuity_status: 'practice', title: 'Demo', summary: 'Pengguna: hello\nTalent: reply' }]);
    assert.equal(await revokeLegacyWriter(queued, continuityRoom, userId, memoryGate.gateId, true), true);
    let called = false;
    assert.equal((await withLegacyWriter(legacy, continuityRoom, userId, memoryGate.token, async () => { called = true; return recordRoomTurnContinuityMemories(memoryInput, memoryWriter); })).kind, 'stale');
    assert.equal(called, false);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [continuityRoom])).rows[0].n, 1);

    // Actual message/continuity persistence functions use one dedicated connection.
    const { saveFencedLegacyUser, saveFencedLegacyReply, finalizeFencedLegacy, finalizeAndReleaseFencedLegacy } = await import('../src/lib/collaborationQueue/legacyFencedWrites.ts');
    // The membership and ownership check must remain true until the reply
    // transaction commits, even when a writer outside the gate races it.
    await admin.query(`CREATE FUNCTION wait_legacy_reply() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.role='assistant' THEN PERFORM pg_advisory_xact_lock(81235, 56789); END IF; RETURN NEW; END $$`);
    await admin.query('CREATE TRIGGER wait_legacy_reply BEFORE INSERT ON brainstorm_messages FOR EACH ROW EXECUTE FUNCTION wait_legacy_reply()');
    const legacySavePid = (await legacy.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const editPid = (await queued.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const waitOnLock = async pid => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n > 0) return true;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return false;
    };
    for (const change of ['membership', 'owner']) {
      const room = randomUUID(), character = randomUUID(), newOwner = randomUUID();
      await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [room, userId]);
      await admin.query("INSERT INTO characters(id,user_id,name,memory_enabled) VALUES($1,$2,'racer',false)", [character, userId]);
      await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [room, character]);
      const raceGate = await acquireLegacyWriter(legacy, room, userId);
      await saveFencedLegacyUser(legacy, room, userId, raceGate.token, { content: 'race source', imageUrl: null, attachmentName: null, attachmentText: null });
      await admin.query('SELECT pg_advisory_lock(81235, 56789)');
      let save, edit;
      try {
        save = saveFencedLegacyReply(legacy, room, userId, raceGate.token, character, [{ content: 'race reply', emotion: null, createdAt: new Date() }]);
        assert.equal(await waitOnLock(legacySavePid), true, `${change}: save reached insert`);
        edit = change === 'membership'
          ? queued.query('DELETE FROM brainstorm_room_members WHERE room_id=$1 AND character_id=$2', [room, character])
          : queued.query('UPDATE characters SET user_id=$2 WHERE id=$1', [character, newOwner]);
        assert.equal(await waitOnLock(editPid), true, `${change}: edit must wait for save`);
      } finally {
        await admin.query('SELECT pg_advisory_unlock(81235, 56789)');
        await Promise.allSettled([...(save ? [save] : []), ...(edit ? [edit] : [])]);
      }
      assert.equal((await save).kind, 'written');
      await edit;
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [room])).rows[0].n, 1);
      await assert.rejects(saveFencedLegacyReply(legacy, room, userId, raceGate.token, character, [{ content: 'after edit', emotion: null, createdAt: new Date() }]), /Invalid room member/);
      assert.equal(await revokeLegacyWriter(queued, room, userId, raceGate.gateId, true), true);

      // Opposite ordering: an uncommitted edit wins first. Once committed,
      // the save must re-evaluate membership/ownership and write no bubble.
      const reverseRoom = randomUUID(), reverseCharacter = randomUUID();
      await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [reverseRoom, userId]);
      await admin.query("INSERT INTO characters(id,user_id,name,memory_enabled) VALUES($1,$2,'reverse',false)", [reverseCharacter, userId]);
      await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [reverseRoom, reverseCharacter]);
      const reverseGate = await acquireLegacyWriter(legacy, reverseRoom, userId);
      await saveFencedLegacyUser(legacy, reverseRoom, userId, reverseGate.token, { content: 'reverse source', imageUrl: null, attachmentName: null, attachmentText: null });
      let reverseSave;
      try {
        await queued.query('BEGIN');
        if (change === 'membership') await queued.query('DELETE FROM brainstorm_room_members WHERE room_id=$1 AND character_id=$2', [reverseRoom, reverseCharacter]);
        else await queued.query('UPDATE characters SET user_id=$2 WHERE id=$1', [reverseCharacter, newOwner]);
        reverseSave = saveFencedLegacyReply(legacy, reverseRoom, userId, reverseGate.token, reverseCharacter, [{ content: 'must not save', emotion: null, createdAt: new Date() }]);
        // Attach immediately so an unexpected early rejection is not unhandled.
        const settled = reverseSave.then(value => ({ value }), error => ({ error }));
        assert.equal(await waitOnLock(legacySavePid), true, `${change}: save must wait for edit`);
        await queued.query('COMMIT');
        assert.match((await settled).error?.message ?? '', /Invalid room member/);
      } finally {
        await queued.query('ROLLBACK');
        if (reverseSave) await Promise.allSettled([reverseSave]);
      }
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [reverseRoom])).rows[0].n, 0);
      assert.equal(await revokeLegacyWriter(queued, reverseRoom, userId, reverseGate.gateId, true), true);
    }
    await admin.query('DROP TRIGGER wait_legacy_reply ON brainstorm_messages');
    await admin.query('DROP FUNCTION wait_legacy_reply()');

    const writeRoom = randomUUID(), speaker = randomUUID(), foreignCharacter = randomUUID(), addedCharacter = randomUUID(), stranger = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode,title) VALUES($1,$2,'scene','write test')", [writeRoom, userId]);
    await admin.query("INSERT INTO characters(id,user_id,name,memory_enabled) VALUES($1,$2,'speaker',true),($3,$2,'disabled',false),($4,$5,'foreign',true),($6,$2,'added',true)", [speaker, userId, disabledChar, foreignCharacter, stranger, addedCharacter]);
    await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2),($1,$3)', [writeRoom, speaker, disabledChar]);
    const writeGate = await acquireLegacyWriter(legacy, writeRoom, userId);
    assert.equal(writeGate.kind, 'acquired');
    const source = await saveFencedLegacyUser(legacy, writeRoom, userId, writeGate.token, { content: 'user dummy', imageUrl: null, attachmentName: 'ref.txt', attachmentText: 'isi dummy' });
    assert.equal(source.kind, 'written');
    assert.equal(source.value.attachmentName, 'ref.txt');
    assert.equal((await admin.query('SELECT source_message_id FROM collaboration_legacy_writers WHERE room_id=$1', [writeRoom])).rows[0].source_message_id, source.value.id);
    assert.deepEqual((await admin.query('SELECT character_id FROM collaboration_legacy_participants WHERE room_id=$1 ORDER BY character_id', [writeRoom])).rows.map(row => row.character_id), [speaker, disabledChar].sort());
    await assert.rejects(saveFencedLegacyUser(legacy, writeRoom, userId, writeGate.token, { content: 'duplicate', imageUrl: null, attachmentName: null, attachmentText: null }), /already saved/);
    await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2),($1,$3)', [writeRoom, foreignCharacter, addedCharacter]);
    const time = new Date('2025-01-01T00:00:00Z');
    await admin.query("ALTER TABLE brainstorm_messages ADD CONSTRAINT fail_test_bubble CHECK (content <> 'invalid bubble')");
    await assert.rejects(saveFencedLegacyReply(legacy, writeRoom, userId, writeGate.token, speaker, [{ content: 'first bubble', emotion: null, createdAt: time }, { content: 'invalid bubble', emotion: null, createdAt: time }]));
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [writeRoom])).rows[0].n, 0);
    await admin.query('ALTER TABLE brainstorm_messages DROP CONSTRAINT fail_test_bubble');
    await admin.query('ALTER TABLE collaboration_legacy_bubbles ADD CONSTRAINT fail_link CHECK (bubble_index <> 1)');
    await assert.rejects(saveFencedLegacyReply(legacy, writeRoom, userId, writeGate.token, speaker, [{ content: 'one', emotion: null, createdAt: time }, { content: 'two', emotion: null, createdAt: time }]));
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [writeRoom])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_bubbles WHERE room_id=$1', [writeRoom])).rows[0].n, 0);
    await admin.query('ALTER TABLE collaboration_legacy_bubbles DROP CONSTRAINT fail_link');
    await assert.rejects(saveFencedLegacyReply(legacy, writeRoom, userId, writeGate.token, foreignCharacter, [{ content: 'foreign', emotion: null, createdAt: time }]), /Invalid room member/);
    await assert.rejects(saveFencedLegacyReply(legacy, writeRoom, userId, writeGate.token, addedCharacter, [{ content: 'added later', emotion: null, createdAt: time }]), /Invalid room member/);
    const savedReply = await saveFencedLegacyReply(legacy, writeRoom, userId, writeGate.token, speaker, [{ content: 'first bubble', emotion: null, createdAt: time }, { content: 'second bubble', emotion: 'happy', createdAt: time }]);
    assert.equal(savedReply.kind, 'written');
    assert.deepEqual(savedReply.value.map(row => [row.characterId, row.content]), [[speaker, 'first bubble'], [speaker, 'second bubble']]);
    await assert.rejects(saveFencedLegacyReply(legacy, writeRoom, userId, writeGate.token, speaker, [{ content: 'duplicate turn', emotion: null, createdAt: time }]), /already saved/);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_bubbles WHERE room_id=$1', [writeRoom])).rows[0].n, 2);
    const writeMemory = { ...memoryInput, roomId: writeRoom, sourceMessageId: source.value.id, userText: 'forged prompt', participants: [{ characterId: foreignCharacter, memoryEnabled: true }, { characterId: addedCharacter, memoryEnabled: true }], replies: [{ characterId: speaker, characterName: 'Fake', content: 'forged reply' }] };
    await assert.rejects(finalizeFencedLegacy(legacy, writeRoom, userId, writeGate.token, { ...writeMemory, roomId: randomUUID() }), /scope/);
    await assert.rejects(finalizeFencedLegacy(legacy, writeRoom, userId, writeGate.token, { ...writeMemory, sourceMessageId: sourceId }), /source/);
    // Finalization must not silently omit a corrupted linked reply. All
    // mutations are restored, and failed finalization retains the gate.
    const firstId = savedReply.value[0].id, secondId = savedReply.value[1].id;
    const corruptions = [
      ["UPDATE brainstorm_messages SET role='user' WHERE id=$1", "UPDATE brainstorm_messages SET role='assistant' WHERE id=$1", firstId],
      ["UPDATE brainstorm_messages SET content='  ' WHERE id=$1", "UPDATE brainstorm_messages SET content='first bubble' WHERE id=$1", firstId],
      ["UPDATE brainstorm_messages SET character_id=$2 WHERE id=$1", "UPDATE brainstorm_messages SET character_id=$2 WHERE id=$1", firstId, disabledChar, speaker],
      ["UPDATE collaboration_legacy_bubbles SET bubble_index=3 WHERE message_id=$1", "UPDATE collaboration_legacy_bubbles SET bubble_index=1 WHERE message_id=$1", secondId],
      ["UPDATE collaboration_legacy_bubbles SET turn_order=4 WHERE message_id=$1", "UPDATE collaboration_legacy_bubbles SET turn_order=0 WHERE message_id=$1", firstId],
    ];
    for (const [corrupt, restore, id, ...args] of corruptions) {
      await admin.query(corrupt, [id, ...args].slice(0, corrupt.includes('$2') ? 2 : 1));
      await assert.rejects(finalizeAndReleaseFencedLegacy(legacy, writeRoom, userId, writeGate.token, writeMemory), /Invalid legacy reply integrity/);
      assert.equal((await readLegacyWriter(observer, writeRoom, userId)).gateId, writeGate.gateId);
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [writeRoom])).rows[0].n, 0);
      assert.equal((await admin.query('SELECT continuity_finalized_at FROM collaboration_legacy_writers WHERE room_id=$1', [writeRoom])).rows[0].continuity_finalized_at, null);
      await admin.query(restore, restore.includes('$2') ? [id, args[1]] : [id]);
    }
    // A valid-looking edit and a removed trailing link preserve apparent
    // structure, but must not be blessed by a later save or finalization.
    const originalHash = (await admin.query('SELECT reply_hash FROM collaboration_legacy_writers WHERE room_id=$1', [writeRoom])).rows[0].reply_hash;
    for (const mode of ['content', 'emotion', 'last-link', 'all-links']) {
      if (mode === 'content') await admin.query("UPDATE brainstorm_messages SET content='altered text' WHERE id=$1", [firstId]);
      if (mode === 'emotion') await admin.query("UPDATE brainstorm_messages SET emotion='sad' WHERE id=$1", [firstId]);
      if (mode === 'last-link') await admin.query('DELETE FROM collaboration_legacy_bubbles WHERE message_id=$1', [secondId]);
      if (mode === 'all-links') await admin.query('DELETE FROM collaboration_legacy_bubbles WHERE room_id=$1', [writeRoom]);
      await assert.rejects(saveFencedLegacyReply(legacy, writeRoom, userId, writeGate.token, disabledChar, [{ content: 'not saved', emotion: null, createdAt: time }]), /Invalid legacy reply integrity/);
      await assert.rejects(finalizeAndReleaseFencedLegacy(legacy, writeRoom, userId, writeGate.token, writeMemory), /Invalid legacy reply integrity/);
      assert.equal((await admin.query('SELECT reply_hash FROM collaboration_legacy_writers WHERE room_id=$1', [writeRoom])).rows[0].reply_hash, originalHash);
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [writeRoom])).rows[0].n, 0);
      assert.equal((await readLegacyWriter(observer, writeRoom, userId)).gateId, writeGate.gateId);
      if (mode === 'content') await admin.query("UPDATE brainstorm_messages SET content='first bubble' WHERE id=$1", [firstId]);
      if (mode === 'emotion') await admin.query('UPDATE brainstorm_messages SET emotion=NULL WHERE id=$1', [firstId]);
      if (mode === 'all-links') await admin.query('INSERT INTO collaboration_legacy_bubbles(room_id,character_id,turn_order,bubble_index,message_id) VALUES($1,$2,0,0,$3)', [writeRoom, speaker, firstId]);
      if (mode === 'last-link' || mode === 'all-links') await admin.query('INSERT INTO collaboration_legacy_bubbles(room_id,character_id,turn_order,bubble_index,message_id) VALUES($1,$2,0,1,$3)', [writeRoom, speaker, secondId]);
    }
    const updatedBefore = (await admin.query('SELECT updated_at FROM brainstorm_rooms WHERE id=$1', [writeRoom])).rows[0].updated_at;
    await admin.query("ALTER TABLE character_continuity_memories ADD CONSTRAINT force_write_failure CHECK (title <> 'write test') NOT VALID");
    await assert.rejects(finalizeFencedLegacy(legacy, writeRoom, userId, writeGate.token, writeMemory));
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [writeRoom])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT updated_at FROM brainstorm_rooms WHERE id=$1', [writeRoom])).rows[0].updated_at.getTime(), updatedBefore.getTime());
    await admin.query('ALTER TABLE character_continuity_memories DROP CONSTRAINT force_write_failure');

    // Pause the memory insert using an advisory lock; an actual toggle update
    // on another connection must wait until the fenced finalization commits.
    await admin.query(`CREATE FUNCTION wait_memory_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(81234, 56789); RETURN NEW; END $$`);
    await admin.query('CREATE TRIGGER wait_memory BEFORE INSERT ON character_continuity_memories FOR EACH ROW EXECUTE FUNCTION wait_memory_insert()');
    await admin.query('SELECT pg_advisory_lock(81234, 56789)');
    const legacyPid = (await legacy.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const queuedPid = (await queued.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    let finalizePending, togglePending;
    const waitBlocked = async (pid) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n > 0) return true;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return false;
    };
    try {
      finalizePending = finalizeFencedLegacy(legacy, writeRoom, userId, writeGate.token, writeMemory);
      assert.equal(await waitBlocked(legacyPid), true);
      togglePending = queued.query('UPDATE characters SET memory_enabled=false WHERE id=$1', [speaker]);
      assert.equal(await waitBlocked(queuedPid), true);
    } finally {
      await admin.query('SELECT pg_advisory_unlock(81234, 56789)');
      await Promise.allSettled([...(finalizePending ? [finalizePending] : []), ...(togglePending ? [togglePending] : [])]);
      await admin.query('DROP TRIGGER wait_memory ON character_continuity_memories');
      await admin.query('DROP FUNCTION wait_memory_insert()');
    }
    assert.equal((await finalizePending).kind, 'written');
    const actualMemories = (await admin.query('SELECT character_id,summary FROM character_continuity_memories WHERE source_room_id=$1', [writeRoom])).rows;
    assert.deepEqual(actualMemories.map(row => row.character_id), [speaker]);
    assert.match(actualMemories[0].summary, /user dummy/);
    assert.match(actualMemories[0].summary, /first bubble second bubble/);
    assert.doesNotMatch(actualMemories[0].summary, /forged/);

    assert.equal((await admin.query('SELECT memory_enabled FROM characters WHERE id=$1', [speaker])).rows[0].memory_enabled, false);
    assert.equal((await finalizeFencedLegacy(legacy, writeRoom, userId, writeGate.token, writeMemory)).value, 0);
    await assert.rejects(saveFencedLegacyReply(legacy, writeRoom, userId, writeGate.token, disabledChar, [{ content: 'too late', emotion: null, createdAt: time }]), /already finalized/);
    assert.equal(await revokeLegacyWriter(queued, writeRoom, userId, writeGate.gateId, true), true);
    assert.equal(await readLegacyResolution(queued, writeRoom, userId, writeGate.gateId), 'revoked');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_participants WHERE room_id=$1', [writeRoom])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_bubbles WHERE room_id=$1', [writeRoom])).rows[0].n, 0);
    assert.equal((await saveFencedLegacyUser(legacy, writeRoom, userId, writeGate.token, { content: 'stale', imageUrl: null, attachmentName: null, attachmentText: null })).kind, 'stale');
    assert.equal((await saveFencedLegacyReply(legacy, writeRoom, userId, writeGate.token, speaker, [{ content: 'stale reply', emotion: null, createdAt: time }])).kind, 'stale');
    assert.equal((await finalizeFencedLegacy(legacy, writeRoom, userId, writeGate.token, writeMemory)).kind, 'stale');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [writeRoom])).rows[0].n, 3);

    // Finalize continuity and release the gate in one transaction. A queue
    // contender waits for the same room lock, then starts only after commit.
    const atomicRoom = randomUUID(), atomicSpeaker = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode,title) VALUES($1,$2,'scene','atomic test')", [atomicRoom, userId]);
    await admin.query("INSERT INTO characters(id,user_id,name,memory_enabled) VALUES($1,$2,'atomic',true)", [atomicSpeaker, userId]);
    await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [atomicRoom, atomicSpeaker]);
    const atomicGate = await acquireLegacyWriter(legacy, atomicRoom, userId);
    assert.equal(await readLegacyResolution(queued, atomicRoom, userId, atomicGate.gateId), 'active');
    await assert.rejects(readLegacyResolution(queued, atomicRoom, randomUUID(), atomicGate.gateId), /Room not found/);
    const atomicSource = await saveFencedLegacyUser(legacy, atomicRoom, userId, atomicGate.token, { content: 'atomic user', imageUrl: null, attachmentName: null, attachmentText: null });
    await saveFencedLegacyReply(legacy, atomicRoom, userId, atomicGate.token, atomicSpeaker, [{ content: 'atomic reply', emotion: null, createdAt: time }]);
    const atomicMemory = { ...memoryInput, roomId: atomicRoom, sourceMessageId: atomicSource.value.id };
    const atomicBefore = (await admin.query('SELECT updated_at FROM brainstorm_rooms WHERE id=$1', [atomicRoom])).rows[0].updated_at;
    await admin.query(`CREATE FUNCTION fail_atomic_release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.room_id='${atomicRoom}'::uuid THEN RAISE EXCEPTION 'release failure'; END IF; RETURN OLD; END $$`);
    await admin.query('CREATE TRIGGER fail_atomic_release AFTER DELETE ON collaboration_legacy_writers FOR EACH ROW EXECUTE FUNCTION fail_atomic_release()');
    await assert.rejects(finalizeAndReleaseFencedLegacy(legacy, atomicRoom, userId, atomicGate.token, atomicMemory), /release failure/);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [atomicRoom])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT continuity_finalized_at FROM collaboration_legacy_writers WHERE room_id=$1', [atomicRoom])).rows[0].continuity_finalized_at, null);
    assert.equal(await readLegacyResolution(queued, atomicRoom, userId, atomicGate.gateId), 'active');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_resolutions WHERE gate_id=$1', [atomicGate.gateId])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT updated_at FROM brainstorm_rooms WHERE id=$1', [atomicRoom])).rows[0].updated_at.getTime(), atomicBefore.getTime());
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_bubbles WHERE room_id=$1', [atomicRoom])).rows[0].n, 1);
    await admin.query('DROP TRIGGER fail_atomic_release ON collaboration_legacy_writers');
    await admin.query('DROP FUNCTION fail_atomic_release()');
    await admin.query(`CREATE FUNCTION wait_atomic_release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.room_id='${atomicRoom}'::uuid THEN PERFORM pg_advisory_xact_lock(81234, 56790); END IF; RETURN OLD; END $$`);
    await admin.query('CREATE TRIGGER wait_atomic_release AFTER DELETE ON collaboration_legacy_writers FOR EACH ROW EXECUTE FUNCTION wait_atomic_release()');
    await admin.query('SELECT pg_advisory_lock(81234, 56790)');
    let atomicFinalize, queueAfter, resolutionPending;
    try {
      atomicFinalize = finalizeAndReleaseFencedLegacy(legacy, atomicRoom, userId, atomicGate.token, atomicMemory);
      assert.equal(await waitBlocked(legacyPid), true);
      const queueInput = { id: randomUUID(), roomId: atomicRoom, userId, content: 'after', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] };
      queueAfter = createQueue(queued, queueInput);
      assert.equal(await waitBlocked(queuedPid), true);
      const observerPid = (await observer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      resolutionPending = readLegacyResolution(observer, atomicRoom, userId, atomicGate.gateId);
      assert.equal(await waitBlocked(observerPid), true);
    } finally { await admin.query('SELECT pg_advisory_unlock(81234, 56790)'); }
    assert.equal((await atomicFinalize).kind, 'written');
    assert.equal(await resolutionPending, 'finalized');
    assert.equal((await queueAfter).existing, false);
    await admin.query('DROP TRIGGER wait_atomic_release ON collaboration_legacy_writers');
    await admin.query('DROP FUNCTION wait_atomic_release()');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [atomicRoom])).rows[0].n, 1);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_writers WHERE room_id=$1', [atomicRoom])).rows[0].n, 0);
    assert.equal((await finalizeAndReleaseFencedLegacy(legacy, atomicRoom, userId, atomicGate.token, atomicMemory)).kind, 'stale');
    assert.equal(await readLegacyResolution(legacy, atomicRoom, userId, atomicGate.gateId), 'finalized');
    assert.equal(await readLegacyResolution(legacy, atomicRoom, userId, randomUUID()), 'unknown');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [atomicRoom])).rows[0].n, 1);

    // The combined operation also releases a gate previously finalized by
    // the older prototype, without writing continuity twice.
    const prefinalRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [prefinalRoom, userId]);
    await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [prefinalRoom, atomicSpeaker]);
    const prefinalGate = await acquireLegacyWriter(legacy, prefinalRoom, userId);
    const prefinalSource = await saveFencedLegacyUser(legacy, prefinalRoom, userId, prefinalGate.token, { content: 'no reply', imageUrl: null, attachmentName: null, attachmentText: null });
    const prefinalInput = { ...memoryInput, roomId: prefinalRoom, sourceMessageId: prefinalSource.value.id };
    assert.equal((await finalizeFencedLegacy(legacy, prefinalRoom, userId, prefinalGate.token, prefinalInput)).kind, 'written');
    assert.equal((await finalizeAndReleaseFencedLegacy(legacy, prefinalRoom, userId, prefinalGate.token, prefinalInput)).value, 0);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_writers WHERE room_id=$1', [prefinalRoom])).rows[0].n, 0);

    // A receipt failure rolls back an explicit revocation and preserves its gate.
    const revokeRoom = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [revokeRoom, userId]);
    const revokeGate = await acquireLegacyWriter(legacy, revokeRoom, userId);
    await admin.query(`ALTER TABLE collaboration_legacy_resolutions ADD CONSTRAINT fail_revocation CHECK (gate_id <> '${revokeGate.gateId}'::uuid) NOT VALID`);
    await assert.rejects(revokeLegacyWriter(queued, revokeRoom, userId, revokeGate.gateId, true));
    assert.equal(await readLegacyResolution(legacy, revokeRoom, userId, revokeGate.gateId), 'active');
    await admin.query('ALTER TABLE collaboration_legacy_resolutions DROP CONSTRAINT fail_revocation');
    assert.equal(await revokeLegacyWriter(queued, revokeRoom, userId, revokeGate.gateId, true), true);
    assert.equal(await readLegacyResolution(legacy, revokeRoom, userId, revokeGate.gateId), 'revoked');
    assert.equal(await revokeLegacyWriter(queued, revokeRoom, userId, revokeGate.gateId, true), false);
    await admin.query('DELETE FROM brainstorm_rooms WHERE id=$1', [revokeRoom]);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM collaboration_legacy_resolutions WHERE gate_id=$1', [revokeGate.gateId])).rows[0].n, 0);

    // Snapshot failure rolls back the source message and gate linkage too.
    const failedRoom = randomUUID(), failedMember = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [failedRoom, userId]);
    await admin.query("INSERT INTO characters(id,user_id,name,memory_enabled) VALUES($1,$2,'failed member',false)", [failedMember, userId]);
    await admin.query('INSERT INTO brainstorm_room_members(room_id,character_id) VALUES($1,$2)', [failedRoom, failedMember]);
    const failedGate = await acquireLegacyWriter(legacy, failedRoom, userId);
    await admin.query(`ALTER TABLE collaboration_legacy_participants ADD CONSTRAINT fail_snapshot CHECK (character_id <> '${failedMember}'::uuid) NOT VALID`);
    await assert.rejects(saveFencedLegacyUser(legacy, failedRoom, userId, failedGate.token, { content: 'rollback source', imageUrl: null, attachmentName: null, attachmentText: null }));
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [failedRoom])).rows[0].n, 0);
    assert.equal((await admin.query('SELECT source_message_id FROM collaboration_legacy_writers WHERE room_id=$1', [failedRoom])).rows[0].source_message_id, null);
    await admin.query('ALTER TABLE collaboration_legacy_participants DROP CONSTRAINT fail_snapshot');

    const input = { id: jobId, roomId, userId, content: 'queue dummy', imageUrl: null, attachmentName: null, attachmentText: null, characterIds: [] };
    await assert.rejects(acquireLegacyWriter(legacy, roomId, randomUUID()), /Room not found/);
    const [writerResult, queueResult] = await Promise.allSettled([acquireLegacyWriter(legacy, roomId, userId), createQueue(queued, input)]);
    assert.equal(writerResult.status, 'fulfilled');
    let token;
    if (writerResult.value.kind === 'acquired') {
      token = writerResult.value.token;
      assert.equal(queueResult.status, 'rejected');
      assert.match(queueResult.reason.message, /legacy writer/);
      assert.equal((await acquireLegacyWriter(queued, roomId, userId)).kind, 'writer_active');
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, 0);
      await assert.rejects(withLegacyWriter(legacy, roomId, userId, token, async () => {
        await legacy.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','rolled back')", [randomUUID(), roomId]);
        throw new Error('injected failure');
      }), /injected failure/);
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, 0);
      assert.equal((await withLegacyWriter(legacy, roomId, userId, token, () => legacy.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','legacy dummy')", [randomUUID(), roomId]))).kind, 'written');
      assert.equal(await releaseLegacyWriter(legacy, roomId, userId, randomUUID()), false);
      assert.equal(await releaseLegacyWriter(legacy, roomId, userId, token), true);
      assert.equal((await withLegacyWriter(legacy, roomId, userId, token, async () => { throw new Error('must not run'); })).kind, 'stale');
      await createQueue(queued, input);
    } else {
      assert.equal(writerResult.value.kind, 'queue_active');
      assert.equal(queueResult.status, 'fulfilled');
    }
    assert.equal((await acquireLegacyWriter(legacy, roomId, userId)).kind, 'queue_active');
    // A completed job still blocks the legacy writer until continuity finalizes.
    assert.equal((await finalizeQueueContinuity(queued, jobId, userId)).kind, 'finalized');
    const after = await acquireLegacyWriter(legacy, roomId, userId);
    assert.equal(after.kind, 'acquired');
    assert.equal((await acquireLegacyWriter(queued, roomId, userId)).kind, 'writer_active');
    await assert.rejects(withLegacyWriter(legacy, roomId, userId, after.token, async () => {
      await legacy.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','must roll back')", [randomUUID(), roomId]);
      throw new Error('rollback test');
    }), /rollback test/);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE content='must roll back'")).rows[0].n, 0);
    assert.equal((await withLegacyWriter(legacy, roomId, userId, after.token, () => legacy.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','fenced write')", [randomUUID(), roomId]))).kind, 'written');
    if (token) assert.equal((await withLegacyWriter(queued, roomId, userId, token, async () => { throw new Error('must not run'); })).kind, 'stale');
    await assert.rejects(createQueue(queued, { ...input, id: randomUUID() }), /legacy writer/);
    const status = await readLegacyWriter(legacy, roomId, userId);
    assert.equal(status.gateId, after.gateId);
    assert.ok(status.createdAt instanceof Date);
    assert.equal('token' in status, false);
    await assert.rejects(readLegacyWriter(queued, roomId, randomUUID()), /Room not found/);
    await assert.rejects(revokeLegacyWriter(queued, roomId, userId, status.gateId, false), /confirmation/);
    await assert.rejects(revokeLegacyWriter(queued, roomId, randomUUID(), status.gateId, true), /Room not found/);
    assert.equal((await readLegacyWriter(legacy, roomId, userId)).gateId, status.gateId);
    const revocations = await Promise.all([
      revokeLegacyWriter(legacy, roomId, userId, status.gateId, true),
      revokeLegacyWriter(queued, roomId, userId, status.gateId, true),
    ]);
    assert.deepEqual(revocations.sort(), [false, true]);
    assert.equal((await withLegacyWriter(legacy, roomId, userId, after.token, async () => { throw new Error('must not run'); })).kind, 'stale');
    const newer = await acquireLegacyWriter(legacy, roomId, userId);
    assert.equal(newer.kind, 'acquired');
    assert.notEqual(newer.gateId, status.gateId);
    assert.equal(await revokeLegacyWriter(queued, roomId, userId, status.gateId, true), false);
    assert.equal((await readLegacyWriter(legacy, roomId, userId)).gateId, newer.gateId);
    await assert.rejects(createQueue(queued, { ...input, id: randomUUID() }), /legacy writer/);

    // Revocation waits for an already fenced transaction, then fences all later writes.
    let unblock, started;
    const proceed = new Promise((resolve) => { unblock = resolve; });
    const began = new Promise((resolve) => { started = resolve; });
    const writer = withLegacyWriter(legacy, roomId, userId, newer.token, async () => {
      await legacy.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','in flight')", [randomUUID(), roomId]);
      started(); await proceed;
    });
    let revocation;
    try {
      await began;
      const pid = (await queued.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      revocation = revokeLegacyWriter(queued, roomId, userId, newer.gateId, true);
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n > 0) { blocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(blocked, true);
    } finally { unblock(); }
    assert.equal((await writer).kind, 'written');
    assert.equal(await revocation, true);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE content='in flight'")).rows[0].n, 1);
    assert.equal((await withLegacyWriter(legacy, roomId, userId, newer.token, async () => { throw new Error('must not run'); })).kind, 'stale');
    assert.equal(await readLegacyWriter(queued, roomId, userId), null);
  } finally {
    for (const client of [legacy, queued, observer]) await client.query('ROLLBACK').catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const client of [admin, legacy, queued, observer]) client.release();
    await pool.end();
  }
});
