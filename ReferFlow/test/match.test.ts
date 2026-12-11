import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-match-"));
const db = await import("../src/db.js");
const m = await import("../src/match.js");
const profile = await import("../src/profile.js");

const job = (id: string, title: string, o: any = {}) => ({
  id: `greenhouse:x:${id}`, ats: "greenhouse" as const, boardSlug: "x", company: o.company ?? "Co", title,
  location: "New York, NY", remote: false, description: "We build things with TypeScript and React.", url: "u", applyUrl: "u",
  postedAt: new Date().toISOString(), ...o,
});
const full = (j: any) => ({ ...j, firstSeen: "", lastSeen: "", open: true });

test("scoring: title, keywords, location, exclusions, seniority, salary", () => {
  const p = { firstName: "J", lastName: "D", email: "e", targets: {
    titles: ["Forward Deployed Engineer"], keywords: ["typescript", "react"], locations: ["New York"], remoteOk: true,
    excludeCompanies: ["Evil"], excludeKeywords: ["clearance"], minSalary: 150000, minSalaryCurrency: "USD", seniority: ["senior"] } };
  const good = m.scoreJob(full(job("1", "Senior Forward Deployed Engineer", { salaryMax: 200000, salaryCurrency: "USD" })), p, undefined);
  const wrongTitle = m.scoreJob(full(job("2", "Account Executive")), p, undefined);
  assert.ok(good.score >= 85, String(good.score));
  assert.ok(good.score > wrongTitle.score + 30);
  assert.ok(good.reasons.some(r => /Title matches/.test(r)));
  assert.equal(m.scoreJob(full(job("3", "Forward Deployed Engineer", { company: "Evil Corp" })), p, undefined).score, 0);
  assert.equal(m.scoreJob(full(job("4", "Forward Deployed Engineer", { description: "Needs clearance" })), p, undefined).score, 0);
  const junior = m.scoreJob(full(job("5", "Junior Forward Deployed Engineer")), p, undefined);
  assert.ok(junior.reasons.some(r => /Seniority mismatch/.test(r)));
  const low = m.scoreJob(full(job("6", "Senior Forward Deployed Engineer", { salaryMax: 90000, salaryCurrency: "USD" })), p, undefined);
  assert.ok(low.score < good.score - 20 && low.reasons.some(r => /floor/.test(r)));
  const far = m.scoreJob(full(job("7", "Senior Forward Deployed Engineer", { location: "Berlin" })), p, undefined);
  assert.ok(far.score < good.score - 10);
});

test("listMatches searches per target title and sorts", () => {
  db.upsertJobs([job("a", "Forward Deployed Engineer"), job("b", "Solutions Engineer", { description: "Python only" }),
    job("c", "Office Manager", { description: "Run the office" })]);
  for (let i = 0; i < 300; i++) db.upsertJobs([job(`f${i}`, `Warehouse Associate ${i}`, { description: "boxes" })]);
  profile.saveProfile({ firstName: "J", lastName: "D", email: "e", targets: { titles: ["Forward Deployed Engineer", "Solutions Engineer"], keywords: ["typescript"] } });
  const r = m.listMatches({ limit: 5 });
  assert.equal(r[0].job.title, "Forward Deployed Engineer");
  assert.ok(r.some(x => x.job.title === "Solutions Engineer"));
  assert.ok(!r.some(x => x.job.title === "Office Manager"));
  assert.ok(r.length <= 5);
  assert.equal(m.listMatches({ query: "warehouse", minScore: 0, limit: 1 }).length, 1);
});

test("scoreJob is defensive about resumes and targets with missing arrays", () => {
  const j = full(job("def", "Engineer"));
  const sloppyResume: any = { name: "J", experience: [{ company: "A", title: "Engineer" }, { company: "B", title: "Dev", bullets: null }] };
  assert.doesNotThrow(() => m.scoreJob(j, { firstName: "J", lastName: "D", email: "e", targets: { titles: "PM" as any, keywords: null as any } }, sloppyResume));
  assert.doesNotThrow(() => m.scoreJob(j, undefined, { name: "J" } as any));
});

