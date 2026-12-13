create extension if not exists pgcrypto;

create table if not exists public.socks5_proxy_pool (
  id uuid primary key default gen_random_uuid(),
  host text not null,
  port integer not null check (port between 1 and 65535),
  username_enc text,
  password_enc text,
  fingerprint text not null unique,
  status text not null default 'checking' check (status in ('checking','alive','unhealthy','removed')),
  latency_ms integer,
  last_checked_at timestamptz,
  last_success_at timestamptz,
  first_failed_at timestamptz,
  consecutive_failures integer not null default 0,
  failure_reason text,
  source_file_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists socks5_proxy_pool_status_latency_idx
  on public.socks5_proxy_pool(status, latency_ms nulls last);
create index if not exists socks5_proxy_pool_scan_idx
  on public.socks5_proxy_pool(status, last_checked_at nulls first);
create index if not exists socks5_proxy_pool_first_failed_idx
  on public.socks5_proxy_pool(first_failed_at) where status = 'unhealthy';

alter table public.socks5_proxy_pool enable row level security;
revoke all on public.socks5_proxy_pool from anon, authenticated;
grant all on public.socks5_proxy_pool to service_role;

comment on table public.socks5_proxy_pool is
  'Server-managed upstream SOCKS5 pool. Credentials are AES-256-GCM encrypted by the Vercel API; never expose this table directly.';
