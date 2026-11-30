/**
 * llms.txt / llms-full.txt renderers. Ported from the former scripts/generate_llms.py;
 * src/lib/llms.test.ts pins the output byte for byte against goldens (first produced by that
 * script, regenerated from this module when the Turso wording replaced the README/git-history wording).
 * URLs here are deliberately hard-coded to the production origin (the files are for LLM crawlers).
 */
import { getCategoryDescription } from "./categories";
import type { Cloud } from "./clouds";

const CRITERIA_BLOCK = `## Evaluation Criteria

Services are scored against 3 criteria. A minimum score of 2/3 is required for inclusion:

1. **Transparent Public Pricing** — a publicly accessible pricing page with actual prices or tiers visible without signing up or contacting sales.
2. **Usage-Based Self-Service** — ability to sign up and start using the service without sales intervention; includes free trials, free tiers, or pay-as-you-go billing.
3. **Production Indicators** — a public SLA commitment, status page, or uptime transparency indicator (e.g. statuspage.io, status subdomain).

Score legend: 🟢 = 3/3 criteria met | 🟡 = 2/3 criteria met
Badge: 🔵 = Emerging & Unverified (shown next to the score; a criterion still needs verification)`;

const PIPELINE_BLOCK = `## Submission & Evaluation Pipeline

- Submission form at https://www.alt-cloud.org/submit/ creates a GitHub issue
- For single-URL submissions: evaluate-submission.yml workflow runs automatically
- For multi-URL submissions: split-submission.yml creates one child issue per URL, evaluates each independently
- Evaluation uses Python scripts with web scraping (Jina Reader + requests) and Claude AI for metadata generation
- Passing services (score ≥ 2) get an automatic PR; failing services get a needs-review label for admin override
- Admin override: comment \`/approve 3\` on any issue to force-approve with score override
- The directory lives in a Turso (libSQL) database: the site, clouds.json and llms.txt are served live from it, and README.md is re-rendered from it after each change`;

const CONTACT_BLOCK = `## Contact

- Website: https://www.alt-cloud.org
- GitHub Issues: https://github.com/datum-cloud/awesome-alt-clouds/issues
- Submit a service: https://www.alt-cloud.org/submit/`;

type CloudLike = Pick<Cloud, "name" | "categories" | "score">;

interface CategoryStat {
  category: string;
  count: number;
  names: string[];
}

/** Categories sorted by count desc (ties keep first-seen order, like the Python original). */
function categoryStats(clouds: readonly CloudLike[]): CategoryStat[] {
  const byCategory = new Map<string, string[]>();
  for (const cloud of clouds) {
    for (const category of cloud.categories ?? []) {
      const names = byCategory.get(category);
      if (names) names.push(cloud.name);
      else byCategory.set(category, [cloud.name]);
    }
  }
  return [...byCategory]
    .map(([category, names]) => ({ category, count: names.length, names }))
    .sort((a, b) => b.count - a.count);
}

export function renderLlmsTxt(clouds: readonly CloudLike[]): string {
  const total = clouds.length;
  const stats = categoryStats(clouds);
  const numCats = stats.length;
  const top5 = stats
    .slice(0, 5)
    .map((s) => `${s.category} (${s.count})`)
    .join(", ");

  const lines = [
    "# Alt Cloud",
    "",
    `> Curated directory of ${total}+ alternative cloud providers for developers — covering ${numCats} categories including infrastructure, GPU compute, databases, AI inference, observability, developer tooling, and more. Each service is evaluated against 3 public criteria.`,
    "",
    "## Directory",
    "",
    `- [Full Cloud Directory](https://www.alt-cloud.org/): Interactive directory of ${total}+ alternative cloud providers across ${numCats} categories. Filter by category, search by name, sort by score or recently added.`,
    "- [Submit a Cloud Service](https://www.alt-cloud.org/submit/): Form to submit a new cloud service for automated evaluation and inclusion in the directory.",
    "",
    "## Data",
    "",
    `- [clouds.json](https://www.alt-cloud.org/clouds.json): Machine-readable JSON file with all ${total}+ entries including name, URL, description, score (2 or 3), categories, and dateAdded. Served live from the directory database.`,
    "- [README (Awesome List)](https://raw.githubusercontent.com/datum-cloud/awesome-alt-clouds/main/README.md): Markdown rendering of the directory (generated from the database), organized by category with scoring badges. Hosted on GitHub.",
    "- [GitHub Repository](https://github.com/datum-cloud/awesome-alt-clouds): Source repository. Contains submission workflows, evaluation scripts, and contribution guidelines.",
    "",
    "## Key Facts",
    "",
    `- ${total}+ cloud services listed across ${numCats} categories`,
    "- Services must meet at least 2 of 3 criteria to be included: (1) transparent public pricing, (2) usage-based self-service signup, (3) public SLA or status page",
    "- Score legend: 🟢 = all 3 criteria met, 🟡 = 2 of 3 criteria met; 🔵 = Emerging & Unverified (badge shown next to the score)",
    "- Automated submission pipeline: form → GitHub issue → AI evaluation → PR → merge",
    `- Largest categories: ${top5}`,
    "- Community-maintained; maintained by Datum Cloud",
    "- Data available as JSON at /clouds.json and Markdown on GitHub",
    "",
    "## Contact",
    "",
    "- Website: https://www.alt-cloud.org",
    "- GitHub: https://github.com/datum-cloud/awesome-alt-clouds",
    "- Submit: https://www.alt-cloud.org/submit/",
  ];
  return lines.join("\n") + "\n";
}

