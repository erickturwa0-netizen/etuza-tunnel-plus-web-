create or replace function public.claim_cloud_config_link(
  p_id uuid,
  p_key_verifier text
)
returns table (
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
    and link.key_verifier = p_key_verifier
    and link.revoked_at is null
    and link.expires_at > statement_timestamp()
    and (link.import_limit is null or link.import_count < link.import_limit)
  returning
    case
      when link.import_limit is null then null
      else greatest(link.import_limit - link.import_count, 0)
    end,
    link.expires_at;
$$;

revoke all on function public.claim_cloud_config_link(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_cloud_config_link(uuid, text) to service_role;
