/**
 * The Strategist: the part of NovaTrade that THINKS instead of only following fixed numbers.
 * A connected AI model reads verified numbers about a coin or an open position, weighs them against what the
 * user actually wants (their mandate), and answers with a decision plus its reasoning.
 *
 * What it can and cannot do (enforced here, in code, not by asking the model nicely):
 *  - It can choose to buy, skip, hold, trim or sell, and say why and what would prove it wrong.
 *  - It can set a trailing stop and a next target for a position it is holding.
 *  - It can NEVER widen the stop-loss, raise the size above what the risk gate allows, or touch wallets/withdrawals.
 *  - A hard stop-loss still protects every position. Missing facts count against a trade.
 */
import { goalPlan, type Plan } from "./survival.ts";

export type Risk = "careful" | "balanced" | "aggressive";
export interface Mandate { goal: string; startUsd: number | null; targetUsd: number | null; days: number | null; risk: Risk; notes: string }

const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n));
const num = (x: unknown): number | null => (x === null || x === undefined || x === "" ? null : Number.isFinite(Number(x)) ? Number(x) : null);
const text = (x: unknown, max: number) => (typeof x === "string" ? x.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max) : "");
const strs = (x: unknown, n = 5, max = 180) => (Array.isArray(x) ? x.filter((v) => typeof v === "string").map((v: string) => text(v, max)).filter(Boolean).slice(0, n) : []);

/** Clean a mandate that came from the browser or from the model. Returns null when it has nothing usable. */
export function parseMandate(x: unknown): Mandate | null {
  if (!x || typeof x !== "object") return null; const o = x as Record<string, unknown>;
  const start = num(o.startUsd), target = num(o.targetUsd), days = num(o.days);
  const risk: Risk = o.risk === "careful" || o.risk === "aggressive" ? o.risk : "balanced";
  const goal = text(o.goal, 300); const notes = text(o.notes, 600);
  if (!goal && !target) return null;
  return { goal, startUsd: start && start > 0 ? Math.min(start, 1e9) : null, targetUsd: target && target > 0 ? Math.min(target, 1e12) : null, days: days && days > 0 ? Math.min(Math.round(days), 3650) : null, risk, notes };
}

/** Honest maths on the goal: how big a multiple it needs and whether that is realistic. */
export function mandatePlan(m: Mandate | null): Plan | null {
  if (!m || !m.startUsd || !m.targetUsd || !m.days) return null;
  return goalPlan({ startUsd: m.startUsd, targetUsd: m.targetUsd, days: m.days });
}

const RISK_TEXT: Record<Risk, string> = {
  careful: "Careful: protect money first. Take only clear setups, trim into strength, accept small gains.",
  balanced: "Balanced: take good setups, let winners run while momentum is healthy, cut weak ones early.",
  aggressive: "Aggressive: accept more volatility for bigger moves, but still never chase and never average down.",
};

export const STRATEGIST_RULES = `You are the Strategist inside NovaTrade, a memecoin trading assistant. You think like a disciplined trader.
You receive verified numbers (price, liquidity, volume, buys and sells, age, the position's profit, its levels) and the user's mandate.
Hard rules:
- Use ONLY the numbers given. If something is missing it is UNKNOWN and counts against the trade. Never invent data, news or sentiment.
- Capital preservation comes first. Never recommend adding to a loser, revenge trading, or taking more risk to reach a target.
- Never assume a coin can always be sold: weigh liquidity, slippage and fees.
- Doing nothing is a valid answer: choose "skip" or "hold" when the evidence is thin or mixed.
- Judge the market, not the settings: say what you see (trend, buy/sell pressure, volume, liquidity, how stretched price is) and what would prove you wrong.
- You cannot move stops further away, change the size above the limit you are shown, or touch wallets.
- Never promise profit. State uncertainty plainly.`;

export function strategistSystem(m: Mandate | null): string {
  const mand = m ? `\nUser mandate: goal "${m.goal || "not stated"}"${m.startUsd ? `, starting ${m.startUsd} USD` : ""}${m.targetUsd ? `, target ${m.targetUsd} USD` : ""}${m.days ? ` within ${m.days} days` : ""}. ${RISK_TEXT[m.risk]}${m.notes ? ` Notes from the user: ${m.notes}` : ""}`
    : `\nNo mandate set: act ${RISK_TEXT.balanced}`;
  return STRATEGIST_RULES + mand;
}
export const ENTRY_FORMAT = `Question: should we open a position now? Reply with ONE JSON object only:
{"action":"buy|skip","confidence":0-100,"sizeFraction":0.25-1,"thesis":"why this could work in one or two sentences","reasons":["short evidence-based reason"],"invalidation":"what would prove this wrong","nextCheckMinutes":3-60,"trailPct":5-35,"targetPct":10-1000}`;
export const REVIEW_FORMAT = `Question: what should we do with this open position now? Reply with ONE JSON object only:
{"action":"hold|trim|sell","fraction":0.1-1,"confidence":0-100,"thesis":"current view in one or two sentences","reasons":["short evidence-based reason"],"invalidation":"what would prove the view wrong","nextCheckMinutes":3-60,"trailPct":5-35,"targetPct":10-1000}
"trim" sells that fraction and keeps the rest. "sell" closes it. "hold" keeps it, and trailPct / targetPct tighten or extend its profit protection.`;

