begin;

-- A settlement is the financial record. Only activity assigned to an open
-- operational session gets a cash movement. Historical rows remain unchanged.
alter table zafiro_events.settlements
  alter column sales_session_id drop not null,
  add column occurred_at timestamptz,
  add column registered_by text,
  add column source_cash_movement_id uuid unique references public.pos_cash_movements(id) on delete restrict,
  add column reconciled_at timestamptz,
  add column reconciled_by text,
  add column reconciliation_reference text,
  add constraint settlement_cash_session_required check (
    sales_session_id is not null or (method in ('nequi','bank_transfer','card','other')
      and direction in ('receipt','refund') and occurred_at is not null and registered_by is not null
      and nullif(btrim(reference),'') is not null)
  ),
  add constraint settlement_existing_cash_source check (
    source_cash_movement_id is null or (direction='receipt' and method='cash' and sales_session_id is not null
      and occurred_at is not null and registered_by is not null)
  ),
  add constraint settlement_reconciliation_shape check (
    num_nonnulls(reconciled_at,reconciled_by,reconciliation_reference)=0
    or (num_nonnulls(reconciled_at,reconciled_by,reconciliation_reference)=3
      and method<>'cash' and direction in ('receipt','refund') and length(btrim(reconciliation_reference)) between 1 and 160)
  );

create index event_settlements_financial_date on zafiro_events.settlements ((coalesce(occurred_at,created_at)))
  where direction in ('receipt','refund');