test("location: off-target cities and foreign-only remote sink; title words must be in order", () => {
  const prof = { firstName: "A", lastName: "B", email: "a@b.c",
    targets: { titles: ["Product Engineer"], locations: ["New York", "Remote"], remoteOk: true } } as any;
  const mk = (id: string, title: string, location: string, remote: boolean) => ({
    id, ats: "greenhouse", boardSlug: "x", company: "X", title, location, remote, description: "",
    url: "u", applyUrl: "u", firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), open: true,
    descriptionComplete: true,
  }) as any;
  const s = (j: any) => m.scoreJob(j, prof, undefined).score;
  const nyc = s(mk("1", "Product Engineer", "New York, NY", false));
  const usRemote = s(mk("2", "Product Engineer", "Remote (US)", true));
  const ukRemote = s(mk("3", "Product Engineer", "UK - Remote", true));
  const berlin = s(mk("4", "Product Engineer", "Berlin, Germany", false));
  const security = s(mk("5", "Product Security Engineer", "New York, NY", false));
  assert.ok(nyc >= usRemote && usRemote > ukRemote + 30, `${nyc} ${usRemote} ${ukRemote}`);
  assert.ok(nyc > berlin + 30, `${nyc} ${berlin}`);
  assert.ok(nyc > security, `${nyc} ${security}`);
});


test("salary floor compares only the same reported currency", () => {
  const p = { firstName: "J", lastName: "D", email: "e", targets: {
    titles: ["Software Engineer"], locations: ["Bengaluru"], minSalary: 1800000, minSalaryCurrency: "INR",
  } };
  const base = job("inr", "Software Engineer", { location: "Bengaluru, India", salaryMax: 1500000, salaryCurrency: "INR" });
  const lowInr = m.scoreJob(full(base), p, undefined);
  assert.ok(lowInr.reasons.some(r => /below your/.test(r)));
  const usd = m.scoreJob(full(job("usd", "Software Engineer", { location: "Bengaluru, India", salaryMax: 1500000, salaryCurrency: "USD" })), p, undefined);
  assert.ok(usd.reasons.some(r => /not compared/.test(r)));
  const unknown = m.scoreJob(full(job("unknown", "Software Engineer", { location: "Bengaluru, India", salaryMax: 1500000 })), p, undefined);
  assert.ok(unknown.reasons.some(r => /currency is not reported/.test(r)));
});

