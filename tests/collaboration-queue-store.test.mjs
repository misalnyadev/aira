import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createQueue, claimNextTurn, finishTurn, resolveUncertainTurn, readClaimContext, readQueueStatus, findActiveQueue } from '../src/lib/collaborationQueue/store.ts';

async function setup() {
  const db = new PGlite();
  await db.exec(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL);
    CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL REFERENCES brainstorm_rooms(id), character_id uuid NOT NULL);
    CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
      role text NOT NULL, character_id uuid, content text CHECK(content <> 'FAIL'), image_url text, attachment_name text,
      attachment_text text, emotion text, created_at timestamptz NOT NULL DEFAULT now());`);
  await db.exec(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
  const userId = randomUUID(), roomId = randomUUID(), characterIds = [randomUUID(), randomUUID()];
  await db.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [roomId, userId]);
  for (const c of characterIds) await db.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [roomId, c]);
  return { db, input: { id: randomUUID(), userId, roomId, characterIds, content: '@all hello', imageUrl: null, attachmentName: null, attachmentText: null } };
}

test('idempotent creation, scoped access and sequential atomic turns', async () => {
  const { db, input } = await setup();
  try {
    const first = await createQueue(db, input);
    const repeat = await createQueue(db, input);
    assert.equal(repeat.userMessageId, first.userMessageId);
    assert.equal(repeat.existing, true);
    await assert.rejects(createQueue(db, { ...input, content: 'different' }), /conflict/);
    await assert.rejects(createQueue(db, { ...input, id: randomUUID() }), /active/);
    await assert.rejects(claimNextTurn(db, input.id, randomUUID()), /not found/);
    const claim = await claimNextTurn(db, input.id, input.userId);
    assert.equal(claim.kind, 'claimed');
    assert.equal(claim.characterId, input.characterIds[0]);
    assert.equal((await claimNextTurn(db, input.id, input.userId)).kind, 'running');
    const base = { jobId: input.id, userId: input.userId, ordinal: 0, claimId: claim.claimId };
    assert.equal(await finishTurn(db, { ...base, claimId: randomUUID(), outcome: { kind: 'failed' } }), false);
    await assert.rejects(db.query('UPDATE collaboration_turns SET bubble_count=2 WHERE job_id=$1 AND ordinal=0', [input.id]));
    await assert.rejects(finishTurn(db, { ...base, outcome: { kind: 'success', bubbles: [{ content: 'first', emotion: null }, { content: 'FAIL', emotion: null }] } }));
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages')).rows[0].n, 1);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages')).rows[0].n, 0);
    assert.equal((await db.query('SELECT bubble_count FROM collaboration_turns WHERE job_id=$1 AND ordinal=0', [input.id])).rows[0].bubble_count, null);
    assert.equal((await claimNextTurn(db, input.id, input.userId)).kind, 'running');
    assert.equal(await finishTurn(db, { ...base, outcome: { kind: 'success', bubbles: [{ content: 'first', emotion: null }, { content: 'second', emotion: null }] } }), true);
    assert.equal(await finishTurn(db, { ...base, outcome: { kind: 'failed' } }), false);
    assert.equal((await db.query('SELECT bubble_count FROM collaboration_turns WHERE job_id=$1 AND ordinal=0', [input.id])).rows[0].bubble_count, 2);
    await assert.rejects(db.query('UPDATE collaboration_turns SET bubble_count=NULL WHERE job_id=$1 AND ordinal=0', [input.id]));
    await assert.rejects(db.query('UPDATE collaboration_turns SET bubble_hash=NULL WHERE job_id=$1 AND ordinal=0', [input.id]));
    assert.match((await db.query('SELECT bubble_hash FROM collaboration_turns WHERE job_id=$1 AND ordinal=0', [input.id])).rows[0].bubble_hash, /^[0-9a-f]{64}$/);
    assert.deepEqual((await db.query("SELECT content FROM brainstorm_messages WHERE role='assistant' ORDER BY created_at,id")).rows.map((r) => r.content), ['first', 'second']);
    const next = await claimNextTurn(db, input.id, input.userId);
    assert.equal(next.characterId, input.characterIds[1]);
    const context = await readClaimContext(db, { jobId: input.id, userId: input.userId, ordinal: 1, claimId: next.claimId });
    assert.equal(context.source.content, input.content);
    assert.deepEqual(context.replies.map((r) => r.content), ['first', 'second']);
    assert.deepEqual(context.replies.map((r) => r.bubble_index), [0, 1]);
    assert.equal(await readClaimContext(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: claim.claimId }), null);
    await assert.rejects(readClaimContext(db, { jobId: input.id, userId: randomUUID(), ordinal: 1, claimId: next.claimId }), /not found/);
    assert.equal(await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 1, claimId: next.claimId, outcome: { kind: 'failed' } }), true);
    assert.equal((await claimNextTurn(db, input.id, input.userId)).kind, 'done');
  } finally { await db.close(); }
});

test('expired claims are fenced and require explicit recovery', async () => {
  const { db, input } = await setup();
  try {
    await createQueue(db, input);
    const claim = await claimNextTurn(db, input.id, input.userId);
    await db.query("UPDATE collaboration_turns SET lease_until=now()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [input.id]);
    assert.equal(await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: claim.claimId, outcome: { kind: 'success', bubbles: [{ content: 'late', emotion: null }] } }), false);
    assert.equal((await claimNextTurn(db, input.id, input.userId)).kind, 'uncertain');
    assert.equal((await claimNextTurn(db, input.id, input.userId)).kind, 'uncertain');
    assert.equal(await resolveUncertainTurn(db, input.id, input.userId, 0, 'skip', 1), true);
    assert.equal((await claimNextTurn(db, input.id, input.userId)).characterId, input.characterIds[1]);
  } finally { await db.close(); }
});

test('retry is explicit, produces a new claim, and room deletion cascades', async () => {
  const { db, input } = await setup();
  try {
    await createQueue(db, input);
    const first = await claimNextTurn(db, input.id, input.userId);
    await db.query("UPDATE collaboration_turns SET lease_until=now()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [input.id]);
    await claimNextTurn(db, input.id, input.userId);
    await assert.rejects(resolveUncertainTurn(db, input.id, input.userId, 0, 'unexpected', 1), /Invalid/);
    await assert.rejects(resolveUncertainTurn(db, input.id, randomUUID(), 0, 'retry', 1), /not found/);
    assert.equal(await resolveUncertainTurn(db, input.id, input.userId, 0, 'retry', 1), true);
    const second = await claimNextTurn(db, input.id, input.userId);
    assert.equal(second.characterId, first.characterId);
    assert.notEqual(second.claimId, first.claimId);
    assert.equal(await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: first.claimId, outcome: { kind: 'failed' } }), false);
    await db.query('DELETE FROM brainstorm_room_members WHERE room_id=$1', [input.roomId]);
    await db.query('DELETE FROM brainstorm_rooms WHERE id=$1', [input.roomId]);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_jobs')).rows[0].n, 0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turns')).rows[0].n, 0);
  } finally { await db.close(); }
});

test('claimed context excludes later unrelated messages and bounds prior history', async () => {
  const { db, input } = await setup();
  try {
    for (let i = 0; i < 125; i++) {
      await db.query(`INSERT INTO brainstorm_messages(id,room_id,role,content,created_at)
        VALUES($1,$2,'user',$3,now()-interval '10 minutes'+($4 * interval '1 second'))`,
        [randomUUID(), input.roomId, `old-${i}`, i]);
    }
    input.attachmentName = 'ref.txt';
    input.attachmentText = 'reference';
    await createQueue(db, input);
    const first = await claimNextTurn(db, input.id, input.userId);
    await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: first.claimId,
      outcome: { kind: 'success', bubbles: [{ content: 'reply', emotion: null }] } });
    await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content,created_at) VALUES($1,$2,'user','unrelated',now()+interval '1 second')", [randomUUID(), input.roomId]);
    const second = await claimNextTurn(db, input.id, input.userId);
    const context = await readClaimContext(db, { jobId: input.id, userId: input.userId, ordinal: 1, claimId: second.claimId });
    assert.equal(context.source.attachment_text, 'reference');
    assert.equal(context.prior.length, 119);
    assert.equal(context.prior[0].content, 'old-6');
    assert.equal(context.prior.at(-1).content, 'old-124');
    assert.deepEqual(context.replies.map((row) => row.content), ['reply']);
    assert.equal(context.prior.some((row) => row.content === 'unrelated'), false);
  } finally { await db.close(); }
});

test('status recovery is owner-scoped and never claims or exposes secrets', async () => {
  const { db, input } = await setup();
  try {
    await createQueue(db, input);
    assert.equal(await findActiveQueue(db, input.roomId, input.userId), input.id);
    assert.equal(await findActiveQueue(db, input.roomId, randomUUID()), null);
    await assert.rejects(readQueueStatus(db, input.id, randomUUID()), /not found/);
    const waiting = await readQueueStatus(db, input.id, input.userId);
    assert.deepEqual(waiting.turns.map((t) => t.status), ['waiting', 'waiting']);
    assert.equal(waiting.status, 'active');
    assert.doesNotMatch(JSON.stringify(waiting), /payload_hash|claim_id|hello|attachment/);
    const first = await claimNextTurn(db, input.id, input.userId);
    assert.equal((await readQueueStatus(db, input.id, input.userId)).turns[0].status, 'running');
    await db.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [input.id]);
    const uncertain = await readQueueStatus(db, input.id, input.userId);
    assert.equal(uncertain.turns[0].status, 'uncertain');
    assert.equal(uncertain.turns[0].uncertaintyVersion, 1);
    assert.equal(uncertain.turns[0].uncertaintyReason, 'unresolved');
    assert.equal((await readQueueStatus(db, input.id, input.userId)).turns[0].uncertaintyVersion, 1);
    assert.equal(await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: first.claimId, outcome: { kind: 'failed' } }), false);
    assert.equal(await resolveUncertainTurn(db, input.id, input.userId, 0, 'retry', 1), true);
    const second = await claimNextTurn(db, input.id, input.userId);
    await db.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [input.id]);
    assert.equal((await readQueueStatus(db, input.id, input.userId)).turns[0].uncertaintyVersion, 2);
    assert.equal(await resolveUncertainTurn(db, input.id, input.userId, 0, 'skip', 1), false);
    assert.equal((await readQueueStatus(db, input.id, input.userId)).turns[0].status, 'uncertain');
    assert.equal(await resolveUncertainTurn(db, input.id, input.userId, 0, 'skip', 2), true);
    assert.equal(await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: second.claimId, outcome: { kind: 'failed' } }), false);
    const next = await claimNextTurn(db, input.id, input.userId);
    assert.equal(await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 1, claimId: next.claimId, outcome: { kind: 'failed', reason: 'rate_limit' } }), true);
    const done = await readQueueStatus(db, input.id, input.userId);
    assert.equal(done.status, 'completed');
    assert.equal(done.turns[1].failureReason, 'rate_limit');
    assert.equal(await findActiveQueue(db, input.roomId, input.userId), input.id); // completed but finalization pending
  } finally { await db.close(); }
});

test('raw error messages cannot become persisted failure reasons', async () => {
  const { db, input } = await setup();
  try {
    await createQueue(db, input);
    const claim = await claimNextTurn(db, input.id, input.userId);
    await assert.rejects(finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: claim.claimId,
      outcome: { kind: 'failed', reason: 'private error or key' } }), /Invalid failure reason/);
    assert.equal((await readQueueStatus(db, input.id, input.userId)).turns[0].status, 'running');
  } finally { await db.close(); }
});


test('a stale step cannot claim the next turn or a newer retry attempt', async () => {
  const { db, input } = await setup();
  try {
    await createQueue(db, input);
    const first = await claimNextTurn(db, input.id, input.userId, 120, { ordinal: 0, uncertaintyVersion: 0 });
    assert.equal(first.kind, 'claimed');
    assert.equal(await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: first.claimId, outcome: { kind: 'failed' } }), true);
    assert.equal((await claimNextTurn(db, input.id, input.userId, 120, { ordinal: 0, uncertaintyVersion: 0 })).kind, 'stale');
    let second = await claimNextTurn(db, input.id, input.userId, 120, { ordinal: 1, uncertaintyVersion: 0 });
    assert.equal(second.kind, 'claimed');
    await db.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=1", [input.id]);
    assert.equal((await claimNextTurn(db, input.id, input.userId, 120, { ordinal: 1, uncertaintyVersion: 0 })).kind, 'stale');
    assert.equal(await resolveUncertainTurn(db, input.id, input.userId, 1, 'retry', 1), true);
    assert.equal((await claimNextTurn(db, input.id, input.userId, 120, { ordinal: 1, uncertaintyVersion: 0 })).kind, 'stale');
    second = await claimNextTurn(db, input.id, input.userId, 120, { ordinal: 1, uncertaintyVersion: 1 });
    assert.equal(second.kind, 'claimed');
  } finally { await db.close(); }
});

test('creation-time history IDs include future-dated existing rows and exclude later backdated rows', async () => {
  const { db, input } = await setup();
  try {
    const old = randomUUID(), future = randomUUID(), late = randomUUID();
    await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content,created_at) VALUES($1,$2,'user','old',clock_timestamp()-interval '1 minute'),($3,$2,'assistant','future existing',clock_timestamp()+interval '1 second')", [old, input.roomId, future]);
    await createQueue(db, input);
    await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content,created_at) VALUES($1,$2,'user','late backdated',clock_timestamp()-interval '2 minutes')", [late, input.roomId]);
    const first = await claimNextTurn(db, input.id, input.userId);
    const ctx = await readClaimContext(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: first.claimId });
    assert.deepEqual(ctx.prior.map(row => row.id), [old, future]);
    assert.deepEqual(ctx.prior.map(row => row.content), ['old', 'future existing']);
    assert.equal(ctx.prior.some(row => row.id === late), false);
    await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal: 0, claimId: first.claimId, outcome: { kind: 'success', bubbles: [{ content: 'reply', emotion: null }] } });
    const second = await claimNextTurn(db, input.id, input.userId);
    const later = await readClaimContext(db, { jobId: input.id, userId: input.userId, ordinal: 1, claimId: second.claimId });
    assert.deepEqual(later.prior.map(row => row.id), [old, future]);
    assert.equal(later.replies[0].content, 'reply');
  } finally { await db.close(); }
});

test('deleted or moved snapshotted history blocks an active queue without altering user data', async () => {
  for (const change of ['deleted', 'moved']) {
    const { db, input } = await setup();
    try {
      const priorId = randomUUID();
      await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','history original')", [priorId, input.roomId]);
      await createQueue(db, input);
      if (change === 'deleted') await db.query('DELETE FROM brainstorm_messages WHERE id=$1', [priorId]);
      else {
        const other = randomUUID();
        await db.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [other, input.userId]);
        await db.query('UPDATE brainstorm_messages SET room_id=$2 WHERE id=$1', [priorId, other]);
      }
      assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'inconsistent');
      assert.equal((await readQueueStatus(db, input.id, input.userId)).contextIntegrity, 'inconsistent');
      await assert.rejects(claimNextTurn(db, input.id, input.userId), /Queue context integrity/);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM collaboration_turns WHERE job_id=$1 AND status='running'", [input.id])).rows[0].n, 0);
      assert.equal((await db.query('SELECT status FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].status, 'active');
    } finally { await db.close(); }
  }
});

test('prior message field changes fail closed while original history is preserved', async () => {
  for (const column of ['content', 'role', 'character_id', 'image_url', 'attachment_name', 'attachment_text']) {
    const { db, input } = await setup();
    try {
      const prior = randomUUID();
      await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content,attachment_name,attachment_text) VALUES($1,$2,'user','prior','ref.txt','file')", [prior, input.roomId]);
      await createQueue(db, input);
      await db.query(`UPDATE brainstorm_messages SET ${column}=$2 WHERE id=$1`, [prior, column === 'character_id' ? randomUUID() : column === 'role' ? 'assistant' : 'changed example']);
      const status = await readQueueStatus(db, input.id, input.userId);
      assert.equal(status.contextIntegrity, 'inconsistent');
      assert.equal(Object.hasOwn(status, 'history_snapshot_hash'), false);
      await assert.rejects(claimNextTurn(db, input.id, input.userId), /Queue context integrity/);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM collaboration_turns WHERE job_id=$1 AND status='running'", [input.id])).rows[0].n, 0);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE id=$1', [prior])).rows[0].n, 1);
    } finally { await db.close(); }
  }
});

test('active job with no unfinished turns cannot complete with damaged replies', async () => {
  const { db, input } = await setup();
  try {
    await createQueue(db, input);
    for (let ordinal = 0; ordinal < 2; ordinal++) {
      const claim = await claimNextTurn(db, input.id, input.userId);
      await finishTurn(db, { jobId: input.id, userId: input.userId, ordinal, claimId: claim.claimId,
        outcome: { kind: 'success', bubbles: [{ content: `original ${ordinal}`, emotion: null }] } });
    }
    await db.query("UPDATE collaboration_jobs SET status='active' WHERE id=$1", [input.id]);
    const message = (await db.query('SELECT message_id FROM collaboration_turn_messages WHERE job_id=$1 AND ordinal=0', [input.id])).rows[0].message_id;
    await db.query("UPDATE brainstorm_messages SET content='edited valid text' WHERE id=$1", [message]);
    await assert.rejects(claimNextTurn(db, input.id, input.userId), /Queue context integrity/);
    assert.equal((await db.query('SELECT status FROM collaboration_jobs WHERE id=$1', [input.id])).rows[0].status, 'active');
    await db.query("UPDATE brainstorm_messages SET content='original 0' WHERE id=$1", [message]);
    assert.equal((await claimNextTurn(db, input.id, input.userId)).kind, 'done');
  } finally { await db.close(); }
});
