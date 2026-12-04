import test from 'node:test';
import assert from 'node:assert/strict';
import { nextCollaborationTurn } from '../src/lib/collaborationQueuePolicy.ts';

test('queue preserves mention order and continues after terminal failures', () => {
  assert.deepEqual(nextCollaborationTurn(['waiting', 'waiting']), { kind: 'claim', index: 0 });
  assert.deepEqual(nextCollaborationTurn(['succeeded', 'failed', 'waiting']), { kind: 'claim', index: 2 });
  assert.deepEqual(nextCollaborationTurn(['succeeded', 'failed', 'skipped']), { kind: 'done' });
  assert.deepEqual(nextCollaborationTurn([]), { kind: 'done' });
});

test('running and uncertain turns block later turns rather than retry implicitly', () => {
  assert.deepEqual(nextCollaborationTurn(['succeeded', 'running', 'waiting']), { kind: 'running', index: 1 });
  assert.deepEqual(nextCollaborationTurn(['failed', 'uncertain', 'waiting']), { kind: 'needs_decision', index: 1 });
  assert.throws(() => nextCollaborationTurn(['invalid']));
});
