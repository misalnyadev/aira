import test from 'node:test';
import assert from 'node:assert/strict';
import { traceDbInitStep } from '../src/lib/dbInitTrace.ts';

test('db init trace preserves results and errors without logging data for fast steps', async () => {
  const logs = []; const original = console.info; console.info = (...args) => logs.push(args.join(' '));
  try {
    assert.equal(await traceDbInitStep('test', async () => 'private'), 'private');
    await assert.rejects(traceDbInitStep('test', async () => { throw new Error('private'); }), /private/);
    assert.equal(logs.length, 0);
  } finally { console.info = original; }
});
