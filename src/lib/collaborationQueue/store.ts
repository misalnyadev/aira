import { buildRoomContinuitySummary } from "../continuitySummary";
import { queuedUserPrompt } from "./userPrompt";
import { createHash, randomUUID } from "node:crypto";
import { selectMentionedTalents } from "../talentMentions";

/** The caller supplies a dedicated transaction-capable client, never a shared pool query. */
export interface QueueClient {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

const FAILURE_REASONS = ["unknown", "rate_limit", "timeout", "authorization", "payment", "not_found",
  "provider_server", "provider_other", "safety_blocked", "empty_response", "network", "no_provider",
  "identity_mismatch", "empty_reply", "member_unavailable", "image_unavailable"] as const;
export type QueueFailureReason = typeof FAILURE_REASONS[number];

/** Incomplete or inconsistent earlier replies must never be silently omitted. */
export class QueueContextIntegrityError extends Error {
  constructor() { super("Queue context integrity check failed"); }
}

type Input = {
  id: string; roomId: string; userId: string; content: string;
  imageUrl: string | null; attachmentName: string | null; attachmentText: string | null;
  characterIds: string[];
  /** Experimental API resolves mentions from current members while holding the room lock. */
  resolveMentionsInTransaction?: boolean;
};

async function inTransaction<T>(client: QueueClient, run: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await run();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
    throw error;
  }
}

function queuePayloadHash(input: Input) {
  return createHash("sha256").update(JSON.stringify([
    input.roomId, input.content, input.imageUrl, input.attachmentName, input.attachmentText,
    input.resolveMentionsInTransaction ? "mentions-v1" : input.characterIds,
  ])).digest("hex");
}

// A digest of the ordered selected character IDs, not character content or names.
function turnSequenceHash(ids: string[]) {
  return createHash("sha256").update(JSON.stringify(ids)).digest("hex");
}

type QueueSource = { id: string; room_id: string; role: string; content: string; image_url: string | null;
  attachment_name: string | null; attachment_text: string | null; created_at: Date };
// A consistency fingerprint, not a secret or a signature. It does not cover
// external bytes at image_url or previously existing room history.
function sourceHash(source: Pick<QueueSource, "id" | "room_id" | "content" | "image_url" | "attachment_name" | "attachment_text">) {
  return createHash("sha256").update(JSON.stringify([source.id.toLowerCase(), source.room_id.toLowerCase(), source.content,
    source.image_url, source.attachment_name, source.attachment_text])).digest("hex");
}

type QueueHistoryRow = { id: string; room_id: string; role: string; character_id: string | null;
  content: string | null; image_url: string | null; attachment_name: string | null; attachment_text: string | null };
// Digest only the fields used to construct prior prompt context. Not a secret,
// signature, or a snapshot of character names, media bytes, or timestamps.
function historyHash(rows: QueueHistoryRow[]) {
  const hash = createHash("sha256").update("queue-history-v1\n");
  for (const row of rows) {
    const data = JSON.stringify([row.id, row.room_id, row.role, row.character_id, row.content,
      row.image_url, row.attachment_name, row.attachment_text]);
    hash.update(`${Buffer.byteLength(data, "utf8")}:`).update(data);
  }
  return hash.digest("hex");
}

// Ordered saved reply identity, text and display emotion. This is an integrity
// fingerprint, not a signature, encryption, or a lock against other writers.
function replyHash(rows: { id: string; content: string; emotion: string | null }[]) {
  const hash = createHash("sha256").update("queue-replies-v1\n");
  for (const row of rows) {
    const data = JSON.stringify([row.id, row.content, row.emotion]);
    hash.update(`${Buffer.byteLength(data, "utf8")}:`).update(data);
  }
  return hash.digest("hex");
}

async function existingQueue(client: QueueClient, input: Input, fingerprint: string) {
  const result = await client.query("SELECT id, room_id, user_message_id, payload_hash FROM collaboration_jobs WHERE id=$1", [input.id]);
  if (!result.rows.length) return null;
  const job = result.rows[0];
  if (job.room_id !== input.roomId || job.payload_hash !== fingerprint) throw new Error("Request ID conflict");
  return { jobId: job.id as string, userMessageId: job.user_message_id as string, existing: true };
}

/** Check a replay without creating anything; callers must still use createQueue for new jobs. */
export async function findQueueReplay(client: QueueClient, input: Input) {
  return inTransaction(client, async () => {
    const room = await client.query("SELECT id FROM brainstorm_rooms WHERE id=$1 AND user_id=$2 AND mode IN ('brainstorm','scene') FOR UPDATE", [input.roomId, input.userId]);
    if (!room.rows.length) throw new Error("Room not found");
    return existingQueue(client, input, queuePayloadHash(input));
  });
}

