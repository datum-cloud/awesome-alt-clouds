/** Test helper: a fresh `file:` libSQL database with every migration applied. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type Client } from "@libsql/client";

const MIGRATIONS_DIR = join(process.cwd(), "db", "migrations");

export interface TestDb {
  client: Client;
  url: string;
}

export async function createTestDb(): Promise<TestDb> {
  const dir = mkdtempSync(join(tmpdir(), "alt-clouds-test-"));
  mkdirSync(dir, { recursive: true });
  const url = `file:${join(dir, "test.db")}`;
  const client = createClient({ url });
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    await client.executeMultiple(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }
  return { client, url };
}
