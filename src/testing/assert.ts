/** Narrows a lookup a test expects to succeed, so a miss fails with a message instead of a later TypeError. */
export function defined<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined.`);
  }
  return value;
}
