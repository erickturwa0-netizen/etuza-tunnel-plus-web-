create table if not exists public.ai_skills (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  slug text not null check (slug ~ '^[a-z0-9][a-z0-9._-]{0,119}$'),
  name text not null check (char_length(name) between 1 and 160),
  description text not null default '' check (char_length(description) <= 2000),
  source_url text,
  source_type text not null default 'url'
    check (source_type in ('url','github','manual','catalog')),
  version text not null default '1.0.0' check (char_length(version) <= 80),
  skill_md text not null check (octet_length(skill_md) <= 262144),
  manifest jsonb not null default '{}'::jsonb
    check (jsonb_typeof(manifest) = 'object'),
  checksum_sha256 text check (checksum_sha256 is null or checksum_sha256 ~ '^[a-f0-9]{64}$'),
  status text not null default 'pending_review'
    check (status in ('pending_review','installed','disabled')),
  enabled boolean not null default false,
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, slug),
  check (not enabled or status = 'installed')
);

create index if not exists ai_skills_owner_status_idx
  on public.ai_skills (owner_id, status, updated_at desc);

create table if not exists public.ai_custom_connectors (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  slug text not null check (slug ~ '^[a-z0-9][a-z0-9._-]{0,119}$'),
  name text not null check (char_length(name) between 1 and 160),
  description text not null default '' check (char_length(description) <= 2000),
  base_url text not null check (left(lower(base_url), 8) = 'https://'),
  openapi_spec jsonb not null default '{}'::jsonb
    check (jsonb_typeof(openapi_spec) = 'object'),
  auth_type text not null default 'none'
    check (auth_type in ('none','bearer','api_key','basic','oauth2')),
  auth_header_name text not null default 'Authorization'
    check (char_length(auth_header_name) between 1 and 120),
  secret_ciphertext text,
  secret_iv text,
  secret_tag text,
  secret_key_version smallint not null default 1,
  status text not null default 'pending_review'
    check (status in ('pending_review','active','disabled')),
  enabled boolean not null default false,
  last_tested_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, slug),
  check (
    (secret_ciphertext is null and secret_iv is null and secret_tag is null)
    or
    (secret_ciphertext is not null and secret_iv is not null and secret_tag is not null)
  ),
  check (not enabled or status = 'active')
);

create index if not exists ai_custom_connectors_owner_status_idx
  on public.ai_custom_connectors (owner_id, status, updated_at desc);

create table if not exists public.ai_agent_preferences (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  thinking_mode text not null default 'hardest'
    check (thinking_mode in ('fast','balanced','deep','hardest')),
  browser_enabled boolean not null default true,
  browser_write_requires_confirmation boolean not null default true,
  skills_require_approval boolean not null default true,
  connector_actions_require_confirmation boolean not null default true,
  auto_downloads_enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.ai_skills enable row level security;
alter table public.ai_custom_connectors enable row level security;
alter table public.ai_agent_preferences enable row level security;

grant select, insert, update, delete on public.ai_skills to authenticated;
grant select, insert, update, delete on public.ai_custom_connectors to authenticated;
grant select, insert, update, delete on public.ai_agent_preferences to authenticated;

drop policy if exists "ETUZA AI admin owns skills" on public.ai_skills;
create policy "ETUZA AI admin owns skills"
  on public.ai_skills for all to authenticated
  using (
    owner_id = (select auth.uid())
    and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  )
  with check (
    owner_id = (select auth.uid())
    and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  );

drop policy if exists "ETUZA AI admin owns connectors" on public.ai_custom_connectors;
create policy "ETUZA AI admin owns connectors"
  on public.ai_custom_connectors for all to authenticated
  using (
    owner_id = (select auth.uid())
    and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  )
  with check (
    owner_id = (select auth.uid())
    and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  );

drop policy if exists "ETUZA AI admin owns preferences" on public.ai_agent_preferences;
create policy "ETUZA AI admin owns preferences"
  on public.ai_agent_preferences for all to authenticated
  using (
    owner_id = (select auth.uid())
    and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  )
  with check (
    owner_id = (select auth.uid())
    and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  );
