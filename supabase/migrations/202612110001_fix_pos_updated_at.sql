begin;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  -- Only prepare the expression referencing table_id for an order row.
  if tg_table_schema = 'public' and tg_table_name = 'pos_orders'
    and tg_op = 'UPDATE' and pg_trigger_depth() > 1 then
    if old.table_id is not null and new.table_id is null
      and coalesce(nullif(current_setting('zafiro.deleting_pos_table_ids', true), ''), '{}')::jsonb ? old.table_id::text
      and not exists (select 1 from public.pos_tables t where t.id = old.table_id)
      and (to_jsonb(new) - 'table_id') = (to_jsonb(old) - 'table_id') then
      return new;
    end if;
  end if;

  new.updated_at = timezone('utc', now());
  return new;
end;
$$;

commit;