/** Caller validates content and attachments; selection can be resolved inside the room lock. */
export async function createQueue(client: QueueClient, input: Input) {
  if ((input.resolveMentionsInTransaction && input.characterIds.length) || input.characterIds.length > 5 || new Set(input.characterIds).size !== input.characterIds.length) {
    throw new Error("Invalid selected participants");
  }
  const fingerprint = queuePayloadHash(input);
  return inTransaction(client, async () => {
    // Serializes duplicate submissions and jobs within this room.
    const room = await client.query("SELECT id, mode FROM brainstorm_rooms WHERE id=$1 AND user_id=$2 AND mode IN ('brainstorm','scene') FOR UPDATE", [input.roomId, input.userId]);
    if (!room.rows.length) throw new Error("Room not found");
    const existing = await existingQueue(client, input, fingerprint);
    if (existing) return existing;
    const writer = await client.query("SELECT 1 FROM collaboration_legacy_writers WHERE room_id=$1", [input.roomId]);
    if (writer.rows.length) throw new Error("Room has a legacy writer");
    const active = await client.query("SELECT id FROM collaboration_jobs WHERE room_id=$1 AND (status='active' OR continuity_finalized_at IS NULL)", [input.roomId]);
    if (active.rows.length) throw new Error("Room has an active queue");
    let selectedIds = input.characterIds;
    let members: { rows: { character_id: string }[] };
    if (input.resolveMentionsInTransaction) {
      // Membership-changing writers must also take the room lock. Lock character
      // rows to serialize renames and snapshot a consistent set of mention names.
      const snapshot = await client.query(`SELECT m.character_id,c.name,c.user_id FROM brainstorm_room_members m
        JOIN characters c ON c.id=m.character_id WHERE m.room_id=$1
        ORDER BY m.created_at,m.id FOR SHARE OF c`, [input.roomId]);
      if (snapshot.rows.length < (room.rows[0].mode === "scene" ? 1 : 2) || snapshot.rows.length > 5 ||
          snapshot.rows.some((member) => member.user_id !== input.userId)) throw new Error("Invalid room members");
      members = snapshot;
      selectedIds = selectMentionedTalents(input.content, snapshot.rows.map((row) => ({ id: row.character_id as string, name: row.name as string }))).map((member) => member.id);
    } else {
      members = await client.query("SELECT character_id FROM brainstorm_room_members WHERE room_id=$1", [input.roomId]);
      const allowed = new Set(members.rows.map((row) => row.character_id));
      if (selectedIds.some((id) => !allowed.has(id))) throw new Error("Invalid selected participants");
    }
    // Fix membership and ordering before inserting the new user message. Prior
    // timestamps can be slightly in the future (legacy multi-bubble writes).
    // This stores IDs and a digest, not extra copies of private message contents.
    const history = selectedIds.length ? await client.query(`SELECT id,room_id,role,character_id,content,image_url,attachment_name,attachment_text FROM brainstorm_messages WHERE room_id=$1
      ORDER BY created_at DESC,id DESC LIMIT 119`, [input.roomId]) : { rows: [] };
    const historyRows = (history.rows as QueueHistoryRow[]).reverse();
    const historyIds = historyRows.map((row) => row.id);
    const messageId = randomUUID();
    await client.query(`INSERT INTO brainstorm_messages (id, room_id, role, content, image_url, attachment_name, attachment_text)
      VALUES ($1,$2,'user',$3,$4,$5,$6)`, [messageId, input.roomId, input.content, input.imageUrl, input.attachmentName, input.attachmentText]);
    await client.query("INSERT INTO collaboration_jobs(id,room_id,user_message_id,payload_hash,status,expected_turn_count,expected_turn_hash,expected_source_hash,history_snapshot_ids,history_snapshot_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [input.id, input.roomId, messageId, fingerprint, selectedIds.length ? "active" : "completed", selectedIds.length, turnSequenceHash(selectedIds), sourceHash({
        id: messageId, room_id: input.roomId, content: input.content, image_url: input.imageUrl,
        attachment_name: input.attachmentName, attachment_text: input.attachmentText,
      }), historyIds, historyHash(historyRows)]);
    for (const member of members.rows) {
      await client.query("INSERT INTO collaboration_job_participants(job_id,character_id) VALUES($1,$2)", [input.id, member.character_id]);
    }
    for (let i = 0; i < selectedIds.length; i++) {
      await client.query("INSERT INTO collaboration_turns(job_id,ordinal,character_id,status) VALUES($1,$2,$3,'waiting')", [input.id, i, selectedIds[i]]);
    }
    return { jobId: input.id, userMessageId: messageId, existing: false };
  });
}

