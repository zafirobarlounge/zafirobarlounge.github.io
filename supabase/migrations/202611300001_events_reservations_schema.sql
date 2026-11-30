begin;

create schema zafiro_events;
revoke all on schema zafiro_events from public, anon, authenticated;

-- Bind crypto to the actual pgcrypto extension schema (Supabase normally uses extensions).
do $setup$
declare crypto_schema name;
begin
  select n.nspname into strict crypto_schema from pg_catalog.pg_extension e
    join pg_catalog.pg_namespace n on n.oid=e.extnamespace where e.extname='pgcrypto';
  execute format('create function zafiro_events.random_secret() returns bytea language sql volatile set search_path = pg_catalog as %L',
    format('select %I.gen_random_bytes(32)',crypto_schema));
  execute format('create function zafiro_events.hash(value text) returns bytea language sql immutable strict set search_path = pg_catalog as %L',
    format('select %I.digest(value,''sha256'')',crypto_schema));
  execute format('create function zafiro_events.encrypt(value text, secret text) returns bytea language sql volatile strict set search_path = pg_catalog as %L',
    format('select %I.pgp_sym_encrypt(value,secret,''cipher-algo=aes256'')',crypto_schema));
  execute format('create function zafiro_events.decrypt(value bytea, secret text) returns text language sql strict set search_path = pg_catalog as %L',
    format('select %I.pgp_sym_decrypt(value,secret)',crypto_schema));
  execute format('create function zafiro_events.sign(value text, secret text) returns text language sql immutable strict set search_path = pg_catalog as %L',
    format('select encode(%I.hmac(value,secret,''sha256''),''hex'')',crypto_schema));
end
$setup$;

create table zafiro_events.keys (
  id integer generated always as identity primary key,
  local_secret text,
  vault_id uuid unique,
  check (num_nonnulls(local_secret,vault_id)=1)
);
alter table zafiro_events.keys enable row level security;

do $keys$
begin
  if to_regclass('vault.decrypted_secrets') is not null then
    insert into zafiro_events.keys(vault_id)
      values(vault.create_secret(encode(zafiro_events.random_secret(),'hex'),
        'zafiro_events_qr_v1','Cifrado y firma de credenciales de Eventos y Reservas'));
  elsif exists(select 1 from pg_catalog.pg_roles where rolname='supabase_admin') then
    raise exception 'Habilita Supabase Vault antes de instalar Eventos y Reservas.';
  else
    -- Plain PostgreSQL is supported for disposable local testing without Vault.
    insert into zafiro_events.keys(local_secret) values(encode(zafiro_events.random_secret(),'hex'));
  end if;
end
$keys$;

create function zafiro_events.key_material(key_ref integer) returns text
language plpgsql stable set search_path=pg_catalog as $$
declare k zafiro_events.keys;
begin
  select * into strict k from zafiro_events.keys where id=key_ref;
  if k.local_secret is not null then return k.local_secret; end if;
  return (select decrypted_secret from vault.decrypted_secrets where id=k.vault_id);
end;
$$;

create table zafiro_events.events (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(btrim(title)) between 1 and 120),
  description text not null default '' check (length(description)<=4000),
  image_url text check (length(image_url)<=1500 and image_url ~ '^https://[^[:space:]]+$'),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  access_from timestamptz not null,
  access_until timestamptz not null,
  sales_from timestamptz not null,
  sales_until timestamptz not null,
  capacity integer not null check (capacity between 1 and 100000),
  ticket_limit integer not null check (ticket_limit between 0 and capacity),
  hold_minutes integer not null check (hold_minutes between 1 and 43200),
  modality text not null check (modality in ('free','paid','private','reservation','mixed')),
  status text not null default 'draft' check (status in ('draft','published','sales_open','sales_closed','in_progress','finished','cancelled')),
  notes text not null default '' check (length(notes)<=4000),
  instructions text not null default '' check (length(instructions)<=2000),
  version uuid not null default gen_random_uuid(),
  created_at timestamptz not null default now(),
  check (isfinite(starts_at) and isfinite(ends_at) and isfinite(access_from) and isfinite(access_until)
    and isfinite(sales_from) and isfinite(sales_until)),
  check (starts_at<ends_at and access_from<access_until and access_until<=ends_at and sales_from<sales_until and sales_until<=ends_at)
);
alter table zafiro_events.events enable row level security;

