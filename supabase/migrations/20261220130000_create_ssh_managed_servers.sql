-- ETUZA TUNNEL PLUS: encrypted SSH VPS inventory for admin-only SSH Manager.
create table if not exists public.ssh_managed_servers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  host text not null check (char_length(btrim(host)) between 1 and 253),
  ssh_port integer not null default 22 check (ssh_port between 1 and 65535),
  ssh_username text not null check (char_length(btrim(ssh_username)) between 1 and 128),
  ssh_password_enc text not null,
  notes text null check (notes is null or char_length(notes) <= 500),
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_tested_at timestamptz null,
  last_test_status text null check (last_test_status in ('ok', 'error')),
  last_test_error text null check (last_test_error is null or char_length(last_test_error) <= 300),
  host_fingerprint text null,
  bandwidth_quota_gb numeric(12,2) null check (bandwidth_quota_gb is null or bandwidth_quota_gb >= 0),
  traffic_month text null,
  traffic_used_bytes bigint not null default 0 check (traffic_used_bytes >= 0),
  last_network_bytes bigint null check (last_network_bytes is null or last_network_bytes >= 0)
);

create index if not exists ssh_managed_servers_created_at_idx
  on public.ssh_managed_servers (created_at desc);

alter table public.ssh_managed_servers enable row level security;
revoke all on table public.ssh_managed_servers from anon, authenticated;
grant select, insert, update, delete on table public.ssh_managed_servers to authenticated;

drop policy if exists ssh_managed_servers_admin_only on public.ssh_managed_servers;
create policy ssh_managed_servers_admin_only
  on public.ssh_managed_servers
  for all
  to authenticated
  using ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
  with check ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