async function lockJob(client: QueueClient, jobId: string, userId: string) {
  const job = await client.query(`SELECT j.id, j.room_id, j.user_message_id, j.status, j.continuity_finalized_at, j.expected_turn_count, j.expected_turn_hash, j.expected_source_hash, j.history_snapshot_ids, j.history_snapshot_hash FROM collaboration_jobs j
    JOIN brainstorm_rooms r ON r.id=j.room_id WHERE j.id=$1 AND r.user_id=$2 FOR UPDATE OF j`, [jobId, userId]);
  if (!job.rows.length) throw new Error("Queue not found");
  return job.rows[0] as { id: string; room_id: string; user_message_id: string; status: string; continuity_finalized_at: Date | null; expected_turn_count: number; expected_turn_hash: string; expected_source_hash: string; history_snapshot_ids: string[]; history_snapshot_hash: string };
}

// A bounded snapshot of ordered IDs detects accidental substitutions, not a
// signature: a writer able to change the digest can defeat it. Cooperating
// writers hold the job lock, but other writers may still race after the read.
function validTurnSequence(rows: { ordinal: number; character_id: string }[], expected: number, hash: string) {
  return Number.isSafeInteger(expected) && expected >= 0 && expected <= 5 &&
    rows.length === expected && rows.every((row, index) => row.ordinal === index && typeof row.character_id === "string") &&
    turnSequenceHash(rows.map((row) => row.character_id)) === hash;
}
async function requireTurnSequence(client: QueueClient, jobId: string, expected: number, hash: string) {
  const turns = await client.query("SELECT ordinal,character_id FROM collaboration_turns WHERE job_id=$1 ORDER BY ordinal", [jobId]);
  if (!validTurnSequence(turns.rows as { ordinal: number; character_id: string }[], expected, hash)) throw new QueueContextIntegrityError();
}

async function requireQueueSource(client: QueueClient, job: { room_id: string; user_message_id: string; expected_source_hash: string }) {
  const result = await client.query(`SELECT id,room_id,role,content,image_url,attachment_name,attachment_text,created_at
    FROM brainstorm_messages WHERE id=$1 AND room_id=$2 AND role='user'`, [job.user_message_id, job.room_id]);
  const source = result.rows[0] as QueueSource | undefined;
  if (!source || typeof source.content !== "string" || sourceHash(source) !== job.expected_source_hash) throw new QueueContextIntegrityError();
  return source;
}

// Read current rows in creation-time order and compare the fields used by the
// prompt. The digest is not a signature; uncooperative writers can race later.
async function readQueueHistory(client: QueueClient, job: { room_id: string; history_snapshot_ids: string[]; history_snapshot_hash: string }) {
  const ids = job.history_snapshot_ids;
  if (!Array.isArray(ids) || ids.length > 119 || ids.some((id) => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) throw new QueueContextIntegrityError();
  if (!ids.length) {
    if (historyHash([]) !== job.history_snapshot_hash) throw new QueueContextIntegrityError();
    return [];
  }
  const result = await client.query(`SELECT m.id,m.room_id,m.role,m.character_id,m.content,m.image_url,m.attachment_name,m.attachment_text,m.created_at
    FROM unnest($2::uuid[]) WITH ORDINALITY AS h(id,ord)
    LEFT JOIN brainstorm_messages m ON m.id=h.id AND m.room_id=$1 ORDER BY h.ord`, [job.room_id, ids]);
  if (result.rows.length !== ids.length || result.rows.some((row, index) => row.id !== ids[index]) ||
      historyHash(result.rows as QueueHistoryRow[]) !== job.history_snapshot_hash) throw new QueueContextIntegrityError();
  return result.rows;
}

/** Claims only the first unfinished turn; a timed-out claim is never automatically retried. */
export async function claimNextTurn(client: QueueClient, jobId: string, userId: string, leaseSeconds = 120, expected?: { ordinal: number; uncertaintyVersion: number }) {
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 90 || leaseSeconds > 600) throw new Error("Invalid lease");
  return inTransaction(client, async () => {
    const job = await lockJob(client, jobId, userId);
    if (job.status === "completed") return { kind: "done" as const };
    await requireTurnSequence(client, jobId, job.expected_turn_count, job.expected_turn_hash);
    await requireQueueSource(client, job);
    await readQueueHistory(client, job);
    await client.query(`UPDATE collaboration_turns SET status='uncertain', claim_id=NULL, lease_until=NULL, uncertainty_reason='unresolved', uncertainty_version=uncertainty_version+1
      WHERE job_id=$1 AND status='running' AND lease_until <= clock_timestamp()`, [jobId]);
    const turns = await client.query(`SELECT ordinal, character_id, status, uncertainty_version FROM collaboration_turns WHERE job_id=$1
      AND status NOT IN ('succeeded','failed','skipped') ORDER BY ordinal LIMIT 1`, [jobId]);
    if (!turns.rows.length) {
      await readValidatedReplies(client, jobId, job.room_id, null);
      await client.query("UPDATE collaboration_jobs SET status='completed' WHERE id=$1", [jobId]);
      return { kind: "done" as const };
    }
    const turn = turns.rows[0];
    if (expected && (turn.ordinal !== expected.ordinal || turn.uncertainty_version !== expected.uncertaintyVersion)) return { kind: "stale" as const };
    if (turn.status !== "waiting") return { kind: turn.status as "running" | "uncertain", ordinal: turn.ordinal as number };
    // Detect already damaged replies before creating a claim; no provider has
    // been called, so a waiting turn need not become artificially uncertain.
    await readValidatedReplies(client, jobId, job.room_id, null);
    const claimId = randomUUID();
    await client.query(`UPDATE collaboration_turns SET status='running',claim_id=$3,lease_until=clock_timestamp()+($4 * interval '1 second') WHERE job_id=$1 AND ordinal=$2`, [jobId, turn.ordinal, claimId, leaseSeconds]);
    return { kind: "claimed" as const, ordinal: turn.ordinal as number, characterId: turn.character_id as string, claimId };
  });
}

