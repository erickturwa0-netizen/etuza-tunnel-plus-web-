-- ETUZA HUB content discovery metadata. Media bytes remain on Telegram or the user's device.
alter table public.hub_content
  add column if not exists content_category text not null default 'movie',
  add column if not exists sub_category text,
  add column if not exists is_trending boolean not null default false,
  add column if not exists hero_banner_text text,
  add column if not exists hero_banner_order integer,
  add column if not exists tmdb_id integer,
  add column if not exists tmdb_media_type text;

alter table public.hub_content
  drop constraint if exists hub_content_content_category_check;
alter table public.hub_content
  add constraint hub_content_content_category_check
  check (content_category in ('movie','tv_series','game','file','image'));

alter table public.hub_content
  drop constraint if exists hub_content_sub_category_check;
alter table public.hub_content
  add constraint hub_content_sub_category_check
  check (
    sub_category is null or
    sub_category in ('tanzania_movie','other_movie','android_game','pc_game','other')
  );

update public.hub_content
set content_category = content_type
where content_type in ('file','image');

create index if not exists hub_content_discovery_idx
  on public.hub_content (is_published, content_category, sub_category, is_trending, created_at desc);

create index if not exists hub_content_tmdb_idx
  on public.hub_content (tmdb_id, tmdb_media_type)
  where tmdb_id is not null;
