import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = mkdtempSync(join(tmpdir(), "referflow-old-db-"));
process.env.REFERFLOW_HOME = root;
const file = join(root, "referflow.db");
const old = new DatabaseSync(file);
old.exec(`CREATE TABLE outreach (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company TEXT NOT NULL,
  job_id TEXT,
  person TEXT NOT NULL,
  role TEXT,
  channel TEXT NOT NULL,
  contact TEXT,
  message TEXT,
  sent_at TEXT NOT NULL,
  status TEXT NOT NULL,
  follow_ups INTEGER NOT NULL DEFAULT 0,
  last_touch_at TEXT NOT NULL,
  notes TEXT
)`);
old.close();

const db = await import("../src/db.js");

test("existing OpenApply database migrates outreach with contact_id and creates contacts table", () => {
  const d = db.getDb();
  const outreachCols = d.prepare("PRAGMA table_info(outreach)").all() as Array<{ name: string }>;
  assert.ok(outreachCols.some(c => c.name === "contact_id"));
  const tables = d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
  assert.ok(tables.some(t => t.name === "contacts"));
});
