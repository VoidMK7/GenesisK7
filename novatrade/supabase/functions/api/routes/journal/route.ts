import { aggregateJournal, type SellRow } from "../../../_shared/core/memecoin/index.ts";
import { route } from "../../../_shared/server/http.ts";
import { requireUser, serviceDb } from "../../../_shared/server/auth.ts";
import { q } from "../../../_shared/server/util.ts";

/**
 * Daily results for ONE book: ?mode=paper (default) or live, ?days=30 (1-90), ?tz=60 (minutes east of UTC, so days follow the user's clock).
 * Built only from sells that really happened (paper fills or confirmed swaps). Nothing is estimated or filled in.
 */
export const GET = route(async (req: Request) => {
  const s = await requireUser(); const mode = q(req, "mode") === "live" ? "live" : "paper";
  const days = Math.min(90, Math.max(1, Math.floor(Number(q(req, "days")) || 30))); const tz = Math.min(840, Math.max(-840, Math.round(Number(q(req, "tz")) || 0)));
  const since = new Date(Date.now() - (days + 1) * 86_400_000).toISOString();
  const { data } = await serviceDb().from("nova_trade_log").select("created_at,symbol,token_address,usd,evidence").eq("user_id", s.userId).eq("side", "sell").eq("mode", mode).gte("created_at", since).order("created_at", { ascending: false }).limit(3000);
  const rows: SellRow[] = (data ?? []).map((r) => ({ created_at: String(r.created_at), symbol: String(r.symbol ?? "?"), token_address: String(r.token_address ?? ""), usd: r.usd === null ? null : Number(r.usd), pnl: (r.evidence as Record<string, unknown> | null)?.pnl_usd === undefined ? null : Number((r.evidence as Record<string, unknown>).pnl_usd) }));
  const j = aggregateJournal(rows, tz, days);
  return { mode, ...j, simulated: mode === "paper", note: "Closed sells only. Open positions are in your portfolio until they are sold." };
});
