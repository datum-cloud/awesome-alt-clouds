/**
 * Run the server's TypeScript evaluator on one queued submission (used by
 * scripts/parity_shadow.py). Usage: bun scripts/ts-evaluate.ts <submission_id>
 * Reads TURSO_DATABASE_URL like the server; prints the outcome as JSON.
 */
import { evaluateSubmissionRow } from "../src/lib/intake/evaluate/evaluate-row";

const id = Number(process.argv[2]);
if (!Number.isInteger(id) || id <= 0) {
  console.error("usage: bun scripts/ts-evaluate.ts <submission_id>");
  process.exit(2);
}
const outcome = await evaluateSubmissionRow(id);
console.log(JSON.stringify({ id, outcome }));