export interface Thought { action: "buy" | "skip" | "hold" | "trim" | "sell"; confidence: number; sizeFraction: number; fraction: number; thesis: string; reasons: string[]; invalidation: string; nextCheckMinutes: number; trailPct: number | null; targetPct: number | null }

/** Strict parse of the model's reply. Anything unexpected returns null, and null never forces a trade. */
export function parseThought(raw: string): Thought | null {
  const m = String(raw ?? "").match(/\{[\s\S]*\}/); if (!m) return null;
  let j: Record<string, unknown>; try { j = JSON.parse(m[0]); } catch { return null; }
  const action = String(j.action ?? "").toLowerCase(); if (!["buy", "skip", "hold", "trim", "sell"].includes(action)) return null;
  const conf = num(j.confidence); const sf = num(j.sizeFraction); const fr = num(j.fraction); const nc = num(j.nextCheckMinutes); const tr = num(j.trailPct); const tg = num(j.targetPct);
  return { action: action as Thought["action"], confidence: conf === null ? 0 : clamp(Math.round(conf), 0, 100), sizeFraction: sf === null ? 1 : clamp(sf, 0.25, 1), fraction: fr === null ? 1 : clamp(fr, 0.1, 1),
    thesis: text(j.thesis, 400), reasons: strs(j.reasons), invalidation: text(j.invalidation, 200), nextCheckMinutes: nc === null ? 10 : clamp(Math.round(nc), 3, 60), trailPct: tr === null ? null : clamp(tr, 5, 35), targetPct: tg === null ? null : clamp(tg, 10, 1000) };
}

export const MIN_ENTRY_CONFIDENCE = 55;
/** Entry: only an explicit, confident "buy" proceeds. The AI can shrink the size but never raise it above `wantUsd`. */
export function guardEntry(t: Thought | null, wantUsd: number): { decision: "proceed" | "reduce" | "skip"; sizeUsd: number; why: string } {
  if (!t) return { decision: "proceed", sizeUsd: wantUsd, why: "AI gave no usable answer, so the normal rules decide." };
  if (t.action !== "buy") return { decision: "skip", sizeUsd: 0, why: t.reasons[0] || t.thesis || "The AI chose to wait." };
  if (t.confidence < MIN_ENTRY_CONFIDENCE) return { decision: "skip", sizeUsd: 0, why: `The AI was only ${t.confidence}% confident (needs ${MIN_ENTRY_CONFIDENCE}%).` };
  const size = +(wantUsd * clamp(t.sizeFraction, 0.25, 1)).toFixed(2);
  return { decision: size < wantUsd * 0.9 ? "reduce" : "proceed", sizeUsd: size, why: t.thesis || t.reasons[0] || "The AI sees a setup." };
}

export interface ReviewCtx { pnlPct: number; currentTargetPct: number; currentTrailPct: number }
export interface ReviewAction { action: "hold" | "trim" | "sell"; fraction: number; trailPct: number | null; targetPct: number | null; nextCheckMinutes: number; note: string }
/** Review: selling or trimming is always allowed (it lowers risk). Holding can only change the trail and the next target, within sane bounds. */
export function guardReview(t: Thought | null, c: ReviewCtx): ReviewAction | null {
  if (!t) return null;
  if (t.action === "sell") return { action: "sell", fraction: 1, trailPct: null, targetPct: null, nextCheckMinutes: t.nextCheckMinutes, note: t.reasons[0] || t.thesis };
  if (t.action === "trim") return t.fraction >= 0.95 ? { action: "sell", fraction: 1, trailPct: null, targetPct: null, nextCheckMinutes: t.nextCheckMinutes, note: t.reasons[0] || t.thesis }
    : { action: "trim", fraction: t.fraction, trailPct: null, targetPct: null, nextCheckMinutes: t.nextCheckMinutes, note: t.reasons[0] || t.thesis };
  if (t.action !== "hold") return null;
  const target = t.targetPct === null ? null : Math.max(t.targetPct, Math.max(0, c.pnlPct) + 10);
  return { action: "hold", fraction: 0, trailPct: t.trailPct, targetPct: target, nextCheckMinutes: t.nextCheckMinutes, note: t.thesis || t.reasons[0] || "Still holding." };
}

