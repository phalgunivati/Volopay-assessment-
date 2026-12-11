import { scanOpenJobs } from "./db.js";
import { loadProfile, loadResume } from "./profile.js";
import type {
  CareerLevel,
  EligibilityLabel,
  Job,
  MatchAssessment,
  MatchResult,
  Profile,
  Resume,
  RoleFunction,
} from "./types.js";

const STOP = new Set(("a an and are as at be by for from has have in is it of on or our that the their this to we with you your will " +
  "can all any not but if more most other such than then them they who what when where which while about across into over per via " +
  "experience work working team teams role company years year strong ability skills including etc using use new help build building " +
  "looking join us job position candidate responsibilities requirements qualifications benefits equal opportunity employer").split(" "));

const LEVEL_WORDS = new Set(["intern", "internship", "interns", "trainee", "apprentice", "junior", "jr", "entry", "graduate", "grad", "new", "associate", "senior", "sr", "staff", "principal", "lead", "manager", "director", "vp", "vice", "president", "avp"]);

const stem = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const tokens = (s: string) => (s.toLowerCase().match(/[a-z0-9][a-z0-9+#.]*[a-z0-9+#]|[a-z0-9]/g) ?? []).map(stem);
const sig = (s: string) => tokens(s).filter(t => !STOP.has(t) && t.length > 1);
const list = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === "string" && v ? [v] : []);

interface WeightedKeyword { phrase: string; toks: string[]; weight: number }

interface Ctx {
  titles: string[][];
  titlesInferred: boolean;
  keywords: WeightedKeyword[];
  bulletTerms: string[];
  locations: string[];
  userRegions: Set<string>;
  userGradYears: number[];
  userHighestDegree: "bachelor" | "master" | "phd" | "unknown";
  workAuthCountry?: string;
  workAuthorized?: boolean;
  workAuthorizedUS?: boolean;
  remoteOk: boolean;
  seniority: number[];
  earlyCareerOnly: boolean;
  excludeCompanies: string[];
  excludeKeywords: string[];
  paidOnly: boolean;
  minSalary?: number;
  minSalaryCurrency?: string;
  minSalaryPeriod: "annual" | "monthly" | "hourly";
  minInternshipStipend?: number;
  minInternshipStipendCurrency?: string;
  minInternshipStipendPeriod: "monthly" | "annual";
  willingToRelocate?: boolean;
  homeCities: string[];
  candidateCgpa?: number;
}

const HIGH_SIGNAL_KW = new Set(["c++17", "c++", "c", "python", "java", "typescript", "node.js", "fastapi", "postgresql", "mysql", "mongodb", "tcp/ip", "networking", "pcap", "multithreading", "docker", "cmake", "rest apis", "websockets", "playwright", "kubernetes", "rust", "go"]);
const LOW_SIGNAL_KW = new Set(["debugging", "unit testing", "integration testing", "api testing", "git", "html5", "css3", "javascript"]);

function keywordWeight(phrase: string): number {
  if (HIGH_SIGNAL_KW.has(phrase)) return 1.35;
  if (LOW_SIGNAL_KW.has(phrase)) return 0.65;
  return 1.0;
}

const CITY_ALIASES: Record<string, string> = {
  bangalore: "bengaluru", blr: "bengaluru", gurugram: "gurgaon", bombay: "mumbai",
  "new delhi": "delhi", "delhi ncr": "delhi", ncr: "delhi",
};

const INDIA_CITIES = new Set(["bengaluru", "bangalore", "blr", "hyderabad", "pune", "chennai", "mumbai", "bombay", "delhi", "gurgaon", "gurugram", "noida", "kolkata", "kochi", "kurnool", "ahmedabad", "karnataka", "maharashtra", "telangana", "tamil nadu", "uttar pradesh", "haryana"]);

function normLoc(s: string): string {
  let out = s.toLowerCase().replace(/\bu\.s\.a\.?/g, " usa ").replace(/\bu\.s\.?/g, " us ")
    .replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  for (const [alias, canon] of Object.entries(CITY_ALIASES)) {
    out = out.replace(new RegExp(`\\b${alias}\\b`, "g"), canon);
  }
  return out;
}

const REGION_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ["us", /\b(us|usa|united states|u s|nyc|new york|san francisco|sf|seattle|austin|boston|chicago|california|texas|washington|massachusetts|florida|illinois|colorado|arizona|oregon|utah|north carolina|new jersey|pennsylvania|michigan|ohio|minnesota|maryland|connecticut|americas?|north america)\b/],
  ["india", /\b(india|bengaluru|hyderabad|pune|chennai|mumbai|delhi|gurgaon|noida|kolkata|kochi|kurnool|karnataka|maharashtra|telangana|tamil nadu)\b/],
  ["uk", /\b(uk|united kingdom|england|london)\b/],
  ["eu", /\b(emea|europe|european|eu|cet|cest|germany|berlin|munich|hamburg|frankfurt|cologne|stuttgart|kassel|wuerselen|france|paris|lyon|spain|madrid|barcelona|portugal|lisbon|italy|milan|rome|netherlands|amsterdam|rotterdam|ireland|dublin|poland|warsaw|krakow|sweden|stockholm|norway|oslo|denmark|copenhagen|finland|helsinki|switzerland|zurich|winterthur|basel|geneva|austria|vienna|belgium|brussels|czech|prague|romania|bucharest)\b/],
  ["canada", /\b(canada|toronto|vancouver|montreal)\b/],
  ["apac", /\b(apac|singapore|japan|tokyo|korea|seoul|china|hong kong|taiwan|australia|sydney|melbourne|new zealand)\b/],
  ["latam", /\b(latam|latin america|brazil|argentina|mexico|colombia|chile|peru)\b/],
];
const GLOBAL_REMOTE = /\b(global|globally|worldwide|anywhere|earth)\b/;
const US_TEXT_RESTRICTION = /\b(us only|u\.?s\.? only|united states only|u\.?s\.? citizens?|us citizens? only|us work authorization required|authorized to work in the (?:us|u\.s\.|united states)|currently based in the united states|us-based candidates|no visa sponsorship)\b/i;

function regionsIn(text: string): Set<string> {
  const n = normLoc(text);
  const found = new Set<string>();
  for (const [region, re] of REGION_PATTERNS) if (re.test(n)) found.add(region);
  return found;
}

function canonCountry(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const n = normLoc(raw);
  if (/\b(us|usa|united states)\b/.test(n)) return "us";
  if (/\bindia\b/.test(n)) return "india";
  if (/\b(uk|united kingdom)\b/.test(n)) return "uk";
  return n;
}

function inferUserRegions(locations: string[], profile?: Profile): Set<string> {
  const out = new Set<string>();
  for (const l of locations) for (const r of regionsIn(l)) out.add(r);
  if (profile?.location) for (const r of regionsIn(profile.location)) out.add(r);
  const auth = canonCountry(profile?.workAuthorization?.country);
  if (auth && profile?.workAuthorization?.authorized !== false) out.add(auth);
  if (profile?.workAuthorizedUS) out.add("us");
  return out;
}

function inferHighestDegree(profile?: Profile, resume?: Resume): "bachelor" | "master" | "phd" | "unknown" {
  const text = [
    ...(profile?.education ?? []).map(e => `${e.degree ?? ""} ${e.discipline ?? ""}`),
    ...(resume?.education ?? []).map(e => `${e.degree ?? ""} ${e.details?.join(" ") ?? ""}`),
  ].join(" ").toLowerCase();
  if (/\b(ph\.?d|doctorate|doctoral)\b/.test(text)) return "phd";
  if (/\b(m\.?s\.?|m\.?tech|m\.?sc|master|mba)\b/.test(text)) return "master";
  if (/\b(b\.?e\.?|b\.?tech|b\.?s\.?|b\.?sc|bachelor|undergraduate)\b/.test(text)) return "bachelor";
  return "unknown";
}

function inferGradYears(profile?: Profile, resume?: Resume): number[] {
  const years = new Set<number>();
  for (const e of profile?.education ?? []) if (e.endYear) years.add(e.endYear);
  for (const e of resume?.education ?? []) {
    const m = /\b(20\d{2})\b/.exec(e.end ?? "");
    if (m) years.add(Number(m[1]));
  }
  return [...years];
}

function buildCtx(profile?: Profile, resume?: Resume): Ctx {
  const t = profile?.targets ?? {};
  let titles = list(t.titles).map(sig).filter(x => x.length);
  const inferred = titles.length === 0 && !!resume;
  if (inferred) titles = (resume!.experience ?? []).slice(0, 2).map(e => sig(e.title)).filter(x => x.length);

  const explicit = new Set<string>();
  for (const k of [...list(t.keywords), ...list(resume?.skills)]) {
    const phrase = k.toLowerCase().replace(/\s*\(.*\)\s*/g, " ").trim();
    if (phrase && phrase.length < 40) explicit.add(phrase);
  }
  const keywords = [...explicit]
    .map(phrase => ({ phrase, toks: tokens(phrase), weight: keywordWeight(phrase) }))
    .filter(k => k.toks.length);

  const freq = new Map<string, number>();
  for (const e of resume?.experience ?? []) for (const b of e.bullets ?? []) for (const w of sig(b)) {
    if (!/^\d/.test(w) && w.length > 3) freq.set(w, (freq.get(w) ?? 0) + 1);
  }
  const known = new Set(keywords.flatMap(k => k.toks));
  const bulletTerms = [...freq].filter(([w]) => !known.has(w)).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([w]) => w);

  let locations = list(t.locations).map(l => normLoc(l)).filter(Boolean);
  if (!locations.length && profile?.location) locations = [normLoc(profile.location.split(",")[0])].filter(Boolean);
  const homeCity = profile?.location ? normLoc(profile.location.split(",")[0]) : "";
  const homeCities = homeCity && !["india", "remote"].includes(homeCity) ? [homeCity] : [];

  const seniority = list(t.seniority).map(s => levelIndex(s)).filter((n): n is number => n !== undefined);
  const earlyCareerOnly = seniority.length > 0 && Math.max(...seniority) <= 1;

  return {
    titles,
    titlesInferred: inferred,
    keywords,
    bulletTerms,
    locations,
    userRegions: inferUserRegions(locations, profile),
    userGradYears: inferGradYears(profile, resume),
    userHighestDegree: inferHighestDegree(profile, resume),
    workAuthCountry: canonCountry(profile?.workAuthorization?.country),
    workAuthorized: profile?.workAuthorization?.authorized,
    workAuthorizedUS: profile?.workAuthorizedUS,
    remoteOk: t.remoteOk ?? true,
    seniority,
    earlyCareerOnly,
    excludeCompanies: list(t.excludeCompanies).map(c => c.toLowerCase()),
    excludeKeywords: list(t.excludeKeywords).map(c => c.toLowerCase()),
    paidOnly: Boolean(t.paidOnly),
    minSalary: t.minSalary,
    // Existing profiles used a USD-only floor. A new explicit empty value means "no currency selected".
    minSalaryCurrency: t.minSalaryCurrency === "" ? undefined : t.minSalaryCurrency ?? (t.minSalary ? "USD" : undefined),
    minSalaryPeriod: t.minSalaryPeriod ?? "annual",
    minInternshipStipend: t.minInternshipStipend,
    minInternshipStipendCurrency: t.minInternshipStipendCurrency,
    minInternshipStipendPeriod: t.minInternshipStipendPeriod ?? "monthly",
    willingToRelocate: profile?.willingToRelocate,
    homeCities,
    candidateCgpa: typeof profile?.academic?.cgpa === "number" && Number.isFinite(profile.academic.cgpa) ? profile.academic.cgpa : undefined,
  };
}

