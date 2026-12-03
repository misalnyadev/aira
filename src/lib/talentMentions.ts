type Member = { id: string; name: string };

/** Resolve full names or unique first names; ambiguous names never select anyone. */
export function selectMentionedTalents<T extends Member>(text: string, members: readonly T[]): T[] {
  const result: T[] = [];
  const seen = new Set<string>();
  const add = (member: T) => {
    if (!seen.has(member.id)) { seen.add(member.id); result.push(member); }
  };
  const aliases = new Map<string, T[]>();
  for (const member of members) {
    for (const alias of new Set([member.name.trim(), member.name.trim().split(/\s+/)[0]])) {
      if (!alias) continue;
      const key = alias.toLocaleLowerCase();
      aliases.set(key, [...(aliases.get(key) ?? []), member]);
    }
  }
  const names = [...aliases.keys()].sort ( (a, b) => b.length - a.length );
  const boundary = (c: string | undefined) => !c || !/[\p{L}\p{N}_]/u.test(c);
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== "@" || !boundary(text[index - 1])) continue;
    const remaining = text.slice(index + 1).toLocaleLowerCase();
    if (remaining.startsWith("all") && boundary(remaining[3])) {
      members.forEach(add);
      index += 3;
      continue;
    }
    const name = names.find((candidate) => remaining.startsWith(candidate) && boundary(remaining[candidate.length]));
    if (!name) continue;
    const matches = aliases.get(name) ?? [];
    if (matches.length === 1) add(matches[0]);
    index += name.length;
  }
  return result;
}
