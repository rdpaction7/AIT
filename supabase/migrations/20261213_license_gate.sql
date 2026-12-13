-- Luffi License Gate Schema, RLS Hardening & Atomic Activation Functions
-- Safe to run against the shared gen.luffi.tech Supabase project.

-- 1. Ensure shared public.keys table has non-destructive activation/revocation columns
CREATE TABLE IF NOT EXISTS public.keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key text UNIQUE NOT NULL,
  status text NOT NULL DEFAULT 'active',
  revoked boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  max_activations integer NOT NULL DEFAULT 1,
  activations_count integer NOT NULL DEFAULT 0,
  activated_at timestamptz,
  activated_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'revoked'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN revoked boolean NOT NULL DEFAULT false;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'expires_at'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN expires_at timestamptz;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'max_activations'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN max_activations integer NOT NULL DEFAULT 1;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'activations_count'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN activations_count integer NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'activated_at'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN activated_at timestamptz;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'activated_by'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN activated_by text;
  END IF;
END $$;

-- 2. Activation records table (stores per-device bindings & hashed session tokens)
CREATE TABLE IF NOT EXISTS public.key_activations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id text NOT NULL,
  key_hash text NOT NULL,
  device_id text NOT NULL,
  session_token_hash text NOT NULL UNIQUE,
  user_agent text,
  ip_hash text,
  status text NOT NULL DEFAULT 'active',
  activated_at timestamptz NOT NULL DEFAULT now(),
  last_verified_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  UNIQUE (key_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_key_activations_session_hash
  ON public.key_activations (session_token_hash);

CREATE INDEX IF NOT EXISTS idx_key_activations_key_id
  ON public.key_activations (key_id);

-- 3. Strict Row Level Security (no direct client reads/writes; service_role only)
ALTER TABLE public.keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.key_activations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.keys FROM anon, authenticated;
REVOKE ALL ON TABLE public.key_activations FROM anon, authenticated;

-- 4. Atomic key activation RPC (serializes concurrent redemptions via FOR UPDATE row lock)
CREATE OR REPLACE FUNCTION public.activate_luffi_license_key(
  p_raw_key text,
  p_key_hash text,
  p_device_id text,
  p_session_token_hash text,
  p_user_agent text DEFAULT '',
  p_ip_hash text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row jsonb;
  v_key_id text;
  v_status text;
  v_revoked boolean;
  v_is_revoked boolean;
  v_used boolean;
  v_expires_at timestamptz;
  v_max_act integer;
  v_act_count integer;
  v_existing_device_act record;
  v_clean_key text := trim(coalesce(p_raw_key, ''));
  v_clean_device text := trim(coalesce(p_device_id, ''));
BEGIN
  IF v_clean_key = '' THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'MISSING_KEY',
      'error_message', 'Please enter your license key.'
    );
  END IF;

  IF v_clean_device = '' THEN
    v_clean_device := 'default-device';
  END IF;

  -- Lock matching row in public.keys regardless of whether column is named key, license_key, or code
  SELECT to_jsonb(k)
  INTO v_row
  FROM public.keys k
  WHERE coalesce(
    to_jsonb(k)->>'key',
    to_jsonb(k)->>'license_key',
    to_jsonb(k)->>'code',
    to_jsonb(k)->>'token',
    ''
  ) = v_clean_key
  LIMIT 1
  FOR UPDATE;

  IF v_row IS NULL THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'INVALID_KEY',
      'error_message', 'Invalid license key. Please check your key and try again.'
    );
  END IF;

  v_key_id := coalesce(v_row->>'id', v_clean_key);
  v_status := lower(coalesce(v_row->>'status', 'active'));
  v_revoked := coalesce((v_row->>'revoked')::boolean, false);
  v_is_revoked := coalesce((v_row->>'is_revoked')::boolean, false);
  v_used := coalesce((v_row->>'used')::boolean, (v_row->>'is_used')::boolean, false);
  v_expires_at := NULLIF(coalesce(v_row->>'expires_at', v_row->>'expired_at', ''), '')::timestamptz;
  v_max_act := GREATEST(1, coalesce((v_row->>'max_activations')::integer, (v_row->>'max_uses')::integer, 1));
  v_act_count := GREATEST(0, coalesce((v_row->>'activations_count')::integer, (v_row->>'uses')::integer, 0));

  IF v_revoked OR v_is_revoked OR v_status IN ('revoked', 'disabled', 'inactive', 'banned') THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'REVOKED_KEY',
      'error_message', 'This license key has been revoked.'
    );
  END IF;

  IF v_status = 'expired' OR (v_expires_at IS NOT NULL AND v_expires_at <= now()) THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'EXPIRED_KEY',
      'error_message', 'This license key has expired.'
    );
  END IF;

  -- Check if this device already holds an active activation for this key
  SELECT *
  INTO v_existing_device_act
  FROM public.key_activations
  WHERE key_id = v_key_id
    AND device_id = v_clean_device
    AND status = 'active'
  LIMIT 1;

  IF v_existing_device_act IS NOT NULL THEN
    UPDATE public.key_activations
    SET session_token_hash = p_session_token_hash,
        last_verified_at = now(),
        expires_at = v_expires_at,
        user_agent = left(coalesce(p_user_agent, ''), 240),
        ip_hash = coalesce(p_ip_hash, '')
    WHERE id = v_existing_device_act.id;

    RETURN jsonb_build_object(
      'valid', true,
      'key_id', v_key_id,
      'expires_at', v_expires_at,
      'tier', coalesce(v_row->>'tier', v_row->>'plan', 'standard')
    );
  END IF;

  -- Enforce single/max activation limit when key wasn't previously activated by this device
  IF (v_used OR v_status = 'used' OR v_act_count >= v_max_act) THEN
    IF coalesce(v_row->>'activated_by', '') <> v_clean_device THEN
      RETURN jsonb_build_object(
        'valid', false,
        'error_code', 'ALREADY_USED',
        'error_message', 'This license key has already been redeemed.'
      );
    END IF;
  END IF;

  -- Atomically increment activation counter & mark redeemed when limit reached
  UPDATE public.keys
  SET activations_count = coalesce(activations_count, 0) + 1,
      activated_at = coalesce(activated_at, now()),
      activated_by = coalesce(nullif(activated_by, ''), v_clean_device),
      status = CASE
        WHEN coalesce(activations_count, 0) + 1 >= v_max_act THEN 'used'
        ELSE status
      END
  WHERE id::text = v_key_id;

  INSERT INTO public.key_activations (
    key_id,
    key_hash,
    device_id,
    session_token_hash,
    user_agent,
    ip_hash,
    status,
    activated_at,
    last_verified_at,
    expires_at
  )
  VALUES (
    v_key_id,
    p_key_hash,
    v_clean_device,
    p_session_token_hash,
    left(coalesce(p_user_agent, ''), 240),
    coalesce(p_ip_hash, ''),
    'active',
    now(),
    now(),
    v_expires_at
  )
  ON CONFLICT (key_id, device_id) DO UPDATE
  SET session_token_hash = EXCLUDED.session_token_hash,
      last_verified_at = now(),
      expires_at = EXCLUDED.expires_at,
      status = 'active',
      revoked_at = NULL;

  RETURN jsonb_build_object(
    'valid', true,
    'key_id', v_key_id,
    'expires_at', v_expires_at,
    'tier', coalesce(v_row->>'tier', v_row->>'plan', 'standard')
  );
