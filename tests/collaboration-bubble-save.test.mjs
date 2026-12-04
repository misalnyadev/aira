import test from 'node:test';
import assert from 'node:assert/strict';
import { saveCollaborationBubbles } from '../src/lib/collaborationBubbleSave.ts';

test('saves all bubbles in a single operation before publishing in order', async () => {
  const events = [];
  const result = await saveCollaborationBubbles(['one', 'two'], async (rows) => {
    events.push(['insert', ...rows]);
    return rows.map((text) => ({ text }));
  }, (row) => events.push(['publish', row.text]));
  assert.deepEqual(events, [['insert', 'one', 'two'], ['publish', 'one'], ['publish', 'two']]);
  assert.deepEqual(result, [{ text: 'one' }, { text: 'two' }]);
});

test('does not publish any bubbles when insertion fails', async () => {
  const events = [];
  await assert.rejects(saveCollaborationBubbles(['one', 'two'], async () => {
    throw new Error('database unavailable');
  }, (row) => events.push(row)));
  assert.deepEqual(events, []);
});

test('empty turns do not issue inserts', async () => {
  await saveCollaborationBubbles([], async () => { throw new Error('unexpected insert'); }, () => {});
});
