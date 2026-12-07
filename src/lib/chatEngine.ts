import { splitCollaborationReply } from "@/lib/collaborationRoom";
import { ProviderPreflightError } from "@/lib/ai/providerPreflight";
import { isAmbiguousGenerationFailure, wrapAmbiguousGenerationFailure, wrapDiagnosticFailure } from "@/lib/collaborationReplySafety";
import { and, asc, desc, eq, gt, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { apiProviders, characters, contactMessages, messages, users, type ProviderType } from "@/db/schema";
import {
  AiProviderError,
  BUBBLE_DELIMITER,
  buildStoryTalentSystemPrompt,
  buildSystemPrompt,
  generateCharacterReply,
  isKeyRotatableError,
  isProviderFallbackError,
  splitIntoBubbles,
  toUserFacingError,
  type ChatTurn,
  type MemoryPromptContext,
} from "@/lib/ai";
import {
  IMMERSION_REMINDER,
  SAFE_FALLBACK_REPLY,
  findMetaBreak,
  stripMetaSentences,
} from "@/lib/ai/immersion";
import { listProviderModels, pickBestAvailableModel } from "@/lib/ai/models";
import {
  buildMemorySummarizerPrompt,
  describeTimeAwareness,
  extractArchiveRecallPlan,
  pickRelevantArchivedSnippets,
  sanitizeMemorySummary,
} from "@/lib/characterMemory";
import {
  hasCallExpressionAssets,
  isUsingCallClipsInMeetup,
  parseCharacterMedia,
} from "@/lib/characterMedia";
import { getDailyPresenceForPrompt } from "@/lib/dailyPresence";
import { normalizeGender } from "@/lib/gender";
import { buildContinuityMemoryBlock } from "@/lib/continuityMemory";
import { AUTO_MEMORY_BATCH_MIN } from "@/lib/limits";
import {
  buildKeyAttempts,
  orderProviderCandidates,
  parseBackupKeys,
  promoteKeyAtIndex,
  resolveCandidateModel,
} from "@/lib/providerPool";
import type { UserProfile } from "@/lib/userProfile";
import { buildSceneContinuityAnchor } from "@/lib/sceneTracker";
import { extractWebBrowsePlan, gatherWebContext } from "@/lib/webBrowse";
import {
  buildCharacterProfessionPrompt,
  buildCharacterStarterPrompt,
  parseCharacterProfessionSuggestion,
  parseCharacterStarterDraft,
  type CharacterStarterDraft,
  type CharacterStarterInput,
} from "@/lib/characterStarter";

/**
 * Mesin balasan bersama.
 *
 * Dipakai dua route: kirim pesan (`/api/chat`) dan ulangi balasan
 * (`/api/characters/[id]/regenerate`). Keduanya otomatis mendapat:
 * 1) penjaga peran (immersion),
 * 2) rotasi key cadangan saat key utama kena limit (429/401/5xx),
 * 3) promosi key yang sehat menjadi key utama di database,
 * 4) auto-fallback ke provider cadangan bila semua key di provider utama gagal, dan
 * 5) kesadaran waktu WIB + Buku Ingatan Jangka Panjang + pencarian arsip ber-tanggal.
 */

export type Character = typeof characters.$inferSelect;
export type Provider = typeof apiProviders.$inferSelect;
type CharacterModelContext = Pick<Character, "id" | "userId" | "providerId" | "model">;
export type ProfileStoryCharacter = Pick<
  Character,
  "id" | "userId" | "name" | "gender" | "age" | "origin" | "profession" | "shortBio" | "personality" | "bible" | "skillPortfolio" | "providerId" | "model"
>;

export const NO_PROVIDER_ERROR =
  "Belum ada API key yang dikonfigurasi. Buka Pengaturan (⚙️) untuk menambahkan API key Gemini, Groq, OpenRouter, atau custom.";

/** Sisakan ruang dari batas 60 detik Vercel agar balasan sempat disimpan ke database. */
const TIME_BUDGET_MS = 48_000;

/** Sisakan ekor obrolan terbaru agar rangkuman otomatis hanya mengarsipkan pesan yang mulai bergeser lama. */
const ACTIVE_TAIL_KEEP = 40;

/**
 * Ambil daftar kandidat provider milik pengguna ini (karakter → default → urutan dibuat).
 * API key milik akun lain tidak pernah ikut terbaca.
 */
export async function pickProviderCandidates(
  userId: string,
  characterProviderId: string | null,
  autoFallback: boolean
): Promise<Provider[]> {
  const rows = await db
    .select()
    .from(apiProviders)
    .where(eq(apiProviders.userId, userId))
    .orderBy(apiProviders.createdAt);

  return orderProviderCandidates(rows, characterProviderId, autoFallback);
}

/** Profil lawan bicara sekaligus setelan auto-fallback akun. */
export async function loadUserChatSettings(userId: string): Promise<{
  profile: UserProfile | null;
  autoFallback: boolean;
}> {
  const [row] = await db
    .select({
      displayName: users.displayName,
      nickname: users.nickname,
      gender: users.gender,
      age: users.age,
      occupation: users.occupation,
      about: users.about,
      autoFallback: users.autoFallback,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!row) return { profile: null, autoFallback: true };

  return {
    profile: {
      displayName: row.displayName,
      nickname: row.nickname,
      gender: normalizeGender(row.gender) ?? "",
      age: row.age,
      occupation: row.occupation,
      about: row.about,
    },
    autoFallback: row.autoFallback,
  };
}

export { toChatTurns } from "@/lib/messageRules";

/**
 * Susun konteks Kesadaran Waktu WIB + Buku Ingatan + Arsip Terkait bila
 * fitur ingatan panjang dinyalakan pada karakter ini.
 */
export async function buildMemoryExtrasForTurn({
  character,
  userId,
  chronologicalHistory,
  excludeMessageId,
  continuityRoomId,
  userText,
  primaryProviderType,
  now = new Date(),
  personalMemorySnapshot,
}: {
  character: Character;
  /** Authenticated requester; continuity remains private to the owning account. */
  userId: string;
  chronologicalHistory: (typeof messages.$inferSelect)[];
  excludeMessageId?: string;
  /** Exclude the current shared room; its transcript is already in the turn history. */
  continuityRoomId?: string;
  userText: string;
  primaryProviderType?: string;
  now?: Date;
  /** Optional local queue snapshot; ordinary callers retain existing reads. */
  personalMemorySnapshot?: { memorySummary: string; continuityMemoryBlock: string };
}): Promise<MemoryPromptContext | undefined> {
  // The local guarded snapshot covers summary and continuity, not archive reads.
  // Fail closed if a future caller supplies history rather than silently querying
  // the unguarded personal archive using an otherwise guarded snapshot.
  if (personalMemorySnapshot && chronologicalHistory.length > 0) throw new ProviderPreflightError(false);
  if (!character.memoryEnabled && !character.browsingEnabled) return undefined;

  let timeAwareness: string | undefined;
  let memorySummary: string | undefined;
  let continuityMemoryBlock: string | undefined;
  let recalledArchive = "";

  if (character.memoryEnabled) {
    if (character.userId === userId) {
      continuityMemoryBlock = personalMemorySnapshot ? personalMemorySnapshot.continuityMemoryBlock : await buildContinuityMemoryBlock({
        userId,
        characterId: character.id,
        excludeRoomId: continuityRoomId,
      });
    }
    const priorRows = chronologicalHistory.filter((m) => m.id !== excludeMessageId);
    const lastPrior = priorRows[priorRows.length - 1] ?? null;
    timeAwareness = describeTimeAwareness(now, lastPrior?.createdAt ?? null);
    memorySummary = personalMemorySnapshot ? personalMemorySnapshot.memorySummary : character.memorySummary || "";

    const oldestInWindow = priorRows[0] ?? null;
    const plan = extractArchiveRecallPlan(userText, now);

    if (plan.shouldSearch && oldestInWindow) {
      const olderDesc = await db
        .select({
          id: messages.id,
          role: messages.role,
          content: messages.content,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .where(
          and(
            eq(messages.characterId, character.id),
            lt(messages.createdAt, oldestInWindow.createdAt)
          )
        )
        .orderBy(desc(messages.createdAt))
        .limit(360);

      if (olderDesc.length > 0) {
        recalledArchive = pickRelevantArchivedSnippets(
          olderDesc.reverse(),
          plan,
          character.name
        );
      }
    }
  }

  let webContext = "";
  let webSearchActive = false;

  if (character.browsingEnabled) {
    const browsePlan = extractWebBrowsePlan(userText);
    if (browsePlan.urls.length > 0 || browsePlan.shouldSearch) {
      webSearchActive = browsePlan.shouldSearch;
      // Bila provider utama Gemini & user minta cari info umum, Gemini punya Google Search
      // bawaan; pembacaan link URL langsung (`browsePlan.urls`) tetap diambil di server.
      const skipServerSearch = primaryProviderType === "gemini" && browsePlan.shouldSearch;
      webContext = await gatherWebContext(browsePlan, { skipServerSearch }).catch(() => "");
    }
  }

  if (
    !timeAwareness &&
    !memorySummary &&
    !continuityMemoryBlock &&
    !recalledArchive &&
    !webContext &&
    !webSearchActive
  ) {
    return undefined;
  }

  return {
    timeAwareness,
    memorySummary,
    continuityMemoryBlock,
    recalledArchive,
    webContext,
    webSearchActive,
  };
}

async function askWithImmersionGuard({
  providerType,
  apiKey,
  model,
  baseUrl,
  systemPrompt,
  history,
  userText,
  image,
  enableWebSearch,
  collaborationRoom,
  beforeProviderRequest,
}: {
  providerType: ProviderType;
  apiKey: string;
  model: string;
  baseUrl: string | null;
  systemPrompt: string;
  history: ChatTurn[];
  userText: string;
  image: { base64: string; mimeType: string } | null;
  enableWebSearch?: boolean;
  collaborationRoom?: boolean;
  beforeProviderRequest?: () => Promise<boolean>;
}): Promise<string[]> {
  const ask = (extraPrompt = "") =>
    generateCharacterReply(providerType, {
      apiKey,
      model,
      baseUrl,
      systemPrompt: systemPrompt + extraPrompt,
      history,
      userText,
      image,
      enableWebSearch,
      beforeProviderRequest,
    });

  let rawReply = await ask();
  if (findMetaBreak(rawReply)) {
    rawReply = await ask(IMMERSION_REMINDER);
    if (findMetaBreak(rawReply)) {
      const cleaned = stripMetaSentences(rawReply, BUBBLE_DELIMITER);
      rawReply = cleaned || SAFE_FALLBACK_REPLY;
    }
  }

  const bubbles = collaborationRoom ? splitCollaborationReply(rawReply) : splitIntoBubbles(rawReply);
  return bubbles.length ? bubbles : [rawReply.trim() || "..."];
}

export type GenerateBubblesResult = {
  bubbles: string[];
  fallbackUsed: boolean;
  providerLabel: string;
  primaryLabel: string;
  keyRotated: boolean;
};

async function healDeadModelForCandidate({
  userId,
  character,
  candidate,
  deadModel,
  keys,
  healProviderModel,
  beforeProviderRequest,
}: {
  userId: string;
  character: CharacterModelContext;
  candidate: Provider;
  deadModel: string;
  keys: string[];
  beforeProviderRequest?: () => Promise<boolean>;
  healProviderModel?: (input: { candidate: Provider; character: CharacterModelContext; deadModel: string; replacement: string }) => Promise<boolean>;
}): Promise<string | null> {
  try {
    const { models } = await listProviderModels(
      candidate.type as ProviderType,
      keys,
      candidate.baseUrl,
      4_500,
      beforeProviderRequest
    );
    const replacement = pickBestAvailableModel(models, candidate.type as ProviderType, null);
    if (!replacement || replacement === deadModel) return null;

    if (healProviderModel) {
      if (!await healProviderModel({ candidate, character, deadModel, replacement })) return null;
    } else {
      if (candidate.model === deadModel) {
        await db
          .update(apiProviders)
          .set({ model: replacement, updatedAt: new Date() })
          .where(and(eq(apiProviders.id, candidate.id), eq(apiProviders.userId, userId)))
          .catch(() => undefined);
      }
      if (character.model?.trim() === deadModel) {
        await db
          .update(characters)
          .set({ model: null, updatedAt: new Date() })
          .where(and(eq(characters.id, character.id), eq(characters.userId, userId)))
          .catch(() => undefined);
      }
    }

    return replacement;
  } catch (error) {
    if (error instanceof ProviderPreflightError) throw error;
    return null;
  }
}

/**
 * Hasilkan balasan karakter dengan rotasi key cadangan + auto-fallback antar provider
 * + penyembuhan otomatis bila model lama di database sudah dipensiunkan (404).
 */
export async function generateBubbles({
  userId,
  character,
  candidates,
  userText,
  image,
  history,
  userProfile,
  memoryExtras,
  callMode,
  stopOnAmbiguousError = false,
  beforeProviderRequest,
  promoteProviderKey,
  healProviderModel,
}: {
  userId: string;
  character: Character;
  candidates: Provider[];
  userText: string;
  image: { base64: string; mimeType: string } | null;
  history: ChatTurn[];
  userProfile: UserProfile | null;
  memoryExtras?: MemoryPromptContext;
  callMode?: "video" | "audio";
  /** Local queue experiment only; do not rotate or fall back after an ambiguous call. */
  stopOnAmbiguousError?: boolean;
  /** Optional preflight for the local queue, not a provider-side lock. */
  beforeProviderRequest?: () => Promise<boolean>;
  /** Local queue can fence provider-setting updates; absent in live chat. */
  promoteProviderKey?: (input: { providerId: string; expectedKey: string; expectedBackups: string | null; expectedType: string; expectedBaseUrl: string | null; expectedModel: string | null; newKey: string; newBackups: string }) => Promise<boolean>;
  /** Optional queue-only fence for model healing writes. */
  healProviderModel?: (input: { candidate: Provider; character: CharacterModelContext; deadModel: string; replacement: string }) => Promise<boolean>;
}): Promise<GenerateBubblesResult> {
  const sceneAnchor = buildSceneContinuityAnchor(history, userText);
  const interactionMode = callMode
    ? callMode === "video"
      ? "video_call"
      : "audio_call"
    : memoryExtras?.interactionMode ?? "chat";
  const isSharedRoom =
    interactionMode === "meetup" ||
    interactionMode === "brainstorm" ||
    interactionMode === "scene";
  const characterMedia = parseCharacterMedia(character.media);
  const meetupExpressionMode =
    interactionMode === "meetup" &&
    isUsingCallClipsInMeetup(characterMedia) &&
    hasCallExpressionAssets(characterMedia);
  const dailyPresence = isSharedRoom
    ? ""
    : getDailyPresenceForPrompt(
        {
          id: character.id,
          name: character.name,
          shortBio: character.shortBio ?? "",
          personality: character.personality ?? "",
          bible: character.bible ?? "",
        },
        new Date()
      );
  // Panduan AK Talent hanya ada bila karakter ini tertaut; kegagalan membacanya tidak boleh mengganggu chat.
  let akTalentGuideBlock = "";
  try {
    const g = await db.execute(sql`SELECT ak_guide FROM character_links WHERE character_id = ${character.id} AND status = 'active' AND ak_guide IS NOT NULL LIMIT 1`);
    akTalentGuideBlock = String((g.rows[0] as { ak_guide?: string } | undefined)?.ak_guide ?? "");
  } catch {
    akTalentGuideBlock = "";
  }
  const mergedExtras: MemoryPromptContext | undefined =
    memoryExtras || sceneAnchor || callMode || interactionMode || meetupExpressionMode || dailyPresence || akTalentGuideBlock
      ? {
          ...memoryExtras,
          ...(sceneAnchor ? { sceneAnchor } : {}),
          ...(callMode ? { callMode } : {}),
          ...(character.userId === userId && character.ownerRelationship.trim()
            ? { ownerRelationship: character.ownerRelationship.trim() }
            : {}),
          interactionMode,
          ...(meetupExpressionMode ? { meetupExpressionMode: true } : {}),
          dailyPresence,
          ...(akTalentGuideBlock ? { akTalentGuideBlock } : {}),
        }
      : undefined;

  const systemPrompt = buildSystemPrompt(character, userProfile, mergedExtras);
  const primaryLabel = candidates[0]?.label ?? "";
  const startedAt = Date.now();
  let lastError: unknown = null;

  for (let pIdx = 0; pIdx < candidates.length; pIdx++) {
    const candidate = candidates[pIdx];
    let activeModel = resolveCandidateModel(character, candidate, pIdx === 0, Boolean(image));
    let promotionExpectedModel = candidate.model;
    const backups = parseBackupKeys(candidate.backupKeys, candidate.apiKey);
    const attempts = buildKeyAttempts(candidate.type, candidate.apiKey, backups);

    if (!attempts.length) {
      lastError = new AiProviderError(
        `API key untuk ${candidate.label} belum diisi. Buka Pengaturan untuk menambahkannya.`,
        { status: 401, retryable: true }
      );
      continue;
    }

    let providerLastErr: unknown = null;
    let triedModelHeal = false;

    for (let kIdx = 0; kIdx < attempts.length; kIdx++) {
      try {
        const bubbles = await askWithImmersionGuard({
          providerType: candidate.type as ProviderType,
          apiKey: attempts[kIdx],
          model: activeModel,
          baseUrl: candidate.baseUrl,
          systemPrompt,
          history,
          userText,
          image,
          enableWebSearch: Boolean(memoryExtras?.webSearchActive),
          collaborationRoom: interactionMode === "brainstorm" || interactionMode === "scene",
          beforeProviderRequest,
        });

        const promoted = promoteKeyAtIndex(candidate.apiKey, backups, kIdx);
        if (promoted) {
          if (promoteProviderKey) {
            await promoteProviderKey({ providerId: candidate.id, expectedKey: candidate.apiKey,
              expectedBackups: candidate.backupKeys, expectedType: candidate.type, expectedBaseUrl: candidate.baseUrl,
              expectedModel: promotionExpectedModel, newKey: promoted.apiKey,
              newBackups: JSON.stringify(promoted.backupKeys) }).catch(() => false);
          } else {
            await db
              .update(apiProviders)
              .set({
                apiKey: promoted.apiKey,
                backupKeys: JSON.stringify(promoted.backupKeys),
                updatedAt: new Date(),
              })
              .where(and(eq(apiProviders.id, candidate.id), eq(apiProviders.userId, userId)))
              .catch(() => undefined);
          }
        }

        const finalBubbles =
          callMode && bubbles.length > 1
            ? [bubbles.map((b) => b.trim()).filter(Boolean).join(" ")]
            : bubbles;

        return {
          bubbles: finalBubbles,
          fallbackUsed: pIdx > 0,
          providerLabel: candidate.label,
          primaryLabel,
          keyRotated: kIdx > 0,
        };
      } catch (err) {
        if (err instanceof ProviderPreflightError) throw err;
        // Preserve the safe diagnostic while stopping before any new key/provider call.
        if (stopOnAmbiguousError && isAmbiguousGenerationFailure(err)) {
          throw wrapAmbiguousGenerationFailure(err);
        }
        if (
          !triedModelHeal &&
          err instanceof AiProviderError &&
          err.status === 404 &&
          Date.now() - startedAt <= TIME_BUDGET_MS
        ) {
          triedModelHeal = true;
          const healed = await healDeadModelForCandidate({
            userId,
            character,
            candidate,
            deadModel: activeModel,
            keys: attempts.slice(kIdx),
            healProviderModel,
            beforeProviderRequest,
          });
          if (healed) {
            if (promotionExpectedModel === activeModel) promotionExpectedModel = healed;
            activeModel = resolveCandidateModel(
              { ...character, model: null },
              { ...candidate, model: healed },
              pIdx === 0,
              Boolean(image)
            );
            kIdx -= 1; // ulangi pada key yang sama dengan model yang baru terdeteksi aktif
            continue;
          }
        }

        providerLastErr = err;
        lastError = err;

        const outOfTime = Date.now() - startedAt > TIME_BUDGET_MS;
        const hasNextKey = kIdx < attempts.length - 1;
        if (outOfTime || !hasNextKey || !isKeyRotatableError(err)) break;
      }
    }

    const outOfTime = Date.now() - startedAt > TIME_BUDGET_MS;
    if (outOfTime || !isProviderFallbackError(providerLastErr)) break;
  }

  throw wrapDiagnosticFailure(toUserFacingError(lastError), lastError);
}

async function runTextWithCandidates({
  userId,
  candidates,
  character,
  systemPrompt,
  userText,
  budgetMs = 15_000,
  fallbackMessage = "Gagal merangkum ingatan.",
}: {
  userId: string;
  candidates: Provider[];
  character: CharacterModelContext;
  systemPrompt: string;
  userText: string;
  budgetMs?: number;
  fallbackMessage?: string;
}): Promise<string> {
  const startedAt = Date.now();
  let lastError: unknown = null;

  for (let pIdx = 0; pIdx < candidates.length; pIdx++) {
    const candidate = candidates[pIdx];
    let activeModel = resolveCandidateModel(character, candidate, pIdx === 0);
    const backups = parseBackupKeys(candidate.backupKeys, candidate.apiKey);
    const attempts = buildKeyAttempts(candidate.type, candidate.apiKey, backups);
    if (!attempts.length) continue;

    let providerErr: unknown = null;
    let triedModelHeal = false;
    for (let kIdx = 0; kIdx < attempts.length; kIdx++) {
      try {
        return await generateCharacterReply(candidate.type as ProviderType, {
          apiKey: attempts[kIdx],
          model: activeModel,
          baseUrl: candidate.baseUrl,
          systemPrompt,
          history: [],
          userText,
          image: null,
        });
      } catch (err) {
        if (
          !triedModelHeal &&
          err instanceof AiProviderError &&
          err.status === 404 &&
          Date.now() - startedAt <= budgetMs
        ) {
          triedModelHeal = true;
          const healed = await healDeadModelForCandidate({
            userId,
            character,
            candidate,
            deadModel: activeModel,
            keys: attempts.slice(kIdx),
          });
          if (healed) {
            activeModel = healed;
            kIdx -= 1;
            continue;
          }
        }
        providerErr = err;
        lastError = err;
        if (Date.now() - startedAt > budgetMs || kIdx >= attempts.length - 1 || !isKeyRotatableError(err)) {
          break;
        }
      }
    }
    if (Date.now() - startedAt > budgetMs || !isProviderFallbackError(providerErr)) {
      break;
    }
  }

  throw new AiProviderError(toUserFacingError(lastError, fallbackMessage));
}

/**
 * Buat satu StoryTalent teks dari profil karakter saja.
 * Riwayat chat, profil pemilik, dan memori karakter sengaja tidak dimuat.
 */
export async function generateProfileStoryPost({
  userId,
  character,
  candidates,
}: {
  userId: string;
  character: ProfileStoryCharacter;
  candidates: Provider[];
}): Promise<string> {
  const systemPrompt = buildStoryTalentSystemPrompt({
    name: character.name,
    gender: character.gender,
    age: character.age,
    origin: character.origin,
    profession: character.profession,
    shortBio: character.shortBio,
    personality: character.personality,
    bible: character.bible,
    skillPortfolio: character.skillPortfolio,
  });
  const raw = await runTextWithCandidates({
    userId,
    candidates,
    character,
    systemPrompt,
    userText:
      "Tulis satu StoryTalent singkat yang cocok untuk dipublikasikan sekarang. Ikuti aturan mode StoryTalent dan profil karaktermu saja.",
    budgetMs: 25_000,
    fallbackMessage: "Gagal membuat Story otomatis untuk karakter ini.",
  });
  const content = splitIntoBubbles(raw)
    .slice(0, 2)
    .map((bubble) => bubble.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 700)
    .trim();

  if (!content) throw new AiProviderError("Model tidak menghasilkan isi Story.");
  return content;
}

/**
 * Buat draf karakter terstruktur memakai API provider milik akun, tanpa memuat chat atau profil pemilik.
 */
export async function generateCharacterStarterDraft({
  userId,
  candidates,
  input,
  existingNames,
}: {
  userId: string;
  candidates: Provider[];
  input: CharacterStarterInput;
  existingNames: string[];
}): Promise<CharacterStarterDraft> {
  const raw = await runTextWithCandidates({
    userId,
    candidates,
    character: {
      id: "00000000-0000-0000-0000-000000000000",
      userId,
      providerId: null,
      model: null,
    },
    systemPrompt: buildCharacterStarterPrompt(input, existingNames),
    userText: "Buat satu draf karakter sesuai data dan aturan system prompt. Keluarkan hanya JSON valid.",
    budgetMs: 25_000,
    fallbackMessage: "Gagal membuat draf karakter. Periksa provider atau coba lagi.",
  });
  const draft = parseCharacterStarterDraft(raw);
  if (!draft) {
    throw new AiProviderError("Model belum menghasilkan format profil yang valid. Coba lagi.", {
      retryable: false,
    });
  }
  return draft;
}

/** Usulkan profesi baru berdasarkan profil karakter tanpa mengubah field lain. */
export async function generateCharacterProfessionSuggestion({
  userId,
  candidates,
  input,
}: {
  userId: string;
  candidates: Provider[];
  input: CharacterStarterInput;
}): Promise<string> {
  const raw = await runTextWithCandidates({
    userId,
    candidates,
    character: {
      id: "00000000-0000-0000-0000-000000000000",
      userId,
      providerId: null,
      model: null,
    },
    systemPrompt: buildCharacterProfessionPrompt(input),
    userText: "Usulkan satu profesi baru yang cocok dan keluarkan hanya frasanya.",
    budgetMs: 25_000,
    fallbackMessage: "Gagal membuat usulan profesi. Coba lagi.",
  });
  const profession = parseCharacterProfessionSuggestion(raw);
  if (!profession) {
    throw new AiProviderError("Model belum menghasilkan usulan profesi yang valid. Coba lagi.", {
      retryable: false,
    });
  }
  if (profession.trim().toLocaleLowerCase("id-ID") === input.profession.trim().toLocaleLowerCase("id-ID")) {
    throw new AiProviderError("AI mengusulkan profesi yang sama. Tambahkan arahan lain lalu coba lagi.", {
      retryable: false,
    });
  }
  return profession;
}

/**
 * Perbarui Buku Ingatan Jangka Panjang karakter:
 * - `forceAll = false` (otomatis seusai chat): hanya jalan bila sudah ada >= 20
 *   gelembung lama di luar ekor 40 pesan aktif yang belum pernah dirangkum.
 * - `forceAll = true` (tombol manual di Profil Karakter): langsung merangkum
 *   percakapan hingga pesan paling akhir saat ini.
 */
export async function refreshCharacterMemory({
  userId,
  character,
  candidates,
  forceAll = false,
}: {
  userId: string;
  character: Character;
  candidates: Provider[];
  forceAll?: boolean;
}): Promise<{
  updated: boolean;
  memorySummary: string;
  memoryUpdatedAt: Date | null;
  summarizedCount: number;
}> {
  if (!forceAll && !character.memoryEnabled) {
    return {
      updated: false,
      memorySummary: character.memorySummary,
      memoryUpdatedAt: character.memoryUpdatedAt,
      summarizedCount: 0,
    };
  }

  const whereClause = character.memoryThroughAt
    ? and(
        eq(messages.characterId, character.id),
        gt(messages.createdAt, character.memoryThroughAt)
      )
    : eq(messages.characterId, character.id);

  let pendingRows = await db
    .select({
      id: messages.id,
      role: messages.role,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(whereClause)
    .orderBy(asc(messages.createdAt))
    .limit(160);

  if (!forceAll) {
    if (pendingRows.length <= ACTIVE_TAIL_KEEP) {
      return {
        updated: false,
        memorySummary: character.memorySummary,
        memoryUpdatedAt: character.memoryUpdatedAt,
        summarizedCount: 0,
      };
    }
    const archivable = pendingRows.slice(0, pendingRows.length - ACTIVE_TAIL_KEEP);
    if (archivable.length < AUTO_MEMORY_BATCH_MIN) {
      return {
        updated: false,
        memorySummary: character.memorySummary,
        memoryUpdatedAt: character.memoryUpdatedAt,
        summarizedCount: 0,
      };
    }
    pendingRows = archivable.slice(0, 80);
  } else {
    // Jika semua pesan sudah pernah dirangkum tapi pengguna meminta segarkan ulang manual,
    // baca kembali hingga 100 pesan terbaru agar rangkuman tetap bisa diperbarui.
    if (pendingRows.length === 0) {
      const latestDesc = await db
        .select({
          id: messages.id,
          role: messages.role,
          content: messages.content,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .where(eq(messages.characterId, character.id))
        .orderBy(desc(messages.createdAt))
        .limit(100);
      pendingRows = latestDesc.reverse();
    } else {
      pendingRows = pendingRows.slice(-100);
    }

    if (pendingRows.length === 0) {
      return {
        updated: false,
        memorySummary: character.memorySummary,
        memoryUpdatedAt: character.memoryUpdatedAt,
        summarizedCount: 0,
      };
    }
  }

  const { systemPrompt, userText } = buildMemorySummarizerPrompt({
    characterName: character.name,
    existingSummary: character.memorySummary,
    messagesToDigest: pendingRows,
  });

  const rawSummary = await runTextWithCandidates({
    userId,
    candidates,
    character,
    systemPrompt,
    userText,
    budgetMs: forceAll ? 35_000 : 12_000,
  });

  const nextSummary = sanitizeMemorySummary(rawSummary);
  if (!nextSummary) {
    return {
      updated: false,
      memorySummary: character.memorySummary,
      memoryUpdatedAt: character.memoryUpdatedAt,
      summarizedCount: 0,
    };
  }

  const lastDigestedAt = pendingRows[pendingRows.length - 1].createdAt;
  const now = new Date();

  await db
    .update(characters)
    .set({
      memoryEnabled: true,
      memorySummary: nextSummary,
      memoryThroughAt: lastDigestedAt,
      memoryUpdatedAt: now,
      updatedAt: now,
    })
    .where(and(eq(characters.id, character.id), eq(characters.userId, userId)));

  return {
    updated: true,
    memorySummary: nextSummary,
    memoryUpdatedAt: now,
    summarizedCount: pendingRows.length,
  };
}

export type AkTalentDraft = {
  title: string;
  summary: string;
  requirements: string[];
  budget: string;
  deadline: string;
};

const draftText = (v: unknown, max: number) =>
  String(v ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, max);

/** Rapikan JSON draf dari model: batasi panjang, buang tenggat yang bukan tanggal jelas. */
export function normalizeAkTalentDraft(raw: unknown): AkTalentDraft {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const reqs = Array.isArray(o.requirements) ? o.requirements : [];
  const deadline = draftText(o.deadline, 10);
  return {
    title: draftText(o.title, 80),
    summary: draftText(o.summary, 900),
    requirements: reqs.slice(0, 10).map((x) => draftText(x, 160)).filter(Boolean),
    budget: draftText(o.budget, 60),
    deadline: /^\d{4}-\d{2}-\d{2}$/.test(deadline) ? deadline : "",
  };
}

export function parseAkTalentDraftJson(text: string): AkTalentDraft | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const d = normalizeAkTalentDraft(JSON.parse(text.slice(start, end + 1)));
    return d.title || d.summary ? d : null;
  } catch {
    return null;
  }
}

/**
 * Susun draf proyek untuk AK Talent dari obrolan di menu Panggilan antara klien (pengundang lewat PIN) dan karakter.
 * Hasilnya hanya usulan; pemilik memeriksa dan mengirimnya sendiri.
 */
export async function generateAkTalentDraft({
  userId,
  character,
  candidates,
  guide,
  contactId,
  clientName,
}: {
  userId: string;
  character: Character;
  candidates: Provider[];
  guide: string;
  contactId: string;
  clientName: string;
}): Promise<AkTalentDraft> {
  const rows = await db
    .select({ kind: contactMessages.senderKind, content: contactMessages.content })
    .from(contactMessages)
    .where(eq(contactMessages.contactId, contactId))
    .orderBy(desc(contactMessages.createdAt))
    .limit(60);
  const transcript = rows
    .reverse()
    .filter((m) => m.content.trim())
    .map((m) => `${m.kind === "guest" ? clientName || "Klien" : character.name}: ${m.content.trim().slice(0, 700)}`)
    .join("\n");
  if (transcript.length < 40) throw new AiProviderError("Belum ada obrolan klien yang cukup untuk dijadikan draf.");

  const systemPrompt = `Kamu merangkum obrolan klien dengan talent menjadi DRAF proyek untuk AK Talent. Kamu bukan karakter dalam tugas ini; jangan berperan.
${guide.trim() ? `Aturan AK Talent:\n${guide.trim()}\n` : ""}
Aturan keluaran:
- Gunakan hanya hal yang benar-benar dibicarakan. Jangan mengarang anggaran, tenggat, harga, atau janji.
- Keluarkan HANYA satu objek JSON tanpa teks lain, dengan kunci: "title" (maks 80 karakter), "summary" (3-6 kalimat tujuan proyek), "requirements" (daftar singkat jenis hasil, platform, durasi atau jumlah), "budget" (teks apa adanya, kosong bila tidak disebut), "deadline" (YYYY-MM-DD hanya bila tanggal jelas, selain itu kosong).`;
  const raw = await runTextWithCandidates({
    userId,
    candidates,
    character,
    systemPrompt,
    userText: `Obrolan terbaru:\n${transcript}\n\nSusun draf proyeknya sekarang sebagai JSON.`,
    budgetMs: 40_000,
    fallbackMessage: "Gagal menyusun draf. Coba lagi.",
  });
  const draft = parseAkTalentDraftJson(raw);
  if (!draft) throw new AiProviderError("Model tidak menghasilkan draf yang bisa dipakai. Coba lagi.");
  return draft;
}
