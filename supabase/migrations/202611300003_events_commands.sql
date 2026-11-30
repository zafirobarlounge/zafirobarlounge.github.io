begin;

create function zafiro_events.is_admin() returns boolean language sql stable set search_path=pg_catalog as $$
  select auth.uid() is not null and (public.is_catalog_admin() or (
    public.has_staff_role('superadmin') and exists(select 1 from public.staff_profiles
      where email=lower(auth.jwt()->>'email') and is_active)));
$$;

create function zafiro_events.allowed(wanted text, selected_event uuid default null) returns boolean
language sql stable set search_path=pg_catalog as $$
  select auth.uid() is not null and (zafiro_events.is_admin() or exists (
    select 1 from public.staff_profiles s where s.email=lower(auth.jwt()->>'email') and s.is_active and (
      (wanted in ('sales','payments','tickets') and public.has_staff_role('cashier')) or exists (
        select 1 from zafiro_events.permissions p where p.email=s.email and p.permission=wanted
          and (p.event_id is null or selected_event is null or p.event_id=selected_event)
      )
    )
  ));
$$;

create function zafiro_events.require(wanted text, selected_event uuid default null) returns void
language plpgsql set search_path=pg_catalog as $$
begin
  if not zafiro_events.allowed(wanted,selected_event) then
    raise sqlstate 'ZE001' using message='Tu cuenta no tiene permiso para esta operación.';
  end if;
end;
$$;

create function zafiro_events.timestamp_from(value text) returns timestamptz
language plpgsql stable strict set search_path=pg_catalog as $$
begin
  if value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]{1,6})?)?(Z|[+-][0-9]{2}:[0-9]{2})$' then
    raise sqlstate 'ZE001' using message='Indica una fecha y hora con zona horaria explícita.';
  end if;
  return value::timestamptz;
end;
$$;

create function zafiro_events.order_state(p zafiro_events.orders) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select jsonb_build_object('used',p.used,'returned',p.returned,'paid',p.paid,'refunded',p.refunded,
    'voided',p.voided,'total',p.total);
$$;

create function zafiro_events.allocation(eid uuid) returns jsonb
language sql volatile set search_path=pg_catalog as $$
  with issued as (
    select id,quantity-returned as seats from zafiro_events.orders
      where event_id=eid and not voided and (paid=total or expires_at>now())
  )
  select jsonb_build_object('tickets', (select coalesce(sum(seats),0) from issued),
    'reserved_extra', (
      select coalesce(sum(greatest(r.people-coalesce(i.seats,0),0)),0)
      from zafiro_events.reservations r left join issued i on i.id=r.order_id
      where r.event_id=eid and r.status in ('pending','confirmed','in_progress','finished')
    ));
$$;

create function zafiro_events.check_capacity(e zafiro_events.events) returns void
language plpgsql set search_path=pg_catalog as $$
declare allocated jsonb := zafiro_events.allocation(e.id);
begin
  if (allocated->>'tickets')::bigint>e.ticket_limit or
    (allocated->>'tickets')::bigint+(allocated->>'reserved_extra')::bigint>e.capacity then
    raise sqlstate 'ZE001' using message='No hay cupos suficientes para las entradas y reservas de este evento.';
  end if;
end;
$$;

create function zafiro_events.new_token(purchase_id uuid) returns void
language plpgsql set search_path=pg_catalog as $$
declare token text := 'ZAF1.'||encode(zafiro_events.random_secret(),'hex');
  k zafiro_events.keys;
begin
  select * into strict k from zafiro_events.keys order by id desc limit 1;
  insert into zafiro_events.tokens(order_id,hash,ciphertext,key_id)
    values(purchase_id,zafiro_events.hash(token),zafiro_events.encrypt(token,zafiro_events.key_material(k.id)),k.id)
  on conflict(order_id) do update set hash=excluded.hash, ciphertext=excluded.ciphertext,
    key_id=excluded.key_id,version=excluded.version,revoked_at=null;
end;
$$;

create function zafiro_events.access_reason(e zafiro_events.events, o zafiro_events.orders, t zafiro_events.tokens)
returns text language sql volatile set search_path=pg_catalog as $$
  select case
    when o.id is null or o.event_id<>e.id then 'La entrada no corresponde a este evento o el QR no es válido.'
    when o.voided then 'Compra anulada.'
    when t.order_id is null or t.revoked_at is not null then 'QR revocado.'
    when o.paid<o.total and o.expires_at<=clock_timestamp() then 'La compra expiró.'
    when o.paid<o.total then 'El pago todavía no está completo.'
    when o.quantity-o.used-o.returned<=0 then 'QR agotado. No autorizar nuevos ingresos.'
    when e.status not in ('published','sales_open','sales_closed','in_progress')
      or clock_timestamp()<e.access_from or clock_timestamp()>=e.access_until then 'El evento está fuera de la ventana autorizada de ingreso.'
  end;
