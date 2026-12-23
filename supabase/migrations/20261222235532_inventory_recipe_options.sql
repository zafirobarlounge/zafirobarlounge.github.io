begin;

create table public.inventory_menu_option_groups (
  code text primary key check (code ~ '^[A-Z0-9_-]+$'),
  menu_item_source_key text not null references public.menu_items(source_key) on delete cascade on update cascade,
  name text not null check (name = btrim(name) and name <> ''),
  min_selections integer not null check (min_selections >= 0),
  max_selections integer not null check (max_selections >= greatest(min_selections, 1)),
  sort_order integer not null default 0 check (sort_order >= 0),
  active boolean not null default true
);
create index inventory_menu_option_groups_product_idx
  on public.inventory_menu_option_groups(menu_item_source_key, sort_order, code);

create table public.inventory_menu_options (
  code text primary key check (code ~ '^[A-Z0-9_-]+$'),
  group_code text not null references public.inventory_menu_option_groups(code) on delete cascade,
  name text not null check (name = btrim(name) and name <> ''),
  additional_price numeric(14,2) not null default 0 check (additional_price = trunc(additional_price) and additional_price >= 0 and additional_price <> 'NaN'::numeric),
  sort_order integer not null default 0 check (sort_order >= 0),
  active boolean not null default true
);
create index inventory_menu_options_group_idx on public.inventory_menu_options(group_code, sort_order, code);

create table public.inventory_menu_option_components (
  option_code text not null references public.inventory_menu_options(code) on delete cascade,
  item_id uuid not null references public.inventory_items(id) on delete restrict,
  quantity_base numeric(18,3) not null check (quantity_base > 0 and quantity_base <> 'NaN'::numeric),
  controls_inventory boolean not null default true,
  primary key (option_code, item_id)
);
create index inventory_menu_option_components_item_idx on public.inventory_menu_option_components(item_id);

-- The snapshot stays on the order line so reads, realtime, receipts and voids
-- retain the selections even after their configuration is changed or removed.
alter table public.pos_order_items add column recipe_snapshot jsonb
  check (recipe_snapshot is null or jsonb_typeof(recipe_snapshot) = 'object');

alter table public.inventory_menu_option_groups enable row level security;
alter table public.inventory_menu_options enable row level security;
alter table public.inventory_menu_option_components enable row level security;
revoke all on public.inventory_menu_option_groups, public.inventory_menu_options,
  public.inventory_menu_option_components from public, anon, authenticated;

-- Protect base units of configured components and components still due for delivery.
create index pos_order_items_pending_recipe_idx on public.pos_order_items using gin (recipe_snapshot jsonb_path_ops)
  where recipe_snapshot is not null and operational_status not in ('delivered','cancelled');

create function public.inventory_guard_option_item() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op='UPDATE' and old.base_unit=new.base_unit and old.usage_type=new.usage_type then return new; end if;
  if exists(select 1 from public.inventory_menu_option_components where item_id=old.id)
    or exists(select 1 from public.pos_order_items
      where recipe_snapshot is not null and operational_status not in ('delivered','cancelled')
        and recipe_snapshot @> jsonb_build_object('components',jsonb_build_array(jsonb_build_object('item_id',old.id)))) then
    raise exception 'El artículo está vinculado a opciones o pedidos pendientes. No se puede eliminar ni cambiar su unidad o tipo de uso.';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.inventory_guard_option_item() from public,anon,authenticated;
create trigger inventory_guard_option_item
before delete or update of base_unit,usage_type on public.inventory_items
for each row execute function public.inventory_guard_option_item();

create index inventory_movements_pos_consumption_line_idx
  on public.inventory_movements(consumption_line_id) where movement_type='pos_consumption';

create function public.inventory_recipe_groups(product_key text, include_configuration boolean) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(
    to_jsonb(g) || jsonb_build_object('options', coalesce((
      select jsonb_agg(
        case when include_configuration then to_jsonb(o) || jsonb_build_object('components', coalesce((
          select jsonb_agg(to_jsonb(c) order by c.item_id)
          from public.inventory_menu_option_components c where c.option_code=o.code
        ), '[]'::jsonb))
        else jsonb_build_object('code',o.code,'name',o.name,'additional_price',o.additional_price) end
        order by o.sort_order,o.code)
      from public.inventory_menu_options o where o.group_code=g.code and (include_configuration or o.active)
    ), '[]'::jsonb)) order by g.sort_order,g.code), '[]'::jsonb)
  from public.inventory_menu_option_groups g
  where (product_key is null or g.menu_item_source_key=product_key) and (include_configuration or g.active);
$$;
revoke all on function public.inventory_recipe_groups(text,boolean) from public,anon,authenticated;

create function public.pos_products_with_recipe_options() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(p) || jsonb_build_object(
    'recipe_groups', public.inventory_recipe_groups(p.source_key,false))
    order by p.tipo,p.subgrupo,p.orden,p.name), '[]'::jsonb)
  from public.pos_product_options() p;
$$;
revoke all on function public.pos_products_with_recipe_options() from public,anon;
grant execute on function public.pos_products_with_recipe_options() to authenticated;

create function public.inventory_build_pos_recipe(product_key text, requested_codes jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  selected_codes text[];
  selections jsonb;
  components jsonb;
  base_price numeric;
  option_price numeric;
  max_count integer;
begin
  if not exists(select 1 from public.inventory_menu_option_groups where menu_item_source_key=product_key and active) then
    if requested_codes is not null then raise exception 'Las opciones del producto cambiaron. Actualiza el catálogo.'; end if;
    return null;
  end if;
  select round(precio_venta) into base_price from public.menu_items where source_key=product_key and disponible;
  if base_price is null or base_price<0 or base_price::text in ('NaN','Infinity','-Infinity') then raise exception 'Producto o precio no disponible'; end if;
  requested_codes := coalesce(requested_codes,'[]'::jsonb);
  if jsonb_typeof(requested_codes)<>'array' or exists (
    select 1 from jsonb_array_elements(requested_codes) c where jsonb_typeof(c)<>'string'
  ) then raise exception 'Selección de opciones inválida'; end if;
  select coalesce(array_agg(code),array[]::text[]) into selected_codes from jsonb_array_elements_text(requested_codes) code;
  select count(*) into max_count
    from public.inventory_menu_options o join public.inventory_menu_option_groups g on g.code=o.group_code
    where g.menu_item_source_key=product_key and g.active and o.active and o.code=any(selected_codes);
  if max_count<>cardinality(selected_codes) then raise exception 'Hay opciones repetidas o no disponibles'; end if;
  if exists (
    select 1 from public.inventory_menu_option_groups g
    left join public.inventory_menu_options o on o.group_code=g.code and o.active and o.code=any(selected_codes)
    where g.menu_item_source_key=product_key and g.active
    group by g.code having count(o.code) not between g.min_selections and g.max_selections
  ) then raise exception 'La selección no cumple el mínimo o máximo del grupo'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'group_code',g.code,'group_name',g.name,'option_code',o.code,'option_name',o.name,
      'additional_price',o.additional_price) order by g.sort_order,g.code,o.sort_order,o.code), '[]'::jsonb),
    coalesce(sum(o.additional_price),0)
  into selections,option_price
  from public.inventory_menu_options o join public.inventory_menu_option_groups g on g.code=o.group_code
  where o.code=any(selected_codes);

  select coalesce(jsonb_agg(to_jsonb(c) order by c.option_code nulls first,c.item_id), '[]'::jsonb)
  into components
  from (
    select null::text as option_code,r.item_id,r.quantity_base,r.controls_inventory,i.active as inventory_active,i.name,i.base_unit
    from public.inventory_menu_recipe_components r join public.inventory_items i on i.id=r.item_id
    where r.menu_item_source_key=product_key and r.active and i.usage_type='consumable'
    union all
    select r.option_code,r.item_id,r.quantity_base,r.controls_inventory,i.active as inventory_active,i.name,i.base_unit
    from public.inventory_menu_option_components r join public.inventory_items i on i.id=r.item_id
    where r.option_code=any(selected_codes)
  ) c;

  return jsonb_build_object('base_price',base_price,'unit_price',base_price+option_price,
    'selections',selections,'components',components,'control_mode',(
      select control_mode from public.inventory_menu_tracking where menu_item_source_key=product_key
    ));
