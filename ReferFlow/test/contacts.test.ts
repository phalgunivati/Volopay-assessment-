import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "referflow-contacts-"));
const db = await import("../src/db.js");
const contacts = await import("../src/contacts.js");
const outreach = await import("../src/outreach.js");

beforeEach(() => {
  const d = db.getDb();
  d.exec("DELETE FROM outreach; DELETE FROM contacts;");
});

test("create contact, deduplicate by profile URL and preserve verified user data", () => {
  const a = contacts.createContact({
    name: "Asha Rao", company: "Example Systems", title: "Software Engineer",
    profileUrl: "https://www.linkedin.com/in/asha-rao", relationship: "first_degree",
    verification: "verified",
  });
  assert.equal(a.created, true);
  const b = contacts.createContact({
    name: "Asha Rao", company: "Example Systems", title: "Backend Engineer",
    profileUrl: "https://www.linkedin.com/in/asha-rao", relationship: "first_degree",
    verification: "needs_review",
  });
  assert.equal(b.created, false);
  assert.equal(b.contact.id, a.contact.id);
  assert.equal(b.contact.title, "Software Engineer");
  assert.equal(b.contact.verification, "verified");
});

test("import LinkedIn Connections.csv handles quoted commas, BOM and duplicate rows", () => {
  const csv = '\uFEFF"First Name","Last Name","URL","Email Address","Company","Position","Connected On"\r\n' +
    '"Asha","Rao","https://www.linkedin.com/in/asha-rao","asha@example.com","Example Systems","Software Engineer, Platform","12 Nov 2026"\r\n' +
    '"Asha","Rao","https://www.linkedin.com/in/asha-rao","asha@example.com","Example Systems","Software Engineer, Platform","12 Nov 2026"\r\n';
  const report = contacts.importLinkedInConnections(csv);
  assert.equal(report.created, 1);
  assert.equal(report.updated, 1);
  assert.equal(report.errors.length, 0);
  const [contact] = contacts.listContacts({ company: "Example Systems" });
  assert.equal(contact.name, "Asha Rao");
  assert.equal(contact.title, "Software Engineer, Platform");
  assert.equal(contact.relationship, "first_degree");
  assert.equal(contact.verification, "needs_review");
  assert.equal(contact.source, "linkedin_export");
});

test("referral ranking explains company, relationship, role and verification evidence", () => {
  contacts.createContact({
    name: "Mira Shah", company: "Target Labs", title: "Talent Acquisition Partner",
    email: "mira@target.example", relationship: "first_degree", verification: "verified",
  });
  contacts.createContact({
    name: "Dev Kumar", company: "Target Labs India", title: "Software Engineer",
    profileUrl: "https://example.test/dev", relationship: "unknown", verification: "unverified",
  });
  const ranked = contacts.recommendReferralContacts("Target Labs", "Backend Engineer");
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].contact.name, "Mira Shah");
  assert.equal(ranked[0].confidence, "high");
  assert.ok(ranked[0].reasons.some((x: string) => x.includes("Recruiting")));
  assert.ok(ranked[0].reasons.some((x: string) => x.includes("first degree")));
  assert.ok(ranked[0].score > ranked[1].score);
});

test("update contact rejects duplicate email and invalid relationship", () => {
  const a = contacts.createContact({ name: "One Person", company: "One Co", email: "one@example.com" }).contact;
  contacts.createContact({ name: "Two Person", company: "Two Co", email: "two@example.com" });
  assert.throws(() => contacts.updateContact(a.id, { email: "two@example.com" }), /already belongs/);
  assert.throws(() => contacts.updateContact(a.id, { relationship: "friend" as any }), /Unknown relationship/);
});

test("outreach can retain a link to the contact record", () => {
  const c = contacts.createContact({ name: "Asha Rao", company: "Example Systems" }).contact;
  const row = outreach.draftOutreach({
    company: "Example Systems", contactId: c.id, person: c.name, role: c.title,
    channel: "email", message: "I read your team's launch note and built a related project.",
  });
  assert.equal(row.contactId, c.id);
  assert.equal(outreach.listOutreach()[0].contactId, c.id);
});