/** Saves all bubbles with the successful state in one transaction, fenced by claim and lease. */
export async function finishTurn(client: QueueClient, input: {
  jobId: string; userId: string; ordinal: number; claimId: string;
  outcome: { kind: "success"; bubbles: { content: string; emotion: string | null }[] } | { kind: "failed"; reason?: QueueFailureReason };
}) {
  if (input.outcome.kind === "success" && (!input.outcome.bubbles.length || input.outcome.bubbles.some((b) => !b.content.trim()))) throw new Error("Empty reply");
  const failureReason = input.outcome.kind === "failed" ? (input.outcome.reason ?? "unknown") : null;
  if (failureReason && !FAILURE_REASONS.includes(failureReason)) throw new Error("Invalid failure reason");
  return inTransaction(client, async () => {
    const job = await lockJob(client, input.jobId, input.userId);
    // Lock before evaluating the lease: UPDATE can otherwise wait on the row
    // after checking its predicate and complete after the lease has expired.
    await client.query('SELECT ordinal FROM collaboration_turns WHERE job_id=$1 AND ordinal=$2 FOR UPDATE', [input.jobId, input.ordinal]);
    if (input.outcome.kind === "success") {
      // Do not perform validation on a stale claim; recheck the lease in the
      // eventual UPDATE too, because these reads may themselves take time.
      const current = await client.query(`SELECT 1 FROM collaboration_turns WHERE job_id=$1 AND ordinal=$2
        AND claim_id=$3 AND status='running' AND lease_until > clock_timestamp()`, [input.jobId, input.ordinal, input.claimId]);
      if (!current.rows.length) return false;
      await requireTurnSequence(client, input.jobId, job.expected_turn_count, job.expected_turn_hash);
      await requireQueueSource(client, job);
      await readQueueHistory(client, job);
      await readValidatedReplies(client, input.jobId, job.room_id, input.ordinal);
    }
    const bubbles = input.outcome.kind === "success" ? input.outcome.bubbles.map((bubble) => ({ ...bubble, id: randomUUID() })) : null;
    const result = await client.query(`UPDATE collaboration_turns SET status=$4,claim_id=NULL,lease_until=NULL,failure_reason=$5,bubble_count=$6,bubble_hash=$7
      WHERE job_id=$1 AND ordinal=$2 AND claim_id=$3 AND status='running' AND lease_until > clock_timestamp() RETURNING character_id`,
      [input.jobId, input.ordinal, input.claimId, input.outcome.kind === "success" ? "succeeded" : "failed", failureReason,
        bubbles?.length ?? null, bubbles ? replyHash(bubbles) : null]);
    if (!result.rows.length) return false;
    if (bubbles) {
      for (const [bubbleIndex, bubble] of bubbles.entries()) {
        const messageId = bubble.id;
        await client.query(`INSERT INTO brainstorm_messages(id,room_id,role,character_id,content,emotion,created_at)
          SELECT $1,$2,'assistant',$3,$4,$5,
            GREATEST(clock_timestamp(), COALESCE(MAX(created_at), clock_timestamp()) + interval '1 millisecond')
          FROM brainstorm_messages WHERE room_id=$2`,
          [messageId, job.room_id, result.rows[0].character_id, bubble.content, bubble.emotion]);
        await client.query(`INSERT INTO collaboration_turn_messages(job_id,ordinal,bubble_index,message_id)
          VALUES($1,$2,$3,$4)`, [input.jobId, input.ordinal, bubbleIndex, messageId]);
      }
    }
    const remaining = await client.query("SELECT 1 FROM collaboration_turns WHERE job_id=$1 AND status NOT IN ('succeeded','failed','skipped') LIMIT 1", [input.jobId]);
    if (!remaining.rows.length) await client.query("UPDATE collaboration_jobs SET status='completed' WHERE id=$1", [input.jobId]);
    return true;
  });
}

