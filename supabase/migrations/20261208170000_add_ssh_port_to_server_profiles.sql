-- Add a dedicated SSH port to server configuration profiles.
alter table public.server_profiles
  add column if not exists ssh_port integer not null default 22;

alter table public.server_profiles
  drop constraint if exists server_profiles_ssh_port_range;

alter table public.server_profiles
  add constraint server_profiles_ssh_port_range
  check (ssh_port between 1 and 65535);
