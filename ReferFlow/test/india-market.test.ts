import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "referflow-india-"));
const { loadBoards } = await import("../src/sources/index.js");

test("India market selects the verified supported-board subset", () => {
  process.env.REFERFLOW_MARKET = "india";
  const boards = loadBoards();
  assert.equal(boards.length, 21);
  assert.ok(boards.some(b => b.company === "Razorpay"));
  assert.ok(boards.some(b => b.company === "Swiggy"));
  assert.ok(boards.some(b => b.company === "NVIDIA"));
  assert.ok(!boards.some(b => b.slug === "stripe"));
  delete process.env.REFERFLOW_MARKET;
  assert.ok(loadBoards().length > boards.length);
});
