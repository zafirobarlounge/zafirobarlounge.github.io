-- Solo lectura. Ejecutar en el SQL Editor del proyecto Supabase de pruebas.
begin transaction read only;

select current_setting('server_version_num')::int >= 150000 as postgres_15_o_superior,
       exists (select from pg_catalog.pg_extension where extname='pgcrypto') as pgcrypto,
       to_regprocedure('vault.create_secret(text,text,text,uuid)') is not null
         or to_regprocedure('vault.create_secret(text,text,text)') is not null as vault_crear_secreto,
       to_regclass('vault.decrypted_secrets') is not null as vault_disponible,
       to_regclass('public.staff_profiles') is not null as perfiles,
       to_regclass('public.pos_payments') is not null as pos,
       to_regclass('public.pos_cash_registers') is not null as caja,
       to_regprocedure('public.pos_sales_business_date(timestamp with time zone)') is not null as fecha_operativa,
       to_regprocedure('public.pos_session_report_v2()') is not null as reporte_jornadas,
       to_regprocedure('public.pos_cash_read()') is not null as lectura_caja,
       to_regclass('public.inventory_items') is not null as inventario,
       to_regclass('public.pos_preparation_print_jobs') is not null as impresion;

select to_regnamespace('zafiro_events') is not null as modulo_schema,
       exists(select from information_schema.columns where table_schema='public'
         and table_name='pos_payments' and column_name='reservation_credit_id') as integracion_caja,
       to_regprocedure('public.events_command(uuid,jsonb)') is not null as rpc_operaciones,
       to_regprocedure('public.events_access_lookup(uuid,text,boolean)') is not null as rpc_acceso,
       to_regprocedure('zafiro_events.issue_proof(uuid,uuid,uuid,integer)') is not null as escaneo_de_un_solo_uso;

select con.conname, pg_catalog.pg_get_constraintdef(con.oid) as definicion
from pg_catalog.pg_constraint con
where con.conrelid=to_regclass('public.pos_cash_movements')
  and con.conname in ('pos_cash_movements_kind_check','pos_cash_movements_check','pos_cash_movement_shape')
order by con.conname;

-- Devuelve metadatos de permisos. No consulta el contenido de la vista de Vault.
select n.nspname as esquema,c.relname as objeto,c.relrowsecurity as rls,
       has_table_privilege('anon',c.oid,'SELECT') as anon_lee,
       has_table_privilege('authenticated',c.oid,'SELECT') as usuario_lee,
       has_table_privilege('authenticated',c.oid,'INSERT,UPDATE,DELETE') as usuario_escribe
from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
where (n.nspname='vault' and c.relname='decrypted_secrets')
   or (n.nspname='zafiro_events' and c.relkind in ('r','p'))
order by esquema,objeto;

select p.proname as rpc, p.prosecdef as security_definer, p.proconfig as configuracion,
       has_function_privilege('anon',p.oid,'EXECUTE') as anon_ejecuta,
       has_function_privilege('authenticated',p.oid,'EXECUTE') as usuario_ejecuta,
       has_function_privilege('service_role',p.oid,'EXECUTE') as service_role_ejecuta
from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
where n.nspname='public'
  and p.proname in ('events_permissions','events_read','events_command','events_operation','events_ticket','events_access_lookup')
order by rpc;

rollback;
