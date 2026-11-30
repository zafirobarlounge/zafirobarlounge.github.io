begin;

-- Add presentation reads and filters to the existing RPC, retaining its grants.

create or replace function public.events_read(section text, selected_event uuid default null, filters jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare
  permissions text[] := public.events_permissions();
  e zafiro_events.events;
  q text := left(coalesce(filters->>'search',''),120);
  page_number integer := greatest(0,least(coalesce((filters->>'page')::integer,0),1000));
  can_see_reservations boolean := 'reservations'=any(permissions);
  can_see_all_events boolean;
  can_see_orders boolean := permissions && array['sales','payments','tickets','rotate_tokens','refund','void','correction'];
  can_see_tariffs boolean := permissions && array['manage_events','sales'];
  filter_status text := nullif(filters->>'status','');
  filter_day date;
  interval_start timestamptz;
  interval_end timestamptz;
  ignored_reservation uuid;
  quote_time timestamptz := statement_timestamp();
begin
  if cardinality(permissions)=0 then return null; end if;
  if selected_event is not null then select * into e from zafiro_events.events where id=selected_event; end if;
  can_see_all_events := permissions && array['manage_events','sales','payments','tickets','rotate_tokens','reservations','reports','audit','manage_permissions','refund','void','correction'];
  if section='events' then
    return (select coalesce(jsonb_agg(case when can_see_all_events then to_jsonb(ev)-'notes' ||
      case when 'manage_events'=any(permissions) then jsonb_build_object('notes',ev.notes) else '{}'::jsonb end ||
      case when filters->>'cards'='true' and (can_see_orders or 'reports'=any(permissions)) then
        jsonb_build_object('sold',(select coalesce(sum(p.quantity-p.returned),0) from zafiro_events.orders p
          where p.event_id=ev.id and not p.voided and not p.courtesy and (p.paid=p.total or p.expires_at>now())))
        else '{}'::jsonb end ||
      case when filters->>'cards'='true' and can_see_tariffs then
        jsonb_build_object('offer',(
          select jsonb_build_object('effective_price',price_now,'price',t.price,
            'presale_active',coalesce(quote_time<t.presale_until,false))
          from zafiro_events.ticket_types t cross join lateral (
            select case when quote_time<t.presale_until then t.presale_price else t.price end as price_now
          ) price
          where t.event_id=ev.id and t.active and not t.courtesy
            and (ev.modality<>'free' or price_now=0)
            and (ev.modality in ('free','reservation','mixed') or price_now>0)
          order by price_now,t.name limit 1))
        else '{}'::jsonb end
      else jsonb_build_object('id',ev.id,'title',ev.title,'status',ev.status,'starts_at',ev.starts_at,'ends_at',ev.ends_at)
      end order by ev.starts_at desc),'[]'::jsonb)
      from zafiro_events.events ev
      where can_see_all_events or (ev.status<>'draft' and zafiro_events.allowed('access',ev.id)));
  elsif section='types' and e.id is not null and permissions && array['manage_events','sales'] then
    return (select coalesce(jsonb_agg(to_jsonb(t) || case when filters->>'quote'='true' then
      jsonb_build_object(
        'effective_price',case when quote_time<t.presale_until then t.presale_price else t.price end,
        'presale_active',coalesce(quote_time<t.presale_until,false),
        'quote_time',quote_time
      ) else '{}'::jsonb end order by name),'[]'::jsonb) from zafiro_events.ticket_types t
      where event_id=e.id and ('manage_events'=any(permissions) or (active and (not courtesy or 'courtesy'=any(permissions)))));
  elsif section='orders' and e.id is not null and can_see_orders then
    return (select coalesce(jsonb_agg(zafiro_events.order_read(p) order by p.created_at desc,p.id desc),'[]'::jsonb) from (
      select o.* from zafiro_events.orders o
      cross join lateral (select not o.voided and (o.paid=o.total or o.expires_at>now()) as active) state
      where o.event_id=e.id and (filters->>'order_id' is null or o.id=(filters->>'order_id')::uuid)
        and (q='' or strpos(lower(o.buyer),lower(q))>0 or o.number::text=q)
        and (filter_status is null or case filter_status
          when 'pending' then state.active and o.paid=0 and o.total>0
          when 'partial' then state.active and o.paid>0 and o.paid<o.total
          when 'paid' then state.active and o.paid=o.total and (o.refunded=0 or o.refunded<o.paid)
          when 'available' then state.active and o.paid=o.total and o.used=0 and o.quantity>o.returned
            and exists(select 1 from zafiro_events.tokens tok where tok.order_id=o.id and tok.revoked_at is null)
          when 'used' then state.active and o.paid=o.total and o.used>0 and o.quantity>o.used+o.returned
            and exists(select 1 from zafiro_events.tokens tok where tok.order_id=o.id and tok.revoked_at is null)
          when 'exhausted' then state.active and o.quantity=o.used+o.returned
          when 'voided' then o.voided
          when 'refunded' then o.refunded>0
          when 'expired' then not o.voided and not state.active
          else false end)
      order by o.created_at desc,o.id desc offset page_number*50 limit 50
    ) p);
  elsif section='linkable_orders' and e.id is not null and can_see_reservations then
    return (select coalesce(jsonb_agg(to_jsonb(p) order by p.number desc),'[]'::jsonb) from (
      select id,number,buyer from zafiro_events.orders where event_id=e.id and not voided
        and (paid=total or expires_at>now())
        and (q='' or number::text=q or strpos(lower(buyer),lower(q))>0)
      order by number desc limit 30
    ) p);
  elsif section='admissions' and e.id is not null and 'correction'=any(permissions) then
    return (select coalesce(jsonb_agg(to_jsonb(d) order by d.created_at desc,d.id desc),'[]'::jsonb) from (
      select a.id,a.delta,a.created_at,a.delta+coalesce((select sum(c.delta)
        from zafiro_events.redemptions c where c.corrects=a.id),0) as correctable
      from zafiro_events.redemptions a join zafiro_events.orders o on o.id=a.order_id
      where a.delta>0 and o.event_id=e.id and o.id=(filters->>'order_id')::uuid
      order by a.created_at desc,a.id desc offset page_number*50 limit 50
    ) d);
  elsif section='payments' and (permissions && array['payments','refund','reports']) then
    return (select coalesce(jsonb_agg(to_jsonb(p) order by p.created_at desc),'[]'::jsonb) from (
      select * from zafiro_events.settlements where
        (order_id=(filters->>'order_id')::uuid and exists(select 1 from zafiro_events.orders where id=order_id and event_id=e.id))
        or (reservation_id=(filters->>'reservation_id')::uuid and can_see_reservations)
      order by created_at desc limit 50
    ) p);
  elsif section='report' and e.id is not null and 'reports'=any(permissions) then
    return zafiro_events.report(e);
  elsif section='reservations' and (can_see_reservations or 'view_reservations'=any(permissions)) then
    filter_day := nullif(filters->>'date','')::date;
    return (select coalesce(jsonb_agg(p.result order by p.starts_at desc,p.id desc),'[]'::jsonb) from (
      select r.id,r.starts_at, (case when can_see_reservations then to_jsonb(r)||jsonb_build_object('balance',
        case when r.status in ('cancelled','no_show') then 0 when r.agreed is not null then greatest(r.agreed-r.paid+r.refunded,0) end)
        else jsonb_build_object('id',r.id,'client',r.client,'starts_at',r.starts_at,'ends_at',r.ends_at,
          'status',r.status,'people',r.people,'event_id',r.event_id,'services',r.services) end)
        ||jsonb_build_object('event',ev.title,'number',case when can_see_reservations then o.number end,
          'tables',(select coalesce(jsonb_agg(jsonb_build_object('id',coalesce(pt.id,rt.id),'name',coalesce(pt.name,rt.table_name)) order by coalesce(pt.code,rt.table_name)),'[]'::jsonb)
            from zafiro_events.reservation_tables rt left join public.pos_tables pt on pt.id=rt.table_id
            where rt.reservation_id=r.id and (can_see_reservations or pt.assigned_staff_email=lower(auth.jwt()->>'email')))) as result
      from zafiro_events.reservations r left join zafiro_events.events ev on ev.id=r.event_id
        left join zafiro_events.orders o on o.id=r.order_id
      where (selected_event is null or r.event_id=selected_event) and
        (can_see_reservations or exists(select 1 from zafiro_events.reservation_tables rt join public.pos_tables pt on pt.id=rt.table_id
          where rt.reservation_id=r.id and pt.assigned_staff_email=lower(auth.jwt()->>'email'))) and
        (q='' or strpos(lower(r.client),lower(q))>0)
        and (filter_status is null or r.status=filter_status)
        and (filter_day is null or (r.starts_at>=(filter_day::timestamp at time zone 'America/Bogota')
          and r.starts_at<((filter_day+1)::timestamp at time zone 'America/Bogota')))
      order by r.starts_at desc,r.id desc offset page_number*50 limit 50
    ) p);
  elsif section='tables' and can_see_reservations then
    interval_start := zafiro_events.timestamp_from(filters->>'starts_at');
    interval_end := zafiro_events.timestamp_from(filters->>'ends_at');
    ignored_reservation := (filters->>'reservation_id')::uuid;
    return (select coalesce(jsonb_agg(jsonb_build_object('id',pt.id,'name',pt.name,'code',pt.code,'capacity',pt.capacity) ||
      case when interval_start<interval_end then jsonb_build_object('available',not exists(
        select 1 from zafiro_events.reservation_tables rt join zafiro_events.reservations r on r.id=rt.reservation_id
        where rt.table_id=pt.id and r.id is distinct from ignored_reservation and r.status in ('pending','confirmed','in_progress')
          and r.starts_at<interval_end and r.ends_at>interval_start))
        else '{}'::jsonb end order by pt.code),'[]'::jsonb)
      from public.pos_tables pt where pt.status<>'inactive');
  elsif section='accounts' and can_see_reservations and 'payments'=any(permissions) then
    return (select coalesce(jsonb_agg(jsonb_build_object('id',o.id,'name',pt.name,'opened_at',o.opened_at) order by o.opened_at),'[]'::jsonb)
      from public.pos_orders o join public.pos_sales_sessions s on s.id=o.sales_session_id
        join public.pos_tables pt on pt.id=o.table_id join zafiro_events.reservation_tables rt on rt.table_id=pt.id
      where rt.reservation_id=(filters->>'reservation_id')::uuid and o.closed_at is null and o.financial_status<>'cancelled'
        and s.status='open' and s.business_date=public.pos_sales_business_date());
  elsif section='history' and 'audit'=any(permissions) then
    return (select coalesce(jsonb_agg(p.result order by p.created_at desc,p.id desc),'[]'::jsonb) from (
      select a.id,a.created_at,jsonb_build_object('id',a.id,'created_at',a.created_at,'actor',a.actor_email,
        'event',ev.title,'event_id',a.event_id,'buyer',o.buyer,'number',o.number,'order_id',a.order_id,
        'reservation_id',a.reservation_id,'action',a.action,'requested',a.requested,'result',a.response,
        'before',a.before_state,'after',a.after_state) result
      from zafiro_events.operations a left join zafiro_events.events ev on ev.id=a.event_id left join zafiro_events.orders o on o.id=a.order_id
      where (selected_event is null or selected_event=a.event_id)
        and (q='' or strpos(lower(o.buyer),lower(q))>0 or o.number::text=q or o.id::text=q)
        and (nullif(filters->>'actor','') is null or strpos(a.actor_email,lower(filters->>'actor'))>0)
        and (nullif(filters->>'action','') is null or a.action=filters->>'action')
        and (nullif(filters->>'date','') is null or (a.created_at at time zone 'America/Bogota')::date=(filters->>'date')::date)
      order by a.created_at desc,a.id desc offset page_number*50 limit 50
    ) p);
  elsif section='permissions' and 'manage_permissions'=any(permissions) then
    return jsonb_build_object('staff',(select coalesce(jsonb_agg(jsonb_build_object('email',email,'name',full_name,'active',is_active)
      order by full_name),'[]'::jsonb) from public.staff_profiles),
      'grants',(select coalesce(jsonb_agg(p order by p.email,p.permission),'[]'::jsonb) from zafiro_events.permissions p));
  end if;
  return null;
end;
$$;

commit;