/** Fence an ambiguous provider outcome; never allow a stale or expired claim to change a turn. */
export async function markTurnUncertain(client: QueueClient, input: { jobId: string; userId: string; ordinal: number; claimId: string; reason?: "unresolved" | "context_invalid" }) {
  const reason = input.reason ?? "unresolved";
  if (reason !== "unresolved" && reason !== "context_invalid") throw new Error("Invalid uncertainty reason");
  return inTransaction(client, async () => {
    await lockJob(client, input.jobId, input.userId);
    // Evaluate expiry only after any wait for the turn row lock.
    await client.query('SELECT ordinal FROM collaboration_turns WHERE job_id=$1 AND ordinal=$2 FOR UPDATE', [input.jobId, input.ordinal]);
    const result = await client.query(`UPDATE collaboration_turns SET status='uncertain',claim_id=NULL,lease_until=NULL,
      uncertainty_reason=$4,uncertainty_version=uncertainty_version+1 WHERE job_id=$1 AND ordinal=$2 AND claim_id=$3 AND status='running'
      AND lease_until > clock_timestamp() RETURNING ordinal`, [input.jobId, input.ordinal, input.claimId, reason]);
    return result.rows.length > 0;
  });
}

/** Resolves an uncertain turn only by an explicit user action. Retry requires a new claim. */
export async function resolveUncertainTurn(client: QueueClient, jobId: string, userId: string, ordinal: number, action: "retry" | "skip", uncertaintyVersion: number) {
  if (!Number.isSafeInteger(uncertaintyVersion) || uncertaintyVersion < 1) throw new Error("Invalid recovery version");
  if (action !== "retry" && action !== "skip") throw new Error("Invalid recovery action");
  return inTransaction(client, async () => {
    const job = await lockJob(client, jobId, userId);
    await requireTurnSequence(client, jobId, job.expected_turn_count, job.expected_turn_hash);
    await requireQueueSource(client, job);
    await readQueueHistory(client, job);
    // A retry or skip cannot repair damaged committed replies. Check all
    // successful turns, as the local status and finalizer do.
    await readValidatedReplies(client, jobId, job.room_id, null);
    const result = await client.query("UPDATE collaboration_turns SET status=$3,uncertainty_reason=NULL WHERE job_id=$1 AND ordinal=$2 AND status='uncertain' AND uncertainty_version=$4 RETURNING ordinal", [jobId, ordinal, action === "retry" ? "waiting" : "skipped", uncertaintyVersion]);
    if (!result.rows.length) return false;
    const remaining = await client.query("SELECT 1 FROM collaboration_turns WHERE job_id=$1 AND status NOT IN ('succeeded','failed','skipped') LIMIT 1", [jobId]);
    if (!remaining.rows.length) await client.query("UPDATE collaboration_jobs SET status='completed' WHERE id=$1", [jobId]);
    return true;
  });
}

/** Promote a backup only for the current live claim and unchanged provider settings. */
export async function promoteClaimedProviderKey(client: QueueClient, input: {
  jobId: string; userId: string; ordinal: number; claimId: string;
  providerId: string; expectedKey: string; expectedBackups: string | null;
  expectedType: string; expectedBaseUrl: string | null; expectedModel: string | null;
  newKey: string; newBackups: string;
}) {
  return inTransaction(client, async () => {
    const job = await lockJob(client, input.jobId, input.userId);
    if (job.status !== "active") return false;
    // Lock the provider first: UPDATE can otherwise evaluate the lease before
    // waiting for this row, then write after it expires. Recheck in the UPDATE
    // after the wait; the job lock serializes claim recovery.
    const provider = await client.query('SELECT id FROM api_providers WHERE id=$1 AND user_id=$2 FOR UPDATE', [input.providerId, input.userId]);
    if (!provider.rows.length) return false;
    // Reject stale key promotion after edits to the provider connection or model.
    const result = await client.query(`UPDATE api_providers SET api_key=$7,backup_keys=$8,updated_at=clock_timestamp()
      WHERE id=$5 AND user_id=$4 AND api_key=$6 AND backup_keys IS NOT DISTINCT FROM $9
        AND type=$10 AND base_url IS NOT DISTINCT FROM $11 AND model IS NOT DISTINCT FROM $12
        AND EXISTS (SELECT 1 FROM collaboration_turns t WHERE t.job_id=$1 AND t.ordinal=$2
          AND t.claim_id=$3 AND t.status='running' AND t.lease_until > clock_timestamp()) RETURNING id`,
      [input.jobId, input.ordinal, input.claimId, input.userId, input.providerId, input.expectedKey,
        input.newKey, input.newBackups, input.expectedBackups, input.expectedType, input.expectedBaseUrl, input.expectedModel]);
    return result.rows.length > 0;
  });
}