test("phase 5: India geography normalization, remote regions, seniority, role functions, PhD gate, and eligibility labels", () => {
  const indiaStudent: any = {
    firstName: "Mohith", lastName: "A M", email: "m@example.com",
    location: "Bengaluru, Karnataka, India",
    education: [{ school: "PESCE", degree: "B.E.", discipline: "CSE", startYear: 2023, endYear: 2027 }],
    targets: {
      titles: ["Software Engineer Intern", "Backend Engineer Intern", "SDE Intern", "Software Engineer (New Graduate)", "Full-Stack Engineer", "Software Development Engineer"],
      keywords: ["C++17", "Python", "TypeScript", "Node.js", "PostgreSQL", "Docker"],
      locations: ["Bengaluru", "Karnataka", "India", "Remote"],
      remoteOk: true,
      seniority: ["intern", "entry", "junior"],
    },
  };
  const mk = (id: string, company: string, title: string, o: any = {}) => full({
    ...job(id, title, { company, location: "Bengaluru, Karnataka", remote: false, descriptionComplete: true, ...o }),
  });

  // 1. Bengaluru & Bangalore normalization + genuine software internship
  const rubrikWinter = m.scoreJob(mk("rubrik-1", "Rubrik", "Software Engineer (UI) - Winter Intern", {
    location: "Bangalore",
    description: "Software Engineer Intern working on React, TypeScript, and backend APIs.",
  }), indiaStudent, undefined);
  assert.equal(rubrikWinter.assessment?.roleFunction, "Software Engineering");
  assert.equal(rubrikWinter.assessment?.careerLevelRelevance.level, "internship");
  assert.equal(rubrikWinter.assessment?.locationCompatibility.status, "compatible");
  assert.equal(rubrikWinter.assessment?.workAuthorizationStatus, "unknown");
  assert.equal(rubrikWinter.assessment?.compensationStatus, "not_disclosed");
  assert.equal(rubrikWinter.assessment?.overallEligibility, "Potentially eligible");

  // 2. HackerRank AI Researcher Intern in Onsite in Bangalore
  const hrAi = m.scoreJob(mk("hr-ai", "HackerRank", "AI Researcher Intern", {
    location: "Onsite in Bangalore",
    description: "Build AI evaluation pipelines in Python and TypeScript.",
  }), indiaStudent, undefined);
  assert.equal(hrAi.assessment?.roleFunction, "AI / ML Engineering");
  assert.equal(hrAi.assessment?.careerLevelRelevance.level, "internship");
  assert.equal(hrAi.assessment?.locationCompatibility.status, "compatible");

  // 3. Content & Talent Acquisition internships must NOT receive technical internship scores
  const contentIntern = m.scoreJob(mk("groww-c", "Groww", "Content - Intern", {
    location: "Bengaluru, India", description: "Write social content and blog posts.",
  }), indiaStudent, undefined);
  const taIntern = m.scoreJob(mk("paytm-ta", "Paytm", "Talent Acquisition Intern - Bangalore", {
    location: "Bangalore, Karnataka", description: "Coordinate candidate interviews.",
  }), indiaStudent, undefined);
  assert.equal(contentIntern.assessment?.roleFunction, "Other / Non-technical");
  assert.equal(taIntern.assessment?.roleFunction, "Other / Non-technical");
  assert.ok(rubrikWinter.score > contentIntern.score + 30);
  assert.ok(rubrikWinter.score > taIntern.score + 30);

  // 4. US-only remote vs India-eligible remote vs Global remote
  const usRemote = m.scoreJob(mk("us-rem", "Marker Learning", "Full-Stack Engineer", {
    location: "Remote, US only", remote: true, salaryMin: 180000, salaryMax: 220000, salaryCurrency: "USD",
    description: "TypeScript, React, Node.js.",
  }), indiaStudent, undefined);
  const indiaRemote = m.scoreJob(mk("in-rem", "DocsDocs", "Backend Engineer", {
    location: "REMOTE (US or India)", remote: true,
    description: "Full-time remote role in TypeScript, Node.js, PostgreSQL. India: USD 1,500/month.",
  }), indiaStudent, undefined);
  const globalRemote = m.scoreJob(mk("gl-rem", "Enveritas", "Backend Software Engineer", {
    location: "Remote (Global)", remote: true, salaryMin: 135000, salaryMax: 155000, salaryCurrency: "USD",
    description: "Python, PostgreSQL, Docker.",
  }), indiaStudent, undefined);
  assert.equal(usRemote.assessment?.locationCompatibility.status, "incompatible");
  assert.equal(usRemote.assessment?.overallEligibility, "Likely ineligible");
  assert.equal(indiaRemote.assessment?.locationCompatibility.status, "compatible");
  assert.equal(indiaRemote.assessment?.compensationStatus, "disclosed_paid");
  assert.equal(globalRemote.assessment?.locationCompatibility.status, "compatible");
  assert.ok(indiaRemote.score > usRemote.score + 30);

  // 5. Senior 5+ years & AVP roles vs College Graduate Engineer & Incomplete Workday stub
  const senior5 = m.scoreJob(mk("sr-5", "Co", "Senior Software Engineer", {
    description: "Requires 5+ years of experience in Python and PostgreSQL.",
  }), indiaStudent, undefined);
  const avp = m.scoreJob(mk("avp-1", "Citi", "Java React Full Stack Engineer - Assistant Vice President", {
    location: "Pune Maharashtra India", description: "Lead enterprise Java React architecture.",
  }), indiaStudent, undefined);
  const gradIntel = m.scoreJob(mk("intel-grad", "Intel", "College Graduate Engineer", {
    location: "India, Bangalore", descriptionComplete: false,
    description: "College Graduate Engineer. Location: India, Bangalore. Req: JR0278171.",
  }), indiaStudent, undefined);
  assert.equal(senior5.assessment?.careerLevelRelevance.level, "senior");
  assert.equal(senior5.assessment?.careerLevelRelevance.requiredYears, 5);
  assert.equal(senior5.assessment?.overallEligibility, "Confirmed ineligible");
  assert.equal(avp.assessment?.careerLevelRelevance.level, "leadership");
  assert.equal(avp.assessment?.overallEligibility, "Confirmed ineligible");
  assert.equal(gradIntel.assessment?.careerLevelRelevance.level, "graduate");
  assert.equal(gradIntel.assessment?.overallEligibility, "Eligibility unclear");
  assert.ok(gradIntel.score > senior5.score + 20);
  assert.ok(gradIntel.score > avp.score + 20);

  // 6. Adobe 2027 Intern - Research PhD Intern must be marked Confirmed ineligible
  const adobePhd = m.scoreJob(mk("adobe-phd", "Adobe", "2027 Intern - Research PhD Intern", {
    location: "Bangalore", descriptionComplete: false,
    description: "2027 Intern - Research PhD Intern. Location: Bangalore. Req: R173016.",
  }), indiaStudent, undefined);
  assert.equal(adobePhd.assessment?.graduationEligibility.status, "ineligible");
  assert.equal(adobePhd.assessment?.graduationEligibility.requiredDegree, "PhD");
  assert.equal(adobePhd.assessment?.overallEligibility, "Confirmed ineligible");

  // 7. When India workAuthorization is explicitly provided, matching complete roles become Likely eligible
  const authedStudent = { ...indiaStudent, workAuthorization: { country: "India", authorized: true, sponsorshipRequired: false } };
  const authedRubrik = m.scoreJob(mk("rubrik-auth", "Rubrik", "Software Engineer (UI) - Winter Intern", {
    location: "Bangalore", description: "2027 batch B.E. Software Engineer Intern working on React and TypeScript.",
  }), authedStudent, undefined);
  assert.equal(authedRubrik.assessment?.workAuthorizationStatus, "authorized");
  assert.equal(authedRubrik.assessment?.graduationEligibility.status, "eligible");
  assert.equal(authedRubrik.assessment?.overallEligibility, "Likely eligible");
});

