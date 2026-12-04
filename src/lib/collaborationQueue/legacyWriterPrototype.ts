import { acquireLegacyWriter, releaseLegacyWriter, withLegacyWriter } from "./legacyWriterGate";
import type { QueueClient } from "./store";

/**
 * Isolated experiment, not an adapter for the real chat route. Callbacks that
 * write MUST use the supplied client and MUST NOT commit or call providers.
 * A thrown error deliberately leaves the persistent gate for inspection.
 */
type Dependencies<TUser, TTurn, TReply> = {
  withClient<T>(fn: (client: QueueClient) => Promise<T>): Promise<T>;
  saveUser(client: QueueClient): Promise<TUser>;
  /** Return failed only for a known terminal failure; throw if the outcome is uncertain. */
  generate(turn: TTurn, user: TUser, prior: readonly TReply[]): Promise<{ kind: "success"; reply: TReply } | { kind: "failed" }>;
  saveReply(client: QueueClient, turn: TTurn, reply: TReply): Promise<void>;
  finalize(client: QueueClient, user: TUser, replies: readonly TReply[]): Promise<void>;
};

export async function runLegacyWriterPrototype<TUser, TTurn, TReply>(
  roomId: string, userId: string, turns: readonly TTurn[], deps: Dependencies<TUser, TTurn, TReply>,
) {
  const gate = await deps.withClient((client) => acquireLegacyWriter(client, roomId, userId));
  if (gate.kind !== "acquired") return gate;
  const fenced = <T>(write: (client: QueueClient) => Promise<T>) => deps.withClient((client) => withLegacyWriter(client, roomId, userId, gate.token, () => write(client)));
  const savedUser = await fenced(deps.saveUser);
  if (savedUser.kind === "stale") return { kind: "stale" as const };
  const replies: TReply[] = [];
  for (const turn of turns) {
    // No DB transaction or lock is held while the provider executes. A
    // revocation can happen immediately after this check, so this is NOT a
    // guarantee that a new provider call cannot overlap recovery.
    if ((await fenced(async () => undefined)).kind === "stale") return { kind: "stale" as const };
    const result = await deps.generate(turn, savedUser.value, replies);
    if (result.kind === "failed") {
      if ((await fenced(async () => undefined)).kind === "stale") return { kind: "stale" as const };
      continue;
    }
    const saved = await fenced((client) => deps.saveReply(client, turn, result.reply));
    if (saved.kind === "stale") return { kind: "stale" as const };
    replies.push(result.reply);
  }
  if ((await fenced((client) => deps.finalize(client, savedUser.value, replies))).kind === "stale") return { kind: "stale" as const };
  const released = await deps.withClient((client) => releaseLegacyWriter(client, roomId, userId, gate.token));
  return released ? { kind: "completed" as const, user: savedUser.value, replies } : { kind: "stale" as const };
}
