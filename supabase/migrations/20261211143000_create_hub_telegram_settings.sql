create table if not exists public.hub_telegram_settings (
  id smallint primary key default 1 check (id = 1),
  api_id_enc text not null,
  api_hash_enc text not null,
  phone_enc text,
  phone_code_hash_enc text,
  session_enc text,
  status text not null default 'credentials_saved'
    check (status in ('not_configured','credentials_saved','code_sent','password_required','connected')),
  phone_mask text,
  telegram_user_id text,
  telegram_username text,
  telegram_display_name text,
  code_delivery text,
  login_expires_at timestamptz,
  code_attempts integer not null default 0 check (code_attempts between 0 and 20),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

alter table public.hub_telegram_settings enable row level security;
revoke all on public.hub_telegram_settings from anon;
grant select, insert, update, delete on public.hub_telegram_settings to authenticated;

drop policy if exists hub_telegram_admin_only on public.hub_telegram_settings;
create policy hub_telegram_admin_only on public.hub_telegram_settings
  for all to authenticated
  using ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
  with check ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

grant all on public.hub_telegram_settings to service_role;
