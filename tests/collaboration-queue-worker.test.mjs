import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createQueue } from '../src/lib/collaborationQueue/store.ts';
import { processQueuedTurn } from '../src/lib/collaborationQueue/worker.ts';

async function setup() {
  const db = new PGlite();
  await db.exec(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY, user_id uuid NOT NULL, mode text NOT NULL);
    CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL REFERENCES brainstorm_rooms(id), character_id uuid NOT NULL);
    CREATE TABLE brainstorm_messages(id uuid PRIMARY KEY, room_id uuid NOT NULL REFERENCES brainstorm_rooms(id) ON DELETE CASCADE,
      role text NOT NULL, character_id uuid, content text, image_url text, attachment_name text, attachment_text text, emotion text,
      created_at timestamptz NOT NULL DEFAULT now());`);
  await db.exec(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
  const userId = randomUUID(), roomId = randomUUID(), id = randomUUID();
  const members = ['Sherly', 'Arka'].map((name) => ({ id: randomUUID(), name, gender: '', personality: '', shortBio: '', providerId: null, memoryEnabled: false }));
  await db.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [roomId, userId]);
  for (const member of members) await db.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [roomId, member.id]);
  await createQueue(db, { id, roomId, userId, characterIds: members.map((m) => m.id), content: '@all hello', imageUrl: null, attachmentName: 'ref.txt', attachmentText: 'file reference' });
  let active = 0;
  const calls = [];
  const deps = {
    withClient: async (fn) => { active++; try { return await fn(db); } finally { active--; } },
    loadRoom: async (user, room) => { assert.equal(active, 0); assert.equal(user, userId); assert.equal(room, roomId); return { members, mode: 'scene', sceneCanonical: false, profile: null, autoFallback: false }; },
    loadImage: async () => { throw new Error('unexpected image'); },
    turnDeps: {
      pickProviderCandidates: async () => [{ id: 'provider' }],
      buildMemoryExtrasForTurn: async () => { throw new Error('memory disabled'); },
      buildTeamMemoryContext: async () => '',
      generateBubbles: async (args) => { assert.equal(active, 0); calls.push(args); return { bubbles: [`[${args.character.name}]: reply`], fallbackUsed: false, keyRotated: false }; },
    },
  };
  return { db, id, userId, deps, calls };
}

test('worker uses committed earlier replies and generates at most one turn per call', async () => {
  const { db, id, userId, deps, calls } = await setup();
  try {
    assert.equal((await processQueuedTurn(id, userId, deps)).kind, 'succeeded');
    assert.equal(calls.length, 1);
    assert.match(calls[0].userText, /file reference/);
    assert.equal((await processQueuedTurn(id, userId, deps)).kind, 'succeeded');
    assert.equal(calls.length, 2);
    assert.match(calls[1].history[0].content, /Sherly/);
    assert.match(calls[1].history[0].content, /file reference/);
    assert.equal((await processQueuedTurn(id, userId, deps)).kind, 'done');
    assert.equal(calls.length, 2);
    assert.deepEqual((await db.query("SELECT content FROM brainstorm_messages WHERE role='assistant' ORDER BY created_at")).rows.map((r) => r.content), ['reply', 'reply']);
  } finally { await db.close(); }
});

test('running turn is not regenerated, and failure continues in order', async () => {
  const { db, id, userId, deps } = await setup();
  try {
    let unblock, started;
    const running = new Promise((resolve) => { unblock = resolve; });
    const called = new Promise((resolve) => { started = resolve; });
    let count = 0;
    deps.turnDeps.generateBubbles = async () => { count++; started(); await running; throw new Error('private provider detail'); };
    const first = processQueuedTurn(id, userId, deps);
    await called;
    assert.equal((await processQueuedTurn(id, userId, deps)).kind, 'running');
    assert.equal(count, 1);
    unblock();
    const result = await first;
    assert.equal(result.kind, 'failed');
    assert.equal(result.reason, 'unknown');
    assert.doesNotMatch(JSON.stringify(result), /private provider detail/);
    deps.turnDeps.generateBubbles = async () => ({ bubbles: ['second'], fallbackUsed: false, keyRotated: false });
    assert.equal((await processQueuedTurn(id, userId, deps)).kind, 'succeeded');
  } finally { await db.close(); }
});

test('failed database save leaves a claim for explicit recovery, without retrying provider', async () => {
  const { db, id, userId, deps, calls } = await setup();
  try {
    let requests = 0;
    const withClient = deps.withClient;
    deps.withClient = async (fn) => { requests++; if (requests === 3) throw new Error('injected save failure'); return withClient(fn); };
    await assert.rejects(processQueuedTurn(id, userId, deps), /save failure/);
    assert.equal(calls.length, 1);
    assert.equal((await processQueuedTurn(id, userId, deps)).kind, 'running');
    await db.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [id]);
    assert.equal((await processQueuedTurn(id, userId, deps)).kind, 'uncertain');
    assert.equal(calls.length, 1);
  } finally { await db.close(); }
});

test('unauthorized access or inaccessible source image never calls provider', async () => {
  const { db, id, userId, deps, calls } = await setup();
  try {
    await assert.rejects(processQueuedTurn(id, randomUUID(), deps), /Queue not found/);
    await db.query("UPDATE brainstorm_messages SET image_url='/private' WHERE role='user'");
    deps.loadImage = async (url, user) => { assert.equal(user, userId); assert.equal(url, '/private'); return null; };
    const result = await processQueuedTurn(id, userId, deps);
    assert.equal(result.kind, 'failed');
    assert.equal(result.reason, 'image_unavailable');
    assert.equal(calls.length, 0);
    assert.equal((await db.query('SELECT status FROM collaboration_turns WHERE job_id=$1 AND ordinal=0', [id])).rows[0].status, 'failed');
  } finally { await db.close(); }
});
