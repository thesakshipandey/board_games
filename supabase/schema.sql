-- =====================================================================================
-- The Game Shelf: Supabase schema
-- Run once in the SQL editor (or with tools/supabase_setup.py). Safe to re-run.
--
-- Public (anyone):      games, bgg, offers, extras, fakes, stores  -> read only
-- Owner (is_admin):     can also add / edit / delete games and their extras
-- Each signed-in user:  their own profile and their own user_games rows, nothing else
-- Server jobs (Apps Script, service_role key): bypass RLS to refresh prices and BGG data
-- =====================================================================================

create extension if not exists pg_net;   -- functions live in the "net" schema

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- Server-side settings (never exposed through the API).
--   admin_emails   comma separated, these accounts become owners on sign-up
--   welcome_url    Apps Script web app URL that sends the welcome email
--   welcome_secret shared secret the Apps Script checks
create table if not exists private.settings (
  key text primary key,
  value text not null
);

-- ------------------------------------------------------------------ profiles
create table if not exists public.profiles (
  id uuid primary key references auth.users on delete cascade,
  email text not null,
  display_name text check (display_name is null or char_length(display_name) between 2 and 40),
  username text check (username is null or username ~ '^[a-z0-9_]{3,20}$'),
  avatar_url text,
  favourite_count int check (favourite_count is null or favourite_count between 1 and 20),
  is_admin boolean not null default false,
  created_at timestamptz not null default now(),
  last_seen timestamptz,
  welcomed_at timestamptz
);
create unique index if not exists profiles_username_key on public.profiles (username);

-- ------------------------------------------------------------------ catalogue
create table if not exists public.games (
  id bigint generated always as identity primary key,
  name text not null,
  category text not null check (category in ('Boards', 'Cards', 'Duels')),
  also_in text[] not null default '{}',
  min_players int, max_players int, min_time int, max_time int, age int,
  weight numeric(4, 2),
  genre text,
  tags text[] not null default '{}',
  list_price int,
  buy_link text,
  bgg_id bigint,
  sheet_row int,                         -- position in the Google Sheet tab (for the nightly mirror)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists games_name_key on public.games (lower(name));
create index if not exists games_bgg_idx on public.games (bgg_id);

-- BoardGameGeek data, cached server-side (BGG asks for server-side requests + caching).
create table if not exists public.bgg (
  bgg_id bigint primary key,
  name text,
  year int,
  image text,
  thumb text,
  rating numeric(4, 2),
  rank int,
  weight numeric(4, 2),
  best_players text,
  mechanics text[] not null default '{}',
  categories text[] not null default '{}',
  designers text[] not null default '{}',
  description text,
  source text not null default 'bgg',   -- 'bgg' (XML API) or 'bgfinder' / 'ranks' (partial)
  updated_at timestamptz not null default now()
);

-- Indian store listings from BGFinder (every listing, so the Add page can search them too).
create table if not exists public.offers (
  id bigint generated always as identity primary key,
  bgg_id bigint not null,
  bgf_name text,
  store text,
  listing text,
  price int,
  status text,
  url text,
  updated_at timestamptz not null default now()
);
create index if not exists offers_bgg_idx on public.offers (bgg_id);

create table if not exists public.extras (
  id bigint generated always as identity primary key,
  game_id bigint not null references public.games on delete cascade,
  type text not null check (type in ('Expansion', 'Edition', 'Accessory')),
  name text not null,
  bgg_link text,
  price int,
  store text,
  buy_link text,
  note text,
  sort int not null default 0
);
create index if not exists extras_game_idx on public.extras (game_id);

-- Counterfeit / budget sellers: 'scrape' rows are replaced nightly, 'list' rows are kept by hand.
create table if not exists public.fakes (
  id bigint generated always as identity primary key,
  game_id bigint not null references public.games on delete cascade,
  store text not null,
  listing text,
  price int,
  in_stock boolean,
  status text,
  url text,
  note text,
  source text not null default 'list' check (source in ('list', 'scrape')),
  updated_at timestamptz not null default now()
);
create index if not exists fakes_game_idx on public.fakes (game_id);

create table if not exists public.stores (
  id bigint generated always as identity primary key,
  name text not null unique,
  url text,
  search_url text,                        -- {q} = game name
  kind text not null default 'india' check (kind in ('india', 'counterfeit')),
  sort int not null default 0
);

-- ------------------------------------------------------------------ personal data
create table if not exists public.user_games (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  game_id bigint not null references public.games on delete cascade,
  status text check (status in ('Wishlist', 'On the way', 'Owned', 'DIY')),
  interest text check (interest in ('Really want', 'Normal', 'Maybe')),
  interest_since timestamptz,
  authenticity text check (authenticity in ('VERIFIED ORIGINAL', 'SUSPECTED COUNTERFEIT', 'UNKNOWN')),
  price_paid int check (price_paid >= 0),
  rating numeric(3, 1) check (rating between 0 and 10),
  plays int not null default 0 check (plays >= 0),
  notes text check (char_length(notes) <= 1000),
  edition text check (char_length(edition) <= 80),
  acquired_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, game_id)
);
create index if not exists user_games_game_idx on public.user_games (game_id);