/** `today` (YYYY-MM-DD) is embedded in the "services as of" line; pass it to pin the output. */
export function renderLlmsFullTxt(
  clouds: readonly CloudLike[],
  today: string = new Date().toISOString().slice(0, 10)
): string {
  const total = clouds.length;
  const stats = categoryStats(clouds);
  const numCats = stats.length;

  const sections: string[] = [
    "# Alt Cloud — Full Reference",
    "",
    `> Curated directory of ${total}+ alternative cloud providers for developers who need specialized infrastructure beyond AWS, GCP, and Azure. Each service is independently evaluated against 3 public criteria: transparent pricing, self-service signup, and a public SLA or status page.`,
    "",
    "## About This Directory",
    "",
    "- [Directory Homepage](https://www.alt-cloud.org/): Interactive searchable directory. Filter by category, search by name or description, sort alphabetically, by score, or by recently added date. All data loaded from /clouds.json.",
    "- [Submit a Service](https://www.alt-cloud.org/submit/): Web form that creates a GitHub issue, triggers automated AI evaluation (pricing page detection, signup detection, status page detection), and opens a PR on pass.",
    "- [GitHub Repository](https://github.com/datum-cloud/awesome-alt-clouds): Contains README.md (the awesome list, rendered from the Turso database that is the source of truth), evaluation scripts in /scripts, and GitHub Actions workflows in .github/workflows.",
    `- [Machine-Readable Data](https://www.alt-cloud.org/clouds.json): JSON array of all ${total}+ entries with fields: name, url, description, score (2 or 3), categories (array), dateAdded (ISO date the entry was listed).`,
    "",
    CRITERIA_BLOCK,
    "",
    "## Categories",
    "",
  ];

  for (const { category, count, names } of stats) {
    let keyServices = names.slice(0, 15).join(", ");
    if (names.length > 15) keyServices += `, and ${names.length - 15} more`;
    sections.push(
      `### ${category} (${count} services)`,
      "",
      getCategoryDescription(category),
      "",
      `Services: ${keyServices}.`,
      ""
    );
  }

  const score3 = clouds.filter((c) => (c.score ?? 3) === 3).length;
  const score2 = clouds.filter((c) => (c.score ?? 3) === 2).length;

  sections.push(
    PIPELINE_BLOCK,
    "",
    "## Key Facts",
    "",
    `- ${total}+ services as of ${today}`,
    `- ${numCats} categories covering the full developer cloud ecosystem`,
    `- ${score3} services meet all 3 criteria (🟢); ${score2} meet 2 of 3 (🟡)`,
    "- Minimum inclusion score: 2/3 criteria",
    "- Machine-readable data: https://www.alt-cloud.org/clouds.json",
    "- Source: https://github.com/datum-cloud/awesome-alt-clouds",
    "- License: CC BY 4.0",
    "- Maintained by: Datum Cloud (https://github.com/datum-cloud)",
    "- Accepts community submissions via https://www.alt-cloud.org/submit/",
    "",
    CONTACT_BLOCK
  );

  return sections.join("\n") + "\n";
}
