import test from 'node:test';
import assert from 'node:assert/strict';
import { runLocalQueue } from '../src/lib/collaborationQueue/localRunner.ts';

function fixture(states = ['waiting', 'waiting']) {
  let steps = 0;
  let queue = { jobId: 'j', roomId: 'r', status: 'active', continuityFinalized: false,
    turns: states.map((status, ordinal) => ({ ordinal, characterId: `c${ordinal}`, status, failureReason: null, uncertaintyVersion: 0 })) };
  const client = {
    status: async () => structuredClone(queue),
    step: async (roomId, jobId, ordinal, uncertaintyVersion) => {
      steps++;
      const turn = queue.turns.find((t) => t.status === 'waiting');
      assert.equal(roomId, 'r');
      assert.equal(jobId, 'j');
      assert.equal(ordinal, turn.ordinal);
      assert.equal(uncertaintyVersion, turn.uncertaintyVersion);
      turn.status = 'succeeded';
      if (queue.turns.every((t) => ['succeeded', 'failed', 'skipped'].includes(t.status))) queue.status = 'completed';
      return { result: { kind: 'succeeded' } };
    },
  };
  return { client, get steps() { return steps; }, get queue() { return queue; } };
}
const options = { shouldContinue: () => true, onStatus: () => {} };

test('explicit run processes each waiting turn in order, without finalization', async () => {
  const f = fixture();
  assert.equal(await runLocalQueue(f.client, 'r', 'j', options), 'completed');
  assert.equal(f.steps, 2);
  assert.deepEqual(f.queue.turns.map((t) => t.status), ['succeeded', 'succeeded']);
  assert.equal(f.queue.continuityFinalized, false);
});

test('running, uncertain, stale responses, and missing status stop without retry', async () => {
  for (const state of ['running', 'uncertain']) {
    const f = fixture([state, 'waiting']);
    assert.equal(await runLocalQueue(f.client, 'r', 'j', options), 'blocked');
    assert.equal(f.steps, 0);
  }
  const stale = fixture();
  stale.client.step = async () => ({ result: { kind: 'stale' } });
  assert.equal(await runLocalQueue(stale.client, 'r', 'j', options), 'blocked');
  const missing = fixture();
  missing.client.status = async () => null;
  assert.equal(await runLocalQueue(missing.client, 'r', 'j', options), 'unavailable');
  assert.equal(missing.steps, 0);
});

test('network failure, uncommitted results and leaving the panel never start another turn', async () => {
  const lost = fixture();
  let calls = 0;
  lost.client.step = async () => { calls++; throw new Error('connection lost after possible commit'); };
  await assert.rejects(runLocalQueue(lost.client, 'r', 'j', options), /connection lost/);
  assert.equal(calls, 1);
  const uncommitted = fixture();
  uncommitted.client.step = async () => { calls++; return { result: { kind: 'succeeded' } }; };
  assert.equal(await runLocalQueue(uncommitted.client, 'r', 'j', options), 'blocked');
  assert.equal(calls, 2);
  const leaving = fixture();
  let mounted = true;
  const original = leaving.client.step;
  leaving.client.step = async (...args) => { const result = await original(...args); mounted = false; return result; };
  assert.equal(await runLocalQueue(leaving.client, 'r', 'j', { ...options, shouldContinue: () => mounted }), 'stopped');
  assert.equal(leaving.steps, 1);
});

test('a committed failure continues to the next waiting turn, with at most five calls', async () => {
  const f = fixture(['waiting', 'waiting', 'waiting', 'waiting', 'waiting']);
  let calls = 0;
  f.client.step = async () => {
    const turn = f.queue.turns.find((t) => t.status === 'waiting');
    turn.status = calls++ === 0 ? 'failed' : 'succeeded';
    if (f.queue.turns.every((t) => t.status !== 'waiting')) f.queue.status = 'completed';
    return { result: { kind: turn.status } };
  };
  assert.equal(await runLocalQueue(f.client, 'r', 'j', options), 'completed');
  assert.equal(calls, 5);
  assert.deepEqual(f.queue.turns.map((t) => t.status), ['failed', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
});


test('integrity warning blocks the runner before or between provider steps', async () => {
  const before = fixture();
  before.queue.contextIntegrity = 'inconsistent';
  assert.equal(await runLocalQueue(before.client, 'r', 'j', options), 'blocked');
  assert.equal(before.steps, 0);
  const between = fixture();
  const original = between.client.step;
  between.client.step = async (...args) => {
    const result = await original(...args);
    between.queue.contextIntegrity = 'inconsistent';
    return result;
  };
  assert.equal(await runLocalQueue(between.client, 'r', 'j', options), 'blocked');
  assert.equal(between.steps, 1);
});