test("phase 5: 9th target title retrieval, cross-ATS deduplication, distinct req preservation, and company diversity", () => {
  // Insert 9th title match, cross-ATS duplicate, and 3 distinct ChipMaker requisitions
  db.upsertJobs([
    job("ninth-1", "Quantum Firmware Engineer", { company: "DeepCore", location: "Bengaluru, India", description: "C++17 and Linux firmware." }),
    job("dup-gh", "Backend Engineer Intern", { ats: "greenhouse", boardSlug: "acme", company: "Acme Systems", location: "Bengaluru, India", description: "Short stub" }),
    { ...job("dup-sr", "Backend Engineer Intern", { company: "Acme Systems", location: "Bangalore, India", description: "Full description: build Python and PostgreSQL APIs for distributed services." }), id: "smartrecruiters:acme:dup-sr", ats: "smartrecruiters" as const },
    job("req-1", "Cloud Software Development Engineer", { company: "ChipMaker", location: "India, Bangalore", description: "Cloud Software Development Engineer. Req: JR10001. Python Docker." }),
    job("req-2", "Cloud Software Development Engineer", { company: "ChipMaker", location: "India, Bangalore", description: "Cloud Software Development Engineer. Req: JR10002. Python Docker." }),
    job("req-3", "GPU Software Development Engineer", { company: "ChipMaker", location: "India, Bangalore", description: "GPU Software Development Engineer. Req: JR10003. C++17 Python." }),
  ]);

  profile.saveProfile({
    firstName: "M", lastName: "A", email: "m@a.co",
    location: "Bengaluru, Karnataka, India",
    targets: {
      titles: [
        "Title One", "Title Two", "Title Three", "Title Four",
        "Title Five", "Title Six", "Title Seven", "Title Eight",
        "Quantum Firmware Engineer",
        "Backend Engineer Intern",
        "Cloud Software Development Engineer",
        "GPU Software Development Engineer",
      ],
      keywords: ["C++17", "Python", "PostgreSQL", "Docker"],
      locations: ["Bengaluru", "India"],
      seniority: ["intern", "entry"],
    },
  });

  const res = m.listMatches({ limit: 20, minScore: 20 });
  assert.ok(res.some(x => x.job.title === "Quantum Firmware Engineer"), "9th target title must be retrieved");

  const acmeMatches = res.filter(x => x.job.company === "Acme Systems");
  assert.equal(acmeMatches.length, 1, "cross-ATS duplicate must collapse into 1 entry");
  assert.equal(acmeMatches[0].assessment?.duplicateCount, 1);

  const chipMatches = res.filter(x => x.job.company === "ChipMaker");
  assert.equal(chipMatches.length, 3, "distinct req IDs must NOT be merged");
  assert.ok(chipMatches.some(x => x.assessment?.diversityAdjusted), "3rd+ role from same employer receives diversity adjustment");
});

