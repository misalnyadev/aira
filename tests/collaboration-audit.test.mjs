import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBrainstormAnchor } from '../src/lib/brainstormEngine.ts';
import { buildSystemPrompt } from '../src/lib/ai/promptBuilder.ts';

// Synthetic identities only: this checks prompt construction, not model responses or live Bibles.
const members = [
  { name: 'Sherly', shortBio: 'Coordinator', personality: 'gaya Sherly' },
  { name: 'Arka Zavik', shortBio: 'Creative Strategist', personality: 'gaya Arka' },
  { name: 'Arissa', shortBio: 'Storytelling', personality: 'gaya Arissa' },
  { name: 'Kirana Harunika', shortBio: 'Talent Operations', personality: 'gaya Kirana' },
  { name: 'Musthzen', shortBio: 'Digital Production', personality: 'gaya Musthzen' },
];

test('synthetic five-member anchors keep separate speaker and scene boundaries', () => {
  for (const member of members) {
    const scene = buildBrainstormAnchor(members, member.name, 'scene');
    assert.ok(scene.includes(`Jawab sebagai dirimu "${member.name}"`));
    assert.match(scene, /Jangan meniru jawaban peserta lain atau menulis dialog maupun tindakan untuk pengguna atau karakter lain/);
    assert.match(scene, /Hanya karakter yang tercantum/);
    for (const m of members) assert.ok(scene.includes(`- ${m.name}:`));
  }
});

test('brainstorm anchor retains moderator and accommodates five participants', () => {
  const anchor = buildBrainstormAnchor(members, 'Sherly', 'brainstorm');
  assert.match(anchor, /pengguna sebagai moderator/);
  assert.match(anchor, /Bedakan usulan dari keputusan/);
  assert.match(anchor, /diskusi bersama karakter yang hadir/);
});

test('system prompt includes only the synthetic current character Bible as primary identity', () => {
  for (const member of members) {
    const bible = `BIBLE-UNIK-${member.name}`;
    const profile = { name: member.name, bible, personality: member.personality, gender: '', age: null, origin: '', profession: '', skillPortfolio: '[]', browsingEnabled: false };
    const prompt = buildSystemPrompt(profile, null, { interactionMode: 'scene' });
    assert.ok(prompt.includes(bible));
    assert.ok(prompt.includes('IKUTI BIBLE'));
    for (const other of members.filter((m) => m !== member)) assert.ok(!prompt.includes(`BIBLE-UNIK-${other.name}`));
  }
});

test('room replies preserve long output and combine excess segments into at most two bubbles', async () => {
  const { splitCollaborationReply, MAX_COLLABORATION_MEMBERS } = await import('../src/lib/collaborationRoom.ts');
  assert.equal(MAX_COLLABORATION_MEMBERS, 5);
  const long = 'Kalimat lengkap. '.repeat(200).trim();
  assert.deepEqual(splitCollaborationReply(long), [long]);
  assert.deepEqual(splitCollaborationReply('Satu [[NEXT]] Dua [[NEXT]] Tiga [[NEXT]] Empat'), ['Satu', 'Dua\n\nTiga\n\nEmpat']);
  assert.deepEqual(splitCollaborationReply(''), []);
});
