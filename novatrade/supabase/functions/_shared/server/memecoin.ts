import { bestPairs, compileRules, DEFAULT_STRATEGY, evaluateToken, NATIVE, paperBuy, paperSell, riskGate, tickPosition, allocationBudget, type MemeChain, type MemePair, type MemeStrategy, type OnchainFacts, type TaughtRule } from "../core/memecoin/index.ts";
import { entrySize, goalPlan, lessonStats, momentumScore, researchCoin, rotationPlan, sniperCheck, survivalStatus, type Plan, type SurvivalStatus } from "../core/memecoin/survival.ts";
import { parseVerdict, SURVIVAL_CHARTER, type AiVerdict } from "../core/memecoin/prompt.ts";
import { ENTRY_FORMAT, guardEntry, parseMandate, strategistSystem, type Mandate } from "../core/memecoin/strategist.ts";
import { tokenFacts } from "./tokens.ts";
import { loadAiClient } from "./ai.ts";
import { notify, serviceDb } from "./auth.ts";

const DEX = "https://api.dexscreener.com";
const timeout = (ms: number) => AbortSignal.timeout(ms);

async function getJson<T>(url: string, ms = 6000, init: RequestInit = {}): Promise<T> {
  const r = await fetch(url, { ...init, signal: timeout(ms), headers: { accept: "application/json", ...(init.headers ?? {}) } });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return (await r.json()) as T;
}

// ---------------------------------------------------------------- market data (DexScreener public API; no key)
export async function pairsForTokens(chain: MemeChain, addresses: string[]): Promise<MemePair[]> {
  const out: unknown[] = [];
  for (let i = 0; i < addresses.length; i += 30) {
    const chunk = addresses.slice(i, i + 30).map(encodeURIComponent).join(",");
    out.push(...(await getJson<unknown[]>(`${DEX}/tokens/v1/${chain}/${chunk}`)));
  }
  return bestPairs(out);
}

/** Fresh tokens: the latest profiles and boosted tokens DexScreener lists, then their real trading data. */
export async function scanCandidates(chains: MemeChain[], limit = 60): Promise<{ pairs: MemePair[]; errors: string[] }> {
  const errors: string[] = []; const byChain = new Map<MemeChain, Set<string>>();
  const add = (list: { chainId?: string; tokenAddress?: string }[]) => { for (const t of list ?? []) { const c = t.chainId as MemeChain; if (chains.includes(c) && t.tokenAddress) (byChain.get(c) ?? byChain.set(c, new Set()).get(c)!).add(t.tokenAddress); } };
  await Promise.all([`${DEX}/token-profiles/latest/v1`, `${DEX}/token-boosts/latest/v1`].map(async (u) => { try { add(await getJson(u)); } catch (e) { errors.push(e instanceof Error ? e.message : "fetch failed"); } }));
  const pairs: MemePair[] = [];
  await Promise.all([...byChain.entries()].map(async ([c, set]) => { try { pairs.push(...(await pairsForTokens(c, [...set].slice(0, limit)))); } catch (e) { errors.push(e instanceof Error ? e.message : "fetch failed"); } }));
  return { pairs, errors };
}

export async function tokenPair(chain: MemeChain, address: string): Promise<MemePair | null> { return (await pairsForTokens(chain, [address]))[0] ?? null; }

