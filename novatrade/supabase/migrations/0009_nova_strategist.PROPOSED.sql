-- 0009: the Strategist (AI that thinks) remembers when it last looked at a position and what it concluded.
-- The on/off switch and the user's mandate live in nova_meme_strategy.agents (jsonb), so no other change is needed.
alter table public.nova_meme_positions add column if not exists ai_next_check_at timestamptz;
alter table public.nova_meme_positions add column if not exists ai_note text;
create index if not exists nova_meme_positions_open_idx on public.nova_meme_positions (user_id, status, mode);
