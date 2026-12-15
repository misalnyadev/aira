import { AiProviderError, type SafeAiFailureCategory } from "./ai/types";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Remove only repeated speaker prefixes matching the actual speaker. */
export function stripOwnSpeakerPrefixes(text: string, name: string): string {
  const clean = name.trim();
  if (!clean) return text;
  const prefix = new RegExp(`^(?:\\s*\\[${escapeRegExp(clean)}\\]\\s*:\\s*)+`, "iu");
  return text.replace(prefix, "");
}

/** Flag only a leading conflicting label, after any labels for the actual speaker.
 * Labels within the body may be quotations: preserve them as the speaker's text.
 */
export function hasOtherSpeakerLabel(text: string, speakerId: string, members: readonly { id: string; name: string }[]): boolean {
  const speaker = members.find((member) => member.id === speakerId);
  const body = speaker ? stripOwnSpeakerPrefixes(text, speaker.name) : text;
  return members.some((member) => member.id !== speakerId && member.name.trim() &&
    new RegExp(`^\\s*\\[${escapeRegExp(member.name.trim())}\\]\\s*:`, "iu").test(body));
}

// Remove explicit model-generated moderator notes only; leave ordinary dialogue intact.
export function stripModeratorNotes(text: string): string {
  return text.replace(/\[\[\s*MODERATOR\s+NOTE\s*:[\s\S]*?\]\]/gi, "").trim();
}

export type ReplyCheck<T> = { ok: true; value: T; retried: boolean } | { ok: false; retried: true };

export async function retryMismatchedReply<T>(generate: () => Promise<T>, isMismatch: (value: T) => boolean): Promise<ReplyCheck<T>> {
  const first = await generate();
  if (!isMismatch(first)) return { ok: true, value: first, retried: false };
  const second = await generate();
  if (isMismatch(second)) return { ok: false, retried: true };
  return { ok: true, value: second, retried: true };
}

const SAFE_FAILURE_CATEGORIES: readonly SafeAiFailureCategory[] = [
  "rate_limit", "timeout", "authorization", "payment", "not_found", "provider_server",
  "provider_other", "safety_blocked", "empty_response", "network", "unknown",
];

export function safeFailureCategory(error: unknown): SafeAiFailureCategory {
  if (error instanceof AiProviderError && error.diagnosticCategory && SAFE_FAILURE_CATEGORIES.includes(error.diagnosticCategory)) return error.diagnosticCategory;
  if (error instanceof AiProviderError && typeof error.status === "number") {
    if (error.status === 429) return "rate_limit";
    if (error.status === 408 || error.status === 504) return "timeout";
    if (error.status === 401 || error.status === 403) return "authorization";
    if (error.status === 402) return "payment";
    if (error.status === 404) return "not_found";
    if (error.status >= 500 && error.status <= 599) return "provider_server";
    return "provider_other";
  }
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    if (current instanceof Error && (current.name === "AbortError" || current.name === "TimeoutError")) return "timeout";
    const code = "code" in current ? current.code : undefined;
    if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT") return "timeout";
    if (code === "ECONNRESET" || code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "UND_ERR_SOCKET") return "network";
    current = "cause" in current ? current.cause : undefined;
  }
  return "unknown";
}

/** Conservative opt-in policy for local queue/fenced experiments: a paid call may have run. */
export function isAmbiguousGenerationFailure(error: unknown): boolean {
  // 409/425 are retried by the shared provider pool but are not proof that
  // a generation was never processed. This policy is opt-in for local experiments.
  if (error instanceof AiProviderError && (error.status === 409 || error.status === 425)) return true;
  return ["timeout", "network", "provider_server", "empty_response", "unknown"].includes(safeFailureCategory(error));
}

/** Preserve ambiguity even when generic provider categories hide the original status. */
export function wrapAmbiguousGenerationFailure(error: unknown): AiProviderError {
  const category = safeFailureCategory(error);
  return new AiProviderError("Hasil panggilan provider belum pasti.", { diagnosticCategory: category === "provider_other" ? "unknown" : category });
}

/** Preserve only the safe category when turning a provider failure into a user-facing error. */
export function wrapDiagnosticFailure(message: string, error: unknown): AiProviderError {
  return new AiProviderError(message, { diagnosticCategory: safeFailureCategory(error) });
}
