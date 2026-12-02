const test = require("node:test"); const assert = require("node:assert/strict");
const T = require("../.build/core/memecoin/strategist.js");

test("parseThought accepts a clean answer and clamps wild numbers", () => {
  const t = T.parseThought('noise {"action":"BUY","confidence":250,"sizeFraction":9,"thesis":"Buyers dominate","reasons":["a","b"],"nextCheckMinutes":1,"trailPct":99,"targetPct":2} tail');
  assert.equal(t.action, "buy"); assert.equal(t.confidence, 100); assert.equal(t.sizeFraction, 1); assert.equal(t.nextCheckMinutes, 3); assert.equal(t.trailPct, 35); assert.equal(t.targetPct, 10);
});
test("parseThought rejects junk and unknown actions", () => {
  assert.equal(T.parseThought("hello"), null); assert.equal(T.parseThought('{"action":"moon"}'), null); assert.equal(T.parseThought('{"action":'), null);
});
test("entry guard: only a confident buy proceeds and size can never grow", () => {
  const mk = (o) => T.parseThought(JSON.stringify({ action: "buy", confidence: 80, sizeFraction: 1, thesis: "x", ...o }));
  assert.equal(T.guardEntry(mk({}), 10).sizeUsd, 10);
  assert.equal(T.guardEntry(mk({ sizeFraction: 0.5 }), 10).decision, "reduce");
  assert.equal(T.guardEntry(mk({ sizeFraction: 50 }), 10).sizeUsd, 10);
  assert.equal(T.guardEntry(mk({ confidence: 40 }), 10).decision, "skip");
  assert.equal(T.guardEntry(mk({ action: "skip" }), 10).decision, "skip");
  assert.equal(T.guardEntry(null, 10).decision, "proceed");
});
test("review guard: sell/trim always allowed, hold can only move trail/target sensibly", () => {
  const ctx = { pnlPct: 35, currentTargetPct: 40, currentTrailPct: 12 };
  const mk = (o) => T.parseThought(JSON.stringify({ confidence: 70, thesis: "t", ...o }));
  assert.equal(T.guardReview(mk({ action: "sell" }), ctx).action, "sell");
  assert.equal(T.guardReview(mk({ action: "trim", fraction: 0.5 }), ctx).fraction, 0.5);
  assert.equal(T.guardReview(mk({ action: "trim", fraction: 0.99 }), ctx).action, "sell");
  const h = T.guardReview(mk({ action: "hold", targetPct: 20, trailPct: 8 }), ctx);
  assert.equal(h.action, "hold"); assert.equal(h.trailPct, 8); assert.ok(h.targetPct >= 45);       // never below current profit + 10
  assert.equal(T.guardReview(null, ctx), null); assert.equal(T.guardReview(mk({ action: "buy" }), ctx), null);
});
test("system prompt carries the mandate and the hard rules", () => {
  const m = T.parseMandate({ goal: "Pay for a laptop", startUsd: 46, targetUsd: 1800, days: 1, risk: "aggressive", notes: "" });
  const s = T.strategistSystem(m); assert.ok(s.includes("laptop")); assert.ok(s.includes("Never promise profit")); assert.ok(s.includes("cannot move stops"));
  assert.equal(T.mandatePlan(m).verdict, "unrealistic");
  assert.equal(T.parseMandate({}), null);
});
test("chief reply parsing", () => {
  const c = T.parseChief('{"reply":"How much do you start with?","proposal":null}'); assert.equal(c.proposal, null);
  const d = T.parseChief('{"reply":"ok","proposal":{"goal":"g","startUsd":"20","risk":"careful"}}'); assert.equal(d.proposal.startUsd, 20); assert.equal(d.proposal.risk, "careful");
  assert.equal(T.parseChief("nope"), null);
});
test("journal groups by local day and coin, shows losses plainly", () => {
  const rows = [
    { created_at: "2026-12-01T10:00:00Z", symbol: "AAA", token_address: "a", usd: 12, pnl: 2 },
    { created_at: "2026-12-01T11:00:00Z", symbol: "BBB", token_address: "b", usd: 6, pnl: -4 },
    { created_at: "2026-12-01T12:00:00Z", symbol: "AAA", token_address: "a", usd: 11, pnl: 1 },
    { created_at: "2026-12-02T09:00:00Z", symbol: "CCC", token_address: "c", usd: 30, pnl: 10 },
    { created_at: "2026-12-01T23:30:00Z", symbol: "DDD", token_address: "d", usd: 5, pnl: -1 },     // Lagos (UTC+1) = Dec 2, 00:30
    { created_at: "bad", symbol: "X", token_address: "x", usd: 1, pnl: 1 }, { created_at: "2026-12-02T09:00:00Z", symbol: "Y", token_address: "y", usd: 1, pnl: null },
  ];
  const utc = T.aggregateJournal(rows, 0); assert.equal(utc.days.length, 2);
  const d1 = utc.days.find((d) => d.day === "2026-12-01"); assert.equal(d1.netUsd, -2); assert.equal(d1.verdict, "loss"); assert.equal(d1.grossProfitUsd, 3); assert.equal(d1.grossLossUsd, -5);
  assert.equal(d1.coins.find((c) => c.symbol === "AAA").trades, 2); assert.equal(d1.coins[0].symbol, "BBB");    // biggest absolute mover first
  const lag = T.aggregateJournal(rows, 60); assert.equal(lag.days.find((d) => d.day === "2026-12-02").coins.some((c) => c.symbol === "DDD"), true);
  assert.equal(utc.worstDay.day, "2026-12-01"); assert.equal(utc.bestDay.day, "2026-12-02"); assert.equal(utc.profitDays, 1); assert.equal(utc.lossDays, 1);
});
