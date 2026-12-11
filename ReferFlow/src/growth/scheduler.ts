import { kvGet, kvGetJson, kvSet, kvSetJson } from "../db.js";
import { listCampaigns, runCampaignScan } from "./engine.js";

/**
 * Isolated Growth Mode scheduler. Uses distinct KV keys (`growth:sched:*`) and env controls
 * (`REFERFLOW_GROWTH_AUTOSCAN`) so Careers Mode `autosync.ts` timers and locks are never touched.
 */
export const GROWTH_LOCK_KEY = "growth:sched:running";
export const GROWTH_LAST_KEY = "growth:sched:last";
export const GROWTH_SLOT_KEY = "growth:sched:lastSlot";
export const GROWTH_DEFAULT_TIMES = ["09:00", "16:00"];
export const GROWTH_LOCK_TTL_MS = 3_600_000;

interface GrowthLock { startedAt: string }
export interface GrowthSchedLast { startedAt: string; endedAt?: string; status?: string; error?: string }

export interface GrowthSchedulerOptions {
  intervalMs?: number;
  scheduleTimes?: string[];
  now?: () => number;
  runScan?: (campaignId: number) => Promise<unknown>;
}

export interface GrowthSchedulerHandle {
  enabled: boolean;
  tick(): Promise<boolean>;
  stop(): void;
}

export function growthAutoScanWanted(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.REFERFLOW_GROWTH_AUTOSCAN === "1";
}

function takeGrowthLock(startedAt: string, t: number): boolean {
  const cur = kvGetJson<GrowthLock | null>(GROWTH_LOCK_KEY);
  if (cur?.startedAt && t - Date.parse(cur.startedAt) < GROWTH_LOCK_TTL_MS) return false;
  kvSetJson(GROWTH_LOCK_KEY, { startedAt } satisfies GrowthLock);
  return true;
}

export function startGrowthScheduler(opts: GrowthSchedulerOptions = {}): GrowthSchedulerHandle {
  const intervalMs = opts.intervalMs ?? 60_000;
  const scheduleTimes = opts.scheduleTimes ?? GROWTH_DEFAULT_TIMES;
  const now = opts.now ?? Date.now;
  const runScan = opts.runScan ?? ((id: number) => runCampaignScan(id, { trigger: "scheduled" }));

  const latestDueSlot = (t: number): string | undefined => {
    const d = new Date(t);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const minutes = d.getHours() * 60 + d.getMinutes();
    const valid = scheduleTimes.map(v => {
      const m = /^(?:([01]\d|2[0-3])):([0-5]\d)$/.exec(v);
      if (!m) throw new Error(`Invalid growth schedule time: ${v}`);
      return { value: v, minutes: Number(m[1]) * 60 + Number(m[2]) };
    }).sort((a, b) => a.minutes - b.minutes);
    const due = valid.filter(x => x.minutes <= minutes).at(-1);
    return due ? `${date}T${due.value}:00` : undefined;
  };

  let inFlight = false;

  const tick = async (): Promise<boolean> => {
    if (inFlight) return false;
    const t = now();
    const slot = latestDueSlot(t);
    if (!slot) return false;
    const prior = kvGet(GROWTH_SLOT_KEY);
    if (prior && Date.parse(prior) >= Date.parse(slot)) return false;

    const startedAt = new Date(t).toISOString();
    if (!takeGrowthLock(startedAt, t)) return false;

    inFlight = true;
    kvSetJson(GROWTH_LAST_KEY, { startedAt } satisfies GrowthSchedLast);
    try {
      const campaigns = listCampaigns().filter(c => c.active);
      for (const c of campaigns) await runScan(c.id);
      kvSet(GROWTH_SLOT_KEY, slot);
      kvSetJson(GROWTH_LAST_KEY, { startedAt, endedAt: new Date(now()).toISOString(), status: "ok" } satisfies GrowthSchedLast);
      return true;
    } catch (e) {
      kvSetJson(GROWTH_LAST_KEY, {
        startedAt,
        endedAt: new Date(now()).toISOString(),
        status: "error",
        error: e instanceof Error ? e.message : String(e),
      } satisfies GrowthSchedLast);
      return false;
    } finally {
      kvSetJson(GROWTH_LOCK_KEY, null);
      inFlight = false;
    }
  };

  const timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  timer.unref();
  return {
    enabled: true,
    tick,
    stop() { clearInterval(timer); },
  };
}
