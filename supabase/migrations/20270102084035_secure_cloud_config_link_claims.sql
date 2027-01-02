alter table public.cloud_config_links
  add column if not exists key_verifier text;

create or replace function public.read_cloud_config_link(
  p_id uuid,
  p_key_verifier text
)
returns table (encrypted_payload text)
language sql
security definer
set search_path = ''
as $$
  select link.encrypted_payload
  from public.cloud_config_links as link
  where link.id = p_id
    and link.key_verifier = p_key_verifier
    and link.revoked_at is null
    and link.expires_at > statement_timestamp()
    and (link.import_limit is null or link.import_count < link.import_limit);
$$;

revoke all on function public.read_cloud_config_link(uuid, text) from public, anon, authenticated;
grant execute on function public.read_cloud_config_link(uuid, text) to service_role;