let last: { profile?: Profile; resume?: Resume; ctx: Ctx } | undefined;

/** listMatches scores thousands of jobs against the same profile; build the context once. */
function ctxFor(profile?: Profile, resume?: Resume): Ctx {
  if (!last || last.profile !== profile || last.resume !== resume) last = { profile, resume, ctx: buildCtx(profile, resume) };
  return last.ctx;
}

/** Map a user seniority target string to 0..5 scale. */
function levelIndex(s: string): number | undefined {
  const x = s.toLowerCase();
  if (/\b(intern|internship|interns|trainee|apprentice|co-?op)\b/.test(x)) return 0;
  if (/\b(junior|jr|entry|graduate|new grad|fresher|associate)\b/.test(x)) return 1;
  if (/\b(mid|mid-level|intermediate)\b/.test(x)) return 2;
  if (/\b(senior|sr|staff|principal)\b/.test(x)) return 3;
  if (/\b(lead|manager)\b/.test(x)) return 4;
  if (/\b(director|head|vp|vice president|avp|assistant vice president|chief|cto|ceo|coo)\b/.test(x)) return 5;
  return undefined;
}

const WORD_RE_CACHE = new Map<string, RegExp>();
const hasWord = (hay: string, needle: string) => {
  let re = WORD_RE_CACHE.get(needle);
  if (!re) {
    re = new RegExp(`(^|[^a-z0-9])${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`);
    WORD_RE_CACHE.set(needle, re);
  }
  return re.test(hay);
};

