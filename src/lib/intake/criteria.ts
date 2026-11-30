/** Evaluation criteria as stored by the evaluator ({pricing, self_service, sla}: bool); the array shape is tolerated. */
export type Criterion = { name: string; passed: boolean | null; evidence: string };

const LABELS: Record<string, string> = {
  pricing: "Transparent public pricing",
  self_service: "Self-service signup",
  sla: "Public SLA / status page",
};

export function parseCriteria(raw: unknown): Criterion[] {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (Array.isArray(v)) {
    return v.map((c) => ({
      name: String(c?.name ?? ""),
      passed: typeof c?.passed === "boolean" ? c.passed : null,
      evidence: String(c?.evidence ?? ""),
    }));
  }
  if (v && typeof v === "object") {
    return Object.entries(v as Record<string, unknown>).map(([k, val]) => ({
      name: LABELS[k] ?? k,
      passed: typeof val === "boolean" ? val : null,
      evidence: "",
    }));
  }
  return [];
}
