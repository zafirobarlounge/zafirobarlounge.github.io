begin;

create function zafiro_events.order_read(p zafiro_events.orders) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select to_jsonb(p)||jsonb_build_object(
    'balance',case when p.voided then 0 else greatest(p.total-p.paid,0) end,
    'available',case when p.voided or (p.paid<p.total and p.expires_at<=now()) then 0 else p.quantity-p.used-p.returned end,
    'payment_status',case when p.paid=p.total then 'paid' when p.paid>0 then 'partial' else 'pending' end,
    'status',case when p.voided then 'voided' when p.paid<p.total and p.expires_at<=now() then 'expired' else 'active' end,
    'qr_active',exists(select 1 from zafiro_events.tokens where order_id=p.id and revoked_at is null)
  );
$$;

create function zafiro_events.admissions(purchase_id uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at desc,r.id desc),'[]'::jsonb) from (
    select id,delta,created_at,corrects from zafiro_events.redemptions
    where order_id=purchase_id order by created_at desc,id desc limit 12
  ) r;
$$;

create function public.events_access_lookup(selected_event uuid, credential text, by_number boolean default false) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  e zafiro_events.events;
  o zafiro_events.orders;
  tok zafiro_events.tokens;
  reason text;
  result jsonb;
begin
  if selected_event is null or not zafiro_events.allowed('access',selected_event) then
    return jsonb_build_object('ok',false,'message','Tu cuenta no tiene acceso a este evento.');
  end if;
  if not zafiro_events.rate_access() then
    return jsonb_build_object('ok',false,'message','Demasiadas validaciones. Espera un minuto.');
  end if;
  select * into e from zafiro_events.events where id=selected_event;
  if e.id is null then return jsonb_build_object('ok',false,'message','Evento no encontrado.'); end if;
  if by_number and credential ~ '^[1-9][0-9]{0,17}$' then
    select * into o from zafiro_events.orders where number=credential::bigint and event_id=e.id;
  elsif not by_number and credential ~ '^ZAF1\.[0-9a-f]{64}$' then
    select * into o from zafiro_events.orders where event_id=e.id and id=(
      select order_id from zafiro_events.tokens where hash=zafiro_events.hash(credential));
  end if;
  -- The sequential number is a support reference, not a credential or source of proof.
  if by_number and o.id is not null then
    return jsonb_build_object('ok',true,'consultation',jsonb_build_object(
      'number',o.number,'event',e.title,
      'payment_status',case when o.voided then 'voided' when o.paid=o.total then 'paid' when o.paid>0 then 'partial' else 'pending' end));
  end if;
  select * into tok from zafiro_events.tokens where order_id=o.id;
  -- Recheck the digest after reading the current token so a rotation during lookup cannot grant a new proof.
  if o.id is null or (not by_number and tok.hash is distinct from zafiro_events.hash(credential)) then
    result := jsonb_build_object('ok',false,'message','QR o número de compra inválido para este evento.');
  else
    reason := zafiro_events.access_reason(e,o,tok);
    result := jsonb_build_object('ok',reason is null,'message',reason,
      'proof',case when reason is null then zafiro_events.issue_proof(e.id,o.id,tok.version,tok.key_id) end,
      'purchase',jsonb_build_object('id',o.id,'number',o.number,'buyer',o.buyer,'event',e.title,
        'quantity',o.quantity,'used',o.used,'available',o.quantity-o.used-o.returned,
        'payment_status',case when o.paid=o.total then 'paid' when o.paid>0 then 'partial' else 'pending' end,
        'recent',zafiro_events.admissions(o.id)));
  end if;
  if not (result->>'ok')::boolean then
    insert into zafiro_events.operations(id,actor,actor_email,event_id,order_id,action,fingerprint,response)
      values(gen_random_uuid(),auth.uid(),lower(auth.jwt()->>'email'),e.id,o.id,'lookup_denied',
        zafiro_events.hash('lookup_denied'),jsonb_build_object('ok',false,'message',result->>'message'));
  end if;
  return result;
end;
$$;

