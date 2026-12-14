import test from 'node:test';
import assert from 'node:assert/strict';
import { localQueueClient, LocalQueueClientError } from '../src/lib/collaborationQueue/localClient.ts';

test('each action makes one explicit relative request, without automatic steps or retries', async () => {
  const calls = [];
  const client = localQueueClient(async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ queue: { jobId: 'job', roomId: 'room', userMessageId: 'message', status: 'active', continuityFinalized: false, contextIntegrity: null, turns: [] }, changed: true }), { status: 200 });
  });
  await client.status('room');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/brainstorm/room/queue');
  await client.create('room', 'job', '@all hello');
  await client.step('room', 'job', 2, 3);
  await client.resolve('room', 'job', 2, 'skip', 3);
  await client.status('room', 'job');
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.slice(1, 4).map((c) => JSON.parse(c.init.body)), [
    { action: 'create', jobId: 'job', content: '@all hello' },
    { action: 'step', jobId: 'job', ordinal: 2, uncertaintyVersion: 3 },
    { action: 'resolve', jobId: 'job', ordinal: 2, choice: 'skip', uncertaintyVersion: 3 },
  ]);
  assert.equal(calls[4].url, '/api/brainstorm/room/queue?jobId=job');
});

test('a failed or disconnected call never triggers an automatic retry', async () => {
  let calls = 0;
  const disconnected = localQueueClient(async () => { calls++; throw new Error('disconnected'); });
  await assert.rejects(disconnected.step('room', 'job', 2, 3));
  assert.equal(calls, 1);
  const rejected = localQueueClient(async () => { calls++; return new Response('private provider error', { status: 500 }); });
  await assert.rejects(rejected.create('room', 'job', 'message'), (error) => error instanceof LocalQueueClientError && error.status === 500 && !error.message.includes('private'));
  assert.equal(calls, 2);
});

test('create forwards uploaded attachment data in a single request', async () => {
  let calls = 0, body;
  const client = localQueueClient(async (_url, init) => {
    calls++;
    body = JSON.parse(init.body);
    return Response.json({ created: { jobId: 'job' } });
  });
  await client.create('room', 'job', '@all', { attachmentName: 'ref.txt', attachmentText: 'isi uji' });
  assert.equal(calls, 1);
  assert.deepEqual(body, { action: 'create', jobId: 'job', content: '@all', attachmentName: 'ref.txt', attachmentText: 'isi uji' });
});

test('retry confirmation is never invented by the client', async () => {
  const bodies = [];
  const client = localQueueClient(async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ changed: false });
  });
  await client.resolve('room', 'job', 0, 'retry', 1);
  await client.resolve('room', 'job', 0, 'retry', 1, false);
  await client.resolve('room', 'job', 0, 'retry', 1, true);
  await client.resolve('room', 'job', 0, 'skip', 1, true);
  assert.deepEqual(bodies.map(body => body.confirmProviderMayStillRun), [undefined, undefined, true, undefined]);
});

test('only fixed finalization integrity code is recognized; raw errors stay private', async () => {
  for (const [status, body, expected] of [
    [409, { code: 'QUEUE_CONTEXT_INTEGRITY', error: 'private text' }, 'context_integrity'],
    [409, { code: 'OTHER', error: 'private text' }, null],
    [500, { code: 'QUEUE_CONTEXT_INTEGRITY', error: 'private text' }, null],
  ]) {
    const client = localQueueClient(async () => Response.json(body, { status }));
    await assert.rejects(client.finalize('room', 'job'), error => error instanceof LocalQueueClientError && error.code === expected && !error.message.includes('private'));
    await assert.rejects(client.create('room', 'job', 'hello'), error => error instanceof LocalQueueClientError && error.code === null);
  }
  const malformed = localQueueClient(async () => new Response('not json private text', { status: 409 }));
  await assert.rejects(malformed.finalize('room', 'job'), error => error instanceof LocalQueueClientError && error.code === null && !error.message.includes('private'));
});


test('status rejects missing, malformed or mismatched success data without retrying', async () => {
  const valid = { jobId: 'job', roomId: 'room', userMessageId: 'msg', status: 'active', continuityFinalized: false, contextIntegrity: null, turns: [{ ordinal: 0, characterId: 'one', status: 'waiting', failureReason: null, uncertaintyReason: null, uncertaintyVersion: 0 }] };
  const invalid = [{}, { queue: undefined }, { queue: {} }, { queue: { ...valid, continuityFinalized: 'false' } }, { queue: { ...valid, continuityFinalized: true } },
    { queue: { ...valid, roomId: 'other' } }, { queue: { ...valid, jobId: 'other' } },
    { queue: { ...valid, turns: [{ ...valid.turns[0], status: 'unknown' }] } },
    { queue: { ...valid, turns: [{ ...valid.turns[0], uncertaintyVersion: -1 }] } },
    { queue: { ...valid, contextIntegrity: undefined } }, { queue: null }];
  for (const body of invalid) {
    let calls = 0;
    const client = localQueueClient(async () => { calls++; return Response.json(body); });
    await assert.rejects(client.status('room', 'job'), error => error instanceof LocalQueueClientError && !error.message.includes('private'));
    assert.equal(calls, 1);
  }
  const empty = localQueueClient(async () => Response.json({ queue: null }));
  assert.equal(await empty.status('room'), null);
  const present = localQueueClient(async () => Response.json({ queue: valid }));
  assert.deepEqual(await present.status('room', 'job'), valid);
});


test('active status permits only null or an inconsistent warning, never a positive verdict', async () => {
  const valid = { jobId: 'job', roomId: 'room', userMessageId: 'msg', status: 'active', continuityFinalized: false, contextIntegrity: 'inconsistent', turns: [] };
  assert.equal((await localQueueClient(async () => Response.json({ queue: valid })).status('room', 'job')).contextIntegrity, 'inconsistent');
  const wrong = localQueueClient(async () => Response.json({ queue: { ...valid, contextIntegrity: 'consistent' } }));
  await assert.rejects(wrong.status('room', 'job'), LocalQueueClientError);
});