-- Data waiting for an account that has not signed up yet (matched on email at sign-up).
create table if not exists public.user_games_import (
  email text not null,
  game_name text not null,
  status text, interest text, interest_since timestamptz, authenticity text,
  price_paid int, rating numeric(3, 1), plays int, notes text, edition text,
  primary key (email, game_name)
);

-- ------------------------------------------------------------------ helpers
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin from public.profiles where id = auth.uid()), false);
$$;

create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

create or replace function public.user_games_before() returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  if new.interest is distinct from (case when tg_op = 'UPDATE' then old.interest end) then
    new.interest_since = case when new.interest is null then null else now() end;
  end if;
  if new.interest is not null and new.status is null then new.status = 'Wishlist'; end if;
  return new;
end $$;

drop trigger if exists games_touch on public.games;
create trigger games_touch before update on public.games for each row execute function public.touch_updated_at();
drop trigger if exists user_games_touch on public.user_games;
create trigger user_games_touch before insert or update on public.user_games for each row execute function public.user_games_before();

create or replace function public.username_available(name text) returns boolean
language sql stable security definer set search_path = public as $$
  select lower(name) ~ '^[a-z0-9_]{3,20}$'
     and not exists (select 1 from public.profiles where username = lower(name) and id <> coalesce(auth.uid(), '00000000-0000-0000-0000-000000000000'));
$$;

-- ------------------------------------------------------------------ sign-up + welcome email
create or replace function private.maybe_welcome(uid uuid) returns void
language plpgsql security definer set search_path = public, private, extensions as $$
declare
  p public.profiles;
  confirmed timestamptz;
  provider text;
  url text := (select value from private.settings where key = 'welcome_url');
  secret text := (select value from private.settings where key = 'welcome_secret');
begin
  select * into p from public.profiles where id = uid;
  select email_confirmed_at, raw_app_meta_data->>'provider' into confirmed, provider from auth.users where id = uid;
  if p.id is null or p.username is null or confirmed is null or p.welcomed_at is not null then return; end if;
  update public.profiles set welcomed_at = now() where id = uid;
  if url is null then return; end if;
  perform net.http_post(
    url := url,
    body := jsonb_build_object('action', 'welcome', 'secret', secret, 'email', p.email, 'name', p.display_name,
      'username', p.username, 'joined', p.created_at, 'provider', coalesce(provider, 'email'), 'isAdmin', p.is_admin),
    headers := '{"Content-Type": "application/json"}'::jsonb,
    timeout_milliseconds := 20000
  );
end $$;

create or replace function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = public, private as $$
declare
  meta jsonb := coalesce(new.raw_user_meta_data, '{}');
  uname text := lower(nullif(meta->>'username', ''));
  dname text := left(coalesce(nullif(meta->>'display_name', ''), nullif(meta->>'full_name', ''), nullif(meta->>'name', ''), split_part(new.email, '@', 1)), 40);
  admins text := coalesce((select value from private.settings where key = 'admin_emails'), '');
