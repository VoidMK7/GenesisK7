import { guardReview, parseThought, REVIEW_FORMAT, strategistSystem, type Thought } from "../core/memecoin/strategist.ts";
import type { MemePair, MemeStrategy } from "../core/memecoin/index.ts";
import { momentumScore } from "../core/memecoin/survival.ts";
import { loadAiClient } from "./ai.ts";
import { notify, serviceDb } from "./auth.ts";
import { closePaper, logEvent, sellPaperPart, type AgentSettings } from "./memecoin.ts";

/** One model call. Returns null when no AI is connected, the call fails or the answer is not usable: callers then fall back to the plain rules. */
export async function think(userId: string, system: string, payload: unknown, format: string): Promise<Thought | null> {
  const ai = await loadAiClient(userId).catch(() => null); if (!ai) return null;
  try { const c = await ai.client.chat([{ role: "system", content: system + "\n\n" + format }, { role: "user", content: JSON.stringify(payload) }], { maxTokens: 450, temperature: 0.2 }); return parseThought(c.text); } catch { return null; }
}

/** The AI has a live connection. The Strategist is "on" only when both the switch is on and a model answers. */
export async function strategistReady(userId: string, ag: AgentSettings): Promise<boolean> { return ag.strategist && Boolean(await loadAiClient(userId).catch(() => null)); }

/** What the last few closed trades did, so the model sees how its own calls have worked out (real recorded results only). */
export async function recentResults(userId: string, book: "paper" | "live"): Promise<number[]> {
  const { data } = await serviceDb().from("nova_meme_positions").select("pnl_usd,cost_usd").eq("user_id", userId).eq("status", "closed").eq("mode", book).order("closed_at", { ascending: false }).limit(8);
  return (data ?? []).map((r) => (Number(r.cost_usd) > 0 ? Math.round((Number(r.pnl_usd ?? 0) / Number(r.cost_usd)) * 1000) / 10 : 0));
}

/**
 * Looks at one open position the way a trader would and decides: hold, trim or sell.
 * `forced` means a profit target was reached: instead of selling automatically, the AI decides whether to take it or let it run.
 * Returns true if the position was fully closed. Returns "fallback" when the AI could not answer on a forced review, so the caller applies the normal rule.
 */
export async function reviewPosition(userId: string, s: MemeStrategy, ag: AgentSettings, pos: any, pair: MemePair, price: number, forced: boolean, results: number[]): Promise<"closed" | "kept" | "fallback"> {
  const db = serviceDb(); const entry = Number(pos.entry_price); const pnlPct = entry > 0 ? ((price - entry) / entry) * 100 : 0; const peak = Math.max(Number(pos.peak_price) || entry, price);
  const held = Math.max(0, Math.round((Date.now() - Date.parse(String(pos.opened_at))) / 60_000));
  const brief = { token: pos.symbol, book: pos.mode, heldMinutes: held, entryPrice: entry, priceNow: price, profitPct: +pnlPct.toFixed(2), peakPrice: peak, belowPeakPct: peak > 0 ? +(((peak - price) / peak) * 100).toFixed(2) : 0,
    levels: { stopLossPct: Number(pos.stop_loss_pct), trailingStopPct: Number(pos.trailing_stop_pct), takeProfitPct: Number(pos.take_profit_pct) }, targetJustReached: forced, previousView: pos.ai_note ?? null,
    market: { liquidityUsd: Math.round(pair.liquidityUsd), volume24hUsd: Math.round(pair.volume24hUsd), buys1h: pair.buys1h, sells1h: pair.sells1h, buys24h: pair.buys24h, sells24h: pair.sells24h, change: pair.change, momentum: momentumScore(pair) },
    recentClosedTradesPct: results, note: "A hard stop-loss still protects this position; you cannot move it." };
  const t = await think(userId, strategistSystem(ag.mandate), brief, REVIEW_FORMAT);
  const next = new Date(Date.now() + (t?.nextCheckMinutes ?? ag.reviewMinutes) * 60_000).toISOString();
  const g = guardReview(t, { pnlPct, currentTargetPct: Number(pos.take_profit_pct), currentTrailPct: Number(pos.trailing_stop_pct) });
  if (!t || !g) { await db.from("nova_meme_positions").update({ ai_next_check_at: next }).eq("id", pos.id).eq("user_id", userId); return forced ? "fallback" : "kept"; }
  const why = `AI Strategist: ${g.note || t.thesis || "no note"}`.slice(0, 280);
  await logEvent(userId, "analyst", "think", `${pos.symbol} (${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%): ${g.action}${g.action === "trim" ? " " + Math.round(g.fraction * 100) + "%" : ""} — ${t.thesis || g.note}`.slice(0, 590),
    { token: pos.token_address, symbol: pos.symbol, detail: { action: g.action, confidence: t.confidence, reasons: t.reasons, invalidation: t.invalidation, profitPct: +pnlPct.toFixed(2), forced } });
  if (g.action === "hold") {
    const patch: Record<string, unknown> = { ai_next_check_at: next, ai_note: (t.thesis || g.note).slice(0, 300) };
    if (g.trailPct !== null) patch.trailing_stop_pct = g.trailPct;
    patch.take_profit_pct = g.targetPct !== null ? g.targetPct : (forced ? Math.round(pnlPct + 25) : Number(pos.take_profit_pct));   // a held winner gets a new, higher target so it is not re-judged every minute
    await db.from("nova_meme_positions").update(patch).eq("id", pos.id).eq("user_id", userId); return "kept";
  }
  const fraction = g.action === "sell" ? 1 : g.fraction; const reason = pnlPct >= 0 ? "take_profit" : "risk";
  try {
    if (pos.mode === "live") {
      const { liveSell } = await import("./live.ts");
      await liveSell(userId, { mint: pos.token_address as string, fraction, slippageBps: Math.max(s.slippageBps, 300), agent: "executor", reason: why, exitReason: reason });
    } else if (fraction >= 0.999) await closePaper(userId, pos, price, reason, why, s.slippageBps);
    else await sellPaperPart(userId, pos, fraction, price, s.slippageBps, why);
  } catch (e) { await logEvent(userId, "risk", "ai_exit_failed", `The AI wanted to ${g.action} ${pos.symbol} but it failed: ${e instanceof Error ? e.message : "unknown"}. Stops still protect it.`.slice(0, 590), { token: pos.token_address, symbol: pos.symbol }); return "kept"; }
  if (fraction < 0.999) { await db.from("nova_meme_positions").update({ ai_next_check_at: next, ai_note: (t.thesis || g.note).slice(0, 300) }).eq("id", pos.id).eq("user_id", userId); await notify(userId, "trade", `AI trimmed ${pos.symbol}`, why); return "kept"; }
  await notify(userId, "trade", `AI closed ${pos.symbol}`, why); return "closed";
}
