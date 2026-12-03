import test from 'node:test';
import assert from 'node:assert/strict';
import { traceProviderStage } from '../src/lib/providerTrace.ts';

test('trace reports success and failure without logging return values or errors', async () => {
  const original = console.info;
  const logs = [];
  console.info = (...parts) => logs.push(parts.join(' '));
  try {
    assert.equal(await traceProviderStage('lookup', async () => 'SECRET_VALUE'), 'SECRET_VALUE');
    await assert.rejects(traceProviderStage('upstream', async () => { throw new Error('SECRET_ERROR'); }));
    assert.match(logs.join('\n'), /lookup started/);
    assert.match(logs.join('\n'), /lookup completed/);
    assert.match(logs.join('\n'), /upstream failed/);
    assert.doesNotMatch(logs.join('\n'), /SECRET/);
  } finally { console.info = original; }
});
