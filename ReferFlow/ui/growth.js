// Minimal operator UI for ReferFlow Growth Mode. Strictly tables, filters, detail views, status and exports.

export async function viewGrowth(ctx) {
  const { paint, S, api, html } = ctx;
  const id = ++S.renderId;
  const g = (S.growth ||= {
    campaignId: null,
    companyId: null,
    q: "",
    origin: "",
    signalType: "",
    minScore: "",
    statusMsg: "",
    errMsg: "",
  });

  paint(id, html`<div class="head"><div>
    <div class="eyebrow">Growth Intelligence Engine</div>
    <h1 class="title">Campaigns &amp; Prospecting</h1>
    <p class="lede">Isolated from Careers Mode. Deterministic evidence-backed scoring, verified contacts, and draft-only outreach.</p>
  </div></div><div id="growthRoot"><div class="skel" style="height:220px"></div></div>`);

  if (S.demo) {
    const el = document.getElementById("growthRoot");
    if (el) el.innerHTML = `<div class="empty"><h3>Live server required</h3><p>Growth Mode operates against your local SQLite database on the ReferFlow server.</p></div>`;
    return;
  }

  async function refresh() {
    if (id !== S.renderId) return;
    const root = document.getElementById("growthRoot");
    if (!root) return;
    try {
      const cRes = await api("GET", "/api/growth/campaigns");
      const campaigns = cRes.campaigns || [];
      if (!g.campaignId || !campaigns.some((c) => c.id === g.campaignId)) {
        g.campaignId = campaigns[0]?.id ?? null;
      }

      if (!g.campaignId) {
        root.innerHTML = String(html`
          <div class="card" style="padding:18px">
            <h3>No Growth campaigns yet</h3>
            <p class="muted" style="margin:6px 0 14px">Initialize the Volopay Bengaluru B2B SaaS campaign configuration or create a custom campaign.</p>
            <div style="display:flex;gap:10px;flex-wrap:wrap">
              <button type="button" class="btn primary" id="gSeedVolopay">Create Volopay Bengaluru B2B SaaS Campaign</button>
            </div>
          </div>
        `);
        document.getElementById("gSeedVolopay")?.addEventListener("click", async () => {
          try {
            const res = await api("POST", "/api/growth/campaigns", { preset: "volopay" });
            g.campaignId = res.campaign?.id ?? null;
            g.statusMsg = "Volopay campaign initialized.";
            g.errMsg = "";
            await refresh();
          } catch (e) { g.errMsg = e.message; await refresh(); }
        });
        return;
      }

      const params = new URLSearchParams();
      if (g.q) params.set("q", g.q);
      if (g.origin) params.set("origin", g.origin);
      if (g.signalType) params.set("signalType", g.signalType);
      if (g.minScore) params.set("minScore", g.minScore);

      const [summary, sources, companies, runs] = await Promise.all([
        api("GET", `/api/growth/campaigns/${g.campaignId}`),
        api("GET", `/api/growth/campaigns/${g.campaignId}/sources`),
        api("GET", `/api/growth/campaigns/${g.campaignId}/companies?${params}`),
        api("GET", `/api/growth/campaigns/${g.campaignId}/runs`),
      ]);
      if (id !== S.renderId) return;

      const selected = g.companyId ? await api("GET", `/api/growth/campaigns/${g.campaignId}/companies/${g.companyId}`).catch(() => null) : null;
      const camp = summary.campaign;

      root.innerHTML = String(html`
        <div class="toolbar">
          <label class="field"><span>Campaign</span>
            <select class="input" id="gCampSel">
              ${campaigns.map((c) => html`<option value="${c.id}" ${c.id === g.campaignId ? "selected" : ""}>${c.name}</option>`)}
            </select>
          </label>
          <button type="button" class="btn sm" id="gAddVolopay">+ Volopay Preset</button>
          <button type="button" class="btn primary sm" id="gRunScan">Run Source Scan</button>
          <button type="button" class="btn sm" id="gRescore">Re-score</button>
          <a class="btn sm" href="/api/growth/campaigns/${g.campaignId}/export?format=csv">CSV</a>
          <a class="btn sm" href="/api/growth/campaigns/${g.campaignId}/export?format=json">JSON</a>
          <a class="btn sm" href="/api/growth/campaigns/${g.campaignId}/export?format=markdown">Markdown</a>
        </div>

        ${g.statusMsg && html`<div class="card" style="padding:10px 14px;margin-bottom:12px;border-color:var(--accent-line)">${g.statusMsg}</div>`}
        ${g.errMsg && html`<div class="card" style="padding:10px 14px;margin-bottom:12px;border-color:var(--warn-line);color:var(--warn)">Error: ${g.errMsg}</div>`}

        <div class="card" style="padding:14px 16px;margin-bottom:16px">
          <div style="font-size:12px;color:var(--ink-3);margin-bottom:6px">ICP Configuration · Origin: <b>${camp.origin}</b></div>
          <div style="font-size:13px;display:flex;flex-wrap:wrap;gap:14px">
            <span><b>Regions:</b> ${(camp.config.targetRegions || []).join(", ") || "-"}</span>
            <span><b>Industries:</b> ${(camp.config.industries || []).join(", ") || "-"}</span>
            <span><b>Headcount:</b> ${camp.config.employeeMin ?? "?"}-${camp.config.employeeMax ?? "?"}</span>
            <span><b>Stage hypothesis:</b> ${camp.config.stageHypothesis || "-"}</span>
            <span><b>Target roles:</b> ${(camp.config.targetRoles || []).join(", ") || "-"}</span>
          </div>
        </div>

        <div class="toolbar">
          <input class="input grow" id="gFilterQ" placeholder="Filter company, domain, HQ, industry..." value="${g.q}">
          <select class="input" id="gFilterOrigin">
            ${[["", "All origins"], ["discovered", "Discovered only"], ["imported", "Imported only"], ["fixture", "Fixture only"]].map(([v, l]) => html`<option value="${v}" ${g.origin === v ? "selected" : ""}>${l}</option>`)}
          </select>
          <select class="input" id="gFilterSig">
            ${[["", "All signal types"], ["funding", "Funding"], ["hiring", "Hiring"], ["expansion", "Expansion"], ["new_offices", "New offices"], ["leadership_change", "Leadership"], ["operational_growth", "Operational growth"]].map(([v, l]) => html`<option value="${v}" ${g.signalType === v ? "selected" : ""}>${l}</option>`)}
          </select>
          <input class="input" id="gFilterScore" type="number" min="0" max="100" style="width:110px" placeholder="Min score" value="${g.minScore}">
          <button type="button" class="btn sm" id="gApplyFilters">Apply</button>
        </div>

        <h3 style="margin:14px 0 8px">Ranked Companies (${companies.length}) <span class="muted" style="font-size:12px;font-weight:400">· Priority score only, never conversion probability</span></h3>
        <div class="table" style="overflow-x:auto;margin-bottom:18px">
          <table style="width:100%;border-collapse:collapse;font-size:13px">
            <thead>
              <tr style="text-align:left;border-bottom:1px solid var(--line);background:var(--surface-2)">
                <th style="padding:8px 10px">Score</th>
                <th style="padding:8px 10px">Company</th>
                <th style="padding:8px 10px">Origin</th>
                <th style="padding:8px 10px">HQ / Stage / Size</th>
                <th style="padding:8px 10px">Components (ICP / Sig / Rec / Evid / DM)</th>
                <th style="padding:8px 10px">Valid Signals</th>
                <th style="padding:8px 10px">Verified Contacts</th>
              </tr>
            </thead>
            <tbody>
              ${companies.length === 0 ? html`<tr><td colspan="7" style="padding:14px;color:var(--ink-3)">No companies matching filters yet. Add sources or import CSV/JSON records.</td></tr>` : companies.map((r) => {
                const sc = r.score;
                const sigs = (r.signals || []).filter((s) => s.isValid);
                const vcs = (r.contacts || []).filter((c) => c.verificationStatus === "verified");
                return html`<tr data-g-company="${r.company.id}" style="border-top:1px solid var(--line);cursor:pointer;${g.companyId === r.company.id ? "background:var(--accent-soft)" : ""}">
                  <td style="padding:8px 10px;font-weight:700">${sc.totalScore}</td>
                  <td style="padding:8px 10px"><b>${r.company.displayName}</b><div style="font-size:12px;color:var(--ink-3)">${r.company.canonicalDomain || "-"}</div></td>
                  <td style="padding:8px 10px"><span class="chip">${r.company.origin}</span></td>
                  <td style="padding:8px 10px">${r.company.hqLocation || "-"} · ${r.company.fundingStage || "-"} · ${r.company.employeeEstimateMin ?? "?"}-${r.company.employeeEstimateMax ?? "?"}</td>
                  <td style="padding:8px 10px;font-variant-numeric:tabular-nums">${sc.icpFit} / ${sc.signalStrength} / ${sc.recency} / ${sc.evidenceConfidence} / ${sc.decisionMakerVerification}</td>
                  <td style="padding:8px 10px">${sigs.map((s) => html`<span class="chip" style="margin-right:4px">${s.signalType} (${s.evidenceStatus})</span>`)}</td>
                  <td style="padding:8px 10px">${vcs.length} / ${(r.contacts || []).length}</td>
                </tr>`;
              })}
            </tbody>
          </table>
        </div>

        ${selected && html`
          <div class="card" style="padding:16px;margin-bottom:18px">
            <div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px;margin-bottom:10px">
              <h3>${selected.company.displayName} — Detail View <span class="chip">${selected.company.origin}</span></h3>
              <button type="button" class="btn sm ghost" id="gCloseDetail">Close</button>
            </div>
            <p style="font-size:12.5px;color:var(--ink-3);margin-bottom:8px">
              Domain: <code>${selected.company.canonicalDomain || "-"}</code> · Aliases: ${(selected.aliases || []).map((a) => a.alias).join(", ") || "-"}
              ${(selected.company.conflictFlags || []).length > 0 ? html` · <span style="color:var(--warn)">Conflicts: ${selected.company.conflictFlags.join("; ")}</span>` : ""}
            </p>
            <p style="font-size:12.5px;margin-bottom:12px"><b>Score ${selected.score.totalScore}/100</b> (${selected.score.scoringVersion}): ${(selected.score.breakdown?.reasons || []).join(" · ")} | <i>${(selected.score.breakdown?.disclaimers || []).join(" ")}</i></p>

            <h4 style="margin:10px 0 6px">Evidence &amp; Signals (${selected.signals.length})</h4>
            <ul style="margin:0 0 12px;padding-left:18px;font-size:13px">
              ${selected.signals.map((s) => html`<li style="margin-bottom:6px">
                <b>[${s.signalType} · ${s.evidenceStatus}${s.isOutdated ? " · OUTDATED" : ""}${!s.isValid ? " · INVALID" : ""}]</b>
                ${s.summary}
                <div style="font-size:12px;color:var(--ink-3)">Source: <a href="${s.sourceUrl}" target="_blank" rel="noopener">${s.sourceUrl}</a> · Published: ${s.publishedAt || "unknown"} · Discovered: ${s.discoveredAt} · Extractor: ${s.extractionVersion}</div>
                <div style="margin-top:4px;display:flex;gap:6px">
                  <button type="button" class="btn sm" data-ev-review="${s.evidenceId}" data-ev-status="verified_fact">Mark verified_fact</button>
                  <button type="button" class="btn sm" data-ev-review="${s.evidenceId}" data-ev-status="invalidated">Invalidate</button>
                </div>
              </li>`)}
            </ul>

            <h4 style="margin:10px 0 6px">Contacts (${selected.contacts.length})</h4>
            <ul style="margin:0 0 10px;padding-left:18px;font-size:13px">
              ${selected.contacts.map((c) => html`<li><b>${c.fullName}</b> (${c.roleTitle || "-"} · ${c.roleCategory}) — <b>${c.verificationStatus}</b>${c.sourceUrl ? html` · Source: <a href="${c.sourceUrl}" target="_blank" rel="noopener">${c.sourceUrl}</a>` : ""}</li>`)}
            </ul>
            <form id="gContactForm" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
              <input class="input" name="fullName" placeholder="Full name" required>
              <input class="input" name="roleTitle" placeholder="Title (e.g. CFO, Founder)">
              <input class="input" name="sourceUrl" placeholder="Public source URL (required to verify)">
              <input class="input" name="verificationEvidence" placeholder="Verification evidence">
              <button type="submit" class="btn sm">Add Contact</button>
            </form>

            <h4 style="margin:10px 0 6px">Outreach Drafts (${selected.drafts.length}) — Draft-Only, Never Auto-Sent</h4>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px">
              <button type="button" class="btn sm" data-gen-draft="first_touch" data-ch="email">Draft First Touch (Email)</button>
              <button type="button" class="btn sm" data-gen-draft="five_day_followup" data-ch="email">Draft 5-Day Follow-up</button>
              <button type="button" class="btn sm" data-gen-draft="objection_handling" data-ch="email">Draft Objection Handling</button>
              <button type="button" class="btn sm" data-gen-draft="first_touch" data-ch="linkedin">Draft LinkedIn Note</button>
            </div>
            ${selected.drafts.map((dr) => html`<div class="card" style="padding:10px 12px;margin-bottom:8px;font-size:12.5px">
              <div><b>${dr.draftKind} (${dr.channel})</b> · status: <code>${dr.status}</code>${dr.subject ? html` · Subject: <b>${dr.subject}</b>` : ""}</div>
              <pre style="white-space:pre-wrap;font-family:var(--sans);margin:6px 0">${dr.body}</pre>
              <div class="muted">${dr.notes}</div>
            </div>`)}
          </div>
        `}

        <h3 style="margin:14px 0 8px">Sources (${sources.length}) &amp; Recent Scan Runs (${runs.length})</h3>
        <form id="gSourceForm" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
          <input class="input" name="name" placeholder="Source name" required>
          <select class="input" name="sourceType">
            <option value="rss_feed">rss_feed</option>
            <option value="atom_feed">atom_feed</option>
            <option value="company_announcements">company_announcements</option>
            <option value="company_careers">company_careers</option>
            <option value="company_website">company_website</option>
            <option value="user_url">user_url</option>
          </select>
          <input class="input grow" name="url" placeholder="https://example.com/feed.xml" required>
          <button type="submit" class="btn sm">Register Source</button>
        </form>
        <div class="table" style="overflow-x:auto;margin-bottom:14px">
          <table style="width:100%;border-collapse:collapse;font-size:12.5px">
            <thead>
              <tr style="text-align:left;border-bottom:1px solid var(--line);background:var(--surface-2)">
                <th style="padding:7px 10px">Source</th><th style="padding:7px 10px">Type</th><th style="padding:7px 10px">URL</th><th style="padding:7px 10px">Status</th><th style="padding:7px 10px">Last Error</th>
              </tr>
            </thead>
            <tbody>
              ${sources.map((s) => html`<tr style="border-top:1px solid var(--line)">
                <td style="padding:7px 10px">${s.name}</td>
                <td style="padding:7px 10px">${s.sourceType}</td>
                <td style="padding:7px 10px">${s.url || "-"}</td>
                <td style="padding:7px 10px">${s.lastStatus || "pending"}</td>
                <td style="padding:7px 10px;color:var(--warn)">${s.lastError || "-"}</td>
              </tr>`)}
            </tbody>
          </table>
        </div>
        ${runs.length > 0 && html`<div style="font-size:12.5px;color:var(--ink-3)">Latest run #${runs[0].id}: <b>${runs[0].status}</b> · sources ok ${runs[0].sourcesSucceeded}/${runs[0].sourcesTotal} · companies +${runs[0].companiesDiscovered} · signals +${runs[0].signalsCreated}${runs[0].errors.length ? ` · errors: ${runs[0].errors.map((e) => e.error).join("; ")}` : ""}</div>`}
      `);

      // Scoped UI event handlers
      document.getElementById("gCampSel")?.addEventListener("change", (ev) => {
        g.campaignId = Number(ev.target.value);
        g.companyId = null;
        refresh();
      });
      document.getElementById("gAddVolopay")?.addEventListener("click", async () => {
        const res = await api("POST", "/api/growth/campaigns", { preset: "volopay" });
        g.campaignId = res.campaign.id;
        g.statusMsg = "Selected Volopay campaign.";
        refresh();
      });
      document.getElementById("gRunScan")?.addEventListener("click", async () => {
        try {
          g.statusMsg = "Scanning sources...";
          const run = await api("POST", `/api/growth/campaigns/${g.campaignId}/scan`, {});
          g.statusMsg = `Scan #${run.id} finished: ${run.status} (${run.sourcesSucceeded}/${run.sourcesTotal} ok, +${run.signalsCreated} signals).`;
          g.errMsg = "";
        } catch (e) { g.errMsg = e.message; }
        refresh();
      });
      document.getElementById("gRescore")?.addEventListener("click", async () => {
        await api("POST", `/api/growth/campaigns/${g.campaignId}/rescore`, {});
        g.statusMsg = "Re-scored all companies deterministically.";
        refresh();
      });
      document.getElementById("gApplyFilters")?.addEventListener("click", () => {
        g.q = document.getElementById("gFilterQ")?.value.trim() || "";
        g.origin = document.getElementById("gFilterOrigin")?.value || "";
        g.signalType = document.getElementById("gFilterSig")?.value || "";
        g.minScore = document.getElementById("gFilterScore")?.value || "";
        refresh();
      });
      for (const tr of root.querySelectorAll("tr[data-g-company]")) {
        tr.addEventListener("click", () => { g.companyId = Number(tr.dataset.gCompany); refresh(); });
      }
      document.getElementById("gCloseDetail")?.addEventListener("click", () => { g.companyId = null; refresh(); });
      for (const b of root.querySelectorAll("button[data-ev-review]")) {
        b.addEventListener("click", async () => {
          try {
            await api("POST", `/api/growth/campaigns/${g.campaignId}/evidence/${b.dataset.evReview}/review`, { status: b.dataset.evStatus, actor: "operator" });
            g.errMsg = "";
          } catch (e) { g.errMsg = e.message; }
          refresh();
        });
      }
      document.getElementById("gContactForm")?.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await api("POST", `/api/growth/campaigns/${g.campaignId}/contacts`, {
            companyId: g.companyId,
            fullName: fd.get("fullName"),
            roleTitle: fd.get("roleTitle"),
            sourceUrl: fd.get("sourceUrl"),
            verificationEvidence: fd.get("verificationEvidence"),
            verificationStatus: fd.get("sourceUrl") && fd.get("verificationEvidence") ? "verified" : "unverified",
            origin: "imported",
          });
          g.errMsg = "";
        } catch (e) { g.errMsg = e.message; }
        refresh();
      });
      for (const b of root.querySelectorAll("button[data-gen-draft]")) {
        b.addEventListener("click", async () => {
          await api("POST", `/api/growth/campaigns/${g.campaignId}/drafts`, {
            companyId: g.companyId,
            draftKind: b.dataset.genDraft,
            channel: b.dataset.ch,
          });
          refresh();
        });
      }
      document.getElementById("gSourceForm")?.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await api("POST", `/api/growth/campaigns/${g.campaignId}/sources`, {
            name: fd.get("name"),
            sourceType: fd.get("sourceType"),
            url: fd.get("url"),
            origin: "discovered",
          });
          g.errMsg = "";
        } catch (e) { g.errMsg = e.message; }
        refresh();
      });
    } catch (e) {
      root.innerHTML = `<div class="empty"><h3>Growth UI error</h3><p>${ctx.esc(e.message)}</p></div>`;
    }
  }

  await refresh();
}