create table zafiro_events.permissions (
  email text not null references public.staff_profiles(email) on delete restrict,
  permission text not null check (permission in (
    'manage_events','sales','payments','tickets','rotate_tokens','access','reservations','view_reservations','courtesy','discount','refund','void','correction','reports','audit')),
  event_id uuid references zafiro_events.events(id),
  unique nulls not distinct (email,permission,event_id),
  check (event_id is null or permission='access')
);
alter table zafiro_events.permissions enable row level security;

create table zafiro_events.ticket_types (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references zafiro_events.events(id),
  name text not null check (length(btrim(name)) between 1 and 80),
  price bigint not null check (price between 0 and 99999999999),
  presale_price bigint check (presale_price between 0 and price),
  presale_until timestamptz,
  courtesy boolean not null default false,
  active boolean not null default true,
  unique (event_id,name),
  unique (event_id,id),
  check ((presale_price is null)=(presale_until is null)),
  check (presale_until is null or isfinite(presale_until)),
  check (not courtesy or (price=0 and presale_price is null))
);
alter table zafiro_events.ticket_types enable row level security;

create table zafiro_events.orders (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references zafiro_events.events(id),
  type_id uuid not null,
  foreign key (event_id,type_id) references zafiro_events.ticket_types(event_id,id),
  unique (event_id,id),
  number bigint generated always as identity unique,
  buyer text not null check (length(btrim(buyer)) between 1 and 120),
  phone text check (length(phone)<=35),
  channel text not null check (channel in ('onsite','whatsapp','other')),
  notes text not null default '' check (length(notes)<=1000),
  type_name text not null,
  courtesy boolean not null,
  quantity integer not null check (quantity between 1 and 100000),
  unit_price bigint not null check (unit_price between 0 and 99999999999),
  subtotal bigint generated always as (quantity*unit_price) stored,
  discount bigint not null check (discount>=0 and discount<=quantity*unit_price),
  total bigint generated always as (quantity*unit_price-discount) stored,
  paid bigint not null default 0 check (paid>=0 and paid<=quantity*unit_price-discount),
  refunded bigint not null default 0 check (refunded between 0 and paid),
  used integer not null default 0 check (used between 0 and quantity),
  returned integer not null default 0 check (returned>=0 and returned+used<=quantity),
  voided boolean not null default false check (not voided or used=0),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  payment_method text not null check (payment_method in ('cash','nequi','bank_transfer','card','other'))
);
alter table zafiro_events.orders enable row level security;
create index event_orders_event on zafiro_events.orders(event_id,created_at desc);

create table zafiro_events.tokens (
  order_id uuid primary key references zafiro_events.orders(id),
  version uuid not null default gen_random_uuid(),
  hash bytea not null unique check (octet_length(hash)=32),
  ciphertext bytea not null,
  key_id integer not null references zafiro_events.keys(id),
  revoked_at timestamptz
);
alter table zafiro_events.tokens enable row level security;

create table zafiro_events.reservations (
  id uuid primary key default gen_random_uuid(),
  event_id uuid references zafiro_events.events(id),
  order_id uuid unique,
  foreign key (event_id,order_id) references zafiro_events.orders(event_id,id),
  client text not null check (length(btrim(client)) between 1 and 120),
  phone text check (length(phone)<=35),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  people integer not null check (people between 1 and 100000),
  agreed bigint check (agreed between 0 and 99999999999),
  paid bigint not null default 0 check (paid>=0),
  refunded bigint not null default 0 check (refunded between 0 and paid),
  applied bigint not null default 0 check (applied between 0 and paid-refunded),
  advance_mode text not null check (advance_mode in ('reservation','pos_credit')),
  notes text not null default '' check (length(notes)<=2000),
  services text not null default '' check (length(services)<=2000),
  status text not null default 'pending' check (status in ('pending','confirmed','in_progress','finished','cancelled','no_show')),
  version uuid not null default gen_random_uuid(),
  created_at timestamptz not null default now(),
  check (order_id is null or event_id is not null),
  check (agreed is null or paid-refunded<=agreed),
  check (isfinite(starts_at) and isfinite(ends_at) and starts_at<ends_at)
);
alter table zafiro_events.reservations enable row level security;
create index event_reservations_event on zafiro_events.reservations(event_id,starts_at);
create table zafiro_events.reservation_tables (
  id uuid primary key default gen_random_uuid(),
  reservation_id uuid not null references zafiro_events.reservations(id),
  table_id uuid references public.pos_tables(id) on delete set null,
  table_name text not null,
  unique (reservation_id,table_id)
);
alter table zafiro_events.reservation_tables enable row level security;
create index event_reservation_tables_table on zafiro_events.reservation_tables(table_id);

