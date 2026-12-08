-- Store SSH passwords only as authenticated AES-256-GCM ciphertext.
alter table public.server_profiles
  add column if not exists ssh_password_enc text;
