import { AiProviderError } from "./ai/types";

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

/** Detect explicit bracketed labels for another room member, not ordinary mentions. */
export function hasOtherSpeakerLabel(text: string, speakerId: string, members: readonly { id: string; name: string }[]): boolean {
  return members.some((member) => member.id !== speakerId && member.name.trim() &&
    new RegExp(`\\[${escapeRegExp(member.name.trim())}\\]\\s*:`, "iu").test(text));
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

export function safeFailureCategory(error: unknown): string {
  if (error instanceof AiProviderError && typeof error.status === "number") {
    if (error.status === 429) return "rate_limit";
    if (error.status === 408 || error.status === 504) return "timeout";
    if (error.status === 401 || error.status === 403) return "authorization";
    if (error.status === 402) return "payment";
    if (error.status === 404) return "not_found";
    if (error.status >= 500 && error.status <= 599) return "provider_server";
    return "provider_other";
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return "timeout";
  return "unknown";
}
