import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { QueueContextIntegrityError, createQueue, claimNextTurn, finishTurn, finalizeQueueContinuity, readQueueStatus, findActiveQueue } from '../src/lib/collaborationQueue/store.ts';
import { buildRoomContinuitySummary } from '../src/lib/continuitySummary.ts';

async function setup() {
  const db = new PGlite();
  await db.exec(`CREATE TABLE users(id uuid PRIMARY KEY);
    CREATE TABLE characters(id uuid PRIMARY KEY, user_id uuid, name text, memory_enabled boolean NOT NULL);
    CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL, scene_canonical boolean NOT NULL DEFAULT false, title text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL REFERENCES brainstorm_rooms(id), character_id uuid NOT NULL);
    CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
      role text NOT NULL, character_id uuid, content text, image_url text, attachment_name text, attachment_text text, emotion text, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE character_continuity_memories(id uuid PRIMARY KEY, user_id uuid NOT NULL, character_id uuid NOT NULL, source_room_id uuid NOT NULL,
      source_message_id uuid NOT NULL, source_mode text NOT NULL, continuity_status text NOT NULL, title text NOT NULL, summary text NOT NULL, occurred_at timestamptz NOT NULL,
      UNIQUE(character_id,source_message_id));`);
  await db.exec(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
  const userId = randomUUID(), roomId = randomUUID(), id = randomUUID(), ids = [randomUUID(), randomUUID(), randomUUID()];
  await db.query('INSERT INTO users VALUES($1)', [userId]);
  for (const [i, characterId] of ids.entries()) await db.query('INSERT INTO characters VALUES($1,$2,$3,$4)', [characterId, userId, ['Sherly','Arka','Baru'][i], i !== 1]);
  await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode,title) VALUES($1,$2,'scene','Uji')", [roomId, userId]);
  for (const characterId of ids.slice(0, 2)) await db.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [roomId, characterId]);
  const input = { id, roomId, userId, characterIds: ids.slice(0, 2), content: '@all halo', imageUrl: null, attachmentName: null, attachmentText: null };
  await createQueue(db, input);
  return { db, input, ids };
}
async function complete(db, input) {
  for (let i = 0; i < 2; i++) {
    const claim = await claimNextTurn(db, input.id, input.userId);
    await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: i, claimId: claim.claimId,
      outcome: { kind: 'success', bubbles: [{ content: i ? 'Jawab dua' : 'Jawab satu', emotion: null }] } });
  }
}

test('finalization is atomic, idempotent, scoped to original participants and current toggles', async () => {
  const { db, input, ids } = await setup();
  try {
    assert.equal((await finalizeQueueContinuity(db, input.id, input.userId)).kind, 'pending');
    await assert.rejects(finalizeQueueContinuity(db, input.id, randomUUID()), /Queue not found/);
    await complete(db, input);
    await db.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [input.roomId, ids[2]]);
    assert.equal(await findActiveQueue(db, input.roomId, input.userId), input.id);
    assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'consistent');
    await assert.rejects(createQueue(db, { ...input, id: randomUUID() }), /active queue/);
    assert.equal((await finalizeQueueContinuity(db, input.id, input.userId)).kind, 'finalized');
    const memories = (await db.query('SELECT character_id,summary,continuity_status FROM character_continuity_memories')).rows;
    assert.equal(memories.length, 1);
    assert.equal(memories[0].character_id, ids[0]);
    assert.equal(memories[0].continuity_status, 'practice');
    assert.equal(memories[0].summary, buildRoomContinuitySummary('@all halo', false, [
      { characterId: ids[0], characterName: 'Sherly', content: 'Jawab satu' },
      { characterId: ids[1], characterName: 'Arka', content: 'Jawab dua' },
    ]));
    await db.query('UPDATE characters SET memory_enabled=true WHERE id=$1', [ids[1]]);
    assert.equal((await finalizeQueueContinuity(db, input.id, input.userId)).kind, 'already_finalized');
    assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 1);
    assert.equal(await findActiveQueue(db, input.roomId, input.userId), null);
  } finally { await db.close(); }
});

