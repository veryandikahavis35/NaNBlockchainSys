import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";

/**
 * Open paper positions on disk, so a restart (crash, update, VPS reboot) does not lose them.
 * The file always describes what is already RECORDED (goal + CSV): a sell that was still running when the
 * process died is stored as unfinished and is done again after the restart.
 */
export type RealBuyResult =
  | { ok: true; tokens: number; solIn: number; px: number; feeSol: number; latS: number }
  | { ok: false; why: string; feeSol: number };

/** A partial sell that was started but not recorded yet. */
export interface CicilTodo { fr: number; key: string | null; why: string }
/** The recorded part of a cicil position. */
export interface CicilSnap { left: number; out: number; sells: number; steps: string[]; seen: string[] }

export interface SavedPosition {
  wallet: string; label: string; mint: string; name: string;
  /** The caller's buy that opened this position (unix s + signature). */
  buySig: string; firstBuy: number; lastBuy: number;
  /** The caller's own position, and the signatures already counted in it. */
  pos: number; peak: number; peakSinceEntry: number; applied: string[];
  ourEntry: number; entryMs: number; sellAt: number;
  extended: boolean; extWhy: string | null;
  paper: { tokens: number; solIn: number; buyPx: number; buySp: number };
  lastPx: { price: number; at: number } | null;
  /** Ideal variant: PnL once recorded; sellWhy = a sell that was running. */
  idealPnl: number | null; sellWhy: string | null;
  /** Realistic variant: null = the buy was still on its way. */
  real: RealBuyResult | null; realDone: boolean;
  cicil: { total: number; solIn: number; snap: CicilSnap; todo: CicilTodo[]; logged: boolean } | null;
}

/** The fields of the trader's in-memory state that matter for a restart. */
export interface PositionState {
  buySig?: string; firstBuy: number; lastBuy?: number;
  pos: number; peak: number; peakSinceEntry: number; applied: Set<string>;
  ourEntry: number | null; entryMs?: number; sellAt?: number;
  extended: boolean; extWhy?: string;
  paper: SavedPosition["paper"] | null;
  idealPnl?: number; sellWhy?: string;
  realRes?: RealBuyResult; realDone?: boolean;
  cicil?: { total: number; solIn: number; logged: boolean; snap: CicilSnap; todo: CicilTodo[] };
}

/** Anything of this position not recorded yet? */
export const isOpen = (s: PositionState): boolean =>
  !!s.paper && (s.idealPnl === undefined || !s.realDone || (!!s.cicil && !s.cicil.logged));

export function toSaved(wallet: string, label: string, mint: string, name: string, s: PositionState, lastPx: { price: number; at: number } | null): SavedPosition | null {
  if (!isOpen(s) || s.ourEntry === null || !s.paper) return null;
  return {
    wallet, label, mint, name,
    buySig: s.buySig ?? "", firstBuy: s.firstBuy, lastBuy: s.lastBuy ?? s.firstBuy,
    pos: s.pos, peak: s.peak, peakSinceEntry: s.peakSinceEntry, applied: [...s.applied],
    ourEntry: s.ourEntry, entryMs: s.entryMs ?? s.ourEntry * 1000, sellAt: s.sellAt ?? s.ourEntry * 1000,
    extended: s.extended, extWhy: s.extWhy ?? null,
    paper: { ...s.paper }, lastPx,
    idealPnl: s.idealPnl ?? null, sellWhy: s.idealPnl === undefined ? s.sellWhy ?? null : null,
    real: s.realRes ?? null, realDone: !!s.realDone,
    cicil: s.cicil ? { total: s.cicil.total, solIn: s.cicil.solIn, snap: structuredClone(s.cicil.snap), todo: s.cicil.todo.map((x) => ({ ...x })), logged: s.cicil.logged } : null,
  };
}

const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
function valid(p: SavedPosition): boolean {
  return !!p && typeof p.wallet === "string" && typeof p.mint === "string" && p.mint.length >= 32
    && [p.firstBuy, p.lastBuy, p.pos, p.peak, p.peakSinceEntry, p.ourEntry, p.entryMs, p.sellAt].every(num)
    && !!p.paper && [p.paper.tokens, p.paper.solIn, p.paper.buyPx, p.paper.buySp].every((x) => num(x) && x > 0)
    && Array.isArray(p.applied)
    && (p.cicil === null || (num(p.cicil?.total) && num(p.cicil?.snap?.left) && num(p.cicil?.snap?.out) && Array.isArray(p.cicil?.snap?.seen) && Array.isArray(p.cicil?.todo)));
}

/** How a restored position goes on: its planned sell is overdue (sell now, no extension) or still ahead. */
export function resumeAt(p: Pick<SavedPosition, "sellAt">, nowMs: number): { overdueS: number } | { sellInMs: number } {
  return nowMs >= p.sellAt ? { overdueS: (nowMs - p.sellAt) / 1000 } : { sellInMs: p.sellAt - nowMs };
}

/** Writes through a temporary file + fsync + rename: after a power cut the file is the old or the new one, never half. */
export function writeJsonAtomic(file: string, data: unknown) {
  const tmp = `${file}.tmp`, fd = openSync(tmp, "w");
  try { writeSync(fd, JSON.stringify(data, null, 1)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
}

/** Reads the positions file. A damaged file or entry is reported and a copy is kept (".rusak"), never silently dropped. */
export function loadPositions(file: string): { positions: SavedPosition[]; problem: string | null } {
  if (!existsSync(file)) return { positions: [], problem: null };
  const keep = (why: string) => { try { copyFileSync(file, `${file}.rusak`); } catch { /* the report below still goes out */ } return `${file}: ${why} (salinan: ${file}.rusak)`; };
  try {
    const all = (JSON.parse(readFileSync(file, "utf8")) as { positions?: SavedPosition[] }).positions;
    if (!Array.isArray(all)) return { positions: [], problem: keep("isi tidak dikenal") };
    const ok = all.filter(valid);
    return { positions: ok, problem: ok.length < all.length ? keep(`${all.length - ok.length} posisi rusak`) : null };
  } catch (e) {
    return { positions: [], problem: keep(`tidak terbaca: ${(e as Error).message}`) };
  }
}
export const savePositions = (file: string, positions: SavedPosition[]) => writeJsonAtomic(file, { savedAt: new Date().toISOString(), positions });

/** Emergency stop switch. An unreadable file counts as stopped: when in doubt, do not buy. */
export interface Control { stopped: boolean; since: string | null }
export function loadControl(file: string): Control {
  if (!existsSync(file)) return { stopped: false, since: null };
  try {
    const c = JSON.parse(readFileSync(file, "utf8")) as Partial<Control>;
    if (typeof c.stopped === "boolean") return { stopped: c.stopped, since: c.since ?? null };
  } catch { /* below */ }
  return { stopped: true, since: null };
}
export const saveControl = (file: string, c: Control) => writeJsonAtomic(file, c);

/**
 * Key of a trade: his buy signature. One transaction can buy two tokens (D4CS, GPRO, 2026-12-24); the second one gets the
 * mint added, otherwise closing one real position would also remove the other from the book and leave it unsold.
 */
export function tradeKey(sig: string, mint: string, taken: Iterable<{ mint: string; key: string | undefined }>): string {
  for (const t of taken) if (t.key === sig && t.mint !== mint) return `${sig}#${mint}`;
  return sig;
}
/** The transaction signature inside a trade key. */
export const keySignature = (key: string): string => key.split("#")[0]!;
