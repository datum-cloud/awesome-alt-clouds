/**
 * Prompt text and response normalisation for category and tag classification, ported from
 * scripts/lib/classification.py. The prompt block and every normalisation case are asserted
 * against output recorded from the Python code (tests/fixtures/eval/golden/classification.json).
 */
import {
  CATEGORIES,
  CATEGORY_DEFINITIONS,
  CROSS_CUTTING_TAGS,
  REGION_TAG_PREFIX,
  WORKLOAD_TAG_FAMILIES,
  isValidTag,
  type Category,
} from "../../taxonomy";

export const DEFAULT_CATEGORY = "Infrastructure Clouds";
export const MAX_WORKLOAD_TAGS = 4;
export const MAX_TAGS = 8;
const WORKLOAD = "Workload Clouds";
const WORKLOAD_TAGS: ReadonlySet<string> = new Set(Object.values(WORKLOAD_TAG_FAMILIES).flat());

/** Python `repr()` for the values that appear in the warnings. */
function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "string") {
    return value.includes("'") && !value.includes('"')
      ? `"${value}"`
      : `'${value.replaceAll("'", "\\'")}'`;
  }
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

/** Categories (with definitions) plus the tag vocabulary and rules, for LLM prompts. */
export function classificationPromptBlock(): string {
  const categories = CATEGORIES.map((c) => `- ${c}: ${CATEGORY_DEFINITIONS[c]}`).join("\n");
  const families = Object.entries(WORKLOAD_TAG_FAMILIES)
    .map(([family, tags]) => `  - ${family}: ${tags.join(", ")}`)
    .join("\n");
  return `${categories}

Pick exactly one category. Hosting country alone does not make a cloud Sovereign: choose
Sovereign only when jurisdiction is the main reason to buy it. Seat- or contract-priced SaaS
is not Vertical.

Also provide "tags": a JSON array of tag slugs from these vocabularies (use [] if none fit):
- Workload tags (ONLY when the category is ${WORKLOAD}; at most ${MAX_WORKLOAD_TAGS}):
${families}
- Tags valid for any category: ${CROSS_CUTTING_TAGS.join(", ")}
  (agent-native = agents can sign up, provision and pay via API/MCP)
- Region tags: "${REGION_TAG_PREFIX}<code>", e.g. region:ch, region:de, region:eu (lowercase)
Never invent tags outside these lists.`;
}

/**
 * Validate and repair `category` and `tags` in place; returns human-readable warnings.
 * Fail-open: an invalid category falls back to DEFAULT_CATEGORY, unknown tags are dropped, and
 * workload tags on a non-Workload entry are dropped. Never throws.
 */
export function normalizeClassification(data: Record<string, unknown>): string[] {
  const warnings: string[] = [];
  const category = data.category;
  if (typeof category !== "string" || !CATEGORIES.includes(category as Category)) {
    warnings.push(`invalid category ${pyRepr(category)}, defaulting to ${DEFAULT_CATEGORY}`);
    data.category = DEFAULT_CATEGORY;
  }
  const candidates = Array.isArray(data.tags) ? data.tags : [];
  const kept: string[] = [];
  let workloadCount = 0;
  for (const tag of candidates) {
    if (typeof tag !== "string" || kept.includes(tag)) continue;
    if (!isValidTag(tag)) {
      warnings.push(`dropped unknown tag ${pyRepr(tag)}`);
    } else if (WORKLOAD_TAGS.has(tag) && data.category !== WORKLOAD) {
      warnings.push(`dropped workload tag ${pyRepr(tag)} on ${String(data.category)}`);
    } else if (WORKLOAD_TAGS.has(tag) && workloadCount >= MAX_WORKLOAD_TAGS) {
      warnings.push(`dropped ${pyRepr(tag)}: more than ${MAX_WORKLOAD_TAGS} workload tags`);
    } else {
      if (WORKLOAD_TAGS.has(tag)) workloadCount += 1;
      kept.push(tag);
    }
  }
  data.tags = kept.slice(0, MAX_TAGS);
  return warnings;
}
