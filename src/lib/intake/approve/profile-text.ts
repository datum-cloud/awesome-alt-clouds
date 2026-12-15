/**
 * Clean LLM-written profile text before it is stored. Profile fields (tagline, headquarters,
 * regions, services, socials, updates) come from an LLM reading the candidate's own site,
 * so they are untrusted. Pages escape them on output; this strips markup and control
 * characters at write time as a second layer. Mirrors scripts/lib/profile_text.py (shared
 * fixture tests/fixtures/intake/profile_text.json).
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const MARKUP = /[<>]/g;

/** `value` as safe plain text, or null when nothing is left. */
export function cleanProfileText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value)
    .replace(CONTROL, " ")
    .replace(MARKUP, "")
    .replace(/ {2,}/g, " ")
    .trim();
  return text || null;
}

export function cleanProfileList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values.map(cleanProfileText).filter((t): t is string => t !== null);
}
