import test from 'node:test';
import assert from 'node:assert/strict';
import { localQueueApiEnabled, localQueueSameOrigin } from '../src/lib/collaborationQueue/localGate.ts';

test('experimental API requires explicit opt-in to a local test database in a non-production build', () => {
  const env = { NODE_ENV: 'development', COLLABORATION_QUEUE_LOCAL_TEST: '1', DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/aira_test' };
  assert.equal(localQueueApiEnabled(env), true);
  for (const patch of [
    { NODE_ENV: 'production' }, { NODE_ENV: undefined }, { COLLABORATION_QUEUE_LOCAL_TEST: undefined },
    { DATABASE_URL: 'postgres://user:pass@remote.example/aira_test' },
    { DATABASE_URL: 'postgres://user:pass@localhost/aira' },
    { DATABASE_URL: 'postgres://user:pass@localhost/aira_test?host=remote.example' },
    { DATABASE_URL: 'postgres://user:pass@localhost/aira_test#fragment' },
    { DATABASE_URL: 'https://localhost/aira_test' }, { DATABASE_URL: 'bad' },
  ]) assert.equal(localQueueApiEnabled({ ...env, ...patch }), false, JSON.stringify(patch));
  assert.equal(localQueueApiEnabled({ ...env, NODE_ENV: 'test', DATABASE_URL: 'postgresql://user:pass@localhost/demo_test' }), true);
});


test('mutating requests require a matching origin', () => {
  assert.equal(localQueueSameOrigin('http://localhost:3000/api/queue', 'http://localhost:3000'), true);
  assert.equal(localQueueSameOrigin('http://localhost:3000/api/queue', 'http://localhost:3001'), false);
  assert.equal(localQueueSameOrigin('http://localhost:3000/api/queue', null), false);
  assert.equal(localQueueSameOrigin('http://localhost:3000/api/queue', 'null'), false);
  assert.equal(localQueueSameOrigin('http://localhost:3000/api/queue', 'https://evil.example'), false);
});
