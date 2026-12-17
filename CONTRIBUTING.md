# Contributing to Alt Cloud

Thanks for your interest in contributing! There are now three different things you can contribute to, each with a different workflow.

## 1. Adding or editing a cloud listing

The listings live in the **Turso database**; the website, `clouds.json`, `llms.txt` and the per-cloud profile pages read it directly. `README.md` and `WATCHLIST.md` are **rendered mirrors** that a bot commits to `main` after each change (`sync-readme.yml`), so a hand edit to their entry bullets or watchlist rows is overwritten by the next sync.

### How to submit

No GitHub account, issue or pull request is involved.

1. Open the submission form at <https://www.alt-cloud.org/submit/> (the browser extension links to the same page) and paste one or more URLs (up to 10 per submission). Add a note if there is context the bot can't see on the site. A quick captcha keeps bots out.
2. You get a private status page (`/submit/status/<token>`). **Bookmark it: the link is your receipt.** It refreshes while the bot works.
3. The bot fetches each site and scores it against the three criteria below, then writes an evaluation report to your status page.
4. A maintainer reviews the evaluation in the admin console and decides. The verdict appears on the same status page, with a reason if it was not accepted.

Each URL is tracked separately and moves through these states:

| Status on your page           | What it means                                                                            |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| Queued / Evaluating           | The bot is working on it. No action needed.                                              |
| Evaluated, awaiting review    | The score and report are ready; a maintainer has not decided yet.                        |
| Evaluation failed, will retry | The bot couldn't fetch or evaluate the site; it is retried automatically.                |
| Already listed                | The service is already in the directory (or was submitted earlier). Nothing more to do.  |
| Being added / Approved        | A maintainer accepted it. It appears on the site and in `README.md` after the next sync. |
| On the watchlist              | It scored 1/3 and is being tracked (see below).                                          |
| Not accepted                  | A maintainer declined it. The reason is shown on the page.                               |

The bot's score is a recommendation: the maintainer decides, and may adjust the name, description, category, tags or score before approving. A newly approved listing gets a draft profile page that a maintainer reviews before it is published.

To correct an entry that carries the 🔵 badge, use the graduation flow described below.

Pull requests that change entry bullets in `README.md` are not picked up, because the file is regenerated from the database. Pull requests are welcome for everything else: the website, scripts, workflows and documentation (see section 2).

For reference, this is the shape of a README entry as the renderer writes it (alphabetized within each category):

```
* 🟢 [Service Name](https://example.com/) - Short description starting with a verb. <!-- tags: llm-inference, gpu -->
```

- Bullet is `*` (not `-`).
- Badge `🟢` (3/3 criteria) or `🟡` (2/3 criteria) is required. `🔵` goes right after it (`🟡🔵`) for Emerging & Unverified entries.
- Description ≤ 200 chars, ends with a period. Names and descriptions must not contain `[`, `]`, `<` or `>`.
- An entry lives in one of the five clouds: **Infrastructure** (raw capacity, priced by resource unit), **Workload** (the provider runs the whole workload; one bill per unit of work), **Sovereign** (jurisdiction is the main reason to buy), **Service** (building blocks you embed: identity, billing, comms, source control…), or **Vertical** (industry-specific, usage-priced). The definition is printed under each heading in the README.
- Tags are optional, live in the trailing `<!-- tags: … -->` comment, and come from a fixed vocabulary (`scripts/lib/taxonomy.py`). _Workload tags_ (`llm-inference`, `vector`, `app-hosting`, …) are only valid on Workload entries; `agent-native`, `open-source`, `owns-hardware`, `gpu` and `region:<code>` (e.g. `region:ch`) are valid anywhere.

Inclusion criteria: services must meet at least 2 of 3 — (1) transparent public pricing, (2) self-service signup, (3) public SLA or status page.

### Borderline submissions

The [Watchlist](WATCHLIST.md) tracks services that show real potential but haven't crossed the qualification threshold yet.

| Score | Likely verdict                                                                         |
| ----- | -------------------------------------------------------------------------------------- |
| 0 / 3 | Not accepted. No pricing, no self-service, no status page — nothing to build on.       |
| 1 / 3 | Watchlist candidate. One signal is present; a maintainer may add it to track progress. |
| 2 / 3 | Included (🟡) once a maintainer approves it.                                           |
| 3 / 3 | Included (🟢) once a maintainer approves it.                                           |

If your service lands on the watchlist, the "Criteria Needed" column shows exactly what must change. Address those gaps and re-submit at <https://www.alt-cloud.org/submit/>, or use **Submit evidence** on <https://www.alt-cloud.org/watchlist/> to show that the missing criteria are now met.

The public watchlist page lives at `/watchlist/` and is served from the database (`WATCHLIST.md` is its rendered mirror).

### Graduating an "Emerging & Unverified" listing

Some services carry the 🔵 **Emerging & Unverified** badge next to their score — they're in the directory (in their real category), but flagged as needing verification (usually pricing or self-service details the bot couldn't confirm). Unlike the Watchlist, these entries are already published. Browse them with the "Emerging & Unverified" link on the site.

