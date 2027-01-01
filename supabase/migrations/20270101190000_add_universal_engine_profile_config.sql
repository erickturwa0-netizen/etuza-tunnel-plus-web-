-- Universal engine profile envelope shared by the ETUZA website and Android app.
-- Existing DNSTT and Slipstream rows are backfilled without changing their legacy tunnel_type.
ALTER TABLE public.server_profiles
  ADD COLUMN IF NOT EXISTS engine_id text,
  ADD COLUMN IF NOT EXISTS engine_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS engine_config_enc text;

UPDATE public.server_profiles
SET engine_id = CASE
  WHEN tunnel_type = 'dnstt_ssh' THEN 'dnstt'
  WHEN tunnel_type = 'slipstream_ssh' THEN 'slipstream'
  ELSE engine_id
END
WHERE engine_id IS NULL;

ALTER TABLE public.server_profiles
  ALTER COLUMN engine_config SET DEFAULT '{}'::jsonb;

-- Keep legacy SlowDNS rows readable for migration compatibility, but never
-- expose them as an enabled engine. New generic profiles use engine_custom.
ALTER TABLE public.server_profiles
  DROP CONSTRAINT IF EXISTS server_profiles_tunnel_type_check;
ALTER TABLE public.server_profiles
  ADD CONSTRAINT server_profiles_tunnel_type_check
  CHECK (tunnel_type = ANY (ARRAY['dnstt_ssh'::text, 'slipstream_ssh'::text, 'slowdns_vless'::text, 'engine_custom'::text]));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'server_profiles_engine_config_object'
      AND conrelid = 'public.server_profiles'::regclass
  ) THEN
    ALTER TABLE public.server_profiles
      ADD CONSTRAINT server_profiles_engine_config_object
      CHECK (jsonb_typeof(engine_config) = 'object');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'server_profiles_engine_id_format'
      AND conrelid = 'public.server_profiles'::regclass
  ) THEN
    ALTER TABLE public.server_profiles
      ADD CONSTRAINT server_profiles_engine_id_format
      CHECK (engine_id IS NULL OR engine_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS server_profiles_engine_id_enabled_idx
  ON public.server_profiles (engine_id, enabled);

COMMENT ON COLUMN public.server_profiles.engine_id IS
  'Canonical Engine Manager ID; independent of legacy tunnel_type values.';
COMMENT ON COLUMN public.server_profiles.engine_config IS
  'Engine-specific JSON configuration validated against the shared engine catalog schema.';

COMMENT ON COLUMN public.server_profiles.engine_config_enc IS
  'AES-256-GCM encrypted engine-specific configuration JSON. Never store credentials in engine_config plaintext.';
