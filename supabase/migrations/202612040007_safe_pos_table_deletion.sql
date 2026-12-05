-- Safely delete inactive POS tables while preserving every historical record.
-- The only closed-cash exception is the FK-driven pos_orders.table_id -> NULL
-- update caused by deleting that same table in the current transaction.
begin;

do $$
begin
  if to_regclass('public.pos_tables') is null
    or to_regclass('public.pos_orders') is null
    or to_regprocedure('public.pos_cash_guard()') is null then
    raise exception 'POS base schema and pos_cash_guard() must exist before migration 007';
  end if;
end;
$$;

create table if not exists public.pos_deleted_records_archive (
  id uuid primary key default gen_random_uuid(),
  archived_at timestamptz not null default timezone('utc', now()),
  source_table text not null,
  source_id uuid,
  row_data jsonb not null
);

create or replace function public.archive_pos_deleted_record()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.pos_deleted_records_archive (source_table, source_id, row_data)
  values (tg_table_name, old.id, to_jsonb(old));
  return old;
end;
$$;

revoke all on function public.archive_pos_deleted_record() from public, anon, authenticated;
revoke insert, update, delete, truncate on public.pos_deleted_records_archive from anon, authenticated;
grant select on public.pos_deleted_records_archive to authenticated;

-- Keep the existing archive trigger when the emergency preservation patch was
-- already installed. Create it only when it is absent; reject a name collision.
do $$
declare
  archive_trigger_function oid;
begin
  select t.tgfoid
  into archive_trigger_function
  from pg_trigger t
  where t.tgrelid = 'public.pos_tables'::regclass
    and t.tgname = 'trg_archive_deleted_pos_tables'
    and not t.tgisinternal;

  if archive_trigger_function is null then
    execute 'create trigger trg_archive_deleted_pos_tables
      before delete on public.pos_tables
      for each row execute function public.archive_pos_deleted_record()';
  elsif archive_trigger_function <> 'public.archive_pos_deleted_record()'::regprocedure then
    raise exception 'trg_archive_deleted_pos_tables exists with an unexpected function';
  end if;
end;
$$;

-- All incoming references must preserve their row via SET NULL. This checks
-- the live catalog instead of assuming every historical SQL patch was applied.
do $$
declare
  invalid_fks text;
  order_fk_count integer;
begin
  select string_agg(format('%I.%I (%I)', n.nspname, r.relname, c.conname), ', ' order by n.nspname, r.relname, c.conname)
  into invalid_fks
  from pg_constraint c
  join pg_class r on r.oid = c.conrelid
  join pg_namespace n on n.oid = r.relnamespace
  where c.contype = 'f'
    and c.confrelid = 'public.pos_tables'::regclass
    and (
      c.confdeltype <> 'n'
      or exists (
        select 1
        from unnest(c.conkey) as key(attnum)
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = key.attnum
        where a.attnotnull
      )
    );

  if invalid_fks is not null then
    raise exception 'Unsafe references to pos_tables must be nullable ON DELETE SET NULL: %', invalid_fks;
  end if;

  select count(*)
  into order_fk_count
  from pg_constraint c
  where c.contype = 'f'
    and c.conrelid = 'public.pos_orders'::regclass
    and c.confrelid = 'public.pos_tables'::regclass
    and c.confdeltype = 'n'
    and c.conkey = array[
      (select attnum from pg_attribute where attrelid = 'public.pos_orders'::regclass and attname = 'table_id' and not attisdropped)
    ]::smallint[];

  if order_fk_count <> 1 then
    raise exception 'Expected exactly one ON DELETE SET NULL FK from pos_orders.table_id to pos_tables';
  end if;
end;
$$;

-- The marker is transaction-local and accumulates IDs so a multi-row DELETE
-- cannot accidentally authorize a different table. The cash guard additionally
-- requires nested trigger execution, the parent row to be gone, and an exact
-- row comparison, so setting this custom GUC manually is insufficient.
create or replace function public.pos_table_delete_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  deleting_ids jsonb;
begin
  perform pg_advisory_xact_lock(9272026, 1);

  if old.status = 'occupied' then
    raise exception 'No se puede eliminar una mesa ocupada.';
  end if;
  if old.status <> 'inactive' then
    raise exception 'Solo se puede eliminar una mesa inactiva.';
  end if;
  if old.active_order_id is not null or exists (
    select 1 from public.pos_orders o where o.table_id = old.id and o.closed_at is null
  ) then
    raise exception 'No se puede eliminar una mesa con una cuenta activa.';
  end if;

  deleting_ids := coalesce(
    nullif(current_setting('zafiro.deleting_pos_table_ids', true), ''),
    '{}'
  )::jsonb || jsonb_build_object(old.id::text, true);
  perform set_config('zafiro.deleting_pos_table_ids', deleting_ids::text, true);
  return old;
end;
$$;

revoke all on function public.pos_table_delete_guard() from public, anon, authenticated;

drop trigger if exists pos_table_delete_guard on public.pos_tables;
create trigger pos_table_delete_guard
before delete on public.pos_tables
for each row execute function public.pos_table_delete_guard();

-- The generic timestamp trigger must not turn the FK action into a two-column
-- historical edit. It skips updated_at only for the exact referential update.
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  if tg_table_schema = 'public'
    and tg_table_name = 'pos_orders'
    and tg_op = 'UPDATE'
    and pg_trigger_depth() > 1
    and old.table_id is not null
    and new.table_id is null
    and coalesce(nullif(current_setting('zafiro.deleting_pos_table_ids', true), ''), '{}')::jsonb ? old.table_id::text
    and not exists (select 1 from public.pos_tables t where t.id = old.table_id)
    and (to_jsonb(new) - 'table_id') = (to_jsonb(old) - 'table_id') then
    return new;
  end if;

  new.updated_at = timezone('utc', now());
  return new;
end;
$$;

create or replace function public.pos_cash_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare old_sid uuid; new_sid uuid; sid uuid;
begin
  perform pg_advisory_xact_lock(9272026, 1);

  -- Narrow exception for the automatic ON DELETE SET NULL action only.
  if tg_table_name = 'pos_orders'
    and tg_op = 'UPDATE'
    and pg_trigger_depth() > 1
    and old.table_id is not null
    and new.table_id is null
    and coalesce(nullif(current_setting('zafiro.deleting_pos_table_ids', true), ''), '{}')::jsonb ? old.table_id::text
    and not exists (select 1 from public.pos_tables t where t.id = old.table_id)
    and (to_jsonb(new) - 'table_id') = (to_jsonb(old) - 'table_id') then
    return new;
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
    if exists(select 1 from public.pos_cash_registers where sales_session_id=sid and closed_at is not null) then
      raise exception 'Caja cerrada: no se permite alterar cuentas, pagos, productos ni la jornada.';
    end if;
    if tg_table_name='pos_sales_sessions' and tg_op='DELETE' and (
      exists(select 1 from public.pos_cash_registers where sales_session_id=sid) or
      exists(select 1 from public.pos_cash_movements where sales_session_id=sid)) then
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
