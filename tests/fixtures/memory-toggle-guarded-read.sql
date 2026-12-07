-- Prototype query for an isolated test schema only. One READ COMMITTED statement
-- uses the same snapshot for character, revision, summary and continuity rows.
SELECT c.memory_summary, m.summary AS continuity_summary
FROM characters c
LEFT JOIN test_memory_toggle_versions v ON v.character_id=c.id
LEFT JOIN LATERAL (
  SELECT cm.id, cm.summary, cm.occurred_at
  FROM test_continuity cm
  WHERE cm.user_id=c.user_id AND cm.character_id=c.id AND cm.source_room_id<>$4
  ORDER BY cm.occurred_at DESC, cm.id DESC
  LIMIT 8
) m ON true
WHERE c.id=$1 AND c.user_id=$2 AND c.memory_enabled=true
  AND coalesce(v.revision,0)::text=$3
ORDER BY m.occurred_at DESC NULLS LAST, m.id DESC;
