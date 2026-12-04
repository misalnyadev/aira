/** Queue policy only; persistence and execution are not wired into the chat route. */
export type CollaborationTurnStatus = "waiting" | "running" | "succeeded" | "failed" | "skipped" | "uncertain";
export type QueueDecision =
  | { kind: "claim"; index: number }
  | { kind: "running"; index: number }
  | { kind: "needs_decision"; index: number }
  | { kind: "done" };

/** Never advance past an in-flight or uncertain turn, even if later rows exist. */
export function nextCollaborationTurn(statuses: readonly CollaborationTurnStatus[]): QueueDecision {
  for (let index = 0; index < statuses.length; index++) {
    switch (statuses[index]) {
      case "waiting": return { kind: "claim", index };
      case "running": return { kind: "running", index };
      case "uncertain": return { kind: "needs_decision", index };
      case "succeeded":
      case "failed":
      case "skipped": break;
      default: throw new Error("Invalid collaboration turn status");
    }
  }
  return { kind: "done" };
}
