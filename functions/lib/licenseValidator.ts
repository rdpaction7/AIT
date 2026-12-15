import firebaseConfig from '../../firebase-applet-config.json';
import licenseConfig from '../../license-supabase-config.json';

export interface LicenseValidatorEnv {
  LICENSE_SESSION_SECRET?: string;
  LICENSE_SUPABASE_URL?: string;
  LICENSE_SUPABASE_ANON_KEY?: string;
  LICENSE_SUPABASE_SERVICE_ROLE_KEY?: string;
  LICENSE_EDGE_FUNCTION_NAME?: string;
  FIREBASE_PROJECT_ID?: string;
  [key: string]: unknown;
}

export interface LicenseMeta {
  deviceId?: string;
  userAgent?: string;
  forwardedFor?: string;
}

export interface LicenseResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
  via?: 'supabase-rpc' | 'supabase-edge-fallback';
}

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

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PENDING_LINK_TTL_MS = 15 * 60 * 1000;
const DAILY_KEY_QUOTA = 1000;
const ADMIN_EMAILS = new Set(['sapnalalwani0000@gmail.com', 'tanishqlalwani202@gmail.com']);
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

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let cachedGoogleJwks: { keys: Array<Record<string, unknown>>; expiresAt: number } | null = null;
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

function envStr(env: LicenseValidatorEnv, key: string): string {
  const val = env?.[key];
  return typeof val === 'string' ? val.trim() : '';
}

function isJwtFormat(token: string): boolean {
  return token.split('.').length === 3;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const norm = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(value));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function getHmacKey(secret: string): Promise<CryptoKey> {
  let cached = hmacKeyCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey(
      'raw',
      textEncoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify']
    );
    hmacKeyCache.set(secret, cached);
  }
  return cached;
}

async function signTokenWithPrefix(
  prefix: string,
  payload: unknown,
  secret: string
): Promise<string> {
  const encodedPayload = toBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const key = await getHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, textEncoder.encode(encodedPayload))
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
    const ok = await crypto.subtle.verify('HMAC', key, sigBytes, textEncoder.encode(parts[1]));
    if (!ok) return null;
    const payload = JSON.parse(textDecoder.decode(fromBase64Url(parts[1]))) as T;
    if (!payload?.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function decodeTokenPayloadUnsafe<T>(token: string, expectedPrefix: string): T | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== expectedPrefix) return null;
    return JSON.parse(textDecoder.decode(fromBase64Url(parts[1]))) as T;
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

async function verifyJwtSignatureWithJwk(
  parts: string[],
  jwk: Record<string, unknown>,
  payload: { sub?: string; email?: string; email_verified?: boolean }
): Promise<VerifiedGoogleUser> {
  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk as JsonWebKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const sigBytes = fromBase64Url(parts[2]);
  const signedData = textEncoder.encode(`${parts[0]}.${parts[1]}`);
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

async function verifyFirebaseIdToken(
  env: LicenseValidatorEnv,
  idToken: string
): Promise<VerifiedGoogleUser> {
  const parts = idToken.trim().split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid Google authentication token.');
  }
  const header = JSON.parse(textDecoder.decode(fromBase64Url(parts[0]))) as {
    alg?: string;
    kid?: string;
  };
  const payload = JSON.parse(textDecoder.decode(fromBase64Url(parts[1]))) as {
    iss?: string;
    aud?: string;
    sub?: string;
    email?: string;
    email_verified?: boolean;
    exp?: number;
    iat?: number;
    firebase?: { sign_in_provider?: string };
  };

  const projectId = (envStr(env, 'FIREBASE_PROJECT_ID') || firebaseConfig.projectId || 'aliveinternet-2be17').trim();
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

  let jwks = await fetchGooglePublicJwks();
  let jwk = jwks.find((k) => k.kid === header.kid);
  if (!jwk) {
    cachedGoogleJwks = null;
    jwks = await fetchGooglePublicJwks();
    jwk = jwks.find((k) => k.kid === header.kid);
    if (!jwk) {
      throw new Error('Google signing certificate not found.');
    }
  }

  return await verifyJwtSignatureWithJwk(parts, jwk, payload);
}

