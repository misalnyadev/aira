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
      return (await request(`${url(roomId)}${suffix}`, { cache: "no-store" })).queue ?? null;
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
