import { randomUUID } from "node:crypto";
import type { QueueClient } from "./store";

/** Prototype only: every legacy write must participate before this can protect a real route. */
async function transaction<T>(client: QueueClient, fn: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try { const value = await fn(); await client.query("COMMIT"); return value; }
  catch (error) { try { await client.query("ROLLBACK"); } catch { /* preserve original error */ } throw error; }
}
async function lockRoom(client: QueueClient, roomId: string, userId: string) {
  const room = await client.query("SELECT id FROM brainstorm_rooms WHERE id=$1 AND user_id=$2 AND mode IN ('brainstorm','scene') FOR UPDATE", [roomId, userId]);
  if (!room.rows.length) throw new Error("Room not found");
}

/** Acquires a persistent gate. It deliberately has no automatic timeout or retry. */
export async function acquireLegacyWriter(client: QueueClient, roomId: string, userId: string) {
  return transaction(client, async () => {
    await lockRoom(client, roomId, userId);
    const job = await client.query("SELECT 1 FROM collaboration_jobs WHERE room_id=$1 AND (status='active' OR continuity_finalized_at IS NULL)", [roomId]);
    if (job.rows.length) return { kind: "queue_active" as const };
    const existing = await client.query("SELECT 1 FROM collaboration_legacy_writers WHERE room_id=$1", [roomId]);
    if (existing.rows.length) return { kind: "writer_active" as const };
    const token = randomUUID(), gateId = randomUUID();
    await client.query("INSERT INTO collaboration_legacy_writers(room_id,gate_id,token) VALUES($1,$2,$3)", [roomId, gateId, token]);
    return { kind: "acquired" as const, token, gateId };
  });
}

/**
 * All writes from a legacy operation must run via this fence in the same
 * transaction; callback must not commit, roll back, or call a provider.
 */
export async function withLegacyWriter<T>(client: QueueClient, roomId: string, userId: string, token: string, write: () => Promise<T>) {
  return transaction(client, async () => {
    await lockRoom(client, roomId, userId);
    const gate = await client.query("SELECT 1 FROM collaboration_legacy_writers WHERE room_id=$1 AND token=$2", [roomId, token]);
    if (!gate.rows.length) return { kind: "stale" as const };
    return { kind: "written" as const, value: await write() };
  });
}

/** Normal release: caller must ensure its provider work has stopped. */
export async function releaseLegacyWriter(client: QueueClient, roomId: string, userId: string, token: string) {
  return transaction(client, async () => {
    await lockRoom(client, roomId, userId);
    const result = await client.query("DELETE FROM collaboration_legacy_writers WHERE room_id=$1 AND token=$2 RETURNING room_id", [roomId, token]);
    return result.rows.length === 1;
  });
}

/** Owner-only metadata; the secret writer token is never returned. No provider calls. */
export async function readLegacyWriter(client: QueueClient, roomId: string, userId: string) {
  return transaction(client, async () => {
    await lockRoom(client, roomId, userId);
    const result = await client.query("SELECT gate_id,created_at FROM collaboration_legacy_writers WHERE room_id=$1", [roomId]);
    return result.rows.length ? { gateId: result.rows[0].gate_id as string, createdAt: result.rows[0].created_at as Date } : null;
  });
}

/** Outcome is scoped to an owned room and exact gate; absence is never proof of failure. */
export async function readLegacyResolution(client: QueueClient, roomId: string, userId: string, gateId: string) {
  return transaction(client, async () => {
    await lockRoom(client, roomId, userId);
    const active = await client.query("SELECT 1 FROM collaboration_legacy_writers WHERE room_id=$1 AND gate_id=$2", [roomId, gateId]);
    if (active.rows.length) return "active" as const;
    const result = await client.query("SELECT resolution FROM collaboration_legacy_resolutions WHERE room_id=$1 AND gate_id=$2", [roomId, gateId]);
    return result.rows.length ? result.rows[0].resolution as "finalized" | "revoked" : "unknown" as const;
  });
}

/**
 * Explicit owner recovery of the exact inspected gate, not an automatic timeout.
 * Revocation fences future writes, but does not cancel or prove the outcome of
 * an in-flight provider call. The caller must warn and obtain confirmation.
 */
export async function revokeLegacyWriter(client: QueueClient, roomId: string, userId: string, gateId: string, confirmProviderMayStillRun: boolean) {
  if (confirmProviderMayStillRun !== true) throw new Error("Explicit confirmation required");
  return transaction(client, async () => {
    await lockRoom(client, roomId, userId);
    const result = await client.query("DELETE FROM collaboration_legacy_writers WHERE room_id=$1 AND gate_id=$2 RETURNING room_id", [roomId, gateId]);
    if (!result.rows.length) return false;
    await client.query("INSERT INTO collaboration_legacy_resolutions(gate_id,room_id,resolution) VALUES($1,$2,'revoked')", [gateId, roomId]);
    return true;
  });
}
