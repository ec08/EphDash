-- One-time update (Nov 25, 2026): new prices ($5 minimum), boosts, and the "people want a run" board.
-- Run this once in Supabase → SQL Editor. Safe to skip if you set up the database from schema.sql after this date.

alter table public.runs alter column floor_fee set default 5;
alter table public.orders add column if not exists boost numeric(6,2) not null default 0 check (boost between 0 and 10);
alter table public.runs add column if not exists boost_total numeric(7,2) not null default 0;

create or replace function public.create_run(p jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  v_kind text := coalesce(p->>'kind', 'group');
  v_driver boolean := coalesce((p->>'as_driver')::boolean, false);
  v_pickup timestamptz := (p->>'pickup_at')::timestamptz;
  v_cutoff timestamptz := coalesce((p->>'cutoff_at')::timestamptz, (p->>'pickup_at')::timestamptz);
  v_cost numeric := (p->>'trip_cost')::numeric;
  v_cap numeric := (p->>'cap')::numeric;
  v_id uuid;
begin
  if me is null then raise exception 'Please sign in again'; end if;
  if v_kind not in ('group', 'solo') then raise exception 'Unknown run type'; end if;
  if v_driver and v_kind <> 'group' then raise exception 'Drivers post group runs'; end if;
  if v_pickup is null or v_pickup < now() then raise exception 'Pickup time has to be in the future'; end if;
  if v_kind = 'solo' then v_cutoff := v_pickup; v_cap := v_cost;
  elsif v_cutoff <= now() or v_cutoff > v_pickup then raise exception 'The order cutoff has to be between now and the pickup time';
  end if;

  insert into public.runs (kind, created_by, driver_id, town, store, store_address, pickup_at, cutoff_at,
                           returns_at, trip_cost, cap, floor_fee, max_orders, notes)
  values (v_kind, me, case when v_driver then me end, p->>'town', coalesce(p->>'store', ''),
          coalesce(p->>'store_address', ''), v_pickup, v_cutoff, (p->>'returns_at')::timestamptz,
          v_cost, v_cap, coalesce((p->>'floor_fee')::numeric, 5), (p->>'max_orders')::int, coalesce(p->>'notes', ''))
  returning id into v_id;

  if not v_driver then perform public.add_order(v_id, me, p->'order'); end if;
  return v_id;
end $$;

create or replace function public.refresh_run_summary()
returns trigger language plpgsql security definer set search_path = '' as $$
declare rid uuid := coalesce(new.run_id, old.run_id);
begin
  update public.runs r set
    order_count = (select count(*) from public.orders o where o.run_id = rid and o.status = 'active'),
    stores = coalesce((select array_agg(distinct o.store order by o.store) from public.orders o
                       where o.run_id = rid and o.status = 'active'), '{}'),
    boost_total = coalesce((select sum(o.boost) from public.orders o where o.run_id = rid and o.status = 'active'), 0)
  where r.id = rid;
  return null;
end $$;

create or replace function public.notify_run_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  town text := split_part(new.town, ',', 1);
  url  text := '#run/' || new.id;
  drv  text := public.first_name(new.driver_id);
begin
  if new.kind = 'group' and new.status = 'collecting' then
    if old.driver_id is null and new.driver_id is not null then
      perform public.push_members(new.id, format('%s is driving your %s run', drv, town),
        format('Pickup at %s. You''ll get a heads-up when it locks in.', public.fmt_time(new.pickup_at)));
    elsif old.driver_id is not null and new.driver_id is null then
      perform public.push_members(new.id, 'Your driver dropped out',
        format('Your %s run needs a new driver before the %s cutoff.', town, public.fmt_time(new.cutoff_at)));
    end if;

    if old.order_count < new.min_orders and new.order_count >= new.min_orders then
      perform public.push_members(new.id, format('Your %s run is confirmed', town),
        format('%s people are in, so it''s %s each. It drops if more join before %s.',
               new.order_count, public.fmt_money(public.run_fee(new.trip_cost, new.order_count, new.floor_fee)),
               public.fmt_time(new.cutoff_at)));
      perform public.push(new.driver_id, format('Your %s run is confirmed', town),
        format('%s orders so far. Cutoff at %s.', new.order_count, public.fmt_time(new.cutoff_at)), url);
    end if;
  end if;

  if old.status is distinct from new.status then
    if new.status = 'locked' and new.kind = 'group' then
      perform public.push_members(new.id, format('%s run locked in', town),
        format('Final fee: %s. %s picks up at %s.', public.fmt_money(new.final_fee), drv, public.fmt_time(new.pickup_at)));
      perform public.push(new.driver_id, format('%s run locked in', town),
        format('%s orders, you earn %s. Pickup at %s.', new.order_count,
               public.fmt_money(new.final_fee * new.order_count + new.boost_total), public.fmt_time(new.pickup_at)), url);

    elsif new.status = 'locked' then  -- whole-trip request: a driver accepted, or the requester accepted an offer
      perform public.push_members(new.id, format('%s is doing your %s trip', drv, town),
        format('%s for the whole trip. Pickup at %s.', public.fmt_money(new.final_fee), public.fmt_time(new.pickup_at)));
      perform public.push(new.driver_id, format('Your offer to %s was accepted', town),
        format('%s for the whole trip. Pickup at %s.', public.fmt_money(new.final_fee), public.fmt_time(new.pickup_at)), url);

    elsif new.status = 'cancelled' then
      perform public.push_members(new.id, format('%s run cancelled', town), coalesce(new.cancel_reason, ''));
      perform public.push(new.driver_id, format('%s run cancelled', town), coalesce(new.cancel_reason, ''), url);

    elsif new.status = 'picked_up' then
      perform public.push_members(new.id, format('%s picked up your order', drv), format('On the way back from %s.', town));

    elsif new.status = 'delivered' then
      perform public.push_members(new.id, 'Your order is here',
        format('Open Eph Dash to pay %s on Venmo. The exact amount is on your run.', drv));
    end if;
  end if;
  return null;
end $$;

------------------------------------------------------------
-- Boosts: riders on a run with no driver can each add $1-10 on top of the fee.
-- It all goes to the driver who takes the run.
------------------------------------------------------------

create or replace function public.set_boost(p_order uuid, p_amount numeric)
returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders%rowtype; r public.runs%rowtype;
begin
  select * into o from public.orders where id = p_order for update;
  if not found or o.rider_id is distinct from auth.uid() or o.status <> 'active' then raise exception 'Not your order'; end if;
  select * into r from public.runs where id = o.run_id;
  if r.kind <> 'group' or r.status <> 'collecting' or r.cutoff_at <= now() then raise exception 'You can only boost before the cutoff'; end if;
  if r.driver_id is not null then raise exception 'This run already has a driver'; end if;
  if p_amount is null or p_amount < 0 or p_amount > 10 then raise exception 'Boost between $0 and $10'; end if;
  update public.orders set boost = round(p_amount * 4) / 4 where id = o.id;
end $$;

------------------------------------------------------------
-- "People want a run": riders say where they'd go and when, even with no run posted.
-- Drivers see the counts (never names), and wanters hear when a driver posts that town.
------------------------------------------------------------

create table public.wants (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.profiles(id) on delete cascade,
  town       text not null check (char_length(town) between 1 and 60),
  slot       text not null check (slot in ('tonight', 'tomorrow', 'weekend')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (user_id, town, slot)
);
alter table public.wants enable row level security;
revoke all on public.wants from anon, authenticated;

-- When a slot ends, in Williamstown time: tonight = midnight, tomorrow = the night after, weekend = Monday 12am.
create or replace function public.want_expiry(p_slot text)
returns timestamptz language sql stable set search_path = '' as $$
  select ((case p_slot
            when 'tonight'  then d + 1
            when 'tomorrow' then d + 2
            else d + (8 - extract(isodow from d)::int)
          end)::timestamp) at time zone 'America/New_York'
  from (select (now() at time zone 'America/New_York')::date as d) x;
$$;

create or replace function public.set_want(p_town text, p_slot text, p_on boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid();
begin
  if me is null then raise exception 'Please sign in again'; end if;
  if p_slot not in ('tonight', 'tomorrow', 'weekend') then raise exception 'Pick tonight, tomorrow or this weekend'; end if;
  if p_on then
    if (select count(*) from public.wants where user_id = me and expires_at > now()) >= 6 then
      raise exception 'You can save up to 6 at a time';
    end if;
    insert into public.wants (user_id, town, slot, expires_at) values (me, p_town, p_slot, public.want_expiry(p_slot))
    on conflict (user_id, town, slot) do update set expires_at = excluded.expires_at, created_at = now();
  else
    delete from public.wants where user_id = me and town = p_town and slot = p_slot;
  end if;
end $$;

-- Counts only. "mine" tells the app which ones you've tapped.
create or replace function public.want_board()
returns table (town text, slot text, people int, mine boolean)
language sql stable security definer set search_path = '' as $$
  select w.town, w.slot, count(*)::int, bool_or(w.user_id = auth.uid())
  from public.wants w where w.expires_at > now()
  group by w.town, w.slot;
$$;

-- A driver posted a run: tell everyone who said they wanted that town.
create or replace function public.notify_run_posted()
returns trigger language plpgsql security definer set search_path = '' as $$
declare u uuid;
begin
  if new.kind <> 'group' or new.driver_id is null then return null; end if;
  for u in select distinct user_id from public.wants
           where town = new.town and expires_at > now() and user_id <> new.driver_id loop
    perform public.push(u, format('%s is driving to %s', public.first_name(new.driver_id), split_part(new.town, ',', 1)),
      format('Pickup at %s. Join by %s.', public.fmt_time(new.pickup_at), public.fmt_time(new.cutoff_at)), '#run/' || new.id);
  end loop;
  return null;
end $$;
create trigger notify_run_posted after insert on public.runs
  for each row execute function public.notify_run_posted();

revoke all on function public.notify_run_posted() from public, anon, authenticated;
do $$
declare fn text;
begin
  foreach fn in array array['public.set_boost(uuid, numeric)', 'public.set_want(text, text, boolean)', 'public.want_board()']
  loop
    execute format('revoke all on function %s from public, anon', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;

select cron.schedule('moo-dash-clean-wants', '23 4 * * *',
  $$delete from public.wants where expires_at < now() - interval '1 day'$$);

grant select, insert, update, delete on public.wants to service_role;