/** Fence queue-only 404 healing writes against claim recovery and settings edits. */
export async function healClaimedProviderModel(client: QueueClient, input: {
  jobId: string; userId: string; ordinal: number; claimId: string;
  providerId: string; providerType: string; providerBaseUrl: string | null;
  providerKey: string; providerBackups: string | null; providerModel: string | null;
  characterId: string; characterProviderId: string | null; characterModel: string | null;
  deadModel: string; replacement: string;
}) {
  return inTransaction(client, async () => {
    const job = await lockJob(client, input.jobId, input.userId);
    if (job.status !== "active") return false;
    const claim = await client.query(`SELECT 1 FROM collaboration_turns WHERE job_id=$1 AND ordinal=$2
      AND claim_id=$3 AND character_id=$4 AND status='running' AND lease_until > clock_timestamp() FOR UPDATE`,
      [input.jobId, input.ordinal, input.claimId, input.characterId]);
    if (!claim.rows.length) return false;
    const provider = await client.query(`SELECT type,base_url,api_key,backup_keys,model FROM api_providers
      WHERE id=$1 AND user_id=$2 FOR UPDATE`, [input.providerId, input.userId]);
    const character = await client.query(`SELECT provider_id,model FROM characters
      WHERE id=$1 AND user_id=$2 FOR UPDATE`, [input.characterId, input.userId]);
    const p = provider.rows[0], c = character.rows[0];
    if (!p || !c || p.type !== input.providerType || p.base_url !== input.providerBaseUrl ||
        p.api_key !== input.providerKey || p.backup_keys !== input.providerBackups || p.model !== input.providerModel ||
        c.provider_id !== input.characterProviderId || c.model !== input.characterModel) return false;
    // Recheck after any row-lock waits; never write if the lease expired meanwhile.
    const stillActive = await client.query(`SELECT 1 FROM collaboration_turns WHERE job_id=$1 AND ordinal=$2
      AND claim_id=$3 AND status='running' AND lease_until > clock_timestamp()`, [input.jobId, input.ordinal, input.claimId]);
    if (!stillActive.rows.length) return false;
    if (input.providerModel === input.deadModel) {
      await client.query('UPDATE api_providers SET model=$2,updated_at=clock_timestamp() WHERE id=$1', [input.providerId, input.replacement]);
    }
    if (input.characterModel?.trim() === input.deadModel) {
      await client.query('UPDATE characters SET model=NULL,updated_at=clock_timestamp() WHERE id=$1', [input.characterId]);
    }
    return true;
  });
}

/** Best-effort local queue check, not atomic with a memory read or network request. */
export async function isCharacterMemoryEnabled(client: QueueClient, userId: string, characterId: string) {
  const result = await client.query('SELECT memory_enabled FROM characters WHERE id=$1 AND user_id=$2', [characterId, userId]);
  return result.rows[0]?.memory_enabled === true;
}

/** Best-effort preflight only: the lease may still change after this query. */
export async function isClaimActive(client: QueueClient, input: { jobId: string; userId: string; ordinal: number; claimId: string }) {
  const result = await client.query(`SELECT 1 FROM collaboration_turns t
    JOIN collaboration_jobs j ON j.id=t.job_id JOIN brainstorm_rooms r ON r.id=j.room_id
    WHERE t.job_id=$1 AND t.ordinal=$2 AND t.claim_id=$3 AND t.status='running'
      AND t.lease_until > clock_timestamp() AND j.status='active' AND r.user_id=$4`,
    [input.jobId, input.ordinal, input.claimId, input.userId]);
  return result.rows.length > 0;
}

/** Caller holds the job lock; validates and returns replies from one statement snapshot. */
async function readValidatedReplies(client: QueueClient, jobId: string, roomId: string, beforeOrdinal: number | null, includeNames = false) {
  // Fetch validation inputs and replies in one statement/snapshot. An inner
  // join would silently drop a succeeded turn whose message/link was lost.
  const replies = await client.query(`SELECT t.ordinal, t.character_id AS expected_character_id, t.bubble_count, t.bubble_hash,
      l.bubble_index, m.id, m.room_id, m.role, m.character_id, m.content, m.emotion, m.created_at
      ${includeNames ? ', c.name AS character_name' : ''}
    FROM collaboration_turns t
    LEFT JOIN collaboration_turn_messages l ON l.job_id=t.job_id AND l.ordinal=t.ordinal
    LEFT JOIN brainstorm_messages m ON m.id=l.message_id
    ${includeNames ? 'LEFT JOIN characters c ON c.id=m.character_id' : ''}
    WHERE t.job_id=$1 AND ($2::integer IS NULL OR t.ordinal<$2) AND t.status='succeeded'
    ORDER BY t.ordinal,l.bubble_index`, [jobId, beforeOrdinal]);
  let previousOrdinal = -1;
  let expectedBubbleIndex = 0;
  let expectedCount = 0;
  let expectedHash: string | null = null;
  let group: { id: string; content: string; emotion: string | null }[] = [];
  const validateGroup = () => {
    if (previousOrdinal !== -1 && (expectedBubbleIndex !== expectedCount || replyHash(group) !== expectedHash)) throw new QueueContextIntegrityError();
  };
  for (const reply of replies.rows) {
    if (reply.ordinal !== previousOrdinal) {
      validateGroup();
      previousOrdinal = reply.ordinal;
      group = [];
      expectedHash = reply.bubble_hash;
      expectedBubbleIndex = 0;
      expectedCount = reply.bubble_count;
      if (!Number.isSafeInteger(expectedCount) || expectedCount < 1) throw new QueueContextIntegrityError();
    }
    if (reply.bubble_hash !== expectedHash || reply.bubble_count !== expectedCount || reply.bubble_index !== expectedBubbleIndex++ || !reply.id || reply.room_id !== roomId ||
        reply.role !== "assistant" || reply.character_id !== reply.expected_character_id ||
        typeof reply.content !== "string" || !reply.content.trim()) throw new QueueContextIntegrityError();
    group.push({ id: reply.id, content: reply.content, emotion: reply.emotion });
  }
  validateGroup();
  return replies.rows;
}

