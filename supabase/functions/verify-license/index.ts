// Supabase Edge Function: verify-license
// Validates license keys, verifies Google Firebase ID tokens, atomically binds keys to Google accounts,
// unlocks across devices via Google sign-in, and revalidates live sessions.

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response> | Response): void;
};

interface SessionTokenPayload {
  keyId: string;
  keyHash: string;
  userId: string;
  userEmail: string;
  deviceId: string;
  iat: number;
  exp: number;
}

interface PendingLinkPayload {
  kind: 'pending_link';
  rawKey: string;
  keyId: string;
  keyHash: string;
  deviceId: string;
  iat: number;
  exp: number;
}

interface VerifiedGoogleUser {
  uid: string;
  email: string;
  emailVerified: boolean;
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days max ceiling (always revalidated against DB)
const PENDING_LINK_TTL_MS = 15 * 60 * 1000; // 15 min window to finish Google sign-in after key check
const KEY_COLUMNS = [
  'key',
  'license_key',
  'code',
  'token',
  'key_code',
  'access_key',
  'license',
  'licenseKey',
  'license_code',
  'secret',
  'value',
] as const;
const DEFAULT_FIREBASE_PROJECT_ID = 'aliveinternet-2be17';
const ADMIN_EMAILS = new Set(['sapnalalwani0000@gmail.com', 'tanishqlalwani202@gmail.com']);
const DAILY_KEY_QUOTA = 1000;

let cachedGoogleJwks: { keys: Array<Record<string, unknown>>; expiresAt: number } | null = null;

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

async function signTokenWithPrefix(prefix: string, payload: unknown, secret: string): Promise<string> {
  const encodedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await getHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(encodedPayload))
  );
  return `${prefix}.${encodedPayload}.${toBase64Url(sig)}`;
}

async function verifyTokenWithPrefix<T extends { exp?: number }>(
  token: string,
  expectedPrefix: string,
  secret: string
): Promise<T | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== expectedPrefix) return null;
    const key = await getHmacKey(secret);
    const sigBytes = fromBase64Url(parts[2]);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      new TextEncoder().encode(parts[1])
    );
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1]))) as T;
    if (!payload?.exp || Date.now() > payload.exp) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

async function fetchGooglePublicJwks(): Promise<Array<Record<string, unknown>>> {
  if (cachedGoogleJwks && Date.now() < cachedGoogleJwks.expiresAt) {
    return cachedGoogleJwks.keys;
  }
  const res = await fetch(
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
  );
  if (!res.ok) {
    throw new Error('Failed to fetch Google authentication certificates.');
  }
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Math.min(3600, Number(maxAgeMatch[1])) * 1000 : 300_000;
  const json = (await res.json()) as { keys?: Array<Record<string, unknown>> };
  const keys = Array.isArray(json.keys) ? json.keys : [];
  cachedGoogleJwks = { keys, expiresAt: Date.now() + ttlMs };
  return keys;
}

async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedGoogleUser> {
  const parts = idToken.trim().split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid Google authentication token.');
  }
  const header = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0]))) as {
    alg?: string;
    kid?: string;
  };
  const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1]))) as {
    iss?: string;
    aud?: string;
    sub?: string;
    email?: string;
    email_verified?: boolean;
    exp?: number;
    iat?: number;
    firebase?: { sign_in_provider?: string };
  };

  const projectId = (Deno.env.get('FIREBASE_PROJECT_ID') || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const nowSec = Math.floor(Date.now() / 1000);

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported authentication token algorithm.');
  }
  if (payload.aud !== projectId) {
    throw new Error('Authentication token audience mismatch.');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Authentication token issuer mismatch.');
  }
  if (!payload.sub || typeof payload.sub !== 'string') {
    throw new Error('Authentication token missing user ID.');
  }
  if (!payload.exp || payload.exp <= nowSec) {
    throw new Error('Google authentication session expired. Please sign in again.');
  }
  if (payload.iat && payload.iat > nowSec + 300) {
    throw new Error('Authentication token timestamp invalid.');
  }
  const signInProvider = String(payload.firebase?.sign_in_provider || '').toLowerCase();
  const emailLower = String(payload.email || '').trim().toLowerCase();
  const isAdminPasswordLogin = signInProvider === 'password' && ADMIN_EMAILS.has(emailLower);
  if (signInProvider !== 'google.com' && !isAdminPasswordLogin) {
    throw new Error('Google sign-in is required to link or unlock a license key.');
  }

  const jwks = await fetchGooglePublicJwks();
  const jwk = jwks.find((k) => k.kid === header.kid);
  if (!jwk) {
    // Refresh JWKS once in case of key rotation
    cachedGoogleJwks = null;
    const fresh = await fetchGooglePublicJwks();
    const retryJwk = fresh.find((k) => k.kid === header.kid);
    if (!retryJwk) {
      throw new Error('Google signing certificate not found.');
    }
    return await verifyJwtSignatureWithJwk(parts, retryJwk, payload);
  }

  return await verifyJwtSignatureWithJwk(parts, jwk, payload);
}

