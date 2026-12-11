begin;

-- Requires the schema installed by 202611300008. Remember the original session
-- for linked legacy entries whose receipt date/user live on their cash movement.
alter table zafiro_events.settlements
  add column detached_session_id uuid,
  drop constraint settlement_cash_session_required,
  add constraint settlement_cash_session_required check (
    (sales_session_id is not null and detached_session_id is null)
    or (sales_session_id is null and direction in ('receipt','refund') and
      (detached_session_id is not null or
        (occurred_at is not null and registered_by is not null
         and (method='cash' or nullif(btrim(reference),'') is not null))))
  );

alter table public.pos_cash_movements drop constraint pos_cash_movement_shape,
  add constraint pos_cash_movement_shape check (
    (kind='expense' and category is not null and event_settlement_id is null)
    or (kind in ('contribution','withdrawal') and category is null and origin='register' and event_settlement_id is null)
    or (kind in ('event_receipt','event_refund') and category is null and event_settlement_id=id
      and event_settlement_id is not null and voided_at is null
      and origin=case when method='cash' and sales_session_id is not null then 'register' else 'business' end)
  );

create or replace function zafiro_events.post_cash(operation_id uuid, purchase_id uuid, booking_id uuid,
  direction text, value bigint, method text, reference text, reported_time text) returns void
language plpgsql set search_path=pg_catalog as $$
declare
  session_id uuid;
  observed_at timestamptz := clock_timestamp();
  payment_at timestamptz;
  operational_day date;
  receipt_reference text := nullif(btrim(reference),'');
  actor text := lower(auth.jwt()->>'email');
begin
  if method is null or method not in ('cash','nequi','bank_transfer','card','other') then
    raise sqlstate 'ZE001' using message='Selecciona un método de pago válido.';
  end if;
  if method='cash' then
    if reported_time is not null then
      raise sqlstate 'ZE001' using message='El efectivo se registra en la jornada actual de Caja.';
    end if;
    perform pg_advisory_xact_lock(9272026,1);
    select s.id into session_id
    from public.pos_sales_sessions s join public.pos_cash_registers c on c.sales_session_id=s.id
    where s.status='open' and c.closed_at is null
      and s.business_date=public.pos_sales_business_date(clock_timestamp())
    for no key update of s nowait;
    payment_at := clock_timestamp();
  else
    payment_at := coalesce(zafiro_events.timestamp_from(reported_time), observed_at);
    if not isfinite(payment_at) or payment_at>observed_at then
      raise sqlstate 'ZE001' using message='La fecha real del movimiento electrónico no puede quedar en el futuro.';
    end if;

    -- A backdated refund must be covered at its effective time and through
    -- later movements. The existing commands also enforce today's balances.
    if direction='refund' and reported_time is not null and exists (
      select 1 from (
        select at_time,sum(delta) over (order by at_time) as balance from (
          select coalesce(s.occurred_at,s.created_at) as at_time,
            case when s.direction='receipt' then s.amount else -s.amount end as delta
          from zafiro_events.settlements s
          where (purchase_id is not null and s.order_id=purchase_id) or (booking_id is not null and s.reservation_id=booking_id)
          union all select payment_at,-value
        ) timeline
      ) balances where at_time>=payment_at and balance<0
    ) then
      raise sqlstate 'ZE001' using message='La fecha del reembolso deja un saldo negativo en los movimientos registrados.';
    end if;

    operational_day := public.pos_sales_business_date(payment_at);
    if operational_day=public.pos_sales_business_date(observed_at) and exists (
      select 1 from public.pos_sales_sessions s join public.pos_cash_registers c on c.sales_session_id=s.id
      where s.status='open' and s.business_date=operational_day and c.closed_at is null
        and payment_at>=greatest(s.opened_at,c.opened_at)
    ) then
      perform pg_advisory_xact_lock(9272026,1);
      -- Recheck after acquiring the lock shared with closing and opening.
      select s.id into session_id from public.pos_sales_sessions s
        join public.pos_cash_registers c on c.sales_session_id=s.id
        where s.status='open' and c.closed_at is null and s.business_date=operational_day
          and operational_day=public.pos_sales_business_date(clock_timestamp())
          and payment_at>=greatest(s.opened_at,c.opened_at)
        for no key update of s nowait;
    end if;
    if session_id is null and receipt_reference is null then
      raise sqlstate 'ZE001' using message='Indica la referencia del comprobante para registrar el movimiento sin jornada.';
    end if;
  end if;

  insert into zafiro_events.settlements(id,order_id,reservation_id,direction,amount,method,reference,
    sales_session_id,occurred_at,registered_by)
    values(operation_id,purchase_id,booking_id,direction,value,method,receipt_reference,session_id,payment_at,actor);

  if session_id is not null then
    insert into public.pos_cash_movements(id,sales_session_id,kind,concept,amount,expense_date,method,origin,created_by,event_settlement_id)
      values(operation_id,session_id,case direction when 'receipt' then 'event_receipt' else 'event_refund' end,
        (case direction when 'receipt' then 'Pago de ' else 'Reembolso de ' end) ||
        (case when purchase_id is null then 'reserva '||booking_id else 'entradas #'||
          (select number from zafiro_events.orders where id=purchase_id) end),
        value,(select business_date from public.pos_sales_sessions where id=session_id),method,
        case when method='cash' then 'register' else 'business' end,actor,operation_id);
  end if;
