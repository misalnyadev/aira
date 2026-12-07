import test from 'node:test';
import assert from 'node:assert/strict';

// No database connection is made: this checks that archive access is rejected
// before any query, even if a future queue caller supplies a history window.
process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/guarded_archive_test';
const { buildMemoryExtrasForTurn } = await import('../src/lib/chatEngine.ts');
const { ProviderPreflightError } = await import('../src/lib/ai/providerPreflight.ts');

const input = {
  character: { id: 'character', userId: 'owner', name: 'Dummy', memoryEnabled: true, browsingEnabled: false },
  userId: 'owner', userText: 'ingat percakapan sebelumnya', now: new Date('2025-01-01T00:00:00Z'),
  personalMemorySnapshot: { memorySummary: 'BOOK_DUMMY', continuityMemoryBlock: 'CONTINUITY_DUMMY' },
};

test('guarded snapshot permits the empty history used by the local queue', async () => {
  const result = await buildMemoryExtrasForTurn({ ...input, chronologicalHistory: [] });
  assert.equal(result.memorySummary, 'BOOK_DUMMY');
  assert.equal(result.continuityMemoryBlock, 'CONTINUITY_DUMMY');
});

test('guarded snapshot fails closed on any nonempty history before archive access', async () => {
  for (const text of ['ingat percakapan sebelumnya', 'halo']) {
    await assert.rejects(buildMemoryExtrasForTurn({ ...input, userText: text,
      chronologicalHistory: [{ id: 'old', createdAt: new Date('2024-01-01T00:00:00Z') }] }),
    (error) => error instanceof ProviderPreflightError && error.claimLost === false);
  }
});
