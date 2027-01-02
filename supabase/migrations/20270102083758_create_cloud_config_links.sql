create table if not exists public.cloud_config_links (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid not null references auth.users(id) on delete cascade,
  encrypted_payload text not null
    check (char_length(encrypted_payload) between 1 and 131072),
  import_limit integer
    check (import_limit is null or import_limit between 1 and 1000),
  import_count integer not null default 0
    check (import_count >= 0),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.cloud_config_links enable row level security;
revoke all on table public.cloud_config_links from public, anon, authenticated;
grant select, insert, update, delete on table public.cloud_config_links to service_role;

create or replace function public.claim_cloud_config_link(p_id uuid)
returns table (
  encrypted_payload text,
  remaining_imports integer,
  expires_at timestamptz
)
language sql
security definer
set search_path = ''
as $$
  update public.cloud_config_links as link
  set import_count = link.import_count + 1
  where link.id = p_id
    and link.revoked_at is null
    and link.expires_at > statement_timestamp()
    and (link.import_limit is null or link.import_count < link.import_limit)
  returning
    link.encrypted_payload,
    case
      when link.import_limit is null then null
      else greatest(link.import_limit - link.import_count, 0)
    end,
    link.expires_at;
$$;

revoke all on function public.claim_cloud_config_link(uuid) from public, anon, authenticated;
grant execute on function public.claim_cloud_config_link(uuid) to service_role;
