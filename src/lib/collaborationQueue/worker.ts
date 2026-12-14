import { ProviderPreflightError } from "../ai/providerPreflight";
import { queuedUserPrompt } from "./userPrompt";
import { QueueContextIntegrityError, claimNextTurn, finishTurn, healClaimedProviderModel, isCharacterMemoryEnabled, markTurnUncertain, promoteClaimedProviderKey, readClaimContext, type QueueClient } from "./store";
import { generateCollaborationTurn } from "../collaborationTurn";
import { isAmbiguousGenerationFailure, safeFailureCategory } from "../collaborationReplySafety";
import type { Character } from "../chatEngine";
import type { ChatTurn } from "../ai/types";

type TurnInput = Parameters<typeof generateCollaborationTurn>[0];
type TurnDeps = Parameters<typeof generateCollaborationTurn>[1];
type RoomSettings = {
  members: Character[];
  mode: "scene" | "brainstorm";
  sceneCanonical: boolean;
  profile: TurnInput["profile"];
  autoFallback: boolean;
  /** Optional isolated prototype: revisions captured in the same snapshot as members. */
  memoryRevisions?: Record<string, string | null>;
};
type Dependencies = {
  /** Acquire a dedicated client, await fn and release it, including on failure. */
  withClient<T>(fn: (client: QueueClient) => Promise<T>): Promise<T>;
  /** Must verify ownership and return current room members. Never return a foreign room. */
  loadRoom(userId: string, roomId: string): Promise<RoomSettings | null>;
  /** Must enforce media ownership and return null if the source image is inaccessible. */
  loadImage(imageUrl: string, userId: string): Promise<TurnInput["image"]>;
  /** Optional isolated-local prototype; never supplied by live chat. */
  memoryRevisionGuard?: (userId: string, characterId: string, revision: string) => Promise<boolean>;
  /** Local-only guarded memory loader; null means authorization/revision denied. */
  guardedMemoryReader?: (input: { userId: string; characterId: string; excludeRoomId: string; revision: string }) => Promise<{ memorySummary: string; continuityMemoryBlock: string } | null>;
  turnDeps: TurnDeps;
};

class StaleClaimError extends Error {}
// Preserved through provider adapters, which sanitize other preflight errors.
class ContextPreflightError extends ProviderPreflightError {}

