-- Luffi License Gate Schema, Google Account Binding, RLS Hardening & Atomic RPCs
-- Safe to run against the shared gen.luffi.tech Supabase project.

-- 1. Ensure shared public.keys table has non-destructive activation, revocation, & Google account binding columns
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
  bound_user_id text,
  bound_email text,
  bound_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'status'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN status text NOT NULL DEFAULT 'active';
  END IF;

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

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'bound_user_id'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN bound_user_id text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'bound_email'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN bound_email text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'bound_at'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN bound_at timestamptz;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_keys_bound_user_id ON public.keys (bound_user_id);
CREATE INDEX IF NOT EXISTS idx_keys_bound_email ON public.keys (lower(bound_email));

-- 2. Activation records table (stores per-device bindings, Google account link, & hashed session tokens)
CREATE TABLE IF NOT EXISTS public.key_activations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id text NOT NULL,
  key_hash text NOT NULL,
  user_id text,
  user_email text,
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

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'key_activations' AND column_name = 'user_id'
  ) THEN
    ALTER TABLE public.key_activations ADD COLUMN user_id text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'key_activations' AND column_name = 'user_email'
  ) THEN
    ALTER TABLE public.key_activations ADD COLUMN user_email text;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_key_activations_session_hash
  ON public.key_activations (session_token_hash);

CREATE INDEX IF NOT EXISTS idx_key_activations_key_id
  ON public.key_activations (key_id);

CREATE INDEX IF NOT EXISTS idx_key_activations_user_id
  ON public.key_activations (user_id);

-- 3. Strict Row Level Security (no direct client reads/writes; service_role only)
ALTER TABLE public.keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.key_activations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.keys FROM anon, authenticated;
REVOKE ALL ON TABLE public.key_activations FROM anon, authenticated;

-- 4. Step-1 RPC: Validate license key before prompting for Google account linking (read-only check)
CREATE OR REPLACE FUNCTION public.precheck_luffi_license_key(
  p_raw_key text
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
  v_bound_uid text;
  v_bound_email text;
  v_clean_key text := trim(coalesce(p_raw_key, ''));
BEGIN
  IF v_clean_key = '' THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'MISSING_KEY',
      'error_message', 'Please enter your license key.'
    );
  END IF;

  SELECT to_jsonb(k)
  INTO v_row
  FROM public.keys k
  WHERE EXISTS (
    SELECT 1 FROM jsonb_each_text(to_jsonb(k)) kv
    WHERE kv.key NOT IN ('id', 'status', 'created_at', 'activated_at', 'expires_at', 'bound_at', 'bound_user_id', 'bound_email', 'user_id', 'device_id', 'ip_hash', 'user_agent')
      AND (
        upper(trim(kv.value)) = upper(v_clean_key)
        OR upper(trim(replace(kv.value, '-', ''))) = upper(trim(replace(v_clean_key, '-', '')))
      )
  )
  LIMIT 1;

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
  v_bound_uid := trim(coalesce(v_row->>'bound_user_id', ''));
  v_bound_email := trim(coalesce(v_row->>'bound_email', ''));

  IF v_revoked OR v_is_revoked OR coalesce((v_row->>'is_active')::boolean, true) = false OR v_status IN ('revoked', 'disabled', 'inactive', 'banned') THEN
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

  -- If key was already used WITHOUT any Google account binding, reject as already redeemed
  IF (v_used OR v_status = 'used' OR v_act_count >= v_max_act) AND v_bound_uid = '' AND v_bound_email = '' THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'ALREADY_USED',
      'error_message', 'This license key has already been redeemed.'
    );
  END IF;

  RETURN jsonb_build_object(
    'valid', true,
    'key_id', v_key_id,
    'expires_at', v_expires_at,
    'tier', coalesce(v_row->>'tier', v_row->>'plan', 'standard'),
    'already_bound', (v_bound_uid <> '' OR v_bound_email <> '')
  );
END;
$$;

