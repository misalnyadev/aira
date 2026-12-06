import { createHash } from "node:crypto";
import type { QueueClient } from "./store";

const marker = "collaboration_queue_local_schema";
const objects = ["collaboration_room_creation_requests", "collaboration_jobs", "collaboration_jobs_one_active_room", "collaboration_legacy_writers", "collaboration_legacy_resolutions", "collaboration_legacy_participants", "collaboration_legacy_bubbles", "collaboration_job_participants", "collaboration_turns", "collaboration_turn_messages"];

/**
 * Test-only installer for an isolated, randomly named schema. It is not wired
 * to ensureDb, a route, or deployment. schemaSql must be trusted checked-in SQL.
 * Never use on production or on an earlier prototype with existing queue data.
 */
export async function installLocalQueueSchema(client: QueueClient, schema: string, schemaSql: string) {
  if (!/^queue_test_[a-f0-9]{32}$/.test(schema) || !schemaSql.trim()) throw new Error("Invalid isolated test schema");
  const digest = createHash("sha256").update(schemaSql).digest("hex");
  await client.query("BEGIN");
  try {
    // Lock is transaction scoped and serializes concurrent installers targeting the same schema.
    await client.query("SELECT pg_advisory_xact_lock(1095320137, hashtext($1))", [schema]);
    const exists = await client.query("SELECT 1 FROM pg_namespace WHERE nspname=$1", [schema]);
    if (!exists.rows.length) throw new Error("Isolated test schema not found");
    // The strict schema-name validation above makes this quoted identifier safe.
    await client.query(`SET LOCAL search_path TO "${schema}", pg_catalog`);
    const found = await client.query(`SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$1 AND c.relname=ANY($2::text[])`, [schema, [marker, ...objects]]);
    const relations = new Map(found.rows.map((row) => [row.relname as string, row.relkind as string]));
    if (relations.has(marker)) {
      if (relations.get(marker) !== "r") throw new Error("Conflicting schema marker");
      const record = await client.query(`SELECT version, schema_hash FROM ${marker}`);
      if (record.rows.length !== 1 || record.rows[0].version !== 1 || record.rows[0].schema_hash !== digest ||
          objects.some((name) => relations.get(name) !== (name === "collaboration_jobs_one_active_room" ? "i" : "r"))) {
        throw new Error("Incompatible or incomplete test schema");
      }
      await client.query("COMMIT");
      return { kind: "already_installed" as const };
    }
    if (relations.size) throw new Error("Unmanaged queue objects already exist");
    await client.query(schemaSql);
    await client.query(`CREATE TABLE ${marker} (version integer PRIMARY KEY CHECK (version=1), schema_hash text NOT NULL)`);
    await client.query(`INSERT INTO ${marker} (version,schema_hash) VALUES (1,$1)`, [digest]);
    await client.query("COMMIT");
    return { kind: "installed" as const };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
    throw error;
  }
}
