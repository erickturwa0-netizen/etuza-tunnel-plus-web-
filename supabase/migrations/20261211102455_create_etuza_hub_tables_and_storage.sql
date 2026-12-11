create table if not exists public.hub_content (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text not null default '',
  content_type text not null check (content_type in ('movie','file')),
  cover_url text,
  media_url text,
  download_url text,
  media_path text,
  mime_type text,
  file_name text,
  is_published boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.hub_access_codes (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique,
  duration_seconds integer not null check (duration_seconds between 60 and 31536000),
  device_limit integer not null default 1 check (device_limit between 1 and 100),
  redeem_by timestamptz not null,
  revoked_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.hub_device_access (
  id uuid primary key default gen_random_uuid(),
  access_code_id uuid not null references public.hub_access_codes(id) on delete cascade,
  device_id text not null,
  device_label text,
  activated_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique(access_code_id, device_id)
);

create table if not exists public.hub_access_attempts (
  id bigint generated always as identity primary key,
  device_id text not null,
  attempted_at timestamptz not null default now()
);

create index if not exists hub_content_published_created_idx on public.hub_content(is_published, created_at desc);
create index if not exists hub_access_codes_redeem_by_idx on public.hub_access_codes(redeem_by);
create index if not exists hub_device_access_code_idx on public.hub_device_access(access_code_id);
create index if not exists hub_device_access_expiry_idx on public.hub_device_access(expires_at);
create index if not exists hub_access_attempts_device_time_idx on public.hub_access_attempts(device_id, attempted_at desc);

alter table public.hub_content enable row level security;
alter table public.hub_access_codes enable row level security;
alter table public.hub_device_access enable row level security;
alter table public.hub_access_attempts enable row level security;

drop policy if exists hub_content_public_catalog on public.hub_content;
create policy hub_content_public_catalog on public.hub_content
  for select to anon, authenticated using (is_published = true);
drop policy if exists hub_content_admin_all on public.hub_content;
create policy hub_content_admin_all on public.hub_content
  for all to authenticated
  using ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
  with check ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
drop policy if exists hub_access_codes_admin_all on public.hub_access_codes;
create policy hub_access_codes_admin_all on public.hub_access_codes
  for all to authenticated
  using ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
  with check ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
drop policy if exists hub_device_access_admin_all on public.hub_device_access;
create policy hub_device_access_admin_all on public.hub_device_access
  for all to authenticated
  using ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
  with check ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

revoke all on public.hub_access_attempts from anon, authenticated;
grant select on public.hub_content to anon, authenticated;
grant insert, update, delete on public.hub_content to authenticated;
grant select, insert, update, delete on public.hub_access_codes to authenticated;
grant select, insert, update, delete on public.hub_device_access to authenticated;
grant all on public.hub_content, public.hub_access_codes, public.hub_device_access, public.hub_access_attempts to service_role;

insert into storage.buckets (id, name, public)
values ('hub-covers', 'hub-covers', true), ('hub-media', 'hub-media', false)
on conflict (id) do update set public = excluded.public;

drop policy if exists hub_covers_admin_insert on storage.objects;
create policy hub_covers_admin_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'hub-covers' and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
drop policy if exists hub_covers_admin_update on storage.objects;
create policy hub_covers_admin_update on storage.objects for update to authenticated
  using (bucket_id = 'hub-covers' and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
  with check (bucket_id = 'hub-covers' and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
drop policy if exists hub_covers_admin_delete on storage.objects;
create policy hub_covers_admin_delete on storage.objects for delete to authenticated
  using (bucket_id = 'hub-covers' and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

drop policy if exists hub_media_admin_insert on storage.objects;
create policy hub_media_admin_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'hub-media' and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
drop policy if exists hub_media_admin_select on storage.objects;
create policy hub_media_admin_select on storage.objects for select to authenticated
  using (bucket_id = 'hub-media' and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
drop policy if exists hub_media_admin_update on storage.objects;
create policy hub_media_admin_update on storage.objects for update to authenticated
  using (bucket_id = 'hub-media' and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
  with check (bucket_id = 'hub-media' and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
drop policy if exists hub_media_admin_delete on storage.objects;
create policy hub_media_admin_delete on storage.objects for delete to authenticated
  using (bucket_id = 'hub-media' and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