$$;

create function zafiro_events.proof_signature(event_id uuid, purchase_id uuid, token_version uuid, key_id integer,
  deadline bigint, validation_id uuid)
returns text language sql stable set search_path=pg_catalog as $$
  select zafiro_events.sign(concat_ws(':','access-v2',auth.uid(),event_id,purchase_id,token_version,deadline,validation_id),
    encode(zafiro_events.hash('access-signing-v2:'||zafiro_events.key_material(key_id)),'hex'));
$$;

create function zafiro_events.issue_proof(event_id uuid, purchase_id uuid, token_version uuid, key_id integer)
returns text language plpgsql volatile set search_path=pg_catalog as $$
declare
  deadline bigint := floor(extract(epoch from clock_timestamp()))::bigint+180;
  validation_id uuid := gen_random_uuid();
begin
  return deadline||'.'||validation_id||'.'||
    zafiro_events.proof_signature(event_id,purchase_id,token_version,key_id,deadline,validation_id);
end;
$$;

create function zafiro_events.rate_access() returns boolean
language plpgsql set search_path=pg_catalog as $$
declare window_start timestamptz := date_trunc('minute',clock_timestamp());
  hits integer;
begin
  insert into zafiro_events.access_limits(actor,bucket,attempts) values(auth.uid(),window_start,1)
  on conflict(actor,bucket) do update set attempts=least(zafiro_events.access_limits.attempts+1,121)
  returning attempts into hits;
  if hits=1 then
    delete from zafiro_events.access_limits where actor=auth.uid() and bucket<window_start-interval '1 hour';
  end if;
  return hits<=120;
end;
$$;

create function public.events_permissions() returns text[]
language sql stable security definer set search_path=pg_catalog as $$
  select array(select p from unnest(array['manage_events','sales','payments','tickets','rotate_tokens','access','reservations',
    'view_reservations','courtesy','discount','refund','void','correction','reports','audit','manage_permissions']) as p
    where zafiro_events.allowed(p));
$$;

