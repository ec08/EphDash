-- Eph Dash database schema
-- Paste this whole file into Supabase → SQL Editor → New query → Run (on a fresh project).
--
-- Core idea: a RUN is one trip to one town at one time. Several people put ORDERS on a run
-- and split the trip cost:   fee each = max(floor, trip_cost / orders), rounded UP to 25¢.
-- A run needs ceil(trip_cost / cap) orders to go. At the cutoff it either locks in
-- (final fee fixed for everyone) or is cancelled. A "solo" run is one person paying the
-- whole trip at a price they agree with a driver.

------------------------------------------------------------
-- Tables
------------------------------------------------------------

create table public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text not null,
  full_name   text not null default '' check (char_length(full_name) <= 80),
  dorm        text not null default '' check (char_length(dorm) <= 80),
  venmo       text not null default '' check (char_length(venmo) <= 40),
  notify_email boolean not null default true,   -- email updates about my runs
  notify_push  boolean not null default false,  -- push notifications on devices I've turned them on for
  onboarded    boolean not null default false,  -- finished first-time setup
  is_admin     boolean not null default false,  -- sees the admin page (set by hand in SQL)
  suspended    boolean not null default false,  -- can't post, join or drive
  created_at  timestamptz not null default now()
);

create table public.runs (
  id             uuid primary key default gen_random_uuid(),
  kind           text not null default 'group' check (kind in ('group','solo')),
  created_by     uuid not null references public.profiles(id) on delete cascade,
  driver_id      uuid references public.profiles(id) on delete set null,
  town           text not null check (char_length(town) between 1 and 60),
  store          text not null default '' check (char_length(store) <= 80),   -- main store, if any
  store_address  text not null default '' check (char_length(store_address) <= 200),
  pickup_at      timestamptz not null,           -- when the driver picks food up
  cutoff_at      timestamptz not null,           -- last moment to join (group runs)
  returns_at     timestamptz,                    -- driver's estimate of getting back
  trip_cost      numeric(6,2) not null check (trip_cost between 1 and 200),
  cap            numeric(6,2) not null check (cap between 1 and 200),
  floor_fee      numeric(6,2) not null default 5 check (floor_fee between 0 and 50),
  min_orders     int generated always as (greatest(1, ceil(trip_cost / cap)::int)) stored,
  max_orders     int check (max_orders is null or max_orders between 1 and 20),
  notes          text not null default '' check (char_length(notes) <= 500),
  status         text not null default 'collecting'
                   check (status in ('collecting','locked','picked_up','delivered','cancelled')),
  cancel_reason  text not null default '',
  final_fee      numeric(6,2),
  order_count    int not null default 0,         -- kept up to date by a trigger
  stores         text[] not null default '{}',   -- distinct stores ordered from (trigger)
  boost_total    numeric(7,2) not null default 0, -- sum of riders' boosts (trigger)
  door_ok        boolean not null default false,  -- driver will drop off at dorms
  door_fee       numeric(4,2) not null default 1 check (door_fee between 0 and 5),  -- extra per dorm drop-off, to the driver
  door_count     int not null default 0,          -- riders who chose dorm drop-off (trigger)
  created_at     timestamptz not null default now(),
  locked_at      timestamptz,
  delivered_at   timestamptz,
  check (cutoff_at <= pickup_at),
  check (returns_at is null or returns_at > pickup_at)
);

