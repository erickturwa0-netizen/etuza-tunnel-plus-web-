-- Personal Telegram sessions for ETUZA AI anonymous/authenticated app users.
-- The shared ETUZA HUB Telegram session remains in hub_telegram_settings.
create table if not exists public.ai_telegram_linked_accounts (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  api_id_enc text,
  api_hash_enc text,
  phone_enc text,
  phone_code_hash_enc text,
  session_enc text,
  status text not null default 'not_configured'
    check (status in ('not_configured','credentials_saved','code_sent','password_required','connected')),
  phone_mask text,
  telegram_user_id text,
  telegram_username text,
  telegram_display_name text,
  code_delivery text,
  login_expires_at timestamptz,
  code_attempts integer not null default 0 check (code_attempts between 0 and 8),
  proxy_enabled boolean not null default false,
  proxy_host text,
  proxy_port integer check (proxy_port is null or proxy_port between 1 and 65535),
  proxy_secret_enc text,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  check (
    (api_id_enc is null and api_hash_enc is null)
    or
    (api_id_enc is not null and api_hash_enc is not null)
  )
);

create index if not exists ai_telegram_linked_accounts_status_idx
  on public.ai_telegram_linked_accounts (status, updated_at desc);

alter table public.ai_telegram_linked_accounts enable row level security;
revoke all on public.ai_telegram_linked_accounts from anon, authenticated;
grant select, insert, update, delete on public.ai_telegram_linked_accounts to service_role;