begin
  if uname is not null and (uname !~ '^[a-z0-9_]{3,20}$' or exists (select 1 from public.profiles where username = uname)) then
    uname := null;   -- they pick one on first visit instead
  end if;
  if char_length(dname) < 2 then dname := dname || '_'; end if;
  insert into public.profiles (id, email, display_name, username, avatar_url, is_admin)
  values (new.id, new.email, dname, uname, coalesce(meta->>'avatar_url', meta->>'picture'),
          lower(new.email) = any (string_to_array(replace(lower(admins), ' ', ''), ',')))
  on conflict (id) do nothing;
  -- Claim anything imported for this email (e.g. the owner's shelf from the Google Sheet).
  insert into public.user_games (user_id, game_id, status, interest, interest_since, authenticity, price_paid, rating, plays, notes, edition)
  select new.id, g.id, i.status, i.interest, i.interest_since, i.authenticity, i.price_paid, i.rating, coalesce(i.plays, 0), i.notes, i.edition
  from public.user_games_import i join public.games g on lower(g.name) = lower(i.game_name)
  where lower(i.email) = lower(new.email)
  on conflict do nothing;
  update public.user_games ug set interest_since = i.interest_since
  from public.user_games_import i join public.games g on lower(g.name) = lower(i.game_name)
  where ug.user_id = new.id and ug.game_id = g.id and lower(i.email) = lower(new.email) and i.interest_since is not null;
  delete from public.user_games_import where lower(email) = lower(new.email);
  perform private.maybe_welcome(new.id);
  return new;
end $$;

create or replace function private.on_user_confirmed() returns trigger
language plpgsql security definer set search_path = public, private as $$
begin
  if old.email_confirmed_at is null and new.email_confirmed_at is not null then perform private.maybe_welcome(new.id); end if;
  return new;
end $$;

create or replace function private.on_profile_named() returns trigger
language plpgsql security definer set search_path = public, private as $$
begin
  if old.username is null and new.username is not null then perform private.maybe_welcome(new.id); end if;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function private.handle_new_user();
drop trigger if exists on_auth_user_confirmed on auth.users;
create trigger on_auth_user_confirmed after update of email_confirmed_at on auth.users for each row execute function private.on_user_confirmed();
drop trigger if exists on_profile_named on public.profiles;
create trigger on_profile_named after update of username on public.profiles for each row execute function private.on_profile_named();

-- ------------------------------------------------------------------ row level security
alter table public.profiles enable row level security;
alter table public.games enable row level security;
alter table public.bgg enable row level security;
alter table public.offers enable row level security;
alter table public.extras enable row level security;
alter table public.fakes enable row level security;
alter table public.stores enable row level security;
alter table public.user_games enable row level security;
alter table public.user_games_import enable row level security;   -- no policies: server only

grant usage on schema public to anon, authenticated, service_role;
-- Server jobs (service_role) manage everything; RLS does not apply to them.
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant usage on all sequences in schema public to authenticated;
grant execute on all functions in schema public to service_role;
grant select on public.games, public.bgg, public.offers, public.extras, public.fakes, public.stores to anon, authenticated;
grant insert, update, delete on public.games, public.bgg, public.extras, public.fakes, public.stores to authenticated;
grant select, insert, update, delete on public.user_games to authenticated;
grant select on public.profiles to authenticated;
revoke update on public.profiles from authenticated;
grant update (display_name, username, avatar_url, favourite_count, last_seen) on public.profiles to authenticated;
revoke all on public.user_games_import from anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['games', 'bgg', 'offers', 'extras', 'fakes', 'stores'] loop
    execute format('drop policy if exists "%1$s: anyone can read" on public.%1$I', t);
    execute format('create policy "%1$s: anyone can read" on public.%1$I for select to anon, authenticated using (true)', t);
  end loop;
  foreach t in array array['games', 'bgg', 'extras', 'fakes', 'stores'] loop
    execute format('drop policy if exists "%1$s: owner can write" on public.%1$I', t);
    execute format('create policy "%1$s: owner can write" on public.%1$I for all to authenticated using (public.is_admin()) with check (public.is_admin())', t);
  end loop;
end $$;

drop policy if exists "profiles: read own (owner reads all)" on public.profiles;
create policy "profiles: read own (owner reads all)" on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_admin());
drop policy if exists "profiles: update own" on public.profiles;
create policy "profiles: update own" on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists "user_games: own rows only" on public.user_games;
create policy "user_games: own rows only" on public.user_games for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

