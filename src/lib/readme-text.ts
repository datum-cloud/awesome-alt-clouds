/**
 * README-safe text: values that scripts/lib/entry_format.py writes verbatim into README.md
 * bullets. Mirrors scripts/lib/readme_text.py (tests/fixtures/intake/readme_text.json is
 * asserted from both). Name/description caps leave headroom above the real README maximum
 * (25 / 232 chars; the evaluator asks for <= 200).
 */
import { checkPublicUrl } from "./intake/guard";

export const README_LIMITS = { name: 100, description: 300 } as const;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const FORBIDDEN = /[[\]<>]/; // also covers `](`, `<!--` and `-->`
const URL_FORBIDDEN = /[\s()[\]<>"\\]/;

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

export function cleanReadmeText(field: "name" | "description", v: unknown): Checked<string> {
  if (typeof v !== "string") return { ok: false, error: `${field} must be text` };
  if (CONTROL.test(v)) {
    return { ok: false, error: `${field} must not contain control characters or line breaks` };
  }
  const s = v.trim();
  if (!s) return { ok: false, error: `${field} must not be empty` };
  if (s.length > README_LIMITS[field]) {
    return { ok: false, error: `${field} must be at most ${README_LIMITS[field]} characters` };
  }
  if (FORBIDDEN.test(s)) return { ok: false, error: `${field} must not contain [ ] < >` };
  return { ok: true, value: s };
}

/** A public http(s) URL (checkPublicUrl rules) that is also safe inside `(...)` in a bullet. */
export function cleanReadmeUrl(v: unknown): Checked<string> {
  if (typeof v !== "string" || !v) return { ok: false, error: "url must be text" };
  if (!/^https?:\/\//i.test(v))
    return { ok: false, error: "url must start with http:// or https://" };
  if (CONTROL.test(v) || URL_FORBIDDEN.test(v)) {
    return { ok: false, error: "url contains characters that are not allowed" };
  }
  const check = checkPublicUrl(v);
  if (!check.ok) return { ok: false, error: check.reason };
  if (CONTROL.test(check.url) || URL_FORBIDDEN.test(check.url)) {
    return { ok: false, error: "url contains characters that are not allowed" };
  }
  return { ok: true, value: check.url };
}

/**
 * Free text a visitor writes for an admin to read (graduation reason). It is never written to
 * README.md, only stored and shown HTML-escaped, so brackets are fine; the rules are length
 * and control characters. Mirrors `clean_free_text` in scripts/lib/readme_text.py.
 */
export const FREE_TEXT_MAX = 1000;
// Also the bidi overrides/isolates (U+202A-202E, U+2066-2069): they can reorder text shown to an admin.
const FREE_CONTROL =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Trimmed text, `null` when empty/absent. */
export function cleanFreeText(
  field: string,
  v: unknown,
  max: number = FREE_TEXT_MAX
): Checked<string | null> {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v !== "string") return { ok: false, error: `${field} must be text` };
  if (FREE_CONTROL.test(v)) {
    return { ok: false, error: `${field} must not contain control characters` };
  }
  const s = v.trim();
  if (!s) return { ok: true, value: null };
  if (s.length > max) return { ok: false, error: `${field} must be at most ${max} characters` };
  return { ok: true, value: s };
}