/**
 * Load a claimed turn's source and ordered context. This is a preparation
 * primitive, not an API: callers still validate the room, member and media.
 * Prior room history IDs and a digest are captured at creation, so messages
 * arriving later cannot silently enter a resumed turn's prompt.
 */
export async function readClaimContext(client: QueueClient, input: {
  jobId: string; userId: string; ordinal: number; claimId: string;
}) {
  return inTransaction(client, async () => {
    const job = await lockJob(client, input.jobId, input.userId);
    const claimed = await client.query(`SELECT t.character_id, j.user_message_id
      FROM collaboration_turns t JOIN collaboration_jobs j ON j.id=t.job_id
      WHERE t.job_id=$1 AND t.ordinal=$2 AND t.claim_id=$3 AND t.status='running'
        AND t.lease_until > clock_timestamp() AND j.status='active'`,
      [input.jobId, input.ordinal, input.claimId]);
    if (!claimed.rows.length) return null;
    await requireTurnSequence(client, input.jobId, job.expected_turn_count, job.expected_turn_hash);
    const source = await requireQueueSource(client, job);
    const prior = await readQueueHistory(client, job);
    const replies = await readValidatedReplies(client, input.jobId, job.room_id, input.ordinal);
    const count = await client.query("SELECT count(*)::int AS total FROM collaboration_turns WHERE job_id=$1", [input.jobId]);
    return { roomId: job.room_id, characterId: claimed.rows[0].character_id as string,
      total: count.rows[0].total as number, source, prior, replies };
  });
}

/** Read only the owner's queue metadata. Expired leases become uncertain, never claimed. */
export async function readQueueStatus(client: QueueClient, jobId: string, userId: string) {
  return inTransaction(client, async () => {
    const job = await lockJob(client, jobId, userId);
    await client.query(`UPDATE collaboration_turns SET status='uncertain', claim_id=NULL, lease_until=NULL, uncertainty_reason='unresolved',
      uncertainty_version=uncertainty_version+1 WHERE job_id=$1 AND status='running' AND lease_until <= clock_timestamp()`, [jobId]);
    const turns = await client.query(`SELECT ordinal,character_id,status,failure_reason,uncertainty_reason,uncertainty_version
      FROM collaboration_turns WHERE job_id=$1 ORDER BY ordinal`, [jobId]);
    // Advisory snapshot for the owner, not an authorization or repair. The
    // finalizer independently validates again in its own transaction.
    // Active jobs only report a negative verdict for known context problems;
    // null does not guarantee content integrity or protect against future writes.
    let contextIntegrity: "consistent" | "inconsistent" | null = null;
    if (job.status === "active") {
      try {
        if (!validTurnSequence(turns.rows as { ordinal: number; character_id: string }[], job.expected_turn_count, job.expected_turn_hash)) throw new QueueContextIntegrityError();
        await requireQueueSource(client, job);
        await readQueueHistory(client, job);
        await readValidatedReplies(client, jobId, job.room_id, null);
      } catch (error) { if (error instanceof QueueContextIntegrityError) contextIntegrity = "inconsistent"; else throw error; }
    }
    if (job.status === "completed" && !job.continuity_finalized_at) {
      try {
        if (!validTurnSequence(turns.rows as { ordinal: number; character_id: string }[], job.expected_turn_count, job.expected_turn_hash) ||
            turns.rows.some((turn) => !["succeeded", "failed", "skipped"].includes(turn.status))) throw new QueueContextIntegrityError();
        await requireQueueSource(client, job);
        await readQueueHistory(client, job);
        await readValidatedReplies(client, jobId, job.room_id, null);
        contextIntegrity = "consistent";
      }
      catch (error) { if (error instanceof QueueContextIntegrityError) contextIntegrity = "inconsistent"; else throw error; }
    }
    return {
      jobId: job.id, roomId: job.room_id, userMessageId: job.user_message_id,
      status: job.status as "active" | "completed", continuityFinalized: Boolean(job.continuity_finalized_at), contextIntegrity,
      turns: turns.rows.map((row) => ({ ordinal: row.ordinal as number, characterId: row.character_id as string,
        status: row.status as string, failureReason: row.failure_reason as QueueFailureReason | null,
        uncertaintyReason: row.uncertainty_reason as "unresolved" | "context_invalid" | null, uncertaintyVersion: row.uncertainty_version as number })),
    };
  });
}

