import { formatContinuityMemoryBlock, type ContinuityMemoryEntry } from "../continuityMemoryFormatting";
import type { QueueClient } from "./store";

/**
 * Isolated local revision experiment only; not wired to the application.
 * The caller must use a fresh READ COMMITTED statement and the separately
 * installed test revision fixture. Null means denied, not an empty memory.
 * This query does not protect a later network request or an older snapshot.
 */
export async function readLocalGuardedMemory(client: QueueClient, input: {
  userId: string; characterId: string; excludeRoomId: string; revision: string;
}) {
  const result = await client.query(`SELECT c.memory_summary, m.source_mode, m.continuity_status, m.title, m.summary, m.occurred_at
    FROM characters c
    LEFT JOIN test_memory_toggle_versions v ON v.character_id=c.id
    LEFT JOIN LATERAL (
      SELECT cm.source_mode,cm.continuity_status,cm.title,cm.summary,cm.occurred_at
      FROM character_continuity_memories cm
      WHERE cm.user_id=c.user_id AND cm.character_id=c.id AND cm.source_room_id<>$4
      ORDER BY cm.occurred_at DESC LIMIT 8
    ) m ON true
    WHERE c.id=$1 AND c.user_id=$2 AND c.memory_enabled=true AND coalesce(v.revision,0)::text=$3
      AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid='characters'::regclass AND t.tgname='test_memory_toggle_revision'
        AND t.tgenabled IN ('O','A') AND t.tgfoid='test_record_memory_toggle()'::regprocedure)
    ORDER BY m.occurred_at DESC NULLS LAST`, [input.characterId, input.userId, input.revision, input.excludeRoomId]);
  if (!result.rows.length) return null;
  const entries: ContinuityMemoryEntry[] = result.rows.filter((row) => row.occurred_at !== null).map((row) => ({
    sourceMode: row.source_mode, continuityStatus: row.continuity_status, title: row.title,
    summary: row.summary, occurredAt: row.occurred_at,
  }));
  return { memorySummary: result.rows[0].memory_summary as string, continuityMemoryBlock: formatContinuityMemoryBlock(entries) };
}