-- The UUID is shared by the financial operation and its actual cash movement.
-- A POS credit consumes an existing advance, so it has no new cash movement.
create table zafiro_events.settlements (
  id uuid primary key,
  order_id uuid references zafiro_events.orders(id),
  reservation_id uuid references zafiro_events.reservations(id),
  pos_order_id uuid references public.pos_orders(id) on delete restrict,
  direction text not null check (direction in ('receipt','refund','credit')),
  amount bigint not null check (amount between 1 and 999999999999),
  method text not null check (method in ('cash','nequi','bank_transfer','card','other')),
  reference text check (length(reference)<=160),
  sales_session_id uuid not null references public.pos_sales_sessions(id),
  created_at timestamptz not null default now(),
  check (num_nonnulls(order_id,reservation_id)=1),
  check ((direction='credit')=(pos_order_id is not null)),
  check (direction<>'credit' or (reservation_id is not null and method='other'))
);
alter table zafiro_events.settlements enable row level security;
create index event_settlements_session on zafiro_events.settlements(sales_session_id,direction);
create index event_settlements_order on zafiro_events.settlements(order_id);
create index event_settlements_reservation on zafiro_events.settlements(reservation_id);
create index event_settlements_pos_order on zafiro_events.settlements(pos_order_id) where pos_order_id is not null;

create table zafiro_events.operations (
  id uuid primary key,
  actor uuid not null,
  actor_email text not null,
  event_id uuid references zafiro_events.events(id),
  order_id uuid references zafiro_events.orders(id),
  reservation_id uuid references zafiro_events.reservations(id),
  action text not null,
  requested integer,
  fingerprint bytea not null,
  response jsonb not null,
  before_state jsonb,
  after_state jsonb,
  created_at timestamptz not null default clock_timestamp()
);
alter table zafiro_events.operations enable row level security;
create index event_operations_history on zafiro_events.operations(created_at desc,id desc);
create index event_operations_event on zafiro_events.operations(event_id,created_at desc,id desc);

create table zafiro_events.redemptions (
  id uuid primary key references zafiro_events.operations(id) deferrable initially deferred,
  order_id uuid not null references zafiro_events.orders(id),
  delta integer not null check (delta<>0),
  validation_id uuid unique,
  corrects uuid references zafiro_events.redemptions(id),
  reason text,
  created_at timestamptz not null default now(),
  check ((delta>0 and validation_id is not null and corrects is null and reason is null)
      or (delta<0 and validation_id is null and corrects is not null and length(btrim(reason)) between 1 and 500))
);
alter table zafiro_events.redemptions enable row level security;
create index event_redemptions_order on zafiro_events.redemptions(order_id,created_at desc,id desc);
create index event_redemptions_correction on zafiro_events.redemptions(corrects);

create table zafiro_events.access_limits (
  actor uuid not null,
  bucket timestamptz not null,
  attempts integer not null check (attempts>0),
  primary key (actor,bucket)
);
alter table zafiro_events.access_limits enable row level security;

revoke all on all tables in schema zafiro_events from public, anon, authenticated;
revoke all on all sequences in schema zafiro_events from public, anon, authenticated;
revoke all on all functions in schema zafiro_events from public, anon, authenticated;
alter default privileges in schema zafiro_events revoke execute on functions from public;

commit;
