drop policy if exists hub_content_public_catalog on public.hub_content;
revoke all on public.hub_content from anon;
grant select, insert, update, delete on public.hub_content to authenticated;