/** Find the current active job without starting or claiming a provider call. */
export async function findActiveQueue(client: QueueClient, roomId: string, userId: string) {
  const result = await client.query(`SELECT j.id FROM collaboration_jobs j JOIN brainstorm_rooms r ON r.id=j.room_id
    WHERE r.id=$1 AND r.user_id=$2 AND (j.status='active' OR j.continuity_finalized_at IS NULL)`, [roomId, userId]);
  return result.rows.length ? result.rows[0].id as string : null;
}

/** Commit continuity and its finalization marker atomically, only after all turns end. */
export async function finalizeQueueContinuity(client: QueueClient, jobId: string, userId: string) {
  return inTransaction(client, async () => {
    const job = await lockJob(client, jobId, userId);
    if (job.status !== "completed") return { kind: "pending" as const };
    if (job.continuity_finalized_at) return { kind: "already_finalized" as const };
    await requireTurnSequence(client, jobId, job.expected_turn_count, job.expected_turn_hash);
    await requireQueueSource(client, job);
    await readQueueHistory(client, job);
    // The job marker alone is not proof that every selected turn finished.
    // All cooperating queue writers hold the job lock before changing turns.
    const unfinished = await client.query(`SELECT 1 FROM collaboration_turns
      WHERE job_id=$1 AND status NOT IN ('succeeded','failed','skipped') LIMIT 1`, [jobId]);
    if (unfinished.rows.length) throw new QueueContextIntegrityError();
    const rows = await client.query(`SELECT r.mode,r.scene_canonical,r.title,m.id,m.content,m.image_url,
      m.attachment_name,m.attachment_text,m.created_at FROM collaboration_jobs j
      JOIN brainstorm_rooms r ON r.id=j.room_id JOIN brainstorm_messages m ON m.id=j.user_message_id
      WHERE j.id=$1 AND r.user_id=$2 AND m.room_id=r.id AND m.role='user'`, [jobId, userId]);
    if (!rows.rows.length) throw new QueueContextIntegrityError();
    const source = rows.rows[0];
    if (typeof source.content !== "string" || sourceHash({ ...source, room_id: job.room_id }) !== job.expected_source_hash) throw new QueueContextIntegrityError();
    if (source.mode !== "scene" && source.mode !== "brainstorm") throw new Error("Invalid room mode");
    // Lock current toggle rows while deciding and writing. Snapshot participants
    // at creation, so newly added members do not receive this room memory.
    const participants = await client.query(`SELECT c.id,c.name,c.memory_enabled FROM collaboration_job_participants p
      JOIN characters c ON c.id=p.character_id WHERE p.job_id=$1 AND c.user_id=$2 ORDER BY c.id FOR SHARE OF c`, [jobId, userId]);
    const replies = await readValidatedReplies(client, jobId, job.room_id, null, true);
    const enabled = participants.rows.filter((row) => row.memory_enabled === true);
    if (enabled.length && replies.length) {
      const text = queuedUserPrompt({ content: source.content, imageUrl: source.image_url, attachmentName: source.attachment_name, attachmentText: source.attachment_text });
      const summary = buildRoomContinuitySummary(text, Boolean(source.image_url), replies.map((row) => ({
        characterId: row.character_id, characterName: row.character_name, content: row.content,
      })));
      const status = source.mode === "brainstorm" ? "planning" : source.scene_canonical ? "canon" : "practice";
      for (const participant of enabled) {
        await client.query(`INSERT INTO character_continuity_memories
          (id,user_id,character_id,source_room_id,source_message_id,source_mode,continuity_status,title,summary,occurred_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
          ON CONFLICT(character_id,source_message_id) DO NOTHING`,
          [randomUUID(), userId, participant.id, job.room_id, source.id, source.mode, status, source.title.trim().slice(0, 120), summary, source.created_at]);
      }
    }
    await client.query("UPDATE brainstorm_rooms SET updated_at=clock_timestamp() WHERE id=$1 AND user_id=$2", [job.room_id, userId]);
    await client.query("UPDATE collaboration_jobs SET continuity_finalized_at=clock_timestamp() WHERE id=$1", [jobId]);
    return { kind: "finalized" as const };
  });
}
