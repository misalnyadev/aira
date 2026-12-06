import test from 'node:test';
import assert from 'node:assert/strict';

// No connection is made: the only DB read on this path is stubbed below.
process.env.DATABASE_URL = 'postgres://dummy:dummy@127.0.0.1:1/generator_test';
const { db, pool } = await import('../src/db/index.ts');
const { generateBubbles } = await import('../src/lib/chatEngine.ts');
const { safeFailureCategory } = await import('../src/lib/collaborationReplySafety.ts');

const character = { id: 'character', userId: 'user', name: 'Sherly', gender: 'female',
  ownerRelationship: '', media: null, model: null, providerId: 'primary' };
const candidates = [
  { id: 'primary', userId: 'user', type: 'gemini', label: 'Gemini dummy', apiKey: 'primary-dummy',
    backupKeys: JSON.stringify(['backup-dummy']), model: 'synthetic', baseUrl: null },
  { id: 'secondary', userId: 'user', type: 'custom', label: 'Fallback dummy', apiKey: 'fallback-dummy',
    backupKeys: null, model: 'synthetic', baseUrl: 'https://fallback.invalid/v1' },
];
const input = { userId: 'user', character, candidates, userText: 'hello', image: null, history: [],
  userProfile: null, memoryExtras: { interactionMode: 'scene' } };

test('queue opt-in stops Gemini ambiguous results before key rotation and provider fallback', async () => {
  const savedFetch = globalThis.fetch, savedExecute = db.execute;
  db.execute = async () => ({ rows: [] });
  try {
    for (const [response, category] of [
      [() => Response.json({}, { status: 200 }), 'empty_response'],
      [() => Response.json({ candidates: [{ content: { parts: [null] } }] }), 'unknown'],
      [() => new Response('{invalid', { status: 200 }), 'unknown'],
      [() => new Response('private detail', { status: 503 }), 'provider_server'],
    ]) {
      const calls = [];
      globalThis.fetch = async (url, options) => { calls.push({ url: String(url), key: options.headers['x-goog-api-key'] }); return response(); };
      await assert.rejects(generateBubbles({ ...input, stopOnAmbiguousError: true }), (error) => {
        assert.equal(safeFailureCategory(error), category);
        assert.doesNotMatch(error.message, /private detail/);
        return true;
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].key, 'primary-dummy');
      assert.match(calls[0].url, /^https:\/\/generativelanguage\.googleapis\.com\//);
    }
  } finally { globalThis.fetch = savedFetch; db.execute = savedExecute; }
});

test('queue opt-in permits a 429 key rotation but stops when the next Gemini result is ambiguous', async () => {
  const savedFetch = globalThis.fetch, savedExecute = db.execute;
  db.execute = async () => ({ rows: [] });
  try {
    const keys = [];
    globalThis.fetch = async (_url, options) => {
      keys.push(options.headers['x-goog-api-key']);
      return new Response('dummy failure', { status: keys.length === 1 ? 429 : 503 });
    };
    await assert.rejects(generateBubbles({ ...input, stopOnAmbiguousError: true }),
      (error) => safeFailureCategory(error) === 'provider_server');
    assert.deepEqual(keys, ['primary-dummy', 'backup-dummy']);
  } finally { globalThis.fetch = savedFetch; db.execute = savedExecute; }
});

test('default generator behavior still rotates and falls back after Gemini 503', async () => {
  const savedFetch = globalThis.fetch, savedExecute = db.execute;
  db.execute = async () => ({ rows: [] });
  try {
    const calls = [];
    globalThis.fetch = async (url, options) => {
      calls.push({ url: String(url), key: options.headers['x-goog-api-key'] });
      if (String(url).startsWith('https://generativelanguage.googleapis.com/')) return new Response('unavailable', { status: 503 });
      assert.equal(String(url), 'https://fallback.invalid/v1/chat/completions');
      return Response.json({ choices: [{ message: { content: 'Halo dari fallback.' } }] });
    };
    const result = await generateBubbles(input);
    assert.equal(result.fallbackUsed, true);
    assert.deepEqual(result.bubbles, ['Halo dari fallback.']);
    assert.deepEqual(calls.map((call) => call.key), ['primary-dummy', 'backup-dummy', undefined]);
  } finally { globalThis.fetch = savedFetch; db.execute = savedExecute; await pool.end(); }
});
