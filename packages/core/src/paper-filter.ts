/**
 * "Saringan": a paper variant that buys nothing itself. It marks every paper trade as passed or rejected by a filter that
 * is known at the moment of the buy, so the results of both groups can be compared on new trades.
 */
export interface FilterRule { /** the token must be at least this old (s) */ minAgeSec: number; /** target label -> minimum number of holders */ minHolders: Record<string, number> }
export type Verdict = "lolos" | "ditolak" | "tidak teruji";

/** ageSec / holders: null = could not be read. Unknown data never passes. */
export function judge(rule: FilterRule, x: { label: string; ageSec: number | null; holders: number | null }): { verdict: Verdict; why: string } {
  const min = rule.minHolders[x.label] ?? 0;
  if (x.ageSec !== null && x.ageSec < rule.minAgeSec) return { verdict: "ditolak", why: `umur token ${Math.max(0, Math.round(x.ageSec))} dtk (min ${rule.minAgeSec} dtk)` };
  if (min > 0 && x.holders !== null && x.holders < min) return { verdict: "ditolak", why: `${x.holders} pemegang (min ${min})` };
  if (x.ageSec === null) return { verdict: "tidak teruji", why: "umur token tidak terbaca" };
  if (min > 0 && x.holders === null) return { verdict: "tidak teruji", why: "jumlah pemegang tidak terbaca" };
  return { verdict: "lolos", why: "" };
}

/** "D4CS:100,other:50" -> { D4CS: 100, other: 50 } */
export const parseMinHolders = (s: string): Record<string, number> =>
  Object.fromEntries(s.split(",").map((x) => x.split(":")).map(([l, n]) => [(l ?? "").trim(), Number(n)] as const).filter(([l, n]) => l && n > 0));

export const FILTER_VARIANTS = ["ideal", "real", "cicil", "dry"] as const;
export type FilterVariant = (typeof FILTER_VARIANTS)[number];
export interface FilterRow { key: string; /** "cek" = the verdict, else the variant whose result this is */ kind: string; /** verdict, or PnL in USD */ value: string }
export interface Tally { n: number; wins: number; pnl: number; /** without the three best trades: does it rest on a few lucky ones? */ noTop3: number }
export interface FilterSummary { passed: Record<FilterVariant, Tally>; rejected: Record<FilterVariant, Tally>; counts: Record<Verdict, number> }

/** Adds up the results per group. `dry` = dry-run PnL per key; a trade without a verdict counts as untested. */
export function summarize(rows: FilterRow[], dry: Map<string, number>): FilterSummary {
  const verdict = new Map<string, Verdict>(), pnl = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.kind === "cek") { if (!verdict.has(r.key)) verdict.set(r.key, r.value as Verdict); continue; }
    const m = pnl.get(r.key) ?? new Map<string, number>();
    if (!m.has(r.kind) && Number.isFinite(Number(r.value))) m.set(r.kind, Number(r.value));
    pnl.set(r.key, m);
  }
  for (const [key, v] of dry) if (verdict.has(key)) (pnl.get(key) ?? pnl.set(key, new Map()).get(key)!).set("dry", v);
  const group = (want: Verdict) => Object.fromEntries(FILTER_VARIANTS.map((k) => {
    const l = [...pnl].flatMap(([key, m]) => (verdict.get(key) === want && m.has(k) ? [m.get(k)!] : [])).sort((a, b) => b - a), sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
    return [k, { n: l.length, wins: l.filter((x) => x > 0).length, pnl: sum(l), noTop3: sum(l.slice(3)) }];
  })) as Record<FilterVariant, Tally>;
  const counts: Record<Verdict, number> = { lolos: 0, ditolak: 0, "tidak teruji": 0 };
  for (const key of new Set([...verdict.keys(), ...pnl.keys()])) counts[verdict.get(key) ?? "tidak teruji"]++;
  return { passed: group("lolos"), rejected: group("ditolak"), counts };
}