grant execute on function public.username_available(text) to anon, authenticated;
grant execute on function public.is_admin() to anon, authenticated;

-- Owner dashboard: members and how many games each tracks (owner only).
create or replace function public.admin_members() returns table (
  display_name text, username text, email text, joined timestamptz, last_seen timestamptz, owned bigint, wishlist bigint, provider text)
language sql stable security definer set search_path = public as $$
  select p.display_name, p.username, p.email, p.created_at, p.last_seen,
         count(*) filter (where ug.status in ('Owned', 'DIY')),
         count(*) filter (where ug.status = 'Wishlist'),
         (select u.raw_app_meta_data->>'provider' from auth.users u where u.id = p.id)
  from public.profiles p left join public.user_games ug on ug.user_id = p.id
  where public.is_admin()
  group by p.id order by p.created_at;
$$;
grant execute on function public.admin_members() to authenticated;

-- =====================================================================================
-- v2 (Dec 2026): every BGFinder game, live India prices with history, prices abroad,
-- card sleeves, the whole ranked BGG list, and a personal update log.
-- =====================================================================================

-- Where a game came from: 'list' = the owner's own list, 'india' = sold in India (BGFinder),
-- 'bgg' = added from BoardGameGeek by a member or a BGG collection import.
alter table public.games add column if not exists origin text not null default 'list';
do $$ begin
  alter table public.games add constraint games_origin_check check (origin in ('list', 'india', 'bgg'));
exception when duplicate_object then null; end $$;

-- Stores abroad (search links, grouped by country)
alter table public.stores add column if not exists country text;
alter table public.stores add column if not exists note text;
alter table public.stores drop constraint if exists stores_kind_check;
alter table public.stores add constraint stores_kind_check check (kind in ('india', 'counterfeit', 'abroad'));
insert into public.stores (name, url, search_url, kind, country, note, sort) values
  ('Zatu', 'https://www.board-game.co.uk/', 'https://www.board-game.co.uk/search/?q={q}', 'abroad', 'United Kingdom', null, 1),
  ('Magic Madhouse', 'https://magicmadhouse.co.uk/', 'https://magicmadhouse.co.uk/search?q={q}', 'abroad', 'United Kingdom', null, 2),
  ('Wayland Games', 'https://www.waylandgames.co.uk/', 'https://www.waylandgames.co.uk/search?q={q}', 'abroad', 'United Kingdom', null, 3),
  ('Thirsty Meeples', 'https://www.thirstymeeples.co.uk/', 'https://www.thirstymeeples.co.uk/search?q={q}', 'abroad', 'United Kingdom', null, 4),
  ('Chaos Cards', 'https://www.chaoscards.co.uk/', 'https://www.chaoscards.co.uk/search?q={q}', 'abroad', 'United Kingdom', 'English editions only', 5),
  ('Miniature Market', 'https://www.miniaturemarket.com/', 'https://www.miniaturemarket.com/searchresults/?q={q}', 'abroad', 'United States', null, 11),
  ('Game Nerdz', 'https://www.gamenerdz.com/', 'https://www.gamenerdz.com/search.php?search_query={q}', 'abroad', 'United States', null, 12),
  ('CoolStuffInc', 'https://www.coolstuffinc.com/', 'https://www.coolstuffinc.com/main_search.php?pa=searchOnName&q={q}', 'abroad', 'United States', null, 13),
  ('Boardlandia', 'https://boardlandia.com/', 'https://boardlandia.com/search?q={q}', 'abroad', 'United States', null, 14),
  ('House Rules Games', 'https://houserulesgames.com/', 'https://houserulesgames.com/search?q={q}', 'abroad', 'United States', null, 15),
  ('401 Games', 'https://store.401games.ca/', 'https://store.401games.ca/pages/search-results?q={q}', 'abroad', 'Canada', null, 21),
  ('FantasyWelt', 'https://www.fantasywelt.de/', 'https://www.fantasywelt.de/navi.php?qs={q}', 'abroad', 'Germany', null, 31),
  ('Philibert', 'https://www.philibertnet.com/en/', 'https://www.philibertnet.com/en/search?search_query={q}', 'abroad', 'France', null, 41)