/** Optional contract scan. Only runs when RUGCHECK_ENABLED=true (public RugCheck report API, Solana). Returns undefined on any failure. */
export async function onchainFacts(chain: MemeChain, mint: string): Promise<OnchainFacts | undefined> {
  if (chain !== "solana" || process.env.RUGCHECK_ENABLED !== "true") return undefined;
  try {
    const r = await getJson<any>(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report`, 6000);
    const top10 = Array.isArray(r.topHolders) ? r.topHolders.slice(0, 10).reduce((a: number, h: any) => a + Number(h.pct ?? 0), 0) : undefined;
    const locked = Array.isArray(r.markets) ? Math.max(0, ...r.markets.map((m: any) => Number(m.lp?.lpLockedPct ?? 0))) : undefined;
    return { source: "rugcheck", mintAuthorityRenounced: r.mintAuthority === null || r.mintAuthority === undefined, freezeAuthorityRenounced: r.freezeAuthority === null || r.freezeAuthority === undefined,
      top10HoldersPct: top10, lpLockedPct: locked };
  } catch { return undefined; }
}

// ---------------------------------------------------------------- chain reads (read-only RPC)
const RPC: Record<MemeChain, string> = {
  solana: "https://api.mainnet-beta.solana.com", base: "https://mainnet.base.org", ethereum: "https://cloudflare-eth.com", bsc: "https://bsc-dataseed.binance.org",
};
export const rpcUrl = (c: MemeChain) => (process.env[`RPC_URL_${c.toUpperCase()}`] || (c === "solana" ? process.env.SOLANA_RPC_URL : "") || RPC[c]);
export async function rpc<T>(chain: MemeChain, method: string, params: unknown[], ms = 6000): Promise<T> {
  const r = await getJson<{ result?: T; error?: { message: string } }>(rpcUrl(chain), ms, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (r.error) throw new Error(`RPC ${method}: ${r.error.message}`);
  return r.result as T;
}

const WSOL = "So11111111111111111111111111111111111111112";
const nativePriceCache = new Map<string, { usd: number; at: number }>();
export async function nativeUsd(chain: MemeChain): Promise<number | null> {
  const key = chain === "solana" ? "solana" : chain === "bsc" ? "bsc" : "ethereum";
  const hit = nativePriceCache.get(key); if (hit && Date.now() - hit.at < 60_000) return hit.usd;
  const addr = key === "solana" ? WSOL : key === "bsc" ? "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c" : "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
  try { const p = (await pairsForTokens(key as MemeChain, [addr]))[0]; if (p) { nativePriceCache.set(key, { usd: p.priceUsd, at: Date.now() }); return p.priceUsd; } } catch { /* unpriced */ }
  return null;
}

export interface WalletRead { nativeSymbol: string; nativeBalance: number; totalUsd: number | null; tokens: { mint: string; symbol: string; amount: number; usd: number | null }[]; unpriced: number; source: string; note?: string }

/** Reads balances only. Solana: SOL + SPL tokens. EVM: native balance only (token balances need an indexer, which is not configured). */
export async function readWallet(chain: MemeChain, address: string): Promise<WalletRead> {
  const price = await nativeUsd(chain);
  if (chain !== "solana") {
    const hex = await rpc<string>(chain, "eth_getBalance", [address, "latest"]);
    const bal = Number(BigInt(hex)) / 1e18;
    return { nativeSymbol: NATIVE[chain], nativeBalance: bal, totalUsd: price === null ? null : bal * price, tokens: [], unpriced: 0, source: rpcUrl(chain).replace(/\/\/([^/]+).*/, "//$1"), note: "Token balances on this chain need an indexer; only the native balance is read." };
  }
  const [lam, tok, tok22] = await Promise.all([
    rpc<{ value: number }>(chain, "getBalance", [address]),
    rpc<{ value: any[] }>(chain, "getTokenAccountsByOwner", [address, { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }, { encoding: "jsonParsed" }]),
    rpc<{ value: any[] }>(chain, "getTokenAccountsByOwner", [address, { programId: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" }, { encoding: "jsonParsed" }]).catch(() => ({ value: [] })),
  ]);
  const held = [...tok.value, ...tok22.value].map((a) => a.account?.data?.parsed?.info).filter((i) => i && Number(i.tokenAmount?.uiAmount) > 0).map((i) => ({ mint: String(i.mint), amount: Number(i.tokenAmount.uiAmount) }));
  const top = held.sort((a, b) => b.amount - a.amount).slice(0, 60);
  let priced = new Map<string, MemePair>();
  try { priced = new Map((await pairsForTokens("solana", top.map((t) => t.mint))).map((p) => [p.tokenAddress, p])); } catch { /* leaves tokens unpriced */ }
  const tokens = top.map((t) => { const p = priced.get(t.mint); return { mint: t.mint, symbol: p?.symbol ?? t.mint.slice(0, 4) + "…", amount: t.amount, usd: p ? t.amount * p.priceUsd : null }; });
  const unpriced = tokens.filter((t) => t.usd === null).length;
  const sol = lam.value / 1e9;
  const total = price === null ? null : sol * price + tokens.reduce((a, t) => a + (t.usd ?? 0), 0);
  return { nativeSymbol: "SOL", nativeBalance: sol, totalUsd: total, tokens, unpriced, source: "Solana RPC + DexScreener prices", note: unpriced ? `${unpriced} token(s) have no market price and are not counted in the total.` : undefined };
}

// ---------------------------------------------------------------- user data
export async function loadStrategy(userId: string): Promise<MemeStrategy & { prompt: string }> {
  const { data: r } = await serviceDb().from("nova_meme_strategy").select("*").eq("user_id", userId).maybeSingle();
  if (!r) return { ...DEFAULT_STRATEGY, prompt: "" };
  const n = (x: unknown) => (x === null || x === undefined ? undefined : Number(x));
  return { prompt: r.prompt as string, enabled: Boolean(r.enabled), mode: r.mode, chains: r.chains, minLiquidityUsd: Number(r.min_liquidity_usd), minVolume24hUsd: Number(r.min_volume_24h_usd), minAgeMinutes: r.min_age_minutes, maxAgeHours: r.max_age_hours,
    maxFdvUsd: n(r.max_fdv_usd), minBuySellRatio: Number(r.min_buy_sell_ratio), minRugScore: r.min_rug_score, positionUsd: Number(r.position_usd), maxOpenPositions: r.max_open_positions, takeProfitPct: Number(r.take_profit_pct),
    stopLossPct: Number(r.stop_loss_pct), trailingStopPct: Number(r.trailing_stop_pct), slippageBps: r.slippage_bps, dailyLossLimitUsd: n(r.daily_loss_limit_usd) };
}
export async function loadRules(userId: string): Promise<TaughtRule[]> {
  const { data } = await serviceDb().from("nova_ai_rules").select("id,kind,text").eq("user_id", userId).eq("active", true).order("created_at").limit(200);
  return (data ?? []) as TaughtRule[];
}

export async function logEvent(userId: string, agent: "scanner" | "analyst" | "executor" | "risk" | "system" | "researcher" | "sniper", kind: string, message: string, p?: { token?: string; symbol?: string; detail?: Record<string, unknown> }) {
  await serviceDb().from("nova_agent_events").insert({ user_id: userId, agent, kind, message: message.slice(0, 600), token_address: p?.token ?? null, symbol: p?.symbol ?? null, detail: p?.detail ?? {} });
}


// ---------------------------------------------------------------- six agents: settings, survival, learning
export interface AgentSettings { sniper: boolean; rotate: boolean; strategist: boolean; mandate: Mandate | null; reviewMinutes: number; maxRotationsPerHour: number; survival: { startUsd: number | null; targetUsd: number | null; days: number | null } }
export async function loadAgentSettings(userId: string): Promise<AgentSettings> {
  const { data } = await serviceDb().from("nova_meme_strategy").select("agents").eq("user_id", userId).maybeSingle();
  const a = (data?.agents ?? {}) as Record<string, any>; const n = (x: unknown) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : null);
  return { sniper: a.sniper === true, rotate: a.rotate === true, strategist: a.strategist === true, mandate: parseMandate(a.mandate), reviewMinutes: Math.min(30, Math.max(3, Math.floor(Number(a.reviewMinutes) || 5))), maxRotationsPerHour: Math.min(10, Math.max(1, Math.floor(Number(a.maxRotationsPerHour) || 3))), survival: { startUsd: n(a.survival?.startUsd), targetUsd: n(a.survival?.targetUsd), days: n(a.survival?.days) } };
}
export async function saveAgentSettings(userId: string, patch: Partial<AgentSettings>): Promise<AgentSettings> {
  const cur = await loadAgentSettings(userId); const next: AgentSettings = { ...cur, ...patch, survival: { ...cur.survival, ...(patch.survival ?? {}) } };
  await serviceDb().from("nova_meme_strategy").update({ agents: next }).eq("user_id", userId); return next;
}
/** Survival state from what really closed in this book (paper or live). Open P&L is protected by the per-position stops. */
export async function survivalFor(userId: string, book: "paper" | "live", startUsd: number): Promise<SurvivalStatus> {
  const { data } = await serviceDb().from("nova_meme_positions").select("pnl_usd,closed_at").eq("user_id", userId).eq("status", "closed").eq("mode", book).order("closed_at", { ascending: true }).limit(200);
  const rows = data ?? []; const last = rows.length ? Date.parse(String(rows[rows.length - 1].closed_at)) : null;
  return survivalStatus({ startUsd, closedPnlUsd: rows.map((r) => Number(r.pnl_usd ?? 0)), lastClosedAt: last, now: Date.now() });
}
export async function agentReport(userId: string): Promise<{ settings: AgentSettings; plan: Plan | null; survival: SurvivalStatus; stats: ReturnType<typeof lessonStats>; lessons: unknown[] }> {
  const s = await loadStrategy(userId); const settings = await loadAgentSettings(userId); const book = s.mode === "live" || s.mode === "live_approval" ? "live" : "paper";
  const start = settings.survival.startUsd ?? s.positionUsd * s.maxOpenPositions; const db = serviceDb();
  const { data: ls } = await db.from("nova_agent_lessons").select("id,agent,symbol,entry_score,actual_pct,exit_reason,note,created_at,mode").eq("user_id", userId).order("id", { ascending: false }).limit(200);
  const g = settings.survival; const plan = g.startUsd && g.targetUsd && g.days ? goalPlan({ startUsd: g.startUsd, targetUsd: g.targetUsd, days: g.days }) : null;
  return { settings, plan, survival: await survivalFor(userId, book, start), stats: lessonStats((ls ?? []).map((l) => ({ agent: String(l.agent), entryScore: l.entry_score === null ? null : Number(l.entry_score), actualPct: Number(l.actual_pct ?? 0) }))), lessons: (ls ?? []).slice(0, 12) };
}
async function recordLesson(userId: string, pos: any, pnl: number, reason: string, mode: "paper" | "live") {
  try {
    const db = serviceDb(); const { data: buy } = await db.from("nova_trade_log").select("agent,evidence").eq("user_id", userId).eq("position_id", pos.id).eq("side", "buy").limit(1).maybeSingle();
    const cost = Number(pos.cost_usd); const actual = cost > 0 ? (pnl / cost) * 100 : 0; const ev = (buy?.evidence ?? {}) as Record<string, any>; const agent = buy?.agent === "sniper" ? "sniper" : reason === "rotation" ? "rotator" : "executor";
    await db.from("nova_agent_lessons").insert({ user_id: userId, position_id: pos.id, agent, token_address: pos.token_address, symbol: pos.symbol, entry_score: ev.momentum ?? null, actual_pct: +actual.toFixed(2), exit_reason: reason, mode,
      note: `Entered with momentum ${ev.momentum ?? "n/a"} / research ${ev.research ?? "n/a"}; ended ${actual >= 0 ? "+" : ""}${actual.toFixed(1)}% by ${reason.replace("_", " ")}.`.slice(0, 390) });
  } catch { /* learning must never break trading */ }
}
/** Jupiter's token index as OnchainFacts for the Researcher and Sniper. */
async function researchFacts(p: MemePair, base?: OnchainFacts) {
  if (p.chain !== "solana") return { facts: base };
  let j = null as Awaited<ReturnType<typeof tokenFacts>>; try { j = await tokenFacts(p.tokenAddress); } catch { /* optional */ }
  if (!j && !base) return { facts: undefined };
  const facts: OnchainFacts = { ...(base ?? { source: "jupiter" }), source: base?.source ?? "jupiter" };
  if (facts.mintAuthorityRenounced === undefined && j?.mintAuthorityDisabled !== null && j?.mintAuthorityDisabled !== undefined) facts.mintAuthorityRenounced = j.mintAuthorityDisabled;
  if (facts.freezeAuthorityRenounced === undefined && j?.freezeAuthorityDisabled !== null && j?.freezeAuthorityDisabled !== undefined) facts.freezeAuthorityRenounced = j.freezeAuthorityDisabled;
  if (facts.top10HoldersPct === undefined && j?.top10Pct !== null && j?.top10Pct !== undefined) facts.top10HoldersPct = j.top10Pct;
  return { facts, holders: j?.holders ?? undefined, devPct: j?.devPct ?? undefined, organic: (j as any)?.organic ?? undefined };
}
async function recentEvent(userId: string, kind: string, minutes: number): Promise<boolean> {
  const { data } = await serviceDb().from("nova_agent_events").select("id").eq("user_id", userId).eq("kind", kind).gte("created_at", new Date(Date.now() - minutes * 60_000).toISOString()).limit(1);
  return Boolean(data?.length);
}


/** Optional AI reviewer (the user's own connected model). It sees only verified numbers and can only veto or shrink an entry. */
async function aiReview(userId: string, p: MemePair, facts: Record<string, unknown>, surv: SurvivalStatus): Promise<AiVerdict | null> {
  const ai = await loadAiClient(userId).catch(() => null); if (!ai) return null;
  try {
    const c = await ai.client.chat([{ role: "system", content: SURVIVAL_CHARTER }, { role: "user", content: JSON.stringify({ token: p.symbol, chain: p.chain, ageMinutes: p.ageMinutes ?? "unknown", liquidityUsd: Math.round(p.liquidityUsd), volume24hUsd: Math.round(p.volume24hUsd), buys1h: p.buys1h, sells1h: p.sells1h, change: p.change, survivalMode: surv.mode, drawdownPct: +surv.drawdownPct.toFixed(1), ...facts }) }], { maxTokens: 300, temperature: 0.1 });
    return parseVerdict(c.text);
  } catch { return null; }
}

/** Plain-language reason. Built from the real numbers; if the user's AI is connected it may rephrase, but never adds facts. */
async function explain(userId: string, p: MemePair, reasons: string[], taught: TaughtRule[]): Promise<string> {
  const base = reasons.join(". ") + ".";
  const ai = await loadAiClient(userId).catch(() => null);
  if (!ai) return base;
  try {
    const c = await ai.client.chat([
      { role: "system", content: "You are the Analyst agent of a memecoin trading assistant. Rewrite the verified facts as 2 short plain sentences for the user. Use ONLY the facts given. Do not predict prices, do not promise profit, do not add numbers." },
      { role: "user", content: `Token ${p.symbol}. Facts: ${reasons.join(" | ")}. User's taught rules: ${taught.map((t) => t.text).join(" | ") || "none"}.` },
    ], { maxTokens: 160, temperature: 0.2 });
    return c.text.trim().slice(0, 500) || base;
  } catch { return base; }
}

