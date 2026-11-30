begin;

alter table public.pos_cash_movements
  add column event_settlement_id uuid unique references zafiro_events.settlements(id),
  drop constraint pos_cash_movements_kind_check,
  drop constraint pos_cash_movements_check,
  add constraint pos_cash_movements_kind_check check (
    kind in ('expense','contribution','withdrawal','event_receipt','event_refund')
  ),
  add constraint pos_cash_movement_shape check (
    (kind='expense' and category is not null and event_settlement_id is null)
    or (kind in ('contribution','withdrawal') and category is null and origin='register' and event_settlement_id is null)
    or (kind in ('event_receipt','event_refund') and category is null and event_settlement_id=id
      and event_settlement_id is not null and sales_session_id is not null and voided_at is null
      and origin=case when method='cash' then 'register' else 'business' end)
  );

alter table public.pos_payments add column reservation_credit_id uuid unique references zafiro_events.settlements(id),
  add constraint pos_reservation_credit_shape check (reservation_credit_id is null or
    (reservation_credit_id=id and method='other' and status='confirmed'));

create function zafiro_events.protect_reserved_table() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='UPDATE' then
    if new.status<>'inactive' or old.status='inactive' then return new; end if;
  end if;
  if exists(select 1 from zafiro_events.reservation_tables rt join zafiro_events.reservations r on r.id=rt.reservation_id
    where rt.table_id=old.id and r.status in ('pending','confirmed','in_progress') and r.ends_at>clock_timestamp()) then
    raise exception 'La mesa tiene una reserva activa. Traslada o libera la mesa desde Eventos y Reservas.';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
create trigger protect_event_reserved_table before delete or update of status on public.pos_tables
  for each row execute function zafiro_events.protect_reserved_table();

create function zafiro_events.protect_settlements() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op<>'INSERT' then
    if exists(select 1 from zafiro_events.settlements s where s.id=old.id
      and (s.direction='credit')=(tg_table_name='pos_payments')) then
      raise exception 'Este movimiento se corrige desde Eventos y Reservas.';
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  if tg_table_name='pos_payments' then
    if new.reservation_credit_id is not null and not exists (
      select 1 from zafiro_events.settlements s
      where s.id=new.reservation_credit_id and s.direction='credit' and s.pos_order_id=new.order_id
        and s.sales_session_id=new.sales_session_id and s.amount=new.amount_applied
    ) then
      raise exception 'El pago no corresponde a un anticipo de reserva aplicado.';
    end if;
  end if;
  return new;
end;
$$;
create trigger protect_event_cash before update or delete on public.pos_cash_movements
  for each row execute function zafiro_events.protect_settlements();
create trigger protect_reservation_credit before insert or update or delete on public.pos_payments
  for each row execute function zafiro_events.protect_settlements();

create function zafiro_events.guard_pos_credit_balance() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare account_id uuid;
  bill numeric;
  paid numeric;
begin
  -- The existing POS guards have already acquired the same cash advisory lock.
  for account_id in select distinct a from unnest(array[
    case when tg_op<>'INSERT' then old.order_id end,
    case when tg_op<>'DELETE' then new.order_id end
  ]) a where a is not null loop
    if exists(select 1 from zafiro_events.settlements where pos_order_id=account_id) then
      select coalesce(sum(total_price),0) into bill from public.pos_order_items where order_id=account_id
        and operational_status<>'cancelled' and financial_status<>'cancelled';
      select coalesce(sum(amount_applied),0) into paid from public.pos_payments where order_id=account_id and status in ('pending','confirmed');
      if paid>bill then
        raise exception 'La cuenta tiene un anticipo de reserva. El cambio supera el saldo disponible.';
      end if;
    end if;
  end loop;
  return null;
end;
$$;
create trigger guard_pos_credit_balance after insert or update or delete on public.pos_payments
  for each row execute function zafiro_events.guard_pos_credit_balance();
create trigger guard_pos_credit_balance after update or delete on public.pos_order_items
  for each row execute function zafiro_events.guard_pos_credit_balance();

