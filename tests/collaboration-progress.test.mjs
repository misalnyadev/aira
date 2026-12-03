import test from 'node:test';
import assert from 'node:assert/strict';
import { readProgressStream } from '../src/lib/readProgressStream.ts';
import { readFile } from 'node:fs/promises';

test('progress stream parses byte-split Unicode and multiple events in order', async () => {
  const data = new TextEncoder().encode('{"type":"turn","characterId":"é"}\n{"type":"turn_end"}\n{"type":"done","failedTalents":[]}\n');
  const stream = new ReadableStream({ start(controller) { for (const b of data) controller.enqueue(Uint8Array.of(b)); controller.close(); } });
  const events = [];
  await readProgressStream(stream, event => events.push(event));
  assert.deepEqual(events, [{ type: 'turn', characterId: 'é' }, { type: 'turn_end' }, { type: 'done', failedTalents: [] }]);
});

test('truncated or malformed progress is not treated as completion', async () => {
  for (const text of ['{"type":"done"}', '{broken}\n']) {
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(text)); controller.close(); } });
    await assert.rejects(readProgressStream(stream, () => {}));
  }
});

test('route emits real queue progress and keeps the old JSON response path', async () => {
  const route = await readFile(new URL('../src/app/api/brainstorm/[id]/chat/route.ts', import.meta.url), 'utf8');
  assert.match(route, /emit\(\{ type: "turn", characterId: character\.id \}\)/);
  assert.match(route, /emit\(\{ type: "message", message: enrich\(saved\) \}\)/);
  assert.match(route, /emit\(\{ type: "turn_end" \}\)/);
  assert.match(route, /return NextResponse\.json\(await run\(\(\) => \{\}\)\)/);
});