test('failed memory insert rolls back finalization and can be retried without duplicate replies', async () => {
  const { db, input } = await setup();
  try {
    await complete(db, input);
    await db.exec('ALTER TABLE character_continuity_memories ADD CONSTRAINT force_failure CHECK (summary <> summary)');
    await assert.rejects(finalizeQueueContinuity(db, input.id, input.userId));
    assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].continuity_finalized_at, null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
    await db.exec('ALTER TABLE character_continuity_memories DROP CONSTRAINT force_failure');
    assert.equal((await finalizeQueueContinuity(db, input.id, input.userId)).kind, 'finalized');
    assert.equal((await db.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE role='assistant'")).rows[0].n, 2);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 1);
  } finally { await db.close(); }
});

test('a completed request with no replies produces no memory', async () => {
  const { db, input } = await setup();
  try {
    for (let i = 0; i < 2; i++) {
      const claim = await claimNextTurn(db, input.id, input.userId);
      await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: i, claimId: claim.claimId, outcome: { kind: 'failed' } });
    }
    assert.equal((await finalizeQueueContinuity(db, input.id, input.userId)).kind, 'finalized');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
  } finally { await db.close(); }
});

test('continuity summary preserves legacy newline formatting', () => {
  assert.equal(buildRoomContinuitySummary('Halo', false, [{ characterId: 'a', characterName: 'A', content: 'Hai' }]), 'Pengguna: Halo\nA: Hai');
});

test('inconsistent successful replies block continuity and its marker even with memory disabled', async () => {
  for (const corruption of ['last-missing', 'extra', 'wrong-role', 'wrong-room', 'wrong-character', 'blank']) {
    for (const memoryEnabled of [true, false]) {
      const { db, input, ids } = await setup();
      try {
        await db.query('UPDATE characters SET memory_enabled=$1 WHERE id=ANY($2::uuid[])', [memoryEnabled, ids]);
        const first = await claimNextTurn(db, input.id, input.userId);
        await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: first.claimId,
          outcome: { kind: 'success', bubbles: [{ content: 'Satu', emotion: null }, { content: 'Dua', emotion: null }] } });
        const second = await claimNextTurn(db, input.id, input.userId);
        await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 1, claimId: second.claimId,
          outcome: { kind: 'failed' } });
        const links = (await db.query('SELECT message_id FROM collaboration_turn_messages WHERE job_id=$1 AND ordinal=0 ORDER BY bubble_index', [input.id])).rows;
        if (corruption === 'last-missing') await db.query('DELETE FROM brainstorm_messages WHERE id=$1', [links[1].message_id]);
        if (corruption === 'extra') {
          const extra = randomUUID();
          await db.query("INSERT INTO brainstorm_messages(id,room_id,role,character_id,content) VALUES($1,$2,'assistant',$3,'Extra')", [extra, input.roomId, ids[0]]);
          await db.query('INSERT INTO collaboration_turn_messages VALUES($1,0,2,$2)', [input.id, extra]);
        }
        if (corruption === 'wrong-role') await db.query("UPDATE brainstorm_messages SET role='user' WHERE id=$1", [links[0].message_id]);
        if (corruption === 'wrong-character') await db.query('UPDATE brainstorm_messages SET character_id=$1 WHERE id=$2', [ids[1], links[0].message_id]);
        if (corruption === 'blank') await db.query("UPDATE brainstorm_messages SET content='' WHERE id=$1", [links[0].message_id]);
        if (corruption === 'wrong-room') {
          const room = randomUUID();
          await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [room, input.userId]);
          await db.query('UPDATE brainstorm_messages SET room_id=$1 WHERE id=$2', [room, links[0].message_id]);
        }
        const updatedBefore = (await db.query('SELECT updated_at FROM brainstorm_rooms WHERE id=$1', [input.roomId])).rows[0].updated_at;
        assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'inconsistent');
        assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'inconsistent');
        await assert.rejects(readQueueStatus(db, input.id, randomUUID()), /Queue not found/);
        await assert.rejects(finalizeQueueContinuity(db, input.id, input.userId), /Queue context integrity check failed/);
        assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].continuity_finalized_at, null);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
        assert.equal((await db.query('SELECT updated_at FROM brainstorm_rooms WHERE id=$1', [input.roomId])).rows[0].updated_at.getTime(), updatedBefore.getTime());
        assert.equal(await findActiveQueue(db, input.roomId, input.userId), input.id);
      } finally { await db.close(); }
    }
  }
});

