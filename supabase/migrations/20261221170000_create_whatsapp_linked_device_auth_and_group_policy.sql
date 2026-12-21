create table if not exists public.whatsapp_linked_devices (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  status text not null default 'disconnected'
    check (status in ('disconnected','pairing','connected','logged_out')),
  phone_mask text,
  user_jid text,
  creds_ciphertext text,
  creds_iv text,
  creds_tag text,
  key_version smallint not null default 1,
  lease_token uuid,
  lease_expires_at timestamptz,
  last_connected_at timestamptz,
  last_seen_at timestamptz,
  disconnect_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (creds_ciphertext is null and creds_iv is null and creds_tag is null)
    or
    (creds_ciphertext is not null and creds_iv is not null and creds_tag is not null)
  )
);

create table if not exists public.whatsapp_linked_device_keys (
  owner_id uuid not null references public.whatsapp_linked_devices(owner_id) on delete cascade,
  key_type text not null check (key_type ~ '^[a-zA-Z0-9_-]{1,80}$'),
  key_id text not null check (char_length(key_id) between 1 and 200),
  secret_ciphertext text not null,
  secret_iv text not null,
  secret_tag text not null,
  key_version smallint not null default 1,
  updated_at timestamptz not null default now(),
  primary key (owner_id, key_type, key_id)
);

create index if not exists whatsapp_linked_device_keys_updated_idx
  on public.whatsapp_linked_device_keys (owner_id, updated_at desc);

create table if not exists public.whatsapp_group_allowlist (
  owner_id uuid not null references public.whatsapp_linked_devices(owner_id) on delete cascade,
  group_jid text not null check (group_jid ~ '^[0-9]+-[0-9]+@g\.us$'),
  subject text not null default '' check (char_length(subject) <= 180),
  is_allowed boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, group_jid)
);

create table if not exists public.whatsapp_group_action_logs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  group_jid text not null,
  action text not null check (action in (
    'add_participant','remove_participant','set_subject',
    'set_description','set_announcement_only','set_info_admins_only'
  )),
  result text not null check (result in ('approved','succeeded','partial','denied','failed')),
  reason text not null default '' check (char_length(reason) <= 300),
  created_at timestamptz not null default now()
);

alter table public.whatsapp_linked_devices enable row level security;
alter table public.whatsapp_linked_device_keys enable row level security;
alter table public.whatsapp_group_allowlist enable row level security;
alter table public.whatsapp_group_action_logs enable row level security;

revoke all on public.whatsapp_linked_devices from anon, authenticated;
revoke all on public.whatsapp_linked_device_keys from anon, authenticated;
revoke all on public.whatsapp_group_allowlist from anon, authenticated;
revoke all on public.whatsapp_group_action_logs from anon, authenticated;

grant select, insert, update, delete on public.whatsapp_linked_devices to service_role;
grant select, insert, update, delete on public.whatsapp_linked_device_keys to service_role;
grant select, insert, update, delete on public.whatsapp_group_allowlist to service_role;
grant select, insert, update, delete on public.whatsapp_group_action_logs to service_role;

create or replace function public.claim_whatsapp_device_lease(
  p_owner_id uuid, p_lease_token uuid, p_lease_seconds integer default 60
)
returns boolean language plpgsql security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.whatsapp_linked_devices (owner_id, status)
  values (p_owner_id, 'disconnected')
  on conflict (owner_id) do nothing;
  update public.whatsapp_linked_devices
  set lease_token = p_lease_token,
      lease_expires_at = now() + make_interval(secs => greatest(15, least(p_lease_seconds, 120))),
      updated_at = now()
  where owner_id = p_owner_id
    and (lease_token is null or lease_expires_at is null or lease_expires_at < now() or lease_token = p_lease_token);
  return found;
end;
$$;

create or replace function public.renew_whatsapp_device_lease(
  p_owner_id uuid, p_lease_token uuid, p_lease_seconds integer default 60
)
returns boolean language plpgsql security definer
set search_path = public, pg_temp
as $$
begin
  update public.whatsapp_linked_devices
  set lease_expires_at = now() + make_interval(secs => greatest(15, least(p_lease_seconds, 120))),
      last_seen_at = now(), updated_at = now()
  where owner_id = p_owner_id and lease_token = p_lease_token and lease_expires_at > now();
  return found;
end;
$$;

create or replace function public.release_whatsapp_device_lease(
  p_owner_id uuid, p_lease_token uuid
)
returns boolean language plpgsql security definer
set search_path = public, pg_temp
as $$
begin
  update public.whatsapp_linked_devices
  set lease_token = null, lease_expires_at = null, updated_at = now()
  where owner_id = p_owner_id and lease_token = p_lease_token;
  return found;
end;
$$;

revoke all on function public.claim_whatsapp_device_lease(uuid, uuid, integer) from public, anon, authenticated;
revoke all on function public.renew_whatsapp_device_lease(uuid, uuid, integer) from public, anon, authenticated;
revoke all on function public.release_whatsapp_device_lease(uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_whatsapp_device_lease(uuid, uuid, integer) to service_role;
grant execute on function public.renew_whatsapp_device_lease(uuid, uuid, integer) to service_role;
grant execute on function public.release_whatsapp_device_lease(uuid, uuid) to service_role;
