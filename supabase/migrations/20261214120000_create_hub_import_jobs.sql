create table if not exists public.hub_import_jobs (
  id uuid primary key default gen_random_uuid(),
  created_by uuid references auth.users(id) on delete set null,
  channel_url text not null,
  channel_username text not null,
  category text not null default 'movie'
    check (category in ('movie','tv_series','anime','android_game','pc_game')),
  status text not null default 'queued'
    check (status in ('queued','running','paused','completed','failed')),
  cursor_message_id bigint not null default 0,
  batch_size integer not null default 100 check (batch_size between 5 and 500),
  scanned_count bigint not null default 0,
  recognized_count bigint not null default 0,
  imported_count bigint not null default 0,
  duplicate_count bigint not null default 0,
  failed_count bigint not null default 0,
  ai_processed_count bigint not null default 0,
  last_error text,
  retry_after timestamptz,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists hub_import_jobs_worker_idx
  on public.hub_import_jobs (status, retry_after, lease_expires_at, created_at);

create index if not exists hub_import_jobs_owner_idx
  on public.hub_import_jobs (created_by, created_at desc);

alter table public.hub_import_jobs enable row level security;

drop policy if exists "hub import jobs admin read" on public.hub_import_jobs;
create policy "hub import jobs admin read"
  on public.hub_import_jobs for select to authenticated
  using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

drop policy if exists "hub import jobs admin insert" on public.hub_import_jobs;
create policy "hub import jobs admin insert"
  on public.hub_import_jobs for insert to authenticated
  with check ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

drop policy if exists "hub import jobs admin update" on public.hub_import_jobs;
create policy "hub import jobs admin update"
  on public.hub_import_jobs for update to authenticated
  using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
  with check ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

comment on table public.hub_import_jobs is
  'Persistent ETUZA HUB Telegram import jobs. Stores progress and cursors only; Telegram media remains hosted on Telegram.';