async function verifyJwtSignatureWithJwk(
  parts: string[],
  jwk: Record<string, unknown>,
  payload: { sub?: string; email?: string; email_verified?: boolean }
): Promise<VerifiedGoogleUser> {
  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const sigBytes = fromBase64Url(parts[2]);
  const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, sigBytes, signedData);
  if (!ok) {
    throw new Error('Invalid Google authentication signature.');
  }

  const email = String(payload.email || '').trim().toLowerCase();
  if (!email || (!payload.email_verified && !ADMIN_EMAILS.has(email))) {
    throw new Error('A verified Google account email is required.');
  }

  return {
    uid: String(payload.sub),
    email,
    emailVerified: Boolean(payload.email_verified),
  };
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

function getUtcDayStartIso(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

async function countTodayActivatedKeys(
  supabaseUrl: string,
  serviceRoleKey: string
): Promise<number> {
  try {
    const dayStart = getUtcDayStartIso();
    const res = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?bound_at=gte.${encodeURIComponent(dayStart)}&select=id`,
      {
        method: 'HEAD',
        headers: { Prefer: 'count=exact' },
      }
    );
    const range = res.headers.get('content-range') || '';
    const slashIdx = range.indexOf('/');
    if (slashIdx !== -1) {
      const total = Number(range.slice(slashIdx + 1));
      if (Number.isFinite(total)) return total;
    }
  } catch {
    // ignore count failure
  }
  return 0;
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

function evaluateKeyRowForPrecheck(row: Record<string, unknown>): {
  valid: true;
  keyId: string;
  expiresAt: string | null;
  tier: string;
  alreadyBound: boolean;
} | { valid: false; errorCode: string; error: string } {
  const keyId = String(row.id ?? row.key ?? row.code ?? '');
  const status = String(row.status ?? 'active').trim().toLowerCase();
  const revoked = Boolean(row.revoked) || Boolean(row.is_revoked) || row.is_active === false;
  const usedFlag = Boolean(row.used) || Boolean(row.is_used);
  const expiresAtRaw = (row.expires_at ?? row.expired_at ?? null) as string | null;
  const maxAct = Math.max(1, Number(row.max_activations ?? row.max_uses ?? 1) || 1);
  const actCount = Math.max(0, Number(row.activations_count ?? row.uses ?? 0) || 0);
  const boundUid = String(row.bound_user_id ?? '').trim();
  const boundEmail = String(row.bound_email ?? '').trim();

  if (revoked || ['revoked', 'disabled', 'inactive', 'banned'].includes(status)) {
    return { valid: false, errorCode: 'REVOKED_KEY', error: 'This license key has been revoked.' };
  }

  if (status === 'expired' || (expiresAtRaw && Date.parse(expiresAtRaw) <= Date.now())) {
    return { valid: false, errorCode: 'EXPIRED_KEY', error: 'This license key has expired.' };
  }

  const alreadyAtLimit = usedFlag || status === 'used' || actCount >= maxAct;
  if (alreadyAtLimit && !boundUid && !boundEmail) {
    return { valid: false, errorCode: 'ALREADY_USED', error: 'This license key has already been redeemed.' };
  }

  return {
    valid: true,
    keyId,
    expiresAt: expiresAtRaw || null,
    tier: String(row.tier ?? row.plan ?? 'standard'),
    alreadyBound: Boolean(boundUid || boundEmail),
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

  const action = String(body.action || 'precheck').trim().toLowerCase();
  const deviceId = String(body.deviceId || req.headers.get('x-luffi-device-id') || '')
    .trim()
    .slice(0, 128);
  const userAgent = String(req.headers.get('user-agent') || '').slice(0, 240);
  const ipHash = await sha256Hex(
    String(req.headers.get('x-forwarded-for') || req.headers.get('cf-connecting-ip') || 'unknown')
  );
  const now = Date.now();
  const effectiveDevice = deviceId || `dev_${ipHash.slice(0, 16)}`;

  // --- Action 1: Validate an existing active session token live against Supabase ---
  if (action === 'validate') {
    const rawToken = String(body.sessionToken || '').trim();
    if (!rawToken) {
      return jsonResponse(req, 401, {
        valid: false,
        errorCode: 'MISSING_SESSION',
        error: 'Authorization session is required.',
      });
    }

    const decoded = await verifyTokenWithPrefix<SessionTokenPayload>(rawToken, 'lfk1', sessionSecret);
    if (!decoded || !decoded.keyId) {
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

    const decodedEmailLower = String(decoded.userEmail || '').trim().toLowerCase();
    if (decoded.keyId === 'admin-unlimited' && ADMIN_EMAILS.has(decodedEmailLower)) {
      return jsonResponse(req, 200, {
        valid: true,
        keyId: 'admin-unlimited',
        expiresAt: null,
        tier: 'admin',
        boundEmail: decodedEmailLower,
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
        boundEmail: rpcData.bound_email || decoded.userEmail || '',
      });
    }

    // Fallback check directly against `keys`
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
      boundEmail: String(row.bound_email ?? decoded.userEmail ?? ''),
    });
  }

  // --- Action 2: Precheck key validity before requiring Google sign-in binding ---
  if (action === 'precheck') {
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

    const rpcRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      '/rest/v1/rpc/precheck_luffi_license_key',
      {
        method: 'POST',
        body: JSON.stringify({ p_raw_key: rawKey }),
      }
    );

    let keyId = '';
    let expiresAt: string | null = null;
    let tier = 'standard';
    let alreadyBound = false;

    if (rpcRes.ok) {
      const rpcData = (await rpcRes.json()) as Record<string, unknown>;
      if (!rpcData?.valid) {
        const errCode = String(rpcData?.error_code || 'INVALID_KEY');
        return jsonResponse(req, errCode === 'DAILY_QUOTA_EXCEEDED' ? 429 : 403, {
          valid: false,
          errorCode: errCode,
          error: String(rpcData?.error_message || 'Invalid license key.'),
        });
      }
      keyId = String(rpcData.key_id || '');
      expiresAt = (rpcData.expires_at ?? null) as string | null;
      tier = String(rpcData.tier || 'standard');
      alreadyBound = Boolean(rpcData.already_bound);
    } else {
      const found = await findKeyRecordDirect(supabaseUrl, serviceRoleKey, rawKey);
      if (!found) {
        return jsonResponse(req, 403, {
          valid: false,
          errorCode: 'INVALID_KEY',
          error: 'Invalid license key. Please check your key and try again.',
        });
      }
      const checked = evaluateKeyRowForPrecheck(found.row);
      if (!checked.valid) {
        return jsonResponse(req, 403, {
          valid: false,
          errorCode: checked.errorCode,
          error: checked.error,
        });
      }
      if (!checked.alreadyBound) {
        const activatedToday = await countTodayActivatedKeys(supabaseUrl, serviceRoleKey);
        if (activatedToday >= DAILY_KEY_QUOTA) {
          return jsonResponse(req, 429, {
            valid: false,
            errorCode: 'DAILY_QUOTA_EXCEEDED',
            error: `Daily quota of ${DAILY_KEY_QUOTA} keys per day has been reached. Please try again tomorrow.`,
          });
        }
      }
      keyId = checked.keyId;
      expiresAt = checked.expiresAt;
      tier = checked.tier;
      alreadyBound = checked.alreadyBound;
    }

    const keyHash = await sha256Hex(rawKey);
    const pendingToken = await signTokenWithPrefix(
      'lfp1',
      {
        kind: 'pending_link',
        rawKey,
        keyId,
        keyHash,
        deviceId: effectiveDevice,
        iat: now,
        exp: now + PENDING_LINK_TTL_MS,
      } satisfies PendingLinkPayload,
      sessionSecret
    );

    return jsonResponse(req, 200, {
      valid: true,
      requiresGoogleLink: true,
      pendingToken,
      keyId,
      expiresAt,
      tier,
      alreadyBound,
    });
  }

  // --- Action 3: Bind validated key to verified Google account & activate session ---
  if (action === 'bind_google' || action === 'activate') {
    const authHeader = String(req.headers.get('authorization') || '').trim();
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const firebaseIdToken = String(body.firebaseIdToken || bearerToken || '').trim();
    if (!firebaseIdToken) {
      return jsonResponse(req, 400, {
        valid: false,
        errorCode: 'GOOGLE_AUTH_REQUIRED',
        error: 'Please sign in with Google to bind your license key.',
      });
    }

    let googleUser: VerifiedGoogleUser;
    try {
      googleUser = await verifyFirebaseIdToken(firebaseIdToken);
    } catch (err) {
      return jsonResponse(req, 401, {
        valid: false,
        errorCode: 'INVALID_GOOGLE_TOKEN',
        error: err instanceof Error ? err.message : 'Unable to verify Google account.',
      });
    }

    if (ADMIN_EMAILS.has((googleUser.email || '').trim().toLowerCase())) {
      const adminToken = await signTokenWithPrefix(
        'lfk1',
        {
          keyId: 'admin-unlimited',
          keyHash: await sha256Hex('admin-unlimited'),
          userId: googleUser.uid,
          userEmail: googleUser.email,
          deviceId: effectiveDevice,
          iat: now,
          exp: now + SESSION_TTL_MS,
        } satisfies SessionTokenPayload,
        sessionSecret
      );
      return jsonResponse(req, 200, {
        valid: true,
        sessionToken: adminToken,
        keyId: 'admin-unlimited',
        expiresAt: null,
        tier: 'admin',
        boundEmail: googleUser.email,
      });
    }

    let rawKey = String(body.licenseKey || body.key || '').trim();
    const pendingToken = String(body.pendingToken || '').trim();
    if (pendingToken) {
      const decodedPending = await verifyTokenWithPrefix<PendingLinkPayload>(
        pendingToken,
        'lfp1',
        sessionSecret
      );
      if (!decodedPending || decodedPending.kind !== 'pending_link' || !decodedPending.rawKey) {
        return jsonResponse(req, 401, {
          valid: false,
          errorCode: 'PENDING_EXPIRED',
          error: 'Key verification timed out. Please enter your license key again.',
        });
      }
      rawKey = decodedPending.rawKey;
    }

    if (!rawKey) {
      return jsonResponse(req, 400, {
        valid: false,
        errorCode: 'MISSING_KEY',
        error: 'Please enter your license key.',
      });
    }

    const keyHash = await sha256Hex(rawKey);
    const draftPayload: SessionTokenPayload = {
      keyId: keyHash.slice(0, 24),
      keyHash,
      userId: googleUser.uid,
      userEmail: googleUser.email,
      deviceId: effectiveDevice,
      iat: now,
      exp: now + SESSION_TTL_MS,
    };
    const preliminaryToken = await signTokenWithPrefix('lfk1', draftPayload, sessionSecret);
    const preliminaryHash = await sha256Hex(preliminaryToken);

    const rpcRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      '/rest/v1/rpc/bind_and_activate_luffi_key',
      {
        method: 'POST',
        body: JSON.stringify({
          p_raw_key: rawKey,
          p_key_hash: keyHash,
          p_user_id: googleUser.uid,
          p_user_email: googleUser.email,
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
        const errCode = String(rpcData?.error_code || 'INVALID_KEY');
        return jsonResponse(req, errCode === 'DAILY_QUOTA_EXCEEDED' ? 429 : 403, {
          valid: false,
          errorCode: errCode,
          error: String(rpcData?.error_message || 'Unable to bind license key.'),
        });
      }

      const finalKeyId = String(rpcData.key_id || draftPayload.keyId);
      const expiresAtStr = (rpcData.expires_at ?? null) as string | null;
      const keyExpMs = expiresAtStr ? Date.parse(expiresAtStr) : 0;
      const effectiveExp =
        keyExpMs && !Number.isNaN(keyExpMs)
          ? Math.min(now + SESSION_TTL_MS, keyExpMs)
          : now + SESSION_TTL_MS;

      let finalToken = preliminaryToken;
      if (finalKeyId !== draftPayload.keyId || effectiveExp !== draftPayload.exp) {
        finalToken = await signTokenWithPrefix(
          'lfk1',
          {
            ...draftPayload,
            keyId: finalKeyId,
            exp: effectiveExp,
          } satisfies SessionTokenPayload,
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
        boundEmail: googleUser.email,
      });
    }

    // Fallback when RPC isn't deployed yet
    const found = await findKeyRecordDirect(supabaseUrl, serviceRoleKey, rawKey);
    if (!found) {
      return jsonResponse(req, 403, {
        valid: false,
        errorCode: 'INVALID_KEY',
        error: 'Invalid license key.',
      });
    }
    const row = found.row;
    const pre = evaluateKeyRowForPrecheck(row);
    if (!pre.valid) {
      return jsonResponse(req, 403, { valid: false, errorCode: pre.errorCode, error: pre.error });
    }

    const existingBoundUid = String(row.bound_user_id ?? '').trim();
    const existingBoundEmail = String(row.bound_email ?? '').trim().toLowerCase();
    if (
      (existingBoundUid && existingBoundUid !== googleUser.uid) ||
      (existingBoundEmail && existingBoundEmail !== googleUser.email)
    ) {
      return jsonResponse(req, 403, {
        valid: false,
        errorCode: 'KEY_BOUND_TO_OTHER_ACCOUNT',
        error: 'This license key is already bound to another Google account.',
      });
    }

    if (!existingBoundUid && !existingBoundEmail) {
      const activatedToday = await countTodayActivatedKeys(supabaseUrl, serviceRoleKey);
      if (activatedToday >= DAILY_KEY_QUOTA) {
        return jsonResponse(req, 429, {
          valid: false,
          errorCode: 'DAILY_QUOTA_EXCEEDED',
          error: `Daily quota of ${DAILY_KEY_QUOTA} keys per day has been reached. Please try again tomorrow.`,
        });
      }

      const maxAct = Math.max(1, Number(row.max_activations ?? row.max_uses ?? 1) || 1);
      const curCount = Math.max(0, Number(row.activations_count ?? row.uses ?? 0) || 0);
      const patchBody: Record<string, unknown> = {
        bound_user_id: googleUser.uid,
        bound_email: googleUser.email,
        bound_at: new Date().toISOString(),
      };
      const filters: string[] = [
        `${encodeURIComponent(found.keyColumn)}=eq.${encodeURIComponent(rawKey)}`,
        'bound_user_id=is.null',
      ];
      if (Object.prototype.hasOwnProperty.call(row, 'activations_count')) {
        patchBody.activations_count = curCount + 1;
        filters.push(`activations_count=eq.${curCount}`);
      }
      if (Object.prototype.hasOwnProperty.call(row, 'status') && curCount + 1 >= maxAct) {
        patchBody.status = 'used';
      }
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
        const updated = (await patchRes.json()) as Record<string, unknown>[];
        if (!Array.isArray(updated) || updated.length === 0) {
          return jsonResponse(req, 409, {
            valid: false,
            errorCode: 'ALREADY_USED',
            error: 'This license key was already bound to another account.',
          });
        }
      }
    }

    const keyExpMs = pre.expiresAt ? Date.parse(pre.expiresAt) : 0;
    const effectiveExp =
      keyExpMs && !Number.isNaN(keyExpMs)
        ? Math.min(now + SESSION_TTL_MS, keyExpMs)
        : now + SESSION_TTL_MS;

    const finalToken = await signTokenWithPrefix(
      'lfk1',
      {
        keyId: pre.keyId,
        keyHash,
        userId: googleUser.uid,
        userEmail: googleUser.email,
        deviceId: effectiveDevice,
        iat: now,
        exp: effectiveExp,
      } satisfies SessionTokenPayload,
      sessionSecret
    );

    return jsonResponse(req, 200, {
      valid: true,
      sessionToken: finalToken,
      keyId: pre.keyId,
      expiresAt: pre.expiresAt,
      tier: pre.tier,
      boundEmail: googleUser.email,
    });
  }

  // --- Action 4: Sign in with Google on a new device to unlock an already-bound key ---
  if (action === 'google_login') {
    const authHeader = String(req.headers.get('authorization') || '').trim();
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const firebaseIdToken = String(body.firebaseIdToken || bearerToken || '').trim();
    if (!firebaseIdToken) {
      return jsonResponse(req, 400, {
        valid: false,
        errorCode: 'GOOGLE_AUTH_REQUIRED',
        error: 'Google sign-in is required.',
      });
    }

    let googleUser: VerifiedGoogleUser;
    try {
      googleUser = await verifyFirebaseIdToken(firebaseIdToken);
    } catch (err) {
      return jsonResponse(req, 401, {
        valid: false,
        errorCode: 'INVALID_GOOGLE_TOKEN',
        error: err instanceof Error ? err.message : 'Unable to verify Google account.',
      });
    }

    const placeholderPayload: SessionTokenPayload = {
      keyId: 'pending',
      keyHash: 'pending',
      userId: googleUser.uid,
      userEmail: googleUser.email,
      deviceId: effectiveDevice,
      iat: now,
      exp: now + SESSION_TTL_MS,
    };
    const preliminaryToken = await signTokenWithPrefix('lfk1', placeholderPayload, sessionSecret);
    const preliminaryHash = await sha256Hex(preliminaryToken);

    const emailLower = (googleUser.email || '').trim().toLowerCase();
    if (ADMIN_EMAILS.has(emailLower)) {
      const adminToken = await signTokenWithPrefix(
        'lfk1',
        {
          keyId: 'admin-unlimited',
          keyHash: await sha256Hex('admin-unlimited'),
          userId: googleUser.uid,
          userEmail: googleUser.email,
          deviceId: effectiveDevice,
          iat: now,
          exp: now + SESSION_TTL_MS,
        } satisfies SessionTokenPayload,
        sessionSecret
      );
      return jsonResponse(req, 200, {
        valid: true,
        sessionToken: adminToken,
        keyId: 'admin-unlimited',
        expiresAt: null,
        tier: 'admin',
        boundEmail: googleUser.email,
      });
    }

    const rpcRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      '/rest/v1/rpc/lookup_luffi_license_by_account',
      {
        method: 'POST',
        body: JSON.stringify({
          p_user_id: googleUser.uid,
          p_user_email: googleUser.email,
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
        const code = String(rpcData?.error_code || 'NO_BOUND_KEY');
        return jsonResponse(req, code === 'NO_BOUND_KEY' ? 404 : 403, {
          valid: false,
          errorCode: code,
          error: String(
            rpcData?.error_message ||
              `No license key is linked to ${googleUser.email} yet. Enter your license key to activate.`
          ),
          googleEmail: googleUser.email,
        });
      }

      const finalKeyId = String(rpcData.key_id || '');
      const expiresAtStr = (rpcData.expires_at ?? null) as string | null;
      const keyExpMs = expiresAtStr ? Date.parse(expiresAtStr) : 0;
      const effectiveExp =
        keyExpMs && !Number.isNaN(keyExpMs)
          ? Math.min(now + SESSION_TTL_MS, keyExpMs)
          : now + SESSION_TTL_MS;

      const finalToken = await signTokenWithPrefix(
        'lfk1',
        {
          keyId: finalKeyId,
          keyHash: await sha256Hex(finalKeyId),
          userId: googleUser.uid,
          userEmail: googleUser.email,
          deviceId: effectiveDevice,
          iat: now,
          exp: effectiveExp,
        } satisfies SessionTokenPayload,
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

      return jsonResponse(req, 200, {
        valid: true,
        sessionToken: finalToken,
        keyId: finalKeyId,
        expiresAt: expiresAtStr,
        tier: String(rpcData.tier || 'standard'),
        boundEmail: googleUser.email,
      });
    }

    // Fallback query when RPC isn't deployed yet
    const listRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?or=(bound_user_id.eq.${encodeURIComponent(googleUser.uid)},bound_email.eq.${encodeURIComponent(googleUser.email)})&select=*&limit=10`,
      { method: 'GET' }
    );
    if (!listRes.ok) {
      return jsonResponse(req, 404, {
        valid: false,
        errorCode: 'NO_BOUND_KEY',
        error: `No license key is linked to ${googleUser.email} yet. Enter your license key to activate.`,
        googleEmail: googleUser.email,
      });
    }

    const candidates = (await listRes.json()) as Record<string, unknown>[];
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return jsonResponse(req, 404, {
        valid: false,
        errorCode: 'NO_BOUND_KEY',
        error: `No license key is linked to ${googleUser.email} yet. Enter your license key to activate.`,
        googleEmail: googleUser.email,
      });
    }

    const activeMatch = candidates.find((row) => {
      const s = String(row.status ?? 'active').toLowerCase();
      const rev = Boolean(row.revoked) || Boolean(row.is_revoked);
      const exp = (row.expires_at ?? row.expired_at ?? null) as string | null;
      return (
        !rev &&
        !['revoked', 'disabled', 'inactive', 'banned', 'expired'].includes(s) &&
        (!exp || Date.parse(exp) > Date.now())
      );
    });

    if (!activeMatch) {
      return jsonResponse(req, 403, {
        valid: false,
        errorCode: 'REVOKED_KEY',
        error: 'The license key linked to this Google account has expired or been revoked.',
        googleEmail: googleUser.email,
      });
    }

    const keyId = String(activeMatch.id ?? activeMatch.key ?? '');
    const expiresAtStr = (activeMatch.expires_at ?? activeMatch.expired_at ?? null) as string | null;
    const keyExpMs = expiresAtStr ? Date.parse(expiresAtStr) : 0;
    const effectiveExp =
      keyExpMs && !Number.isNaN(keyExpMs)
        ? Math.min(now + SESSION_TTL_MS, keyExpMs)
        : now + SESSION_TTL_MS;

    const finalToken = await signTokenWithPrefix(
      'lfk1',
      {
        keyId,
        keyHash: await sha256Hex(keyId),
        userId: googleUser.uid,
        userEmail: googleUser.email,
        deviceId: effectiveDevice,
        iat: now,
        exp: effectiveExp,
      } satisfies SessionTokenPayload,
      sessionSecret
    );

    return jsonResponse(req, 200, {
      valid: true,
      sessionToken: finalToken,
      keyId,
      expiresAt: expiresAtStr,
      tier: String(activeMatch.tier ?? activeMatch.plan ?? 'standard'),
      boundEmail: googleUser.email,
    });
  }

  return jsonResponse(req, 400, {
    valid: false,
    errorCode: 'UNKNOWN_ACTION',
    error: 'Unsupported license verification action.',
  });
});