create or replace function public.pos_cash_components(sid uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select jsonb_build_object(
    'opening', (select opening_amount from public.pos_cash_registers where sales_session_id=sid),
    'cash', coalesce((select sum(amount_applied) from public.pos_payments where sales_session_id=sid and method='cash' and status='confirmed'),0)
      + coalesce(sum(case kind when 'event_receipt' then m.amount when 'event_refund' then -m.amount else 0 end)
        filter(where origin='register'),0),
    'contributions', coalesce(sum(m.amount) filter(where kind='contribution'),0),
    'withdrawals', coalesce(sum(m.amount) filter(where kind='withdrawal'),0),
    'expenses', coalesce(sum(m.amount) filter(where kind='expense' and origin='register'),0),
    'event_ticket_receipts', coalesce(sum(m.amount) filter(where m.kind='event_receipt' and x.order_id is not null),0),
    'event_ticket_refunds', coalesce(sum(m.amount) filter(where m.kind='event_refund' and x.order_id is not null),0),
    'reservation_receipts', coalesce(sum(m.amount) filter(where m.kind='event_receipt' and x.reservation_id is not null),0),
    'reservation_refunds', coalesce(sum(m.amount) filter(where m.kind='event_refund' and x.reservation_id is not null),0),
    'reservation_credits', coalesce((select sum(amount) from zafiro_events.settlements where sales_session_id=sid and direction='credit'),0)
  ) from public.pos_cash_movements m left join zafiro_events.settlements x on x.id=m.event_settlement_id
  where m.sales_session_id=sid and m.voided_at is null;
$$;

-- Keep the existing POS calculation of account balances (which includes advance credits).
-- The cash report removes those credits only from money collected on the day.
alter function public.pos_cash_sales_summary(uuid) set schema zafiro_events;
alter function zafiro_events.pos_cash_sales_summary(uuid) set search_path=pg_catalog;
create function public.pos_cash_sales_summary(target_sales_session_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  base jsonb := zafiro_events.pos_cash_sales_summary(target_sales_session_id);
  credit numeric;
  credit_count integer;
  methods jsonb;
begin
  select coalesce(sum(x.amount),0),count(*) into credit,credit_count from zafiro_events.settlements x
    join public.pos_payments p on p.id=x.id and p.sales_session_id=x.sales_session_id
    join public.pos_orders o on o.id=p.order_id and o.sales_session_id=p.sales_session_id
    where x.sales_session_id=target_sales_session_id and x.direction='credit';
  if credit_count=0 then return base; end if;
  select coalesce(jsonb_agg(item),'[]'::jsonb) into methods from (
    select case when m->>'method'='other' then m||jsonb_build_object('totalAmount',(m->>'totalAmount')::numeric-credit,
      'paymentCount',(m->>'paymentCount')::integer-credit_count) else m end as item
    from jsonb_array_elements(base->'paymentMethods') m
  ) reduced where (item->>'paymentCount')::integer>0;
  return base||jsonb_build_object('totalCollected',(base->>'totalCollected')::numeric-credit,
    'confirmedPayments',(base->>'confirmedPayments')::integer-credit_count,'paymentMethods',methods);
end;
$$;
revoke all on function public.pos_cash_sales_summary(uuid) from public,anon,authenticated;

create or replace function public.rebuild_pos_sales_session_summary(target_sales_session_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare updated_summary jsonb;
begin
  if not public.pos_cash_allowed(true) then raise exception 'Solo superadmin puede recalcular jornadas POS.'; end if;
  perform pg_advisory_xact_lock(9272026,1);
  updated_summary := public.pos_cash_sales_summary(target_sales_session_id);
  update public.pos_sales_sessions set summary=updated_summary where id=target_sales_session_id;
  return updated_summary;
end;
$$;

create function zafiro_events.cash_session() returns uuid
language plpgsql set search_path=pg_catalog as $$
declare session_id uuid;
begin
  perform pg_advisory_xact_lock(9272026,1);
  select s.id into session_id from public.pos_sales_sessions s
    join public.pos_cash_registers c on c.sales_session_id=s.id
    where s.status='open' and c.closed_at is null and s.business_date=public.pos_sales_business_date(clock_timestamp())
    for no key update of s nowait;
  if session_id is null then
    raise sqlstate 'ZE001' using message='Abre la jornada operativa actual y registra la base inicial en Caja.';
  end if;
  return session_id;
end;
$$;

create function zafiro_events.post_cash(operation_id uuid, purchase_id uuid, booking_id uuid,
  direction text, value bigint, method text, reference text) returns void
language plpgsql set search_path=pg_catalog as $$
declare session_id uuid := zafiro_events.cash_session();
begin
  insert into zafiro_events.settlements(id,order_id,reservation_id,direction,amount,method,reference,sales_session_id)
    values(operation_id,purchase_id,booking_id,direction,value,method,reference,session_id);
  insert into public.pos_cash_movements(id,sales_session_id,kind,concept,amount,expense_date,method,origin,created_by,event_settlement_id)
    values(operation_id,session_id,case direction when 'receipt' then 'event_receipt' else 'event_refund' end,
      (case direction when 'receipt' then 'Pago de ' else 'Reembolso de ' end) ||
      (case when purchase_id is null then 'reserva '||booking_id else 'entradas #'||
        (select number from zafiro_events.orders where id=purchase_id) end),
      value,(select business_date from public.pos_sales_sessions where id=session_id),method,
      case when method='cash' then 'register' else 'business' end,lower(auth.jwt()->>'email'),operation_id);
end;
$$;

create function zafiro_events.apply_advance(operation_id uuid, booking_id uuid, account_id uuid, value bigint) returns void
language plpgsql set search_path=pg_catalog as $$
declare session_id uuid := zafiro_events.cash_session();
  account public.pos_orders;
  outstanding numeric;
  fully_paid boolean;
  served boolean;
begin
  select * into account from public.pos_orders where id=account_id for no key update nowait;
  if account.id is null or account.sales_session_id is distinct from session_id or account.closed_at is not null
    or account.financial_status='cancelled' or not exists (
      select 1 from zafiro_events.reservation_tables r where r.reservation_id=booking_id and r.table_id=account.table_id
    ) then
    raise sqlstate 'ZE001' using message='Selecciona una cuenta abierta de una mesa asignada a esta reserva.';
  end if;
  -- A POS client can lock rows before its write trigger takes the cash lock.
  -- Fail fast instead of waiting on those row locks while holding the cash lock.
  perform id from public.pos_order_items where order_id=account_id order by id for no key update nowait;
  perform id from public.pos_tables where id=account.table_id for no key update nowait;
  select coalesce(sum(total_price),0) into outstanding from public.pos_order_items
    where order_id=account_id and operational_status<>'cancelled' and financial_status<>'cancelled';
  outstanding := outstanding - coalesce((select sum(amount_applied) from public.pos_payments
    where order_id=account_id and status in ('pending','confirmed')),0);
  if value>outstanding or value<=0 then
    raise sqlstate 'ZE001' using message='El anticipo aplicado debe ser positivo y no superar el saldo de la cuenta.';
  end if;
  insert into zafiro_events.settlements(id,reservation_id,pos_order_id,direction,amount,method,sales_session_id)
    values(operation_id,booking_id,account_id,'credit',value,'other',session_id);
  insert into public.pos_payments(id,order_id,sales_session_id,method,status,allocation_mode,amount_applied,
    reference,notes,created_by_email,confirmed_at,confirmed_by_email,reservation_credit_id)
    values(operation_id,account_id,session_id,'other','confirmed','amount',value,
      'Anticipo de reserva', 'Crédito aplicado. El recaudo se registró al recibir el anticipo.',
      lower(auth.jwt()->>'email'),now(),lower(auth.jwt()->>'email'),operation_id);
  fully_paid := outstanding=value and not exists (
    select 1 from public.pos_payments where order_id=account_id and status='pending'
  );
  served := fully_paid and not exists(select 1 from public.pos_order_items where order_id=account_id
    and operational_status not in ('delivered','cancelled'));
  if fully_paid then
    update public.pos_order_items set financial_status='paid_total',updated_by_email=lower(auth.jwt()->>'email')
      where order_id=account_id and operational_status<>'cancelled' and financial_status<>'cancelled';
  end if;
  update public.pos_orders set financial_status=case when fully_paid then 'paid_total' else 'partially_paid' end,
    closed_at=case when served then clock_timestamp() end where id=account_id;
  if served then
    update public.pos_tables set active_order_id=null,assigned_staff_email=null,status='available'
      where id=account.table_id and active_order_id=account_id;
  end if;
end;
$$;

commit;
