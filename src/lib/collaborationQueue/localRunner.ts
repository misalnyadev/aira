import type { LocalQueueStatus } from "./localClient";

type RunnerClient = {
  status(roomId: string, jobId: string): Promise<LocalQueueStatus | null>;
  step(roomId: string, jobId: string, ordinal: number, uncertaintyVersion: number): Promise<{ result: { kind: string } }>;
};

/** Explicit local test action only. Stops on any ambiguity; never resolves or retries an uncertain turn. */
export async function runLocalQueue(client: RunnerClient, roomId: string, jobId: string, options: {
  shouldContinue: () => boolean;
  onStatus: (status: LocalQueueStatus) => void;
}) {
  const terminal = new Set(["succeeded", "failed", "skipped"]);
  let steps = 0;
  while (options.shouldContinue()) {
    const status = await client.status(roomId, jobId);
    if (!options.shouldContinue()) return "stopped" as const;
    if (!status || status.jobId !== jobId || status.roomId !== roomId) return "unavailable" as const;
    options.onStatus(status);
    if (status.contextIntegrity === "inconsistent") return "blocked" as const;
    if (status.status === "completed") return "completed" as const;
    const next = status.turns.find((turn) => !terminal.has(turn.status));
    if (!next || next.status !== "waiting" || steps >= 5) return "blocked" as const;
    if (!options.shouldContinue()) return "stopped" as const;
    const result = await client.step(roomId, jobId, next.ordinal, next.uncertaintyVersion);
    steps++;
    if (!options.shouldContinue()) return "stopped" as const;
    if (result.result?.kind !== "succeeded" && result.result?.kind !== "failed") return "blocked" as const;
    // Never assume a successful HTTP response means progress was committed.
    const updated = await client.status(roomId, jobId);
    if (!options.shouldContinue()) return "stopped" as const;
    if (!updated || updated.jobId !== jobId || updated.roomId !== roomId) return "unavailable" as const;
    options.onStatus(updated);
    if (updated.contextIntegrity === "inconsistent") return "blocked" as const;
    const finished = updated.turns.find((turn) => turn.ordinal === next.ordinal && turn.characterId === next.characterId);
    if (!finished || !terminal.has(finished.status)) return "blocked" as const;
  }
  return "stopped" as const;
}
