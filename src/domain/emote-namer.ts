/** Name rules for Discord emojis: 2-32 chars of [A-Za-z0-9_], collisions get a numeric suffix. */
export const MAX_EMOTE_NAME_LENGTH = 32;

export function isValidEmoteName(name: string): boolean {
  return name === sanitizeEmoteName(name);
}

export function sanitizeEmoteName(raw: string): string {
  let name = raw.replace(/[^A-Za-z0-9_]/g, "_").slice(0, MAX_EMOTE_NAME_LENGTH);
  while (name.length < 2) name += "_";
  return name;
}

/**
 * Returns a name not in `taken` (case-insensitive): the sanitised name itself,
 * or with a `_2`, `_3`, ... suffix that still fits in 32 chars.
 */
export function uniqueEmoteName(
  raw: string,
  taken: Iterable<string>,
): { name: string; suffixed: boolean } {
  const used = new Set([...taken].map((n) => n.toLowerCase()));
  const base = sanitizeEmoteName(raw);
  if (!used.has(base.toLowerCase())) return { name: base, suffixed: false };
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const name = base.slice(0, MAX_EMOTE_NAME_LENGTH - suffix.length) + suffix;
    if (!used.has(name.toLowerCase())) return { name, suffixed: true };
  }
}