const normalizeCurrency = (value?: string) => {
  if (!value) return undefined;
  return ({ "$": "USD", "€": "EUR", "£": "GBP", "₹": "INR", "¥": "JPY" } as Record<string, string>)[value] ?? value.toUpperCase();
};
const money = (n: number, currency = "USD") => {
  try { return new Intl.NumberFormat("en-IN", { style: "currency", currency: normalizeCurrency(currency) ?? "USD", maximumFractionDigits: 0 }).format(n); }
  catch { return `${currency} ${Math.round(n).toLocaleString("en-IN")}`; }
};

/** Classify job role function independently from seniority. */
export function classifyRoleFunction(job: Pick<Job, "title" | "department" | "description">): RoleFunction {
  const t = `${job.title} ${job.department ?? ""}`.toLowerCase();
  const full = `${t} ${job.description.slice(0, 800)}`.toLowerCase();
  // Check explicit non-technical functions first unless title clearly names engineering/software.
  const nonTechOverride = /\b(business developer|technical support|customer support|sales engineer|solutions consultant|pre-?sales)\b/.test(t);
  const hasTechTitle = !nonTechOverride && /\b(software|developer|engineer|engineering|sde|swe|sdet|devops|sre|backend|front[- ]?end|full[- ]?stack|platform|infrastructure|systems?|security|cyber|network(?:ing)?|ai|ml|machine learning|data engineer|programmer|coder)\b/.test(t);
  if (!hasTechTitle && /\b(content|social media|talent acquisition|recruit(?:er|ing|ment)|human resources|\bhr\b|sales|marketing|brand|communications|editorial|design|investment banking|audit|finance|account executive|revenue ops|legal|compliance|operations|growth|campus crew|ambassador|business develop(?:er|ment)|learning experience|coordinator|support|surveillance|process associate)\b/.test(t)) {
    return "Other / Non-technical";
  }
  if (!hasTechTitle) return "Other / Non-technical";

  if (/\b(sdet|engineer in test|software.*test|qa engineer|quality assurance)\b/.test(t)) return "Software Testing / SDET";
  if (/\b(cyber|security engineer|infosec|appsec)\b/.test(t) || (/\bsecurity\b/.test(t) && /\b(anti-fraud|pen test|vulnerability|packet|ebpf)\b/.test(full))) return "Cybersecurity Engineering";
  if (/\b(network(?:ing)? engineer|packet|pcap|dpi|tcp\/ip|routing)\b/.test(t)) return "Networking";
  if (/\b(ai|ml|machine learning|deep learning|llm|rag|generative ai|ai researcher)\b/.test(t)) return "AI / ML Engineering";
  if (/\b(c\+\+|systems? engineer|linux system|embedded|kernel|firmware|gpu software|compiler|rust)\b/.test(t)) return "Systems / C / C++";
  if (/\b(devops|sre|site reliability|platform|infrastructure|cloud|data engineer)\b/.test(t)) return "Platform / Infrastructure";
  if (/\b(full[- ]?stack|fullstack)\b/.test(t)) return "Full-Stack Engineering";
  if (/\b(back[- ]?end|backend)\b/.test(t)) return "Backend Engineering";
  return "Software Engineering";
}

function extractRequiredYears(desc: string): number | undefined {
  const hits: number[] = [];
  for (const m of desc.matchAll(/\b(?:at least|minimum(?: of)?|requires?)?\s*(\d{1,2})\s*\+?\s*(?:-\s*\d{1,2}\s*)?(?:years?|yrs?)\s+(?:of\s+)?(?:[a-z]+\s+){0,4}(?:experience|software|engineering|development|coding|hands-on)/gi)) {
    const n = Number(m[1]);
    if (n > 0 && n <= 25) hits.push(n);
  }
  for (const m of desc.matchAll(/\b(\d{1,2})\+\s*(?:years?|yrs?)\b/gi)) {
    const n = Number(m[1]);
    if (n > 0 && n <= 25) hits.push(n);
  }
  return hits.length ? Math.min(...hits) : undefined;
}

/** Classify career level from title + required years in description. */
export function classifyCareerLevel(job: Pick<Job, "title" | "description">, seniorityTargets: number[]): {
  level: CareerLevel; numeric: number; fit: "fit" | "uncertain" | "mismatch"; requiredYears?: number; reason: string;
} {
  const t = job.title.toLowerCase();
  const d = job.description.toLowerCase();
  const requiredYears = extractRequiredYears(job.description);

  let level: CareerLevel = "regular";
  let numeric = 2;
  if (/\b(intern|internship|interns|co-?op)\b/.test(t)) { level = "internship"; numeric = 0; }
  else if (/\b(vice president|vp|assistant vice president|avp|director|head of|chief|cto|ceo|coo|manager|mgr\.?)\b/.test(t)) { level = "leadership"; numeric = 5; }
  else if (/\b(senior|sr\.?|staff|principal|distinguished|fellow|lead|architect|pmts|smts|lmts|sde[- ]?(?:iii|3)|engineer (?:iii|3)|l[5-9])\b/.test(t) || /\bvetted senior\b/.test(d)) { level = "senior"; numeric = 3; }
  else if (/\b(new grad|new graduate|college graduate|university grad|campus)\b/.test(t)) { level = "graduate"; numeric = 1; }
  else if (/\b(entry[- ]level|junior|jr\.?|sde[- ]?(?:i|1)\b|swe[- ]?(?:i|1)\b|engineer (?:i|1)\b|amts\b|trainee|apprentice|associate)\b/.test(t) || /(?:^|[\n|•*-])\s*trainee(?:\s*[-–:]|\b)/im.test(job.description)) { level = "entry"; numeric = 1; }
  else if (/\b(ii|2|iii|3|mid[- ]level|intermediate)\b/.test(t) || (requiredYears !== undefined && requiredYears >= 2)) {
    level = requiredYears !== undefined && requiredYears >= 5 ? "senior" : "experienced";
    numeric = level === "senior" ? 3 : 2;
  }

  if (requiredYears !== undefined && requiredYears >= 5 && numeric < 3) { level = "senior"; numeric = 3; }
  else if (requiredYears !== undefined && requiredYears >= 2 && numeric < 2) { level = "experienced"; numeric = 2; }

  if (!seniorityTargets.length) {
    return { level, numeric, fit: "fit", requiredYears, reason: `Role level: ${level}` };
  }
  const dist = Math.min(...seniorityTargets.map(s => Math.abs(s - numeric)));
  const earlyOnly = Math.max(...seniorityTargets) <= 1;
  if (dist === 0 || (earlyOnly && numeric <= 1)) {
    return { level, numeric, fit: "fit", requiredYears, reason: `Career level (${level}) matches target seniority` };
  }
  if (earlyOnly && level === "regular" && requiredYears === undefined) {
    return {
      level, numeric, fit: "uncertain", requiredYears,
      reason: job.description.length < 180
        ? `Experience not specified in short listing (${job.title})`
        : `Regular full-time title with unstated years of experience (${job.title})`,
    };
  }
  return {
    level, numeric, fit: "mismatch", requiredYears,
    reason: requiredYears !== undefined
      ? `Seniority mismatch (${level}; requires ${requiredYears}+ years)`
      : `Seniority mismatch (${job.title})`,
  };
}

