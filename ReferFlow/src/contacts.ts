import { getDb } from "./db.js";
import type {
  Contact, ContactRelationship, ContactSource, ContactVerification, ReferralRecommendation,
} from "./types.js";

type Row = Record<string, any>;
const now = () => new Date().toISOString();

const RELATIONSHIPS: ContactRelationship[] = ["first_degree", "alumni", "worked_with", "introduced", "met", "unknown"];
const SOURCES: ContactSource[] = ["linkedin_export", "manual", "gmail_import", "public_research"];
const VERIFICATIONS: ContactVerification[] = ["verified", "unverified", "needs_review"];

function clean(v: unknown): string | undefined {
  if (v == null) return undefined;
  const s = String(v).trim();
  return s || undefined;
}
function validEmail(v?: string): string | undefined {
  if (!v) return undefined;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Error(`Invalid email address: ${v}`);
  return v.toLowerCase();
}
function validUrl(v?: string): string | undefined {
  if (!v) return undefined;
  let u: URL;
  try { u = new URL(v); } catch { throw new Error(`Invalid profile URL: ${v}`); }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("Profile URL must use http or https");
  return u.toString();
}
function rowToContact(r: Row): Contact {
  return {
    id: Number(r.id), name: r.name, company: r.company, title: r.title ?? undefined,
    email: r.email ?? undefined, profileUrl: r.profile_url ?? undefined, location: r.location ?? undefined,
    source: r.source, relationship: r.relationship, verification: r.verification,
    connectedOn: r.connected_on ?? undefined, notes: r.notes ?? undefined,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function getById(id: number): Contact | undefined {
  const r = getDb().prepare("SELECT * FROM contacts WHERE id = ?").get(id) as Row | undefined;
  return r ? rowToContact(r) : undefined;
}

export interface ContactInput {
  name: string;
  company: string;
  title?: string;
  email?: string;
  profileUrl?: string;
  location?: string;
  source?: ContactSource;
  relationship?: ContactRelationship;
  verification?: ContactVerification;
  connectedOn?: string;
  notes?: string;
}

/** Create or reconcile one person. Exact profile URL/email are the only automatic deduplication keys. */
export function createContact(input: ContactInput): { contact: Contact; created: boolean } {
  const name = clean(input.name);
  const company = clean(input.company);
  if (!name || !company) throw new Error("A contact needs both a name and a company");
  const email = validEmail(clean(input.email));
  const profileUrl = validUrl(clean(input.profileUrl));
  const source = input.source ?? "manual";
  const relationship = input.relationship ?? "unknown";
  const verification = input.verification ?? "unverified";
  if (!SOURCES.includes(source)) throw new Error(`Unknown contact source: ${source}`);
  if (!RELATIONSHIPS.includes(relationship)) throw new Error(`Unknown relationship: ${relationship}`);
  if (!VERIFICATIONS.includes(verification)) throw new Error(`Unknown verification status: ${verification}`);

  const d = getDb();
  const byUrl = profileUrl
    ? d.prepare("SELECT * FROM contacts WHERE lower(profile_url) = lower(?)").get(profileUrl) as Row | undefined
    : undefined;
  const byEmail = email
    ? d.prepare("SELECT * FROM contacts WHERE lower(email) = lower(?)").get(email) as Row | undefined
    : undefined;
  if (byUrl && byEmail && byUrl.id !== byEmail.id) {
    throw new Error("The profile URL and email match two different contacts. Resolve the duplicate before importing.");
  }
  const existing = byUrl ?? byEmail;
  const t = now();
  if (existing) {
    // Imported data fills gaps but never silently overwrites a user's existing values.
    const patch = {
      name: existing.name || name, company: existing.company || company,
      title: existing.title || clean(input.title) || null,
      email: existing.email || email || null, profile_url: existing.profile_url || profileUrl || null,
      location: existing.location || clean(input.location) || null,
      connected_on: existing.connected_on || clean(input.connectedOn) || null,
      notes: existing.notes || clean(input.notes) || null,
      relationship: existing.relationship === "unknown" ? relationship : existing.relationship,
      verification: existing.verification === "unverified" ? verification : existing.verification,
      updated_at: t,
    };
    d.prepare(`UPDATE contacts SET name=?, company=?, title=?, email=?, profile_url=?, location=?,
      connected_on=?, notes=?, relationship=?, verification=?, updated_at=? WHERE id=?`)
      .run(patch.name, patch.company, patch.title, patch.email, patch.profile_url, patch.location,
        patch.connected_on, patch.notes, patch.relationship, patch.verification, patch.updated_at, existing.id);
    return { contact: getById(Number(existing.id))!, created: false };
  }

  const result = d.prepare(`INSERT INTO contacts
    (name, company, title, email, profile_url, location, source, relationship, verification, connected_on, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(name, company, clean(input.title) ?? null, email ?? null, profileUrl ?? null, clean(input.location) ?? null,
      source, relationship, verification, clean(input.connectedOn) ?? null, clean(input.notes) ?? null, t, t);
  return { contact: getById(Number(result.lastInsertRowid))!, created: true };
}

export function updateContact(id: number, patch: Partial<ContactInput>): Contact {
  const current = getById(id);
  if (!current) throw new Error(`No contact with id ${id}`);
  const allowed = new Set(["name", "company", "title", "email", "profileUrl", "location", "relationship", "verification", "connectedOn", "notes"]);
  for (const key of Object.keys(patch)) if (!allowed.has(key)) throw new Error(`Cannot update contact field: ${key}`);
  const next = {
    name: patch.name === undefined ? current.name : clean(patch.name),
    company: patch.company === undefined ? current.company : clean(patch.company),
    title: patch.title === undefined ? current.title : clean(patch.title),
    email: patch.email === undefined ? current.email : validEmail(clean(patch.email)),
    profileUrl: patch.profileUrl === undefined ? current.profileUrl : validUrl(clean(patch.profileUrl)),
    location: patch.location === undefined ? current.location : clean(patch.location),
    relationship: patch.relationship ?? current.relationship,
    verification: patch.verification ?? current.verification,
    connectedOn: patch.connectedOn === undefined ? current.connectedOn : clean(patch.connectedOn),
    notes: patch.notes === undefined ? current.notes : clean(patch.notes),
  };
  if (!next.name || !next.company) throw new Error("A contact needs both a name and a company");
  if (!RELATIONSHIPS.includes(next.relationship)) throw new Error(`Unknown relationship: ${next.relationship}`);
  if (!VERIFICATIONS.includes(next.verification)) throw new Error(`Unknown verification status: ${next.verification}`);
  const emailOwner = next.email ? getDb().prepare("SELECT id FROM contacts WHERE lower(email)=lower(?) AND id<>?").get(next.email, id) as Row | undefined : undefined;
  const urlOwner = next.profileUrl ? getDb().prepare("SELECT id FROM contacts WHERE lower(profile_url)=lower(?) AND id<>?").get(next.profileUrl, id) as Row | undefined : undefined;
  if (emailOwner || urlOwner) throw new Error("That email or profile URL already belongs to another contact.");
  getDb().prepare(`UPDATE contacts SET name=?, company=?, title=?, email=?, profile_url=?, location=?,
    relationship=?, verification=?, connected_on=?, notes=?, updated_at=? WHERE id=?`)
    .run(next.name, next.company, next.title ?? null, next.email ?? null, next.profileUrl ?? null,
      next.location ?? null, next.relationship, next.verification, next.connectedOn ?? null, next.notes ?? null, now(), id);
  return getById(id)!;
}

export function listContacts(filter: { company?: string; query?: string; relationship?: ContactRelationship } = {}): Contact[] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.company?.trim()) { where.push("lower(company) LIKE ?"); args.push(`%${filter.company.trim().toLowerCase()}%`); }
  if (filter.relationship) { where.push("relationship = ?"); args.push(filter.relationship); }
  if (filter.query?.trim()) {
    where.push("(lower(name) LIKE ? OR lower(company) LIKE ? OR lower(title) LIKE ? OR lower(email) LIKE ?)");
    const q = `%${filter.query.trim().toLowerCase()}%`;
    args.push(q, q, q, q);
  }
  const sql = `SELECT * FROM contacts ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY lower(company), lower(name) LIMIT 1000`;
  return (getDb().prepare(sql).all(...args) as Row[]).map(rowToContact);
}

function companyKey(v: string): string {
  return v.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim()
    .replace(/\b(inc|llc|ltd|limited|corp|corporation|technologies|technology|labs|private|pvt)\b/g, "")
    .replace(/\s+/g, " ").trim();
}

/** A transparent prioritization heuristic, not a prediction that somebody will refer the user. */
export function recommendReferralContacts(company: string, role?: string): ReferralRecommendation[] {
  const target = companyKey(company);
  if (!target) throw new Error("Company is required");
  const candidates = listContacts({ company });
  return candidates.map(contact => {
    const current = companyKey(contact.company);
    const exact = current === target;
    const a = new Set(current.split(" ").filter(Boolean));
    const b = new Set(target.split(" ").filter(Boolean));
    const smaller = a.size <= b.size ? a : b;
    const larger = a.size <= b.size ? b : a;
    const partial = !exact && smaller.size > 0 && [...smaller].every(token => larger.has(token));
    let score = exact ? 55 : partial ? 35 : 0;
    const reasons: string[] = [];
    if (exact) reasons.push("Works at the target company");
    else if (partial) reasons.push("Company name is a partial match; verify the entity");
    const relationPoints: Record<ContactRelationship, number> = {
      first_degree: 20, worked_with: 20, alumni: 16, introduced: 14, met: 10, unknown: 0,
    };
    const rel = relationPoints[contact.relationship];
    score += rel;
    if (rel) reasons.push(`Relationship evidence: ${contact.relationship.replace(/_/g, " ")}`);
    const t = (contact.title ?? "").toLowerCase();
    const targetRole = (role ?? "").toLowerCase();
    if (/\b(recruit|talent acquisition|people partner)\b/.test(t)) { score += 12; reasons.push("Recruiting or talent role"); }
    else if (/\b(hiring manager|engineering manager|director|team lead|manager)\b/.test(t)) { score += 10; reasons.push("Potential hiring decision-maker"); }
    else if (/\b(software|developer|engineer|sdet|qa|technical)\b/.test(t)) { score += 8; reasons.push("Technical team member"); }
    else if (targetRole && t.includes(targetRole)) { score += 8; reasons.push("Title aligns with target role"); }
    if (contact.verification === "verified") { score += 5; reasons.push("Source marked verified"); }
    if (contact.email || contact.profileUrl) { score += 3; reasons.push("Contact route available"); }
    score = Math.min(100, score);
    const confidence: ReferralRecommendation["confidence"] =
      exact && contact.relationship !== "unknown" && contact.verification === "verified"
        ? "high" : exact || partial ? "medium" : "low";
    return { contact, score, confidence, reasons };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.contact.name.localeCompare(b.contact.name));
}

/** CSV parser supporting quoted commas, escaped quotes, CRLF and embedded newlines. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell.length === 0) quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell.length || row.length) { row.push(cell.replace(/\r$/, "")); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}

export interface ContactImportReport { created: number; updated: number; skipped: number; errors: string[] }

/** Import LinkedIn's own Connections.csv export; it does not log in to or scrape LinkedIn. */
export function importLinkedInConnections(csv: string): ContactImportReport {
  if (!csv.trim()) throw new Error("CSV file is empty");
  const rows = parseCsv(csv);
  if (rows.length < 2) throw new Error("CSV needs a header row and at least one connection");
  const headers = rows[0].map(h => h.trim().toLowerCase());
  const col = (...names: string[]) => headers.findIndex(h => names.includes(h));
  const first = col("first name"), last = col("last name"), url = col("url", "profile url");
  const email = col("email address", "email"), company = col("company"), title = col("position", "title");
  const connected = col("connected on");
  if (first < 0 || last < 0 || company < 0 || title < 0 || url < 0) {
    throw new Error("This does not look like LinkedIn Connections.csv. Expected First Name, Last Name, URL, Company and Position columns.");
  }
  const report: ContactImportReport = { created: 0, updated: 0, skipped: 0, errors: [] };
  for (const [i, row] of rows.slice(1).entries()) {
    const name = [row[first], row[last]].map(x => (x ?? "").trim()).filter(Boolean).join(" ");
    const org = (row[company] ?? "").trim();
    if (!name || !org) { report.skipped++; continue; }
    try {
      const result = createContact({
        name, company: org, title: row[title], profileUrl: row[url], email: email >= 0 ? row[email] : undefined,
        connectedOn: connected >= 0 ? row[connected] : undefined,
        source: "linkedin_export", relationship: "first_degree", verification: "needs_review",
        notes: "Imported from the user's LinkedIn Connections.csv export. Verify current role before outreach.",
      });
      if (result.created) report.created++; else report.updated++;
    } catch (e) {
      report.errors.push(`Row ${i + 2}: ${e instanceof Error ? e.message : String(e)}`);
      if (report.errors.length >= 50) break;
    }
  }
  return report;
}
