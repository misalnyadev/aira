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
    assert.match(scene, /Jangan menulis dialog atau tindakan untuk pengguna maupun karakter lain/);
    assert.match(scene, /Hanya karakter yang tercantum/);
    for (const m of members) assert.ok(scene.includes(`- ${m.name}:`));
  }
});

test('brainstorm anchor retains moderator and proposals but exposes hard-coded three-person text', () => {
  const anchor = buildBrainstormAnchor(members, 'Sherly', 'brainstorm');
  assert.match(anchor, /pengguna sebagai moderator/);
  assert.match(anchor, /Bedakan usulan dari keputusan/);
  assert.match(anchor, /diskusi 2–3 karakter/);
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
