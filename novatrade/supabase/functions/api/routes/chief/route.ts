import { CHIEF_SYSTEM, mandatePlan, parseChief, parseMandate, type Mandate } from "../../../_shared/core/memecoin/index.ts";
import { body, HttpError, rateLimit, route, v } from "../../../_shared/server/http.ts";
import { requireUser } from "../../../_shared/server/auth.ts";
import { loadAiClient } from "../../../_shared/server/ai.ts";
import { loadAgentSettings, saveAgentSettings } from "../../../_shared/server/memecoin.ts";

/**
 * Chief of Staff: collects what the user wants from trading and turns it into a mandate the Strategist works for.
 *  GET  -> { mandate, plan, strategist, aiConnected }   plan = honest maths on the goal (realistic / ambitious / unrealistic)
 *  POST { messages:[{role,content}] } -> { reply, proposal, plan }   a short conversation; needs the user's connected AI model
 *  PUT  { mandate?, strategist?, reviewMinutes? } -> saved state   the user confirms a mandate and switches the thinking AI on or off
 */
async function state(userId: string) {
  const a = await loadAgentSettings(userId); const ai = await loadAiClient(userId).catch(() => null);
  return { mandate: a.mandate, plan: mandatePlan(a.mandate), strategist: a.strategist, reviewMinutes: a.reviewMinutes, aiConnected: Boolean(ai), aiProvider: ai?.provider ?? null };
}
export const GET = route(async () => { const s = await requireUser(); return await state(s.userId); });

export const POST = route(async (req: Request) => {
  const s = await requireUser(); rateLimit(`chief:${s.userId}`, 20, 60_000); const b = await body(req);
  if (!Array.isArray(b.messages) || !b.messages.length || b.messages.length > 30) throw new HttpError(400, "Send between 1 and 30 messages.");
  const msgs = (b.messages as unknown[]).map((m) => { const o = m as Record<string, unknown>; return { role: o.role === "assistant" ? "assistant" as const : "user" as const, content: String(o.content ?? "").slice(0, 1500) }; }).filter((m) => m.content.trim());
  const ai = await loadAiClient(s.userId).catch(() => null);
  if (!ai) return { requiresConfig: true, reply: "Connect an AI model first (Account, then My AI), or fill in the form below.", proposal: null, plan: null };
  let reply = ""; try { const c = await ai.client.chat([{ role: "system", content: CHIEF_SYSTEM }, ...msgs], { maxTokens: 600, temperature: 0.3 }); reply = c.text; } catch (e) { throw new HttpError(502, `Your AI model did not answer: ${e instanceof Error ? e.message.slice(0, 160) : "unknown error"}`); }
  const parsed = parseChief(reply);
  if (!parsed) return { reply: reply.slice(0, 800) || "I did not get a clear answer. Try again.", proposal: null, plan: null };
  return { reply: parsed.reply, proposal: parsed.proposal, plan: mandatePlan(parsed.proposal) };
});

export const PUT = route(async (req: Request) => {
  const s = await requireUser(); const b = await body(req); const patch: Record<string, unknown> = {};
  if ("mandate" in b) {
    if (b.mandate === null) patch.mandate = null;
    else { const m = parseMandate(b.mandate); if (!m) throw new HttpError(400, "Give at least a goal or a target amount."); patch.mandate = m; if (m.startUsd || m.targetUsd || m.days) patch.survival = { startUsd: m.startUsd, targetUsd: m.targetUsd, days: m.days }; }
  }
  if ("strategist" in b) patch.strategist = v.bool(b, "strategist") === true;
  if ("reviewMinutes" in b) { const n = Number(b.reviewMinutes); if (!Number.isInteger(n) || n < 3 || n > 30) throw new HttpError(400, "Review every 3 to 30 minutes."); patch.reviewMinutes = n; }
  if (!Object.keys(patch).length) throw new HttpError(400, "Nothing to change.");
  await saveAgentSettings(s.userId, patch as never); return await state(s.userId);
});
export type { Mandate };
