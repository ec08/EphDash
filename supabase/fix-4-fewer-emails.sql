-- Fix 4: send fewer emails so sign-in codes never hit Brevo's 300-a-day limit.
-- Email now covers the big moments (locked in, delivered, cancelled, driver dropped out, price offers,
-- a driver heading where you wanted). Play-by-play updates (driver found, run confirmed, someone joined
-- or left, picked up) go by push only. Run after fix-3. Safe to run more than once.

alter table public.notifications drop constraint if exists notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check check (kind in ('update', 'minor', 'chat'));

-- push_members gains a p_kind argument; drop the old 3-argument version so calls aren't ambiguous.
drop function if exists public.push_members(uuid, text, text);

create or replace function public.push_members(p_run uuid, p_title text, p_body text, p_kind text default 'update')
returns void language plpgsql security definer set search_path = '' as $$
declare u uuid;
begin
  for u in select distinct rider_id from public.orders where run_id = p_run and status = 'active' loop
    perform public.push(u, p_title, p_body, '#run/' || p_run, false, p_kind);
  end loop;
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
      perform public.push_members(new.id, format('%s picked up your order', drv), format('On the way back from %s.', town), 'minor');

    elsif new.status = 'delivered' then
      perform public.push_members(new.id, 'Your order is here',
        format('Open Eph Dash to pay %s on Venmo. The exact amount is on your run.', drv));
    end if;
  end if;
  return null;
end $$;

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

revoke all on function public.push_members(uuid, text, text, text) from public, anon, authenticated;