end;
$$;
revoke all on function public.inventory_build_pos_recipe(text,jsonb) from public,anon,authenticated;

create function public.inventory_snapshot_pos_recipe() returns trigger
language plpgsql security definer set search_path = '' as $$
declare original public.pos_order_items;
begin
  if tg_op='UPDATE' then
    if new.recipe_snapshot is distinct from old.recipe_snapshot
       or (old.recipe_snapshot is not null and
           (new.menu_item_source_key is distinct from old.menu_item_source_key or new.unit_price is distinct from old.unit_price))
       or (new.menu_item_source_key is distinct from old.menu_item_source_key and exists(
         select 1 from public.inventory_menu_option_groups g where g.menu_item_source_key=new.menu_item_source_key and g.active
       )) then raise exception 'La receta y el precio aplicados a la línea son históricos'; end if;
    if old.recipe_snapshot is not null then
      new.total_price := new.unit_price*new.quantity;
    elsif old.operational_status='draft' and new.quantity>old.quantity and exists(
      select 1 from public.inventory_menu_option_groups g where g.menu_item_source_key=new.menu_item_source_key and g.active
    ) then raise exception 'Agrega las nuevas unidades con sus opciones'; end if;
    return new;
  end if;

  if new.operational_status='cancelled' then
    new.recipe_snapshot := null;
    select * into original from public.pos_order_items i
    where i.id=new.replacement_for_item_id and i.order_id=new.order_id
      and i.menu_item_source_key is not distinct from new.menu_item_source_key and i.recipe_snapshot is not null;
    if found then
      new.recipe_snapshot := original.recipe_snapshot;
      new.unit_price := original.unit_price;
    end if;
  else
    if new.recipe_snapshot is not null and (new.recipe_snapshot->'option_codes') is null then
      raise exception 'Envía los códigos de las opciones';
    end if;
    new.recipe_snapshot := public.inventory_build_pos_recipe(new.menu_item_source_key,new.recipe_snapshot->'option_codes');
    if new.recipe_snapshot is not null then new.unit_price := (new.recipe_snapshot->>'unit_price')::numeric; end if;
  end if;
  if new.recipe_snapshot is not null then new.total_price := new.unit_price*new.quantity; end if;
  return new;
end;
$$;
revoke all on function public.inventory_snapshot_pos_recipe() from public,anon,authenticated;

create trigger inventory_snapshot_pos_recipe
before insert or update of recipe_snapshot,menu_item_source_key,unit_price,total_price,quantity on public.pos_order_items
for each row execute function public.inventory_snapshot_pos_recipe();