create table public.orders (
  id             uuid primary key default gen_random_uuid(),
  run_id         uuid not null references public.runs(id) on delete cascade,
  rider_id       uuid not null references public.profiles(id) on delete cascade,
  store          text not null check (char_length(store) between 1 and 80),
  place_address  text not null default '' check (char_length(place_address) <= 200),
  place_lat      double precision check (place_lat is null or place_lat between -90 and 90),
  place_lon      double precision check (place_lon is null or place_lon between -180 and 180),
  items          text not null default '' check (char_length(items) <= 500),
  name_on_order  text not null check (char_length(name_on_order) between 1 and 80),
  dropoff        text not null check (char_length(dropoff) between 1 and 120),  -- 'Paresky', or their dorm if door
  door           boolean not null default false, -- dorm drop-off (+ run's door_fee)
  prepaid        boolean not null default true,
  food_cost      numeric(7,2) check (food_cost is null or food_cost between 0 and 500),
  boost          numeric(6,2) not null default 0 check (boost between 0 and 10),  -- extra a rider adds to attract a driver
  notes          text not null default '' check (char_length(notes) <= 500),
  status         text not null default 'active' check (status in ('active','left')),
  paid           boolean not null default false, -- driver confirmed the Venmo arrived
  nonpayment     boolean not null default false, -- driver says they never got paid (blocks new runs)
  received       boolean,                        -- rider: did you get your order? (null = not answered)
  received_note  text not null default '' check (char_length(received_note) <= 1000),
  created_at     timestamptz not null default now()
);
create unique index one_active_order_per_person on public.orders (run_id, rider_id) where status = 'active';
create index orders_run_idx on public.orders (run_id);
create index orders_rider_idx on public.orders (rider_id);
create index runs_status_idx on public.runs (status, cutoff_at);
create index runs_driver_idx on public.runs (driver_id);

-- Counter-offers on solo ("pay the whole trip") requests.
create table public.offers (
  id          uuid primary key default gen_random_uuid(),
  run_id      uuid not null references public.runs(id) on delete cascade,
  driver_id   uuid not null references public.profiles(id) on delete cascade,
  amount      numeric(6,2) not null check (amount between 1 and 200),
  status      text not null default 'pending' check (status in ('pending','accepted','declined','withdrawn')),
  created_at  timestamptz not null default now(),
  unique (run_id, driver_id)
);

------------------------------------------------------------
-- Accounts: only @williams.edu, profile row created automatically
------------------------------------------------------------

create or replace function public.enforce_williams_email()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.email is null or lower(new.email) not like '%@williams.edu' then
    raise exception 'Only @williams.edu email addresses can use Eph Dash';
  end if;
  return new;
end $$;
create trigger enforce_williams_email
  before insert or update of email on auth.users
  for each row execute function public.enforce_williams_email();

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- Google sign-in supplies the person's name; they can change it in their profile.
  insert into public.profiles (id, email, full_name)
  values (new.id, new.email,
          left(coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', ''), 80));
  return new;
end $$;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

------------------------------------------------------------
-- Helpers
------------------------------------------------------------

-- Fee each person pays when n people are on a run.
create or replace function public.run_fee(p_trip numeric, p_n int, p_floor numeric)
returns numeric language sql immutable as $$
  select greatest(p_floor, ceil(p_trip / greatest(p_n, 1) * 4) / 4);
$$;

-- Keep runs.order_count, runs.stores and runs.boost_total in sync with orders.
create or replace function public.refresh_run_summary()
returns trigger language plpgsql security definer set search_path = '' as $$
declare rid uuid := coalesce(new.run_id, old.run_id);
begin
  update public.runs r set
    order_count = (select count(*) from public.orders o where o.run_id = rid and o.status = 'active'),
    stores = coalesce((select array_agg(distinct o.store order by o.store) from public.orders o
                       where o.run_id = rid and o.status = 'active'), '{}'),
    boost_total = coalesce((select sum(o.boost) from public.orders o where o.run_id = rid and o.status = 'active'), 0),
    door_count = (select count(*) from public.orders o where o.run_id = rid and o.status = 'active' and o.door)
  where r.id = rid;
  return null;
end $$;
create trigger orders_summary
  after insert or update or delete on public.orders
  for each row execute function public.refresh_run_summary();

-- Blocks suspended accounts, and (for riders) anyone a driver marked as not having paid.
create or replace function public.assert_can_act(p_as_rider boolean)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if exists (select 1 from public.profiles where id = auth.uid() and suspended) then
    raise exception 'Your account is suspended. Email ephdashwilliams@gmail.com if you think this is a mistake.';
  end if;
  if p_as_rider and exists (select 1 from public.orders where rider_id = auth.uid() and status = 'active' and nonpayment) then
    raise exception 'A driver marked an earlier run as unpaid. Pay them on Venmo and ask them to tap Got it, then you can join new runs.';
  end if;
end $$;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select is_admin from public.profiles where id = auth.uid()), false);
$$;

create or replace function public.is_run_member(p_run uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.orders where run_id = p_run and rider_id = auth.uid() and status = 'active');
$$;
create or replace function public.is_run_driver(p_run uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.runs where id = p_run and driver_id = auth.uid());
$$;

------------------------------------------------------------
-- Row level security (reads only; every write goes through a function below)
------------------------------------------------------------

alter table public.profiles enable row level security;
alter table public.runs     enable row level security;
alter table public.orders   enable row level security;
alter table public.offers   enable row level security;
revoke all on public.profiles, public.runs, public.orders, public.offers from anon, authenticated;

grant select on public.profiles to authenticated;
grant update (full_name, dorm, venmo, notify_email, notify_push, onboarded) on public.profiles to authenticated;
create policy "profiles readable" on public.profiles for select to authenticated using (true);
create policy "edit own profile" on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- Runs are public to signed-in students (that's how people find and join them).
-- Only counts and store names are on the run; individual orders stay private.
grant select on public.runs to authenticated;
create policy "runs readable" on public.runs for select to authenticated using (true);

-- Orders: your own, everyone's on a run you drive, and your fellow members' on a run you're in.
grant select on public.orders to authenticated;
create policy "orders visible" on public.orders for select to authenticated using (
  rider_id = (select auth.uid()) or public.is_run_driver(run_id) or public.is_run_member(run_id)
);

grant select on public.offers to authenticated;
create policy "offers visible" on public.offers for select to authenticated using (
  driver_id = (select auth.uid())
  or exists (select 1 from public.runs r where r.id = run_id and r.created_by = (select auth.uid()))
);

------------------------------------------------------------
-- Cutoffs: lock in or cancel runs whose cutoff has passed
------------------------------------------------------------

create or replace function public.finalize_runs()
returns void language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in select * from public.runs
           where kind = 'group' and status = 'collecting' and cutoff_at <= now()
           for update skip locked loop
    if r.order_count < r.min_orders then
      update public.runs set status = 'cancelled',
        cancel_reason = format('Only %s of the %s orders needed by the cutoff', r.order_count, r.min_orders)
        where id = r.id;
    elsif r.driver_id is null then
      update public.runs set status = 'cancelled', cancel_reason = 'No driver took this run before the cutoff' where id = r.id;
    else
      update public.runs set status = 'locked', locked_at = now(),
        final_fee = public.run_fee(r.trip_cost, r.order_count, r.floor_fee)
        where id = r.id;
    end if;
  end loop;

  update public.runs set status = 'cancelled', cancel_reason = 'No driver accepted before the pickup time'
    where kind = 'solo' and status = 'collecting' and pickup_at <= now();
  update public.offers f set status = 'declined'
    from public.runs ru where ru.id = f.run_id and ru.status = 'cancelled' and f.status = 'pending';
end $$;

------------------------------------------------------------
-- Creating and joining runs
------------------------------------------------------------

create or replace function public.add_order(p_run uuid, p_rider uuid, o jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_door boolean := coalesce((o->>'door')::boolean, false);
begin
  if o is null then raise exception 'Add your order details'; end if;
  if v_door and not (select door_ok from public.runs where id = p_run) then
    raise exception 'This driver isn''t doing dorm drop-offs, so pick Paresky';
  end if;
  if v_door and coalesce(btrim(o->>'dropoff'), '') = '' then raise exception 'Enter your dorm for drop-off'; end if;
  insert into public.orders (run_id, rider_id, store, place_address, place_lat, place_lon, items,
                             name_on_order, dropoff, door, prepaid, notes)
  values (p_run, p_rider, o->>'store', coalesce(o->>'place_address', ''),
          (o->>'place_lat')::float8, (o->>'place_lon')::float8, coalesce(o->>'items', ''),
          o->>'name_on_order', case when v_door then btrim(o->>'dropoff') else 'Paresky' end, v_door,
          coalesce((o->>'prepaid')::boolean, true), coalesce(o->>'notes', ''))
  returning id into v_id;
  return v_id;
end $$;

-- p: {kind, as_driver, town, store, store_address, pickup_at, cutoff_at, returns_at,
--     trip_cost, cap, floor_fee, max_orders, notes, door_ok, order: {...}}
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
  perform public.assert_can_act(not v_driver);
  if v_kind not in ('group', 'solo') then raise exception 'Unknown run type'; end if;
  if v_driver and v_kind <> 'group' then raise exception 'Drivers post group runs'; end if;
  if v_pickup is null or v_pickup < now() then raise exception 'Pickup time has to be in the future'; end if;
  if v_kind = 'solo' then v_cutoff := v_pickup; v_cap := v_cost;
  elsif v_cutoff <= now() or v_cutoff > v_pickup then raise exception 'The order cutoff has to be between now and the pickup time';
  end if;

  insert into public.runs (kind, created_by, driver_id, town, store, store_address, pickup_at, cutoff_at,
                           returns_at, trip_cost, cap, floor_fee, max_orders, notes, door_ok)
  values (v_kind, me, case when v_driver then me end, p->>'town', coalesce(p->>'store', ''),
          coalesce(p->>'store_address', ''), v_pickup, v_cutoff, (p->>'returns_at')::timestamptz,
          v_cost, v_cap, coalesce((p->>'floor_fee')::numeric, 5), (p->>'max_orders')::int, coalesce(p->>'notes', ''),
          v_driver and coalesce((p->>'door_ok')::boolean, false))
  returning id into v_id;

  if not v_driver then perform public.add_order(v_id, me, p->'order'); end if;
  return v_id;
end $$;

create or replace function public.join_run(p_run uuid, o jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare r public.runs%rowtype; me uuid := auth.uid();
begin
  if me is null then raise exception 'Please sign in again'; end if;
  perform public.assert_can_act(true);
  perform public.finalize_runs();
  select * into r from public.runs where id = p_run for update;
  if not found then raise exception 'Run not found'; end if;
  if r.kind <> 'group' then raise exception 'That''s a private request'; end if;
  if r.status <> 'collecting' or r.cutoff_at <= now() then raise exception 'This run is closed to new orders'; end if;
  if r.driver_id = me then raise exception 'You''re driving this run'; end if;
  if r.max_orders is not null and r.order_count >= r.max_orders then raise exception 'This run is full'; end if;
  if public.is_run_member(r.id) then raise exception 'You''re already on this run'; end if;
  return public.add_order(r.id, me, o);
end $$;

create or replace function public.leave_order(p_order uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders%rowtype; r public.runs%rowtype; me uuid := auth.uid();
begin
  select * into o from public.orders where id = p_order for update;
  if not found or o.rider_id <> me or o.status <> 'active' then raise exception 'Not your order'; end if;
  select * into r from public.runs where id = o.run_id for update;
  if r.kind = 'solo' then
    if r.status <> 'collecting' then raise exception 'A driver already accepted. Email them to cancel.'; end if;
    update public.runs set status = 'cancelled', cancel_reason = 'Cancelled by the requester' where id = r.id;
  else
    if r.status <> 'collecting' or r.cutoff_at <= now() then raise exception 'The cutoff has passed, so your fee is locked in. Email your driver.'; end if;
  end if;
  update public.orders set status = 'left' where id = o.id;
  -- A requester-started run with nobody left on it and no driver just goes away.
  if r.kind = 'group' and r.driver_id is null
     and not exists (select 1 from public.orders where run_id = r.id and status = 'active') then
    update public.runs set status = 'cancelled', cancel_reason = 'Everyone left' where id = r.id;
  end if;
end $$;

------------------------------------------------------------
-- Drivers
------------------------------------------------------------

create or replace function public.claim_run(p_run uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare r public.runs%rowtype; me uuid := auth.uid();
begin
  if me is null then raise exception 'Please sign in again'; end if;
  perform public.assert_can_act(false);
  select * into r from public.runs where id = p_run for update;
  if not found or r.status <> 'collecting' then raise exception 'This run isn''t available'; end if;
  if r.driver_id is not null then raise exception 'Another driver already took this run'; end if;
  if public.is_run_member(r.id) then raise exception 'You have an order on this run'; end if;
  if r.kind = 'group' then
    if r.cutoff_at <= now() then raise exception 'This run''s cutoff has passed'; end if;
    update public.runs set driver_id = me where id = r.id;
  else
    update public.runs set driver_id = me, status = 'locked', locked_at = now(), final_fee = r.trip_cost where id = r.id;
    update public.offers set status = case when driver_id = me then 'withdrawn' else 'declined' end
      where run_id = r.id and status = 'pending';
  end if;
end $$;

-- p_action: release | set_capacity | door_on | door_off | picked_up | delivered | cancel | set_price
create or replace function public.run_action(p_run uuid, p_action text, p_amount numeric default null)
returns void language plpgsql security definer set search_path = '' as $$
declare r public.runs%rowtype; me uuid := auth.uid();
begin
  if me is null then raise exception 'Please sign in again'; end if;
  select * into r from public.runs where id = p_run for update;
  if not found then raise exception 'Run not found'; end if;

  if p_action = 'release' then
    if r.driver_id is distinct from me or r.kind <> 'group' or r.status <> 'collecting' then raise exception 'You can only drop a run before its cutoff'; end if;
    update public.runs set driver_id = null where id = r.id;

  elsif p_action = 'set_capacity' then
    if r.driver_id is distinct from me or r.status <> 'collecting' then raise exception 'Not allowed'; end if;
    if p_amount is not null and (p_amount < greatest(1, r.order_count) or p_amount > 20) then
      raise exception 'Max orders has to be between % and 20', greatest(1, r.order_count);
    end if;
    update public.runs set max_orders = p_amount::int where id = r.id;

  elsif p_action in ('door_on', 'door_off') then
    if r.driver_id is distinct from me or r.kind <> 'group' or r.status <> 'collecting' or r.cutoff_at <= now() then
      raise exception 'You can change dorm drop-off until the cutoff';
    end if;
    if p_action = 'door_off' and exists (select 1 from public.orders where run_id = r.id and status = 'active' and door) then
      raise exception 'Some riders picked dorm drop-off. Ask them in the run chat to switch to Paresky first.';
    end if;
    update public.runs set door_ok = (p_action = 'door_on') where id = r.id;

  elsif p_action = 'picked_up' then
    if r.driver_id is distinct from me or r.status <> 'locked' then raise exception 'Not allowed'; end if;
    update public.runs set status = 'picked_up' where id = r.id;

  elsif p_action = 'delivered' then
    if r.driver_id is distinct from me or r.status not in ('locked', 'picked_up') then raise exception 'Not allowed'; end if;
    update public.runs set status = 'delivered', delivered_at = now() where id = r.id;

  elsif p_action = 'cancel' then
    if r.status not in ('collecting', 'locked') then raise exception 'Too late to cancel'; end if;
    if r.driver_id = me then
      update public.runs set status = 'cancelled', cancel_reason = 'The driver cancelled this run' where id = r.id;
    elsif r.created_by = me and r.driver_id is null
          and not exists (select 1 from public.orders where run_id = r.id and status = 'active' and rider_id <> me) then
      update public.runs set status = 'cancelled', cancel_reason = 'Cancelled by the organizer' where id = r.id;
    else
      raise exception 'Others have joined, so you can leave the run but not cancel it';
    end if;
    update public.offers set status = 'declined' where run_id = r.id and status = 'pending';

  elsif p_action = 'set_price' then
    if r.kind <> 'solo' or r.created_by <> me or r.status <> 'collecting' then raise exception 'Not allowed'; end if;
    if p_amount is null or p_amount < 1 or p_amount > 200 then raise exception 'Enter a price between $1 and $200'; end if;
    update public.runs set trip_cost = p_amount, cap = p_amount where id = r.id;
    update public.offers set status = 'declined' where run_id = r.id and status = 'pending' and amount <= p_amount;

  else
    raise exception 'Unknown action';
  end if;
end $$;


create or replace function public.set_food_cost(p_order uuid, p_amount numeric)
returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders%rowtype; r public.runs%rowtype;
begin
  select * into o from public.orders where id = p_order for update;
  select * into r from public.runs where id = o.run_id;
  if r.driver_id is distinct from auth.uid() or o.prepaid or r.status not in ('locked', 'picked_up', 'delivered') then
    raise exception 'Not allowed';
  end if;
  if p_amount is null or p_amount < 0 or p_amount > 500 then raise exception 'Enter a total between $0 and $500'; end if;
  update public.orders set food_cost = p_amount where id = o.id;
end $$;

------------------------------------------------------------
-- Negotiating whole-trip (solo) requests
------------------------------------------------------------

create or replace function public.make_offer(p_run uuid, p_amount numeric)
returns void language plpgsql security definer set search_path = '' as $$
declare r public.runs%rowtype; me uuid := auth.uid();
begin
  select * into r from public.runs where id = p_run;
  if not found or r.kind <> 'solo' or r.status <> 'collecting' or r.driver_id is not null then
    raise exception 'This request already has a driver';
  end if;
  if r.created_by = me then raise exception 'That''s your own request'; end if;
  perform public.assert_can_act(false);
  if p_amount is null or p_amount < 1 or p_amount > 200 then raise exception 'Enter an amount between $1 and $200'; end if;
  if p_amount <= r.trip_cost then raise exception 'That''s not more than they''re offering. Just accept it!'; end if;
  insert into public.offers (run_id, driver_id, amount) values (r.id, me, p_amount)
    on conflict (run_id, driver_id) do update set amount = excluded.amount, status = 'pending', created_at = now();
end $$;

create or replace function public.respond_offer(p_offer uuid, p_response text)
returns void language plpgsql security definer set search_path = '' as $$
declare f public.offers%rowtype; r public.runs%rowtype; me uuid := auth.uid();
begin
  select * into f from public.offers where id = p_offer for update;
  if not found or f.status <> 'pending' then raise exception 'That offer is no longer open'; end if;
  select * into r from public.runs where id = f.run_id for update;
  if p_response = 'withdraw' then
    if f.driver_id <> me then raise exception 'Not your offer'; end if;
    update public.offers set status = 'withdrawn' where id = f.id;
  elsif p_response = 'decline' then
    if r.created_by <> me then raise exception 'Not your request'; end if;
    update public.offers set status = 'declined' where id = f.id;
  elsif p_response = 'accept' then
    if r.created_by <> me then raise exception 'Not your request'; end if;
    if r.status <> 'collecting' or r.driver_id is not null then raise exception 'This request already has a driver'; end if;
    update public.runs set driver_id = f.driver_id, trip_cost = f.amount, cap = f.amount, final_fee = f.amount,
      status = 'locked', locked_at = now() where id = r.id;
    update public.offers set status = case when id = f.id then 'accepted' else 'declined' end
      where run_id = r.id and status = 'pending';
  else
    raise exception 'Unknown response';
  end if;
end $$;

------------------------------------------------------------
-- Permissions for the functions
------------------------------------------------------------

revoke all on function public.add_order(uuid, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.refresh_run_summary() from public, anon, authenticated;
do $$
declare fn text;
begin
  foreach fn in array array[
    'public.finalize_runs()', 'public.create_run(jsonb)', 'public.join_run(uuid, jsonb)',
    'public.leave_order(uuid)', 'public.claim_run(uuid)', 'public.run_action(uuid, text, numeric)',
    'public.set_food_cost(uuid, numeric)', 'public.make_offer(uuid, numeric)',
    'public.respond_offer(uuid, text)', 'public.is_run_member(uuid)',
    'public.is_run_driver(uuid)', 'public.run_fee(numeric, int, numeric)']
  loop
    execute format('revoke all on function %s from public, anon', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;

------------------------------------------------------------
-- Live updates + run the cutoff check every minute
------------------------------------------------------------

alter publication supabase_realtime add table public.runs, public.orders, public.offers;

-- pg_cron is included with Supabase. If this line errors, enable "pg_cron" under
-- Database → Extensions, then run the two lines again. (The app also runs the check
-- whenever someone opens it, so cutoffs still work without cron, just less promptly.)
create extension if not exists pg_cron;
select cron.schedule('moo-dash-finalize-runs', '* * * * *', 'select public.finalize_runs()');

------------------------------------------------------------
-- Notifications (email and/or push, each person's choice)
-- Devices that turned on push register in push_subscriptions. Database
-- triggers below write a row to `notifications` whenever something happens
-- on a run, and a Database Webhook hands each row to the `notify` Edge
-- Function, which emails and/or pushes it.
------------------------------------------------------------

create table public.push_subscriptions (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.profiles(id) on delete cascade,
  endpoint   text not null unique check (char_length(endpoint) <= 1000),
  p256dh     text not null check (char_length(p256dh) <= 200),
  auth       text not null check (char_length(auth) <= 100),
  created_at timestamptz not null default now()
);
create index push_subscriptions_user on public.push_subscriptions (user_id);

create table public.notifications (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references public.profiles(id) on delete cascade,
  title      text not null,
  body       text not null default '',
  url        text not null default '',
  kind       text not null default 'update' check (kind in ('update', 'minor', 'chat')),  -- 'update' is emailed and pushed; 'minor' and 'chat' are push-only
  created_at timestamptz not null default now()
);

-- Nobody reads these tables from the app; only the functions below and the Edge Function (service role) touch them.
alter table public.push_subscriptions enable row level security;
alter table public.notifications enable row level security;
revoke all on public.push_subscriptions, public.notifications from anon, authenticated;

-- Small formatting helpers for notification text.
create or replace function public.fmt_money(n numeric) returns text language sql immutable as $$
  select '$' || to_char(coalesce(n, 0), 'FM999990.00');
$$;
create or replace function public.fmt_time(t timestamptz) returns text language sql stable as $$
  select to_char(t at time zone 'America/New_York', 'FMHH12:MI AM');
$$;
create or replace function public.first_name(p_user uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(nullif(split_part((select full_name from public.profiles where id = p_user), ' ', 1), ''), 'Someone');
$$;

-- Queue one notification. Skips the person who caused the change (they already know)
-- and anyone who has turned off both email and push.
-- p_kind: 'update' goes by email and push; 'minor' (play-by-play) and 'chat' go by push only,
-- which keeps email volume low so sign-in codes never hit Brevo's daily limit.
create or replace function public.push(p_user uuid, p_title text, p_body text, p_url text,
                                       p_include_self boolean default false, p_kind text default 'update')
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_user is null or (p_user = auth.uid() and not p_include_self) then return; end if;
  if not exists (
    select 1 from public.profiles p where p.id = p_user and ((p.notify_email and p_kind = 'update')
      or (p.notify_push and exists (select 1 from public.push_subscriptions s where s.user_id = p_user)))
  ) then return; end if;
  insert into public.notifications (user_id, title, body, url, kind)
  values (p_user, p_title, coalesce(p_body, ''), coalesce(p_url, ''), p_kind);
end $$;

create or replace function public.push_members(p_run uuid, p_title text, p_body text, p_kind text default 'update')
returns void language plpgsql security definer set search_path = '' as $$
declare u uuid;
begin
  for u in select distinct rider_id from public.orders where run_id = p_run and status = 'active' loop
    perform public.push(u, p_title, p_body, '#run/' || p_run, false, p_kind);
  end loop;
end $$;

-- Run changes: driver found or dropped, run confirmed, locked in, cancelled, picked up, delivered.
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
        format('Pickup at %s. You''ll get a heads-up when it locks in.', public.fmt_time(new.pickup_at)), 'minor');
    elsif old.driver_id is not null and new.driver_id is null then
      perform public.push_members(new.id, 'Your driver dropped out',
        format('Your %s run needs a new driver before the %s cutoff.', town, public.fmt_time(new.cutoff_at)));
    end if;

    if old.order_count < new.min_orders and new.order_count >= new.min_orders then
      perform public.push_members(new.id, format('Your %s run is confirmed', town),
        format('%s people are in, so it''s %s each. It drops if more join before %s.',
               new.order_count, public.fmt_money(public.run_fee(new.trip_cost, new.order_count, new.floor_fee)),
               public.fmt_time(new.cutoff_at)), 'minor');
      perform public.push(new.driver_id, format('Your %s run is confirmed', town),
        format('%s orders so far. Cutoff at %s.', new.order_count, public.fmt_time(new.cutoff_at)), url, false, 'minor');
    end if;
  end if;

  if old.status is distinct from new.status then
    if new.status = 'locked' and new.kind = 'group' then
      perform public.push_members(new.id, format('%s run locked in', town),
        format('Final fee: %s. Pay %s on Venmo now (the exact amount is on your run), then place your order for pickup at %s.',
               public.fmt_money(new.final_fee), drv, public.fmt_time(new.pickup_at)));
      perform public.push(new.driver_id, format('%s run locked in', town),
        format('%s orders, you earn %s. Riders pay you now. Tap Got it as each Venmo arrives. Pickup at %s.', new.order_count,
               public.fmt_money(new.final_fee * new.order_count + new.boost_total + new.door_count * new.door_fee),
               public.fmt_time(new.pickup_at)), url);

    elsif new.status = 'locked' then  -- whole-trip request: a driver accepted, or the requester accepted an offer
      perform public.push_members(new.id, format('%s is doing your %s trip', drv, town),
        format('%s for the whole trip. Pay %s on Venmo now, then place your order for pickup at %s.',
               public.fmt_money(new.final_fee), drv, public.fmt_time(new.pickup_at)));
      perform public.push(new.driver_id, format('Your offer to %s was accepted', town),
        format('%s for the whole trip. Pickup at %s.', public.fmt_money(new.final_fee), public.fmt_time(new.pickup_at)), url);

    elsif new.status = 'cancelled' then
      perform public.push_members(new.id, format('%s run cancelled', town), coalesce(new.cancel_reason, ''));
      perform public.push(new.driver_id, format('%s run cancelled', town), coalesce(new.cancel_reason, ''), url);

    elsif new.status = 'picked_up' then
      perform public.push_members(new.id, format('%s picked up your order', drv), format('On the way back from %s.', town), 'minor');

    elsif new.status = 'delivered' then
      perform public.push_members(new.id, 'Your order is here',
        'Open Eph Dash and tap Got it, so your driver''s record stays accurate.');
    end if;
  end if;
  return null;
end $$;
create trigger notify_run_change after update on public.runs
  for each row execute function public.notify_run_change();

-- Order changes: tell the driver when someone joins or leaves their run.
create or replace function public.notify_order_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare r public.runs%rowtype; n int;
begin
  select * into r from public.runs where id = new.run_id;
  if r.driver_id is null or r.kind <> 'group' then return null; end if;
  select count(*) into n from public.orders where run_id = r.id and status = 'active';
  if tg_op = 'INSERT' and new.status = 'active' then
    perform public.push(r.driver_id, format('%s joined your %s run', public.first_name(new.rider_id), split_part(r.town, ',', 1)),
      case when n >= r.min_orders then format('%s orders, confirmed.', n) else format('%s of %s orders needed.', n, r.min_orders) end,
      '#run/' || r.id, false, 'minor');
  elsif tg_op = 'UPDATE' and old.status = 'active' and new.status = 'left' then
    perform public.push(r.driver_id, format('%s left your %s run', public.first_name(new.rider_id), split_part(r.town, ',', 1)),
      format('%s orders now.', n), '#run/' || r.id, false, 'minor');
  end if;
  return null;
end $$;
create trigger notify_order_change after insert or update of status on public.orders
  for each row execute function public.notify_order_change();

-- Offers: tell the requester when a driver names a price for their whole-trip request.
create or replace function public.notify_offer()
returns trigger language plpgsql security definer set search_path = '' as $$
declare r public.runs%rowtype;
begin
  if new.status <> 'pending' or (tg_op = 'UPDATE' and old.status = 'pending' and old.amount = new.amount) then return null; end if;
  select * into r from public.runs where id = new.run_id;
  perform public.push(r.created_by, format('%s will drive to %s for %s', public.first_name(new.driver_id),
      split_part(r.town, ',', 1), public.fmt_money(new.amount)),
    'Accept or decline in Eph Dash.', '#run/' || r.id);
  return null;
end $$;
create trigger notify_offer after insert or update on public.offers
  for each row execute function public.notify_offer();

-- Called by the app when someone turns notifications on or off on a device.
create or replace function public.save_push_subscription(p jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid();
begin
  if me is null then raise exception 'Please sign in again'; end if;
  if coalesce(p->>'endpoint', '') !~ '^https://' then raise exception 'That device can''t get notifications'; end if;
  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth)
  values (me, p->>'endpoint', p->'keys'->>'p256dh', p->'keys'->>'auth')
  on conflict (endpoint) do update set user_id = me, p256dh = excluded.p256dh, auth = excluded.auth;
end $$;

create or replace function public.remove_push_subscription(p_endpoint text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.push_subscriptions where endpoint = p_endpoint and user_id = auth.uid();
end $$;

create or replace function public.send_test_push()
returns void language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid();
begin
  if not exists (select 1 from public.profiles p where p.id = me and (p.notify_email
       or (p.notify_push and exists (select 1 from public.push_subscriptions s where s.user_id = me)))) then
    raise exception 'Turn on email or push notifications first';
  end if;
  if exists (select 1 from public.notifications where user_id = me and title = 'Notifications are on' and created_at > now() - interval '1 minute') then
    raise exception 'Give it a minute before sending another test';
  end if;
  perform public.push(me, 'Notifications are on', 'This is how you''ll hear about your runs on Eph Dash.', '', true);
end $$;

revoke all on function public.push(uuid, text, text, text, boolean, text), public.push_members(uuid, text, text, text),
  public.notify_run_change(), public.notify_order_change(), public.notify_offer(), public.first_name(uuid)
  from public, anon, authenticated;
do $$
declare fn text;
begin
  foreach fn in array array['public.save_push_subscription(jsonb)', 'public.remove_push_subscription(text)', 'public.send_test_push()']
  loop
    execute format('revoke all on function %s from public, anon', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;

-- Old notifications aren't needed once they're sent.
select cron.schedule('moo-dash-clean-notifications', '17 4 * * *',
  $$delete from public.notifications where created_at < now() - interval '7 days'$$);

------------------------------------------------------------
-- Run chat: one conversation per run, for the driver and everyone on it
------------------------------------------------------------

create table public.messages (
  id         bigint generated always as identity primary key,
  run_id     uuid not null references public.runs(id) on delete cascade,
  sender_id  uuid not null references public.profiles(id) on delete cascade,
  body       text not null check (char_length(body) between 1 and 1000),
  created_at timestamptz not null default now()
);
create index messages_run on public.messages (run_id, created_at);

alter table public.messages enable row level security;
revoke all on public.messages from anon, authenticated;
grant select on public.messages to authenticated;
-- Only the driver and the people on the run can read its chat.
create policy "run chat visible" on public.messages for select to authenticated
  using (public.is_run_member(run_id) or public.is_run_driver(run_id));

create or replace function public.send_message(p_run uuid, p_body text)
returns bigint language plpgsql security definer set search_path = '' as $$
declare r public.runs%rowtype; me uuid := auth.uid(); v_body text := btrim(coalesce(p_body, '')); v_id bigint;
begin
  if me is null then raise exception 'Please sign in again'; end if;
  select * into r from public.runs where id = p_run;
  if not found then raise exception 'Run not found'; end if;
  if not (public.is_run_member(r.id) or r.driver_id = me) then raise exception 'Only the driver and people on this run can chat here'; end if;
  if r.pickup_at < now() - interval '1 day' then raise exception 'This run''s chat has closed'; end if;
  if v_body = '' then raise exception 'Type a message'; end if;
  if char_length(v_body) > 1000 then raise exception 'Keep messages under 1,000 characters'; end if;
  if (select count(*) from public.messages where sender_id = me and created_at > now() - interval '1 minute') >= 20 then
    raise exception 'Slow down a little, then try again';
  end if;
  insert into public.messages (run_id, sender_id, body) values (r.id, me, v_body) returning id into v_id;
  return v_id;
end $$;

-- New message: push it to everyone else in the chat (never emailed; that would be too much mail).
create or replace function public.notify_message()
returns trigger language plpgsql security definer set search_path = '' as $$
declare r public.runs%rowtype; u uuid; v_title text;
begin
  select * into r from public.runs where id = new.run_id;
  v_title := format('%s · %s run', public.first_name(new.sender_id), split_part(r.town, ',', 1));
  for u in select distinct rider_id from public.orders where run_id = r.id and status = 'active'
           union select r.driver_id where r.driver_id is not null loop
    if u <> new.sender_id then
      perform public.push(u, v_title, left(new.body, 140), '#run/' || r.id || '/chat', false, 'chat');
    end if;
  end loop;
  return null;
end $$;
create trigger notify_message after insert on public.messages
  for each row execute function public.notify_message();

revoke all on function public.notify_message() from public, anon, authenticated;
revoke all on function public.send_message(uuid, text) from public, anon;
grant execute on function public.send_message(uuid, text) to authenticated;
alter publication supabase_realtime add table public.messages;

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

------------------------------------------------------------
-- Trust and safety: payments, "did you get your order?", reports, driver records
------------------------------------------------------------

create table public.reports (
  id          bigint generated always as identity primary key,
  reporter_id uuid references public.profiles(id) on delete set null,
  run_id      uuid references public.runs(id) on delete set null,
  about_id    uuid references public.profiles(id) on delete set null,
  kind        text not null default 'report' check (kind in ('report', 'not_received', 'unpaid')),
  body        text not null default '' check (char_length(body) <= 1000),
  status      text not null default 'open' check (status in ('open', 'resolved')),
  created_at  timestamptz not null default now(),
  resolved_at timestamptz
);
create index reports_status on public.reports (status, created_at desc);
alter table public.reports enable row level security;
revoke all on public.reports from anon, authenticated;  -- only admins, through the functions below

-- Tell every admin (by their own email/push settings).
create or replace function public.notify_admins(p_title text, p_body text)
returns void language plpgsql security definer set search_path = '' as $$
declare u uuid;
begin
  for u in select id from public.profiles where is_admin loop
    perform public.push(u, p_title, p_body, '#admin', true);
  end loop;
end $$;

-- Driver marks each rider's payment: 'paid' (Got it), 'unpaid' (Didn't pay) or 'unknown' (undo).
create or replace function public.set_payment(p_order uuid, p_state text)
returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders%rowtype; r public.runs%rowtype; me uuid := auth.uid();
begin
  select * into o from public.orders where id = p_order for update;
  if not found or o.status <> 'active' then raise exception 'Order not found'; end if;
  select * into r from public.runs where id = o.run_id;
  if r.driver_id is distinct from me then raise exception 'Only the driver can mark payments'; end if;
  if r.status not in ('locked', 'picked_up', 'delivered') then raise exception 'Payments open once the run locks in'; end if;

  if p_state = 'paid' then
    update public.orders set paid = true, nonpayment = false where id = o.id;
    if not o.paid then
      perform public.push(o.rider_id, format('%s got your payment', public.first_name(me)),
        format('You''re all set for the %s run.', split_part(r.town, ',', 1)), '#run/' || r.id, false, 'minor');
    end if;
  elsif p_state = 'unpaid' then
    if r.status = 'locked' and r.pickup_at > now() then raise exception 'You can flag a missing payment after pickup time'; end if;
    update public.orders set paid = false, nonpayment = true where id = o.id;
    if not o.nonpayment then
      insert into public.reports (reporter_id, run_id, about_id, kind, body)
      values (me, r.id, o.rider_id, 'unpaid', format('%s says %s never paid for the %s run.',
              public.first_name(me), public.first_name(o.rider_id), split_part(r.town, ',', 1)));
      perform public.push(o.rider_id, 'Your driver hasn''t received your payment',
        format('%s says your payment for the %s run never arrived. Pay on Venmo and ask them to tap Got it. Until then you can''t join new runs.',
               public.first_name(me), split_part(r.town, ',', 1)), '#run/' || r.id);
      perform public.notify_admins('Unpaid order reported',
        format('%s says %s didn''t pay for a %s run.', public.first_name(me), public.first_name(o.rider_id), split_part(r.town, ',', 1)));
    end if;
  elsif p_state = 'unknown' then
    update public.orders set paid = false, nonpayment = false where id = o.id;
  else
    raise exception 'Unknown payment state';
  end if;
  -- Paid after all (or the driver undid it): close the open unpaid report.
  if o.nonpayment and p_state <> 'unpaid' then
    update public.reports set status = 'resolved', resolved_at = now()
    where kind = 'unpaid' and run_id = r.id and about_id = o.rider_id and status = 'open';
  end if;
end $$;

-- Rider: did you get your order? Opens once delivered, or once pickup time has passed
-- (so a driver who never shows up can't hide it by not tapping Delivered).
create or replace function public.confirm_received(p_order uuid, p_got boolean, p_note text default '')
returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders%rowtype; r public.runs%rowtype; me uuid := auth.uid();
begin
  select * into o from public.orders where id = p_order for update;
  if not found or o.rider_id is distinct from me or o.status <> 'active' then raise exception 'Not your order'; end if;
  select * into r from public.runs where id = o.run_id;
  if r.driver_id is null or not (r.status = 'delivered' or (r.status in ('locked', 'picked_up') and r.pickup_at < now())) then
    raise exception 'You can answer this once your pickup time has passed';
  end if;
  update public.orders set received = p_got, received_note = left(coalesce(btrim(p_note), ''), 1000) where id = o.id;
  if not p_got and o.received is distinct from false then
    insert into public.reports (reporter_id, run_id, about_id, kind, body)
    values (me, r.id, r.driver_id, 'not_received', left(coalesce(btrim(p_note), ''), 1000));
    perform public.notify_admins('Order not received',
      format('%s says they didn''t get their order from %s''s %s run.', public.first_name(me), public.first_name(r.driver_id), split_part(r.town, ',', 1)));
  end if;
end $$;

-- Anyone on a run (rider, driver or organizer) can report a problem. Only admins see reports.
create or replace function public.file_report(p_run uuid, p_about uuid, p_body text)
returns bigint language plpgsql security definer set search_path = '' as $$
declare r public.runs%rowtype; me uuid := auth.uid(); v_body text := btrim(coalesce(p_body, '')); v_id bigint;
begin
  if me is null then raise exception 'Please sign in again'; end if;
  if char_length(v_body) < 5 then raise exception 'Tell us a little about what happened'; end if;
  if char_length(v_body) > 1000 then raise exception 'Keep it under 1,000 characters'; end if;
  if p_run is not null then
    select * into r from public.runs where id = p_run;
    if not found then raise exception 'Run not found'; end if;
    if not (r.driver_id = me or r.created_by = me or exists (select 1 from public.orders where run_id = r.id and rider_id = me)) then
      raise exception 'You can only report runs you were on';
    end if;
    if p_about is not null and not (p_about = r.driver_id or exists (select 1 from public.orders where run_id = r.id and rider_id = p_about)) then
      raise exception 'That person wasn''t on this run';
    end if;
  end if;
  if (select count(*) from public.reports where reporter_id = me and created_at > now() - interval '1 day') >= 5 then
    raise exception 'You''ve sent several reports today. Email ephdashwilliams@gmail.com for anything else.';
  end if;
  insert into public.reports (reporter_id, run_id, about_id, kind, body) values (me, p_run, p_about, 'report', v_body)
  returning id into v_id;
  perform public.notify_admins('New report', format('From %s: %s', public.first_name(me), left(v_body, 120)));
  return v_id;
end $$;

-- Public track record for every driver: delivered runs, riders who confirmed, problems reported.
create or replace function public.driver_records()
returns table (driver_id uuid, runs int, confirmed int, problems int)
language sql stable security definer set search_path = '' as $$
  select r.driver_id,
         count(distinct r.id) filter (where r.status = 'delivered')::int,
         count(o.id) filter (where o.received)::int,
         count(o.id) filter (where o.received = false)::int
  from public.runs r
  left join public.orders o on o.run_id = r.id and o.status = 'active'
  where r.driver_id is not null
  group by r.driver_id;
$$;

------------------------------------------------------------
-- Admin page (only profiles with is_admin = true)
------------------------------------------------------------

create or replace function public.admin_stats()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v jsonb;
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  with d as (select * from public.runs where status = 'delivered'),
       o as (select o.*, r.final_fee, r.door_fee, r.town, r.delivered_at,
                    r.final_fee + o.boost + case when o.door then r.door_fee else 0 end as fee_paid
             from public.orders o join d r on r.id = o.run_id where o.status = 'active'),
       wk as (select gs::date as week from generate_series(
                date_trunc('week', now() at time zone 'America/New_York') - interval '11 weeks',
                date_trunc('week', now() at time zone 'America/New_York'), interval '1 week') gs)
  select jsonb_build_object(
    'runs_delivered', (select count(*) from d),
    'orders_delivered', (select count(*) from o),
    'riders_served', (select count(distinct rider_id) from o),
    'drivers', (select count(distinct driver_id) from d),
    'fees_total', (select coalesce(sum(fee_paid), 0) from o),
    'runs_cancelled', (select count(*) from public.runs where status = 'cancelled'),
    'runs_active', (select count(*) from public.runs where status in ('collecting', 'locked', 'picked_up')),
    'signups', (select count(*) from public.profiles where onboarded),
    'got_it', (select count(*) from public.orders where received),
    'problems', (select count(*) from public.orders where received = false),
    'open_reports', (select count(*) from public.reports where status = 'open'),
    'weeks', (select coalesce(jsonb_agg(jsonb_build_object(
        'week', wk.week,
        'runs', (select count(*) from d where (d.delivered_at at time zone 'America/New_York')::date >= wk.week
                   and (d.delivered_at at time zone 'America/New_York')::date < wk.week + 7),
        'orders', (select count(*) from o where (o.delivered_at at time zone 'America/New_York')::date >= wk.week
                   and (o.delivered_at at time zone 'America/New_York')::date < wk.week + 7),
        'fees', (select coalesce(sum(fee_paid), 0) from o where (o.delivered_at at time zone 'America/New_York')::date >= wk.week
                   and (o.delivered_at at time zone 'America/New_York')::date < wk.week + 7),
        'signups', (select count(*) from public.profiles p where onboarded and (p.created_at at time zone 'America/New_York')::date >= wk.week
                   and (p.created_at at time zone 'America/New_York')::date < wk.week + 7)
      ) order by wk.week), '[]'::jsonb) from wk),
    'towns', (select coalesce(jsonb_agg(t), '[]'::jsonb) from
               (select split_part(town, ',', 1) as name, count(*) as n from d group by 1 order by 2 desc limit 6) t),
    'stores', (select coalesce(jsonb_agg(t), '[]'::jsonb) from
               (select store as name, count(*) as n from o group by 1 order by 2 desc limit 8) t)
  ) into v;
  return v;
end $$;

create or replace function public.admin_reports()
returns table (id bigint, kind text, body text, status text, created_at timestamptz,
               run_id uuid, run_label text, reporter_name text, reporter_email text,
               about_id uuid, about_name text, about_email text, about_suspended boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  return query
    select x.id, x.kind, x.body, x.status, x.created_at, x.run_id,
           case when ru.id is null then '' else
             format('%s · %s', coalesce(nullif(ru.store, ''), split_part(ru.town, ',', 1) || ' run'),
                    to_char(ru.pickup_at at time zone 'America/New_York', 'Mon FMDD, FMHH12:MI AM')) end,
           coalesce(a.full_name, ''), coalesce(a.email, ''),
           x.about_id, coalesce(b.full_name, ''), coalesce(b.email, ''), coalesce(b.suspended, false)
    from public.reports x
    left join public.runs ru on ru.id = x.run_id
    left join public.profiles a on a.id = x.reporter_id
    left join public.profiles b on b.id = x.about_id
    order by (x.status = 'open') desc, x.created_at desc
    limit 200;
end $$;

create or replace function public.admin_resolve_report(p_id bigint, p_resolved boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  update public.reports set status = case when p_resolved then 'resolved' else 'open' end,
    resolved_at = case when p_resolved then now() end where id = p_id;
end $$;

create or replace function public.admin_set_suspended(p_user uuid, p_on boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  if p_user = auth.uid() then raise exception 'You can''t suspend yourself'; end if;
  update public.profiles set suspended = p_on where id = p_user;
end $$;

create or replace function public.admin_users(p_query text default '')
returns table (id uuid, full_name text, email text, suspended boolean, created_at timestamptz,
               runs_driven int, orders int, problems int, unpaid int)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  return query
    select p.id, p.full_name, p.email, p.suspended, p.created_at,
           (select count(*)::int from public.runs r where r.driver_id = p.id and r.status = 'delivered'),
           (select count(*)::int from public.orders o where o.rider_id = p.id and o.status = 'active'),
           (select count(*)::int from public.orders o join public.runs r on r.id = o.run_id
             where r.driver_id = p.id and o.received = false),
           (select count(*)::int from public.orders o where o.rider_id = p.id and o.nonpayment)
    from public.profiles p
    where coalesce(p_query, '') = '' or p.email ilike '%' || p_query || '%' or p.full_name ilike '%' || p_query || '%'
    order by p.suspended desc, p.created_at desc
    limit 50;
end $$;

-- Riders change between Paresky and dorm drop-off until the cutoff.
create or replace function public.set_dropoff(p_order uuid, p_door boolean, p_spot text default '')
returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders%rowtype; r public.runs%rowtype;
begin
  select * into o from public.orders where id = p_order for update;
  if not found or o.rider_id is distinct from auth.uid() or o.status <> 'active' then raise exception 'Not your order'; end if;
  select * into r from public.runs where id = o.run_id;
  if r.status <> 'collecting' or r.cutoff_at <= now() then raise exception 'Drop-off is set once the run locks in. Message your driver.'; end if;
  if p_door and not r.door_ok then raise exception 'This driver isn''t doing dorm drop-offs'; end if;
  if p_door and coalesce(btrim(p_spot), '') = '' then raise exception 'Enter your dorm for drop-off'; end if;
  update public.orders set door = p_door,
    dropoff = case when p_door then left(btrim(p_spot), 120) else 'Paresky' end where id = o.id;
end $$;

revoke all on function public.notify_admins(text, text), public.assert_can_act(boolean) from public, anon, authenticated;
do $$
declare fn text;
begin
  foreach fn in array array['public.set_payment(uuid, text)', 'public.confirm_received(uuid, boolean, text)',
    'public.file_report(uuid, uuid, text)', 'public.driver_records()', 'public.is_admin()', 'public.admin_stats()',
    'public.admin_reports()', 'public.admin_resolve_report(bigint, boolean)', 'public.admin_set_suspended(uuid, boolean)',
    'public.admin_users(text)', 'public.set_dropoff(uuid, boolean, text)']
  loop
    execute format('revoke all on function %s from public, anon', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;

------------------------------------------------------------
-- The `notify` Edge Function uses the service role. Grant it access explicitly,
-- so this works even with "Automatically expose new tables" turned off.
------------------------------------------------------------
grant usage on schema public to service_role;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;
