-- Fix 5: trust and safety, dorm drop-off, and the admin page.
--  * Riders pay at lock-in; drivers tap "Got it" (or "Didn't pay", which blocks new runs).
--  * Riders answer "Did you get your order?"; "No" becomes a report and counts on the driver's record.
--  * Reports (only admins see them), suspending accounts, and admin stats.
--  * Meet at Paresky by default; drivers can offer dorm drop-off for $1 per rider.
-- Run after fix-4. Safe to run more than once.

alter table public.profiles add column if not exists is_admin boolean not null default false;
alter table public.profiles add column if not exists suspended boolean not null default false;
alter table public.runs add column if not exists door_ok boolean not null default false;
alter table public.runs add column if not exists door_fee numeric(4,2) not null default 1 check (door_fee between 0 and 5);
alter table public.runs add column if not exists door_count int not null default 0;
alter table public.orders add column if not exists door boolean not null default false;
alter table public.orders add column if not exists nonpayment boolean not null default false;
alter table public.orders add column if not exists received boolean;
alter table public.orders add column if not exists received_note text not null default '' check (char_length(received_note) <= 1000);

-- Riders no longer mark themselves paid; the driver does (set_payment below).
drop function if exists public.order_paid(uuid);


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

------------------------------------------------------------
-- Trust and safety: payments, "did you get your order?", reports, driver records
------------------------------------------------------------

create table if not exists public.reports (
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
create index if not exists reports_status on public.reports (status, created_at desc);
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



-- Make yourself an admin (the account you sign in with).
update public.profiles set is_admin = true where email = 'you@williams.edu';  -- your own sign-in email
