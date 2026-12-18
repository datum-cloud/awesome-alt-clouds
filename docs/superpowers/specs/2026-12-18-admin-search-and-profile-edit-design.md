# Admin search, paging, manual cloud/profile edit, profiles for every cloud

## Why

Maintainers need to find a submission or a profile quickly (the lists only filter by status and
page through 50 rows at a time), and to fix what the generator got wrong in a profile, including
the cloud's README-facing fields (name, description, category, tags), without hand-editing the
database or pressing **Recreate** and hoping for a better result.

## Goals

- `/admin/submissions/`: a search box (`?q=`) matching name, URL or `#id`, combined with the
  status filter and paging.
- `/admin/profiles/`: a search box (`?q=`) matching cloud name or slug, combined with the
  draft/reviewed tab and paging.
- Numbered paging on both lists ("51–100 of 432", First/Prev, page numbers, Next/Last),
  keeping status/tab and `q`.
- `/admin/profiles/<slug>/edit`: one form that edits the profile fields and the cloud's
  name, description, category and tags, saved in one atomic write. The same page is linked
  from the Submissions list and detail page and from the Profiles list and preview.
- Every cloud can have a profile, whatever its score: a **no profile** tab on
  `/admin/profiles/`, a **Generate profile** button there and on the edit page, and the
  backfill job's score filter defaults to `all` (was `3`).

## Non-goals

- Editing "Provider updates" (`profile_updates`): v1 leaves them as they are; Recreate still
  replaces them.
- Changing the slug, URL, score or the 🔵 unverified flag (graduation owns those).
- Full-text search / fuzzy matching.

## Anti-goals

- A rename that silently breaks `/<slug>/` URLs.
- An edit that writes README-unsafe text or an invalid category/tag into `clouds`.
- An edit that overwrites a concurrent change (status flip, Recreate, another editor).

## Approaches considered

1. **Dedicated edit page, one form, one atomic save** (chosen): mirrors the Recreate pattern
   (one batch, compare-and-set, audit row keeping the previous values); simple to test.
2. Two forms (cloud fields vs profile fields): clearer README boundary but two saves and two
   endpoints.
3. Inline editing on the preview page: most natural feel, but much more client JS and several
   fields (socials, tags) are not visible on that page.

## Design

### Search

- Total count per filter (one `count(*)` with the same WHERE) feeds the numbered pager
  (`src/components/admin/AdminPager.astro`, `src/lib/admin/paging.ts`).
- Server-side `LIKE` with `%`/`_`/`\` escaped (`ESCAPE '\'`), trimmed, capped at 100 chars;
  empty `q` = no filter. Case-insensitive (SQLite `LIKE` is for ASCII).
- Submissions: `s.name LIKE ? OR s.url LIKE ?`; a `q` of `123` or `#123` also matches
  `s.id = 123`. Profiles: `c.name LIKE ? OR c.slug LIKE ?`.
- Paging and status links keep `q`; the input is pre-filled; a plain `GET` form (no JS).

### Edit page `/admin/profiles/<slug>/edit`

- `prerender = false`; loads the cloud (including hidden) + tags + profile (may be absent);
  404 for an unknown cloud. A cloud without a profile gets a draft profile when the save fills
  in any profile field (a README-only edit creates none).
- Fields: name, description, category (select of `CATEGORIES`), tags (checkboxes grouped as in
  the taxonomy, plus a free-text `region:<code>` list), tagline, headquarters, founded year,
  pricing model (select, or empty), open source (yes/no/unknown), logo URL, regions (one per
  line), services (one per line), socials (x, linkedin, github, website), body markdown
  (textarea).
- Hidden fields carry the `updated_at` of the profile and the cloud as read.
- The preview page (`/admin/profiles/<slug>/`) gets an **Edit** link; after a save the form
  redirects back to the preview.

### Save `POST /api/admin/profiles/<slug>/edit`

- `requireAdmin`, Origin check (existing guard), body capped (~64 KiB), JSON.
- Validation, reusing existing helpers:
  - name/description: `cleanReadmeText` (README-safe, length limits).
  - category in `CATEGORIES`; tags via `isValidTag`, workload tags only when category is
    Workload (same rule as `normalize_classification`), deduplicated, order kept;
    `unverified` pseudo-tag rejected.
  - logo and socials: absolute `http(s)` URLs only; founded year an integer in a sane range;
    pricing model in `PRICING_MODELS` or null; regions/services trimmed, empties dropped,
    bounded count/length; body markdown bounded length.
  - Errors answer `400 {error, field}` and the form shows them next to the field.
- Write: one batch, CAS first — the audit row (`profile.edit`, payload with a nonce, the
  changed fields' previous and new values) is inserted only while `profiles.updated_at` and
  `clouds.updated_at` still equal the values the form was rendered with; every following
  UPDATE/DELETE/INSERT (`clouds`, `cloud_tags`, `profiles`) is guarded on that audit row
  (same guard as `regenerate-profile.ts`). Lost race → `409`, nothing written.
- Profile `status` is not changed by an edit.
- After success: `invalidate("profiles")` and the clouds cache; when name, description,
  category or tags changed, dispatch `data-changed` (best-effort, production only, as
  `visibility.ts` does) so README.md is re-rendered.
- The slug never changes on a rename; `scripts/backfill_profiles.py` now keys on the stored
  slug (it used `slugify(name)`, which would treat a renamed cloud as profile-less).

### Profiles for every cloud

- `regenerateProfile` (`/api/admin/profiles/<slug>/regenerate`) also serves clouds without a
  profile: CAS on "still no profile", insert through `upsertDraftProfileStmts` guarded by the
  `profile.regenerate` audit row (`previous: null`); a profile created meanwhile wins (409).
- `backfill-profiles.yml` / `SCORE_FILTER` default `all`.
- No-op save (nothing changed) → `200 {changed: false}`, no write, no audit row.

### Tests

Vitest in `src/lib/admin/` (never under `src/pages/`): search escaping and `#id` matching for
both lists; edit API — auth/origin, validation errors per field, workload-tag rule, README-unsafe
text, successful write of all fields + audit row, `data-changed` only for README fields, 409 on
a stale `updated_at`, no-op save. `prerender.test.ts` covers the new routes automatically.

## Left to the builder

Exact form layout/styling (follow the admin pages' existing Tailwind utilities), helper/module
names, the length caps' exact numbers.

### Delete cloud (added after review)

A maintainer can remove a cloud permanently from the edit page (danger zone, type the slug to
enable the button). Unlike Unpublish, nothing stays: the cloud row, its tags, profile, provider
updates and closed graduation requests are deleted, `submissions.cloud_id` is cleared (the
submission's history stays), `data-changed` re-renders README.md. Refused while a graduation
request is open (a running job would lose its cloud) or when the cloud changed since the page
was shown. One CAS-first batch with a `cloud.delete` audit row holding the whole cloud, so a
mistake can be restored by hand. `src/lib/admin/delete-cloud.ts`,
`POST /api/admin/profiles/<slug>/delete`.