create function public.events_command(request_id uuid, payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  actor_id uuid := auth.uid();
  actor_email text := lower(auth.jwt()->>'email');
  cmd text := payload->>'action';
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
  if cmd is null or cmd not in ('event_save','event_status','type_save','sale','payment','rotate','revoke',
      'redeem','void','refund','correct','reservation_save','reservation_status','reservation_payment',
      'reservation_refund','reservation_credit','permission') then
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
      when cmd in ('event_save','event_status','type_save') then 'manage_events'
      when cmd='sale' then 'sales'
      when cmd in ('payment','reservation_payment','reservation_credit') then 'payments'
      when cmd in ('rotate','revoke') then 'rotate_tokens'
      when cmd='redeem' then 'access'
      when cmd='void' then 'void'
      when cmd in ('refund','reservation_refund') then 'refund'
      when cmd='correct' then 'correction'
      when cmd='permission' then 'manage_permissions'
      else 'reservations'
    end,case when cmd='redeem' then (payload->>'event_id')::uuid end);
    if cmd in ('reservation_payment','reservation_refund','reservation_credit') then
      perform zafiro_events.require('reservations');
    end if;
    if cmd not in ('reservation_status','reservation_payment','reservation_refund','reservation_credit') and payload->>'event_id' is not null then
      select * into e from zafiro_events.events where id=(payload->>'event_id')::uuid for update;
      if e.id is null then raise sqlstate 'ZE001' using message='Evento no encontrado.'; end if;
    end if;
    if cmd in ('payment','rotate','revoke','void','refund','redeem','correct') and payload->>'order_id' is not null then
      select * into o from zafiro_events.orders where id=(payload->>'order_id')::uuid and event_id=e.id for update;
      if o.id is null then raise sqlstate 'ZE001' using message='Compra no encontrada para este evento.'; end if;
    end if;
    if cmd in ('reservation_save','reservation_status','reservation_payment','reservation_refund','reservation_credit')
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
    if cmd in ('sale','payment','void','refund','reservation_payment','reservation_refund','reservation_credit') then
      if coalesce(payload->>'amount','0') !~ '^(0|[1-9][0-9]{0,11})$' then
        raise sqlstate 'ZE001' using message='Indica un importe válido en pesos enteros.';
      end if;
      amount := coalesce((payload->>'amount')::bigint,0);
    end if;
    if cmd in ('void','refund','correct','revoke','rotate','reservation_refund') then
      reason := nullif(btrim(payload->>'reason'),'');
      if reason is null or length(reason)>500 then raise sqlstate 'ZE001' using message='Indica el motivo (máximo 500 caracteres).'; end if;
    end if;

    if cmd='event_save' then
      if e.id is not null and (e.status in ('finished','cancelled') or e.version is distinct from (payload->>'version')::uuid) then
        raise sqlstate 'ZE001' using message='El evento está cerrado o fue modificado. Actualiza antes de editar.';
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
      insert into zafiro_events.ticket_types(id,event_id,name,price,presale_price,presale_until,courtesy,active)
        values(coalesce(t.id,gen_random_uuid()),e.id,btrim(payload->>'name'),(payload->>'price')::bigint,
          (payload->>'presale_price')::bigint,zafiro_events.timestamp_from(payload->>'presale_until'),
          coalesce((payload->>'courtesy')::boolean,false),coalesce((payload->>'active')::boolean,true))
      on conflict(id) do update set name=excluded.name,price=excluded.price,presale_price=excluded.presale_price,
        presale_until=excluded.presale_until,courtesy=excluded.courtesy,active=excluded.active returning * into t;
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
        perform zafiro_events.post_cash(request_id,o.id,null,'receipt',amount,pay_method,payload->>'reference');
      end if;
      perform zafiro_events.new_token(o.id);
      current_state := zafiro_events.order_state(o)||jsonb_build_object('qr_issued',true,'courtesy',o.courtesy,'number',o.number);
    elsif cmd in ('payment','rotate','revoke','void','refund','redeem','correct') then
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
        if cmd='payment' then
          if e.status in ('finished','cancelled') or clock_timestamp()>=o.expires_at or amount<=0 or amount>o.total-o.paid then
            raise sqlstate 'ZE001' using message='Compra expirada, evento cerrado o importe por fuera del saldo pendiente.';
          end if;
          perform zafiro_events.post_cash(request_id,o.id,null,'receipt',amount,pay_method,payload->>'reference');
          update zafiro_events.orders set paid=paid+amount where id=o.id returning * into o;
        elsif cmd='void' then
          if o.used<>0 then raise sqlstate 'ZE001' using message='La compra tiene ingresos. Usa una corrección compensatoria si hubo un error.'; end if;
          amount := o.paid-o.refunded;
          if amount>0 then
            perform zafiro_events.require('refund');
            perform zafiro_events.post_cash(request_id,o.id,null,'refund',amount,pay_method,payload->>'reference');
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
          perform zafiro_events.post_cash(request_id,o.id,null,'refund',amount,pay_method,payload->>'reference');
          update zafiro_events.orders set refunded=refunded+amount,returned=returned+qty where id=o.id returning * into o;
        end if;
        current_state := zafiro_events.order_state(o);
      end if;
    elsif cmd='reservation_save' then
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
      current_state := to_jsonb(r)-'phone'-'client'||jsonb_build_object('tables',tables);
    elsif cmd in ('reservation_status','reservation_payment','reservation_refund','reservation_credit') then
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
      elsif cmd='reservation_payment' then
        if r.status in ('cancelled','no_show') or amount<=0 or (r.agreed is not null and amount>r.agreed-r.paid+r.refunded) then
          raise sqlstate 'ZE001' using message='La reserva está cerrada o el importe excede el saldo.';
        end if;
        perform zafiro_events.post_cash(request_id,null,r.id,'receipt',amount,pay_method,payload->>'reference');
        update zafiro_events.reservations set paid=paid+amount where id=r.id returning * into r;
      elsif cmd='reservation_refund' then
        if amount<=0 or amount>r.paid-r.refunded-r.applied then
          raise sqlstate 'ZE001' using message='El reembolso supera el anticipo disponible.';
        end if;
        perform zafiro_events.post_cash(request_id,null,r.id,'refund',amount,pay_method,payload->>'reference');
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
        'message',case when cmd='reservation_save' and sqlstate='23505' then 'La compra ya está vinculada a otra reserva.'
          when cmd='type_save' and sqlstate='23505' then 'Ya existe una tarifa con ese nombre.'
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

create function public.events_operation(request_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select response from zafiro_events.operations where id=request_id and actor=auth.uid()
    and cardinality(public.events_permissions())>0;
$$;

revoke all on function public.events_permissions(),public.events_command(uuid,jsonb),public.events_operation(uuid) from public,anon,authenticated;
grant execute on function public.events_permissions(),public.events_command(uuid,jsonb),public.events_operation(uuid) to authenticated;
commit;
