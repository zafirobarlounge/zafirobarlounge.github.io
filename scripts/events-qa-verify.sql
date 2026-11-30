-- Ejecutar solo después de aplicar las cuatro migraciones en Supabase QA.
-- Devuelve una fila de metadatos. No muestra claves, contenido del Vault ni QR.
with private_tables as (
  select c.oid,c.relrowsecurity
  from pg_catalog.pg_class c
  where c.relnamespace=to_regnamespace('zafiro_events') and c.relkind in ('r','p')
), entry_points as (
  select p.oid,p.prosecdef
  from pg_catalog.pg_proc p
  where p.pronamespace='public'::regnamespace
    and p.proname in ('events_permissions','events_read','events_command','events_operation',
      'events_ticket','events_access_lookup')
)
select
  (select count(*) from private_tables) as tablas_privadas,
  (select count(*) from private_tables where relrowsecurity) as tablas_con_rls,
  not exists (
    select 1 from private_tables
    where has_table_privilege('anon',oid,'SELECT,INSERT,UPDATE,DELETE')
      or has_table_privilege('authenticated',oid,'SELECT,INSERT,UPDATE,DELETE')
  ) and not has_schema_privilege('anon','zafiro_events','USAGE')
    and not has_schema_privilege('authenticated','zafiro_events','USAGE') as acceso_directo_bloqueado,
  (select count(*) from entry_points where prosecdef
    and has_function_privilege('authenticated',oid,'EXECUTE')
    and not has_function_privilege('anon',oid,'EXECUTE')
    and not has_function_privilege('service_role',oid,'EXECUTE')) as rpc_con_permisos_esperados,
  (select count(*)>0 and coalesce(bool_and(k.local_secret is null and v.id is not null),false)
    from zafiro_events.keys k left join vault.secrets v on v.id=k.vault_id) as claves_del_modulo_en_vault,
  not has_table_privilege('anon','vault.decrypted_secrets','SELECT')
    and not has_table_privilege('authenticated','vault.decrypted_secrets','SELECT') as lectura_de_vault_bloqueada;