test("phase 7: paginated full-index retrieval recovers missed Phase 6 roles without 200-row truncation", () => {
  const now = Date.now();
  const batch: any[] = [];
  for (let i = 0; i < 260; i++) {
    batch.push(job(`in-pad-${i}`, `Platform QA Support Coordinator ${i}`, {
      company: `PadCorp${i}`, location: "Bengaluru, India", remote: false,
      description: "Internal coordination role in Bangalore.",
      postedAt: new Date(now - i * 60_000).toISOString(),
    }));
  }
  for (let i = 0; i < 400; i++) {
    batch.push(job(`eu-pad-${i}`, `Sales Manager ${i}`, {
      company: `EuroSales${i}`, location: "Berlin, Germany", remote: false,
      description: "Enterprise sales role.",
      postedAt: new Date(now - (300 + i) * 60_000).toISOString(),
    }));
  }
  // 3 missed Phase 6 roles sitting behind the 260+ India/global rows:
  batch.push(
    {
      ...job("2091165", "Full-Stack Developer", {
        company: "Fluence International, Inc.", location: "Worldwide", remote: true,
        employmentType: "contract", salaryMin: 3500, salaryMax: 5000, salaryCurrency: "USD",
        description: "Full-Stack Developer building React, Next.js, and AWS Lambda/ECS services.",
        descriptionComplete: true, postedAt: new Date(now - 700 * 60_000).toISOString(),
      }),
      id: "remotive:remotive:2091165", ats: "remotive" as const,
    },
    {
      ...job("50753656", "Full Stack, FDE, ML Eng, ML Researcher, DevOps", {
        company: "FAVSTAR TECH", location: "REMOTE (India/Japan)", remote: true,
        description: "Trainee - FDE. Share GitHub, HackerRank, and Kaggle links in application.",
        descriptionComplete: true, postedAt: new Date(now - 710 * 60_000).toISOString(),
      }),
      id: "hn:50716606:50753656", ats: "hn" as const,
    },
    {
      ...job("743999791095679", "Software Engineer", {
        company: "HackerRank", location: "Kurnool, AP, India", remote: true,
        employmentType: "Full-time",
        description: "Software Engineer at HackerRank. Location: Kurnool, AP, India. Function: Engineering.",
        descriptionComplete: false, postedAt: "2021-12-06T14:21:50.000Z",
      }),
      id: "smartrecruiters:hackerrank:743999791095679", ats: "smartrecruiters" as const,
    },
  );
  db.upsertJobs(batch);

  profile.saveProfile({
    firstName: "Mohith", lastName: "A M", email: "m@example.com",
    location: "Bengaluru, Karnataka, India",
    education: [{ school: "PESCE", degree: "B.E.", discipline: "CSE", startYear: 2023, endYear: 2027 }],
    targets: {
      titles: [
        "Software Engineer Intern", "Backend Engineer Intern", "SDE Intern",
        "Software Engineer (New Graduate)", "Full-Stack Engineer", "Software Development Engineer",
      ],
      keywords: ["C++17", "Python", "TypeScript", "Node.js", "PostgreSQL", "Docker", "React", "AWS"],
      locations: ["Bengaluru", "Karnataka", "India", "Remote"],
      remoteOk: true,
      seniority: ["intern", "entry", "junior"],
    },
  });

  const evalRes = m.evaluateMatches({ limit: 500, minScore: 20 });
  assert.ok(evalRes.stats.scanned >= 663, `Expected full scan >= 663 rows, got ${evalRes.stats.scanned}`);

  const byCompany = new Map(evalRes.matches.map(x => [x.job.company, x]));
  const fluence = byCompany.get("Fluence International, Inc.");
  const favstar = byCompany.get("FAVSTAR TECH");
  const hrKurnool = byCompany.get("HackerRank");

  assert.ok(fluence, "Fluence International must be recovered by full paginated scan");
  assert.equal(fluence!.assessment?.roleFunction, "Full-Stack Engineering");
  assert.equal(fluence!.assessment?.locationCompatibility.status, "compatible");
  assert.equal(fluence!.assessment?.compensationStatus, "disclosed_paid");
  assert.equal(fluence!.assessment?.overallEligibility, "Eligibility unclear");

  assert.ok(favstar, "FAVSTAR TECH must be recovered past >200 newer India rows");
  assert.equal(favstar!.assessment?.careerLevelRelevance.level, "entry");
  assert.equal(favstar!.assessment?.locationCompatibility.status, "compatible");
  assert.equal(favstar!.assessment?.compensationStatus, "not_disclosed");
  assert.equal(favstar!.assessment?.workAuthorizationStatus, "unknown");
  assert.notEqual(favstar!.assessment?.overallEligibility, "Confirmed eligible");

  assert.ok(hrKurnool, "HackerRank Kurnool must be retrieved via full paginated scan");
  assert.equal(hrKurnool!.assessment?.locationCompatibility.status, "compatible");
  assert.equal(hrKurnool!.assessment?.overallEligibility, "Eligibility unclear");
});

