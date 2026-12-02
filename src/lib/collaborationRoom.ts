export const MAX_COLLABORATION_MEMBERS = 5;

/** Keep the complete reply even if the model emits more than two segments. */
export function splitCollaborationReply(raw: string): string[] {
  const parts = raw.split(/\*?\[\[\s*NEXT\s*\]\]\*?/gi).map((part) => part.trim()).filter(Boolean);
  if (parts.length <= 2) return parts;
  return [parts[0], parts.slice(1).join("\n\n")];
}