To request a re-check, use the graduation form at `https://www.alt-cloud.org/graduate/<slug>/` (the Alt Cloud browser extension calls the same API) — the bot re-runs the 3-criteria evaluation against the current listing and shows the result on a private status page. If it now scores 2/3 or higher, a maintainer approves it in the admin console (optionally choosing a different category), which removes the 🔵 badge.

## 2. Working on the website

The site is an [Astro](https://astro.build) SSR app (`@astrojs/node`) with Tailwind CSS v4. It reads all cloud data from a [Turso](https://turso.tech) (libSQL) database at request time and is served from Datum Compute. Locally the database is a plain SQLite file, so you need no Turso account.

Requirements: Node 26 and pnpm 12. Python 3 for the data scripts. [Bun](https://bun.sh) 1.4.5 is only needed to run the production server locally (step 4).

### 1. Install

```bash
pnpm install
python3 -m pip install --user --break-system-packages -r requirements-dev.txt pyyaml
```

### 2. Create and fill a local database

```bash
cp .env.example .env                   # TURSO_DATABASE_URL=file:./local.db, DATA_ENV=local
export $(grep -v '^#' .env | xargs)

python3 scripts/db_migrate.py                           # create the schema in local.db
python3 scripts/import_to_turso.py --skip-submissions   # load README.md, MDX profiles, WATCHLIST.md
```

`--dry-run` imports into an in-memory database instead, to check the import without touching `local.db`. `file:` URLs are only accepted when `DATA_ENV` is unset or `local`. Delete `local.db` to start over. Any SQLite tool (`sqlite3`, `sqlite_web`, DB Browser for SQLite) can open it.

### 3. Run the site

```bash
pnpm dev            # http://localhost:4321
```

The data layer caches for 60 s, so a manual edit to `local.db` can take up to a minute to show up.

### 4. Try the production build (optional)

```bash
pnpm build
bun compute/bundle.js                   # dist/server/bundle.mjs, no node_modules needed
PORT=4398 bun compute/server.js         # then: curl localhost:4398/healthz
```

### Checks

```bash
pytest tests/          # Python: pipeline, DB layer, renderers
pnpm test               # vitest: TS data layer, llms.txt, sanitizer
pnpm lint           # ESLint + astro check
pnpm format:check   # Prettier
```

Check that `README.md` / `WATCHLIST.md` still match the database with `python3 scripts/render_readme.py && python3 scripts/render_watchlist.py`, then `git diff --stat README.md WATCHLIST.md` (it should be empty).

Open the repo in VS Code/Cursor and install the recommended extensions (`.vscode/extensions.json`) for Astro, ESLint, Tailwind, and Ruff.

Layout:

- `src/pages/` — routes (`index.astro` for the homepage, `submit/index.astro` for the form)
- `src/layouts/Base.astro` — shared `<head>`, SEO meta, JSON-LD, Fathom
- `src/lib/data/` — Turso-backed data layer (`clouds.ts`, `profiles.ts`, `watchlist.ts`, 60 s cache); `src/lib/db.ts` is the client + env guard
- `src/styles/global.css` — Tailwind + design tokens (`@theme`)
- `public/` — static assets served as-is (fonts, images). `clouds.json`, `llms*.txt`, `watchlist.json` and the sitemap are SSR endpoints under `src/pages/`

See `.cursor/rules/docs-frontend.mdc` for conventions and URL stability rules.

## 3. Writing on the blog

The blog lives at `/blog/` and is built from Markdown files in `src/content/blog/`. Posts use Astro Content Collections with TypeScript + zod frontmatter validation.

### Adding a post

1. Fork the repository and create a branch.
2. Add a new file under `src/content/blog/` using the naming convention `YYYY-MM-short-slug.md` (for example, `2026-06-welcome-to-alt-cloud.md`).
3. Fill in the required frontmatter:

   ```yaml
   ---
   title: Your post title
   description: One-sentence summary for the index page and RSS feed.
   publishDate: 2026-06-15
   author: Your Name
   tags:
     - guide
   draft: false
   ---
   ```

   Optional fields:
   - `updatedDate` — set when you revise a published post
   - `heroImage` — path under `public/` (for example, `/blog-images/my-cover.png`)

4. Write the body in Markdown below the frontmatter.
5. Open a pull request. A maintainer reviews before merge.

### Draft posts

Set `draft: true` to keep a post out of production builds. Draft posts appear only on preview deploys (`preview: true` in `site.config.mjs`), mirroring the cloud profile `status: draft` workflow.

### What not to edit

- Do not add listings in blog posts — `README.md` remains the canonical source for directory entries.
- Do not hand-edit build output in `dist/`.

### RSS

Non-draft posts are published to `/rss.xml` automatically on every deploy.

## Architectural notes

- The **database is the source of truth**; `README.md` and `WATCHLIST.md` are rendered from it.
- The intake pipeline (form → API → Actions evaluation → admin console → approve job → README sync) lives in `src/`, `scripts/` and `.github/workflows/`. See `CLAUDE.md` for the architecture and `docs/superpowers/specs/2026-11-25-db-native-intake-design.md` for the design.
- The Astro migration is tracked in `analysis/2026-05-19-astro-migration-rfc.md` (Phase 3 complete).

For bugs in the website or scripts, [open an issue](https://github.com/datum-cloud/awesome-alt-clouds/issues). Listings are not submitted or corrected through issues.

Thank you!
