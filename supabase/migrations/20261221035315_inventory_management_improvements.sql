-- Update inventory configuration by its stable workbook keys.
begin;

create function public.inventory_import_field_changes(before_values jsonb, after_values jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('field', field, 'before', before_values->field, 'after', value) order by field), '[]')
  from jsonb_each(after_values) as entry(field, value)
  where before_values->field is distinct from value;
$$;

revoke all on function public.inventory_import_field_changes(jsonb,jsonb) from public,anon,authenticated;

create function public.inventory_import_fields_valid(row_data jsonb, numeric_fields text[], boolean_fields text[]) returns boolean
language sql immutable set search_path = '' as $$
  select not exists (
    select 1 from jsonb_each(row_data) entry(field,value)
    where (field=any(numeric_fields) and jsonb_typeof(value) not in ('number','null'))
       or (field=any(boolean_fields) and jsonb_typeof(value) not in ('boolean','null'))
  );
$$;

revoke all on function public.inventory_import_fields_valid(jsonb,text[],text[]) from public,anon,authenticated;

create or replace function public.inventory_import_preview(payload jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  article jsonb; presentation jsonb; recipe jsonb; effective_article jsonb;
  item public.inventory_items; existing_presentation public.inventory_purchase_presentations;
  component public.inventory_menu_recipe_components;
  area_codes text[]; current_areas text[]; next_usage text; item_unit text;
  article_code text; product_key text; product_name text; label text;
  quantity numeric(18,3); content numeric(18,3); suggested_cost numeric(18,2);
  minimum numeric(18,3); target numeric(18,3); controls boolean; next_active boolean;
  changes jsonb; records jsonb := '[]'; errors jsonb := '[]'; warnings jsonb := '[]';
  costs_without_count integer := 0; initial_counts integer := 0;
begin
  if payload is null or not public.inventory_can_configure() then
    raise exception 'Solo administración puede previsualizar importaciones de inventario';
  end if;
  if jsonb_typeof(payload->'articles') is distinct from 'array'
    or jsonb_typeof(payload->'presentations') is distinct from 'array'
    or jsonb_typeof(payload->'menu_consumption') is distinct from 'array' then
    raise exception 'Formato de importación inválido';
  end if;

  if exists(select 1 from jsonb_array_elements(payload->'articles') a group by upper(trim(a->>'code')) having count(*) > 1) then
    errors := errors || jsonb_build_array('Hay códigos de artículo duplicados en el archivo.');
  end if;
  if exists(select 1 from jsonb_array_elements(payload->'presentations') p group by upper(trim(p->>'item_code')), lower(trim(p->>'name')) having count(*) > 1) then
    errors := errors || jsonb_build_array('Hay presentaciones duplicadas en el archivo.');
  end if;
  if exists(select 1 from jsonb_array_elements(payload->'menu_consumption') r group by r->>'menu_item_source_key', upper(trim(r->>'item_code')) having count(*) > 1) then
    errors := errors || jsonb_build_array('Hay asociaciones de menú duplicadas en el archivo.');
  end if;
  if exists(select 1 from jsonb_array_elements(payload->'menu_consumption') r
    group by r->>'menu_item_source_key' having count(distinct r->>'control_mode') > 1) then
    errors := errors || jsonb_build_array('Cada producto del menú debe usar un solo tipo de control.');
  end if;

  for article in select value from jsonb_array_elements(payload->'articles') loop
    article_code := article->>'code';
    label := trim(article->>'name');
    next_usage := coalesce(article->>'usage_type','consumable');
    if coalesce(article_code,'') !~ '^[A-Z0-9_]+$' or nullif(label,'') is null then
      errors := errors || jsonb_build_array('Artículo inválido: código y nombre son obligatorios; el código admite A-Z, 0-9 y _.');
      continue;
    end if;
    if next_usage not in ('consumable','operational') or coalesce(article->>'base_unit','') not in ('unit','gram','milliliter') then
      errors := errors || jsonb_build_array('Artículo '||article_code||': unidad o tipo de uso inválido.');
      continue;
    end if;
    if not public.inventory_import_fields_valid(article,array['initial_quantity','initial_unit_cost','minimum_quantity','target_quantity'],array['active']) then
      errors := errors || jsonb_build_array('Artículo '||article_code||': cantidad, costo o estado inválido.');
      continue;
    end if;
    if coalesce((payload->>'configuration_only')::boolean,false)
      and (article->>'initial_quantity' is not null or article->>'initial_unit_cost' is not null) then
      errors := errors || jsonb_build_array('El Excel de configuración requiere existencia y costo inicial vacíos.');
      continue;
    end if;
    minimum := (article->>'minimum_quantity')::numeric;
    target := (article->>'target_quantity')::numeric;
    if (article->>'initial_quantity')::numeric < 0 or (article->>'initial_unit_cost')::numeric < 0
      or (article->>'minimum_quantity')::numeric < 0 or (article->>'target_quantity')::numeric < 0
      or (article->>'target_quantity')::numeric < (article->>'minimum_quantity')::numeric then
      errors := errors || jsonb_build_array('Artículo '||article_code||': cantidades o costos inválidos.');
      continue;
    end if;

    select * into item from public.inventory_items where import_code=article_code;
    begin
      area_codes := public.inventory_resolve_area_codes(article->>'area',item.id is null);
    exception when raise_exception then
      errors := errors || jsonb_build_array('Artículo '||article_code||': '||sqlerrm);
      continue;
    end;
    if item.id is not null then
      current_areas := array(select a.area from public.inventory_item_areas a where a.item_id=item.id order by a.area);
      area_codes := array(select code from unnest(area_codes) code order by code);
      if exists(select 1 from public.inventory_areas a where a.code=any(area_codes) and not a.active and not a.code=any(current_areas)) then
        errors := errors || jsonb_build_array('Artículo '||article_code||': solo puedes conservar áreas inactivas ya asignadas.');
        continue;
      end if;
      if (article->>'initial_quantity') is not null and item.tracking_started_at is not null then
        errors := errors || jsonb_build_array('Conflicto en artículo '||article_code||': ya tiene conteo inicial.');
        continue;
      end if;
      if item.base_unit is distinct from article->>'base_unit' and (
        item.tracking_started_at is not null
        or exists(select 1 from public.inventory_movements where item_id=item.id)
        or exists(select 1 from public.inventory_item_valuations where item_id=item.id)
        or exists(select 1 from public.inventory_receipt_lines where item_id=item.id)
        or exists(select 1 from public.inventory_submission_lines where item_id=item.id)
        or exists(select 1 from public.inventory_purchase_presentations where item_id=item.id)
        or exists(select 1 from public.inventory_menu_recipe_components where item_id=item.id)
      ) then
        errors := errors || jsonb_build_array('Artículo '||article_code||': la unidad base está en uso y no puede cambiarse.');
        continue;
      end if;
      if (next_usage='operational' or not (area_codes && array['bar','kitchen']::text[]))
        and exists(select 1 from public.inventory_menu_recipe_components where item_id=item.id and active) then
        errors := errors || jsonb_build_array('Artículo '||article_code||': una receta activa requiere un consumible de Barra o Cocina.');
        continue;
      end if;
    end if;

    if (item.id is null or lower(trim(item.name)) <> lower(label)) and (
      exists(select 1 from public.inventory_items i where i.id is distinct from item.id and lower(trim(i.name))=lower(label))
      or exists(select 1 from jsonb_array_elements(payload->'articles') other
        where other->>'code' <> article_code and lower(trim(other->>'name'))=lower(label))
    ) then
      errors := errors || jsonb_build_array('Conflicto en artículo '||article_code||': el nombre ya pertenece a otro código.');
      continue;
    end if;

    next_active := coalesce((article->>'active')::boolean,item.active,true);
    changes := case when item.id is null then '[]'::jsonb else public.inventory_import_field_changes(
      jsonb_build_object('name',item.name,'areas',current_areas,'base_unit',item.base_unit,'usage_type',item.usage_type,
        'minimum_quantity',item.minimum_quantity,'target_quantity',item.target_quantity,'notes',item.import_notes,
        'active',item.active,'initial_quantity',null,'initial_unit_cost',null),
      jsonb_build_object('name',label,'areas',area_codes,'base_unit',article->>'base_unit','usage_type',next_usage,
        'minimum_quantity',minimum,'target_quantity',target,'notes',coalesce(article->>'notes',''),'active',next_active,
        'initial_quantity',(article->>'initial_quantity')::numeric,
        'initial_unit_cost',case when article->>'initial_quantity' is not null then (article->>'initial_unit_cost')::numeric end)) end;
    records := records || jsonb_build_array(jsonb_build_object('kind','article','key',jsonb_build_array(article_code),
      'label',label||' · '||article_code,'status',case when item.id is null then 'new' when changes='[]' then 'unchanged' else 'updated' end,'fields',changes));
    if article->>'initial_quantity' is not null then initial_counts := initial_counts+1;
    elsif article->>'initial_unit_cost' is not null then costs_without_count := costs_without_count+1; end if;
  end loop;
  if costs_without_count > 0 then
    warnings := warnings || jsonb_build_array(costs_without_count||' artículo(s) tienen costo de referencia sin existencia; no se generará conteo para ellos.');
  end if;

  for presentation in select value from jsonb_array_elements(payload->'presentations') loop
    article_code := presentation->>'item_code';
    label := trim(presentation->>'name');
    if nullif(label,'') is null then
      errors := errors || jsonb_build_array('Una presentación requiere nombre.');
      continue;
    end if;
    select * into item from public.inventory_items where import_code=article_code;
    select value into effective_article from jsonb_array_elements(payload->'articles') where value->>'code'=article_code limit 1;
    item_unit := coalesce(effective_article->>'base_unit',item.base_unit);
    if item_unit is null then
      errors := errors || jsonb_build_array('Presentación '||label||': artículo '||coalesce(article_code,'sin código')||' inexistente.');
      continue;
    end if;
    if presentation->>'content_unit' is distinct from item_unit then
      errors := errors || jsonb_build_array('Presentación '||label||': la unidad no coincide con la base; no se aplican conversiones automáticas.');
      continue;
    end if;
    if not public.inventory_import_fields_valid(presentation,array['content_per_package','suggested_package_cost'],array['active']) then
      errors := errors || jsonb_build_array('Presentación '||label||': contenido, costo o estado inválido.');
      continue;
    end if;
    content := (presentation->>'content_per_package')::numeric;
    suggested_cost := (presentation->>'suggested_package_cost')::numeric;
    if content is null or content <= 0 or (presentation->>'suggested_package_cost')::numeric < 0 then
      errors := errors || jsonb_build_array('Presentación '||label||': contenido o costo inválido.');
      continue;
    end if;
    select * into existing_presentation from public.inventory_purchase_presentations p
      where p.item_id=item.id and lower(trim(p.name))=lower(label) limit 1;
    if existing_presentation.id is not null and exists(select 1 from public.inventory_purchase_presentations p
      where p.item_id=item.id and lower(trim(p.name))=lower(label) and p.id<>existing_presentation.id) then
      errors := errors || jsonb_build_array('Presentación ambigua: '||article_code||' / '||label||'.');
      continue;
    end if;
    next_active := coalesce((presentation->>'active')::boolean,existing_presentation.active,true);
    changes := case when existing_presentation.id is null then '[]'::jsonb else public.inventory_import_field_changes(
      jsonb_build_object('content_per_package',existing_presentation.content_per_package,'suggested_package_cost',existing_presentation.suggested_package_cost,
        'notes',existing_presentation.import_notes,'active',existing_presentation.active),
      jsonb_build_object('content_per_package',content,'suggested_package_cost',suggested_cost,
        'notes',coalesce(presentation->>'notes',''),'active',next_active)) end;
    records := records || jsonb_build_array(jsonb_build_object('kind','presentation','key',jsonb_build_array(article_code,lower(label)),
      'label',coalesce(effective_article->>'name',item.name)||' — '||label,
      'status',case when existing_presentation.id is null then 'new' when changes='[]' then 'unchanged' else 'updated' end,'fields',changes));
  end loop;

  for recipe in select value from jsonb_array_elements(payload->'menu_consumption') loop
    article_code := recipe->>'item_code';
    product_key := recipe->>'menu_item_source_key';
    if not public.inventory_import_fields_valid(recipe,array['quantity_base'],array['controls_inventory']) then
      errors := errors || jsonb_build_array('Asociación '||coalesce(article_code,'sin código')||': cantidad o descuento inválido.');
      continue;
    end if;
    select name into product_name from public.menu_items where source_key=product_key;
    select * into item from public.inventory_items where import_code=article_code;
    select value into effective_article from jsonb_array_elements(payload->'articles') where value->>'code'=article_code limit 1;
    item_unit := coalesce(effective_article->>'base_unit',item.base_unit);
    quantity := (recipe->>'quantity_base')::numeric;
    controls := coalesce((recipe->>'controls_inventory')::boolean,true);
    if product_name is null then
      errors := errors || jsonb_build_array('Producto de menú no resuelto por clave estable: '||coalesce(product_key,'sin clave')||'.');
      continue;
    elsif item_unit is null then
      errors := errors || jsonb_build_array('Asociación de menú: artículo '||coalesce(article_code,'sin código')||' inexistente.');
      continue;
    elsif recipe->>'unit' is distinct from item_unit then
      errors := errors || jsonb_build_array('Asociación '||article_code||': unidad incompatible; no se convierten tajadas, tiras, hojas o rodajas.');
      continue;
    elsif coalesce(recipe->>'control_mode','') not in ('partial','complete')
      or (controls and quantity is null) or quantity <= 0 then
      errors := errors || jsonb_build_array('Asociación de menú inválida para '||article_code||': se requiere una cantidad positiva cuando hay descuento automático o se indica una cantidad.');
      continue;
    end if;
    next_usage := case when effective_article is not null then coalesce(effective_article->>'usage_type','consumable') else item.usage_type end;
    if effective_article is null then
      area_codes := array(select a.area from public.inventory_item_areas a where a.item_id=item.id);
    else
      begin
        area_codes := public.inventory_resolve_area_codes(effective_article->>'area',item.id is null);
      exception when raise_exception then
        continue; -- Reported on the article row.
      end;
    end if;
    if next_usage <> 'consumable' or not (area_codes && array['bar','kitchen']::text[]) then
      errors := errors || jsonb_build_array('Asociación '||article_code||': las recetas requieren un artículo consumible de Barra o Cocina.');
      continue;
    end if;
    select * into component from public.inventory_menu_recipe_components c
      where c.item_id=item.id and c.menu_item_source_key=product_key;
    changes := case when component.id is null then '[]'::jsonb else public.inventory_import_field_changes(
      jsonb_build_object('quantity_base',component.quantity_base,'controls_inventory',component.controls_inventory,'active',component.active),
      jsonb_build_object('quantity_base',quantity,'controls_inventory',controls,'active',true)) end;
    records := records || jsonb_build_array(jsonb_build_object('kind','component','key',jsonb_build_array(product_key,article_code),
      'label',product_name||' — '||coalesce(effective_article->>'name',item.name),
      'status',case when component.id is null then 'new' when changes='[]' then 'unchanged' else 'updated' end,'fields',changes));
  end loop;

  return jsonb_build_object('records',records,'initial_count_count',initial_counts,'warnings',warnings,'errors',errors);
end;
$$;

-- Keep request IDs as retry keys. An identical workbook can be imported again
-- against the current configuration, including after another administrator edits it.
alter table public.inventory_import_batches drop constraint inventory_import_batches_fingerprint_key;
create index inventory_import_batches_fingerprint_idx on public.inventory_import_batches(fingerprint);

create function public.inventory_import_commit(request_id uuid, fingerprint text, payload jsonb, expected_preview jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  actor text := public.inventory_actor_email(); previous public.inventory_import_batches;
  preview jsonb; result jsonb; entry jsonb; article jsonb; presentation jsonb; recipe jsonb;
  item public.inventory_items; v_item_id uuid; valuation jsonb; area_codes text[]; next_active boolean;
  created_articles integer := 0; created_presentations integer := 0; created_associations integer := 0;
  updated_articles integer := 0; updated_presentations integer := 0; updated_associations integer := 0;
  created_counts integer := 0;
begin
  if request_id is null or fingerprint is null or fingerprint !~ '^[0-9a-f]{64}$' or not public.inventory_can_configure() then
    raise exception 'Solo administración puede importar inventario';
  end if;
  perform pg_advisory_xact_lock(9272026,5);
  perform pg_advisory_xact_lock(9272026,7);
  select * into previous from public.inventory_import_batches b where b.request_id=inventory_import_commit.request_id;
  if found then
    if previous.actor is distinct from actor or previous.payload is distinct from payload or previous.fingerprint is distinct from fingerprint then
      raise exception 'La importación ya existe con otros datos';
    end if;
    return previous.result;
  end if;

  preview := public.inventory_import_preview(payload);
  if jsonb_array_length(preview->'errors') > 0 then
    raise exception 'La importación tiene conflictos: %', preview->'errors';
  end if;
  if expected_preview is not null and expected_preview <> preview then
    raise exception 'La configuración cambió después de la vista previa. Vuelve a revisar el archivo antes de confirmar.';
  end if;

  for entry in select value from jsonb_array_elements(preview->'records') where value->>'kind'='article' and value->>'status'<>'unchanged' loop
    select value into article from jsonb_array_elements(payload->'articles') where value->>'code'=entry->'key'->>0;
    next_active := (article->>'active')::boolean;
    if entry->>'status'='new' then
      insert into public.inventory_items(import_code,name,active,base_unit,precision_scale,minimum_quantity,target_quantity,usage_type,import_notes,created_by,updated_by)
      values(article->>'code',trim(article->>'name'),coalesce(next_active,true),article->>'base_unit',case when article->>'base_unit'='unit' then 0 else 3 end,
        (article->>'minimum_quantity')::numeric,(article->>'target_quantity')::numeric,coalesce(article->>'usage_type','consumable'),
        coalesce(article->>'notes',''),actor,actor) returning * into item;
      created_articles := created_articles+1;
    else
      update public.inventory_items i set name=trim(article->>'name'),active=coalesce(next_active,i.active),
        precision_scale=case when i.base_unit=article->>'base_unit' then i.precision_scale when article->>'base_unit'='unit' then 0 else 3 end,
        base_unit=article->>'base_unit',minimum_quantity=(article->>'minimum_quantity')::numeric,target_quantity=(article->>'target_quantity')::numeric,
        usage_type=coalesce(article->>'usage_type','consumable'),import_notes=coalesce(article->>'notes',''),updated_at=now(),updated_by=actor
      where i.import_code=article->>'code' returning * into item;
      updated_articles := updated_articles+1;
    end if;
    area_codes := public.inventory_resolve_area_codes(article->>'area',entry->>'status'='new');
    delete from public.inventory_item_areas where item_id=item.id and not area=any(area_codes);
    insert into public.inventory_item_areas(item_id,area) select item.id,unnest(area_codes) on conflict do nothing;

    if article->>'initial_quantity' is not null then
      update public.inventory_items set tracking_started_at=now(),updated_at=now(),updated_by=actor where id=item.id;
      valuation := public.inventory_apply_valuation(item.id,(article->>'initial_quantity')::numeric,(article->>'initial_unit_cost')::numeric,'initial');
      insert into public.inventory_movements(operation_key,item_id,movement_type,quantity_delta,base_unit_snapshot,reason,actor,metadata,unit_cost_snapshot,tracked_value_delta,quantity_balance_after,average_unit_cost_after,inventory_value_after)
      values('import-initial:'||fingerprint||':'||(article->>'code'),item.id,'initial_count',(article->>'initial_quantity')::numeric,item.base_unit,'Conteo inicial importado',actor,
        jsonb_build_object('import_request_id',request_id,'counted_quantity',(article->>'initial_quantity')::numeric,'cost_known',(article->>'initial_unit_cost') is not null),
        (article->>'initial_unit_cost')::numeric,(valuation->>'tracked_value_delta')::numeric,(valuation->>'quantity_balance_after')::numeric,
        (valuation->>'average_unit_cost_after')::numeric,(valuation->>'inventory_value_after')::numeric);
      created_counts := created_counts+1;
    end if;
  end loop;

  for entry in select value from jsonb_array_elements(preview->'records') where value->>'kind'='presentation' and value->>'status'<>'unchanged' loop
    select value into presentation from jsonb_array_elements(payload->'presentations')
      where value->>'item_code'=entry->'key'->>0 and lower(trim(value->>'name'))=entry->'key'->>1;
    select id into v_item_id from public.inventory_items where import_code=presentation->>'item_code';
    next_active := (presentation->>'active')::boolean;
    if entry->>'status'='new' then
      insert into public.inventory_purchase_presentations(item_id,name,content_per_package,content_unit,suggested_package_cost,active,import_notes,created_by,updated_by)
      values(v_item_id,trim(presentation->>'name'),(presentation->>'content_per_package')::numeric,presentation->>'content_unit',
        (presentation->>'suggested_package_cost')::numeric,coalesce(next_active,true),coalesce(presentation->>'notes',''),actor,actor);
      created_presentations := created_presentations+1;
    else
      update public.inventory_purchase_presentations p set content_per_package=(presentation->>'content_per_package')::numeric,
        suggested_package_cost=(presentation->>'suggested_package_cost')::numeric,active=coalesce(next_active,p.active),
        import_notes=coalesce(presentation->>'notes',''),updated_at=now(),updated_by=actor
      where p.item_id=v_item_id and lower(trim(p.name))=entry->'key'->>1;
      updated_presentations := updated_presentations+1;
    end if;
  end loop;

  for entry in select value from jsonb_array_elements(preview->'records') where value->>'kind'='component' and value->>'status'<>'unchanged' loop
    select value into recipe from jsonb_array_elements(payload->'menu_consumption')
      where value->>'menu_item_source_key'=entry->'key'->>0 and value->>'item_code'=entry->'key'->>1;
    insert into public.inventory_menu_tracking(menu_item_source_key,control_mode,updated_by)
      values(recipe->>'menu_item_source_key',recipe->>'control_mode',actor) on conflict do nothing;
    select id into v_item_id from public.inventory_items where import_code=recipe->>'item_code';
    insert into public.inventory_menu_recipe_components(menu_item_source_key,item_id,quantity_base,controls_inventory,active,created_by,updated_by)
    values(recipe->>'menu_item_source_key',v_item_id,(recipe->>'quantity_base')::numeric,coalesce((recipe->>'controls_inventory')::boolean,true),true,actor,actor)
    on conflict(menu_item_source_key,item_id) do update set quantity_base=excluded.quantity_base,controls_inventory=excluded.controls_inventory,
      active=true,updated_at=now(),updated_by=actor;
    if entry->>'status'='new' then created_associations := created_associations+1;
    else updated_associations := updated_associations+1; end if;
  end loop;

  result := jsonb_build_object('created_articles',created_articles,'updated_articles',updated_articles,
    'created_presentations',created_presentations,'updated_presentations',updated_presentations,
    'created_menu_associations',created_associations,'updated_menu_associations',updated_associations,
    'created_initial_counts',created_counts,'preview',preview);
  insert into public.inventory_import_batches(request_id,fingerprint,actor,payload,result) values(request_id,fingerprint,actor,payload,result);
  return result;
end;
$$;

create or replace function public.inventory_import_commit(request_id uuid, fingerprint text, payload jsonb) returns jsonb
language sql security invoker set search_path = '' as $$
  select public.inventory_import_commit(request_id,fingerprint,payload,null);
$$;

revoke all on function public.inventory_import_commit(uuid,text,jsonb,jsonb) from public,anon;
grant execute on function public.inventory_import_commit(uuid,text,jsonb,jsonb) to authenticated;

-- The existing read remains available for POS and area panels. The admin
-- screen also requests individual sections of this same read model.
create or replace function public.inventory_read(requested_usage_type text, requested_area text, requested_sections text[]) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare costs boolean:=public.inventory_can_manage(); result jsonb;
begin
  if not public.inventory_is_active_staff() or not (costs or public.has_staff_role('bar') or public.has_staff_role('kitchen')) then raise exception 'Acceso denegado a inventario'; end if;
  if requested_usage_type is not null and requested_usage_type not in ('consumable','operational') then raise exception 'Tipo de uso invalido'; end if;
  if requested_area is not null and not exists(select 1 from public.inventory_areas a where a.code=requested_area and a.active) then raise exception 'Area de inventario invalida'; end if;
  if requested_area is not null and not (costs or (requested_area in ('bar','kitchen') and public.has_staff_role(requested_area))) then raise exception 'Area no autorizada'; end if;
  select jsonb_build_object(
    'can_manage',costs,'can_configure',public.inventory_can_configure(),
    'areas',case when requested_sections is null or 'areas'=any(requested_sections) then coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'code',a.code,'name',a.name,'active',a.active,'operational',a.operational,'system_protected',a.system_protected) order by a.name) from public.inventory_areas a where a.active or public.inventory_can_configure()),'[]'::jsonb) end,
    'pending_review_count',case when requested_sections is null or 'pending_review_count'=any(requested_sections) then (select count(*) from public.inventory_submissions s where s.status in ('sent','partially_approved') and (costs or lower(s.created_by)=public.inventory_actor_email() or exists(select 1 from public.staff_role_assignments r where lower(r.email)=public.inventory_actor_email() and r.role=s.area))) end,
    'items',case when requested_sections is null or 'items'=any(requested_sections) then coalesce((select jsonb_agg(x order by x->>'name') from (
      select jsonb_build_object('id',i.id,'import_code',i.import_code,'name',i.name,'active',i.active,'usage_type',i.usage_type,'base_unit',i.base_unit,'precision_scale',i.precision_scale,
        'minimum_quantity',i.minimum_quantity,'target_quantity',i.target_quantity,'tracking_started_at',i.tracking_started_at,
        'balance',case when i.tracking_started_at is null then null else coalesce(v.current_quantity,0) end,
        'pending_incoming',coalesce((select sum(greatest(coalesce(l.approved_quantity,0)-l.received_quantity,0)) from public.inventory_submission_lines l join public.inventory_submissions s on s.id=l.submission_id where l.item_id=i.id and s.kind='replenishment' and s.status in ('approved','partially_approved','partially_received')),0),
        'last_unit_cost',case when costs then v.last_unit_cost else null end,'average_unit_cost',case when costs then v.average_unit_cost else null end,
        'inventory_value',case when costs then v.inventory_value else null end,
        'areas',coalesce((select jsonb_agg(a.area order by a.area) from public.inventory_item_areas a where a.item_id=i.id),'[]'::jsonb)) x
      from public.inventory_items i left join public.inventory_item_valuations v on v.item_id=i.id where public.inventory_item_visible(i.id) and (requested_usage_type is null or i.usage_type=requested_usage_type) and (requested_area is null or exists(select 1 from public.inventory_item_areas ia where ia.item_id=i.id and ia.area=requested_area))
    ) q),'[]'::jsonb) end,
    'presentations',case when requested_sections is null or 'presentations'=any(requested_sections) then coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'item_id',p.item_id,'name',p.name,'content_per_package',p.content_per_package,'content_unit',p.content_unit,'active',p.active,'suggested_package_cost',case when costs then p.suggested_package_cost else null end) order by p.name) from public.inventory_purchase_presentations p join public.inventory_items pi on pi.id=p.item_id where public.inventory_item_visible(p.item_id) and (requested_usage_type is null or pi.usage_type=requested_usage_type) and (requested_area is null or exists(select 1 from public.inventory_item_areas ia where ia.item_id=pi.id and ia.area=requested_area))),'[]'::jsonb) end,
    'recipes',case when (requested_sections is null or 'recipes'=any(requested_sections)) and public.inventory_can_configure() then coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'menu_item_source_key',r.menu_item_source_key,'item_id',r.item_id,'controls_inventory',r.controls_inventory,'quantity_base',r.quantity_base,'active',r.active,'control_mode',t.control_mode,'menu_name',mi.name,'tracked_component_cost',case when r.quantity_base is null or v.last_unit_cost is null then null else round(r.quantity_base*v.last_unit_cost,6) end) order by mi.name) from public.inventory_menu_recipe_components r join public.inventory_items ri on ri.id=r.item_id and ri.usage_type='consumable' join public.menu_items mi on mi.source_key=r.menu_item_source_key left join public.inventory_menu_tracking t on t.menu_item_source_key=r.menu_item_source_key left join public.inventory_item_valuations v on v.item_id=r.item_id),'[]'::jsonb) else '[]'::jsonb end,
    'menu_items',case when (requested_sections is null or 'menu_items'=any(requested_sections)) and public.inventory_can_configure() then coalesce((select jsonb_agg(jsonb_build_object('source_key',mi.source_key,'name',mi.name,'price',mi.precio_venta,'visible',mi.visible,'disponible',mi.disponible,'tipo',mi.tipo) order by mi.name) from public.menu_items mi),'[]'::jsonb) else '[]'::jsonb end,
    'submissions','[]'::jsonb,'receipts','[]'::jsonb,'movements','[]'::jsonb
  ) into result;
  return case when requested_sections is null then result else result - array(
    select key from jsonb_object_keys(result) key
    where key not in ('can_manage','can_configure') and not key=any(requested_sections)
  ) end;