async function buyPaper(userId: string, s: MemeStrategy, p: MemePair, sizeUsd: number, reason: string, evidence: Record<string, unknown>, rulesApplied: string[], agent: "executor" | "copy" | "user" | "sniper", sourceWallet?: string, walletId?: string | null) {
  const db = serviceDb();
  const fill = paperBuy(p.priceUsd, sizeUsd, s.slippageBps);
  const { data: pos } = await db.from("nova_meme_positions").insert({ user_id: userId, wallet_id: walletId ?? null, mode: "paper", chain: p.chain, token_address: p.tokenAddress, symbol: p.symbol, name: p.name, image_url: p.imageUrl ?? null,
    entry_price: fill.fillPrice, qty: fill.qty, cost_usd: sizeUsd, peak_price: fill.fillPrice, stop_loss_pct: s.stopLossPct, trailing_stop_pct: s.trailingStopPct, take_profit_pct: s.takeProfitPct }).select("id").single();
  await db.from("nova_trade_log").insert({ user_id: userId, position_id: pos?.id ?? null, mode: "paper", agent, side: "buy", chain: p.chain, token_address: p.tokenAddress, symbol: p.symbol, image_url: p.imageUrl ?? null,
    price: fill.fillPrice, qty: fill.qty, usd: sizeUsd, status: "simulated_fill", reason, evidence: { ...evidence, modelled_slippage_bps: s.slippageBps, modelled_fee_bps: 30 }, rules_applied: rulesApplied, source_wallet: sourceWallet ?? null, simulated: true });
  await logEvent(userId, "executor", "paper_buy", `Paper buy ${p.symbol} for $${sizeUsd.toFixed(2)} at ${fill.fillPrice.toPrecision(4)} (simulated fill, not a real trade).`, { token: p.tokenAddress, symbol: p.symbol });
  await notify(userId, "trade", `Paper buy: ${p.symbol}`, `$${sizeUsd.toFixed(2)} simulated. ${reason.slice(0, 160)}`);
}