export function getLicenseSupabaseConfig(env: LicenseValidatorEnv) {
  const url = (envStr(env, 'LICENSE_SUPABASE_URL') || licenseConfig.supabaseUrl || '').replace(/\/+$/, '');
  const anonKey = envStr(env, 'LICENSE_SUPABASE_ANON_KEY') || licenseConfig.publishableKey || '';
  const serviceRoleKey = envStr(env, 'LICENSE_SUPABASE_SERVICE_ROLE_KEY');
  const edgeFunctionName = (
    envStr(env, 'LICENSE_EDGE_FUNCTION_NAME') ||
    licenseConfig.edgeFunctionName ||
    'rapid-endpoint'
  ).replace(/[^a-zA-Z0-9_-]/g, '');

  return {
    url,
    anonKey,
    serviceRoleKey,
    edgeFunctionName: edgeFunctionName || 'rapid-endpoint',
    bearerKey: serviceRoleKey || anonKey,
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

async function findKeyRecordDirect(
  supabaseUrl: string,
  serviceRoleKey: string,
  rawKey: string
): Promise<{ row: Record<string, unknown>; keyColumn: string } | null> {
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

function evaluateKeyRowForPrecheck(row: Record<string, unknown>):
  | {
      valid: true;
      keyId: string;
      expiresAt: string | null;
      tier: string;
      alreadyBound: boolean;
    }
  | { valid: false; errorCode: string; error: string } {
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

function rpcJson(status: number, data: Record<string, unknown>): LicenseResult {
  return {
    ok: status >= 200 && status < 300 && Boolean(data.valid),
    status,
    data,
    via: 'supabase-rpc',
  };
}

/**
 * Calls Supabase Postgres RPCs directly over `/rest/v1/rpc/*` using `LICENSE_SUPABASE_SERVICE_ROLE_KEY`
 * without going through any middle worker or Supabase Edge Functions.
 */
async function executeDirectSupabaseRpc(
  env: LicenseValidatorEnv,
  supabaseUrl: string,
  serviceRoleKey: string,
  payload: Record<string, unknown>,
  meta: LicenseMeta
): Promise<LicenseResult> {
  const sessionSecret = (
    envStr(env, 'LICENSE_SESSION_SECRET') || `luffi-edge-session-v1:${serviceRoleKey}`
  ).trim();
  const action = String(payload.action || 'precheck').trim().toLowerCase();
  const deviceId = String(payload.deviceId || meta.deviceId || '').trim().slice(0, 128);
  const userAgent = String(meta.userAgent || '').slice(0, 240);
  const ipHash = await sha256Hex(String(meta.forwardedFor || 'unknown'));
  const now = Date.now();
  const effectiveDevice = deviceId || `dev_${ipHash.slice(0, 16)}`;

  // Action 1: Validate an active session directly via Supabase RPC `validate_luffi_license_session`
  if (action === 'validate') {
    const rawToken = String(payload.sessionToken || '').trim();
    if (!rawToken) {
      return rpcJson(401, {
        valid: false,
        errorCode: 'MISSING_SESSION',
        error: 'Authorization session is required.',
      });
    }

    const decoded = await verifyTokenWithPrefix<SessionTokenPayload>(rawToken, 'lfk1', sessionSecret);
    const unsafeDecoded = decoded || decodeTokenPayloadUnsafe<SessionTokenPayload>(rawToken, 'lfk1');
    if (!unsafeDecoded || !unsafeDecoded.keyId || !unsafeDecoded.exp || Date.now() > unsafeDecoded.exp) {
      return rpcJson(401, {
        valid: false,
        errorCode: 'INVALID_SESSION',
        error: 'Authorization session expired or invalid.',
      });
    }

    if (deviceId && unsafeDecoded.deviceId && unsafeDecoded.deviceId !== deviceId) {
      return rpcJson(403, {
        valid: false,
        errorCode: 'DEVICE_MISMATCH',
        error: 'Authorization session is bound to a different device.',
      });
    }

    const decodedEmailLower = String(unsafeDecoded.userEmail || '').trim().toLowerCase();
    if (decoded && decoded.keyId === 'admin-unlimited' && ADMIN_EMAILS.has(decodedEmailLower)) {
      return rpcJson(200, {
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
          p_device_id: deviceId || unsafeDecoded.deviceId || '',
        }),
      }
    );

    if (rpcRes.ok) {
      const rpcData = (await rpcRes.json()) as Record<string, unknown>;
      if (!rpcData?.valid) {
        return rpcJson(401, {
          valid: false,
          errorCode: String(rpcData?.error_code || 'INVALID_SESSION'),
          error: String(rpcData?.error_message || 'License key is no longer valid.'),
        });
      }
      return rpcJson(200, {
        valid: true,
        keyId: rpcData.key_id || unsafeDecoded.keyId,
        expiresAt: rpcData.expires_at ?? null,
        tier: rpcData.tier ?? 'standard',
        boundEmail: rpcData.bound_email || unsafeDecoded.userEmail || '',
      });
    }

    // If HMAC signature didn't verify with our secret and RPC lookup failed, reject
    if (!decoded) {
      return rpcJson(401, {
        valid: false,
        errorCode: 'INVALID_SESSION',
        error: 'Authorization session expired or invalid.',
      });
    }

    const keyRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?id=eq.${encodeURIComponent(decoded.keyId)}&select=*&limit=1`,
      { method: 'GET' }
    );
    if (!keyRes.ok) {
      return rpcJson(401, {
        valid: false,
        errorCode: 'VALIDATION_FAILED',
        error: 'Unable to validate license key.',
      });
    }
    const rows = (await keyRes.json()) as Record<string, unknown>[];
    if (!Array.isArray(rows) || rows.length === 0) {
      return rpcJson(401, {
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
      return rpcJson(403, {
        valid: false,
        errorCode: 'REVOKED_KEY',
        error: 'This license key has been revoked.',
      });
    }
    if (status === 'expired' || (expiresAtRaw && Date.parse(expiresAtRaw) <= Date.now())) {
      return rpcJson(403, {
        valid: false,
        errorCode: 'EXPIRED_KEY',
        error: 'This license key has expired.',
      });
    }

    return rpcJson(200, {
      valid: true,
      keyId: decoded.keyId,
      expiresAt: expiresAtRaw || null,
      tier: String(row.tier ?? row.plan ?? 'standard'),
      boundEmail: String(row.bound_email ?? decoded.userEmail ?? ''),
    });
  }

  // Action 2: Precheck key validity directly via Supabase RPC `precheck_luffi_license_key`
  if (action === 'precheck') {
    const rawKey = String(payload.licenseKey || payload.key || '').trim();
    if (!rawKey) {
      return rpcJson(400, {
        valid: false,
        errorCode: 'MISSING_KEY',
        error: 'Please enter your license key.',
      });
    }
    if (rawKey.length > 256) {
      return rpcJson(400, {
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
        return rpcJson(errCode === 'DAILY_QUOTA_EXCEEDED' ? 429 : 403, {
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
        return rpcJson(403, {
          valid: false,
          errorCode: 'INVALID_KEY',
          error: 'Invalid license key. Please check your key and try again.',
        });
      }
      const checked = evaluateKeyRowForPrecheck(found.row);
      if (!checked.valid) {
        return rpcJson(403, {
          valid: false,
          errorCode: checked.errorCode,
          error: checked.error,
        });
      }
      if (!checked.alreadyBound) {
        const activatedToday = await countTodayActivatedKeys(supabaseUrl, serviceRoleKey);
        if (activatedToday >= DAILY_KEY_QUOTA) {
          return rpcJson(429, {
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

    return rpcJson(200, {
      valid: true,
      requiresGoogleLink: true,
      pendingToken,
      keyId,
      expiresAt,
      tier,
      alreadyBound,
    });
  }

  // Action 3: Bind validated key to verified Google account directly via Supabase RPC `bind_and_activate_luffi_key`
  if (action === 'bind_google' || action === 'activate') {
    const firebaseIdToken = String(payload.firebaseIdToken || '').trim();
    if (!firebaseIdToken) {
      return rpcJson(400, {
        valid: false,
        errorCode: 'GOOGLE_AUTH_REQUIRED',
        error: 'Please sign in with Google to bind your license key.',
      });
    }

    let googleUser: VerifiedGoogleUser;
    try {
      googleUser = await verifyFirebaseIdToken(env, firebaseIdToken);
    } catch (err) {
      return rpcJson(401, {
        valid: false,
        errorCode: 'INVALID_GOOGLE_TOKEN',
        error: err instanceof Error ? err.message : 'Unable to verify Google account.',
      });
    }

    if (ADMIN_EMAILS.has(googleUser.email.trim().toLowerCase())) {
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
      return rpcJson(200, {
        valid: true,
        sessionToken: adminToken,
        keyId: 'admin-unlimited',
        expiresAt: null,
        tier: 'admin',
        boundEmail: googleUser.email,
      });
    }

    let rawKey = String(payload.licenseKey || payload.key || '').trim();
    const pendingToken = String(payload.pendingToken || '').trim();
    if (pendingToken) {
      const decodedPending = await verifyTokenWithPrefix<PendingLinkPayload>(
        pendingToken,
        'lfp1',
        sessionSecret
      );
      if (!decodedPending || decodedPending.kind !== 'pending_link' || !decodedPending.rawKey) {
        return rpcJson(401, {
          valid: false,
          errorCode: 'PENDING_EXPIRED',
          error: 'Key verification timed out. Please enter your license key again.',
        });
      }
      rawKey = decodedPending.rawKey;
    }

    if (!rawKey) {
      return rpcJson(400, {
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
        return rpcJson(errCode === 'DAILY_QUOTA_EXCEEDED' ? 429 : 403, {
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

      return rpcJson(200, {
        valid: true,
        sessionToken: finalToken,
        keyId: finalKeyId,
        expiresAt: expiresAtStr,
        tier: String(rpcData.tier || 'standard'),
        boundEmail: googleUser.email,
      });
    }

    const found = await findKeyRecordDirect(supabaseUrl, serviceRoleKey, rawKey);
    if (!found) {
      return rpcJson(403, {
        valid: false,
        errorCode: 'INVALID_KEY',
        error: 'Invalid license key.',
      });
    }
    const row = found.row;
    const pre = evaluateKeyRowForPrecheck(row);
    if (!pre.valid) {
      return rpcJson(403, { valid: false, errorCode: pre.errorCode, error: pre.error });
    }

    const existingBoundUid = String(row.bound_user_id ?? '').trim();
    const existingBoundEmail = String(row.bound_email ?? '').trim().toLowerCase();
    if (
      (existingBoundUid && existingBoundUid !== googleUser.uid) ||
      (existingBoundEmail && existingBoundEmail !== googleUser.email)
    ) {
      return rpcJson(403, {
        valid: false,
        errorCode: 'KEY_BOUND_TO_OTHER_ACCOUNT',
        error: 'This license key is already bound to another Google account.',
      });
    }

    if (!existingBoundUid && !existingBoundEmail) {
      const activatedToday = await countTodayActivatedKeys(supabaseUrl, serviceRoleKey);
      if (activatedToday >= DAILY_KEY_QUOTA) {
        return rpcJson(429, {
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
          return rpcJson(409, {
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

    return rpcJson(200, {
      valid: true,
      sessionToken: finalToken,
      keyId: pre.keyId,
      expiresAt: pre.expiresAt,
      tier: pre.tier,
      boundEmail: googleUser.email,
    });
  }

  // Action 4: Cross-device Google login directly via Supabase RPC `lookup_luffi_license_by_account`
  if (action === 'google_login') {
    const firebaseIdToken = String(payload.firebaseIdToken || '').trim();
    if (!firebaseIdToken) {
      return rpcJson(400, {
        valid: false,
        errorCode: 'GOOGLE_AUTH_REQUIRED',
        error: 'Google sign-in is required.',
      });
    }

    let googleUser: VerifiedGoogleUser;
    try {
      googleUser = await verifyFirebaseIdToken(env, firebaseIdToken);
    } catch (err) {
      return rpcJson(401, {
        valid: false,
        errorCode: 'INVALID_GOOGLE_TOKEN',
        error: err instanceof Error ? err.message : 'Unable to verify Google account.',
      });
    }

    const emailLower = googleUser.email.trim().toLowerCase();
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
      return rpcJson(200, {
        valid: true,
        sessionToken: adminToken,
        keyId: 'admin-unlimited',
        expiresAt: null,
        tier: 'admin',
        boundEmail: googleUser.email,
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
        return rpcJson(code === 'NO_BOUND_KEY' ? 404 : 403, {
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

      return rpcJson(200, {
        valid: true,
        sessionToken: finalToken,
        keyId: finalKeyId,
        expiresAt: expiresAtStr,
        tier: String(rpcData.tier || 'standard'),
        boundEmail: googleUser.email,
      });
    }

    const listRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?or=(bound_user_id.eq.${encodeURIComponent(googleUser.uid)},bound_email.eq.${encodeURIComponent(googleUser.email)})&select=*&limit=10`,
      { method: 'GET' }
    );
    if (!listRes.ok) {
      return rpcJson(404, {
        valid: false,
        errorCode: 'NO_BOUND_KEY',
        error: `No license key is linked to ${googleUser.email} yet. Enter your license key to activate.`,
        googleEmail: googleUser.email,
      });
    }

    const candidates = (await listRes.json()) as Record<string, unknown>[];
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return rpcJson(404, {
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
      return rpcJson(403, {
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

    return rpcJson(200, {
      valid: true,
      sessionToken: finalToken,
      keyId,
      expiresAt: expiresAtStr,
      tier: String(activeMatch.tier ?? activeMatch.plan ?? 'standard'),
      boundEmail: googleUser.email,
    });
  }

  return rpcJson(400, {
    valid: false,
    errorCode: 'UNKNOWN_ACTION',
    error: 'Unsupported license verification action.',
  });
}

async function callSupabaseEdgeFallback(
  cfg: ReturnType<typeof getLicenseSupabaseConfig>,
  payload: Record<string, unknown>,
  meta: LicenseMeta
): Promise<LicenseResult> {
  if (!cfg.url || !cfg.bearerKey) {
    return {
      ok: false,
      status: 503,
      data: {
        valid: false,
        errorCode: 'LICENSE_NOT_CONFIGURED',
        error: 'License verification is not configured on this server.',
      },
      via: 'supabase-edge-fallback',
    };
  }

  const endpoint = `${cfg.url}/functions/v1/${cfg.edgeFunctionName}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      apikey: cfg.bearerKey,
      'x-luffi-device-id': meta.deviceId || '',
      'x-forwarded-for': meta.forwardedFor || '',
      'user-agent': meta.userAgent || '',
    };
    const firebaseJwt =
      typeof payload.firebaseIdToken === 'string' && isJwtFormat(payload.firebaseIdToken)
        ? payload.firebaseIdToken.trim()
        : '';
    if (firebaseJwt) {
      headers.Authorization = `Bearer ${firebaseJwt}`;
    } else if (isJwtFormat(cfg.bearerKey)) {
      headers.Authorization = `Bearer ${cfg.bearerKey}`;
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const isMissingFunction404 =
      data.code === 'NOT_FOUND' ||
      (res.status === 404 && !data.errorCode && typeof data.valid !== 'boolean');
    if (isMissingFunction404) {
      return {
        ok: false,
        status: 502,
        data: {
          valid: false,
          errorCode: 'EDGE_FUNCTION_NOT_DEPLOYED',
          error: `License Edge Function "${cfg.edgeFunctionName}" is not deployed yet on Supabase.`,
        },
        via: 'supabase-edge-fallback',
      };
    }
    return {
      ok: res.ok && Boolean(data.valid),
      status: res.status,
      data,
      via: 'supabase-edge-fallback',
    };
  } catch {
    clearTimeout(timer);
    return {
      ok: false,
      status: 502,
      data: {
        valid: false,
        errorCode: 'EDGE_FUNCTION_UNREACHABLE',
        error: 'Unable to reach license verification service. Please try again.',
      },
      via: 'supabase-edge-fallback',
    };
  }
}

/**
 * Directly invokes Supabase Postgres RPCs (`/rest/v1/rpc/*`) when `LICENSE_SUPABASE_SERVICE_ROLE_KEY`
 * is set (no middle worker, 0 Edge Function quota). Falls back to Supabase Edge Function only if unset.
 */
export async function callSupabaseLicenseRpc(
  env: LicenseValidatorEnv,
  payload: Record<string, unknown>,
  meta: LicenseMeta = {}
): Promise<LicenseResult> {
  const cfg = getLicenseSupabaseConfig(env);
  if (cfg.url && cfg.serviceRoleKey) {
    return executeDirectSupabaseRpc(env, cfg.url, cfg.serviceRoleKey, payload, meta);
  }
  return callSupabaseEdgeFallback(cfg, payload, meta);
}
