import { describe, expect, it } from "vitest";
import { parseCriteria } from "./criteria";

describe("parseCriteria", () => {
  it("renders the evaluator's dict shape as three named criteria", () => {
    const out = parseCriteria('{"pricing": true, "self_service": false, "sla": true}');
    expect(out.map((c) => [c.name, c.passed])).toEqual([
      ["Transparent public pricing", true],
      ["Self-service signup", false],
      ["Public SLA / status page", true],
    ]);
  });
  it("accepts an already-parsed dict and the array shape", () => {
    expect(parseCriteria({ pricing: true })).toHaveLength(1);
    expect(parseCriteria([{ name: "X", passed: false, evidence: "https://e.example" }])).toEqual([
      { name: "X", passed: false, evidence: "https://e.example" },
    ]);
  });
  it("tolerates junk", () => {
    expect(parseCriteria("{nope")).toEqual([]);
    expect(parseCriteria(null)).toEqual([]);
    expect(parseCriteria({ pricing: "yes" })[0].passed).toBeNull();
  });
});
