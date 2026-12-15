import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { acquireLegacyWriter, revokeLegacyWriter } from '../src/lib/collaborationQueue/legacyWriterGate.ts';
import { promoteLegacyProviderKey, healLegacyProviderModel } from '../src/lib/collaborationQueue/legacyProviderWrites.ts';

async function setup() {
  const db = new PGlite();
  await db.exec(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY,user_id uuid NOT NULL,mode text NOT NULL);
    CREATE TABLE brainstorm_room_members(room_id uuid NOT NULL,character_id uuid NOT NULL);
    CREATE TABLE characters(id uuid PRIMARY KEY,user_id uuid NOT NULL,provider_id uuid,model text,updated_at timestamptz DEFAULT now());
    CREATE TABLE api_providers(id uuid PRIMARY KEY,user_id uuid NOT NULL,type text NOT NULL,base_url text,api_key text,backup_keys text,model text,updated_at timestamptz DEFAULT now());
    CREATE TABLE collaboration_jobs(room_id uuid,status text,continuity_finalized_at timestamptz);
    CREATE TABLE collaboration_legacy_writers(room_id uuid PRIMARY KEY,gate_id uuid,token uuid);
    CREATE TABLE collaboration_legacy_participants(room_id uuid,character_id uuid);
    CREATE TABLE collaboration_legacy_resolutions(gate_id uuid,room_id uuid,resolution text);`);
  const roomId = randomUUID(), userId = randomUUID(), characterId = randomUUID(), providerId = randomUUID();
  await db.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [roomId, userId]);
  await db.query("INSERT INTO api_providers(id,user_id,type,base_url,api_key,backup_keys,model) VALUES($1,$2,'custom','https://dummy.invalid','one','[\"two\"]','old')", [providerId, userId]);
  await db.query("INSERT INTO characters(id,user_id,provider_id,model) VALUES($1,$2,$3,'old')", [characterId, userId, providerId]);
  await db.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [roomId, characterId]);
  const gate = await acquireLegacyWriter(db, roomId, userId);
  await db.query('INSERT INTO collaboration_legacy_participants VALUES($1,$2)', [roomId, characterId]);
  const scope = { roomId, userId, characterId, token: gate.token };
  const promotion = { providerId, expectedKey: 'one', expectedBackups: '["two"]', expectedType: 'custom', expectedBaseUrl: 'https://dummy.invalid', expectedModel: 'old', newKey: 'two', newBackups: '["one"]' };
  const healing = { providerId, providerType: 'custom', providerBaseUrl: 'https://dummy.invalid', providerKey: 'one', providerBackups: '["two"]', providerModel: 'old', characterProviderId: providerId, characterModel: 'old', deadModel: 'old', replacement: 'new' };
  return { db, gate, scope, promotion, healing };
}

test('legacy promotion checks gate, owner, membership and unchanged provider settings', async () => {
  const { db, gate, scope, promotion } = await setup();
  try {
    assert.equal(await promoteLegacyProviderKey(db, scope, { ...promotion, expectedKey: 'changed' }), false);
    assert.equal(await promoteLegacyProviderKey(db, { ...scope, characterId: randomUUID() }, promotion), false);
    await assert.rejects(promoteLegacyProviderKey(db, { ...scope, userId: randomUUID() }, promotion), /Room not found/);
    assert.equal(await promoteLegacyProviderKey(db, scope, promotion), true);
    assert.equal((await db.query('SELECT api_key FROM api_providers WHERE id=$1', [promotion.providerId])).rows[0].api_key, 'two');
    assert.equal(await revokeLegacyWriter(db, scope.roomId, scope.userId, gate.gateId, true), true);
    assert.equal(await promoteLegacyProviderKey(db, scope, { ...promotion, expectedKey: 'two', expectedBackups: '["one"]', newKey: 'one' }), false);
    assert.equal((await db.query('SELECT api_key FROM api_providers WHERE id=$1', [promotion.providerId])).rows[0].api_key, 'two');
  } finally { await db.close(); }
});

test('legacy model healing respects edits and revoked gate', async () => {
  const { db, gate, scope, healing } = await setup();
  try {
    await db.query("UPDATE characters SET model='edited' WHERE id=$1", [scope.characterId]);
    assert.equal(await healLegacyProviderModel(db, scope, healing), false);
    assert.equal((await db.query('SELECT model FROM api_providers WHERE id=$1', [healing.providerId])).rows[0].model, 'old');
    await db.query("UPDATE characters SET model='old' WHERE id=$1", [scope.characterId]);
    assert.equal(await healLegacyProviderModel(db, scope, healing), true);
    assert.equal((await db.query('SELECT model FROM api_providers WHERE id=$1', [healing.providerId])).rows[0].model, 'new');
    assert.equal((await db.query('SELECT model FROM characters WHERE id=$1', [scope.characterId])).rows[0].model, null);
    await db.query("UPDATE api_providers SET model='old' WHERE id=$1", [healing.providerId]);
    await db.query("UPDATE characters SET model='old' WHERE id=$1", [scope.characterId]);
    assert.equal(await revokeLegacyWriter(db, scope.roomId, scope.userId, gate.gateId, true), true);
    assert.equal(await healLegacyProviderModel(db, scope, healing), false);
    assert.equal((await db.query('SELECT model FROM api_providers WHERE id=$1', [healing.providerId])).rows[0].model, 'old');
    assert.equal((await db.query('SELECT model FROM characters WHERE id=$1', [scope.characterId])).rows[0].model, 'old');
  } finally { await db.close(); }
});