test('status reports no integrity verdict for active jobs and fails closed on DB errors', async () => {
  const { db, input } = await setup();
  try {
    assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, null);
    const activeFailure = { query: async (text, values) => {
      if (text.includes('t.character_id AS expected_character_id')) throw new Error('private active failure');
      return db.query(text, values);
    } };
    await assert.rejects(readQueueStatus(activeFailure, input.id, input.userId), /private active failure/);
    await complete(db, input);
    const failing = { query: async (text, values) => {
      if (text.includes('t.character_id AS expected_character_id')) throw new Error('private database failure');
      return db.query(text, values);
    } };
    await assert.rejects(readQueueStatus(failing, input.id, input.userId), /private database failure/);
    assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'consistent');
    assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].continuity_finalized_at, null);
  } finally { await db.close(); }
});


test('completed marker cannot finalize with an unfinished turn', async () => {
  for (const state of ['waiting', 'running', 'uncertain']) {
    const { db, input } = await setup();
    try {
      if (state !== 'waiting') {
        const claim = await claimNextTurn(db, input.id, input.userId);
        assert.equal(claim.kind, 'claimed');
        if (state === 'uncertain') {
          await db.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [input.id]);
          await readQueueStatus(db, input.id, input.userId);
        }
      }
      // Simulate an inconsistent job marker, not a repair feature.
      await db.query("UPDATE collaboration_jobs SET status='completed' WHERE id=$1", [input.id]);
      const status = await readQueueStatus(db, input.id, input.userId);
      assert.equal(status.turns[0].status, state);
      assert.equal(status.contextIntegrity, 'inconsistent');
      await assert.rejects(finalizeQueueContinuity(db, input.id, input.userId), error => error instanceof QueueContextIntegrityError);
      assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].continuity_finalized_at, null);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
      assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'inconsistent');
    } finally { await db.close(); }
  }
});

test('completed no-mention job with zero turns still finalizes without memory', async () => {
  const { db, input } = await setup();
  try {
    await db.query('DELETE FROM collaboration_jobs WHERE id=$1', [input.id]);
    const noMention = { ...input, id: randomUUID(), characterIds: [], content: 'halo' };
    await createQueue(db, noMention);
    const status = await readQueueStatus(db, noMention.id, noMention.userId);
    assert.deepEqual(status.turns, []);
    assert.equal(status.contextIntegrity, 'consistent');
    assert.equal((await finalizeQueueContinuity(db, noMention.id, noMention.userId)).kind, 'finalized');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
  } finally { await db.close(); }
});

test('missing selected turn rows block finalization, including complete loss', async () => {
  for (const missing of ['first', 'last', 'all']) {
    const { db, input } = await setup();
    try {
      await complete(db, input);
      assert.equal((await db.query('SELECT expected_turn_count FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].expected_turn_count, 2);
      await db.query(`DELETE FROM collaboration_turns WHERE job_id=$1 ${missing === 'all' ? '' : 'AND ordinal=$2'}`,
        missing === 'all' ? [input.id] : [input.id, missing === 'first' ? 0 : 1]);
      assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'inconsistent');
      await assert.rejects(finalizeQueueContinuity(db, input.id, input.userId), error => error instanceof QueueContextIntegrityError);
      assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].continuity_finalized_at, null);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
      assert.equal(await findActiveQueue(db, input.roomId, input.userId), input.id);
    } finally { await db.close(); }
  }
});

test('changed identity of a failed turn blocks finalization without relying on bubbles', async () => {
  const { db, input } = await setup();
  try {
    for (let i = 0; i < 2; i++) {
      const claim = await claimNextTurn(db, input.id, input.userId);
      await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: i, claimId: claim.claimId, outcome: { kind: 'failed' } });
    }
    await db.query('UPDATE collaboration_turns SET character_id=$2 WHERE job_id=$1 AND ordinal=1', [input.id, randomUUID()]);
    const status = await readQueueStatus(db, input.id, input.userId);
    assert.deepEqual(status.turns.map(t => t.status), ['failed', 'failed']);
    assert.equal(status.contextIntegrity, 'inconsistent');
    await assert.rejects(finalizeQueueContinuity(db, input.id, input.userId), error => error instanceof QueueContextIntegrityError);
    assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].continuity_finalized_at, null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
  } finally { await db.close(); }
});