export async function closePaper(userId: string, pos: any, price: number, reason: "take_profit" | "stop_loss" | "trailing_stop" | "manual" | "copy_exit" | "risk" | "rotation", why: string, slippageBps: number, agent: "executor" | "copy" | "user" = "executor", sourceWallet?: string) {
  const db = serviceDb();
  const sell = paperSell(price, Number(pos.qty), slippageBps);
  const pnl = sell.proceedsUsd - Number(pos.cost_usd);
  await db.from("nova_meme_positions").update({ status: "closed", exit_price: sell.fillPrice, exit_reason: reason, pnl_usd: pnl, closed_at: new Date().toISOString() }).eq("id", pos.id).eq("user_id", userId).eq("status", "open");
  await db.from("nova_trade_log").insert({ user_id: userId, position_id: pos.id, mode: "paper", agent, side: "sell", chain: pos.chain, token_address: pos.token_address, symbol: pos.symbol, image_url: pos.image_url,
    price: sell.fillPrice, qty: pos.qty, usd: sell.proceedsUsd, status: "simulated_fill", reason: why, evidence: { pnl_usd: pnl, entry_price: Number(pos.entry_price), exit_reason: reason }, source_wallet: sourceWallet ?? null, simulated: true });
  await logEvent(userId, "executor", "paper_sell", `Paper sell ${pos.symbol}: ${reason.replace("_", " ")}, ${pnl >= 0 ? "+" : "-"}$${Math.abs(pnl).toFixed(2)} (simulated).`, { token: pos.token_address, symbol: pos.symbol });
  await recordLesson(userId, pos, pnl, reason, "paper");
  await notify(userId, "trade", `Paper sell: ${pos.symbol}`, `${why} Result ${pnl >= 0 ? "+" : "-"}$${Math.abs(pnl).toFixed(2)} (simulated).`);
  return pnl;
}

/** Sells part of a paper position (fraction 0..1) and keeps the rest open. 100% closes it like any other exit. */
export async function sellPaperPart(userId: string, pos: any, fraction: number, price: number, slippageBps: number, why: string) {
  if (!(fraction > 0)) throw new Error("Nothing to sell.");
  if (fraction >= 0.999) return closePaper(userId, pos, price, "manual", why, slippageBps, "user");
  const db = serviceDb();
  const qty = Number(pos.qty), cost = Number(pos.cost_usd), sellQty = qty * fraction, costPart = cost * fraction;
  const sell = paperSell(price, sellQty, slippageBps);
  const pnl = sell.proceedsUsd - costPart;
  await db.from("nova_meme_positions").update({ qty: qty - sellQty, cost_usd: cost - costPart, realised_usd: Number(pos.realised_usd ?? 0) + pnl }).eq("id", pos.id).eq("user_id", userId).eq("status", "open");
  await db.from("nova_trade_log").insert({ user_id: userId, position_id: pos.id, mode: "paper", agent: "user", side: "sell", chain: pos.chain, token_address: pos.token_address, symbol: pos.symbol, image_url: pos.image_url,
    price: sell.fillPrice, qty: sellQty, usd: sell.proceedsUsd, status: "simulated_fill", reason: why, evidence: { pnl_usd: pnl, entry_price: Number(pos.entry_price), exit_reason: "manual", partial: true, fraction }, simulated: true });
  await logEvent(userId, "executor", "paper_sell", `Paper sell ${Math.round(fraction * 100)}% of ${pos.symbol}, ${pnl >= 0 ? "+" : "-"}$${Math.abs(pnl).toFixed(2)} (simulated).`, { token: pos.token_address, symbol: pos.symbol });
  return pnl;
}