on conflict (name) do update set url = excluded.url, search_url = excluded.search_url, kind = excluded.kind,
  country = excluded.country, note = excluded.note, sort = excluded.sort;

-- Live India listings: history of every change BGFinder shows us.
alter table public.offers add column if not exists first_seen timestamptz not null default now();
alter table public.offers add column if not exists prev_price int;
alter table public.offers add column if not exists changed_at timestamptz;
create index if not exists offers_store_url_idx on public.offers (store, url);

create table if not exists public.price_changes (
  id bigint generated always as identity primary key,
  bgg_id bigint not null,
  name text, store text, listing text, url text,
  old_price int, new_price int, old_status text, new_status text,
  kind text not null check (kind in ('new', 'price', 'stock', 'gone')),
  at timestamptz not null default now()
);
create index if not exists price_changes_at_idx on public.price_changes (at desc);
create index if not exists price_changes_bgg_idx on public.price_changes (bgg_id, at desc);

-- One row the website listens to (Supabase Realtime): when it changes, open pages refresh their prices.
create table if not exists public.site_meta (
  id int primary key default 1 check (id = 1),
  prices_checked timestamptz,
  prices_changed timestamptz,
  last_changes int not null default 0,
  abroad_updated timestamptz,
  sleeves_updated timestamptz,
  catalog_changed timestamptz
);
insert into public.site_meta (id) values (1) on conflict do nothing;
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'site_meta') then
    alter publication supabase_realtime add table public.site_meta;
  end if;
end $$;

-- Prices abroad, from the BoardGamePrices.co.uk API (by BGG id, in rupees, product price without shipping).
create table if not exists public.abroad (
  bgg_id bigint not null,
  country text not null,             -- ISO code: GB, US, CA, DE, FR, ...
  price int,                          -- cheapest English edition, ₹, without shipping
  shipping int,                       -- ₹ shipping on that offer (to the UK for Europe, to the US for America)
  stock text,                         -- Y in stock, P pre-order, N out, ? unknown
  offers int,                         -- how many offers in that country
  link text,                          -- BoardGamePrices price list for the game
  updated_at timestamptz not null default now(),
  primary key (bgg_id, country)
);

