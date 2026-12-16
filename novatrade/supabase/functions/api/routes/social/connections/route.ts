import { HttpError, route, uuid } from "../../../../_shared/server/http.ts";
import { requireUser } from "../../../../_shared/server/auth.ts";
import { q } from "../../../../_shared/server/util.ts";

/**
 * Who follows a person, or who they follow.
 * GET /social/connections?userId=<id>&kind=followers|following   (userId defaults to me)
 * Each person comes back with whether I follow them, so the list can offer Follow / Following.
 */
export const GET = route(async (req: Request) => {
  const s = await requireUser();
  const target = uuid(q(req, "userId") || s.userId, "userId");
  const kind = q(req, "kind") === "following" ? "following" : "followers";
  if (target !== s.userId) {
    const { data: owner } = await s.db.from("nova_profiles").select("user_id").eq("user_id", target).maybeSingle();
    if (!owner) throw new HttpError(404, "Profile not found.");
  }
  const pick = kind === "followers" ? "follower" : "followee"; const match = kind === "followers" ? "followee" : "follower";
  const { data: rows } = await s.db.from("nova_social_follows").select(`${pick},created_at`).eq(match, target).order("created_at", { ascending: false }).limit(200);
  const ids = (rows ?? []).map((r) => (r as Record<string, string>)[pick]);
  if (!ids.length) return { kind, people: [] };
  const [{ data: profiles }, { data: mine }] = await Promise.all([
    s.db.from("nova_profiles").select("user_id,handle,display_name,avatar_url,bio").in("user_id", ids),
    s.db.from("nova_social_follows").select("followee").eq("follower", s.userId).in("followee", ids),
  ]);
  const byId = new Map((profiles ?? []).map((p) => [p.user_id as string, p]));
  const people = ids.flatMap((id) => { const p = byId.get(id); return p ? [{ ...p, following: (mine ?? []).some((m) => m.followee === id), isMe: id === s.userId }] : []; });
  return { kind, people };
});