-- 5. Step-2 RPC: Atomically bind validated key to a Google account & activate device session
CREATE OR REPLACE FUNCTION public.bind_and_activate_luffi_key(
  p_raw_key text,
  p_key_hash text,
  p_user_id text,
  p_user_email text,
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
  v_bound_uid text;
  v_bound_email text;
  v_clean_key text := trim(coalesce(p_raw_key, ''));
  v_clean_uid text := trim(coalesce(p_user_id, ''));
  v_clean_email text := lower(trim(coalesce(p_user_email, '')));
  v_clean_device text := trim(coalesce(p_device_id, ''));
BEGIN
  IF v_clean_key = '' THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'MISSING_KEY',
      'error_message', 'Please enter your license key.'
    );
  END IF;

  IF v_clean_uid = '' OR v_clean_email = '' THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'GOOGLE_AUTH_REQUIRED',
      'error_message', 'Sign in with Google is required to bind this key.'
    );
  END IF;

  IF v_clean_device = '' THEN
    v_clean_device := 'default-device';
  END IF;

  SELECT to_jsonb(k)
  INTO v_row
  FROM public.keys k
  WHERE EXISTS (
    SELECT 1 FROM jsonb_each_text(to_jsonb(k)) kv
    WHERE kv.key NOT IN ('id', 'status', 'created_at', 'activated_at', 'expires_at', 'bound_at', 'bound_user_id', 'bound_email', 'user_id', 'device_id', 'ip_hash', 'user_agent')
      AND (
        upper(trim(kv.value)) = upper(v_clean_key)
        OR upper(trim(replace(kv.value, '-', ''))) = upper(trim(replace(v_clean_key, '-', '')))
      )
  )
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
  v_bound_uid := trim(coalesce(v_row->>'bound_user_id', ''));
  v_bound_email := lower(trim(coalesce(v_row->>'bound_email', '')));

  IF v_revoked OR v_is_revoked OR coalesce((v_row->>'is_active')::boolean, true) = false OR v_status IN ('revoked', 'disabled', 'inactive', 'banned') THEN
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

  -- Check existing Google binding ownership
  IF v_bound_uid <> '' OR v_bound_email <> '' THEN
    IF (v_bound_uid <> '' AND v_bound_uid <> v_clean_uid) AND (v_bound_email <> '' AND v_bound_email <> v_clean_email) THEN
      RETURN jsonb_build_object(
        'valid', false,
        'error_code', 'KEY_BOUND_TO_OTHER_ACCOUNT',
        'error_message', 'This license key is already bound to another Google account.'
      );
    END IF;

    -- Backfill UID if previously matched by email
    IF v_bound_uid = '' THEN
      UPDATE public.keys
      SET bound_user_id = v_clean_uid,
          bound_email = v_clean_email,
          bound_at = coalesce(bound_at, now())
      WHERE id::text = v_key_id;
    END IF;
  ELSE
    -- First-time binding: verify not already redeemed without an account
    IF v_used OR v_status = 'used' OR v_act_count >= v_max_act THEN
      RETURN jsonb_build_object(
        'valid', false,
        'error_code', 'ALREADY_USED',
        'error_message', 'This license key has already been redeemed.'
      );
    END IF;

    UPDATE public.keys
    SET bound_user_id = v_clean_uid,
        bound_email = v_clean_email,
        bound_at = now(),
        activations_count = coalesce(activations_count, 0) + 1,
        activated_at = coalesce(activated_at, now()),
        activated_by = coalesce(nullif(activated_by, ''), v_clean_uid),
        status = CASE
          WHEN coalesce(activations_count, 0) + 1 >= v_max_act THEN 'used'
          ELSE status
        END
    WHERE id::text = v_key_id;
  END IF;

  INSERT INTO public.key_activations (
    key_id,
    key_hash,
    user_id,
    user_email,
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
    v_clean_uid,
    v_clean_email,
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
      user_id = EXCLUDED.user_id,
      user_email = EXCLUDED.user_email,
      last_verified_at = now(),
      expires_at = EXCLUDED.expires_at,
      status = 'active',
      revoked_at = NULL;

  RETURN jsonb_build_object(
    'valid', true,
    'key_id', v_key_id,
    'expires_at', v_expires_at,
    'tier', coalesce(v_row->>'tier', v_row->>'plan', 'standard'),
    'bound_email', v_clean_email
  );
END;
$$;

-- 6. Cross-device login RPC: Look up valid key bound to Google account (no key re-entry needed)
CREATE OR REPLACE FUNCTION public.lookup_luffi_license_by_account(
  p_user_id text,
  p_user_email text,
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
  v_raw_key text;
  v_status text;
  v_revoked boolean;
  v_is_revoked boolean;
  v_expires_at timestamptz;
  v_clean_uid text := trim(coalesce(p_user_id, ''));
  v_clean_email text := lower(trim(coalesce(p_user_email, '')));
  v_clean_device text := trim(coalesce(p_device_id, ''));
BEGIN
  IF v_clean_uid = '' AND v_clean_email = '' THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'GOOGLE_AUTH_REQUIRED',
      'error_message', 'Sign in with Google is required.'
    );
  END IF;

  IF v_clean_device = '' THEN
    v_clean_device := 'default-device';
  END IF;

  -- Prefer active/unexpired bound key for this Google account
  SELECT to_jsonb(k)
  INTO v_row
  FROM public.keys k
  WHERE (
    (v_clean_uid <> '' AND k.bound_user_id = v_clean_uid)
    OR (v_clean_email <> '' AND lower(coalesce(k.bound_email, '')) = v_clean_email)
  )
  ORDER BY
    (NOT coalesce(k.revoked, false) AND lower(coalesce(k.status, 'active')) NOT IN ('revoked', 'disabled', 'inactive', 'banned', 'expired') AND (k.expires_at IS NULL OR k.expires_at > now())) DESC,
    k.expires_at DESC NULLS FIRST,
    k.bound_at DESC NULLS LAST
  LIMIT 1;

  IF v_row IS NULL THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'NO_BOUND_KEY',
      'error_message', 'No license key is linked to this Google account yet. Enter your license key to activate.'
    );
  END IF;

  v_key_id := coalesce(v_row->>'id', '');
  v_raw_key := coalesce(
    v_row->>'key',
    v_row->>'license_key',
    v_row->>'code',
    v_row->>'token',
    v_key_id
  );
  v_status := lower(coalesce(v_row->>'status', 'active'));
  v_revoked := coalesce((v_row->>'revoked')::boolean, false);
  v_is_revoked := coalesce((v_row->>'is_revoked')::boolean, false);
  v_expires_at := NULLIF(coalesce(v_row->>'expires_at', v_row->>'expired_at', ''), '')::timestamptz;

  IF v_revoked OR v_is_revoked OR v_status IN ('revoked', 'disabled', 'inactive', 'banned') THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'REVOKED_KEY',
      'error_message', 'The license key linked to your Google account has been revoked.'
    );
  END IF;

  IF v_status = 'expired' OR (v_expires_at IS NOT NULL AND v_expires_at <= now()) THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'EXPIRED_KEY',
      'error_message', 'The license key linked to your Google account has expired.'
    );
  END IF;

  -- Sync bound_user_id if matched via email
  IF coalesce(v_row->>'bound_user_id', '') = '' AND v_clean_uid <> '' THEN
    UPDATE public.keys
    SET bound_user_id = v_clean_uid,
        bound_email = coalesce(nullif(bound_email, ''), v_clean_email)
    WHERE id::text = v_key_id;
  END IF;

  INSERT INTO public.key_activations (
    key_id,
    key_hash,
    user_id,
    user_email,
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
    encode(sha256(convert_to(v_raw_key, 'UTF8')), 'hex'),
    v_clean_uid,
    v_clean_email,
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
      user_id = EXCLUDED.user_id,
      user_email = EXCLUDED.user_email,
      last_verified_at = now(),
      expires_at = EXCLUDED.expires_at,
      status = 'active',
      revoked_at = NULL;

  RETURN jsonb_build_object(
    'valid', true,
    'key_id', v_key_id,
    'expires_at', v_expires_at,
    'tier', coalesce(v_row->>'tier', v_row->>'plan', 'standard'),
    'bound_email', v_clean_email
  );
END;
$$;

-- 7. Live session revalidation RPC (requires active key_activations row + valid non-revoked bound key)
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
    'tier', coalesce(v_row->>'tier', v_row->>'plan', 'standard'),
    'bound_email', coalesce(v_act.user_email, v_row->>'bound_email', '')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.precheck_luffi_license_key(text) FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.bind_and_activate_luffi_key(text, text, text, text, text, text, text, text) FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.lookup_luffi_license_by_account(text, text, text, text, text, text) FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_luffi_license_session(text, text) FROM anon, authenticated;