end;
$$;

create or replace function public.inventory_read(requested_usage_type text default null, requested_area text default null) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select public.inventory_read(requested_usage_type,requested_area,null);
$$;

revoke all on function public.inventory_read(text,text,text[]) from public,anon;
grant execute on function public.inventory_read(text,text,text[]) to authenticated;

alter table public.inventory_realtime_events
  add column request_id uuid,
  add column change_scope text not null default '';

create unique index inventory_realtime_events_request_scope_idx
  on public.inventory_realtime_events(request_id,event_kind,change_scope) where request_id is not null;

create or replace function public.inventory_emit_realtime_event() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  change_scope text := case tg_table_name
    when 'inventory_items' then 'items'
    when 'inventory_item_areas' then 'item_areas'
    when 'inventory_areas' then 'areas'
    when 'inventory_purchase_presentations' then 'presentations'
    when 'inventory_menu_tracking' then 'recipes'
    when 'inventory_menu_recipe_components' then 'recipes'
    when 'menu_items' then 'menu_items'
    else '' end;
begin
  -- A partial receipt can update request lines while keeping the same status.
  insert into public.inventory_realtime_events(event_kind,request_id,change_scope)
    values(tg_argv[0],nullif(current_setting('zafiro.inventory_request_id',true),'')::uuid,change_scope)
    on conflict do nothing;
  if found then
    delete from public.inventory_realtime_events where occurred_at < now()-interval '7 days';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;