END;
$$;

-- 5. Live session revalidation RPC
CREATE OR REPLACE FUNCTION public.validate_luffi_license_session(
  p_session_token_hash text,
  p_device_id text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_act record;
  v_row jsonb;
  v_status text;
  v_revoked boolean;
  v_is_revoked boolean;
  v_expires_at timestamptz;
BEGIN
  SELECT *
  INTO v_act
  FROM public.key_activations
  WHERE session_token_hash = p_session_token_hash
    AND status = 'active'
  LIMIT 1;

  IF v_act IS NULL THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'SESSION_NOT_FOUND',
      'error_message', 'License session is no longer active.'
    );
  END IF;

  IF v_act.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'REVOKED_KEY',
      'error_message', 'This license session has been revoked.'
    );
  END IF;

  IF p_device_id <> '' AND v_act.device_id <> '' AND v_act.device_id <> p_device_id THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'DEVICE_MISMATCH',
      'error_message', 'License session is bound to another device.'
    );
  END IF;

  SELECT to_jsonb(k)
  INTO v_row
  FROM public.keys k
  WHERE k.id::text = v_act.key_id
  LIMIT 1;

  IF v_row IS NULL THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'INVALID_KEY',
      'error_message', 'License key no longer exists.'
    );
  END IF;

  v_status := lower(coalesce(v_row->>'status', 'active'));
  v_revoked := coalesce((v_row->>'revoked')::boolean, false);
  v_is_revoked := coalesce((v_row->>'is_revoked')::boolean, false);
  v_expires_at := NULLIF(coalesce(v_row->>'expires_at', v_row->>'expired_at', ''), '')::timestamptz;

  IF v_revoked OR v_is_revoked OR v_status IN ('revoked', 'disabled', 'inactive', 'banned') THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'REVOKED_KEY',
      'error_message', 'This license key has been revoked.'
    );
  END IF;

  IF v_status = 'expired' OR (v_expires_at IS NOT NULL AND v_expires_at <= now()) THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'EXPIRED_KEY',
      'error_message', 'This license key has expired.'
    );
  END IF;

  UPDATE public.key_activations
  SET last_verified_at = now(),
      expires_at = v_expires_at
  WHERE id = v_act.id;

  RETURN jsonb_build_object(
    'valid', true,
    'key_id', v_act.key_id,
    'expires_at', v_expires_at,
    'tier', coalesce(v_row->>'tier', v_row->>'plan', 'standard')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_luffi_license_key(text, text, text, text, text, text) FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_luffi_license_session(text, text) FROM anon, authenticated;
