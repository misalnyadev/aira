import { ProviderPreflightError } from "./ai/providerPreflight";
import { buildBrainstormAnchor } from "./brainstormEngine";
import { extractCallReplyEmotion } from "./callEmotion";
import { collaborationTranscript } from "./collaborationTranscript";
import { hasOtherSpeakerLabel, retryMismatchedReply, stripModeratorNotes, stripOwnSpeakerPrefixes } from "./collaborationReplySafety";
import type { Character, buildMemoryExtrasForTurn, generateBubbles, pickProviderCandidates } from "./chatEngine";
import type { buildTeamMemoryContext } from "./teamMemory";
import type { ChatTurn } from "./ai/types";

type GeneratorInput = Parameters<typeof generateBubbles>[0];
type Dependencies = {
  pickProviderCandidates: typeof pickProviderCandidates;
  buildMemoryExtrasForTurn: typeof buildMemoryExtrasForTurn;
  buildTeamMemoryContext: typeof buildTeamMemoryContext;
  generateBubbles: typeof generateBubbles;
};
type TurnInput = {
  userId: string;
  roomId: string;
  character: Character;
  members: Character[];
  mode: "scene" | "brainstorm";
  sceneCanonical: boolean;
  index: number;
  total: number;
  promptText: string;
  image: GeneratorInput["image"];
  history: ChatTurn[];
  profile: GeneratorInput["userProfile"];
  autoFallback: boolean;
  stopOnAmbiguousError?: boolean;
  setStage: (stage: "provider-selection" | "context" | "generation" | "save") => void;
};

/** Generate and clean exactly one turn; callers own persistence and error reporting. */
export async function generateCollaborationTurn(input: TurnInput, deps: Dependencies) {
  const { character, members, userId, roomId, mode, index, total, promptText } = input;
  input.setStage("provider-selection");
  const candidates = await deps.pickProviderCandidates(userId, character.providerId, input.autoFallback);
  if (!candidates.length) return { kind: "no_provider" as const };
  input.setStage("context");
  const memberInfos = members.map((c) => ({ name: c.name, gender: c.gender, personality: c.personality, shortBio: c.shortBio }));
  const anchor = buildBrainstormAnchor(memberInfos, character.name, mode);
  const turnHint = `Giliranmu ke-${index + 1} dari ${total} karakter di ruangan ini.`;
  let memoryExtras = undefined;
  if (character.memoryEnabled) {
    try {
      memoryExtras = await deps.buildMemoryExtrasForTurn({ character, userId, chronologicalHistory: [], continuityRoomId: roomId, userText: promptText, now: new Date() });
    } catch (error) {
      if (error instanceof ProviderPreflightError) throw error;
      /* Preserve current best-effort behavior for other errors. */
    }
  }
  const teamContext = await deps.buildTeamMemoryContext({ ownerUserId: userId, currentCharacterId: character.id }).catch(() => "");
  const extras = {
    ...memoryExtras,
    interactionMode: mode,
    sceneCanonical: mode === "scene" && input.sceneCanonical,
    ...(teamContext ? { teamContext } : {}),
    sceneAnchor: [memoryExtras?.sceneAnchor, anchor, turnHint].filter(Boolean).join("\\n\\n"),
  };
  input.setStage("generation");
  let attempts = 0;
  const checked = await retryMismatchedReply(() => {
    attempts++;
    return deps.generateBubbles({
      userId, character, candidates, userText: promptText, image: input.image,
      stopOnAmbiguousError: input.stopOnAmbiguousError,
      history: collaborationTranscript(input.history), userProfile: input.profile,
      memoryExtras: attempts === 1 ? extras : {
        ...extras,
        sceneAnchor: `${extras.sceneAnchor}\\nJawaban sebelumnya mengandung label dialog peserta lain. Jawab ulang hanya sebagai dirimu, tanpa label atau dialog peserta lain.`,
      },
    });
  }, (reply) => reply.bubbles.some((bubble) => hasOtherSpeakerLabel(bubble, character.id, members)));
  if (!checked.ok) return { kind: "identity_mismatch" as const };
  input.setStage("save");
  const bubbles = checked.value.bubbles.map((raw) => {
    const parsed = extractCallReplyEmotion(raw);
    const content = stripModeratorNotes(stripOwnSpeakerPrefixes((parsed.cleanText || raw).trim(), character.name));
    return content ? { content, emotion: (parsed.emotion as string) || null } : null;
  }).filter((item): item is { content: string; emotion: string | null } => item !== null);
  if (!bubbles.length) return { kind: "empty_reply" as const };
  return { kind: "success" as const, bubbles, result: checked.value, retried: checked.retried };
}
