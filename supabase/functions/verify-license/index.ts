// Supabase Edge Function: verify-license
// Validates, atomically activates, and revalidates Luffi license keys against the shared `keys` table.

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response> | Response): void;
};

interface SessionTokenPayload {
  keyId: string;
  keyHash: string;
  deviceId: string;
  iat: number;
  exp: number;
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days max ceiling (always revalidated against DB)
const KEY_COLUMNS = ['key', 'license_key', 'code', 'token'] as const;

function getAllowedCorsOrigin(req: Request): string {
  const origin = (req.headers.get('origin') || '').trim();
  if (!origin) return 'https://luffi.tech';

  const configured = (Deno.env.get('ALLOWED_ORIGINS') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (configured.length > 0) {
    return configured.includes(origin) ? origin : configured[0];
  }

  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === 'luffi.tech' ||
      host.endsWith('.luffi.tech') ||
      host.endsWith('.pages.dev') ||
      host.endsWith('.vercel.app') ||
      host.endsWith('.run.app')
    ) {
      return origin;
    }
  } catch {
    // fallback below
  }

  return 'https://luffi.tech';
}

function buildCorsHeaders(req: Request): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': getAllowedCorsOrigin(req),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-client-info, x-luffi-device-id',
    'Vary': 'Origin',
    'Cache-Control': 'no-store',
  };
}

function jsonResponse(req: Request, status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...buildCorsHeaders(req),
    },
  });
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function getHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function signSessionToken(payload: SessionTokenPayload, secret: string): Promise<string> {
  const encodedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await getHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(encodedPayload))
  );
  return `lfk1.${encodedPayload}.${toBase64Url(sig)}`;
}

async function verifySessionToken(
  token: string,
  secret: string
): Promise<SessionTokenPayload | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'lfk1') return null;
    const key = await getHmacKey(secret);
    const sigBytes = fromBase64Url(parts[2]);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      new TextEncoder().encode(parts[1])
    );
    if (!ok) return null;
    const payload = JSON.parse(
      new TextDecoder().decode(fromBase64Url(parts[1]))
    ) as SessionTokenPayload;
    if (!payload?.keyId || !payload?.exp || Date.now() > payload.exp) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

async function supabaseRestFetch(
  supabaseUrl: string,
  serviceRoleKey: string,
  restPath: string,
  init: RequestInit = {}
): Promise<Response> {
  const base = supabaseUrl.replace(/\/+$/, '');
  const headers = new Headers(init.headers || {});
  headers.set('apikey', serviceRoleKey);
  headers.set('Authorization', `Bearer ${serviceRoleKey}`);
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(`${base}${restPath}`, { ...init, headers });
}

interface KeyRecordResult {
  row: Record<string, unknown>;
  keyColumn: string;
}