create trigger inventory_menu_catalog_realtime
after insert or delete or update of name,tipo,visible,disponible,precio_venta on public.menu_items
for each row execute function public.inventory_emit_realtime_event('configuration');

-- Correlate only the initiating browser's write with its Realtime events.
-- The existing RPCs continue to enforce all role checks and auditing.
create function public.inventory_write_with_realtime(
  request_id uuid, payload jsonb, operation text, fingerprint text default null, expected_preview jsonb default null
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare result jsonb; changes jsonb;
begin
  perform pg_catalog.set_config('zafiro.inventory_request_id',request_id::text,true);
  case operation
    when 'command' then result := public.inventory_command(request_id,payload);
    when 'purchase' then result := public.inventory_purchase_command(request_id,payload);
    when 'delete' then result := public.inventory_delete_configuration(request_id,payload);
    when 'import' then result := public.inventory_import_commit(request_id,fingerprint,payload,expected_preview);
    else raise exception 'Operación de inventario inválida';
  end case;
  select coalesce(jsonb_agg(jsonb_build_object('kind',e.event_kind,'scope',e.change_scope)), '[]') into changes
    from public.inventory_realtime_events e where e.request_id=inventory_write_with_realtime.request_id;
  return jsonb_build_object('result',result,'changes',changes);
end;
$$;

revoke all on function public.inventory_write_with_realtime(uuid,jsonb,text,text,jsonb) from public,anon;
grant execute on function public.inventory_write_with_realtime(uuid,jsonb,text,text,jsonb) to authenticated;

commit;
