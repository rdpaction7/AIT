-- Luffi Daily Key Quota Enforcement (1,000 keys in total per UTC day)
-- Enforces a hard cap of 1,000 keys/day on both:
--   1. Key generation/creation (INSERTs into public.keys via trigger + advisory lock)
--   2. First-time key activations/bindings (bind_and_activate_luffi_key & precheck_luffi_license_key)

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'created_at'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'keys' AND column_name = 'bound_at'
  ) THEN
    ALTER TABLE public.keys ADD COLUMN bound_at timestamptz;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_keys_created_at ON public.keys (created_at);
CREATE INDEX IF NOT EXISTS idx_keys_bound_at ON public.keys (bound_at);

-- 1. Trigger function: Cap total keys created in public.keys at 1,000 per UTC day
CREATE OR REPLACE FUNCTION public.enforce_daily_keys_quota()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_day_start timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_created_today integer;
BEGIN
  -- Serialize concurrent key creation checks to prevent race conditions past 1,000
  PERFORM pg_advisory_xact_lock(hashtext('public.keys.daily_create_quota'));

  SELECT count(*)
  INTO v_created_today
  FROM public.keys
  WHERE created_at >= v_day_start;

  IF v_created_today >= 1000 THEN
    RAISE EXCEPTION 'Daily quota of 1,000 keys per day has been reached. Please try again tomorrow.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_daily_keys_quota ON public.keys;
CREATE TRIGGER trg_enforce_daily_keys_quota
  BEFORE INSERT ON public.keys
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_daily_keys_quota();

-- 2. Helper RPC: Inspect current UTC daily key quota usage
CREATE OR REPLACE FUNCTION public.get_luffi_daily_key_quota()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_day_start timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_resets_at timestamptz := v_day_start + interval '1 day';
  v_created_today integer;
  v_activated_today integer;
BEGIN
  SELECT count(*)
  INTO v_created_today
  FROM public.keys
  WHERE created_at >= v_day_start;

  SELECT count(*)
  INTO v_activated_today
  FROM public.keys
  WHERE bound_at >= v_day_start;

  RETURN jsonb_build_object(
    'daily_limit', 1000,
    'created_today', v_created_today,
    'activated_today', v_activated_today,
    'remaining_create', GREATEST(0, 1000 - v_created_today),
    'remaining_activate', GREATEST(0, 1000 - v_activated_today),
    'resets_at', v_resets_at
  );
END;
$$;

-- 3. Update Step-1 RPC: Check daily activation quota (1,000/day) for unbound keys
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
  v_day_start timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_activated_today integer;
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

  IF (v_used OR v_status = 'used' OR v_act_count >= v_max_act) AND v_bound_uid = '' AND v_bound_email = '' THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error_code', 'ALREADY_USED',
      'error_message', 'This license key has already been redeemed.'
    );
  END IF;

  -- Enforce 1,000 first-time key activations/day quota
  IF v_bound_uid = '' AND v_bound_email = '' THEN
    SELECT count(*)
    INTO v_activated_today
    FROM public.keys
    WHERE bound_at >= v_day_start;

    IF v_activated_today >= 1000 THEN
      RETURN jsonb_build_object(
        'valid', false,
        'error_code', 'DAILY_QUOTA_EXCEEDED',
        'error_message', 'Daily quota of 1,000 keys per day has been reached. Please try again tomorrow.'
      );
    END IF;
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

-- 4. Update Step-2 RPC: Atomically enforce 1,000/day key activation quota when binding a new key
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
  v_day_start timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_activated_today integer;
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

    -- Serialize concurrent first-time key bindings and cap at 1,000 per UTC day
    PERFORM pg_advisory_xact_lock(hashtext('public.keys.daily_activation_quota'));

    SELECT count(*)
    INTO v_activated_today
    FROM public.keys
    WHERE bound_at >= v_day_start;

    IF v_activated_today >= 1000 THEN
      RETURN jsonb_build_object(
        'valid', false,
        'error_code', 'DAILY_QUOTA_EXCEEDED',
        'error_message', 'Daily quota of 1,000 keys per day has been reached. Please try again tomorrow.'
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

REVOKE ALL ON FUNCTION public.get_luffi_daily_key_quota() FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.precheck_luffi_license_key(text) FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.bind_and_activate_luffi_key(text, text, text, text, text, text, text, text) FROM anon, authenticated;