end;
$$;

create or replace function zafiro_events.protect_settlements() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  -- Only the exact paired movement may follow an already detached settlement.
  if tg_table_name='pos_cash_movements' and tg_op='UPDATE' then
    if old.sales_session_id is not null and new.sales_session_id is null and new.origin='business'
      and (to_jsonb(old)-'sales_session_id'-'origin')=(to_jsonb(new)-'sales_session_id'-'origin')
      and exists(select 1 from zafiro_events.settlements s where s.id=old.event_settlement_id
        and s.id=old.id and s.sales_session_id is null and s.detached_session_id=old.sales_session_id
        and old.kind='event_'||s.direction and s.amount=old.amount and s.method=old.method
        and s.source_cash_movement_id is null) then return new;
    end if;
  end if;
  if tg_op<>'INSERT' then
    if exists(select 1 from zafiro_events.settlements s where
      (s.id=old.id and (s.direction='credit')=(tg_table_name='pos_payments'))
      or (tg_table_name='pos_cash_movements' and s.source_cash_movement_id=old.id)) then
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

create or replace function public.delete_pos_sales_session(
  sales_session_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  actor_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  target_session public.pos_sales_sessions%rowtype;
  deleted_at timestamptz := timezone('utc', now());
begin
  if actor_email = '' then
    raise exception 'No hay una sesion valida para eliminar jornadas.';
  end if;

  if not public.pos_cash_allowed(true) then
    raise exception 'Solo superadmin puede eliminar jornadas POS.';
  end if;

  perform pg_advisory_xact_lock(11302026,1); -- Same lock order as events_command.
  perform pg_advisory_xact_lock(9272026, 1);

  select *
  into target_session
  from public.pos_sales_sessions
  where id = sales_session_id
  for update;

  if not found then
    raise exception 'No se encontro la jornada indicada.';
  end if;

  if target_session.status = 'open' then
    raise exception 'No puedes eliminar una jornada abierta. Cierrala primero.';
  end if;

  insert into public.pos_order_status_logs (
    actor_email,
    actor_role,
    before_data,
    event_type,
    notes
  )
  values (
    actor_email,
    'superadmin',
    jsonb_build_object(
      'deletedAt', deleted_at,
      'salesSession', to_jsonb(target_session)
    ),
    'sales_session_deleted',
    'Jornada eliminada del historial: ' || target_session.session_label
  );

  -- SET NULL on orders/payments would rewrite sales history. Keep the
  -- historical behavior for sessions without a register.
  if exists (select 1 from public.pos_cash_registers r where r.sales_session_id = target_session.id)
    or exists (select 1 from zafiro_events.settlements s where s.sales_session_id=target_session.id) then
    if exists (select 1 from public.pos_orders o where o.sales_session_id = target_session.id)
      or exists (select 1 from public.pos_payments p where p.sales_session_id = target_session.id) then
      raise exception 'La jornada con arqueo tiene cuentas o pagos vinculados.';
    end if;
    delete from public.pos_cash_registers r where r.sales_session_id = target_session.id;
  end if;

  update zafiro_events.settlements s
  set detached_session_id=s.sales_session_id, sales_session_id=null
  from public.pos_cash_movements m
  where s.sales_session_id=target_session.id and m.sales_session_id=target_session.id
    and m.id=s.id and m.event_settlement_id=s.id and m.kind='event_'||s.direction
    and s.direction in ('receipt','refund') and m.amount=s.amount and m.method=s.method
    and s.source_cash_movement_id is null and m.voided_at is null;

  update public.pos_cash_movements m set sales_session_id=null, origin='business'
  from zafiro_events.settlements s
  where s.detached_session_id=target_session.id and s.sales_session_id is null
    and m.sales_session_id=target_session.id and m.event_settlement_id=s.id and m.id=s.id;

  -- Unmatched movements are still rejected by pos_cash_guard; unmatched
  -- settlements and adjustments retain their foreign keys. Any failure rolls back both updates.
  delete from public.pos_sales_sessions
  where id = target_session.id;

  return jsonb_build_object(
    'deletedAt', deleted_at,
    'salesSession', to_jsonb(target_session)
  );
end;
$$;

commit;