/** Re-prices open paper positions and applies the stop / take-profit / trailing stop. Cheap: one batched price call per chain. */
export async function tickPositions(userId: string, s: MemeStrategy): Promise<{ checked: number; closed: number }> {
  const db = serviceDb();
  try { await (await import("./live.ts")).reconcileSoon(userId); } catch { /* positions are checked again next cycle */ }
  const { data: open } = await db.from("nova_meme_positions").select("*").eq("user_id", userId).eq("status", "open").in("mode", ["paper", "live"]).limit(100);
  if (!open?.length) return { checked: 0, closed: 0 };
  const prices = new Map<string, number>(); const pairMap = new Map<string, MemePair>();
  for (const chain of new Set<MemeChain>(open.map((o) => o.chain as MemeChain))) {
    try { for (const p of await pairsForTokens(chain, open.filter((o) => o.chain === chain).map((o) => o.token_address as string))) { prices.set(chain + ":" + p.tokenAddress, p.priceUsd); pairMap.set(chain + ":" + p.tokenAddress, p); } } catch { /* keep positions as they are */ }
  }
  let closed = 0;
  // The Strategist: a connected AI that judges each open position instead of only following fixed numbers. Stop-loss and trailing stop stay as hard floors.
  const thinker = await import("./thinker.ts"); const agS = await loadAgentSettings(userId); const think = await thinker.strategistReady(userId, agS);
  const results = think ? await thinker.recentResults(userId, open[0].mode === "live" ? "live" : "paper") : []; let reviews = 0; const maxReviews = 4;
  for (const pos of open) {
    const price = prices.get(pos.chain + ":" + pos.token_address); if (!price) continue;
    const r = tickPosition({ entryPrice: Number(pos.entry_price), peakPrice: Number(pos.peak_price), stopLossPct: Number(pos.stop_loss_pct), trailingStopPct: Number(pos.trailing_stop_pct), takeProfitPct: Number(pos.take_profit_pct) }, price);
    if (r.peak > Number(pos.peak_price)) await db.from("nova_meme_positions").update({ peak_price: r.peak }).eq("id", pos.id).eq("user_id", userId);
    const hardExit = Boolean(r.exit && r.exit.reason !== "take_profit");                               // stop-loss and trailing stop are hard floors: no AI in the way
    if (think && pos.auto_exit !== false && !hardExit && reviews < maxReviews) {
      const forced = r.exit?.reason === "take_profit"; const due = !pos.ai_next_check_at || Date.parse(String(pos.ai_next_check_at)) <= Date.now(); const pair = pairMap.get(pos.chain + ":" + pos.token_address);
      if ((forced || due) && pair) {                                                                  // a reached profit target is judged by the AI: take it, or let it run
        reviews++; const res = await thinker.reviewPosition(userId, s, agS, pos, pair, price, forced, results);
        if (res === "closed") { closed++; continue; }
        if (res === "kept") continue;
      }
    }
    if (r.exit) {
      const label = r.exit.reason === "stop_loss" ? `Price ${price.toPrecision(4)} fell to the ${pos.stop_loss_pct}% stop (${r.exit.trigger.toPrecision(4)})` : r.exit.reason === "take_profit" ? `Price ${price.toPrecision(4)} reached the +${pos.take_profit_pct}% target` : `Price ${price.toPrecision(4)} fell ${pos.trailing_stop_pct}% from its peak of ${r.peak.toPrecision(4)}`;
      if (pos.mode === "live") {
        if (pos.auto_exit === false) continue;                                  // the user turned exits off for this position
        try {
          const { liveSell } = await import("./live.ts");
          await liveSell(userId, { mint: pos.token_address as string, fraction: 1, slippageBps: Math.max(s.slippageBps, 300), agent: "executor", reason: label + ".", exitReason: r.exit.reason }); closed++;
        } catch (e) { await logEvent(userId, "risk", "live_exit_failed", `Could not sell ${pos.symbol} at its ${r.exit.reason.replace("_", " ")}: ${e instanceof Error ? e.message : "failed"} It will be retried next cycle.`.slice(0, 590), { token: pos.token_address, symbol: pos.symbol }); }
        continue;
      }
      await closePaper(userId, pos, price, r.exit.reason, label + ".", s.slippageBps); closed++;
    }
  }
  return { checked: open.length, closed };
}