/** Evaluate location compatibility without assuming US work authorization for non-US users. */
function evaluateLocation(job: Job, c: Ctx): { status: "compatible" | "uncertain" | "incompatible"; points: number; reason: string } {
  const locNorm = normLoc(job.location);
  const desc = job.description;
  const locRegions = regionsIn(job.location);
  const descUSRestricted = US_TEXT_RESTRICTION.test(desc);

  // Explicit city/country match against user targets (word-boundary, after Bengaluru/Bangalore alias normalization).
  const directHit = c.locations.find(l => l !== "remote" && (
    hasWord(locNorm, l) ||
    (l === "india" && [...INDIA_CITIES].some(city => hasWord(locNorm, normLoc(city))))
  ));

  if (directHit && !descUSRestricted) {
    return { status: "compatible", points: 15, reason: `Location matches ${directHit}` };
  }

  if (job.remote) {
    if (!c.remoteOk) return { status: "incompatible", points: -10, reason: "Remote, but profile prefers on-site" };
    if (descUSRestricted && !c.userRegions.has("us")) {
      return { status: "incompatible", points: -40, reason: "US-restricted remote role" };
    }
    if (GLOBAL_REMOTE.test(locNorm) && !descUSRestricted) {
      return { status: "compatible", points: 15, reason: "Remote (Global)" };
    }
    if (locRegions.size > 0) {
      const overlapsUser = [...locRegions].some(r => c.userRegions.has(r));
      if (overlapsUser) return { status: "compatible", points: 15, reason: "Remote in a region matching your targets" };
      return { status: "incompatible", points: -40, reason: `Remote only in ${job.location}` };
    }
    return { status: "uncertain", points: 6, reason: "Remote (region not stated)" };
  }

  if (!c.locations.length) return { status: "uncertain", points: 7, reason: "No target location filter set" };
  return { status: "incompatible", points: -40, reason: `Location (${job.location || "unspecified"}) is outside your targets` };
}

function evaluateGraduation(job: Job, c: Ctx): MatchAssessment["graduationEligibility"] {
  const text = `${job.title}\n${job.description}`;
  const reqPhd = /\b(ph\.?d|doctoral|doctorate)\b/i.test(job.title) || /\b(pursuing a ph\.?d|currently enrolled in a ph\.?d|ph\.?d\.?\s*(?:student|candidate|program))\b/i.test(job.description);
  if (reqPhd && c.userHighestDegree !== "phd") {
    return { status: "ineligible", requiredDegree: "PhD", reason: "Requires PhD enrollment/degree" };
  }
  const reqMasters = /\b(master'?s|m\.?tech|m\.?s\.?)\s+(?:student|degree|only|required)\b/i.test(job.description) && !/\bbachelor/i.test(job.description);
  if (reqMasters && c.userHighestDegree === "bachelor") {
    return { status: "ineligible", requiredDegree: "Master's", reason: "Requires Master's degree" };
  }
  const gradYears = [...text.matchAll(/\b(?:class|batch|graduat(?:ing|es|ion)|new grad(?:uate)?s?)\s*(?:of|in|:)?\s*(202[4-9])\b|\b(202[4-9])\s+(?:intern|grad|graduates?|batch)\b/gi)]
    .map(m => Number(m[1] || m[2]));
  if (gradYears.length && c.userGradYears.length) {
    const uniq = [...new Set(gradYears)];
    if (uniq.some(y => c.userGradYears.includes(y))) {
      return { status: "eligible", requiredYear: c.userGradYears.find(y => uniq.includes(y)), reason: `Matches expected graduation year (${uniq.join("/")})` };
    }
    return { status: "ineligible", requiredYear: uniq[0], reason: `Targets ${uniq.join("/")} graduates, not ${c.userGradYears.join("/")}` };
  }
  return { status: "uncertain", reason: "Graduation year/degree eligibility not stated" };
}

function evaluateWorkAuth(job: Job, locStatus: MatchAssessment["locationCompatibility"]["status"], c: Ctx): MatchAssessment["workAuthorizationStatus"] {
  const text = `${job.location} ${job.description}`;
  if (US_TEXT_RESTRICTION.test(text) || /\bus\b/i.test(job.location)) {
    if (c.workAuthCountry === "us" && c.workAuthorized !== undefined) return c.workAuthorized ? "authorized" : "unauthorized";
    if (c.workAuthorizedUS !== undefined) return c.workAuthorizedUS ? "authorized" : "unauthorized";
    return "unknown";
  }
  if (c.workAuthCountry && c.workAuthorized !== undefined) {
    const jobRegs = regionsIn(job.location);
    if (jobRegs.has(c.workAuthCountry)) return c.workAuthorized ? "authorized" : "unauthorized";
  }
  if (locStatus === "compatible" && c.workAuthCountry && c.workAuthorized !== undefined && regionsIn(job.location).has(c.workAuthCountry)) {
    return c.workAuthorized ? "authorized" : "unauthorized";
  }
  return "unknown";
}

function extractRequiredCgpa(desc: string): number | undefined {
  const patterns = [
    /\b(?:c?gpa)\s*(?:of|>=|≥|:|at least|minimum|above)?\s*(\d(?:\.\d+)?)\s*(?:and above|or above|\+|\/\s*(?:10|4))?/i,
    /\b(\d(?:\.\d+)?)\s*(?:and above|or above|\+)\s*c?gpa\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(desc);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0 && n <= 10) return n;
    }
  }
  return undefined;
}

