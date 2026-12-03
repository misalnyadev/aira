import test from 'node:test';
import assert from 'node:assert/strict';
import { selectMentionedTalents } from '../src/lib/talentMentions.ts';

const members = [
  { id: '1', name: 'Sherly' }, { id: '2', name: 'Arka Zavik' },
  { id: '3', name: 'Kirana Harunika' }, { id: '4', name: 'Arissa' },
];
const ids = text => selectMentionedTalents(text, members).map(x => x.id);
test('only selected members respond, in mention order', () => {
  assert.deepEqual(ids('Apa pendapat kalian?'), []);
  assert.deepEqual(ids('@Kirana @Arka @Sherly apa pendapat kalian?'), ['3', '2', '1']);
  assert.deepEqual(ids('@Arka Zavik, bagaimana?'), ['2']);
  assert.deepEqual(ids('@ARKA @arka @Arka Zavik'), ['2']);
  assert.deepEqual(ids('@Sherly @all @Kirana'), ['1', '2', '3', '4']);
  assert.deepEqual(ids('@all'), ['1', '2', '3', '4']);
  assert.deepEqual(ids('sherly@example.com @ArkaX @nobody'), []);
});
test('ambiguous aliases never choose arbitrarily', () => {
  const ambiguous = [{ id: '1', name: 'Adi Satu' }, { id: '2', name: 'Adi Dua' }];
  assert.deepEqual(selectMentionedTalents('@Adi', ambiguous), []);
  assert.deepEqual(selectMentionedTalents('@Adi Dua', ambiguous).map(x => x.id), ['2']);
});
