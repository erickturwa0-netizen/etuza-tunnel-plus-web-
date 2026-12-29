-- Store an explicitly verified SSH server host-key fingerprint.
-- VPN clients reject SSH connections when this value is missing or mismatched.
alter table public.server_profiles
  add column if not exists ssh_host_fingerprint text;

alter table public.server_profiles
  drop constraint if exists server_profiles_ssh_host_fingerprint_format;

alter table public.server_profiles
  add constraint server_profiles_ssh_host_fingerprint_format
  check (
    ssh_host_fingerprint is null
    or ssh_host_fingerprint ~ '^SHA256:[A-Za-z0-9+/]{43}=?$'
  );