test('changed original source blocks completed continuity even when replies are intact', async () => {
  const { db, input } = await setup();
  try {
    await complete(db, input);
    await db.query("UPDATE brainstorm_messages SET content='changed test source' WHERE id=(SELECT user_message_id FROM collaboration_jobs WHERE id=$1)", [input.id]);
    assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'inconsistent');
    await assert.rejects(finalizeQueueContinuity(db, input.id, input.userId), error => error instanceof QueueContextIntegrityError);
    assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].continuity_finalized_at, null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
    await db.query("UPDATE brainstorm_messages SET content='@all halo' WHERE id=(SELECT user_message_id FROM collaboration_jobs WHERE id=$1)", [input.id]);
    assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'consistent');
    assert.equal((await finalizeQueueContinuity(db, input.id, input.userId)).kind, 'finalized');
  } finally { await db.close(); }
});

test('missing snapshotted prior history blocks continuity even if replies remain', async () => {
  const { db, input } = await setup();
  try {
    // Recreate the dummy job only, so this history exists before queue creation.
    await db.query('DELETE FROM collaboration_jobs WHERE id=$1', [input.id]);
    const priorId = randomUUID();
    await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','prior example')", [priorId, input.roomId]);
    const next = { ...input, id: randomUUID() };
    await createQueue(db, next);
    await complete(db, next);
    await db.query('DELETE FROM brainstorm_messages WHERE id=$1', [priorId]);
    assert.equal((await readQueueStatus(db, next.id, next.userId)).contextIntegrity, 'inconsistent');
    await assert.rejects(finalizeQueueContinuity(db, next.id, next.userId), error => error instanceof QueueContextIntegrityError);
    assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [next.id])).rows[0].continuity_finalized_at, null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
  } finally { await db.close(); }
});

test('changed prior context blocks continuity without rewriting history', async () => {
  const { db, input } = await setup();
  try {
    await db.query('DELETE FROM collaboration_jobs WHERE id=$1', [input.id]);
    const prior = randomUUID();
    await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','earlier')", [prior, input.roomId]);
    const next = { ...input, id: randomUUID() };
    await createQueue(db, next);
    await complete(db, next);
    await db.query("UPDATE brainstorm_messages SET content='earlier edited' WHERE id=$1", [prior]);
    assert.equal((await readQueueStatus(db, next.id, next.userId)).contextIntegrity, 'inconsistent');
    await assert.rejects(finalizeQueueContinuity(db, next.id, next.userId), error => error instanceof QueueContextIntegrityError);
    assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [next.id])).rows[0].continuity_finalized_at, null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
    assert.equal((await db.query('SELECT content FROM brainstorm_messages WHERE id=$1', [prior])).rows[0].content, 'earlier edited');
  } finally { await db.close(); }
});


test('valid-looking reply edit blocks continuity until the dummy fixture is restored', async () => {
  const { db, input } = await setup();
  try {
    await complete(db, input);
    const message = (await db.query('SELECT message_id FROM collaboration_turn_messages WHERE job_id=$1 AND ordinal=0', [input.id])).rows[0].message_id;
    await db.query("UPDATE brainstorm_messages SET content='edited valid text' WHERE id=$1", [message]);
    assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'inconsistent');
    await assert.rejects(finalizeQueueContinuity(db, input.id, input.userId), error => error instanceof QueueContextIntegrityError);
    assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].continuity_finalized_at, null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories')).rows[0].n, 0);
    await db.query("UPDATE brainstorm_messages SET content='Jawab satu' WHERE id=$1", [message]);
    assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'consistent');
    assert.equal((await finalizeQueueContinuity(db, input.id, input.userId)).kind, 'finalized');
  } finally { await db.close(); }
});
