-- Fix 3: rename Moo Dash to Eph Dash in messages the database sends.
-- Run after fix-2. Safe to run more than once.

create or replace function public.enforce_williams_email()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.email is null or lower(new.email) not like '%@williams.edu' then
    raise exception 'Only @williams.edu email addresses can use Eph Dash';
  end if;
  return new;
end $$;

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