create function public.pos_add_recipe_item(p_order_id uuid, p_product_key text, p_quantity integer, p_notes text, p_option_codes jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ord public.pos_orders;
  product public.menu_items;
  line public.pos_order_items;
  snapshot jsonb;
  next_round integer;
  actor text := public.inventory_actor_email();
begin
  if not public.is_pos_staff() or p_quantity is null or p_quantity<1 then raise exception 'Solicitud de producto inválida'; end if;
  perform pg_advisory_xact_lock(9272026,1);
  select * into ord from public.pos_orders where id=p_order_id for update;
  if not found or ord.closed_at is not null or not exists(
    select 1 from public.pos_sales_sessions where id=ord.sales_session_id and status='open'
  ) then raise exception 'El pedido debe estar abierto en una jornada activa'; end if;
  select * into product from public.menu_items where source_key=p_product_key and disponible;
  if not found then raise exception 'Producto no disponible'; end if;
  snapshot := public.inventory_build_pos_recipe(p_product_key,coalesce(p_option_codes,'[]'::jsonb));
  p_notes := btrim(coalesce(p_notes,''));

  select * into line from public.pos_order_items
    where order_id=ord.id and menu_item_source_key=p_product_key and operational_status='draft'
      and recipe_snapshot=snapshot and btrim(notes)=p_notes order by service_round,id limit 1 for update;
  if found then
    update public.pos_order_items set quantity=quantity+p_quantity, updated_by_email=actor
    where id=line.id returning * into line;
  else
    select coalesce(max(service_round),0)+1 into next_round from public.pos_order_items where order_id=ord.id;
    insert into public.pos_order_items(order_id,menu_item_source_key,product_name,product_slug,prep_area,quantity,unit_price,
      total_price,service_round,operational_status,financial_status,notes,created_by_email,updated_by_email,recipe_snapshot)
    values(ord.id,p_product_key,product.name,product.slug,
      case when lower(btrim(product.tipo))='comida' then 'kitchen' else 'bar' end,
      p_quantity,0,0,next_round,'draft','pending_payment',p_notes,actor,actor,
      jsonb_build_object('option_codes',coalesce(p_option_codes,'[]'::jsonb))) returning * into line;
  end if;
  return to_jsonb(line);
end;
$$;
revoke all on function public.pos_add_recipe_item(uuid,text,integer,text,jsonb) from public,anon;
grant execute on function public.pos_add_recipe_item(uuid,text,integer,text,jsonb) to authenticated;

-- Inventory administration uses the existing sections, commands and import audit.
alter function public.inventory_read(text,text,text[]) rename to inventory_read_before_recipe_options;
revoke all on function public.inventory_read_before_recipe_options(text,text,text[]) from public,anon,authenticated;
create function public.inventory_read(requested_usage_type text, requested_area text, requested_sections text[]) returns jsonb
language sql stable security definer set search_path = '' as $$
  select public.inventory_read_before_recipe_options(requested_usage_type,requested_area,requested_sections)
    || case when (requested_sections is null or 'recipes'=any(requested_sections)) and public.inventory_can_configure()
      then jsonb_build_object('option_groups',public.inventory_recipe_groups(null,true)) else '{}'::jsonb end;
$$;
revoke all on function public.inventory_read(text,text,text[]) from public,anon;
grant execute on function public.inventory_read(text,text,text[]) to authenticated;

create or replace function public.inventory_read(requested_usage_type text default null, requested_area text default null) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select public.inventory_read(requested_usage_type,requested_area,null::text[]);
$$;

create function public.inventory_option_preview_record(kind text, key jsonb, label text, previous jsonb, proposed jsonb)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('kind',kind,'key',key,'label',label,
    'status',case when previous is null then 'new'
      when previous @> proposed then 'unchanged' else 'updated' end,
    'fields',public.inventory_import_field_changes(coalesce(previous,'{}'::jsonb),proposed));
$$;
revoke all on function public.inventory_option_preview_record(text,jsonb,text,jsonb,jsonb) from public,anon,authenticated;

create function public.inventory_preview_recipe_options(payload jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  groups jsonb := coalesce(payload->'option_groups','[]'::jsonb);
  options jsonb := coalesce(payload->'menu_options','[]'::jsonb);
  components jsonb := coalesce(payload->'option_consumption','[]'::jsonb);
  records jsonb := '[]';
  errors jsonb := '[]';
  entry jsonb;
  code_value text;
  name_value text;
  menu_name text;
  parent_code text;
  affected_group text;
  item public.inventory_items;
  current_group public.inventory_menu_option_groups;
  current_option public.inventory_menu_options;
  current_component public.inventory_menu_option_components;
  article jsonb;
  area_codes text[];
  active_options integer;
  minimum integer;
begin
  if jsonb_typeof(groups)<>'array' or jsonb_typeof(options)<>'array' or jsonb_typeof(components)<>'array' then
    raise exception 'Formato inválido para las opciones de receta';
  end if;
  if exists(select 1 from jsonb_array_elements(groups) g group by g->>'code' having count(*)>1)
    or exists(select 1 from jsonb_array_elements(options) o group by o->>'code' having count(*)>1)
    or exists(select 1 from jsonb_array_elements(components) c group by c->>'option_code',c->>'item_code' having count(*)>1) then
    return jsonb_build_object('records',records,'errors',jsonb_build_array('Hay códigos o componentes de opciones duplicados.'));
  end if;

  for entry in select value from jsonb_array_elements(groups) loop
    code_value := coalesce(entry->>'code','');
    name_value := btrim(coalesce(entry->>'name',''));
    parent_code := entry->>'menu_item_source_key';
    select name into menu_name from public.menu_items where source_key=parent_code;
    if code_value !~ '^[A-Z0-9_-]+$' or name_value='' or menu_name is null
       or not public.inventory_import_fields_valid(entry,array['min_selections','max_selections','sort_order'],array['active'])
       or coalesce(entry->>'min_selections','') !~ '^[0-9]{1,9}$' or coalesce(entry->>'max_selections','') !~ '^[0-9]{1,9}$'
       or coalesce(entry->>'sort_order','0') !~ '^[0-9]{1,9}$' then
      errors := errors || jsonb_build_array('Grupo inválido o producto inexistente: '||code_value);
      continue;
    end if;
    if (entry->>'max_selections')::int < greatest((entry->>'min_selections')::int,1) then
      errors := errors || jsonb_build_array('El máximo del grupo es inválido: '||code_value);
      continue;
    end if;
    select * into current_group from public.inventory_menu_option_groups where code=code_value;
    if found and current_group.menu_item_source_key is distinct from parent_code then
      errors := errors || jsonb_build_array('El código de grupo ya pertenece a otro producto: '||code_value);
      continue;
    end if;
    records := records || public.inventory_option_preview_record('option_group',jsonb_build_array(code_value),
      menu_name||' — '||name_value,
      case when current_group.code is not null then to_jsonb(current_group) end,
      jsonb_build_object('name',name_value,'min_selections',(entry->>'min_selections')::int,
        'max_selections',(entry->>'max_selections')::int,'sort_order',coalesce((entry->>'sort_order')::int,0),
        'active',coalesce((entry->>'active')::boolean,current_group.active,true)));
  end loop;

  for entry in select value from jsonb_array_elements(options) loop
    code_value := coalesce(entry->>'code','');
    name_value := btrim(coalesce(entry->>'name',''));
    parent_code := entry->>'group_code';
    if code_value !~ '^[A-Z0-9_-]+$' or name_value=''
       or not public.inventory_import_fields_valid(entry,array['additional_price','sort_order'],array['active'])
       or coalesce(entry->>'sort_order','0') !~ '^[0-9]{1,9}$'
       or not (exists(select 1 from public.inventory_menu_option_groups where code=parent_code)
          or exists(select 1 from jsonb_array_elements(groups) g where g->>'code'=parent_code)) then
      errors := errors || jsonb_build_array('Opción inválida o grupo inexistente: '||code_value);
      continue;
    end if;
    if coalesce((entry->>'additional_price')::numeric,0) not between 0 and 999999999999
       or trunc((entry->>'additional_price')::numeric) <> (entry->>'additional_price')::numeric then
      errors := errors || jsonb_build_array('Precio adicional inválido: '||code_value);
      continue;
    end if;
    select * into current_option from public.inventory_menu_options where code=code_value;
    if found and current_option.group_code is distinct from parent_code then
      errors := errors || jsonb_build_array('El código de opción ya pertenece a otro grupo: '||code_value);
      continue;
    end if;
    records := records || public.inventory_option_preview_record('menu_option',jsonb_build_array(code_value),
      parent_code||' — '||name_value, case when current_option.code is not null then to_jsonb(current_option) end,
      jsonb_build_object('name',name_value,'additional_price',coalesce((entry->>'additional_price')::numeric,0),
        'sort_order',coalesce((entry->>'sort_order')::int,0),'active',coalesce((entry->>'active')::boolean,current_option.active,true)));
  end loop;

  for entry in select value from jsonb_array_elements(components) loop
    code_value := coalesce(entry->>'item_code','');
    parent_code := coalesce(entry->>'option_code','');
    if not public.inventory_import_fields_valid(entry,array['quantity_base'],array['controls_inventory'])
       or entry->>'quantity_base' is null
       or not (exists(select 1 from public.inventory_menu_options where code=parent_code)
          or exists(select 1 from jsonb_array_elements(options) o where o->>'code'=parent_code)) then
      errors := errors || jsonb_build_array('Componente inválido u opción inexistente: '||parent_code||' / '||code_value);
      continue;
    end if;
    select * into item from public.inventory_items where import_code=code_value;
    select value into article from jsonb_array_elements(coalesce(payload->'articles','[]'::jsonb)) where value->>'code'=code_value;
    if article is not null then
      begin
        area_codes := public.inventory_resolve_area_codes(article->>'area',item.id is null);
      exception when others then
        errors := errors || jsonb_build_array(code_value||': '||sqlerrm);
        continue;
      end;
    else
      select array_agg(area) into area_codes from public.inventory_item_areas where item_id=item.id;
    end if;
    if (item.id is null and article is null)
       or coalesce(article->>'usage_type',item.usage_type,'consumable')<>'consumable'
       or not coalesce(area_codes && array['bar','kitchen'],false)
       or entry->>'unit' is distinct from coalesce(article->>'base_unit',item.base_unit)
       or (entry->>'quantity_base')::numeric not between 0.001 and 999999999999999.999
       or round((entry->>'quantity_base')::numeric,3) <> (entry->>'quantity_base')::numeric then
      errors := errors || jsonb_build_array('Artículo, unidad o cantidad inválida: '||parent_code||' / '||code_value);
      continue;
    end if;
    select * into current_component from public.inventory_menu_option_components
      where option_code=parent_code and item_id=item.id;
    records := records || public.inventory_option_preview_record('option_component',jsonb_build_array(parent_code,code_value),
      parent_code||' — '||coalesce(article->>'name',item.name),
      case when current_component.item_id is not null then to_jsonb(current_component) end,
      jsonb_build_object('quantity_base',(entry->>'quantity_base')::numeric,
        'controls_inventory',coalesce((entry->>'controls_inventory')::boolean,current_component.controls_inventory,true)));
  end loop;

  if errors='[]'::jsonb then
    for affected_group in select value->>'code' from jsonb_array_elements(groups)
      union select value->>'group_code' from jsonb_array_elements(options)
    loop
      select * into current_group from public.inventory_menu_option_groups where code=affected_group;
      select value into entry from jsonb_array_elements(groups) where value->>'code'=affected_group;
      if not coalesce((entry->>'active')::boolean,current_group.active,true) then continue; end if;
      minimum := coalesce((entry->>'min_selections')::int,current_group.min_selections);
      select count(*) into active_options from (
        select coalesce((o->>'active')::boolean,stored.active,true) as active from jsonb_array_elements(options) o
          left join public.inventory_menu_options stored on stored.code=o->>'code' where o->>'group_code'=affected_group
        union all
        select stored.active from public.inventory_menu_options stored where stored.group_code=affected_group
          and not exists(select 1 from jsonb_array_elements(options) o where o->>'code'=stored.code)
      ) choices where active;
      if minimum>active_options then
        errors := errors || jsonb_build_array('El grupo no tiene suficientes opciones activas para su mínimo: '||affected_group);
      end if;
    end loop;
  end if;
  return jsonb_build_object('records',records,'errors',errors);
end;
$$;
revoke all on function public.inventory_preview_recipe_options(jsonb) from public,anon,authenticated;

create function public.inventory_apply_recipe_options(payload jsonb, replace_components boolean) returns void
language plpgsql set search_path = '' as $$
begin
  insert into public.inventory_menu_option_groups(code,menu_item_source_key,name,min_selections,max_selections,sort_order,active)
    select g->>'code',g->>'menu_item_source_key',btrim(g->>'name'),(g->>'min_selections')::int,(g->>'max_selections')::int,
      coalesce((g->>'sort_order')::int,0),coalesce((g->>'active')::boolean,old.active,true)
    from jsonb_array_elements(coalesce(payload->'option_groups','[]')) g
      left join public.inventory_menu_option_groups old on old.code=g->>'code'
    on conflict(code) do update set name=excluded.name,min_selections=excluded.min_selections,
      max_selections=excluded.max_selections,sort_order=excluded.sort_order,active=excluded.active
    where (inventory_menu_option_groups.name,inventory_menu_option_groups.min_selections,inventory_menu_option_groups.max_selections,
      inventory_menu_option_groups.sort_order,inventory_menu_option_groups.active)
      is distinct from (excluded.name,excluded.min_selections,excluded.max_selections,excluded.sort_order,excluded.active);

  insert into public.inventory_menu_options(code,group_code,name,additional_price,sort_order,active)
    select o->>'code',o->>'group_code',btrim(o->>'name'),coalesce((o->>'additional_price')::numeric,0),
      coalesce((o->>'sort_order')::int,0),coalesce((o->>'active')::boolean,old.active,true)
    from jsonb_array_elements(coalesce(payload->'menu_options','[]')) o
      left join public.inventory_menu_options old on old.code=o->>'code'
    on conflict(code) do update set name=excluded.name,additional_price=excluded.additional_price,
      sort_order=excluded.sort_order,active=excluded.active
    where (inventory_menu_options.name,inventory_menu_options.additional_price,inventory_menu_options.sort_order,inventory_menu_options.active)
      is distinct from (excluded.name,excluded.additional_price,excluded.sort_order,excluded.active);

  insert into public.inventory_menu_option_components(option_code,item_id,quantity_base,controls_inventory)
    select c->>'option_code',i.id,(c->>'quantity_base')::numeric,
      coalesce((c->>'controls_inventory')::boolean,old.controls_inventory,true)
    from jsonb_array_elements(coalesce(payload->'option_consumption','[]')) c
      join public.inventory_items i on i.import_code=c->>'item_code'
      left join public.inventory_menu_option_components old on old.option_code=c->>'option_code' and old.item_id=i.id
    on conflict(option_code,item_id) do update set quantity_base=excluded.quantity_base,controls_inventory=excluded.controls_inventory
    where (inventory_menu_option_components.quantity_base,inventory_menu_option_components.controls_inventory)
      is distinct from (excluded.quantity_base,excluded.controls_inventory);

  if replace_components then
    delete from public.inventory_menu_option_components c using public.inventory_items i
    where i.id=c.item_id
      and exists(select 1 from jsonb_array_elements(payload->'menu_options') o where o->>'code'=c.option_code)
      and not exists(select 1 from jsonb_array_elements(payload->'option_consumption') v
        where v->>'option_code'=c.option_code and v->>'item_code'=i.import_code);
  end if;
end;
$$;
revoke all on function public.inventory_apply_recipe_options(jsonb,boolean) from public,anon,authenticated;

alter function public.inventory_command(uuid,jsonb) rename to inventory_command_before_recipe_options;
do $migration$
begin
  execute replace(pg_get_functiondef('public.inventory_command_before_recipe_options(uuid,jsonb)'::regprocedure),
    'inventory_command.request_id','inventory_command_before_recipe_options.request_id');
end;
$migration$;
revoke all on function public.inventory_command_before_recipe_options(uuid,jsonb) from public,anon,authenticated;
create function public.inventory_command(request_id uuid, payload jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  previous public.inventory_command_audit;
  actor text := public.inventory_actor_email();
  product_key text := payload->>'menu_item_source_key';
  preview jsonb;
  result jsonb;
begin
  if payload->>'action' is distinct from 'save_recipe_options' then
    return public.inventory_command_before_recipe_options(request_id,payload);
  end if;
  if request_id is null or not public.inventory_can_configure() then raise exception 'Solo administración configura las opciones'; end if;
  perform pg_advisory_xact_lock(9272026,5);
  select * into previous from public.inventory_command_audit a where a.request_id=inventory_command.request_id;
  if found then
    if previous.actor is distinct from actor or previous.payload is distinct from payload then
      raise exception 'La solicitud ya existe con otros datos';
    end if;
    return previous.result;
  end if;
  if product_key is null or public.inventory_recipe_groups(product_key,true) is distinct from payload->'expected_groups' then
    raise exception 'Las opciones cambiaron. Vuelve a abrir la configuración del producto.';
  end if;
  if exists(select 1 from jsonb_array_elements(payload->'option_groups') g where g->>'menu_item_source_key' is distinct from product_key)
     or exists(select 1 from jsonb_array_elements(payload->'menu_options') o
       where not exists(select 1 from jsonb_array_elements(payload->'option_groups') g where g->>'code'=o->>'group_code'))
     or exists(select 1 from jsonb_array_elements(payload->'option_consumption') c
       where not exists(select 1 from jsonb_array_elements(payload->'menu_options') o where o->>'code'=c->>'option_code')) then
    raise exception 'La configuración contiene opciones de otro producto';
  end if;
  preview := public.inventory_preview_recipe_options(payload - 'articles');
  if preview->'errors'<>'[]'::jsonb then raise exception 'Opciones inválidas: %',preview->'errors'; end if;
  perform public.inventory_apply_recipe_options(payload,true);
  result := public.inventory_recipe_groups(product_key,true);
  insert into public.inventory_command_audit(request_id,actor,payload,result) values(request_id,actor,payload,result);
  return result;
end;
$$;
revoke all on function public.inventory_command(uuid,jsonb) from public,anon;
grant execute on function public.inventory_command(uuid,jsonb) to authenticated;

alter function public.inventory_import_preview(jsonb) rename to inventory_import_preview_before_recipe_options;
revoke all on function public.inventory_import_preview_before_recipe_options(jsonb) from public,anon,authenticated;
create function public.inventory_import_preview(payload jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  preview jsonb := public.inventory_import_preview_before_recipe_options(payload);
  option_preview jsonb;
  invalid_articles jsonb;
begin
  select coalesce(jsonb_agg('Artículo '||(article->>'code')||': conserva la unidad base, el tipo consumible y el área operativa de las opciones asociadas.'), '[]'::jsonb)
    into invalid_articles
    from jsonb_array_elements(payload->'articles') article
    join public.inventory_items i on i.import_code=article->>'code'
    where preview->'errors'='[]'::jsonb
      and exists(select 1 from public.inventory_menu_option_components c where c.item_id=i.id)
      and (i.base_unit is distinct from article->>'base_unit'
        or coalesce(article->>'usage_type','consumable')<>'consumable'
        or not exists(select 1 from jsonb_array_elements(preview->'records') r where r->>'kind'='article' and r->'key'->>0=i.import_code
          and public.inventory_resolve_area_codes(article->>'area',false) && array['bar','kitchen']));
  preview := jsonb_set(preview,'{errors}',(preview->'errors')||invalid_articles);
  if payload ?| array['option_groups','menu_options','option_consumption'] then
    option_preview := public.inventory_preview_recipe_options(payload);
    preview := preview || jsonb_build_object('records',(preview->'records')||(option_preview->'records'),
      'errors',(preview->'errors')||(option_preview->'errors'));
  end if;
  return preview;
end;
$$;
revoke all on function public.inventory_import_preview(jsonb) from public,anon;
grant execute on function public.inventory_import_preview(jsonb) to authenticated;

alter function public.inventory_import_commit(uuid,text,jsonb,jsonb) rename to inventory_import_commit_before_recipe_options;
do $migration$
begin
  execute replace(pg_get_functiondef('public.inventory_import_commit_before_recipe_options(uuid,text,jsonb,jsonb)'::regprocedure),
    'inventory_import_commit.request_id','inventory_import_commit_before_recipe_options.request_id');
end;
$migration$;
revoke all on function public.inventory_import_commit_before_recipe_options(uuid,text,jsonb,jsonb) from public,anon,authenticated;
create function public.inventory_import_commit(request_id uuid, fingerprint text, payload jsonb, expected_preview jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  previous public.inventory_import_batches;
  result jsonb;
  with_options boolean := payload ?| array['option_groups','menu_options','option_consumption'];
begin
  if not with_options then
    return public.inventory_import_commit_before_recipe_options(request_id,fingerprint,payload,expected_preview);
  end if;
  if request_id is null or not public.inventory_can_configure() then raise exception 'Solo administración puede importar inventario'; end if;
  perform pg_advisory_xact_lock(9272026,5);
  perform pg_advisory_xact_lock(9272026,7);
  select * into previous from public.inventory_import_batches b where b.request_id=inventory_import_commit.request_id;
  if found then
    if previous.actor is distinct from public.inventory_actor_email() or previous.payload is distinct from payload
      or previous.fingerprint is distinct from fingerprint then raise exception 'La importación ya existe con otros datos'; end if;
    return previous.result;
  end if;
  if expected_preview is distinct from public.inventory_import_preview(payload) then
    raise exception 'La configuración cambió después de la vista previa. Vuelve a revisar el archivo antes de confirmar.';
  end if;
  result := public.inventory_import_commit_before_recipe_options(request_id,fingerprint,payload,expected_preview);
  perform public.inventory_apply_recipe_options(payload,false);
  return result;
end;
$$;
revoke all on function public.inventory_import_commit(uuid,text,jsonb,jsonb) from public,anon;
grant execute on function public.inventory_import_commit(uuid,text,jsonb,jsonb) to authenticated;

create or replace function public.inventory_import_commit(request_id uuid, fingerprint text, payload jsonb) returns jsonb
language sql security invoker set search_path = '' as $$
  select public.inventory_import_commit(request_id,fingerprint,payload,null);
$$;

alter function public.inventory_export_configuration() rename to inventory_export_before_recipe_options;
revoke all on function public.inventory_export_before_recipe_options() from public,anon,authenticated;
create function public.inventory_export_configuration() returns jsonb
language sql stable security definer set search_path = '' as $$
  select public.inventory_export_before_recipe_options() || jsonb_build_object(
    'option_groups',coalesce((select jsonb_agg(to_jsonb(g) order by g.menu_item_source_key,g.sort_order,g.code)
      from public.inventory_menu_option_groups g),'[]'::jsonb),
    'menu_options',coalesce((select jsonb_agg(to_jsonb(o) order by o.group_code,o.sort_order,o.code)
      from public.inventory_menu_options o),'[]'::jsonb),
    'option_consumption',coalesce((select jsonb_agg(jsonb_build_object(
      'option_code',c.option_code,'item_code',i.import_code,'unit',i.base_unit,
      'quantity_base',c.quantity_base,'controls_inventory',c.controls_inventory)
      order by c.option_code,i.import_code)
      from public.inventory_menu_option_components c join public.inventory_items i on i.id=c.item_id),'[]'::jsonb));
$$;
revoke all on function public.inventory_export_configuration() from public,anon;
grant execute on function public.inventory_export_configuration() to authenticated;

create function public.inventory_guard_option_item_area() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.area in ('bar','kitchen') and exists(select 1 from public.inventory_menu_option_components where item_id=old.item_id)
    and not exists(select 1 from public.inventory_item_areas where item_id=old.item_id and area in ('bar','kitchen')) then
    raise exception 'Un artículo asociado a opciones debe conservar Barra o Cocina';
  end if;
  return null;
end;
$$;
revoke all on function public.inventory_guard_option_item_area() from public,anon,authenticated;
create constraint trigger inventory_guard_option_item_area
after delete or update on public.inventory_item_areas deferrable initially deferred
for each row execute function public.inventory_guard_option_item_area();

create trigger inventory_option_groups_realtime after insert or update or delete on public.inventory_menu_option_groups
for each row execute function public.inventory_emit_realtime_event('configuration');
create trigger inventory_options_realtime after insert or update or delete on public.inventory_menu_options
for each row execute function public.inventory_emit_realtime_event('configuration');
create trigger inventory_option_components_realtime after insert or update or delete on public.inventory_menu_option_components
for each row execute function public.inventory_emit_realtime_event('configuration');


-- Extend the existing delivery, void and printing transactions.
create or replace function public.inventory_deliver_pos_item(item_id uuid, direct_delivery boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare actor text:=public.inventory_actor_email(); line public.pos_order_items; ord public.pos_orders; v_consumption_id uuid; component record; allowed text[]; cost_state public.inventory_item_valuations; valuation jsonb; consumption_line_id uuid; operational_cost numeric; operational_value_delta numeric;
begin
  if not public.inventory_is_active_staff() then raise exception 'Acceso operativo denegado'; end if;
  perform pg_advisory_xact_lock(9272026,1);
  perform pg_advisory_xact_lock(hashtext(item_id::text));
  select * into line from public.pos_order_items where id=item_id for update;
  if not found then raise exception 'Producto del pedido inexistente'; end if;
  if line.operational_status='delivered' then return to_jsonb(line); end if;
  if line.operational_status='cancelled' then raise exception 'La linea esta cancelada'; end if;
  allowed:=case when direct_delivery then array['sent','pending_preparation','in_process','ready','picking_up'] else array['ready','picking_up'] end;
  if not line.operational_status=any(allowed) then raise exception 'La linea no esta lista para esta entrega'; end if;
  if direct_delivery and not exists(select 1 from public.pos_operational_flow_settings f where f.area=line.prep_area and f.use_direct_delivery) then raise exception 'La entrega directa no esta habilitada para esta area'; end if;
  select * into ord from public.pos_orders where id=line.order_id;
  insert into public.inventory_pos_consumptions(pos_order_item_id,order_id,sales_session_id,menu_item_source_key,menu_quantity,recipe_control_mode,consumed_by)
    values(line.id,line.order_id,ord.sales_session_id,line.menu_item_source_key,line.quantity,case when line.recipe_snapshot is null then (select control_mode from public.inventory_menu_tracking where menu_item_source_key=line.menu_item_source_key) else line.recipe_snapshot->>'control_mode' end,actor)
    on conflict(pos_order_item_id) do update set pos_order_item_id=excluded.pos_order_item_id returning id into v_consumption_id;
  for component in
    select r.item_id,r.quantity_base,i.name,i.base_unit,i.tracking_started_at
    from public.inventory_menu_recipe_components r join public.inventory_items i on i.id=r.item_id
    where line.recipe_snapshot is null and r.menu_item_source_key=line.menu_item_source_key
      and r.active and r.controls_inventory and i.active and i.usage_type='consumable'
    union all
    select c.item_id,sum(c.quantity_base),min(c.name),min(c.base_unit),i.tracking_started_at
    from jsonb_to_recordset(line.recipe_snapshot->'components')
      as c(item_id uuid,quantity_base numeric,controls_inventory boolean,inventory_active boolean,name text,base_unit text)
    join public.inventory_items i on i.id=c.item_id
    where c.controls_inventory and c.inventory_active
    group by c.item_id,i.tracking_started_at
    order by item_id
  loop
    insert into public.inventory_item_valuations(item_id,current_quantity) values(component.item_id,coalesce((select sum(m.quantity_delta) from public.inventory_movements m where m.item_id=component.item_id),0)) on conflict on constraint inventory_item_valuations_pkey do nothing;
    select * into cost_state from public.inventory_item_valuations where inventory_item_valuations.item_id=component.item_id for update;
    operational_cost:=case when component.tracking_started_at is null then null else cost_state.last_unit_cost end;
    operational_value_delta:=case when operational_cost is null then null else round(-(component.quantity_base*line.quantity)*operational_cost,6) end;
    insert into public.inventory_pos_consumption_lines(consumption_id,item_id,item_name_snapshot,base_unit_snapshot,quantity_per_menu_unit_snapshot,quantity_consumed,average_unit_cost_snapshot,last_unit_cost_snapshot,tracked_cost)
      values(v_consumption_id,component.item_id,component.name,component.base_unit,component.quantity_base,component.quantity_base*line.quantity,
        case when component.tracking_started_at is null then null else cost_state.average_unit_cost end,operational_cost,
        case when operational_cost is null then null else round(component.quantity_base*line.quantity*operational_cost,6) end)
      returning id into consumption_line_id;
    if component.tracking_started_at is not null then
      valuation:=public.inventory_apply_valuation(component.item_id,-(component.quantity_base*line.quantity),null,'outgoing');
      insert into public.inventory_movements(operation_key,item_id,movement_type,quantity_delta,base_unit_snapshot,reason,actor,sales_session_id,order_id,order_item_id,consumption_line_id,metadata,unit_cost_snapshot,tracked_value_delta,quantity_balance_after,average_unit_cost_after,inventory_value_after)
      values('pos:'||line.id||':'||consumption_line_id,component.item_id,'pos_consumption',-(component.quantity_base*line.quantity),component.base_unit,'Entrega POS',actor,ord.sales_session_id,line.order_id,line.id,consumption_line_id,
        jsonb_build_object('menu_item_source_key',line.menu_item_source_key,'quantity_per_menu_unit',component.quantity_base,'menu_quantity',line.quantity,'cost_basis','last_actual_purchase'),operational_cost,
        operational_value_delta,(valuation->>'quantity_balance_after')::numeric,(valuation->>'average_unit_cost_after')::numeric,(valuation->>'inventory_value_after')::numeric);
    end if;
  end loop;
  update public.pos_order_items set operational_status='delivered',delivered_at=now(),delivered_by_email=actor,ready_at=coalesce(ready_at,now()),updated_by_email=actor where id=line.id returning * into line;
  insert into public.pos_order_status_logs(order_id,order_item_id,event_type,actor_email,after_data,notes) values(line.order_id,line.id,case when direct_delivery then 'item_direct_delivered' else 'item_delivered' end,actor,to_jsonb(line),'Entrega, cantidad y ultimo costo real de inventario atomicos');
  return to_jsonb(line);
end;
$$;

create or replace function public.inventory_get_pos_consumption(item_id uuid, void_quantity integer default 1) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare line public.pos_order_items; result jsonb;
begin
  if not public.inventory_can_manage() then raise exception 'Acceso denegado'; end if;
  if void_quantity<1 then raise exception 'Cantidad de anulacion invalida'; end if;
  select * into line from public.pos_order_items where id=item_id;
  if not found or line.operational_status<>'delivered' then return jsonb_build_object('item_id',item_id,'lines','[]'::jsonb); end if;
  select jsonb_build_object('item_id',line.id,'product_name',line.product_name,'void_quantity',void_quantity,'lines',coalesce(jsonb_agg(jsonb_build_object(
    'consumption_line_id',cl.id,'item_id',cl.item_id,'item_name',cl.item_name_snapshot,'base_unit',cl.base_unit_snapshot,
    'quantity',cl.quantity_per_menu_unit_snapshot*void_quantity,
    'already_resolved',cl.returned_quantity+cl.waste_quantity+cl.courtesy_quantity+cl.internal_quantity+cl.client_consumed_quantity
  ) order by cl.item_name_snapshot),'[]'::jsonb)) into result
  from public.inventory_pos_consumptions c
  join public.inventory_pos_consumption_lines cl on cl.consumption_id=c.id
  where c.pos_order_item_id=line.id
    and cl.quantity_per_menu_unit_snapshot is not null
    and cl.quantity_per_menu_unit_snapshot>0
    and exists(select 1 from public.inventory_movements m where m.consumption_line_id=cl.id and m.movement_type='pos_consumption');
  return result;
end;
$$;

-- C. Resolve courtesy separately while retaining the existing cost snapshots and idempotency contract.
create or replace function public.inventory_void_processed_item(request_id uuid, payload jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare actor text:=public.inventory_actor_email(); previous public.inventory_command_audit; line public.pos_order_items; cancelled public.pos_order_items; active_line public.pos_order_items; void_qty integer; reason text; next_total numeric; paid numeric; resolution jsonb; classification text; cl public.inventory_pos_consumption_lines; required_qty numeric; returned_qty numeric; waste_qty numeric; courtesy_qty numeric; internal_qty numeric; client_qty numeric; result jsonb; valuation jsonb; original_unit_cost numeric;
begin
  if request_id is null or not public.inventory_can_manage() then raise exception 'Acceso denegado para anular producto'; end if;
  reason:=nullif(trim(payload->>'reason'),''); void_qty:=coalesce((payload->>'void_quantity')::integer,1);
  if reason is null or void_qty<1 then raise exception 'Motivo y cantidad de anulacion obligatorios'; end if;
  perform pg_advisory_xact_lock(9272026,1);
  perform pg_advisory_xact_lock(9272026,5);
  select * into previous from public.inventory_command_audit a where a.request_id=inventory_void_processed_item.request_id;
  if found then if previous.actor<>actor or previous.payload<>payload then raise exception 'La solicitud ya existe con otros datos'; end if; return previous.result; end if;
  select * into line from public.pos_order_items where id=(payload->>'item_id')::uuid for update;
  if not found or line.operational_status in ('draft','sent','pending_preparation','cancelled') or void_qty>line.quantity then raise exception 'Producto no disponible para anulacion extraordinaria'; end if;
  select coalesce(sum(i.total_price),0)-line.unit_price*void_qty into next_total from public.pos_order_items i where i.order_id=line.order_id and i.operational_status<>'cancelled' and i.financial_status<>'cancelled';
  select coalesce(sum(p.amount_applied),0) into paid from public.pos_payments p where p.order_id=line.order_id and p.status='confirmed';
  if exists(select 1 from public.pos_payments p where p.order_id=line.order_id and p.status='pending') then raise exception 'Resuelve los pagos pendientes antes de anular'; end if;
  if paid>next_total then raise exception 'La anulacion dejaria la cuenta sobrepagada'; end if;
  if line.operational_status='delivered' then
    for cl in select x.* from public.inventory_pos_consumptions c join public.inventory_pos_consumption_lines x on x.consumption_id=c.id where c.pos_order_item_id=line.id and x.quantity_per_menu_unit_snapshot is not null and x.quantity_per_menu_unit_snapshot>0
      and exists(select 1 from public.inventory_movements m where m.consumption_line_id=x.id and m.movement_type='pos_consumption') for update of x loop
      required_qty:=cl.quantity_per_menu_unit_snapshot*void_qty;
      select value into resolution from jsonb_array_elements(coalesce(payload->'resolutions','[]'::jsonb)) where value->>'consumption_line_id'=cl.id::text;
      if resolution is null then raise exception 'Indica el destino de cada componente consumido'; end if;
      classification:=nullif(resolution->>'classification','');
      returned_qty:=coalesce((resolution->>'returned_quantity')::numeric,0);
      waste_qty:=coalesce((resolution->>'waste_quantity')::numeric,0);
      courtesy_qty:=coalesce((resolution->>'courtesy_quantity')::numeric,0);
      internal_qty:=coalesce((resolution->>'internal_quantity')::numeric,0);
      client_qty:=coalesce((resolution->>'client_consumed_quantity')::numeric,0);
      if least(returned_qty,waste_qty,courtesy_qty,internal_qty,client_qty)<0
        or returned_qty+waste_qty+courtesy_qty+internal_qty+client_qty<>required_qty
        or cl.returned_quantity+cl.waste_quantity+cl.courtesy_quantity+cl.internal_quantity+cl.client_consumed_quantity+required_qty>cl.quantity_consumed then
        raise exception 'La resolucion del componente no coincide con la cantidad anulada';
      end if;
      if classification is not null and not (
        (classification='returned' and returned_qty=required_qty and waste_qty=0 and courtesy_qty=0 and internal_qty=0 and client_qty=0)
        or (classification='waste' and returned_qty=0 and waste_qty=required_qty and courtesy_qty=0 and internal_qty=0 and client_qty=0)
        or (classification='courtesy' and returned_qty=0 and waste_qty=0 and courtesy_qty=required_qty and internal_qty=0 and client_qty=0)
        or (classification='internal' and returned_qty=0 and waste_qty=0 and courtesy_qty=0 and internal_qty=required_qty and client_qty=0)
      ) then raise exception 'La clasificacion no coincide con el destino del componente'; end if;
      if courtesy_qty>0 and classification is distinct from 'courtesy' then raise exception 'La cortesia requiere clasificacion explicita'; end if;
      update public.inventory_pos_consumption_lines set returned_quantity=returned_quantity+returned_qty,waste_quantity=waste_quantity+waste_qty,courtesy_quantity=courtesy_quantity+courtesy_qty,internal_quantity=internal_quantity+internal_qty,client_consumed_quantity=client_consumed_quantity+client_qty where id=cl.id;
      if returned_qty>0 then
        original_unit_cost:=coalesce(cl.last_unit_cost_snapshot,cl.average_unit_cost_snapshot);
        valuation:=public.inventory_apply_valuation(cl.item_id,returned_qty,original_unit_cost,'return');
        insert into public.inventory_movements(operation_key,item_id,movement_type,quantity_delta,base_unit_snapshot,reason,actor,sales_session_id,order_id,order_item_id,consumption_line_id,metadata,unit_cost_snapshot,tracked_value_delta,quantity_balance_after,average_unit_cost_after,inventory_value_after)
        select 'void:return:'||request_id||':'||cl.id,cl.item_id,'recoverable_return',returned_qty,cl.base_unit_snapshot,reason,actor,c.sales_session_id,c.order_id,line.id,cl.id,jsonb_build_object('resolved_quantity',returned_qty,'original_consumption_cost',cl.tracked_cost),original_unit_cost,(valuation->>'tracked_value_delta')::numeric,(valuation->>'quantity_balance_after')::numeric,(valuation->>'average_unit_cost_after')::numeric,(valuation->>'inventory_value_after')::numeric from public.inventory_pos_consumptions c where c.id=cl.consumption_id;
      end if;
      if waste_qty>0 then insert into public.inventory_movements(operation_key,item_id,movement_type,quantity_delta,base_unit_snapshot,reason,actor,order_id,order_item_id,consumption_line_id,metadata) values('void:waste:'||request_id||':'||cl.id,cl.item_id,'waste',0,cl.base_unit_snapshot,reason,actor,line.order_id,line.id,cl.id,jsonb_build_object('classified_quantity',waste_qty,'already_consumed',true,'classification','waste')); end if;
      if courtesy_qty>0 then insert into public.inventory_movements(operation_key,item_id,movement_type,quantity_delta,base_unit_snapshot,reason,actor,order_id,order_item_id,consumption_line_id,metadata) values('void:courtesy:'||request_id||':'||cl.id,cl.item_id,'courtesy_consumption',0,cl.base_unit_snapshot,reason,actor,line.order_id,line.id,cl.id,jsonb_build_object('classified_quantity',courtesy_qty,'already_consumed',true,'classification','courtesy')); end if;
      if internal_qty>0 then insert into public.inventory_movements(operation_key,item_id,movement_type,quantity_delta,base_unit_snapshot,reason,actor,order_id,order_item_id,consumption_line_id,metadata) values('void:internal:'||request_id||':'||cl.id,cl.item_id,'internal_consumption',0,cl.base_unit_snapshot,reason,actor,line.order_id,line.id,cl.id,jsonb_build_object('classified_quantity',internal_qty,'already_consumed',true,'classification','internal')); end if;
      resolution:=null;
    end loop;
  end if;
  if void_qty=line.quantity then
    update public.pos_order_items set cancellation_reason=reason,cancelled_at=now(),cancelled_by_email=actor,financial_status='cancelled',operational_status='cancelled',updated_by_email=actor where id=line.id returning * into cancelled; result:=jsonb_build_array(to_jsonb(cancelled));
  else
    update public.pos_order_items set quantity=quantity-void_qty,total_price=unit_price*(quantity-void_qty),updated_by_email=actor where id=line.id returning * into active_line;
    insert into public.pos_order_items(order_id,menu_item_source_key,product_name,product_slug,prep_area,quantity,unit_price,total_price,service_round,operational_status,financial_status,notes,replacement_for_item_id,created_by_email,updated_by_email,sent_at,preparation_started_at,ready_at,picking_up_at,picking_up_by_email,delivered_at,delivered_by_email,cancelled_at,cancelled_by_email,cancellation_reason)
      values(line.order_id,line.menu_item_source_key,line.product_name,line.product_slug,line.prep_area,void_qty,line.unit_price,line.unit_price*void_qty,line.service_round,'cancelled','cancelled',line.notes,line.id,actor,actor,line.sent_at,line.preparation_started_at,line.ready_at,line.picking_up_at,line.picking_up_by_email,line.delivered_at,line.delivered_by_email,now(),actor,reason) returning * into cancelled;
    result:=jsonb_build_array(to_jsonb(active_line),to_jsonb(cancelled));
  end if;
  update public.pos_orders o set financial_status=case when not exists(select 1 from public.pos_order_items i where i.order_id=o.id and i.operational_status<>'cancelled') then 'cancelled' when paid=0 then 'pending_payment' when paid>=next_total then 'paid_total' else 'partially_paid' end,updated_at=now() where o.id=line.order_id;
  insert into public.pos_order_status_logs(order_id,order_item_id,event_type,actor_email,before_data,after_data,notes) values(line.order_id,line.id,'item_voided_after_process',actor,to_jsonb(line),result,reason);
  insert into public.inventory_command_audit(request_id,actor,payload,result) values(request_id,actor,payload,result);
  return result;
end;
$$;

create or replace function public.send_pos_drafts_with_print_jobs(p_order_id uuid, p_session_id uuid, actor_email text)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare ord public.pos_orders; sent jsonb; area text; snapshot jsonb; key text;
begin
  perform pg_advisory_xact_lock(9272026,1);
  select * into ord from public.pos_orders where id=p_order_id for update;
  if not found then raise exception 'Pedido inexistente'; end if;
  perform 1 from public.pos_sales_sessions where id=p_session_id and status='open' for update;
  if not found then raise exception 'La jornada debe estar abierta'; end if;
  if ord.sales_session_id is distinct from p_session_id then raise exception 'El pedido no pertenece a la jornada activa'; end if;
  with updated as (
    update public.pos_order_items set operational_status='pending_preparation',sent_at=now(),updated_by_email=actor_email
    where order_id=p_order_id and operational_status='draft' returning *
  ) select jsonb_agg(to_jsonb(updated.*)) into sent from updated;
  if sent is null then raise exception 'No hay lineas en borrador para enviar a preparación'; end if;
  for area in select distinct x->>'prep_area' from jsonb_array_elements(sent) x loop
    select jsonb_build_object('area',area,'createdAt',now(),'orderId',ord.id,'orderNumber',upper(left(ord.id::text,4)),
      'server',coalesce(ord.assigned_staff_email,ord.opened_by_email),'table',coalesce(ord.table_code_snapshot,'—'),
      'items',jsonb_agg(jsonb_build_object('id',x->>'id','name',x->>'product_name','productKey',coalesce(x->>'menu_item_source_key',x->>'product_slug'),'selections',coalesce(x->'recipe_snapshot'->'selections','[]'::jsonb),'notes',coalesce(x->>'notes',''),'quantity',(x->>'quantity')::int)))
    into snapshot from jsonb_array_elements(sent) x where x->>'prep_area'=area;
    select 'preparation:'||ord.id||':'||area||':'||string_agg(x->>'id',',' order by x->>'id') into key from jsonb_array_elements(sent) x where x->>'prep_area'=area;
    insert into public.pos_preparation_print_jobs(order_id,sales_session_id,preparation_area,dedupe_key,ticket_snapshot)
    values(ord.id,p_session_id,area,key,snapshot) on conflict(dedupe_key) do nothing;
  end loop;
  return sent;
end;
$$;

create function public.pos_replace_recipe_item(p_item_id uuid, p_product_key text, p_quantity integer, p_notes text,
  p_option_codes jsonb, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  original public.pos_order_items;
  product public.menu_items;
  replacement public.pos_order_items;
  cancelled public.pos_order_items;
  area text;
  actor text := public.inventory_actor_email();
begin
  if not public.is_pos_staff() or p_quantity is null or p_quantity<1 or nullif(btrim(p_reason),'') is null then
    raise exception 'Solicitud de reemplazo inválida';
  end if;
  perform pg_advisory_xact_lock(9272026,1);
  select * into original from public.pos_order_items where id=p_item_id for update;
  if not found or original.operational_status not in ('draft','sent','pending_preparation') then
    raise exception 'La línea ya no se puede reemplazar';
  end if;
  select * into product from public.menu_items where source_key=p_product_key and disponible;
  if not found or product.precio_venta is null then raise exception 'Producto no disponible'; end if;
  area := case when lower(btrim(product.tipo))='comida' then 'kitchen' else 'bar' end;

  insert into public.pos_order_items(order_id,menu_item_source_key,product_name,product_slug,prep_area,quantity,unit_price,total_price,
    service_round,operational_status,financial_status,notes,replacement_for_item_id,sent_at,created_by_email,updated_by_email,recipe_snapshot)
  values(original.order_id,product.source_key,product.name,product.slug,area,p_quantity,product.precio_venta,p_quantity*product.precio_venta,
    original.service_round,original.operational_status,'pending_payment',btrim(coalesce(p_notes,'')),original.id,original.sent_at,
    actor,actor,case when p_option_codes is not null then jsonb_build_object('option_codes',p_option_codes) end)
  returning * into replacement;
  update public.pos_order_items set cancellation_reason=btrim(p_reason),cancelled_at=now(),cancelled_by_email=actor,
    financial_status='cancelled',operational_status='cancelled',updated_by_email=actor
    where id=original.id returning * into cancelled;
  return jsonb_build_object('original',to_jsonb(cancelled),'replacement',to_jsonb(replacement));
end;
$$;
revoke all on function public.pos_replace_recipe_item(uuid,text,integer,text,jsonb,text) from public,anon;
grant execute on function public.pos_replace_recipe_item(uuid,text,integer,text,jsonb,text) to authenticated;

create function public.pos_cancel_recipe_unit(p_item_id uuid, p_expected_quantity integer, p_expected_updated_at timestamptz, p_reason text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  original public.pos_order_items;
  remaining public.pos_order_items;
  cancelled public.pos_order_items;
  actor text := lower(auth.jwt()->>'email');
begin
  if not public.is_pos_staff() or nullif(btrim(p_reason),'') is null then raise exception 'Cancelación inválida'; end if;
  perform pg_advisory_xact_lock(9272026,1);
  select * into original from public.pos_order_items where id=p_item_id for update;
  if not found or original.operational_status not in ('draft','sent','pending_preparation')
    or original.quantity is distinct from p_expected_quantity or original.updated_at is distinct from p_expected_updated_at
    or original.recipe_snapshot is null then raise exception 'La línea cambió o ya no se puede cancelar'; end if;
  if original.quantity=1 then
    update public.pos_order_items set cancellation_reason=btrim(p_reason),cancelled_at=now(),cancelled_by_email=actor,
      operational_status='cancelled',financial_status='cancelled',updated_by_email=actor
      where id=original.id returning * into cancelled;
    return jsonb_build_array(to_jsonb(cancelled));
  end if;
  update public.pos_order_items set quantity=quantity-1,updated_by_email=actor where id=original.id returning * into remaining;
  insert into public.pos_order_items(order_id,menu_item_source_key,product_name,product_slug,prep_area,quantity,unit_price,total_price,
    service_round,operational_status,financial_status,notes,replacement_for_item_id,sent_at,
    cancelled_at,cancelled_by_email,cancellation_reason,created_by_email,updated_by_email)
  values(original.order_id,original.menu_item_source_key,original.product_name,original.product_slug,original.prep_area,1,
    original.unit_price,original.unit_price,original.service_round,'cancelled','cancelled',original.notes,original.id,
    original.sent_at,now(),actor,btrim(p_reason),actor,actor)
  returning * into cancelled;
  return jsonb_build_array(to_jsonb(remaining),to_jsonb(cancelled));
end;
$$;
revoke all on function public.pos_cancel_recipe_unit(uuid,integer,timestamptz,text) from public,anon;
grant execute on function public.pos_cancel_recipe_unit(uuid,integer,timestamptz,text) to authenticated;

commit;

