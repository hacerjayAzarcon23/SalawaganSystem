create table if not exists public.app_state (
  id text primary key check (id = 'main'),
  payload jsonb not null,
  version bigint not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists public.app_auth_users (
  user_id text primary key,
  login_email text,
  login_username text,
  password_hash text not null,
  password_salt text not null,
  role text not null,
  status text,
  is_active boolean not null default true,
  updated_at timestamptz not null default now()
);

create unique index if not exists app_auth_users_email_unique
  on public.app_auth_users (lower(login_email))
  where login_email is not null;

create unique index if not exists app_auth_users_username_unique
  on public.app_auth_users (lower(login_username))
  where login_username is not null;

alter table public.app_state enable row level security;
alter table public.app_auth_users enable row level security;

revoke all on public.app_state from public, anon, authenticated;
revoke all on public.app_auth_users from public, anon, authenticated;
grant all on public.app_state to service_role;
grant all on public.app_auth_users to service_role;

create or replace function public.save_app_state(
  p_payload jsonb,
  p_expected_version bigint,
  p_auth_users jsonb default '[]'::jsonb,
  p_removed_user_ids text[] default array[]::text[]
)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
  current_version bigint;
  next_version bigint;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' or
     p_auth_users is null or jsonb_typeof(p_auth_users) <> 'array' or
     p_expected_version is null or p_expected_version < 0 then
    raise exception 'INVALID_APP_STATE' using errcode = '22023';
  end if;

  insert into public.app_state (id, payload, version)
  values ('main', '{}'::jsonb, 0)
  on conflict (id) do nothing;

  select version into current_version
  from public.app_state
  where id = 'main'
  for update;

  if current_version <> p_expected_version then
    raise exception 'STATE_VERSION_CONFLICT' using errcode = 'P0001';
  end if;

  insert into public.app_auth_users (
    user_id,
    login_email,
    login_username,
    password_hash,
    password_salt,
    role,
    status,
    is_active,
    updated_at
  )
  select
    incoming.user_id,
    incoming.login_email,
    incoming.login_username,
    incoming.password_hash,
    incoming.password_salt,
    incoming.role,
    incoming.status,
    incoming.is_active,
    now()
  from jsonb_to_recordset(p_auth_users) as incoming(
    user_id text,
    login_email text,
    login_username text,
    password_hash text,
    password_salt text,
    role text,
    status text,
    is_active boolean
  )
  on conflict (user_id) do update set
    login_email = excluded.login_email,
    login_username = excluded.login_username,
    password_hash = excluded.password_hash,
    password_salt = excluded.password_salt,
    role = excluded.role,
    status = excluded.status,
    is_active = excluded.is_active,
    updated_at = now();

  delete from public.app_auth_users
  where user_id = any(coalesce(p_removed_user_ids, array[]::text[]));

  next_version := current_version + 1;
  update public.app_state
  set payload = p_payload,
      version = next_version,
      updated_at = now()
  where id = 'main';

  return next_version;
end;
$function$;

revoke all on function public.save_app_state(jsonb, bigint, jsonb, text[]) from public, anon, authenticated;
grant execute on function public.save_app_state(jsonb, bigint, jsonb, text[]) to service_role;