function evaluateCgpa(job: Job, c: Ctx): NonNullable<MatchAssessment["cgpaEligibility"]> {
  const requiredCgpa = extractRequiredCgpa(job.description);
  if (requiredCgpa === undefined) return { status: "not_required", reason: "No CGPA threshold stated" };
  if (c.candidateCgpa === undefined) {
    return {
      status: "unknown", requiredCgpa,
      reason: `Requires CGPA ${requiredCgpa}+ (candidate CGPA not recorded)`,
    };
  }
  if (c.candidateCgpa < requiredCgpa) {
    return {
      status: "ineligible", requiredCgpa, candidateCgpa: c.candidateCgpa,
      reason: `Requires CGPA ${requiredCgpa}+ (profile records ${c.candidateCgpa})`,
    };
  }
  return {
    status: "eligible", requiredCgpa, candidateCgpa: c.candidateCgpa,
    reason: `Meets CGPA ${requiredCgpa}+ requirement (${c.candidateCgpa})`,
  };
}

function evaluateRelocation(
  job: Job,
  c: Ctx,
  locStatus: MatchAssessment["locationCompatibility"]["status"],
): NonNullable<MatchAssessment["relocationCompatibility"]> {
  if (locStatus === "incompatible") return { status: "incompatible", reason: `Outside target regions (${job.location || "unspecified"})` };
  if (job.remote && locStatus === "compatible") return { status: "local", reason: "Remote role does not require relocation" };
  const locNorm = normLoc(job.location);
  if (!c.homeCities.length || c.homeCities.some(city => hasWord(locNorm, city))) {
    return { status: "local", reason: "Matches your home city or no home city restriction" };
  }
  if (locStatus === "uncertain") return { status: "local", reason: "Location unspecified" };
  if (c.willingToRelocate === true) return { status: "relocation_ok", reason: `Outside home city (${job.location}); willing to relocate` };
  if (c.willingToRelocate === false) return { status: "incompatible", reason: `Requires relocation to ${job.location}; profile declines relocation` };
  return { status: "relocation_unset", reason: `Outside home city (${job.location}); relocation willingness not stated` };
}

function periodFactor(period: "annual" | "monthly" | "hourly"): number {
  return period === "monthly" ? 12 : period === "hourly" ? 2080 : 1;
}

function detectJobPayPeriod(job: Job): "annual" | "monthly" | "hourly" {
  const text = `${job.title} ${job.description}`;
  if (/(?:\$|USD|INR|₹|Rs\.?|EUR|€|£|GBP)\s*\d[\d,.kK]*(?:\s*[-–—]\s*(?:\$|USD|INR|₹|Rs\.?|EUR|€|£|GBP)?\s*\d[\d,.kK]*)?\s*(?:\/\s*(?:h|hr|hour)\b|per\s+hour|hourly)/i.test(text)) {
    return "hourly";
  }
  if (/(?:\$|USD|INR|₹|Rs\.?|EUR|€|£|GBP)\s*\d[\d,.kK]*(?:\s*[-–—]\s*(?:\$|USD|INR|₹|Rs\.?|EUR|€|£|GBP)?\s*\d[\d,.kK]*)?\s*(?:\/\s*(?:mo|month)\b|per\s+month|monthly|stipend\s*\/\s*mo)/i.test(text)) {
    return "monthly";
  }
  if (job.ats === "remotive" && (job.salaryMax ?? job.salaryMin ?? 0) > 0 && (job.salaryMax ?? job.salaryMin ?? 0) < 15000 && job.employmentType === "contract") {
    return "monthly";
  }
  return "annual";
}

function extractInlineComp(text: string): { amount: number; currency?: string; period: "annual" | "monthly" | "hourly" } | undefined {
  const mMonthly = /(USD|INR|₹|Rs\.?|\$|EUR|€|£|GBP)\s*([\d,]+(?:\.\d+)?)\s*(?:\/\s*(?:mo|month)|per\s+month|monthly)/i.exec(text);
  if (mMonthly) {
    const n = Number(mMonthly[2].replace(/,/g, ""));
    if (Number.isFinite(n) && n > 0) return { amount: n, currency: normalizeCurrency(mMonthly[1].replace(/\.$/, "")) ?? mMonthly[1], period: "monthly" };
  }
  const mLpa = /(?:₹|INR\s*)?(\d+(?:\.\d+)?)\s*(?:-\s*(\d+(?:\.\d+)?)\s*)?(?:LPA|lakhs?(?:\s+per\s+annum|\s+p\.?a\.?))/i.exec(text);
  if (mLpa) {
    const val = Number(mLpa[2] || mLpa[1]) * 100_000;
    if (Number.isFinite(val) && val > 0) return { amount: val, currency: "INR", period: "annual" };
  }
  const mAny = /(?:\$|USD|INR|₹|Rs\.?|EUR|€|£|GBP)\s*\d[\d,.]*(?:\s*(?:k|K|M|L|LPA|lac|lakh|\/hr|\/month|per month))?/i.exec(text);
  if (mAny) return { amount: 0, period: "annual" };
  return undefined;
}

function evaluateCompensation(job: Job): {
  status: MatchAssessment["compensationStatus"];
  top?: number;
  currency?: string;
  period: "annual" | "monthly" | "hourly";
} {
  if (/\b(unpaid|voluntary internship|no compensation|without pay)\b/i.test(`${job.title} ${job.description}`)) {
    return { status: "unpaid", period: "annual" };
  }
  const period = detectJobPayPeriod(job);
  const top = job.salaryMax ?? job.salaryMin;
  if (top && top > 0) {
    return { status: "disclosed_paid", top, currency: job.salaryCurrency, period };
  }
  const inline = extractInlineComp(job.description);
  if (inline) {
    return {
      status: "disclosed_paid",
      top: inline.amount > 0 ? inline.amount : undefined,
      currency: inline.currency,
      period: inline.period,
    };
  }
  return { status: "not_disclosed", period: "annual" };
}