async function findKeyRecordDirect(
  supabaseUrl: string,
  serviceRoleKey: string,
  rawKey: string
): Promise<KeyRecordResult | null> {
  for (const col of KEY_COLUMNS) {
    const res = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?${encodeURIComponent(col)}=eq.${encodeURIComponent(rawKey)}&select=*&limit=1`,
      { method: 'GET' }
    );
    if (res.ok) {
      const rows = (await res.json()) as Record<string, unknown>[];
      if (Array.isArray(rows) && rows.length > 0) {
        return { row: rows[0], keyColumn: col };
      }
    }
  }
  return null;
}

function evaluateKeyState(
  row: Record<string, unknown>,
  deviceId: string
): { valid: true; keyId: string; expiresAt: string | null; tier: string } | { valid: false; errorCode: string; error: string } {
  const keyId = String(row.id ?? row.key ?? row.code ?? '');
  const status = String(row.status ?? 'active').trim().toLowerCase();
  const revoked = Boolean(row.revoked) || Boolean(row.is_revoked);
  const usedFlag = Boolean(row.used) || Boolean(row.is_used);
  const expiresAtRaw = (row.expires_at ?? row.expired_at ?? null) as string | null;
  const maxAct = Math.max(1, Number(row.max_activations ?? row.max_uses ?? 1) || 1);
  const actCount = Math.max(0, Number(row.activations_count ?? row.uses ?? 0) || 0);
  const activatedBy = String(row.activated_by ?? row.device_id ?? '').trim();

  if (revoked || ['revoked', 'disabled', 'inactive', 'banned'].includes(status)) {
    return {
      valid: false,
      errorCode: 'REVOKED_KEY',
      error: 'This license key has been revoked.',
    };
  }

  if (status === 'expired' || (expiresAtRaw && Date.parse(expiresAtRaw) <= Date.now())) {
    return {
      valid: false,
      errorCode: 'EXPIRED_KEY',
      error: 'This license key has expired.',
    };
  }

  const alreadyAtLimit = usedFlag || status === 'used' || actCount >= maxAct;
  if (alreadyAtLimit && (!deviceId || !activatedBy || activatedBy !== deviceId)) {
    return {
      valid: false,
      errorCode: 'ALREADY_USED',
      error: 'This license key has already been redeemed.',
    };
  }

  return {
    valid: true,
    keyId,
    expiresAt: expiresAtRaw || null,
    tier: String(row.tier ?? row.plan ?? 'standard'),
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: buildCorsHeaders(req) });
  }
  if (req.method !== 'POST') {
    return jsonResponse(req, 405, { valid: false, errorCode: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' });
  }

  const supabaseUrl = (
    Deno.env.get('LICENSE_SUPABASE_URL') ||
    Deno.env.get('SUPABASE_URL') ||
    ''
  ).trim();
  const serviceRoleKey = (
    Deno.env.get('LICENSE_SUPABASE_SERVICE_ROLE_KEY') ||
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ||
    ''
  ).trim();

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse(req, 500, {
      valid: false,
      errorCode: 'SERVER_MISCONFIGURED',
      error: 'License verification service is missing Supabase configuration.',
    });
  }

  const sessionSecret = (
    Deno.env.get('LICENSE_SESSION_SECRET') ||
    `luffi-edge-session-v1:${serviceRoleKey}`
  ).trim();

  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse(req, 400, {
      valid: false,
      errorCode: 'INVALID_BODY',
      error: 'Invalid JSON request payload.',
    });
  }

  const action = String(body.action || 'activate').trim().toLowerCase();
  const deviceId = String(body.deviceId || req.headers.get('x-luffi-device-id') || '')
    .trim()
    .slice(0, 128);
  const userAgent = String(req.headers.get('user-agent') || '').slice(0, 240);
  const ipHash = await sha256Hex(
    String(req.headers.get('x-forwarded-for') || req.headers.get('cf-connecting-ip') || 'unknown')
  );

  // --- Action: Validate an existing session token live against Supabase ---
  if (action === 'validate') {
    const rawToken = String(body.sessionToken || '').trim();
    if (!rawToken) {
      return jsonResponse(req, 401, {
        valid: false,
        errorCode: 'MISSING_SESSION',
        error: 'Authorization session is required.',
      });
    }

    const decoded = await verifySessionToken(rawToken, sessionSecret);
    if (!decoded) {
      return jsonResponse(req, 401, {
        valid: false,
        errorCode: 'INVALID_SESSION',
        error: 'Authorization session expired or invalid.',
      });
    }

    if (deviceId && decoded.deviceId && decoded.deviceId !== deviceId) {
      return jsonResponse(req, 403, {
        valid: false,
        errorCode: 'DEVICE_MISMATCH',
        error: 'Authorization session is bound to a different device.',
      });
    }

    const tokenHash = await sha256Hex(rawToken);
    const rpcRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      '/rest/v1/rpc/validate_luffi_license_session',
      {
        method: 'POST',
        body: JSON.stringify({
          p_session_token_hash: tokenHash,
          p_device_id: deviceId || decoded.deviceId || '',
        }),
      }
    );

    if (rpcRes.ok) {
      const rpcData = (await rpcRes.json()) as Record<string, unknown>;
      if (!rpcData?.valid) {
        return jsonResponse(req, 401, {
          valid: false,
          errorCode: String(rpcData?.error_code || 'INVALID_SESSION'),
          error: String(rpcData?.error_message || 'License key is no longer valid.'),
        });
      }
      return jsonResponse(req, 200, {
        valid: true,
        keyId: rpcData.key_id || decoded.keyId,
        expiresAt: rpcData.expires_at ?? null,
        tier: rpcData.tier ?? 'standard',
      });
    }

    // Fallback when SQL RPC hasn't been applied yet: verify key directly by id
    const keyRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?id=eq.${encodeURIComponent(decoded.keyId)}&select=*&limit=1`,
      { method: 'GET' }
    );
    if (!keyRes.ok) {
      return jsonResponse(req, 401, {
        valid: false,
        errorCode: 'VALIDATION_FAILED',
        error: 'Unable to validate license key.',
      });
    }
    const rows = (await keyRes.json()) as Record<string, unknown>[];
    if (!Array.isArray(rows) || rows.length === 0) {
      return jsonResponse(req, 401, {
        valid: false,
        errorCode: 'INVALID_KEY',
        error: 'License key no longer exists.',
      });
    }
    const row = rows[0];
    const status = String(row.status ?? 'active').trim().toLowerCase();
    const revoked = Boolean(row.revoked) || Boolean(row.is_revoked);
    const expiresAtRaw = (row.expires_at ?? row.expired_at ?? null) as string | null;
    if (revoked || ['revoked', 'disabled', 'inactive', 'banned'].includes(status)) {
      return jsonResponse(req, 403, {
        valid: false,
        errorCode: 'REVOKED_KEY',
        error: 'This license key has been revoked.',
      });
    }
    if (status === 'expired' || (expiresAtRaw && Date.parse(expiresAtRaw) <= Date.now())) {
      return jsonResponse(req, 403, {
        valid: false,
        errorCode: 'EXPIRED_KEY',
        error: 'This license key has expired.',
      });
    }

    return jsonResponse(req, 200, {
      valid: true,
      keyId: decoded.keyId,
      expiresAt: expiresAtRaw || null,
      tier: String(row.tier ?? row.plan ?? 'standard'),
    });
  }

  // --- Action: Activate a license key atomically ---
  const rawKey = String(body.licenseKey || body.key || '').trim();
  if (!rawKey) {
    return jsonResponse(req, 400, {
      valid: false,
      errorCode: 'MISSING_KEY',
      error: 'Please enter your license key.',
    });
  }
  if (rawKey.length > 256) {
    return jsonResponse(req, 400, {
      valid: false,
      errorCode: 'INVALID_KEY',
      error: 'Invalid license key format.',
    });
  }

  const keyHash = await sha256Hex(rawKey);
  const now = Date.now();
  const effectiveDevice = deviceId || `dev_${ipHash.slice(0, 16)}`;

  // Pre-mint candidate session token; hash stored atomically in DB on success
  const draftPayload: SessionTokenPayload = {
    keyId: keyHash.slice(0, 24),
    keyHash,
    deviceId: effectiveDevice,
    iat: now,
    exp: now + SESSION_TTL_MS,
  };
  const preliminaryToken = await signSessionToken(draftPayload, sessionSecret);
  const preliminaryHash = await sha256Hex(preliminaryToken);

  // 1. Primary path: atomic Postgres RPC with FOR UPDATE row lock
  const rpcRes = await supabaseRestFetch(
    supabaseUrl,
    serviceRoleKey,
    '/rest/v1/rpc/activate_luffi_license_key',
    {
      method: 'POST',
      body: JSON.stringify({
        p_raw_key: rawKey,
        p_key_hash: keyHash,
        p_device_id: effectiveDevice,
        p_session_token_hash: preliminaryHash,
        p_user_agent: userAgent,
        p_ip_hash: ipHash,
      }),
    }
  );

  if (rpcRes.ok) {
    const rpcData = (await rpcRes.json()) as Record<string, unknown>;
    if (!rpcData?.valid) {
      return jsonResponse(req, 403, {
        valid: false,
        errorCode: String(rpcData?.error_code || 'INVALID_KEY'),
        error: String(rpcData?.error_message || 'Invalid license key.'),
      });
    }

    const finalKeyId = String(rpcData.key_id || draftPayload.keyId);
    const expiresAtStr = (rpcData.expires_at ?? null) as string | null;
    const keyExpMs = expiresAtStr ? Date.parse(expiresAtStr) : 0;
    const effectiveExp =
      keyExpMs && !Number.isNaN(keyExpMs)
        ? Math.min(now + SESSION_TTL_MS, keyExpMs)
        : now + SESSION_TTL_MS;

    // If keyId from DB matches draft or differs, issue final signed token & update activation hash if needed
    let finalToken = preliminaryToken;
    if (finalKeyId !== draftPayload.keyId || effectiveExp !== draftPayload.exp) {
      finalToken = await signSessionToken(
        {
          keyId: finalKeyId,
          keyHash,
          deviceId: effectiveDevice,
          iat: now,
          exp: effectiveExp,
        },
        sessionSecret
      );
      const finalHash = await sha256Hex(finalToken);
      await supabaseRestFetch(
        supabaseUrl,
        serviceRoleKey,
        `/rest/v1/key_activations?session_token_hash=eq.${encodeURIComponent(preliminaryHash)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ session_token_hash: finalHash }),
        }
      ).catch(() => {});
    }

    return jsonResponse(req, 200, {
      valid: true,
      sessionToken: finalToken,
      keyId: finalKeyId,
      expiresAt: expiresAtStr,
      tier: String(rpcData.tier || 'standard'),
    });
  }

  // 2. Fallback path if SQL RPC hasn't been deployed on the Supabase project yet:
  //    Conditional atomic PATCH against `public.keys` prevents double redemption.
  const found = await findKeyRecordDirect(supabaseUrl, serviceRoleKey, rawKey);
  if (!found) {
    return jsonResponse(req, 403, {
      valid: false,
      errorCode: 'INVALID_KEY',
      error: 'Invalid license key. Please check your key and try again.',
    });
  }

  const evalResult = evaluateKeyState(found.row, effectiveDevice);
  if (!evalResult.valid) {
    return jsonResponse(req, 403, {
      valid: false,
      errorCode: evalResult.errorCode,
      error: evalResult.error,
    });
  }

  const row = found.row;
  const hasActivationsCol = Object.prototype.hasOwnProperty.call(row, 'activations_count');
  const hasUsesCol = Object.prototype.hasOwnProperty.call(row, 'uses');
  const hasUsedCol = Object.prototype.hasOwnProperty.call(row, 'used');
  const hasStatusCol = Object.prototype.hasOwnProperty.call(row, 'status');
  const maxAct = Math.max(1, Number(row.max_activations ?? row.max_uses ?? 1) || 1);
  const curCount = Math.max(0, Number(row.activations_count ?? row.uses ?? 0) || 0);
  const alreadyBoundToSameDevice = String(row.activated_by ?? '') === effectiveDevice;

  if (!alreadyBoundToSameDevice) {
    const patchBody: Record<string, unknown> = {};
    const filters: string[] = [`${encodeURIComponent(found.keyColumn)}=eq.${encodeURIComponent(rawKey)}`];

    if (hasActivationsCol) {
      patchBody.activations_count = curCount + 1;
      filters.push(`activations_count=eq.${curCount}`);
    } else if (hasUsesCol) {
      patchBody.uses = curCount + 1;
      filters.push(`uses=eq.${curCount}`);
    }

    if (hasUsedCol && curCount + 1 >= maxAct) {
      patchBody.used = true;
      filters.push('used=eq.false');
    }

    if (hasStatusCol && curCount + 1 >= maxAct) {
      patchBody.status = 'used';
      if (typeof row.status === 'string') {
        filters.push(`status=eq.${encodeURIComponent(row.status)}`);
      }
    }

    if (Object.prototype.hasOwnProperty.call(row, 'activated_at')) {
      patchBody.activated_at = row.activated_at || new Date().toISOString();
    }
    if (Object.prototype.hasOwnProperty.call(row, 'activated_by')) {
      patchBody.activated_by = effectiveDevice;
    }

    if (Object.keys(patchBody).length > 0) {
      const patchRes = await supabaseRestFetch(
        supabaseUrl,
        serviceRoleKey,
        `/rest/v1/keys?${filters.join('&')}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify(patchBody),
        }
      );
      if (patchRes.ok) {
        const updatedRows = (await patchRes.json()) as Record<string, unknown>[];
        if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
          return jsonResponse(req, 409, {
            valid: false,
            errorCode: 'ALREADY_USED',
            error: 'This license key has already been redeemed.',
          });
        }
      }
    }
  }

  const keyExpMs = evalResult.expiresAt ? Date.parse(evalResult.expiresAt) : 0;
  const effectiveExp =
    keyExpMs && !Number.isNaN(keyExpMs)
      ? Math.min(now + SESSION_TTL_MS, keyExpMs)
      : now + SESSION_TTL_MS;

  const finalToken = await signSessionToken(
    {
      keyId: evalResult.keyId,
      keyHash,
      deviceId: effectiveDevice,
      iat: now,
      exp: effectiveExp,
    },
    sessionSecret
  );

  return jsonResponse(req, 200, {
    valid: true,
    sessionToken: finalToken,
    keyId: evalResult.keyId,
    expiresAt: evalResult.expiresAt,
    tier: evalResult.tier,
  });
});
