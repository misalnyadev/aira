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

test('preflight stops internal Gemini retries after claim loss or check error', async () => {
  const savedFetch = globalThis.fetch, savedExecute = db.execute;
  db.execute = async () => ({ rows: [] });
  try {
    for (const [response, extras, failure] of [
      [() => new Response('limit', { status: 429 }), {}, 'lost'],
      [() => Response.json({ candidates: [{ content: { parts: [{ text: 'Aku adalah AI.' }] } }] }), {}, 'lost'],
      [() => new Response('unsupported', { status: 400 }), { webSearchActive: true }, 'lost'],
      [() => new Response('limit', { status: 429 }), {}, 'error'],
    ]) {
      let checks = 0, calls = 0;
      globalThis.fetch = async () => { calls++; return response(); };
      await assert.rejects(generateBubbles({ ...input, memoryExtras: { ...input.memoryExtras, ...extras }, stopOnAmbiguousError: true,
        beforeProviderRequest: async () => { checks++; if (checks === 1) return true; if (failure === 'error') throw new Error('private DB detail'); return false; },
      }), (error) => {
        assert.equal(error.constructor.name, 'ProviderPreflightError');
        assert.equal(error.claimLost, failure === 'lost');
        assert.doesNotMatch(error.message, /private/);
        return true;
      });
      assert.equal(calls, 1);
      assert.equal(checks, 2);
    }
  } finally { globalThis.fetch = savedFetch; db.execute = savedExecute; }
});

test('preflight also blocks the OpenAI-compatible fallback before its request', async () => {
  const savedFetch = globalThis.fetch, savedExecute = db.execute;
  db.execute = async () => ({ rows: [] });
  try {
    const calls = [];
    globalThis.fetch = async (url) => { calls.push(String(url)); return new Response('limit', { status: 429 }); };
    let checks = 0;
    await assert.rejects(generateBubbles({ ...input, stopOnAmbiguousError: true,
      beforeProviderRequest: async () => ++checks < 3,
    }), (error) => error.constructor.name === 'ProviderPreflightError' && error.claimLost);
    assert.equal(checks, 3);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((url) => url.startsWith('https://generativelanguage.googleapis.com/')));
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

test('queue preflight gates every model discovery request after a 404', async () => {
  const savedFetch = globalThis.fetch, savedExecute = db.execute;
  db.execute = async () => ({ rows: [] });
  try {
    for (const [allowed, checkError] of [[1, false], [2, false], [2, true]]) {
      const calls = [];
      let checks = 0, heals = 0;
      globalThis.fetch = async (url) => {
        calls.push(String(url));
        return new Response('dummy', { status: calls.length === 1 ? 404 : 429 });
      };
      await assert.rejects(generateBubbles({ ...input, stopOnAmbiguousError: true,
        beforeProviderRequest: async () => {
          checks++;
          if (checks <= allowed) return true;
          if (checkError) throw new Error('private database error');
          return false;
        },
        healProviderModel: async () => { heals++; return true; },
      }), (error) => error.constructor.name === 'ProviderPreflightError' &&
        error.claimLost === !checkError && !error.message.includes('private'));
      assert.equal(checks, allowed + 1);
      assert.equal(calls.length, allowed);
      assert.match(calls[0], /generateContent/);
      if (allowed === 2) assert.match(calls[1], /models\?pageSize/);
      assert.equal(heals, 0);
    }
  } finally { globalThis.fetch = savedFetch; db.execute = savedExecute; }
});

test('model discovery keeps default key rotation without queue preflight', async () => {
  const { listProviderModels } = await import('../src/lib/ai/models.ts');
  const savedFetch = globalThis.fetch;
  try {
    for (const type of ['gemini', 'custom']) {
      let calls = 0;
      globalThis.fetch = async () => ++calls === 1
        ? new Response('dummy', { status: 429 })
        : Response.json(type === 'gemini' ? { models: [{ name: 'models/new-chat' }] } : { data: [{ id: 'new-chat' }] });
      const result = await listProviderModels(type, ['dummy-primary', 'dummy-backup'], 'https://dummy.invalid/v1');
      assert.equal(calls, 2);
      assert.equal(result.usedKeyIndex, 1);
      assert.equal(result.models[0].id, 'new-chat');
    }
  } finally { globalThis.fetch = savedFetch; }
});
