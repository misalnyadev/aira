import test from 'node:test';
import assert from 'node:assert/strict';
import { generateCollaborationTurn } from '../src/lib/collaborationTurn.ts';

function fixture(memoryEnabled = true) {
  const character = { id: 'sherly', name: 'Sherly', gender: 'female', personality: 'creative', shortBio: 'artist', providerId: null, memoryEnabled };
  const other = { id: 'arka', name: 'Arka', gender: 'male', personality: 'kind', shortBio: 'writer', memoryEnabled: true };
  const stages = [], calls = [];
  const input = { userId: 'user', roomId: 'room', character, members: [character, other], mode: 'scene', sceneCanonical: true,
    index: 1, total: 2, promptText: 'hello', image: { base64: 'image', mimeType: 'image/png' },
    history: [{ role: 'assistant', content: '[Arka]: hello' }], profile: null, autoFallback: false, setStage: (s) => stages.push(s) };
  const deps = {
    pickProviderCandidates: async (...args) => { calls.push(['candidates', ...args]); return [{ id: 'provider' }]; },
    buildMemoryExtrasForTurn: async (args) => { calls.push(['memory', args]); return { sceneAnchor: 'remember' }; },
    buildTeamMemoryContext: async (args) => { calls.push(['team', args]); return 'team context'; },
    generateBubbles: async (args) => { calls.push(['generate', args]); return { bubbles: ['[Sherly]: Hello [[MODERATOR NOTE: private]]'], fallbackUsed: false, keyRotated: false }; },
  };
  return { input, deps, stages, calls };
}

test('a single turn preserves its character, image, history, memory settings and cleaned output', async () => {
  const { input, deps, stages, calls } = fixture();
  const result = await generateCollaborationTurn(input, deps);
  assert.equal(result.kind, 'success');
  assert.deepEqual(result.bubbles.map((b) => b.content), ['Hello']);
  assert.deepEqual(stages, ['provider-selection', 'context', 'generation', 'save']);
  const generated = calls.find((c) => c[0] === 'generate')[1];
  assert.equal(generated.character, input.character);
  assert.equal(generated.image, input.image);
  assert.equal(generated.history.length, 1);
  assert.equal(generated.history[0].role, 'user');
  assert.match(generated.history[0].content, /Arka/);
  assert.equal(generated.memoryExtras.interactionMode, 'scene');
  assert.equal(generated.memoryExtras.sceneCanonical, true);
  assert.match(generated.memoryExtras.sceneAnchor, /Giliranmu ke-2 dari 2/);
  assert.match(generated.memoryExtras.sceneAnchor, /remember/);
  assert.equal(generated.memoryExtras.teamContext, 'team context');
  assert.equal(calls.find((c) => c[0] === 'memory')[1].continuityRoomId, 'room');
});

test('memory disabled skips personal memory and missing providers skip generation', async () => {
  const f = fixture(false);
  await generateCollaborationTurn(f.input, f.deps);
  assert.equal(f.calls.some((c) => c[0] === 'memory'), false);
  f.deps.pickProviderCandidates = async () => [];
  f.calls.length = 0;
  assert.equal((await generateCollaborationTurn(f.input, f.deps)).kind, 'no_provider');
  assert.equal(f.calls.some((c) => c[0] === 'generate'), false);
});

test('identity mismatch retries once and preserves error behavior', async () => {
  const f = fixture();
  const generated = [];
  f.deps.generateBubbles = async (args) => {
    generated.push(args);
    return { bubbles: ['[Arka]: I am Arka'], fallbackUsed: false, keyRotated: false };
  };
  assert.equal((await generateCollaborationTurn(f.input, f.deps)).kind, 'identity_mismatch');
  assert.equal(generated.length, 2);
  assert.match(generated[1].memoryExtras.sceneAnchor, /Jawaban sebelumnya mengandung label/);
  f.deps.generateBubbles = async () => { throw new Error('provider failed'); };
  await assert.rejects(generateCollaborationTurn(f.input, f.deps), /provider failed/);
});

test('empty cleaned reply is rejected without saving', async () => {
  const f = fixture();
  f.deps.generateBubbles = async () => ({ bubbles: ['[[MODERATOR NOTE: ignored]]'], fallbackUsed: false, keyRotated: false });
  assert.equal((await generateCollaborationTurn(f.input, f.deps)).kind, 'empty_reply');
});

test('successful identity retry returns only the corrected speaker and brainstorm stays non-canonical', async () => {
  const f = fixture();
  f.input.mode = 'brainstorm';
  let count = 0;
  f.deps.buildMemoryExtrasForTurn = async () => { throw new Error('memory unavailable'); };
  f.deps.buildTeamMemoryContext = async () => { throw new Error('team context unavailable'); };
  f.deps.generateBubbles = async (args) => {
    count++;
    assert.equal(args.memoryExtras.interactionMode, 'brainstorm');
    assert.equal(args.memoryExtras.sceneCanonical, false);
    return { bubbles: [count === 1 ? '[Arka]: wrong' : '[Sherly]: right'], fallbackUsed: false, keyRotated: false };
  };
  const result = await generateCollaborationTurn(f.input, f.deps);
  assert.equal(result.kind, 'success');
  assert.equal(result.retried, true);
  assert.equal(result.bubbles[0].content, 'right');
  assert.equal(count, 2);
});

test('guarded memory preflight error stops the turn before team context or generation', async () => {
  const { ProviderPreflightError } = await import('../src/lib/ai/providerPreflight.ts');
  const f = fixture();
  f.deps.buildMemoryExtrasForTurn = async () => { throw new ProviderPreflightError(false); };
  await assert.rejects(generateCollaborationTurn(f.input, f.deps), (error) => error instanceof ProviderPreflightError && !error.claimLost);
  assert.equal(f.calls.some((c) => c[0] === 'team' || c[0] === 'generate'), false);
});