export function scoreJob(job: Job, profile: Profile | undefined, resume: Resume | undefined): MatchResult {
  const c = ctxFor(profile, resume);
  const reasons: string[] = [];
  const titleLow = job.title.toLowerCase();
  const textLow = `${job.title} ${job.department ?? ""} ${job.description}`.toLowerCase();

  const roleFunction = classifyRoleFunction(job);
  const career = classifyCareerLevel(job, c.seniority);
  const opportunityType: "internship" | "full_time" = career.level === "internship" ? "internship" : "full_time";
  const isInternship = opportunityType === "internship";
  const loc = evaluateLocation(job, c);
  const relocation = evaluateRelocation(job, c, loc.status);
  const grad = evaluateGraduation(job, c);
  const cgpa = evaluateCgpa(job, c);
  const workAuth = evaluateWorkAuth(job, loc.status, c);
  const comp = evaluateCompensation(job);
  const compStatus = comp.status;
  const retrievalStatus: "complete" | "incomplete_stub" = job.descriptionComplete ? "complete" : "incomplete_stub";

  // Hard exclusions
  const co = c.excludeCompanies.find(x => job.company.toLowerCase().includes(x));
  const kw = c.excludeKeywords.find(x => hasWord(textLow, x));
  if (co || kw) {
    const reason = co ? `Excluded company: ${co}` : `Contains excluded keyword: ${kw}`;
    return {
      job, score: 0, reasons: [reason],
      assessment: {
        technicalRelevance: 0,
        careerLevelRelevance: { level: career.level, fit: career.fit, requiredYears: career.requiredYears, reason: career.reason },
        roleFunction,
        opportunityType,
        locationCompatibility: { status: loc.status, reason: loc.reason },
        relocationCompatibility: relocation,
        workAuthorizationStatus: workAuth,
        compensationStatus: compStatus,
        graduationEligibility: grad,
        cgpaEligibility: cgpa,
        retrievalStatus,
        overallEligibility: "Confirmed ineligible",
        shortlistBucket: "rejected",
      },
    };
  }

  let techScore = 0;

  // Title (0..40) — do not reward non-technical jobs solely for sharing generic level words like "intern".
  const jt = new Set(sig(job.title));
  let bestTitle = 0;
  let bestTitleToks: string[] = [];
  const jtSeq = sig(job.title).join(" ");
  for (const tt of c.titles) {
    const domainToks = tt.filter(w => !LEVEL_WORDS.has(w));
    const domainHits = domainToks.filter(w => jt.has(w)).length;
    if (roleFunction === "Other / Non-technical" && domainToks.length > 0 && domainHits === 0) continue;
    let frac = tt.filter(w => jt.has(w)).length / tt.length;
    if (domainToks.length > 0 && domainHits === 0) frac = 0; // never match purely on "intern" / "new" / "graduate"
    if (frac === 1 && tt.length > 1 && !` ${jtSeq} `.includes(` ${tt.join(" ")} `)) frac = 0.75;
    if (frac > bestTitle) { bestTitle = frac; bestTitleToks = tt; }
  }
  if (bestTitle > 0) {
    const w = c.titlesInferred ? 24 : 40;
    techScore += w * (bestTitle === 1 ? 1 : bestTitle * bestTitle * 0.8);
    reasons.push(bestTitle === 1
      ? `Title matches ${c.titlesInferred ? "your recent role" : "a target title"} (${bestTitleToks.join(" ")})`
      : `Title partly matches (${Math.round(bestTitle * 100)}% of "${bestTitleToks.join(" ")}")`);
  } else if (c.titles.length) {
    reasons.push("Title does not match your targets");
  }
  if (roleFunction === "Other / Non-technical") {
    techScore = Math.min(techScore, 5);
    reasons.push(`Role function: ${roleFunction}`);
  }

  // Weighted keywords & skills (0..35)
  if ((c.keywords.length || c.bulletTerms.length) && roleFunction !== "Other / Non-technical") {
    const body = new Set(tokens(textLow));
    const titleToks = new Set(tokens(titleLow));
    let matched = 0;
    const hits: string[] = [];
    for (const k of c.keywords) {
      const ok = k.toks.length === 1 ? body.has(k.toks[0]) : textLow.includes(k.phrase);
      if (!ok) continue;
      matched += k.weight * (k.toks.every(t => titleToks.has(t)) ? 1.5 : 1);
      hits.push(k.phrase);
    }
    let bulletHits = 0;
    for (const w of c.bulletTerms) if (body.has(w)) bulletHits++;
    matched += bulletHits * 0.3;
    const denom = Math.min(Math.max(c.keywords.length, 4), 9);
    techScore += 35 * Math.min(1, matched / denom);
    if (hits.length) reasons.push(`Mentions ${hits.slice(0, 6).join(", ")}${hits.length > 6 ? ` and ${hits.length - 6} more` : ""}`);
    else if (bulletHits >= 3) reasons.push(`Shares ${bulletHits} terms with your resume bullets`);
  }

  const technicalRelevance = Math.min(100, Math.round((techScore / 75) * 100));
  let score = techScore;

  // Location & relocation compatibility (evaluated separately from legal work authorization)
  score += loc.points;
  reasons.push(loc.reason);
  if (relocation.status === "incompatible") {
    score -= 40;
    reasons.push(relocation.reason);
  } else if (relocation.status === "relocation_unset" || relocation.status === "relocation_ok") {
    reasons.push(relocation.reason);
  }

  // Retrieval limitation notice (HTTP 403/429 or incomplete ATS text is never evidence of ineligibility)
  if (retrievalStatus === "incomplete_stub") {
    reasons.push("Incomplete ATS description (retrieval limitation, not ineligibility)");
  }

  // Career-level / seniority & experience scoring
  if (c.seniority.length) {
    if (career.fit === "fit") {
      score += c.earlyCareerOnly ? 15 : 5;
      reasons.push(career.reason);
    } else if (career.fit === "uncertain") {
      score -= 4;
      reasons.push(career.reason);
    } else {
      const dist = Math.min(...c.seniority.map(s => Math.abs(s - career.numeric)));
      if (c.earlyCareerOnly) {
        score -= career.level === "leadership" ? 55 : career.level === "senior" ? 45 : 25;
      } else {
        score -= Math.min(15, dist * 7);
      }
      reasons.push(career.reason);
    }
  }

  // Degree / graduation eligibility & CGPA gate (CGPA only compared when candidate records one)
  if (grad.status === "ineligible") {
    score -= 45;
    reasons.push(grad.reason);
  } else if (grad.status === "eligible") {
    score += 5;
    reasons.push(grad.reason);
  }
  if (cgpa.status === "ineligible") {
    score -= 45;
    reasons.push(cgpa.reason);
  } else if (cgpa.status === "unknown" || cgpa.status === "eligible") {
    reasons.push(cgpa.reason);
  }

  // Unpaid internship penalty
  if (compStatus === "unpaid") {
    score -= 30;
    reasons.push("Unpaid or voluntary listing");
  }

  // Salary floor (full-time vs internship stipend evaluated separately; monthly vs annual normalized)
  let salaryMismatch = false;
  let compCurrencyMismatch = false;
  if (isInternship) {
    if (c.minInternshipStipend && c.minInternshipStipendCurrency) {
      const targetAnnual = c.minInternshipStipend * periodFactor(c.minInternshipStipendPeriod);
      const jobAnnual = comp.top ? comp.top * periodFactor(comp.period) : undefined;
      if (jobAnnual && normalizeCurrency(comp.currency) === normalizeCurrency(c.minInternshipStipendCurrency)) {
        if (jobAnnual < targetAnnual) {
          salaryMismatch = true;
          score -= 20;
          reasons.push(`Stipend up to ${money(comp.top!, comp.currency)}/${comp.period}, below internship floor`);
        } else {
          score += 5;
          reasons.push(`Internship stipend ${money(comp.top!, comp.currency)}/${comp.period} meets floor`);
        }
      } else if (jobAnnual) {
        compCurrencyMismatch = true;
        reasons.push(comp.currency
          ? `Stipend is reported in ${comp.currency}; your internship floor is ${c.minInternshipStipendCurrency}, so it was not compared`
          : "Stipend currency is not reported; internship floor was not compared");
      }
    } else if (c.paidOnly && compStatus === "not_disclosed") {
      reasons.push("Internship stipend not disclosed (paid status unknown)");
    } else if (compStatus === "disclosed_paid") {
      reasons.push("Internship compensation disclosed");
    }
  } else if (c.minSalary && !c.minSalaryCurrency) {
    reasons.push("Salary floor has no selected currency; it was not compared");
  } else if (c.minSalary && c.minSalaryCurrency) {
    const targetAnnual = c.minSalary * periodFactor(c.minSalaryPeriod);
    const jobAnnual = comp.top ? comp.top * periodFactor(comp.period) : undefined;
    if (jobAnnual && normalizeCurrency(comp.currency) === normalizeCurrency(c.minSalaryCurrency)) {
      if (jobAnnual < targetAnnual) {
        salaryMismatch = true;
        score -= 20;
        reasons.push(`Pays up to ${money(jobAnnual, comp.currency)}, below your ${money(targetAnnual, c.minSalaryCurrency)} floor`);
      } else {
        score += 5;
        reasons.push(`Pays up to ${money(jobAnnual, comp.currency)}`);
      }
    } else if (jobAnnual) {
      compCurrencyMismatch = true;
      reasons.push(comp.currency
        ? `Salary is reported in ${comp.currency}; your floor is ${c.minSalaryCurrency}, so it was not compared`
        : "Salary currency is not reported; your salary floor was not compared");
    } else if (c.paidOnly && compStatus === "not_disclosed") {
      reasons.push("Compensation not disclosed (paid status unknown)");
    }
  } else if (c.paidOnly && compStatus === "not_disclosed") {
    reasons.push("Compensation not disclosed (paid status unknown)");
  }

  // Recency (0..10)
  const posted = Date.parse(job.postedAt ?? job.firstSeen);
  if (!Number.isNaN(posted)) {
    const days = (Date.now() - posted) / 86400e3;
    const pts = days <= 3 ? 10 : days <= 7 ? 8 : days <= 14 ? 6 : days <= 30 ? 4 : days <= 60 ? 2 : 0;
    score += pts;
    if (days <= 7) reasons.push(`Posted ${Math.max(0, Math.round(days))} day${Math.round(days) === 1 ? "" : "s"} ago`);
  }

  // Non-technical jobs must not rank on location/seniority/recency alone when technical roles are targeted.
  if (roleFunction === "Other / Non-technical" && c.titles.length > 0 && technicalRelevance < 10) {
    score = Math.min(score, 15);
  }

  // Separate overall application eligibility (never conflated with technical score)
  let overallEligibility: EligibilityLabel;
  if (
    grad.status === "ineligible" ||
    cgpa.status === "ineligible" ||
    workAuth === "unauthorized" ||
    (loc.status === "compatible" && relocation.status === "incompatible" && c.willingToRelocate === false) ||
    compStatus === "unpaid" ||
    salaryMismatch ||
    (c.earlyCareerOnly && (career.level === "leadership" || career.level === "senior" || (career.requiredYears ?? 0) >= 3)) ||
    (US_TEXT_RESTRICTION.test(job.description) && !c.userRegions.has("us"))
  ) {
    overallEligibility = "Confirmed ineligible";
  } else if (loc.status === "incompatible" || career.fit === "mismatch") {
    overallEligibility = "Likely ineligible";
  } else if (
    loc.status === "uncertain" ||
    career.fit === "uncertain" ||
    retrievalStatus === "incomplete_stub" ||
    cgpa.status === "unknown" ||
    relocation.status === "relocation_unset" ||
    (c.paidOnly && compStatus !== "disclosed_paid") ||
    (!isInternship && c.minSalary && c.minSalaryCurrency && compStatus === "disclosed_paid" && compCurrencyMismatch)
  ) {
    overallEligibility = "Eligibility unclear";
  } else if (
    workAuth === "authorized" &&
    grad.status === "eligible" &&
    (cgpa.status === "eligible" || cgpa.status === "not_required") &&
    compStatus === "disclosed_paid" &&
    !compCurrencyMismatch
  ) {
    overallEligibility = "Confirmed eligible";
  } else if (workAuth === "authorized") {
    overallEligibility = "Likely eligible";
  } else {
    overallEligibility = "Potentially eligible";
  }

  const shortlistBucket: NonNullable<MatchAssessment["shortlistBucket"]> =
    overallEligibility === "Confirmed ineligible" || overallEligibility === "Likely ineligible"
      ? "rejected"
      : (overallEligibility === "Confirmed eligible" || overallEligibility === "Likely eligible") &&
        (!c.paidOnly || compStatus === "disclosed_paid") &&
        cgpa.status !== "unknown" &&
        relocation.status !== "relocation_unset" &&
        retrievalStatus === "complete"
        ? "verified"
        : "manual_review";

  return {
    job,
    score: Math.max(0, Math.min(100, Math.round(score))),
    reasons,
    assessment: {
      technicalRelevance,
      careerLevelRelevance: { level: career.level, fit: career.fit, requiredYears: career.requiredYears, reason: career.reason },
      roleFunction,
      opportunityType,
      locationCompatibility: { status: loc.status, reason: loc.reason },
      relocationCompatibility: relocation,
      workAuthorizationStatus: workAuth,
      compensationStatus: compStatus,
      graduationEligibility: grad,
      cgpaEligibility: cgpa,
      retrievalStatus,
      overallEligibility,
      shortlistBucket,
    },
  };
}

