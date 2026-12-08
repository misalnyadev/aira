import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { deleteIdleCharacterWithInventory } from '../src/lib/collaborationQueue/localCharacterDeletionInventory.ts';

const url = process.env.COLLABORATION_QUEUE_LOCAL_PG;
if (url) {
  const db = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) || !/^\/[a-zA-Z0-9_]*_test$/.test(db.pathname) || db.search || db.hash || !['postgres:', 'postgresql:'].includes(db.protocol)) throw new Error('Only a disposable local _test database is allowed');
}

test('local inventory and fenced delete commit or roll back together', { skip: !url, timeout: 30000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const [a, b, c] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  const schema = `queue_test_${randomUUID().replaceAll('-', '')}`;
  const user = randomUUID(), character = randomUUID(), room = randomUUID(), operation = randomUUID();
  try {
    await a.query(`CREATE SCHEMA "${schema}"`);
    for (const connection of [a, b, c]) await connection.query(`SET search_path TO "${schema}"`);
    await a.query(`CREATE TABLE characters(id uuid PRIMARY KEY, user_id uuid NOT NULL, avatar_url text, media text);
      CREATE TABLE messages(id uuid PRIMARY KEY, character_id uuid REFERENCES characters(id) ON DELETE CASCADE, image_url text);
      CREATE TABLE brainstorm_rooms(id uuid PRIMARY KEY);
      CREATE TABLE brainstorm_room_members(room_id uuid REFERENCES brainstorm_rooms(id), character_id uuid REFERENCES characters(id) ON DELETE CASCADE);
      CREATE TABLE collaboration_legacy_writers(room_id uuid);
      CREATE TABLE collaboration_jobs(room_id uuid, status text, continuity_finalized_at timestamptz)`);
    await a.query(await readFile(new URL('./fixtures/local-character-delete-inventory.sql', import.meta.url), 'utf8'));
    const media = JSON.stringify({ chatVideoKey: 'dummy-video', callAudioKey: 'dummy-audio' });
    await a.query('INSERT INTO characters VALUES($1,$2,$3,$4)', [character, user, '/uploads/dummy-avatar.png', media]);
    const message = randomUUID(), emptyMessage = randomUUID(), otherMessage = randomUUID(), otherCharacter = randomUUID();
    await a.query('INSERT INTO characters VALUES($1,$2,NULL,NULL)', [otherCharacter, user]);
    await a.query('INSERT INTO messages VALUES($1,$2,$3),($4,$5,$6),($7,$2,NULL)', [message, character, '/uploads/dummy-image.png', otherMessage, otherCharacter, '/uploads/unrelated.png', emptyMessage]);
    await a.query('INSERT INTO brainstorm_rooms VALUES($1)', [room]);
    await a.query('INSERT INTO brainstorm_room_members VALUES($1,$2)', [room, character]);
    await assert.rejects(deleteIdleCharacterWithInventory(b, character, randomUUID(), operation), /Character not found/);
    await a.query('INSERT INTO collaboration_legacy_writers VALUES($1)', [room]);
    assert.equal((await deleteIdleCharacterWithInventory(b, character, user, operation)).kind, 'room_active');
    assert.equal((await a.query('SELECT count(*)::int AS n FROM local_character_delete_inventory_test')).rows[0].n, 0);
    await a.query('DELETE FROM collaboration_legacy_writers');
    const failing = { query: async (text, values) => {
      const result = await b.query(text, values);
      if (text.startsWith('DELETE FROM characters')) throw new Error('injected failure');
      return result;
    } };
    await assert.rejects(deleteIdleCharacterWithInventory(failing, character, user, operation), /injected failure/);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM local_character_delete_inventory_test')).rows[0].n, 0);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM characters WHERE id=$1', [character])).rows[0].n, 1);

    // A pending image edit blocks the inventory rather than being missed.
    await c.query('BEGIN');
    await c.query('UPDATE messages SET image_url=$1 WHERE id=$2', ['/uploads/edited.png', message]);
    assert.equal((await deleteIdleCharacterWithInventory(b, character, user, operation)).kind, 'busy');
    assert.equal((await a.query('SELECT count(*)::int AS n FROM local_character_delete_inventory_test')).rows[0].n, 0);
    await c.query('COMMIT');
    // Pause after locking all messages. Editors and FK-checked inserts must
    // not pass while inventory and deletion are still uncommitted.
    let notifyLocked, resume;
    const locked = new Promise(resolve => { notifyLocked = resolve; });
    const proceed = new Promise(resolve => { resume = resolve; });
    const paused = { query: async (text, values) => {
      const result = await b.query(text, values);
      if (text.startsWith('SELECT id FROM messages WHERE')) { notifyLocked(); await proceed; }
      return result;
    } };
    const deletion = deleteIdleCharacterWithInventory(paused, character, user, operation);
    try {
      await locked;
      await c.query("SET lock_timeout='150ms'");
      await assert.rejects(c.query('UPDATE messages SET image_url=$1 WHERE id=$2', ['/uploads/later.png', message]), e => e.code === '55P03');
      await assert.rejects(c.query('UPDATE messages SET image_url=$1 WHERE id=$2', ['/uploads/new-image.png', emptyMessage]), e => e.code === '55P03');
      await assert.rejects(c.query('INSERT INTO messages VALUES($1,$2,$3)', [randomUUID(), character, '/uploads/new.png']), e => e.code === '55P03');
      await assert.rejects(c.query('UPDATE messages SET character_id=$1 WHERE id=$2', [character, otherMessage]), e => e.code === '55P03');
    } finally { resume(); }
    assert.equal((await deletion).kind, 'deleted');
    assert.equal((await c.query('UPDATE messages SET image_url=$1 WHERE id=$2', ['/uploads/later.png', message])).rowCount, 0);
    await assert.rejects(c.query('INSERT INTO messages VALUES($1,$2,$3)', [randomUUID(), character, '/uploads/new.png']), e => e.code === '23503');
    const rows = (await a.query('SELECT * FROM local_character_delete_inventory_test WHERE operation_id=$1', [operation])).rows;
    assert.deepEqual(rows, [{ operation_id: operation, user_id: user, character_id: character, avatar_url: '/uploads/dummy-avatar.png', media, message_image_urls: ['/uploads/edited.png'] }]);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM messages WHERE character_id=$1', [character])).rows[0].n, 0);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM messages WHERE character_id=$1', [otherCharacter])).rows[0].n, 1);
    await assert.rejects(deleteIdleCharacterWithInventory(b, character, user, operation), /Character not found/);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM local_character_delete_inventory_test')).rows[0].n, 1);
    // A duplicate operation ID or missing fixture cannot silently delete a
    // second character or replace the receipt.
    await assert.rejects(deleteIdleCharacterWithInventory(b, otherCharacter, user, operation), /duplicate key/);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM characters WHERE id=$1', [otherCharacter])).rows[0].n, 1);
    await a.query('DROP TABLE local_character_delete_inventory_test');
    await assert.rejects(deleteIdleCharacterWithInventory(b, otherCharacter, user, randomUUID()), /does not exist/);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM messages WHERE character_id=$1', [otherCharacter])).rows[0].n, 1);
  } finally {
    for (const connection of [a, b, c]) await connection.query('ROLLBACK').catch(() => {});
    await a.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    a.release(); b.release(); c.release(); await pool.end();
  }
});
