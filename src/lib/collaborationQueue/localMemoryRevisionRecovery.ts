import type { QueueClient } from "./store";

/**
 * Isolated fixture experiment only, not an endpoint or a production repair.
 * Call as a fresh READ COMMITTED statement on a dedicated local test DB.
 * Negative sequence values are disjoint from never-recovered revisions; after
 * recovery the fixture must allocate another negative value on every toggle.
 * This cannot attest that trigger, sequence or versions were not tampered with.
 */
export async function recoverLocalMissingMemoryRevision(client: QueueClient, input: {
  userId: string; characterId: string;
}): Promise<string | null> {
  const result = await client.query(`WITH target AS MATERIALIZED (
      SELECT c.id FROM characters c
      WHERE c.id=$1 AND c.user_id=$2
        AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid='characters'::regclass
          AND t.tgname='test_memory_toggle_revision' AND t.tgenabled='A'
          AND t.tgfoid='test_record_memory_toggle()'::regprocedure)
      FOR UPDATE
    )
    INSERT INTO test_memory_toggle_versions(character_id,revision)
      SELECT id,nextval('test_memory_recovery_versions') FROM target
      WHERE NOT EXISTS (SELECT 1 FROM test_memory_toggle_versions v WHERE v.character_id=target.id)
      ON CONFLICT(character_id) DO NOTHING
      RETURNING revision::text AS revision`, [input.characterId, input.userId]);
  return result.rows[0]?.revision ?? null;
}