/** One explicit request processes at most one talent; never schedules a retry. */
export async function processQueuedTurn(jobId: string, userId: string, deps: Dependencies, expected: { ordinal: number; uncertaintyVersion: number }) {
  if (!expected || !Number.isSafeInteger(expected.ordinal) || expected.ordinal < 0 || !Number.isSafeInteger(expected.uncertaintyVersion) || expected.uncertaintyVersion < 0) throw new Error("Invalid expected turn");
  const claim = await deps.withClient((client) => claimNextTurn(client, jobId, userId, 120, expected));
  if (claim.kind !== "claimed") return claim;
  const key = { jobId, userId, ordinal: claim.ordinal, claimId: claim.claimId };
  // Before generation has begun, a preparation error cannot have started a
  // provider request from this claim. Still fence the failure write: a newer
  // claim may have taken over, and a DB failure leaves recovery conservative.
  const preparationFailed = async () => {
    const saved = await deps.withClient((client) => finishTurn(client, { ...key, outcome: { kind: "failed", reason: "unknown" } }));
    return { kind: saved ? "failed" as const : "stale" as const, ordinal: claim.ordinal, reason: "unknown" as const };
  };
  let context: Awaited<ReturnType<typeof readClaimContext>>;
  try { context = await deps.withClient((client) => readClaimContext(client, key)); }
  catch (error) {
    if (error instanceof QueueContextIntegrityError) {
      const saved = await deps.withClient((client) => markTurnUncertain(client, { ...key, reason: "context_invalid" }));
      return { kind: saved ? "uncertain" as const : "stale" as const, ordinal: claim.ordinal };
    }
    return preparationFailed();
  }
  if (!context || context.characterId !== claim.characterId) return { kind: "stale" as const, ordinal: claim.ordinal };

  // These potentially slow operations run outside the claim/read transactions.
  let room: RoomSettings | null;
  try { room = await deps.loadRoom(userId, context.roomId); }
  catch { return preparationFailed(); }
  const character = room?.members.find((member) => member.id === claim.characterId);
  if (!room || !character) {
    const saved = await deps.withClient((client) => finishTurn(client, { ...key, outcome: { kind: "failed", reason: "member_unavailable" } }));
    return { kind: saved ? "failed" as const : "stale" as const, ordinal: claim.ordinal, reason: "member_unavailable" as const };
  }
  const source = context.source;
  let image: TurnInput["image"] = null;
  try { if (source.image_url) image = await deps.loadImage(source.image_url, userId); }
  catch { return preparationFailed(); }
  if (source.image_url && !image) {
    const saved = await deps.withClient((client) => finishTurn(client, { ...key, outcome: { kind: "failed", reason: "image_unavailable" } }));
    return { kind: saved ? "failed" as const : "stale" as const, ordinal: claim.ordinal, reason: "image_unavailable" as const };
  }
  // Keep the formatting used by the existing chat route until both paths can
  // be tested together with real attachments and providers.
  const promptText = queuedUserPrompt({ content: source.content, imageUrl: source.image_url,
    attachmentName: source.attachment_name, attachmentText: source.attachment_text });
  const memberName = (id: string | null) => room.members.find((member) => member.id === id)?.name ?? "Karakter";
  const history: ChatTurn[] = context.prior.map((message) => {
    if (message.role === "user") {
      const text = message.content || (message.image_url && !message.attachment_text ? "(mengirim gambar tanpa teks)" : "");
      const file = message.attachment_text ? `Isi file "${message.attachment_name || "lampiran"}":\n<isi-file>\n${message.attachment_text}\n</isi-file>` : "";
      return { role: "user" as const, content: [text, file].filter(Boolean).join("\n\n") };
    }
    return { role: "assistant" as const, content: `[${memberName(message.character_id)}]: ${message.content}` };
  });
  if (context.replies.length) {
    history.push({ role: "user", content: promptText });
    for (const reply of context.replies) history.push({ role: "assistant", content: `[${memberName(reply.character_id)}]: ${reply.content}` });
  }
  // The room is a snapshot. If memory was enabled there, recheck before
  // reading personal memory and before every generator/provider request.
  // A check is not atomic with the subsequent read or network send.
  const memoryStillEnabled = async () => {
    if (!await deps.withClient((client) => isCharacterMemoryEnabled(client, userId, character.id))) return false;
    if (!deps.memoryRevisionGuard) return true;
    const revision = room.memoryRevisions?.[character.id];
    // An opted-in but incomplete snapshot must not fall back to a boolean check.
    if (typeof revision !== "string") return false;
    return deps.memoryRevisionGuard(userId, character.id, revision);
  };
  const preflight = async () => {
    try {
      const current = await deps.withClient((client) => readClaimContext(client, key));
      if (!current || current.characterId !== claim.characterId) return false;
    } catch (error) {
      if (error instanceof QueueContextIntegrityError) throw new ContextPreflightError(false);
      throw error;
    }
    if (character.memoryEnabled && !await memoryStillEnabled()) throw new ProviderPreflightError(false);
    return true;
  };
  const stage: { current: "provider-selection" | "context" | "generation" | "save" } = { current: "provider-selection" };
  let turn: Awaited<ReturnType<typeof generateCollaborationTurn>>;
  try {
    turn = await generateCollaborationTurn({ userId, roomId: context.roomId, character, members: room.members,
      mode: room.mode, sceneCanonical: room.sceneCanonical, index: claim.ordinal, total: context.total,
      promptText, image, history, profile: room.profile, autoFallback: room.autoFallback, stopOnAmbiguousError: true,
      setStage: (next) => { stage.current = next; } }, {
        ...deps.turnDeps,
        // Founder chose to omit the separate Team 1 memory block from queued
        // turns until sharing rules are explicit. Room participants still form
        // the collaboration anchor; ordinary chat paths remain unchanged.
        buildTeamMemoryContext: async () => "",
        buildMemoryExtrasForTurn: async (args) => {
          if (!await memoryStillEnabled()) {
            if (deps.guardedMemoryReader) throw new ProviderPreflightError(false);
            return undefined;
          }
          if (!deps.guardedMemoryReader) return deps.turnDeps.buildMemoryExtrasForTurn(args);
          const revision = room.memoryRevisions?.[character.id];
          if (!deps.memoryRevisionGuard || typeof revision !== "string") throw new ProviderPreflightError(false);
          let snapshot;
          try { snapshot = await deps.guardedMemoryReader({ userId, characterId: character.id, excludeRoomId: context.roomId, revision }); }
          catch { throw new ProviderPreflightError(false); }
          if (!snapshot) throw new ProviderPreflightError(false);
          return deps.turnDeps.buildMemoryExtrasForTurn({ ...args, personalMemorySnapshot: snapshot });
        },
        generateBubbles: async (input) => {
          // Preflight each identity attempt; this is not atomic with the provider call.
          if (!await preflight()) throw new StaleClaimError();
          return deps.turnDeps.generateBubbles({ ...input,
            beforeProviderRequest: preflight,
            promoteProviderKey: (promotion) => deps.withClient((client) => promoteClaimedProviderKey(client, { ...key, ...promotion })),
            healProviderModel: ({ candidate, character, deadModel, replacement }) => deps.withClient((client) => healClaimedProviderModel(client, {
              ...key, providerId: candidate.id, providerType: candidate.type, providerBaseUrl: candidate.baseUrl,
              providerKey: candidate.apiKey, providerBackups: candidate.backupKeys, providerModel: candidate.model,
              characterId: character.id, characterProviderId: character.providerId, characterModel: character.model,
              deadModel, replacement,
            })),
          });
        },
      });
  } catch (error) {
    if (error instanceof StaleClaimError || (error instanceof ProviderPreflightError && error.claimLost)) return { kind: "stale" as const, ordinal: claim.ordinal };
    if (error instanceof ContextPreflightError) {
      const saved = await deps.withClient((client) => markTurnUncertain(client, { ...key, reason: "context_invalid" }));
      return { kind: saved ? "uncertain" as const : "stale" as const, ordinal: claim.ordinal };
    }
    if (error instanceof ProviderPreflightError) {
      const saved = await deps.withClient((client) => markTurnUncertain(client, key));
      return { kind: saved ? "uncertain" as const : "stale" as const, ordinal: claim.ordinal };
    }
    const category = stage.current === "generation" ? safeFailureCategory(error) : "unknown";
    // A timeout, connection/server failure, empty response or unknown error
    // cannot establish whether the paid call produced a result. Pause instead
    // of presenting it as a definite failure or advancing automatically.
    if (stage.current === "generation" && isAmbiguousGenerationFailure(error)) {
      const saved = await deps.withClient((client) => markTurnUncertain(client, key));
      return { kind: saved ? "uncertain" as const : "stale" as const, ordinal: claim.ordinal };
    }
    const saved = await deps.withClient((client) => finishTurn(client, { ...key, outcome: { kind: "failed", reason: category } }));
    return { kind: saved ? "failed" as const : "stale" as const, ordinal: claim.ordinal, reason: category };
  }
  const outcome = turn.kind === "success" ? { kind: "success" as const, bubbles: turn.bubbles } : { kind: "failed" as const, reason: turn.kind };
  // If persistence throws or the request is killed, leave the claim for lease
  // recovery. Never automatically call the provider again.
  let saved: boolean;
  try { saved = await deps.withClient((client) => finishTurn(client, { ...key, outcome })); }
  catch (error) {
    if (!(error instanceof QueueContextIntegrityError)) throw error;
    // The provider may already have run; never retry it automatically. The
    // second transaction fences this transition if the lease was lost meanwhile.
    const paused = await deps.withClient((client) => markTurnUncertain(client, { ...key, reason: "context_invalid" }));
    return { kind: paused ? "uncertain" as const : "stale" as const, ordinal: claim.ordinal };
  }
  if (!saved) return { kind: "stale" as const, ordinal: claim.ordinal };
  return turn.kind === "success"
    ? { kind: "succeeded" as const, ordinal: claim.ordinal }
    : { kind: "failed" as const, ordinal: claim.ordinal, reason: turn.kind };
}