-- Card sleeves (Sleeve Kings' public sleeve list, matched on the game name).
create table if not exists public.sleeves (
  id bigint generated always as identity primary key,
  game_id bigint not null references public.games on delete cascade,
  cards int,
  width numeric(5, 1),
  height numeric(5, 1),
  label text,
  source text not null default 'sleevekings'
);
create index if not exists sleeves_game_idx on public.sleeves (game_id);

-- Every ranked game on BoardGameGeek (daily public ranks file), for "search all of BGG".
create table if not exists public.bgg_ranked (
  bgg_id bigint primary key,
  name text not null,
  year int,
  rank int,
  rating numeric(4, 2),
  voters int,
  thumb text
);
create index if not exists bgg_ranked_rank_idx on public.bgg_ranked (rank);

-- Personal log: ratings, plays, status and notes over time. The date is optional.
create table if not exists public.user_log (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  game_id bigint not null references public.games on delete cascade,
  happened_on date,
  rating numeric(3, 1) check (rating between 0 and 10),
  rating_from numeric(3, 1),
  plays int check (plays between -100 and 100),
  status text check (status in ('Wishlist', 'On the way', 'Owned', 'DIY', 'Removed')),
  interest text check (interest in ('Really want', 'Normal', 'Maybe', 'None')),
  note text check (char_length(note) <= 2000),
  auto boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists user_log_user_idx on public.user_log (user_id, created_at desc);
create index if not exists user_log_game_idx on public.user_log (game_id);

-- Changes made on a game's page are logged automatically (merged if within 15 minutes).
-- Server jobs and imports (no signed-in user) are not logged.
create or replace function public.user_games_log() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  upd boolean := tg_op = 'UPDATE';
  d_rating boolean := new.rating is distinct from (case when upd then old.rating end);
  d_plays int := coalesce(new.plays, 0) - coalesce(case when upd then old.plays end, 0);
  d_status boolean := new.status is distinct from (case when upd then old.status end);
  d_interest boolean := new.interest is distinct from (case when upd then old.interest end);
  prev public.user_log;
begin
  if coalesce(current_setting('shelf.skip_log', true), '') = 'on' then return new; end if;
  if auth.uid() is null or auth.uid() <> new.user_id then return new; end if;
  if not (d_rating or d_plays <> 0 or d_status or d_interest) then return new; end if;
  select * into prev from public.user_log
   where user_id = new.user_id and game_id = new.game_id and auto and created_at > now() - interval '15 minutes'
   order by created_at desc limit 1;
  if prev.id is not null then
    update public.user_log set
      rating = case when d_rating then new.rating else rating end,
      rating_from = case when d_rating and prev.rating is null and upd then old.rating else rating_from end,
      plays = nullif(coalesce(plays, 0) + d_plays, 0),
      status = case when d_status then coalesce(new.status, 'Removed') else status end,
      interest = case when d_interest then coalesce(new.interest, 'None') else interest end,
      updated_at = now()
    where id = prev.id;
  else
    insert into public.user_log (user_id, game_id, rating, rating_from, plays, status, interest, auto)
    values (new.user_id, new.game_id,
            case when d_rating then new.rating end, case when d_rating and upd then old.rating end,
            nullif(d_plays, 0),
            case when d_status then coalesce(new.status, 'Removed') end,
            case when d_interest then coalesce(new.interest, 'None') end, true);
  end if;
  return new;
end $$;
drop trigger if exists user_games_log on public.user_games;
create trigger user_games_log after insert or update on public.user_games for each row execute function public.user_games_log();

-- A log entry written by hand (date optional). Rating / plays / status also update the shelf.
create or replace function public.log_update(p_game bigint, p_date date default null, p_rating numeric default null,
  p_plays int default 0, p_status text default null, p_note text default null) returns json
language plpgsql set search_path = public as $$
declare
  uid uuid := auth.uid();
  cur public.user_games;
  e public.user_log;
begin
  if uid is null then raise exception 'Sign in first'; end if;
  select * into cur from public.user_games where user_id = uid and game_id = p_game;
  insert into public.user_log (user_id, game_id, happened_on, rating, rating_from, plays, status, note, auto)
  values (uid, p_game, p_date, p_rating, case when p_rating is not null then cur.rating end,
          nullif(coalesce(p_plays, 0), 0), p_status, nullif(trim(p_note), ''), false)
  returning * into e;
  if p_rating is not null or coalesce(p_plays, 0) <> 0 or p_status is not null then
    perform set_config('shelf.skip_log', 'on', true);
    insert into public.user_games (user_id, game_id, status, rating, plays)
    values (uid, p_game, case when p_status = 'Removed' then null else p_status end, p_rating, greatest(0, coalesce(p_plays, 0)))
    on conflict (user_id, game_id) do update set
      status = case when p_status = 'Removed' then null else coalesce(p_status, public.user_games.status) end,
      rating = coalesce(p_rating, public.user_games.rating),
      plays = greatest(0, public.user_games.plays + coalesce(p_plays, 0));
    perform set_config('shelf.skip_log', 'off', true);
  end if;
  return row_to_json(e);
end $$;

-- Server only: replace the India listings with a fresh BGFinder scrape, recording what changed.
create or replace function public.ingest_offers(p_rows jsonb) returns json
language plpgsql set search_path = public as $$
declare
  had boolean := exists (select 1 from public.offers);
  n_total int; n_changed int := 0; n_gone int := 0;
begin
  create temp table _in on commit drop as
    select distinct on (x.store, x.url) x.*
    from jsonb_to_recordset(p_rows) as x(bgg_id bigint, bgf_name text, store text, listing text, price int, status text, url text)
    where x.bgg_id is not null and x.url is not null
    order by x.store, x.url, x.price nulls last;
  select count(*) into n_total from _in;
  if n_total < 100 then raise exception 'BGFinder returned only % listings; keeping the old ones', n_total; end if;

  -- old duplicates (from before listings were keyed on store + url)
  delete from public.offers o using public.offers o2
   where o.store is not distinct from o2.store and o.url = o2.url and o.id > o2.id;

  if had then
    insert into public.price_changes (bgg_id, name, store, listing, url, old_price, new_price, old_status, new_status, kind)
    select i.bgg_id, i.bgf_name, i.store, i.listing, i.url, o.price, i.price, o.status, i.status,
           case when o.id is null then 'new' when o.price is distinct from i.price then 'price' else 'stock' end
    from _in i left join public.offers o on o.store is not distinct from i.store and o.url = i.url
    where o.id is null or o.price is distinct from i.price or o.status is distinct from i.status;
    get diagnostics n_changed = row_count;
    insert into public.price_changes (bgg_id, name, store, listing, url, old_price, new_price, old_status, new_status, kind)
    select o.bgg_id, o.bgf_name, o.store, o.listing, o.url, o.price, null, o.status, null, 'gone'
    from public.offers o
    where not exists (select 1 from _in i where i.store is not distinct from o.store and i.url = o.url);
    get diagnostics n_gone = row_count;
  end if;

  delete from public.offers o where not exists (select 1 from _in i where i.store is not distinct from o.store and i.url = o.url);
  update public.offers o set
    bgg_id = i.bgg_id, bgf_name = i.bgf_name, listing = i.listing,
    prev_price = case when o.price is distinct from i.price then o.price else o.prev_price end,
    changed_at = case when o.price is distinct from i.price or o.status is distinct from i.status then now() else o.changed_at end,
    price = i.price, status = i.status, updated_at = now()
  from _in i where i.store is not distinct from o.store and i.url = o.url;
  insert into public.offers (bgg_id, bgf_name, store, listing, price, status, url, first_seen, changed_at, updated_at)
  select i.bgg_id, i.bgf_name, i.store, i.listing, i.price, i.status, i.url, now(), case when had then now() end, now()
  from _in i where not exists (select 1 from public.offers o where o.store is not distinct from i.store and o.url = i.url);

  delete from public.price_changes where at < now() - interval '120 days';
  update public.site_meta set prices_checked = now(), last_changes = n_changed + n_gone,
         prices_changed = case when n_changed + n_gone > 0 then now() else prices_changed end
   where id = 1;
  return json_build_object('listings', n_total, 'changed', n_changed, 'gone', n_gone);
end $$;

-- Search every ranked BoardGameGeek game by name.
create or replace function public.search_bgg(q text) returns table (
  bgg_id bigint, name text, year int, rank int, rating numeric, thumb text, game_id bigint)
language sql stable set search_path = public as $$
  with t as (select trim(q) as q)
  select r.bgg_id, r.name, r.year, r.rank, r.rating, r.thumb,
         (select g.id from public.games g where g.bgg_id = r.bgg_id order by g.id limit 1)
  from public.bgg_ranked r, t
  where char_length(t.q) >= 2
    and r.name ilike '%' || replace(replace(replace(t.q, '\', '\\'), '%', '\%'), '_', '\_') || '%'
  order by (lower(r.name) = lower(t.q)) desc, (lower(r.name) like replace(replace(replace(lower(t.q), '\', '\\'), '%', '\%'), '_', '\_') || '%') desc,
           r.rank nulls last
  limit 30;
$$;

-- ------------------------------------------------------------------ v2 security
alter table public.price_changes enable row level security;
alter table public.site_meta enable row level security;
alter table public.abroad enable row level security;
alter table public.sleeves enable row level security;
alter table public.bgg_ranked enable row level security;
alter table public.user_log enable row level security;

grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant usage on all sequences in schema public to authenticated;
grant select on public.price_changes, public.site_meta, public.abroad, public.sleeves, public.bgg_ranked to anon, authenticated;
grant insert, update, delete on public.sleeves to authenticated;
grant select, insert, update, delete on public.user_log to authenticated;

do $$
declare t text;
begin
  foreach t in array array['price_changes', 'site_meta', 'abroad', 'sleeves', 'bgg_ranked'] loop
    execute format('drop policy if exists "%1$s: anyone can read" on public.%1$I', t);
    execute format('create policy "%1$s: anyone can read" on public.%1$I for select to anon, authenticated using (true)', t);
  end loop;
end $$;
drop policy if exists "sleeves: owner can write" on public.sleeves;
create policy "sleeves: owner can write" on public.sleeves for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "user_log: own rows only" on public.user_log;
create policy "user_log: own rows only" on public.user_log for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ------------------------------------------------------------------ the public catalogue in one call
-- Descriptions are fetched when a game is opened (keeps this small now that every Indian listing is in).
drop function if exists public.catalog();
create function public.catalog() returns json
language sql stable set search_path = public as $$
  select json_build_object(
    'games', coalesce((select json_agg(x order by lower(x.name)) from (
      select g.id, g.name, g.category, g.also_in as "alsoIn", g.origin,
             g.min_players as "minP", g.max_players as "maxP", g.min_time as "minT", g.max_time as "maxT", g.age,
             coalesce(g.weight, b.weight) as weight, g.genre, g.tags, g.buy_link as "buyLink",
             g.bgg_id as "bggId", case when g.bgg_id is not null then 'https://boardgamegeek.com/boardgame/' || g.bgg_id end as "bggLink",
             b.year, b.image, b.thumb, b.rating as "bggRating", b.rank as "bggRank", b.best_players as "bestPlayers",
             b.mechanics, b.categories as "bggCategories", b.designers,
             coalesce(char_length(b.description) > 0, false) as "hasDesc",
             coalesce((select json_agg(json_build_object('listing', o.listing, 'store', o.store, 'price', o.price, 'status', o.status, 'url', o.url,
                                                         'prev', o.prev_price, 'changed', o.changed_at, 'since', o.first_seen) order by o.price nulls last)
                       from public.offers o where o.bgg_id = g.bgg_id), '[]') as offers,
             coalesce((select json_agg(json_build_object('c', a.country, 'price', a.price, 'ship', a.shipping, 'stock', a.stock, 'n', a.offers, 'link', a.link) order by a.price nulls last)
                       from public.abroad a where a.bgg_id = g.bgg_id), '[]') as abroad,
             coalesce((select json_agg(json_build_object('cards', s.cards, 'w', s.width, 'h', s.height, 'label', s.label) order by s.cards desc nulls last)
                       from public.sleeves s where s.game_id = g.id), '[]') as sleeves,
             coalesce((select json_agg(json_build_object('type', e.type, 'name', e.name, 'bgg', e.bgg_link, 'price', e.price, 'store', e.store, 'buy', e.buy_link, 'note', e.note) order by e.sort, e.id)
                       from public.extras e where e.game_id = g.id), '[]') as extras,
             coalesce((select json_agg(json_build_object('store', f.store, 'listing', f.listing, 'price', f.price, 'inStock', f.in_stock, 'status', f.status, 'url', f.url, 'note', f.note) order by f.price nulls last)
                       from public.fakes f where f.game_id = g.id), '[]') as fakes
      from public.games g left join public.bgg b on b.bgg_id = g.bgg_id) x), '[]'),
    'stores', coalesce((select json_agg(json_build_object('name', name, 'url', url, 'search', search_url) order by sort, name) from public.stores where kind = 'india'), '[]'),
    'counterfeit', coalesce((select json_agg(json_build_object('name', name, 'url', url, 'search', search_url) order by sort, name) from public.stores where kind = 'counterfeit'), '[]'),
    'abroadStores', coalesce((select json_agg(json_build_object('name', name, 'url', url, 'search', search_url, 'country', country, 'note', note) order by sort, name) from public.stores where kind = 'abroad'), '[]'),
    'pricesUpdated', (select coalesce(m.prices_checked, (select max(updated_at) from public.offers)) from public.site_meta m where m.id = 1),
    'pricesChanged', (select prices_changed from public.site_meta where id = 1),
    'abroadUpdated', (select abroad_updated from public.site_meta where id = 1),
    'bggUpdated', (select max(updated_at) from public.bgg),
    'built', now()
  );
$$;

grant execute on function public.catalog() to anon, authenticated;
grant execute on function public.search_bgg(text) to anon, authenticated;
grant execute on function public.log_update(bigint, date, numeric, int, text, text) to authenticated;
revoke execute on function public.log_update(bigint, date, numeric, int, text, text) from public, anon;
revoke execute on function public.ingest_offers(jsonb) from public, anon, authenticated;
grant execute on function public.ingest_offers(jsonb) to service_role;
revoke execute on function public.user_games_log() from public, anon, authenticated;