/** One Scanner -> Analyst -> Risk -> Executor pass for a user. Bounded work: at most `maxBuys` entries per pass. */
export async function runUserCycle(userId: string, opts: { maxBuys?: number; skipLogLimit?: number } = {}): Promise<{ scanned: number; bought: number; proposed: number; skipped: number; ticks: { checked: number; closed: number }; errors: string[] }> {
  const db = serviceDb();
  const s = await loadStrategy(userId);
  const out = { scanned: 0, bought: 0, proposed: 0, skipped: 0, ticks: { checked: 0, closed: 0 }, errors: [] as string[] };
  out.ticks = await tickPositions(userId, s);                                 // stops protect open positions even when new entries are switched off
  if (!s.enabled) return out;
  const ag = await loadAgentSettings(userId);
  const rules = await loadRules(userId); const compiled = compileRules(rules);
  const { pairs, errors } = await scanCandidates(s.chains); out.errors = errors; out.scanned = pairs.length;
  await logEvent(userId, "scanner", "scan", `Scanned ${pairs.length} fresh tokens on ${s.chains.join(", ")}.`, { detail: { errors } });
  const posMode = s.mode === "live" || s.mode === "live_approval" ? "live" : "paper";            // paper and live are separate books
  const { data: open } = await db.from("nova_meme_positions").select("token_address,cost_usd").eq("user_id", userId).eq("status", "open").eq("mode", posMode);
  const openAddr = new Set<string>((open ?? []).map((o) => o.token_address as string)); let openCost = (open ?? []).reduce((a, o) => a + Number(o.cost_usd), 0); let openCount = open?.length ?? 0;
  const since = new Date(); since.setUTCHours(0, 0, 0, 0);
  const { data: lossRows } = await db.from("nova_meme_positions").select("pnl_usd").eq("user_id", userId).eq("status", "closed").eq("mode", posMode).gte("closed_at", since.toISOString());
  const lossToday = (lossRows ?? []).reduce((a, r) => a + Math.min(0, Number(r.pnl_usd ?? 0)), 0) * -1;
  let budget = s.positionUsd * s.maxOpenPositions;                          // paper bankroll = what the strategy is allowed to deploy
  const isLive = s.mode === "live" || s.mode === "live_approval";
  if (isLive) {
    const live = await import("./live.ts");
    try {
      await live.assertLive(userId);
      const w = await live.getWallet(userId);
      if (!w) { await logEvent(userId, "risk", "blocked", "Live mode needs your trading wallet. Create it in Account > Wallet.", {}); return out; }
      const v = await live.walletValue(w.address);
      const cash = Math.max(0, (v.sol - live.liveLimits().reserveSol) * (v.solUsd ?? 0));
      budget = Math.min(budget, openCost + cash);                            // never plan to spend more than the wallet really holds
    } catch (e) { await logEvent(userId, "risk", "blocked", `Live trading paused: ${e instanceof Error ? e.message : "unavailable"}`.slice(0, 590), {}); return out; }
  }
  const surv = await survivalFor(userId, posMode, ag.survival.startUsd ?? s.positionUsd * s.maxOpenPositions);
  if (!surv.allowEntries) {
    if (!(await recentEvent(userId, "survival_pause", 30))) { await logEvent(userId, "risk", "survival_pause", `Guardian: ${surv.reason}`, { detail: { mode: surv.mode, drawdownPct: surv.drawdownPct, lossStreak: surv.lossStreak } }); await notify(userId, "risk", "Agents are standing aside", surv.reason); }
    await db.from("nova_meme_strategy").update({ last_cycle_at: new Date().toISOString() }).eq("user_id", userId); return out;
  }
  if (surv.mode === "cautious" && !(await recentEvent(userId, "survival_cautious", 60))) await logEvent(userId, "risk", "survival_cautious", `Guardian: ${surv.reason}`, {});
  const wantUsd = entrySize(s.positionUsd, surv, s.positionUsd);
  let researchLogs = 0, gateLogged = false; const strong: { pair: MemePair; score: number; metrics: Record<string, unknown> }[] = [];
  let skipLogs = 0; const maxBuys = opts.maxBuys ?? 2;
  for (const p of pairs.sort((a, b) => b.volume24hUsd - a.volume24hUsd)) {
    if (out.bought + out.proposed >= maxBuys) break;
    const facts = await onchainFacts(p.chain, p.tokenAddress);
    const d = evaluateToken(p, s, compiled, { openAddresses: openAddr, onchain: facts });
    if (d.action === "skip") {
      out.skipped++;
      if (skipLogs < (opts.skipLogLimit ?? 3) && !d.failed.includes("Already holding this token")) {
        skipLogs++;
        await db.from("nova_trade_log").insert({ user_id: userId, mode: "analysis", agent: "analyst", side: "skip", chain: p.chain, token_address: p.tokenAddress, symbol: p.symbol, image_url: p.imageUrl ?? null, price: p.priceUsd,
          status: "skipped", reason: d.failed.slice(0, 4).join(". ") + ".", evidence: d.metrics, rules_applied: d.rulesApplied, simulated: true });
      }
      continue;
    }
    const rf = await researchFacts(p, facts); const rs = researchCoin({ pair: p, facts: rf.facts, holders: rf.holders, devPct: rf.devPct, organicScore: rf.organic }); const mom = momentumScore(p);
    const ev = { ...d.metrics, momentum: mom, research: rs.score, research_unknown: rs.unknown };
    if (researchLogs < 3) { researchLogs++; await logEvent(userId, "researcher", "research", `${p.symbol}: research ${rs.score}/100. ${rs.flags[0] ?? rs.verified[0] ?? "Nothing verified."} Unknown: ${rs.unknown.join(", ") || "none"}.`, { token: p.tokenAddress, symbol: p.symbol }); }
    if (rs.flags.some((f) => /active/i.test(f)) || (rf.facts && rs.score < 45)) {
      out.skipped++; await db.from("nova_trade_log").insert({ user_id: userId, mode: "analysis", agent: "researcher", side: "skip", chain: p.chain, token_address: p.tokenAddress, symbol: p.symbol, image_url: p.imageUrl ?? null, price: p.priceUsd, status: "skipped", reason: (rs.flags.slice(0, 3).join(". ") || `Research score ${rs.score}`) + ".", evidence: ev, rules_applied: d.rulesApplied, simulated: true }); continue;
    }
    strong.push({ pair: p, score: mom, metrics: ev });
    let verdict: AiVerdict | null = null; let wantHere = wantUsd;
    if (ag.strategist && (await import("./thinker.ts").then((m) => m.strategistReady(userId, ag)))) {
      // The Strategist weighs this coin against what the user wants and says why. It can skip or shrink the entry, never enlarge it.
      const th = await import("./thinker.ts");
      const t = await th.think(userId, strategistSystem(ag.mandate), { token: p.symbol, chain: p.chain, ageMinutes: p.ageMinutes ?? "unknown", priceUsd: p.priceUsd, liquidityUsd: Math.round(p.liquidityUsd), volume24hUsd: Math.round(p.volume24hUsd), fdvUsd: p.fdvUsd ?? "unknown",
        buys1h: p.buys1h, sells1h: p.sells1h, buys24h: p.buys24h, sells24h: p.sells24h, change: p.change, momentum: mom, research: rs.score, flags: rs.flags.slice(0, 4), verified: rs.verified.slice(0, 4), unknown: rs.unknown,
        sizeLimitUsd: wantUsd, openPositions: openCount, maxOpenPositions: s.maxOpenPositions, lostTodayUsd: +lossToday.toFixed(2), survivalMode: surv.mode, drawdownPct: +surv.drawdownPct.toFixed(1), recentClosedTradesPct: await th.recentResults(userId, posMode),
        levelsApplied: { stopLossPct: s.stopLossPct, trailingStopPct: s.trailingStopPct } }, ENTRY_FORMAT);
      const g = guardEntry(t, wantUsd);
      if (t) {
        (ev as Record<string, unknown>).ai_thesis = t.thesis; (ev as Record<string, unknown>).ai_confidence = t.confidence; (ev as Record<string, unknown>).ai_invalidation = t.invalidation; (ev as Record<string, unknown>).ai_reasons = t.reasons;
        await logEvent(userId, "analyst", "think", `${p.symbol}: ${t.action === "buy" ? "buy" : "pass"} (${t.confidence}%) — ${t.thesis || t.reasons[0] || "no note"}`.slice(0, 590), { token: p.tokenAddress, symbol: p.symbol, detail: { reasons: t.reasons, invalidation: t.invalidation } });
      }
      if (g.decision === "skip") {
        out.skipped++; await db.from("nova_trade_log").insert({ user_id: userId, mode: "analysis", agent: "analyst", side: "skip", chain: p.chain, token_address: p.tokenAddress, symbol: p.symbol, image_url: p.imageUrl ?? null, price: p.priceUsd, status: "skipped", reason: `AI Strategist passed: ${g.why}`.slice(0, 400), evidence: ev, rules_applied: [], simulated: true });
        continue;
      }
      wantHere = g.sizeUsd;
    } else {
      verdict = await aiReview(userId, p, { momentum: mom, research: rs.score, flags: rs.flags.slice(0, 4), verified: rs.verified.slice(0, 4), unknown: rs.unknown }, surv);
    }
    if (verdict) {
      (ev as Record<string, unknown>).ai_verdict = verdict.decision; await logEvent(userId, "analyst", "ai_review", `AI review of ${p.symbol}: ${verdict.decision} (${verdict.confidence}%). ${verdict.reasons[0] ?? ""}`.slice(0, 590), { token: p.tokenAddress, symbol: p.symbol });
      if (verdict.decision === "skip") { out.skipped++; await db.from("nova_trade_log").insert({ user_id: userId, mode: "analysis", agent: "analyst", side: "skip", chain: p.chain, token_address: p.tokenAddress, symbol: p.symbol, image_url: p.imageUrl ?? null, price: p.priceUsd, status: "skipped", reason: `AI reviewer said skip: ${verdict.reasons.join(". ") || "thin evidence"}.`, evidence: ev, rules_applied: d.rulesApplied, simulated: true }); continue; }
      if (verdict.decision === "reduce") wantHere = +(wantUsd * 0.5).toFixed(2);
    }
    const gate = riskGate({ strategy: s, openCount, openCostUsd: openCost, budgetUsd: budget, realisedLossTodayUsd: lossToday, wantUsd: wantHere });
    if (!gate.ok) {
      if (!gateLogged) { gateLogged = true; await logEvent(userId, "risk", "blocked", `Risk blocked ${p.symbol}: ${gate.blockers[0]}.`, { token: p.tokenAddress, symbol: p.symbol }); }
      if (ag.rotate && strong.length < 6) continue;      // keep looking: the Rotator may swap a weak holding for one of these
      break;
    }
    const reason = await explain(userId, p, d.reasons, compiled.advisory);
    if (s.mode === "analysis") { out.skipped++; await logEvent(userId, "analyst", "would_buy", `Would buy ${p.symbol} (analysis only). ${d.reasons[0]}.`, { token: p.tokenAddress, symbol: p.symbol }); continue; }
    if (s.mode === "live_approval") {
      await db.from("nova_trade_log").insert({ user_id: userId, mode: "live", agent: "executor", side: "buy", chain: p.chain, token_address: p.tokenAddress, symbol: p.symbol, image_url: p.imageUrl ?? null, price: p.priceUsd, usd: gate.sizeUsd,
        status: "awaiting_approval", reason, evidence: ev, rules_applied: d.rulesApplied, simulated: true });
      await notify(userId, "approval", `Approve a buy? ${p.symbol}`, `$${gate.sizeUsd.toFixed(2)} proposed. Nothing is sent until you approve.`);
      out.proposed++; openAddr.add(p.tokenAddress); continue;
    }
    if (s.mode === "live") {
      const live = await import("./live.ts");
      if (gate.sizeUsd < live.liveLimits().minUsd) { await logEvent(userId, "risk", "blocked", `Live buy of ${p.symbol} skipped: only $${gate.sizeUsd.toFixed(2)} of budget is free and the minimum is $${live.liveLimits().minUsd}.`, { token: p.tokenAddress, symbol: p.symbol }); break; }
      try {
        const r = await live.liveBuy(userId, { token: { mint: p.tokenAddress, symbol: p.symbol, name: p.name, image: p.imageUrl ?? null }, usd: gate.sizeUsd, slippageBps: s.slippageBps, agent: "executor", reason, evidence: ev, rules: d.rulesApplied,
          exit: { stopLossPct: s.stopLossPct, trailingStopPct: s.trailingStopPct, takeProfitPct: s.takeProfitPct, auto: true } });
        out.bought++; openAddr.add(p.tokenAddress); openCost += r.costUsd; openCount++;
      } catch (e) { await logEvent(userId, "risk", "live_buy_failed", `Live buy of ${p.symbol} failed: ${e instanceof Error ? e.message : "unknown"}`.slice(0, 590), { token: p.tokenAddress, symbol: p.symbol }); out.errors.push(e instanceof Error ? e.message : "live buy failed"); break; }
      continue;
    }
    await buyPaper(userId, s, p, gate.sizeUsd, reason, ev, d.rulesApplied, "executor");
    out.bought++; openAddr.add(p.tokenAddress); openCost += gate.sizeUsd; openCount++;
  }
  if (ag.sniper && out.bought + out.proposed < maxBuys + 1) {
    for (const p of pairs.filter((x) => x.ageMinutes !== undefined && x.ageMinutes <= 45 && !openAddr.has(x.tokenAddress)).sort((a, b) => b.liquidityUsd - a.liquidityUsd).slice(0, 6)) {
      const rf = await researchFacts(p, await onchainFacts(p.chain, p.tokenAddress)); const sn = sniperCheck(p, rf.facts, wantUsd);
      if (!sn.ok) { if (researchLogs < 5) { researchLogs++; await logEvent(userId, "sniper", "sniper_pass", `Passed on ${p.symbol} (${p.ageMinutes}m old): ${sn.failed[0]}.`, { token: p.tokenAddress, symbol: p.symbol }); } continue; }
      const gate = riskGate({ strategy: s, openCount, openCostUsd: openCost, budgetUsd: budget, realisedLossTodayUsd: lossToday, wantUsd: sn.probeUsd });
      if (!gate.ok) { await logEvent(userId, "risk", "blocked", `Risk blocked sniper entry ${p.symbol}: ${gate.blockers[0]}.`, { token: p.tokenAddress, symbol: p.symbol }); break; }
      const reason = `Sniper probe: ${sn.why.join("; ")}. Contract checks verified clean. Small size on purpose.`; const evs = { momentum: momentumScore(p), sniper: true, age_minutes: p.ageMinutes, liquidity_usd: p.liquidityUsd };
      if (s.mode === "analysis") { await logEvent(userId, "sniper", "would_buy", `Would snipe ${p.symbol} (analysis only).`, { token: p.tokenAddress, symbol: p.symbol }); break; }
      if (posMode === "live") {            // brand-new coins never get real money without your tap
        await db.from("nova_trade_log").insert({ user_id: userId, mode: "live", agent: "sniper", side: "buy", chain: p.chain, token_address: p.tokenAddress, symbol: p.symbol, image_url: p.imageUrl ?? null, price: p.priceUsd, usd: Math.max(gate.sizeUsd, 0), status: "awaiting_approval", reason, evidence: evs, rules_applied: [], simulated: true });
        await notify(userId, "approval", `Approve a sniper buy? ${p.symbol}`, `$${gate.sizeUsd.toFixed(2)} probe on a ${p.ageMinutes}-minute-old coin. Nothing is sent until you approve.`); out.proposed++; break;
      }
      await buyPaper(userId, { ...s, stopLossPct: Math.min(s.stopLossPct, 15) }, p, gate.sizeUsd, reason, evs, [], "sniper"); out.bought++; openAddr.add(p.tokenAddress); openCost += gate.sizeUsd; openCount++; break;
    }
  }
  if (ag.rotate) { try { await rotatePass(userId, s, posMode, ag, strong, pairs, wantUsd, out); } catch (e) { out.errors.push(e instanceof Error ? e.message : "rotation failed"); } }
  await db.from("nova_meme_strategy").update({ last_cycle_at: new Date().toISOString() }).eq("user_id", userId);
  return out;
}