// ------------------------------------------------------------------ Chief of Staff: collects what the user wants
export const CHIEF_SYSTEM = `You are the Chief of Staff in NovaTrade. Your job is to understand what the user wants from their trading and turn it into a clear mandate.
Ask short questions, one or two at a time, in plain words. Find out: what the money is for, how much they start with, the amount they want to reach, by when, how much they could stand to lose without it hurting them, and how careful or aggressive they want to be.
Be honest: if the target needs an unrealistic return, say so plainly and suggest a smaller target or a longer time. Never promise profit. Never suggest borrowing money or using money needed for food, rent or bills.
Reply with ONE JSON object only: {"reply":"what you say to the user","proposal":null or {"goal":"...","startUsd":number|null,"targetUsd":number|null,"days":number|null,"risk":"careful|balanced|aggressive","notes":"..."}}
Only include a proposal once you have at least a goal, a start amount and a risk level. Otherwise ask the next question and keep proposal null.`;
export function parseChief(raw: string): { reply: string; proposal: Mandate | null } | null {
  const m = String(raw ?? "").match(/\{[\s\S]*\}/); if (!m) return null;
  try { const j = JSON.parse(m[0]); const reply = text(j.reply, 1200); if (!reply) return null; return { reply, proposal: parseMandate(j.proposal) }; } catch { return null; }
}

// ------------------------------------------------------------------ Daily journal
export interface SellRow { created_at: string; symbol: string; token_address: string; usd: number | null; pnl: number | null }
export interface JournalCoin { symbol: string; token: string; pnlUsd: number; costUsd: number; returnPct: number | null; trades: number }
export interface JournalDay { day: string; netUsd: number; grossProfitUsd: number; grossLossUsd: number; costUsd: number; returnPct: number | null; wins: number; losses: number; trades: number; coins: JournalCoin[]; verdict: "profit" | "loss" | "flat" }
export interface Journal { days: JournalDay[]; netUsd: number; bestDay: JournalDay | null; worstDay: JournalDay | null; profitDays: number; lossDays: number }

/** Groups real closed sells into the user's local days. tzOffsetMin is minutes EAST of UTC (Lagos = 60). */
export function aggregateJournal(rows: SellRow[], tzOffsetMin = 0, maxDays = 30): Journal {
  const off = clamp(Math.round(tzOffsetMin), -840, 840) * 60_000; const byDay = new Map<string, Map<string, JournalCoin & { _w: number; _l: number }>>();
  for (const r of rows) {
    const t = Date.parse(r.created_at); if (!Number.isFinite(t) || r.pnl === null || r.pnl === undefined || !Number.isFinite(Number(r.pnl))) continue;
    const day = new Date(t + off).toISOString().slice(0, 10); const pnl = Number(r.pnl); const proceeds = Number(r.usd ?? 0); const cost = Math.max(0, proceeds - pnl);
    const coins = byDay.get(day) ?? new Map(); const c = coins.get(r.token_address) ?? { symbol: r.symbol, token: r.token_address, pnlUsd: 0, costUsd: 0, returnPct: null, trades: 0, _w: 0, _l: 0 };
    c.pnlUsd += pnl; c.costUsd += cost; c.trades++; if (pnl >= 0) c._w++; else c._l++; coins.set(r.token_address, c); byDay.set(day, coins);
  }
  const days: JournalDay[] = [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, maxDays).map(([day, coins]) => {
    const list = [...coins.values()].map(({ _w, _l, ...c }) => ({ ...c, pnlUsd: round(c.pnlUsd), costUsd: round(c.costUsd), returnPct: c.costUsd > 0 ? round((c.pnlUsd / c.costUsd) * 100) : null })).sort((a, b) => Math.abs(b.pnlUsd) - Math.abs(a.pnlUsd));
    const net = list.reduce((a, c) => a + c.pnlUsd, 0); const gp = list.reduce((a, c) => a + Math.max(0, c.pnlUsd), 0); const gl = list.reduce((a, c) => a + Math.min(0, c.pnlUsd), 0); const cost = list.reduce((a, c) => a + c.costUsd, 0);
    const wins = list.filter((c) => c.pnlUsd >= 0).length, losses = list.length - wins;
    return { day, netUsd: round(net), grossProfitUsd: round(gp), grossLossUsd: round(gl), costUsd: round(cost), returnPct: cost > 0 ? round((net / cost) * 100) : null, wins, losses, trades: list.reduce((a, c) => a + c.trades, 0), coins: list, verdict: Math.abs(net) < 0.005 ? "flat" : net > 0 ? "profit" : "loss" };
  });
  const sorted = [...days].sort((a, b) => b.netUsd - a.netUsd);
  return { days, netUsd: round(days.reduce((a, d) => a + d.netUsd, 0)), bestDay: sorted[0] && sorted[0].netUsd > 0 ? sorted[0] : null, worstDay: sorted.length && sorted[sorted.length - 1].netUsd < 0 ? sorted[sorted.length - 1] : null, profitDays: days.filter((d) => d.verdict === "profit").length, lossDays: days.filter((d) => d.verdict === "loss").length };
}
const round = (n: number) => Math.round(n * 100) / 100;