test("phase 7: separation of technical relevance, minSalary filter failure, LMTS/Florida rules, and Confirmed eligible guard", () => {
  const authedStudent: any = {
    firstName: "Mohith", lastName: "A M", email: "m@example.com",
    location: "Bengaluru, Karnataka, India",
    workAuthorization: { country: "India", authorized: true, sponsorshipRequired: false },
    education: [{ school: "PESCE", degree: "B.E.", discipline: "CSE", startYear: 2023, endYear: 2027 }],
    targets: {
      titles: ["Software Engineer Intern", "Full-Stack Engineer"],
      keywords: ["Python", "TypeScript", "React", "PostgreSQL", "Docker"],
      locations: ["Bengaluru", "India", "Remote"],
      remoteOk: true,
      seniority: ["intern", "entry"],
      minSalary: 1200000,
      minSalaryCurrency: "INR",
    },
  };

  // High technical relevance, but below configured full-time minSalary -> technicalRelevance stays high, overallEligibility = Confirmed ineligible
  const lowPayJob = {
    ...job("low-pay", "Junior Full-Stack Engineer", {
      company: "LowPayCo", location: "Bengaluru, India", salaryMin: 300000, salaryMax: 400000, salaryCurrency: "INR",
      description: "2027 batch B.E. Python, TypeScript, React, PostgreSQL, Docker.", descriptionComplete: true,
    }),
    firstSeen: "", lastSeen: "", open: true,
  };
  const lowPayMatch = m.scoreJob(lowPayJob, authedStudent, undefined);
  assert.ok((lowPayMatch.assessment?.technicalRelevance ?? 0) >= 60);
  assert.equal(lowPayMatch.assessment?.overallEligibility, "Confirmed ineligible");

  // Unknown compensation -> NOT Confirmed eligible (stays Likely eligible)
  const unpricedPaidMatch = m.scoreJob({
    ...lowPayJob, id: "greenhouse:x:unpriced", salaryMin: undefined, salaryMax: undefined, salaryCurrency: undefined,
  }, authedStudent, undefined);
  assert.equal(unpricedPaidMatch.assessment?.compensationStatus, "not_disclosed");
  assert.equal(unpricedPaidMatch.assessment?.overallEligibility, "Likely eligible");

  // All critical checks verified + disclosed compensation meeting floor -> Confirmed eligible
  const confirmedMatch = m.scoreJob({
    ...lowPayJob, id: "greenhouse:x:conf", salaryMin: 1400000, salaryMax: 1600000, salaryCurrency: "INR",
  }, authedStudent, undefined);
  assert.equal(confirmedMatch.assessment?.overallEligibility, "Confirmed eligible");

  // LMTS seniority & Remote Florida US detection
  const lmts = m.scoreJob({
    ...lowPayJob, id: "greenhouse:x:lmts", title: "Software Engineering LMTS", salaryMin: 5000000, salaryMax: 6000000,
  }, authedStudent, undefined);
  assert.equal(lmts.assessment?.careerLevelRelevance.level, "senior");
  assert.equal(lmts.assessment?.overallEligibility, "Confirmed ineligible");

  const flRemote = m.scoreJob({
    ...lowPayJob, id: "greenhouse:x:fl", title: "Full-Stack Engineer", location: "Remote, Florida", remote: true,
    salaryMin: 1500000, salaryMax: 1800000,
  }, authedStudent, undefined);
  assert.equal(flRemote.assessment?.locationCompatibility.status, "incompatible");

  // listMatches excludes Confirmed ineligible hard failures while keeping eligible roles
  db.upsertJobs([lowPayJob, { ...lowPayJob, id: "greenhouse:x:conf", company: "FairPayCo", salaryMin: 1400000, salaryMax: 1600000 }]);
  profile.saveProfile(authedStudent);
  const verifiedList = m.listMatches({ limit: 50, minScore: 20 });
  assert.ok(!verifiedList.some(x => x.job.company === "LowPayCo"), "below-minSalary role must not appear as verified match");
  assert.ok(verifiedList.some(x => x.job.company === "FairPayCo"));
});

