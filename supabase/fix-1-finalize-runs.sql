-- One-time fix: run this in Supabase → SQL Editor (only needed if you ran schema.sql before Nov 17, 2026).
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