-- Only this helper decides whether a financial operation belongs to a session.
-- The existing required cash session helper also continues to protect the POS.
create function zafiro_events.post_cash(operation_id uuid, purchase_id uuid, booking_id uuid,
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
    session_id := zafiro_events.cash_session();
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

-- A verified historical Caja contribution already increased cash. Attribute it
-- once without writing a new movement or amending its operational session.
create function zafiro_events.link_cash_receipt(operation_id uuid, purchase_id uuid, booking_id uuid,
  source_id uuid, value bigint) returns void
language plpgsql set search_path=pg_catalog as $$
declare movement public.pos_cash_movements;
begin
  perform zafiro_events.require('manage_permissions');
  perform pg_advisory_xact_lock(9272026,1);
  select * into movement from public.pos_cash_movements m where m.id=source_id for no key update nowait;
  if movement.id is null or movement.kind<>'contribution' or movement.method<>'cash' or movement.origin<>'register'
    or movement.sales_session_id is null or movement.voided_at is not null or movement.amount<>value then
    raise sqlstate 'ZE001' using message='Selecciona un aporte de efectivo vigente con el mismo importe.';
  end if;
  if exists(select 1 from zafiro_events.settlements s where s.source_cash_movement_id=source_id) then
    raise sqlstate 'ZE001' using message='Este aporte ya está vinculado a un pago de Eventos o Reservas.';
  end if;
  insert into zafiro_events.settlements(id,order_id,reservation_id,direction,amount,method,reference,sales_session_id,
    occurred_at,registered_by,source_cash_movement_id)
    values(operation_id,purchase_id,booking_id,'receipt',value,'cash',movement.id::text,movement.sales_session_id,
      movement.created_at,lower(auth.jwt()->>'email'),movement.id);
end;
$$;

create or replace function zafiro_events.protect_settlements() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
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

revoke all on function zafiro_events.post_cash(uuid,uuid,uuid,text,bigint,text,text,text),
  zafiro_events.link_cash_receipt(uuid,uuid,uuid,uuid,bigint) from public,anon,authenticated;

create or replace function public.events_command(request_id uuid, payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  actor_id uuid := auth.uid();
  actor_email text := lower(auth.jwt()->>'email');
  cmd text := case when payload->>'action'='record_dated_payment' then payload->>'payment_action' else payload->>'action' end;
  settlement zafiro_events.settlements;
  bank_reference text;
  fingerprint bytea;
  prior zafiro_events.operations;
  e zafiro_events.events;
  t zafiro_events.ticket_types;
  o zafiro_events.orders;
  tok zafiro_events.tokens;
  r zafiro_events.reservations;
  original zafiro_events.redemptions;
  previous jsonb;
  current_state jsonb;
  result jsonb;
  evidence text;
  deadline bigint;
  scan_id uuid;
  next_status text;
  initial_tariff jsonb := nullif(payload->'initial_tariff','null'::jsonb);
  source_event uuid;
  tariff_payload jsonb;
  duplicated_tariffs jsonb := '[]'::jsonb;
  reason text;
  qty integer;
  amount bigint;
  discount bigint;
  unit_price bigint;
  pay_method text := payload->>'method';
  tables uuid[];
  start_time timestamptz;
  end_time timestamptz;
  granted boolean;
  target_email text;
  wanted text;
begin
  if actor_id is null or actor_email is null or request_id is null
    or payload is null or jsonb_typeof(payload)<>'object' or octet_length(payload::text)>24000
    or not exists(select 1 from unnest(public.events_permissions()) as permission) then
    return jsonb_build_object('ok',false,'message','Sesión o solicitud inválida.');
  end if;
  if cmd is null or cmd not in ('event_save','event_create','event_duplicate','event_status','type_save','sale','payment','rotate','revoke',
      'redeem','void','refund','correct','reservation_save','reservation_create','reservation_status','reservation_payment',
      'reservation_refund','reservation_credit','payment_link','reservation_payment_link','settlement_reconcile','permission')
    or (payload->>'action'='record_dated_payment' and
      (cmd not in ('sale','payment','void','refund','reservation_create','reservation_payment','reservation_refund')
      or nullif(payload->>'occurred_at','') is null)) then
    return jsonb_build_object('ok',false,'message','Operación desconocida.');
  end if;
  fingerprint := zafiro_events.hash(payload::text);
  -- All module writes take this venue-wide lock, then event/order/booking rows, then the existing cash lock.
  -- Read-only scans never take the venue lock and never consume tickets.
  perform pg_advisory_xact_lock(11302026,1);
  select * into prior from zafiro_events.operations where id=request_id;
  if prior.id is not null then
    if prior.actor=actor_id and prior.fingerprint=fingerprint then return prior.response; end if;
    return jsonb_build_object('ok',false,'message','El identificador ya se usó con otra solicitud.');
  end if;

  if cmd='redeem' and not zafiro_events.rate_access() then
    return jsonb_build_object('ok',false,'message','Demasiadas validaciones. Espera un minuto.');
  end if;

  begin
    perform zafiro_events.require(case
      when cmd in ('event_save','event_create','event_duplicate','event_status','type_save') then 'manage_events'
      when cmd='sale' then 'sales'
      when cmd in ('payment','payment_link','reservation_payment','reservation_payment_link','reservation_credit','settlement_reconcile') then 'payments'
      when cmd in ('rotate','revoke') then 'rotate_tokens'
      when cmd='redeem' then 'access'
      when cmd='void' then 'void'
      when cmd in ('refund','reservation_refund') then 'refund'
      when cmd='correct' then 'correction'
      when cmd='permission' then 'manage_permissions'
      else 'reservations'
    end,case when cmd='redeem' then (payload->>'event_id')::uuid end);
    if cmd in ('reservation_payment','reservation_payment_link','reservation_refund','reservation_credit') then
      perform zafiro_events.require('reservations');
    end if;
    if cmd not in ('reservation_status','reservation_payment','reservation_payment_link','reservation_refund','reservation_credit') and payload->>'event_id' is not null then
      select * into e from zafiro_events.events where id=(payload->>'event_id')::uuid for update;
      if e.id is null then raise sqlstate 'ZE001' using message='Evento no encontrado.'; end if;
    end if;
    if cmd in ('payment','payment_link','rotate','revoke','void','refund','redeem','correct','settlement_reconcile') and payload->>'order_id' is not null then
      select * into o from zafiro_events.orders where id=(payload->>'order_id')::uuid and event_id=e.id for update;
      if o.id is null then raise sqlstate 'ZE001' using message='Compra no encontrada para este evento.'; end if;
    end if;
    if cmd in ('reservation_save','reservation_create','reservation_status','reservation_payment','reservation_payment_link','reservation_refund','reservation_credit','settlement_reconcile')
      and payload->>'reservation_id' is not null then
      select * into r from zafiro_events.reservations where id=(payload->>'reservation_id')::uuid for update;
      if r.id is null then raise sqlstate 'ZE001' using message='Reserva no encontrada.'; end if;
    end if;
    if cmd in ('sale','redeem','refund','correct') then
      if coalesce(payload->>'quantity','') !~ '^[1-9][0-9]{0,5}$' then
        raise sqlstate 'ZE001' using message='Indica una cantidad entera positiva.';
      end if;
      qty := (payload->>'quantity')::integer;
    end if;
    if cmd in ('sale','payment','payment_link','void','refund','reservation_create','reservation_payment','reservation_payment_link','reservation_refund','reservation_credit') then
      if coalesce(payload->>'amount','0') !~ '^(0|[1-9][0-9]{0,11})$' then
        raise sqlstate 'ZE001' using message='Indica un importe válido en pesos enteros.';
      end if;
      amount := coalesce((payload->>'amount')::bigint,0);
    end if;
    if cmd in ('void','refund','correct','revoke','rotate','reservation_refund','payment_link','reservation_payment_link') then
      reason := nullif(btrim(payload->>'reason'),'');
      if reason is null or length(reason)>500 then raise sqlstate 'ZE001' using message='Indica el motivo (máximo 500 caracteres).'; end if;
    end if;

    if cmd in ('event_save','event_create','event_duplicate') then
      if cmd in ('event_create','event_duplicate') and e.id is not null then
        raise sqlstate 'ZE001' using message='Usa el editor para modificar un evento existente.';
      end if;
      if e.id is not null and (e.status in ('finished','cancelled') or e.version is distinct from (payload->>'version')::uuid) then
        raise sqlstate 'ZE001' using message='El evento está cerrado o fue modificado. Actualiza antes de editar.';
      end if;
      if cmd='event_duplicate' then
        source_event := (payload->>'source_event_id')::uuid;
        if not exists(select 1 from zafiro_events.events where id=source_event)
          or jsonb_typeof(payload->'tariffs') is distinct from 'array' then
          raise sqlstate 'ZE001' using message='Selecciona el evento original y revisa las tarifas de la copia.';
        end if;
      end if;
      if e.id is not null then previous := to_jsonb(e); end if;
      insert into zafiro_events.events(id,title,description,image_url,starts_at,ends_at,access_from,access_until,
        sales_from,sales_until,capacity,ticket_limit,hold_minutes,modality,notes,instructions)
      values(coalesce(e.id,gen_random_uuid()),btrim(payload->>'title'),coalesce(payload->>'description',''),
        nullif(btrim(payload->>'image_url'),''),zafiro_events.timestamp_from(payload->>'starts_at'),
        zafiro_events.timestamp_from(payload->>'ends_at'),zafiro_events.timestamp_from(payload->>'access_from'),
        zafiro_events.timestamp_from(payload->>'access_until'),zafiro_events.timestamp_from(payload->>'sales_from'),
        zafiro_events.timestamp_from(payload->>'sales_until'),
        (payload->>'capacity')::integer,(payload->>'ticket_limit')::integer,(payload->>'hold_minutes')::integer,
        payload->>'modality',coalesce(payload->>'notes',''),coalesce(payload->>'instructions',''))
      on conflict(id) do update set title=excluded.title,description=excluded.description,image_url=excluded.image_url,
        starts_at=excluded.starts_at,ends_at=excluded.ends_at,access_from=excluded.access_from,access_until=excluded.access_until,
        sales_from=excluded.sales_from,sales_until=excluded.sales_until,capacity=excluded.capacity,ticket_limit=excluded.ticket_limit,
        hold_minutes=excluded.hold_minutes,modality=excluded.modality,notes=excluded.notes,instructions=excluded.instructions,
        version=excluded.version returning * into e;
      if exists(select 1 from zafiro_events.reservations where event_id=e.id and status in ('pending','confirmed','in_progress')
        and (starts_at<e.access_from or ends_at>e.ends_at)) then
        raise sqlstate 'ZE001' using message='La nueva ventana deja por fuera reservas activas.';
      end if;
      perform zafiro_events.check_capacity(e);
      current_state := to_jsonb(e);
      if cmd='event_create' then
        if initial_tariff is null then
          if e.modality<>'reservation' and e.ticket_limit>0 then
            raise sqlstate 'ZE001' using message='Configura la tarifa inicial del evento.';
          end if;
        else
          if jsonb_typeof(initial_tariff)<>'object' then
            raise sqlstate 'ZE001' using message='Configura la tarifa inicial del evento.';
          end if;
          t := zafiro_events.save_ticket_type(e.id,null,initial_tariff || '{"active":true}'::jsonb);
          if (e.modality='free' and t.price<>0)
            or (e.modality in ('paid','private') and not t.courtesy and (t.price=0 or t.presale_price=0)) then
            raise sqlstate 'ZE001' using message='El precio de la tarifa inicial debe corresponder a la modalidad del evento.';
          end if;
          current_state := current_state || jsonb_build_object('initial_tariff',to_jsonb(t));
        end if;
      elsif cmd='event_duplicate' then
        for tariff_payload in select value from jsonb_array_elements(payload->'tariffs') loop
          if jsonb_typeof(tariff_payload)<>'object' then
            raise sqlstate 'ZE001' using message='Revisa las tarifas de la copia.';
          end if;
          t := zafiro_events.save_ticket_type(e.id,null,tariff_payload);
          duplicated_tariffs := duplicated_tariffs || jsonb_build_array(to_jsonb(t));
        end loop;
        current_state := current_state || jsonb_build_object('source_event_id',source_event,'tariffs',duplicated_tariffs);
      end if;
    elsif cmd='event_status' then
      next_status := payload->>'status';
      if e.id is null or e.version is distinct from (payload->>'version')::uuid or not coalesce(
        (e.status='draft' and next_status in ('published','cancelled')) or
        (e.status='published' and next_status in ('sales_open','in_progress','cancelled')) or
        (e.status='sales_open' and next_status in ('sales_closed','in_progress','cancelled')) or
        (e.status='sales_closed' and next_status in ('sales_open','in_progress','finished','cancelled')) or
        (e.status='in_progress' and next_status in ('finished','cancelled')),false) then
        raise sqlstate 'ZE001' using message='La transición del evento no está disponible. Actualiza su estado.';
      end if;
      if (next_status='in_progress' and (clock_timestamp()<e.access_from or clock_timestamp()>=e.ends_at))
        or (next_status='sales_open' and clock_timestamp()>=e.sales_until) then
        raise sqlstate 'ZE001' using message='La fecha actual queda fuera del horario de esa transición.';
      end if;
      previous := jsonb_build_object('status',e.status);
      update zafiro_events.events set status=next_status,version=gen_random_uuid() where id=e.id returning * into e;
      current_state := jsonb_build_object('status',e.status);
    elsif cmd='type_save' then
      if e.id is null or e.status in ('finished','cancelled') then
        raise sqlstate 'ZE001' using message='Selecciona un evento que permita editar tarifas.';
      end if;
      if payload->>'type_id' is not null then
        select * into t from zafiro_events.ticket_types where id=(payload->>'type_id')::uuid and event_id=e.id;
        if t.id is null then raise sqlstate 'ZE001' using message='La tarifa no pertenece a este evento.'; end if;
        previous := to_jsonb(t);
      end if;
      t := zafiro_events.save_ticket_type(e.id,t.id,payload);
      current_state := to_jsonb(t);
    elsif cmd='sale' then
      if e.id is null or e.status<>'sales_open' or clock_timestamp()<e.sales_from or clock_timestamp()>=e.sales_until then
        raise sqlstate 'ZE001' using message='El evento está fuera del horario de ventas.';
      end if;
      select * into t from zafiro_events.ticket_types where id=(payload->>'type_id')::uuid and event_id=e.id and active;
      if t.id is null then raise sqlstate 'ZE001' using message='Selecciona una tarifa vigente.'; end if;
      if t.courtesy then perform zafiro_events.require('courtesy'); end if;
      unit_price := case when clock_timestamp()<t.presale_until then t.presale_price else t.price end;
      if unit_price is distinct from (payload->>'unit_price')::bigint then
        raise sqlstate 'ZE001' using message='La tarifa cambió. Actualiza y verifica el precio.';
      end if;
      discount := coalesce((payload->>'discount')::bigint,0);
      if discount<>0 then perform zafiro_events.require('discount'); end if;
      if discount>0 and discount=qty*unit_price then perform zafiro_events.require('courtesy'); end if;
      if qty*unit_price>999999999999
        or (unit_price>0 and e.modality='free')
        or (unit_price=0 and not t.courtesy and e.modality not in ('free','reservation','mixed')) then
        raise sqlstate 'ZE001' using message='La modalidad o el total no permiten usar esa tarifa.';
      end if;
      if amount>0 then perform zafiro_events.require('payments'); end if;
      insert into zafiro_events.orders(event_id,type_id,buyer,phone,channel,notes,type_name,courtesy,quantity,
        unit_price,discount,paid,expires_at,payment_method)
        values(e.id,t.id,btrim(payload->>'buyer'),nullif(btrim(payload->>'phone'),''),
          coalesce(payload->>'channel','onsite'),coalesce(payload->>'notes',''),t.name,
          t.courtesy or (unit_price>0 and discount=qty*unit_price),qty,unit_price,discount,amount,
          clock_timestamp()+make_interval(mins=>e.hold_minutes),pay_method) returning * into o;
      perform zafiro_events.check_capacity(e);
      if amount>0 then
        perform zafiro_events.post_cash(request_id,o.id,null,'receipt',amount,pay_method,payload->>'reference',nullif(payload->>'occurred_at',''));
      end if;
      perform zafiro_events.new_token(o.id);
      current_state := zafiro_events.order_state(o)||jsonb_build_object('qr_issued',true,'courtesy',o.courtesy,'number',o.number);
    elsif cmd in ('payment','payment_link','rotate','revoke','void','refund','redeem','correct') then
      if o.id is null or o.voided then raise sqlstate 'ZE001' using message='La compra está anulada o no existe.'; end if;
      select * into tok from zafiro_events.tokens where order_id=o.id for update;
      if cmd='redeem' then
        evidence := payload->>'proof';
        if tok.order_id is null or coalesce(evidence,'') !~
          '^[0-9]{10}[.][0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}[.][0-9a-f]{64}$' then
          raise sqlstate 'ZE001' using message='Escanea un QR vigente para autorizar el ingreso.';
        end if;
        deadline := split_part(evidence,'.',1)::bigint;
        scan_id := split_part(evidence,'.',2)::uuid;
        if extract(epoch from clock_timestamp())>=deadline or
          zafiro_events.hash(split_part(evidence,'.',3)) is distinct from
            zafiro_events.hash(zafiro_events.proof_signature(e.id,o.id,tok.version,tok.key_id,deadline,scan_id)) then
          raise sqlstate 'ZE001' using message='La validación venció o el QR cambió. Vuelve a escanear la entrada.';
        end if;
        reason := zafiro_events.access_reason(e,o,tok);
        if reason is not null then raise sqlstate 'ZE001' using message=reason; end if;
        if qty>o.quantity-o.used-o.returned then raise sqlstate 'ZE001' using message='La cantidad supera las entradas disponibles.'; end if;
        previous := jsonb_build_object('used',o.used);
        insert into zafiro_events.redemptions(id,order_id,delta,validation_id)
          values(request_id,o.id,qty,scan_id) on conflict (validation_id) do nothing;
        if not found then
          raise sqlstate 'ZE001' using message='Este escaneo ya se usó. Vuelve a escanear el QR para otro ingreso.';
        end if;
        update zafiro_events.orders set used=used+qty where id=o.id returning * into o;
        current_state := jsonb_build_object('used',o.used,'available',o.quantity-o.used-o.returned,'authorized',qty);
      elsif cmd='correct' then
        select * into original from zafiro_events.redemptions where id=(payload->>'redemption_id')::uuid and order_id=o.id and delta>0;
        if original.id is null or qty>o.used or qty>original.delta+coalesce((
          select sum(delta) from zafiro_events.redemptions where corrects=original.id),0) then
          raise sqlstate 'ZE001' using message='La corrección supera el ingreso original disponible para corregir.';
        end if;
        previous := jsonb_build_object('used',o.used);
        insert into zafiro_events.redemptions(id,order_id,delta,corrects,reason) values(request_id,o.id,-qty,original.id,reason);
        update zafiro_events.orders set used=used-qty where id=o.id returning * into o;
        current_state := jsonb_build_object('used',o.used,'corrects',original.id,'delta',-qty);
      elsif cmd in ('rotate','revoke') then
        previous := jsonb_build_object('qr_version',tok.version,'revoked',tok.revoked_at is not null);
        if cmd='rotate' then
          perform zafiro_events.new_token(o.id);
        else
          update zafiro_events.tokens set revoked_at=coalesce(revoked_at,clock_timestamp()) where order_id=o.id;
        end if;
        select jsonb_build_object('qr_version',version,'revoked',revoked_at is not null) into current_state
          from zafiro_events.tokens where order_id=o.id;
      else
        previous := zafiro_events.order_state(o);
        if cmd in ('payment','payment_link') then
          if e.status in ('finished','cancelled') or clock_timestamp()>=o.expires_at or amount<=0 or amount>o.total-o.paid then
            raise sqlstate 'ZE001' using message='Compra expirada, evento cerrado o importe por fuera del saldo pendiente.';
          end if;
          if cmd='payment_link' then
            perform zafiro_events.link_cash_receipt(request_id,o.id,null,(payload->>'source_cash_movement_id')::uuid,amount);
          else
            perform zafiro_events.post_cash(request_id,o.id,null,'receipt',amount,pay_method,payload->>'reference',nullif(payload->>'occurred_at',''));
          end if;
          update zafiro_events.orders set paid=paid+amount,payment_method=case when cmd='payment_link' then 'cash' else pay_method end
            where id=o.id returning * into o;
        elsif cmd='void' then
          if o.used<>0 then raise sqlstate 'ZE001' using message='La compra tiene ingresos. Usa una corrección compensatoria si hubo un error.'; end if;
          amount := o.paid-o.refunded;
          if amount>0 then
            perform zafiro_events.require('refund');
            perform zafiro_events.post_cash(request_id,o.id,null,'refund',amount,pay_method,payload->>'reference',nullif(payload->>'occurred_at',''));
          end if;
          update zafiro_events.orders set voided=true,returned=quantity,refunded=paid where id=o.id returning * into o;
          update zafiro_events.tokens set revoked_at=coalesce(revoked_at,clock_timestamp()) where order_id=o.id;
        else
          if o.paid<>o.total or qty>o.quantity-o.used-o.returned then
            raise sqlstate 'ZE001' using message='Solo puedes reembolsar entradas pagadas que todavía no se hayan utilizado.';
          end if;
          -- Allocate integer COP deterministically across the original quantity, including any discount.
          amount := floor((o.total::numeric*(o.returned+qty))/o.quantity)::bigint
            - floor((o.total::numeric*o.returned)/o.quantity)::bigint;
          if amount<=0 then raise sqlstate 'ZE001' using message='Estas entradas no tienen valor reembolsable.'; end if;
          perform zafiro_events.post_cash(request_id,o.id,null,'refund',amount,pay_method,payload->>'reference',nullif(payload->>'occurred_at',''));
          update zafiro_events.orders set refunded=refunded+amount,returned=returned+qty where id=o.id returning * into o;
        end if;
        current_state := zafiro_events.order_state(o);
      end if;
    elsif cmd in ('reservation_save','reservation_create') then
      if cmd='reservation_create' and r.id is not null then
        raise sqlstate 'ZE001' using message='Usa el editor para modificar una reserva existente.';
      end if;
      if cmd='reservation_create' and amount>0 then
        perform zafiro_events.require('payments');
        if not coalesce(payload->>'advance_mode' in ('reservation','pos_credit'),false)
          or not coalesce(pay_method in ('cash','nequi','bank_transfer','card','other'),false) then
          raise sqlstate 'ZE001' using message='Selecciona el método de pago y el destino del anticipo.';
        end if;
        if amount>(payload->>'agreed')::bigint then
          raise sqlstate 'ZE001' using message='El anticipo supera el total acordado.';
        end if;
      end if;
      if r.id is not null and (r.version is distinct from (payload->>'version')::uuid or r.status not in ('pending','confirmed','in_progress')) then
        raise sqlstate 'ZE001' using message='La reserva está cerrada o cambió. Actualiza antes de editar.';
      end if;
      if e.status in ('finished','cancelled') then raise sqlstate 'ZE001' using message='El evento ya está cerrado.'; end if;
      if r.id is not null then previous := to_jsonb(r)-'phone'-'client'||jsonb_build_object('tables',array(
        select table_id from zafiro_events.reservation_tables where reservation_id=r.id order by table_id)); end if;
      if r.paid>0 and (r.event_id is distinct from e.id or r.advance_mode is distinct from payload->>'advance_mode') then
        raise sqlstate 'ZE001' using message='La reserva ya tiene recaudos. Conserva su evento y destino del anticipo.';
      end if;
      start_time := zafiro_events.timestamp_from(payload->>'starts_at');
      end_time := zafiro_events.timestamp_from(payload->>'ends_at');
      if e.id is not null and (start_time<e.access_from or end_time>e.ends_at) then
        raise sqlstate 'ZE001' using message='La reserva debe quedar dentro del horario de acceso y final del evento.';
      end if;
      if payload->>'order_id' is not null then
        select * into o from zafiro_events.orders where id=(payload->>'order_id')::uuid and event_id=e.id for update;
        if o.id is null or ((o.voided or (o.paid<o.total and o.expires_at<=clock_timestamp()))
          and o.id is distinct from r.order_id) then
          raise sqlstate 'ZE001' using message='La compra vinculada debe estar vigente y pertenecer al evento.';
        end if;
      end if;
      select array(select distinct v::uuid from jsonb_array_elements_text(coalesce(payload->'table_ids','[]'::jsonb)) as v order by v::uuid) into tables;
      perform id from public.pos_tables where id=any(tables) order by id for share nowait;
      if (select count(*) from public.pos_tables where id=any(tables) and status<>'inactive')<>cardinality(tables) then
        raise sqlstate 'ZE001' using message='Alguna mesa ya no está habilitada.';
      end if;
      if cardinality(tables)>0 and (select count(capacity)=count(*) and sum(capacity)<(payload->>'people')::integer
        from public.pos_tables where id=any(tables)) then
        raise sqlstate 'ZE001' using message='La capacidad de las mesas asignadas es menor que la cantidad de personas.';
      end if;
      if r.status in ('confirmed','in_progress') and cardinality(tables)=0 then
        raise sqlstate 'ZE001' using message='Asigna al menos una mesa a la reserva confirmada.';
      end if;
      if exists(select 1 from zafiro_events.reservation_tables rt join zafiro_events.reservations other on other.id=rt.reservation_id
        where rt.table_id=any(tables) and other.id is distinct from r.id and other.status in ('pending','confirmed','in_progress')
          and other.starts_at<end_time and other.ends_at>start_time) then
        raise sqlstate 'ZE001' using message='Una de las mesas ya tiene una reserva superpuesta.';
      end if;
      insert into zafiro_events.reservations(id,event_id,order_id,client,phone,starts_at,ends_at,people,agreed,advance_mode,notes,services)
        values(coalesce(r.id,gen_random_uuid()),e.id,o.id,btrim(payload->>'client'),nullif(btrim(payload->>'phone'),''),
          start_time,end_time,(payload->>'people')::integer,(payload->>'agreed')::bigint,payload->>'advance_mode',
          coalesce(payload->>'notes',''),coalesce(payload->>'services',''))
      on conflict(id) do update set event_id=excluded.event_id,order_id=excluded.order_id,client=excluded.client,
        phone=excluded.phone,starts_at=excluded.starts_at,ends_at=excluded.ends_at,people=excluded.people,
        agreed=excluded.agreed,advance_mode=excluded.advance_mode,notes=excluded.notes,services=excluded.services,
        version=excluded.version returning * into r;
      delete from zafiro_events.reservation_tables where reservation_id=r.id and (table_id is null or not (table_id=any(tables)));
      insert into zafiro_events.reservation_tables(reservation_id,table_id,table_name)
        select r.id,id,name from public.pos_tables where id=any(tables) on conflict do nothing;
      if e.id is not null then perform zafiro_events.check_capacity(e); end if;
      if cmd='reservation_create' and amount>0 then
        perform zafiro_events.post_cash(request_id,null,r.id,'receipt',amount,pay_method,payload->>'reference',nullif(payload->>'occurred_at',''));
        update zafiro_events.reservations set paid=paid+amount where id=r.id returning * into r;
      end if;
      current_state := to_jsonb(r)-'phone'-'client'||jsonb_build_object('tables',tables);
    elsif cmd in ('reservation_status','reservation_payment','reservation_payment_link','reservation_refund','reservation_credit') then
      if r.id is null then raise sqlstate 'ZE001' using message='Selecciona una reserva.'; end if;
      previous := jsonb_build_object('status',r.status,'paid',r.paid,'refunded',r.refunded,'applied',r.applied);
      if cmd='reservation_status' then
        next_status := payload->>'status';
        if r.version is distinct from (payload->>'version')::uuid or not coalesce(
          (r.status='pending' and next_status in ('confirmed','cancelled','no_show')) or
          (r.status='confirmed' and next_status in ('in_progress','cancelled','no_show')) or
          (r.status='in_progress' and next_status in ('finished','cancelled')),false) then
          raise sqlstate 'ZE001' using message='La transición de la reserva no está disponible.';
        end if;
        if next_status in ('confirmed','in_progress') and (
          not exists(select 1 from zafiro_events.reservation_tables rt join public.pos_tables pt on pt.id=rt.table_id
            where rt.reservation_id=r.id and pt.status<>'inactive')
          or exists(select 1 from zafiro_events.events where id=r.event_id and status in ('finished','cancelled'))
        ) then
          raise sqlstate 'ZE001' using message='La reserva necesita un evento vigente y al menos una mesa habilitada.';
        end if;
        update zafiro_events.reservations set status=next_status,version=gen_random_uuid() where id=r.id returning * into r;
      elsif cmd in ('reservation_payment','reservation_payment_link') then
        if r.status in ('cancelled','no_show') or amount<=0 or (r.agreed is not null and amount>r.agreed-r.paid+r.refunded) then
          raise sqlstate 'ZE001' using message='La reserva está cerrada o el importe excede el saldo.';
        end if;
        if cmd='reservation_payment_link' then
          perform zafiro_events.link_cash_receipt(request_id,null,r.id,(payload->>'source_cash_movement_id')::uuid,amount);
        else
          perform zafiro_events.post_cash(request_id,null,r.id,'receipt',amount,pay_method,payload->>'reference',nullif(payload->>'occurred_at',''));
        end if;
        update zafiro_events.reservations set paid=paid+amount where id=r.id returning * into r;
      elsif cmd='reservation_refund' then
        if amount<=0 or amount>r.paid-r.refunded-r.applied then
          raise sqlstate 'ZE001' using message='El reembolso supera el anticipo disponible.';
        end if;
        perform zafiro_events.post_cash(request_id,null,r.id,'refund',amount,pay_method,payload->>'reference',nullif(payload->>'occurred_at',''));
        update zafiro_events.reservations set refunded=refunded+amount where id=r.id returning * into r;
      else
        if r.advance_mode<>'pos_credit' or r.status not in ('confirmed','in_progress','finished')
          or amount<=0 or amount>r.paid-r.refunded-r.applied then
          raise sqlstate 'ZE001' using message='La reserva no tiene un anticipo aplicable por ese valor.';
        end if;
        perform zafiro_events.apply_advance(request_id,r.id,(payload->>'account_id')::uuid,amount);
        update zafiro_events.reservations set applied=applied+amount where id=r.id returning * into r;
      end if;
      current_state := jsonb_build_object('status',r.status,'paid',r.paid,'refunded',r.refunded,'applied',r.applied);
    elsif cmd='settlement_reconcile' then
      select * into settlement from zafiro_events.settlements where id=(payload->>'settlement_id')::uuid for update;
      if settlement.id is null or settlement.direction not in ('receipt','refund') or settlement.method='cash'
        or settlement.order_id is distinct from o.id or settlement.reservation_id is distinct from r.id then
        raise sqlstate 'ZE001' using message='Selecciona un movimiento electrónico de esta compra o reserva.';
      end if;
      if settlement.reservation_id is not null then perform zafiro_events.require('reservations'); end if;
      if settlement.reconciled_at is not null then
        raise sqlstate 'ZE001' using message='Este movimiento ya está conciliado.';
      end if;
      bank_reference := nullif(btrim(payload->>'reference'),'');
      if bank_reference is null or length(bank_reference)>160 then
        raise sqlstate 'ZE001' using message='Indica la referencia del extracto o comprobante conciliado.';
      end if;
      previous := jsonb_build_object('settlement_id',settlement.id,'reconciled',false);
      update zafiro_events.settlements set reconciled_at=clock_timestamp(),reconciled_by=actor_email,reconciliation_reference=bank_reference
        where id=settlement.id returning * into settlement;
      current_state := jsonb_build_object('settlement_id',settlement.id,'reconciled_at',settlement.reconciled_at,'reference',bank_reference);
    elsif cmd='permission' then
      target_email := lower(btrim(payload->>'email'));
      wanted := payload->>'permission';
      granted := (payload->>'granted')::boolean;
      if target_email is null or granted is null or not exists(select 1 from public.staff_profiles
        where email=target_email and (is_active or not granted)) or wanted is null or wanted not in (
        'manage_events','sales','payments','tickets','rotate_tokens','access','reservations','view_reservations','courtesy','discount','refund','void','correction','reports','audit'
      ) or (e.id is not null and wanted<>'access') then
        raise sqlstate 'ZE001' using message='Selecciona un perfil y un permiso asignable. Solo acceso admite alcance por evento.';
      end if;
      previous := jsonb_build_object('email',target_email,'permission',wanted,'granted',exists(
        select 1 from zafiro_events.permissions where email=target_email and permission=wanted and event_id is not distinct from e.id));
      if granted then
        insert into zafiro_events.permissions(email,permission,event_id) values(target_email,wanted,e.id) on conflict do nothing;
      else
        delete from zafiro_events.permissions where email=target_email and permission=wanted and event_id is not distinct from e.id;
      end if;
      current_state := jsonb_build_object('email',target_email,'permission',wanted,'granted',granted);
    end if;
    if cmd in ('payment_link','reservation_payment_link') then
      current_state := current_state || jsonb_build_object('source_cash_movement_id',payload->>'source_cash_movement_id');
    end if;
    result := jsonb_build_object('ok',true,'request_id',request_id,'event_id',coalesce(r.event_id,e.id),
      'order_id',o.id,'reservation_id',r.id,'state',current_state);
  exception
    when sqlstate 'ZE001' then
      result := jsonb_build_object('ok',false,'request_id',request_id,'message',sqlerrm);
    when lock_not_available or deadlock_detected then
      result := jsonb_build_object('ok',false,'request_id',request_id,
        'message','Otra operación está usando Caja o una mesa. Actualiza y vuelve a intentar.');
    when data_exception or integrity_constraint_violation then
      result := jsonb_build_object('ok',false,'request_id',request_id,
        'message',case when cmd in ('reservation_save','reservation_create') and sqlstate='23505' then 'La compra ya está vinculada a otra reserva.'
          when cmd in ('type_save','event_duplicate') and sqlstate='23505' then 'Ya existe una tarifa con ese nombre.'
          else 'Revisa los datos, horarios, cantidades e importes de la operación.' end);
  end;
  -- The exception block rolled back business writes, but the denial is committed here.
  insert into zafiro_events.operations(id,actor,actor_email,event_id,order_id,reservation_id,action,requested,
    fingerprint,response,before_state,after_state)
  values(request_id,actor_id,actor_email,
    (select id from zafiro_events.events where id=coalesce(r.event_id,e.id)),
    (select id from zafiro_events.orders where id=o.id),
    (select id from zafiro_events.reservations where id=r.id),cmd,qty,fingerprint,result,
    previous,case when (result->>'ok')::boolean then current_state||jsonb_strip_nulls(jsonb_build_object('reason',reason)) end);
  return result;
end;
$$;

-- Superseded by the version that records the actual electronic date.
drop function zafiro_events.post_cash(uuid,uuid,uuid,text,bigint,text,text);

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
  first_day date;
  interval_start timestamptz;
  interval_end timestamptz;
  ignored_reservation uuid;
  quote_time timestamptz := statement_timestamp();
begin
  if cardinality(permissions)=0 and section is distinct from 'outside_cash_activity' then return null; end if;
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
    return (select coalesce(jsonb_agg(to_jsonb(p) || jsonb_build_object('registered_by',coalesce(p.registered_by,op.actor_email))
      order by p.created_at desc,p.id desc),'[]'::jsonb) from (
      select * from zafiro_events.settlements where
        (order_id=(filters->>'order_id')::uuid and exists(select 1 from zafiro_events.orders where id=order_id and event_id=e.id))
        or (reservation_id=(filters->>'reservation_id')::uuid and can_see_reservations)
      order by created_at desc,id desc limit 50
    ) p left join zafiro_events.operations op on op.id=p.id);
  elsif (section='financial_activity' and 'reports'=any(permissions))
    or (section='outside_cash_activity' and public.pos_cash_allowed()) then
    if coalesce(filters->>'month','') !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' then return null; end if;
    first_day := ((filters->>'month')||'-01')::date;
    return (select coalesce(jsonb_agg(to_jsonb(activity) order by activity.method),'[]'::jsonb) from (
      select s.method,
        coalesce(sum(s.amount) filter(where s.direction='receipt' and s.source_cash_movement_id is null),0) as received,
        coalesce(sum(s.amount) filter(where s.direction='refund'),0) as refunded,
        coalesce(sum(s.amount) filter(where s.source_cash_movement_id is not null),0) as linked
      from zafiro_events.settlements s
      left join zafiro_events.orders p on p.id=s.order_id
      left join zafiro_events.reservations r on r.id=s.reservation_id
      where s.direction in ('receipt','refund')
        and coalesce(s.occurred_at,s.created_at)>=(first_day::timestamp at time zone 'America/Bogota')
        and coalesce(s.occurred_at,s.created_at)<((first_day+interval '1 month') at time zone 'America/Bogota')
        and (selected_event is null or coalesce(p.event_id,r.event_id)=selected_event)
        and (section<>'outside_cash_activity' or s.sales_session_id is null)
      group by s.method
    ) activity);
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
