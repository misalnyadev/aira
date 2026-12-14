/** Explicit, one-request operations for the local-only queue test panel. */
export type LocalQueueStatus = {
  jobId: string;
  roomId: string;
  userMessageId: string;
  status: "active" | "completed";
  continuityFinalized: boolean;
  contextIntegrity: "consistent" | "inconsistent" | null;
  turns: { ordinal: number; characterId: string; status: "waiting" | "running" | "succeeded" | "failed" | "uncertain" | "skipped"; failureReason: string | null; uncertaintyReason: "unresolved" | "context_invalid" | null; uncertaintyVersion: number }[];
};
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export class LocalQueueClientError extends Error {
  constructor(public readonly status: number, public readonly code: "context_integrity" | null = null) { super("Permintaan antrean belum berhasil. Periksa status dan riwayat sebelum mengulang."); }
}
// A successful HTTP status is not proof that a queue is absent or finalized.
// Validate the safety-relevant status fields before the panel uses them.
function validStatus(value: unknown, roomId: string, jobId?: string): value is LocalQueueStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const q = value as Record<string, unknown>;
  if (typeof q.jobId !== "string" || !q.jobId || (jobId && q.jobId !== jobId) ||
      q.roomId !== roomId || typeof q.userMessageId !== "string" || !q.userMessageId ||
      (q.status !== "active" && q.status !== "completed") || typeof q.continuityFinalized !== "boolean" ||
      (q.contextIntegrity !== null && q.contextIntegrity !== "consistent" && q.contextIntegrity !== "inconsistent") ||
      !Array.isArray(q.turns)) return false;
  if ((q.continuityFinalized && q.status !== "completed") ||
      (q.continuityFinalized ? q.contextIntegrity !== null : q.status === "active" ? q.contextIntegrity === "consistent" : q.contextIntegrity === null)) return false;
  return q.turns.every((turn: unknown) => {
    if (!turn || typeof turn !== "object" || Array.isArray(turn)) return false;
    const t = turn as Record<string, unknown>;
    return Number.isSafeInteger(t.ordinal) && (t.ordinal as number) >= 0 &&
      typeof t.characterId === "string" && Boolean(t.characterId) &&
      ["waiting", "running", "succeeded", "failed", "uncertain", "skipped"].includes(t.status as string) &&
      (t.failureReason === null || typeof t.failureReason === "string") &&
      (t.uncertaintyReason === null || t.uncertaintyReason === "unresolved" || t.uncertaintyReason === "context_invalid") &&
      Number.isSafeInteger(t.uncertaintyVersion) && (t.uncertaintyVersion as number) >= 0;
  });
}
export function localQueueClient(fetcher: Fetcher) {
  const url = (roomId: string) => `/api/brainstorm/${encodeURIComponent(roomId)}/queue`;
  async function request(path: string, init?: RequestInit, recognizeIntegrity = false) {
    const response = await fetcher(path, init);
    if (!response.ok) {
      // Only this fixed code on finalization is interpreted. Never display raw
      // response text or mistake a generic/conflicting response for integrity.
      const body = recognizeIntegrity && response.status === 409 ? await response.json().catch(() => null) : null;
      const code = body?.code === "QUEUE_CONTEXT_INTEGRITY" ? "context_integrity" : null;
      throw new LocalQueueClientError(response.status, code);
    }
    return response.json();
  }
  const post = (roomId: string, data: object, recognizeIntegrity = false) => request(url(roomId), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  }, recognizeIntegrity);
  return {
    async status(roomId: string, jobId?: string): Promise<LocalQueueStatus | null> {
      const suffix = jobId ? `?jobId=${encodeURIComponent(jobId)}` : "";
      const body: unknown = await request(`${url(roomId)}${suffix}`, { cache: "no-store" });
      if (!body || typeof body !== "object" || Array.isArray(body) || !("queue" in body)) throw new LocalQueueClientError(200);
      const queue = (body as { queue: unknown }).queue;
      if (queue === null && !jobId) return null;
      if (!validStatus(queue, roomId, jobId)) throw new LocalQueueClientError(200);
      return queue;
    },
    create(roomId: string, jobId: string, content: string, attachment?: { imageUrl?: string | null; attachmentName?: string | null; attachmentText?: string | null }) { return post(roomId, { action: "create", jobId, content, ...attachment }); },
    step(roomId: string, jobId: string, ordinal: number, uncertaintyVersion: number) { return post(roomId, { action: "step", jobId, ordinal, uncertaintyVersion }); },
    finalize(roomId: string, jobId: string) { return post(roomId, { action: "finalize", jobId }, true); },
    resolve(roomId: string, jobId: string, ordinal: number, choice: "retry" | "skip", uncertaintyVersion: number, confirmProviderMayStillRun?: boolean) {
      return post(roomId, { action: "resolve", jobId, ordinal, choice, uncertaintyVersion,
        ...(choice === "retry" && confirmProviderMayStillRun === true ? { confirmProviderMayStillRun: true } : {}) });
    },
  };
}