function normCompany(company: string): string {
  return company.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(inc|llc|ltd|limited|corp|corporation|technologies|technology|labs|private|pvt)\b/g, "")
    .replace(/\s+/g, " ").trim();
}

function normTitleForDup(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9+#]+/g, " ").replace(/\s+/g, " ").trim();
}

function extractReqId(job: Job): string | undefined {
  const m = /\bReq:\s*([A-Za-z0-9_-]+)/i.exec(job.description)
    ?? /[?&]gh_jid=(\d+)/i.exec(job.url)
    ?? /_([A-Z]*\d{5,}[A-Za-z0-9-]*)(?:[/?#]|$)/.exec(job.url);
  return m?.[1]?.toLowerCase();
}

function dedupeAndDiversify(matches: MatchResult[]): MatchResult[] {
  // 1. Collapse exact/cross-ATS duplicates (same company+title+reqId OR same company+title+normalized location).
  const groups = new Map<string, MatchResult[]>();
  for (const m of matches) {
    const comp = normCompany(m.job.company);
    const title = normTitleForDup(m.job.title);
    const req = extractReqId(m.job);
    const key = req ? `${comp}||${req}` : `${comp}||${title}||${normLoc(m.job.location)}`;
    const arr = groups.get(key) ?? [];
    arr.push(m);
    groups.set(key, arr);
  }
  const unique: MatchResult[] = [];
  for (const arr of groups.values()) {
    arr.sort((a, b) =>
      (Number(b.job.descriptionComplete) - Number(a.job.descriptionComplete)) ||
      (b.job.description.length - a.job.description.length) ||
      (b.score - a.score));
    const best = arr[0];
    if (arr.length > 1) {
      best.reasons = [...best.reasons, `Collapsed ${arr.length - 1} duplicate posting${arr.length > 2 ? "s" : ""}`];
      if (best.assessment) best.assessment.duplicateCount = arr.length - 1;
    }
    unique.push(best);
  }

  // 2. Per-company diversity reranking: keep top 2 roles per company unpenalized, apply -5 per extra (max -15).
  unique.sort((a, b) => b.score - a.score || (b.job.postedAt ?? "").localeCompare(a.job.postedAt ?? ""));
  const companyCount = new Map<string, number>();
  const diversified = unique.map(m => {
    const c = normCompany(m.job.company);
    const n = (companyCount.get(c) ?? 0) + 1;
    companyCount.set(c, n);
    if (n <= 2) return m;
    const penalty = Math.min(15, (n - 2) * 5);
    const adjusted = Math.max(0, m.score - penalty);
    return {
      ...m,
      score: adjusted,
      reasons: [...m.reasons, `Diversity adjustment (-${penalty}): ${m.job.company} already represented (#${n})`],
      assessment: m.assessment ? { ...m.assessment, diversityAdjusted: true } : undefined,
    };
  });
  return diversified.sort((a, b) => b.score - a.score || (b.job.postedAt ?? "").localeCompare(a.job.postedAt ?? ""));
}

const RETRIEVAL_PAGE_SIZE = 500;
const MAX_INDEX_SCAN = 50_000;
const MAX_RETAINED_MATCHES = 2000;

export interface MatchEvaluationStats {
  scanned: number;
  scoredPositive: number;
  excludedIneligible: number;
  retainedBeforeDedupe: number;
  uniqueAfterDedupe: number;
  returned: number;
}

/**
 * Search the full indexed open job set using bounded pagination, deduplicating before ranking
 * and keeping high-water memory bounded to MAX_RETAINED_MATCHES + one DB page.
 */
export function evaluateMatches(opts: {
  limit?: number;
  postedWithinDays?: number;
  minScore?: number;
  query?: string;
  includeIneligible?: boolean;
} = {}): { matches: MatchResult[]; stats: MatchEvaluationStats } {
  const profile = loadProfile();
  const resume = loadResume();
  const minScore = opts.minScore ?? 25;
  const seenIds = new Set<string>();
  let retained: MatchResult[] = [];
  let scoredPositive = 0;
  let excludedIneligible = 0;

  const scanned = scanOpenJobs(
    { query: opts.query, postedWithinDays: opts.postedWithinDays, pageSize: RETRIEVAL_PAGE_SIZE, maxRows: MAX_INDEX_SCAN },
    (page) => {
      for (const j of page) {
        if (seenIds.has(j.id)) continue;
        seenIds.add(j.id);
        const m = scoreJob(j, profile, resume);
        if (m.score < minScore || m.score <= 0) continue;
        scoredPositive++;
        if (!opts.includeIneligible && m.assessment?.overallEligibility === "Confirmed ineligible") {
          excludedIneligible++;
          continue;
        }
        retained.push(m);
      }
      if (retained.length > MAX_RETAINED_MATCHES * 2) {
        retained.sort((a, b) => b.score - a.score || (b.job.postedAt ?? "").localeCompare(a.job.postedAt ?? ""));
        retained = retained.slice(0, MAX_RETAINED_MATCHES);
      }
    },
  );

  const retainedBeforeDedupe = retained.length;
  const deduped = dedupeAndDiversify(retained).filter(m => m.score >= minScore && m.score > 0);
  const matches = deduped.slice(0, opts.limit ?? 25);
  return {
    matches,
    stats: {
      scanned,
      scoredPositive,
      excludedIneligible,
      retainedBeforeDedupe,
      uniqueAfterDedupe: deduped.length,
      returned: matches.length,
    },
  };
}

export function listMatches(opts: { limit?: number; postedWithinDays?: number; minScore?: number; query?: string } = {}): MatchResult[] {
  return evaluateMatches(opts).matches;
}