test("phase 9: ₹25 LPA FT floor, internship stipend exemption, paidOnly vs unknown pay, CGPA, relocation vs auth, and stub retrieval", () => {
  const baseProfile: any = {
    firstName: "Mohith", lastName: "A M", email: "m@example.com",
    location: "Bengaluru, Karnataka, India",
    willingToRelocate: true,
    education: [{ school: "PESCE", degree: "B.E.", discipline: "CSE", startYear: 2023, endYear: 2027 }],
    targets: {
      titles: ["Software Engineer Intern", "Backend Engineer (New Graduate)", "Full-Stack Engineer", "Software Development Engineer"],
      keywords: ["Python", "TypeScript", "React", "PostgreSQL", "Docker"],
      locations: ["Bengaluru", "Karnataka", "India", "Remote"],
      remoteOk: true,
      paidOnly: true,
      minSalary: 2500000,
      minSalaryCurrency: "INR",
      minSalaryPeriod: "annual",
      seniority: ["intern", "entry", "junior"],
    },
  };
  const authedProfile: any = {
    ...baseProfile,
    workAuthorization: { country: "India", authorized: true, sponsorshipRequired: false },
  };
  const mkJob = (id: string, title: string, extra: any = {}) => ({
    ...job(id, title, {
      company: "TestCo", location: "Bengaluru, India", remote: false,
      description: "2027 batch B.E. role in Python, TypeScript, React, PostgreSQL, Docker.",
      descriptionComplete: true, ...extra,
    }),
    firstSeen: "", lastSeen: "", open: true,
  });

  // 1. Full-time ₹25 LPA threshold (annual + monthly normalization)
  const ftBelow = m.scoreJob(mkJob("ft-18", "Backend Engineer (New Graduate)", {
    salaryMin: 1800000, salaryMax: 2200000, salaryCurrency: "INR",
  }), authedProfile, undefined);
  assert.equal(ftBelow.assessment?.opportunityType, "full_time");
  assert.equal(ftBelow.assessment?.overallEligibility, "Confirmed ineligible");
  assert.equal(ftBelow.assessment?.shortlistBucket, "rejected");

  const ftMonthlyBelow = m.scoreJob(mkJob("ft-m150", "Backend Engineer (New Graduate)", {
    description: "2027 batch B.E. role. Compensation: INR 150,000/month. Python TypeScript React PostgreSQL.",
  }), authedProfile, undefined);
  assert.equal(ftMonthlyBelow.assessment?.overallEligibility, "Confirmed ineligible");
  assert.equal(ftMonthlyBelow.assessment?.shortlistBucket, "rejected");

  const ftMeets = m.scoreJob(mkJob("ft-28", "Backend Engineer (New Graduate)", {
    salaryMin: 2500000, salaryMax: 2800000, salaryCurrency: "INR",
  }), authedProfile, undefined);
  assert.equal(ftMeets.assessment?.overallEligibility, "Confirmed eligible");
  assert.equal(ftMeets.assessment?.shortlistBucket, "verified");

  // 2. Paid internship with lower stipend (INR 45,000/month) MUST NOT fail full-time ₹25 LPA floor
  const paidIntern = m.scoreJob(mkJob("int-45k", "Software Engineer Intern", {
    description: "2027 batch B.E. internship. Stipend INR 45,000 per month. TypeScript, React, Python.",
  }), authedProfile, undefined);
  assert.equal(paidIntern.assessment?.opportunityType, "internship");
  assert.equal(paidIntern.assessment?.compensationStatus, "disclosed_paid");
  assert.equal(paidIntern.assessment?.overallEligibility, "Confirmed eligible");
  assert.equal(paidIntern.assessment?.shortlistBucket, "verified");

  // 3. Undisclosed compensation is Unknown ("not_disclosed"), NOT unpaid; excluded from verified list when paidOnly=true
  const unknownPayIntern = m.scoreJob(mkJob("int-unk", "Software Engineer Intern", {
    description: "2027 batch B.E. internship in TypeScript, React, Python.",
  }), authedProfile, undefined);
  assert.equal(unknownPayIntern.assessment?.compensationStatus, "not_disclosed");
  assert.equal(unknownPayIntern.assessment?.overallEligibility, "Eligibility unclear");
  assert.equal(unknownPayIntern.assessment?.shortlistBucket, "manual_review");

  // 4. Explicitly unpaid internship fails Confirmed ineligible / rejected
  const unpaidIntern = m.scoreJob(mkJob("int-unpaid", "Software Engineer Intern", {
    description: "Unpaid internship for 2027 graduates in React and Python.",
  }), authedProfile, undefined);
  assert.equal(unpaidIntern.assessment?.compensationStatus, "unpaid");
  assert.equal(unpaidIntern.assessment?.overallEligibility, "Confirmed ineligible");
  assert.equal(unpaidIntern.assessment?.shortlistBucket, "rejected");

  // 5. Work authorization unknown stays unknown (never unauthorized/rejected when unrelated country field unset)
  const relocAuthTest = m.scoreJob(mkJob("reloc-1", "Backend Engineer (New Graduate)", {
    location: "Chennai, India",
    salaryMin: 2600000, salaryMax: 3000000, salaryCurrency: "INR",
  }), baseProfile, undefined);
  assert.equal(relocAuthTest.assessment?.workAuthorizationStatus, "unknown");
  assert.equal(relocAuthTest.assessment?.relocationCompatibility?.status, "relocation_ok");
  assert.notEqual(relocAuthTest.assessment?.overallEligibility, "Confirmed ineligible");
  assert.equal(relocAuthTest.assessment?.shortlistBucket, "manual_review");

  // Relocation declined vs authorized in country stays separate
  const noRelocAuthProfile = { ...authedProfile, willingToRelocate: false };
  const declinedReloc = m.scoreJob(mkJob("reloc-2", "Backend Engineer (New Graduate)", {
    location: "Pune, India",
    salaryMin: 2600000, salaryMax: 3000000, salaryCurrency: "INR",
  }), noRelocAuthProfile, undefined);
  assert.equal(declinedReloc.assessment?.workAuthorizationStatus, "authorized");
  assert.equal(declinedReloc.assessment?.relocationCompatibility?.status, "incompatible");
  assert.equal(declinedReloc.assessment?.overallEligibility, "Confirmed ineligible");

  // 6. Incomplete ATS description / HTTP 403/429 stub is retrieval limitation, NOT rejection evidence
  const stubAmts = m.scoreJob(mkJob("workday-403", "Software Engineering AMTS", {
    location: "India, Bangalore", descriptionComplete: false,
    description: "Software Engineering AMTS. Location: India, Bangalore. Req: JR307116.",
  }), baseProfile, undefined);
  assert.equal(stubAmts.assessment?.retrievalStatus, "incomplete_stub");
  assert.equal(stubAmts.assessment?.overallEligibility, "Eligibility unclear");
  assert.equal(stubAmts.assessment?.shortlistBucket, "manual_review");

  // 7. Unknown CGPA vs verified CGPA mismatch
  const rubrikCgpaDesc = "2027 graduates of CS. Minimum eligibility criteria: CGPA 8 and above. Stipend INR 60,000 per month. React TypeScript.";
  const unknownCgpa = m.scoreJob(mkJob("cgpa-unk", "Software Engineer (UI) - Winter Intern", {
    description: rubrikCgpaDesc,
  }), authedProfile, undefined);
  assert.equal(unknownCgpa.assessment?.cgpaEligibility?.status, "unknown");
  assert.equal(unknownCgpa.assessment?.cgpaEligibility?.requiredCgpa, 8);
  assert.equal(unknownCgpa.assessment?.overallEligibility, "Eligibility unclear");
  assert.equal(unknownCgpa.assessment?.shortlistBucket, "manual_review");

  const lowCgpa = m.scoreJob(mkJob("cgpa-low", "Software Engineer (UI) - Winter Intern", {
    description: rubrikCgpaDesc,
  }), { ...authedProfile, academic: { cgpa: 7.4, scale: 10 } }, undefined);
  assert.equal(lowCgpa.assessment?.cgpaEligibility?.status, "ineligible");
  assert.equal(lowCgpa.assessment?.overallEligibility, "Confirmed ineligible");
  assert.equal(lowCgpa.assessment?.shortlistBucket, "rejected");

  const passCgpa = m.scoreJob(mkJob("cgpa-ok", "Software Engineer (UI) - Winter Intern", {
    description: rubrikCgpaDesc,
  }), { ...authedProfile, academic: { cgpa: 8.6, scale: 10 } }, undefined);
  assert.equal(passCgpa.assessment?.cgpaEligibility?.status, "eligible");
  assert.equal(passCgpa.assessment?.overallEligibility, "Confirmed eligible");
  assert.equal(passCgpa.assessment?.shortlistBucket, "verified");
});
