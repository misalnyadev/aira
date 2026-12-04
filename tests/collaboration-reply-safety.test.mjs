import test from 'node:test';
import assert from 'node:assert/strict';
import { stripOwnSpeakerPrefixes, hasOtherSpeakerLabel, retryMismatchedReply, safeFailureCategory, stripModeratorNotes } from '../src/lib/collaborationReplySafety.ts';
import { AiProviderError } from '../src/lib/ai/types.ts';
const members = [{ id: '1', name: 'Kirana' }, { id: '2', name: 'Arissa' }, { id: '3', name: 'A. (Zen)' }];
test('remove only repeated exact own labels without removing content', () => {
  assert.equal(stripOwnSpeakerPrefixes('[Kirana]: [Kirana]: Halo [Arissa]: teks', 'Kirana'), 'Halo [Arissa]: teks');
  assert.equal(stripOwnSpeakerPrefixes('[Arissa]: Halo', 'Kirana'), '[Arissa]: Halo');
  assert.equal(stripOwnSpeakerPrefixes('[A. (Zen)]: Halo', 'A. (Zen)'), 'Halo');
  assert.equal(stripOwnSpeakerPrefixes('[Kirana]: ', 'Kirana'), '');
  assert.equal(stripOwnSpeakerPrefixes('[Kirana]: [Kirana]:', 'Kirana'), '');
  const bubbles = ['[Kirana]:', 'Jawaban lengkap.', '[Kirana]: Tambahan'];
  assert.deepEqual(bubbles.map(text => stripOwnSpeakerPrefixes(text, 'Kirana').trim()).filter(Boolean), ['Jawaban lengkap.', 'Tambahan']);
});
test('detect explicit other labels and do not flag ordinary names', () => {
  assert.equal(hasOtherSpeakerLabel('[Arissa]: Halo', '1', members), true);
  assert.equal(hasOtherSpeakerLabel('[Kirana]: Arissa setuju', '1', members), false);
  assert.equal(hasOtherSpeakerLabel('[A. (Zen)]: Halo', '1', members), true);
  assert.equal(hasOtherSpeakerLabel('[Kirana]: [Arissa]: Halo', '1', members), true);
  assert.equal(hasOtherSpeakerLabel('Arissa tadi berkata "[Arissa]: Halo" dan aku setuju.', '1', members), false);
  assert.equal(hasOtherSpeakerLabel('[Kirana]: Aku membaca [Arissa]: Halo', '1', members), false);
});
test('retry mismatch once, without returning mismatched responses', async () => {
  let calls = 0;
  const fixed = await retryMismatchedReply(async () => ++calls === 1 ? '[Arissa]: salah' : '[Kirana]: benar', x => hasOtherSpeakerLabel(x, '1', members));
  assert.deepEqual(fixed, { ok: true, value: '[Kirana]: benar', retried: true });
  calls = 0;
  const failed = await retryMismatchedReply(async () => { calls++; return '[Arissa]: salah'; }, x => hasOtherSpeakerLabel(x, '1', members));
  assert.deepEqual(failed, { ok: false, retried: true });
  assert.equal(calls, 2);
  await assert.rejects(retryMismatchedReply(async () => { throw new Error('failed'); }, () => false));
});
test('classify only known safe categories without error details', () => {
  assert.equal(safeFailureCategory(new AiProviderError('secret', { status: 429 })), 'rate_limit');
  assert.equal(safeFailureCategory(new AiProviderError('secret', { status: 504 })), 'timeout');
  assert.equal(safeFailureCategory(new Error('secret')), 'unknown');
});

 test('strip only explicit moderator notes and retain surrounding dialogue', () => {
  assert.equal(stripModeratorNotes('[[MODERATOR NOTE: instruksi respon pendek.]] Sini kopi!'), 'Sini kopi!');
  assert.equal(stripModeratorNotes('Halo [[moderator note: internal]] teman'), 'Halo  teman');
  assert.equal(stripModeratorNotes('Diskusi moderator penting.'), 'Diskusi moderator penting.');
  assert.equal(stripModeratorNotes('[[MODERATOR NOTE: tidak lengkap'), '[[MODERATOR NOTE: tidak lengkap');
});
