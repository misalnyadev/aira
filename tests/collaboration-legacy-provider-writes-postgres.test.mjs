import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { acquireLegacyWriter, revokeLegacyWriter } from '../src/lib/collaborationQueue/legacyWriterGate.ts';
import { promoteLegacyProviderKey } from '../src/lib/collaborationQueue/legacyProviderWrites.ts';

const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const db = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) || !db.pathname.endsWith('_test') || db.search || db.hash || !['postgres:', 'postgresql:'].includes(db.protocol)) throw new Error('Only a disposable local _test database is allowed');
}

test('legacy setting promotion serializes with gate revocation', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const [admin, writer, revoker] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  let release, write, revoke;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    for (const client of [admin, writer, revoker]) await client.query(`SET search_path TO "${schema}"`);
    await admin.query(`CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY,user_id uuid,mode text);
      CREATE TABLE brainstorm_room_members(room_id uuid,character_id uuid);
      CREATE TABLE characters(id uuid PRIMARY KEY,user_id uuid);
      CREATE TABLE api_providers(id uuid PRIMARY KEY,user_id uuid,type text,base_url text,api_key text,backup_keys text,model text,updated_at timestamptz DEFAULT now());
      CREATE TABLE collaboration_jobs(room_id uuid,status text,continuity_finalized_at timestamptz);
      CREATE TABLE collaboration_legacy_writers(room_id uuid PRIMARY KEY,gate_id uuid,token uuid);
      CREATE TABLE collaboration_legacy_participants(room_id uuid,character_id uuid);
      CREATE TABLE collaboration_legacy_resolutions(gate_id uuid,room_id uuid,resolution text);`);
    const roomId = randomUUID(), userId = randomUUID(), characterId = randomUUID(), providerId = randomUUID();
    await admin.query("INSERT INTO brainstorm_rooms VALUES($1,$2,'scene')", [roomId, userId]);
    await admin.query('INSERT INTO characters VALUES($1,$2)', [characterId, userId]);
    await admin.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [roomId, characterId]);
    await admin.query("INSERT INTO api_providers(id,user_id,type,api_key,backup_keys,model) VALUES($1,$2,'custom','one','[]','old')", [providerId, userId]);
    const gate = await acquireLegacyWriter(writer, roomId, userId);
    await admin.query('INSERT INTO collaboration_legacy_participants VALUES($1,$2)', [roomId, characterId]);
    const scope = { roomId, userId, characterId, token: gate.token };
    const promotion = { providerId, expectedKey: 'one', expectedBackups: '[]', expectedType: 'custom', expectedBaseUrl: null, expectedModel: 'old', newKey: 'two', newBackups: '["one"]' };
    let locked;
    const lockedPromise = new Promise(resolve => { locked = resolve; });
    const proceed = new Promise(resolve => { release = resolve; });
    const paused = { query: async (text, values) => {
      const result = await writer.query(text, values);
      if (text.includes('FROM brainstorm_rooms') && text.includes('FOR UPDATE')) { locked(); await proceed; }
      return result;
    } };
    write = promoteLegacyProviderKey(paused, scope, promotion);
    await lockedPromise;
    const pid = (await revoker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    revoke = revokeLegacyWriter(revoker, roomId, userId, gate.gateId, true);
    let blocked = false;
    for (let i = 0; i < 100; i++) {
      if ((await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n > 0) { blocked = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(blocked, true);
    release();
    assert.equal(await write, true);
    assert.equal(await revoke, true);
    assert.equal(await promoteLegacyProviderKey(writer, scope, { ...promotion, expectedKey: 'two', expectedBackups: '["one"]', newKey: 'one' }), false);
    assert.equal((await admin.query('SELECT api_key FROM api_providers WHERE id=$1', [providerId])).rows[0].api_key, 'two');
  } finally {
    if (release) release();
    await Promise.allSettled([...(write ? [write] : []), ...(revoke ? [revoke] : [])]);
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    admin.release(); writer.release(); revoker.release(); await pool.end();
  }
});
