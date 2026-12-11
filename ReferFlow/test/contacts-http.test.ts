import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "referflow-http-"));
const { startServer } = await import("../src/server/http.js");

test("contacts, referral ranking and outreach draft API share one local record", async () => {
  const server = await startServer(0);
  const base = server.url;
  const write = { "Content-Type": "application/json", "X-ReferFlow": "1" };
  try {
    const created = await fetch(`${base}/api/contacts`, {
      method: "POST", headers: write,
      body: JSON.stringify({
        name: "Asha Rao", company: "Example Systems", title: "Talent Acquisition Partner",
        email: "asha@example.test", relationship: "first_degree", verification: "verified",
      }),
    });
    assert.equal(created.status, 201);
    const result = await created.json() as any;
    const contact = result.contact;
    assert.ok(contact.id);

    const ranked = await fetch(`${base}/api/referral-contacts?company=Example%20Systems`);
    const recommendations = await ranked.json() as any[];
    assert.equal(recommendations[0].contact.id, contact.id);
    assert.equal(recommendations[0].confidence, "high");

    const draft = await fetch(`${base}/api/outreach`, {
      method: "POST", headers: write,
      body: JSON.stringify({
        company: contact.company, person: contact.name, contactId: contact.id,
        role: contact.title, channel: "email", message: "I saw the engineering team's launch and built a related project.",
      }),
    });
    assert.equal(draft.status, 201);
    const outreach = await draft.json() as any;
    assert.equal(outreach.contactId, contact.id);
    assert.equal(outreach.status, "draft");

    const updated = await fetch(`${base}/api/contacts/${contact.id}`, {
      method: "PATCH", headers: write, body: JSON.stringify({ verification: "needs_review", title: "Recruiting Partner" }),
    });
    assert.equal(updated.status, 200);
    const updatedContact = await updated.json() as any;
    assert.equal(updatedContact.title, "Recruiting Partner");
    assert.equal(updatedContact.verification, "needs_review");
  } finally {
    await server.close();
  }
});