create function public.events_ticket(selected_event uuid,purchase_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select jsonb_build_object('token',zafiro_events.decrypt(t.ciphertext,zafiro_events.key_material(t.key_id)),'number',o.number,
    'buyer',o.buyer,'quantity',o.quantity,'event',e.title,'starts_at',e.starts_at,'instructions',e.instructions,
    'access_from',e.access_from,'access_until',e.access_until)
  from zafiro_events.orders o join zafiro_events.events e on o.event_id=e.id
    join zafiro_events.tokens t on t.order_id=o.id
  where o.id=purchase_id and o.event_id=selected_event and not o.voided and t.revoked_at is null
    and (o.paid=o.total or o.expires_at>now()) and e.status<>'cancelled' and zafiro_events.allowed('tickets');
$$;

create function zafiro_events.report(e zafiro_events.events) returns jsonb
language sql stable set search_path=pg_catalog as $$
  with totals as (
    select
      coalesce(sum(quantity-returned) filter(where not voided and not courtesy and (paid=total or expires_at>now())),0) as sold,
      coalesce(sum(quantity-returned) filter(where not voided and paid<total and expires_at>now()),0) as pending,
      coalesce(sum(quantity-returned) filter(where not voided and not courtesy and unit_price>0 and paid=total),0) as paid_tickets,
      coalesce(sum(quantity-returned) filter(where not voided and courtesy),0) as courtesies,
      coalesce(sum(used),0) as used,
      coalesce(sum(quantity-returned-used) filter(where not voided and paid=total),0) as unused,
      coalesce(sum(returned),0) as cancelled,
      coalesce(sum(total) filter(where not voided and (paid=total or expires_at>now())),0) as gross,
      coalesce(sum(paid),0) as collected,
      coalesce(sum(total-paid) filter(where not voided and expires_at>now()),0) as balance,
      coalesce(sum(refunded),0) as refunded,
      coalesce(sum(quantity) filter(where not voided and paid<total and expires_at<=now()),0) as expired
    from zafiro_events.orders where event_id=e.id
  ), bookings as (
    select count(*) as confirmed,coalesce(sum(r.people),0) as reserved_people,
      coalesce(sum(greatest(r.people-coalesce(case when not o.voided and (o.paid=o.total or o.expires_at>now())
        then o.quantity-o.returned end,0),0)),0) as reservation_only_seats,
      (select count(distinct rt.table_id) from zafiro_events.reservation_tables rt join zafiro_events.reservations br
        on br.id=rt.reservation_id where br.event_id=e.id and br.status in ('confirmed','in_progress','finished')) as reserved_tables
    from zafiro_events.reservations r left join zafiro_events.orders o on o.id=r.order_id
    where r.event_id=e.id and r.status in ('confirmed','in_progress','finished')
  ), reservation_finance as (
    select coalesce(sum(paid),0) as reservation_collected,coalesce(sum(refunded),0) as reservation_refunded,
      coalesce(sum(applied),0) as reservation_applied,
      coalesce(sum(greatest(agreed-paid+refunded,0)) filter(where status not in ('cancelled','no_show')),0) as reservation_balance
    from zafiro_events.reservations where event_id=e.id
  )
  select to_jsonb(totals)||to_jsonb(bookings)||to_jsonb(reservation_finance)||jsonb_build_object(
    'capacity',e.capacity,'ticket_limit',e.ticket_limit,'net',collected-refunded,
    'first_admissions',(select coalesce(sum(d.delta),0) from zafiro_events.redemptions d join zafiro_events.orders o on o.id=d.order_id
      where o.event_id=e.id and d.delta>0),
    'available_for_sale',greatest(least(e.ticket_limit-a.tickets,e.capacity-a.tickets-a.reserved_extra),0))
  from totals cross join bookings cross join reservation_finance cross join lateral
    jsonb_to_record(zafiro_events.allocation(e.id)) as a(tickets bigint,reserved_extra bigint);
$$;

-- Each section returns only data required by its own permission. Browsing the module does not grant raw table access.
create function public.events_read(section text, selected_event uuid default null, filters jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare
  permissions text[] := public.events_permissions();
  e zafiro_events.events;
  q text := left(coalesce(filters->>'search',''),120);
  page_number integer := greatest(0,least(coalesce((filters->>'page')::integer,0),1000));
  can_see_reservations boolean := 'reservations'=any(permissions);
  can_see_all_events boolean;
begin
  if cardinality(permissions)=0 then return null; end if;
  if selected_event is not null then select * into e from zafiro_events.events where id=selected_event; end if;
  can_see_all_events := permissions && array['manage_events','sales','payments','tickets','rotate_tokens','reservations','reports','audit','manage_permissions','refund','void','correction'];
  if section='events' then
    return (select coalesce(jsonb_agg(case when can_see_all_events then to_jsonb(ev)-'notes' ||
      case when 'manage_events'=any(permissions) then jsonb_build_object('notes',ev.notes) else '{}'::jsonb end
      else jsonb_build_object('id',ev.id,'title',ev.title,'status',ev.status,'starts_at',ev.starts_at,'ends_at',ev.ends_at)
      end order by ev.starts_at desc),'[]'::jsonb)
      from zafiro_events.events ev
      where can_see_all_events or (ev.status<>'draft' and zafiro_events.allowed('access',ev.id)));
  elsif section='types' and e.id is not null and permissions && array['manage_events','sales'] then
    return (select coalesce(jsonb_agg(t order by name),'[]'::jsonb) from zafiro_events.ticket_types t
      where event_id=e.id and ('manage_events'=any(permissions) or (active and (not courtesy or 'courtesy'=any(permissions)))));
  elsif section='orders' and e.id is not null and permissions && array['sales','payments','tickets','rotate_tokens','refund','void','correction'] then
    return (select coalesce(jsonb_agg(zafiro_events.order_read(p) order by p.created_at desc,p.id desc),'[]'::jsonb) from (
      select * from zafiro_events.orders where event_id=e.id and
        (q='' or strpos(lower(buyer),lower(q))>0 or number::text=q)
      order by created_at desc,id desc offset page_number*50 limit 50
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
      order by r.starts_at desc,r.id desc offset page_number*50 limit 50
    ) p);
  elsif section='tables' and can_see_reservations then
    return (select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'code',code,'capacity',capacity) order by code),'[]'::jsonb)
      from public.pos_tables where status<>'inactive');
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

revoke all on function public.events_access_lookup(uuid,text,boolean),public.events_ticket(uuid,uuid),
  public.events_read(text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.events_access_lookup(uuid,text,boolean),public.events_ticket(uuid,uuid),
  public.events_read(text,uuid,jsonb) to authenticated;
revoke all on all functions in schema zafiro_events from public,anon,authenticated;
do $acl$
begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='service_role') then
    execute 'revoke all on function public.events_permissions(),public.events_command(uuid,jsonb),public.events_operation(uuid),
      public.events_access_lookup(uuid,text,boolean),public.events_ticket(uuid,uuid),public.events_read(text,uuid,jsonb) from service_role';
  end if;
end
$acl$;
notify pgrst,'reload schema';
commit;