/** Rotator. Paper: switches automatically when the maths says so. Live: only suggests, because every real switch costs fees twice. */
async function rotatePass(userId: string, s: MemeStrategy & { prompt: string }, book: "paper" | "live", ag: AgentSettings, strong: { pair: MemePair; score: number; metrics: Record<string, unknown> }[], _pairs: MemePair[], wantUsd: number, out: { bought: number; errors: string[] }) {
  const db = serviceDb(); const { data: open } = await db.from("nova_meme_positions").select("*").eq("user_id", userId).eq("status", "open").eq("mode", book).limit(50); if (!open?.length || !strong.length) return;
  const held = new Map<string, MemePair>(); for (const chain of new Set<MemeChain>(open.map((o) => o.chain as MemeChain))) for (const p of await pairsForTokens(chain, open.filter((o) => o.chain === chain).map((o) => o.token_address as string))) held.set(p.tokenAddress, p);
  const hourAgo = new Date(Date.now() - 3600_000).toISOString(); const { data: done } = await db.from("nova_meme_positions").select("id").eq("user_id", userId).eq("mode", book).eq("exit_reason", "rotation").gte("closed_at", hourAgo);
  const plan = rotationPlan({ positions: open.filter((o) => held.has(o.token_address as string)).map((o) => ({ id: o.id as string, mint: o.token_address as string, symbol: o.symbol as string, score: momentumScore(held.get(o.token_address as string)!), valueUsd: Number(o.qty) * held.get(o.token_address as string)!.priceUsd, costUsd: Number(o.cost_usd), heldMinutes: (Date.now() - Date.parse(String(o.opened_at))) / 60_000 })),
    candidates: strong.map((c) => ({ mint: c.pair.tokenAddress, symbol: c.pair.symbol, score: c.score })), feeBps: 30, slippageBps: s.slippageBps, minEdge: 15, holdFloor: 50, minHoldMinutes: 15, maxPerHour: ag.maxRotationsPerHour, doneLastHour: done?.length ?? 0 });
  if (!plan.rotate || !plan.sell || !plan.buy) return;
  const pos = open.find((o) => o.id === plan.sell!.id)!; const cand = strong.find((c) => c.pair.tokenAddress === plan.buy!.mint)!;
  if (book === "live") {
    if (!(await recentEvent(userId, "rotation_suggestion", 60))) { await logEvent(userId, "executor", "rotation_suggestion", `Suggestion: switch ${plan.sell.symbol} to ${plan.buy.symbol}. ${plan.reason} Nothing was traded: sell and buy it yourself if you agree.`, { token: cand.pair.tokenAddress, symbol: cand.pair.symbol }); await notify(userId, "trade", `Rotation idea: ${plan.sell.symbol} to ${plan.buy.symbol}`, plan.reason.slice(0, 180)); }
    return;
  }
  const price = held.get(pos.token_address as string)!.priceUsd; const pnl = await closePaper(userId, pos, price, "rotation", plan.reason, s.slippageBps);
  const proceeds = Number(pos.cost_usd) + pnl; const size = Math.max(0, +Math.min(proceeds, wantUsd > 0 ? Math.max(wantUsd, Number(pos.cost_usd)) : proceeds).toFixed(2));
  if (size > 0) { await buyPaper(userId, s, cand.pair, size, `Rotation: ${plan.reason}`, cand.metrics, [], "executor"); out.bought++; }
  await logEvent(userId, "executor", "rotation", `Rotated ${plan.sell.symbol} to ${plan.buy.symbol} (simulated). ${plan.reason}`, { token: cand.pair.tokenAddress, symbol: cand.pair.symbol });
}

export { allocationBudget, buyPaper };
