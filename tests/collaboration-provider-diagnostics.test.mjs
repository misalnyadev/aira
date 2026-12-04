import test from 'node:test';
import assert from 'node:assert/strict';
import { generateGeminiReply } from '../src/lib/ai/gemini.ts';
import { generateOpenAICompatibleReply } from '../src/lib/ai/openaiCompatible.ts';
import { safeFailureCategory, wrapDiagnosticFailure } from '../src/lib/collaborationReplySafety.ts';

const input = { apiKey: 'synthetic-key', model: 'synthetic', systemPrompt: 'test', history: [], userText: 'test' };
test('provider response categories survive wrapper without response text', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({ promptFeedback: { blockReason: 'TEST' } });
    await assert.rejects(generateGeminiReply(input), error => safeFailureCategory(wrapDiagnosticFailure('safe', error)) === 'safety_blocked');
    globalThis.fetch = async () => Response.json({ candidates: [{ finishReason: 'TEST' }] });
    await assert.rejects(generateGeminiReply(input), error => safeFailureCategory(wrapDiagnosticFailure('safe', error)) === 'empty_response');
    globalThis.fetch = async () => Response.json({ choices: [{ message: { content: '' } }] });
    await assert.rejects(generateOpenAICompatibleReply({ ...input, baseUrl: 'https://example.invalid', providerLabel: 'test' }), error => safeFailureCategory(wrapDiagnosticFailure('safe', error)) === 'empty_response');
    globalThis.fetch = async () => new Response('secret', { status: 429 });
    await assert.rejects(generateGeminiReply(input), error => safeFailureCategory(wrapDiagnosticFailure('safe', error)) === 'rate_limit');
  } finally { globalThis.fetch = originalFetch; }
});
