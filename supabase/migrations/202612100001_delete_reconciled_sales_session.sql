begin;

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
  if exists (select 1 from public.pos_cash_registers r where r.sales_session_id = target_session.id) then
    if exists (select 1 from public.pos_orders o where o.sales_session_id = target_session.id)
      or exists (select 1 from public.pos_payments p where p.sales_session_id = target_session.id) then
      raise exception 'La jornada con arqueo tiene cuentas o pagos vinculados.';
    end if;
    delete from public.pos_cash_registers r where r.sales_session_id = target_session.id;
  end if;

  delete from public.pos_sales_sessions
  where id = target_session.id;

  return jsonb_build_object(
    'deletedAt', deleted_at,
    'salesSession', to_jsonb(target_session)
  );
end;
$$;

create or replace function public.pos_cash_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare old_sid uuid; new_sid uuid; sid uuid;
begin
  perform pg_advisory_xact_lock(9272026, 1);

  -- Narrow exception for the automatic ON DELETE SET NULL action only.
  if tg_table_name = 'pos_orders' and tg_op = 'UPDATE' then
    if pg_trigger_depth() > 1
    and old.table_id is not null
    and new.table_id is null
    and coalesce(nullif(current_setting('zafiro.deleting_pos_table_ids', true), ''), '{}')::jsonb ? old.table_id::text
    and not exists (select 1 from public.pos_tables t where t.id = old.table_id)
    and (to_jsonb(new) - 'table_id') = (to_jsonb(old) - 'table_id') then
      return new;
    end if;
  end if;

  if tg_table_name = 'pos_sales_sessions' then
    if tg_op <> 'INSERT' then old_sid := old.id; end if;
    if tg_op <> 'DELETE' then new_sid := new.id; end if;
    if tg_op = 'INSERT' and new.status = 'open' and exists(select 1 from public.pos_sales_sessions where status='open') then
      raise exception 'Ya existe una jornada abierta. Actualiza la pantalla.';
    end if;
    if tg_op = 'UPDATE' and old.status='closed' and new.status='open' then
      raise exception 'No se permite reabrir jornadas historicas.';
    end if;
    if tg_op = 'UPDATE' and old.status='open' and new.status='closed' then
      if not exists(select 1 from public.pos_cash_registers where sales_session_id=old.id and closed_at is not null) then
        raise exception 'Cierra la jornada desde Caja y gastos, registrando el arqueo.';
      end if;
      return new;
    end if;
  elsif tg_table_name = 'pos_order_items' then
    if tg_op <> 'INSERT' then select sales_session_id into old_sid from public.pos_orders where id=old.order_id; end if;
    if tg_op <> 'DELETE' then select sales_session_id into new_sid from public.pos_orders where id=new.order_id; end if;
  else
    if tg_op <> 'INSERT' then old_sid := old.sales_session_id; end if;
    if tg_op <> 'DELETE' then new_sid := new.sales_session_id; end if;
  end if;
  for sid in select distinct x from unnest(array[old_sid,new_sid]) x where x is not null loop
    if not (tg_table_name='pos_sales_sessions' and tg_op='DELETE') and
      exists(select 1 from public.pos_cash_registers where sales_session_id=sid and closed_at is not null) then
      raise exception 'Caja cerrada: no se permite alterar cuentas, pagos, productos ni la jornada.';
    end if;
    if tg_table_name='pos_sales_sessions' and tg_op='DELETE' and
      exists(select 1 from public.pos_cash_movements where sales_session_id=sid) then
      raise exception 'La jornada tiene registros financieros y no se puede eliminar.';
    end if;
  end loop;
  if tg_table_name='pos_payments' then
    if exists(select 1 from public.pos_orders o join public.pos_cash_registers c on c.sales_session_id=o.sales_session_id
      where c.closed_at is not null and o.id in (
        case when tg_op <> 'INSERT' then old.order_id end, case when tg_op <> 'DELETE' then new.order_id end)) then
      raise exception 'La cuenta pertenece a una caja cerrada.';
    end if;
  end if;
  if tg_table_name in ('pos_orders','pos_order_items') then
    if exists(select 1 from public.pos_payments p join public.pos_cash_registers c on c.sales_session_id=p.sales_session_id
      where c.closed_at is not null and p.order_id in (
        case when tg_table_name='pos_orders' then coalesce(to_jsonb(old)->>'id',to_jsonb(new)->>'id')::uuid
             else (to_jsonb(old)->>'order_id')::uuid end,
        case when tg_table_name='pos_orders' then (to_jsonb(new)->>'id')::uuid
             else (to_jsonb(new)->>'order_id')::uuid end)) then
      raise exception 'Caja cerrada: la cuenta tiene pagos incluidos en un arqueo.';
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;

commit;
