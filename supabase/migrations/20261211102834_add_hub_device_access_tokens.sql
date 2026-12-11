alter table public.hub_device_access add column if not exists access_token_hash text;
create unique index if not exists hub_device_access_token_hash_uidx on public.hub_device_access(access_token_hash) where access_token_hash is not null;
