alter table public.hub_content
  drop constraint if exists hub_content_content_type_check;

alter table public.hub_content
  add constraint hub_content_content_type_check
  check (content_type = any (array['movie'::text, 'file'::text, 'image'::text]));

alter table public.hub_content
  add column if not exists telegram_source_url text;

create unique index if not exists hub_content_telegram_source_url_uidx
  on public.hub_content (telegram_source_url)
  where telegram_source_url is not null;
