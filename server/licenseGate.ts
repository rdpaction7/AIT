import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type express from 'express';

const __licFilename = fileURLToPath(import.meta.url);
const __licDirname = path.dirname(__licFilename);
const LIC_ROOT_DIR = path.resolve(__licDirname, '..');

const LICENSE_COOKIE_NAME = 'luffi_lic';
const LICENSE_SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000; // 30 days max ceiling
const VALIDATED_CACHE_TTL_MS = 30 * 1000; // 30s micro-cache for rapid API bursts (bypassed on refresh check)
const ADMIN_EMAILS = new Set(['sapnalalwani0000@gmail.com', 'tanishqlalwani202@gmail.com']);
const DEFAULT_FIREBASE_PROJECT_ID = 'aliveinternet-2be17';

let cachedServerGoogleJwks: { keys: Array<Record<string, unknown>>; expiresAt: number } | null = null;
let cachedFirebaseProjectId: string | null = null;

function isAdminEmailServer(email?: string | null): boolean {
  const clean = String(email || '').trim().toLowerCase();
  return Boolean(clean && ADMIN_EMAILS.has(clean));
}

function getFirebaseProjectId(): string {
  if (cachedFirebaseProjectId) return cachedFirebaseProjectId;
  const envProj = (process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || '').trim();
  if (envProj) {
    cachedFirebaseProjectId = envProj;
    return envProj;
  }
  const candidates = [
    path.resolve(LIC_ROOT_DIR, 'firebase-applet-config.json'),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { projectId?: string };
        if (parsed.projectId?.trim()) {
          cachedFirebaseProjectId = parsed.projectId.trim();
          return cachedFirebaseProjectId;
        }
      }
    } catch {
      // ignore and try next path
    }
  }
  cachedFirebaseProjectId = DEFAULT_FIREBASE_PROJECT_ID;
  return cachedFirebaseProjectId;
}

async function fetchServerGoogleJwks(): Promise<Array<Record<string, unknown>>> {
  if (cachedServerGoogleJwks && Date.now() < cachedServerGoogleJwks.expiresAt) {
    return cachedServerGoogleJwks.keys;
  }
  const res = await fetch(
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
  );
  if (!res.ok) {
    throw new Error('Failed to fetch Google signing certificates.');
  }
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Math.min(3600, Number(maxAgeMatch[1])) * 1000 : 300_000;
  const json = (await res.json()) as { keys?: Array<Record<string, unknown>> };
  const keys = Array.isArray(json.keys) ? json.keys : [];
  cachedServerGoogleJwks = { keys, expiresAt: Date.now() + ttlMs };
  return keys;
}

async function verifyFirebaseIdTokenServer(
  idToken: string
): Promise<{ uid: string; email: string; emailVerified: boolean; signInProvider: string } | null> {
  try {
    const parts = idToken.trim().split('.');
    if (parts.length !== 3) return null;
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {
      alg?: string;
      kid?: string;
    };
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      iss?: string;
      aud?: string;
      sub?: string;
      email?: string;
      email_verified?: boolean;
      exp?: number;
      iat?: number;
      firebase?: { sign_in_provider?: string };
    };

    const projectId = getFirebaseProjectId();
    const nowSec = Math.floor(Date.now() / 1000);
    if (header.alg !== 'RS256' || !header.kid) return null;
    if (payload.aud !== projectId) return null;
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
    if (!payload.sub || typeof payload.sub !== 'string') return null;
    if (!payload.exp || payload.exp <= nowSec) return null;
    if (payload.iat && payload.iat > nowSec + 300) return null;

    let jwks = await fetchServerGoogleJwks();
    let jwk = jwks.find((k) => k.kid === header.kid);
    if (!jwk) {
      cachedServerGoogleJwks = null;
      jwks = await fetchServerGoogleJwks();
      jwk = jwks.find((k) => k.kid === header.kid);
      if (!jwk) return null;
    }

    const publicKey = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
    const ok = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      publicKey,
      Buffer.from(parts[2], 'base64url')
    );
    if (!ok) return null;

    const email = String(payload.email || '').trim().toLowerCase();
    const signInProvider = String(payload.firebase?.sign_in_provider || '').toLowerCase();
    const emailVerified = Boolean(payload.email_verified);
    if (!email) return null;
    if (signInProvider !== 'google.com' && !(signInProvider === 'password' && isAdminEmailServer(email))) {
      return null;
    }
    // For admin email/password accounts, allow even if Firebase user wasn't flagged email_verified,
    // while Google OAuth accounts always have email_verified: true.
    if (!emailVerified && !isAdminEmailServer(email)) {
      return null;
    }

    return {
      uid: payload.sub,
      email,
      emailVerified,
      signInProvider,
    };
  } catch {
    return null;
  }
}

export interface LicenseCookiePayload {
  edgeToken: string;
  keyId: string;
  keyHint: string;
  boundEmail?: string;
  deviceId: string;
  tier: string;
  expiresAt: string | null;
  iat: number;
  exp: number;
}

export interface LicenseVerifyResult {
  authorized: boolean;
  keyId?: string;
  keyHint?: string;
  boundEmail?: string;
  tier?: string;
  expiresAt?: string | null;
  errorCode?: string;
  error?: string;
}

const verifiedSessionCache = new Map<
  string,
  { valid: boolean; verifiedAt: number; expiresAt: string | null; tier: string; keyId: string }
>();

function isHttpsRequest(req: express.Request): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return Boolean(req.secure || xfProto.includes('https'));
}

function parseCookies(req: express.Request): Record<string, string> {
  const raw = String(req.headers.cookie || '');
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function isAllowedSameOriginPost(req: express.Request): boolean {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  const host = rawHost.split(',')[0].trim().toLowerCase();
  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    try {
      return new URL(origin).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  const referer = String(req.headers.referer || '').trim();
  if (referer) {
    try {
      return new URL(referer).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  return true;
}

function getLicenseCookieSigningKey(): Buffer {
  const explicitSecret = process.env.LICENSE_SESSION_SECRET?.trim();
  if (explicitSecret) {
    return crypto.createHash('sha256').update(explicitSecret).digest();
  }
  const licenseServiceRole = process.env.LICENSE_SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (licenseServiceRole) {
    return crypto
      .createHash('sha256')
      .update(`luffi-license-cookie-v1:${licenseServiceRole}`)
      .digest();
  }
  const licenseAnon = process.env.LICENSE_SUPABASE_ANON_KEY?.trim() || process.env.VITE_LICENSE_SUPABASE_ANON_KEY?.trim();
  if (licenseAnon && (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NOW_REGION)) {
    return crypto.createHash('sha256').update(`luffi-license-serverless-v1:${licenseAnon}`).digest();
  }
  // In-memory random key for local runtime when env secret isn't explicitly provided
  return RUNTIME_EPHEMERAL_LICENSE_KEY;
}

const RUNTIME_EPHEMERAL_LICENSE_KEY = crypto.randomBytes(32);

function sealLicensePayload(payload: LicenseCookiePayload): string {
  const key = getLicenseCookieSigningKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `lc1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function unsealLicensePayload(token: string): LicenseCookiePayload | null {
  try {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 4 || parts[0] !== 'lc1') return null;
    const key = getLicenseCookieSigningKey();
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed = JSON.parse(decrypted.toString('utf8')) as LicenseCookiePayload;
    if (!parsed?.edgeToken || !parsed?.exp || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function formatLicenseSetCookie(req: express.Request, value: string, maxAgeSeconds: number): string {
  const parts = [
    `${LICENSE_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

interface LicensePublicConfigFile {
  supabaseUrl?: string;
  publishableKey?: string;
  edgeFunctionName?: string;
}

let cachedLicensePublicConfig: LicensePublicConfigFile | null = null;

function loadLicensePublicConfig(): LicensePublicConfigFile {
  if (cachedLicensePublicConfig) return cachedLicensePublicConfig;
  const candidates = [
    path.resolve(LIC_ROOT_DIR, 'license-supabase-config.json'),
    path.resolve(process.cwd(), 'license-supabase-config.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        cachedLicensePublicConfig = JSON.parse(
          fs.readFileSync(p, 'utf8')
        ) as LicensePublicConfigFile;
        return cachedLicensePublicConfig;
      }
    } catch {
      // try next path
    }
  }
  cachedLicensePublicConfig = {};
  return cachedLicensePublicConfig;
}

function getLicenseSupabaseConfig() {
  const fileCfg = loadLicensePublicConfig();
  // Strictly read dedicated LICENSE_SUPABASE_* variables (and license-supabase-config.json)
  // so the previous/app SUPABASE_* project stays separate
  const url = (
    process.env.LICENSE_SUPABASE_URL ||
    process.env.VITE_LICENSE_SUPABASE_URL ||
    fileCfg.supabaseUrl ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');
  const anonKey = (
    process.env.LICENSE_SUPABASE_ANON_KEY ||
    process.env.VITE_LICENSE_SUPABASE_ANON_KEY ||
    fileCfg.publishableKey ||
    ''
  ).trim();
  const serviceRoleKey = (process.env.LICENSE_SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const edgeFunctionName = (
    process.env.LICENSE_EDGE_FUNCTION_NAME ||
    process.env.VITE_LICENSE_EDGE_FUNCTION_NAME ||
    fileCfg.edgeFunctionName ||
    'rapid-endpoint'
  )
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');

  return {
    url,
    anonKey,
    serviceRoleKey,
    edgeFunctionName: edgeFunctionName || 'rapid-endpoint',
    bearerKey: serviceRoleKey || anonKey,
  };
}

function maskLicenseKey(rawKey: string): string {
  const clean = rawKey.trim();
  if (clean.length <= 6) return '••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function isJwtFormat(token: string): boolean {
  return token.split('.').length === 3;
}

async function invokeEdgeVerifyLicense(
  payload: Record<string, unknown>,
  deviceId: string,
  userAgent: string,
  forwardedFor: string
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const cfg = getLicenseSupabaseConfig();
  if (!cfg.url || !cfg.bearerKey) {
    return {
      ok: false,
      status: 503,
      data: {
        valid: false,
        errorCode: 'LICENSE_NOT_CONFIGURED',
        error:
          'License verification is not configured on this server. Set LICENSE_SUPABASE_URL and LICENSE_SUPABASE_ANON_KEY (or LICENSE_SUPABASE_SERVICE_ROLE_KEY).',
      },
    };
  }

  const endpoint = `${cfg.url}/functions/v1/${cfg.edgeFunctionName}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      apikey: cfg.bearerKey,
      'x-luffi-device-id': deviceId,
      'x-forwarded-for': forwardedFor,
      'user-agent': userAgent,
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
      };
    }
    return { ok: res.ok && Boolean(data.valid), status: res.status, data };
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
    };
  }
}

async function verifyLicenseRequest(
  req: express.Request,
  forceLiveCheck: boolean
): Promise<LicenseVerifyResult> {
  const cookies = parseCookies(req);
  const rawCookie = cookies[LICENSE_COOKIE_NAME] || '';
  const sealed = unsealLicensePayload(rawCookie);

  if (!sealed) {
    return {
      authorized: false,
      errorCode: 'LICENSE_REQUIRED',
      error: 'Valid Luffi license key required.',
    };
  }

  if (sealed.expiresAt && Date.parse(sealed.expiresAt) <= Date.now()) {
    return {
      authorized: false,
      errorCode: 'EXPIRED_KEY',
      error: 'Your license key has expired.',
    };
  }

  if (
    (sealed.edgeToken === 'admin-bypass' || sealed.keyId === 'admin-unlimited') &&
    isAdminEmailServer(sealed.boundEmail)
  ) {
    return {
      authorized: true,
      keyId: 'admin-unlimited',
      keyHint: sealed.keyHint || 'Admin',
      boundEmail: sealed.boundEmail,
      tier: 'admin',
      expiresAt: null,
    };
  }

  const cacheKey = crypto.createHash('sha256').update(sealed.edgeToken).digest('hex');
  const cached = verifiedSessionCache.get(cacheKey);
  if (!forceLiveCheck && cached && Date.now() - cached.verifiedAt < VALIDATED_CACHE_TTL_MS) {
    if (!cached.valid) {
      return {
        authorized: false,
        errorCode: 'REVOKED_KEY',
        error: 'This license key is no longer active.',
      };
    }
    return {
      authorized: true,
      keyId: cached.keyId,
      keyHint: sealed.keyHint,
      boundEmail: sealed.boundEmail,
      tier: cached.tier,
      expiresAt: cached.expiresAt,
    };
  }

  const edgeRes = await invokeEdgeVerifyLicense(
    {
      action: 'validate',
      sessionToken: sealed.edgeToken,
      deviceId: sealed.deviceId,
    },
    sealed.deviceId,
    String(req.headers['user-agent'] || ''),
    String(req.headers['x-forwarded-for'] || req.ip || '')
  );

  if (!edgeRes.ok) {
    verifiedSessionCache.delete(cacheKey);
    return {
      authorized: false,
      errorCode: String(edgeRes.data.errorCode || 'INVALID_SESSION'),
      error: String(edgeRes.data.error || 'License authorization is invalid or revoked.'),
    };
  }

  const expiresAt = (edgeRes.data.expiresAt ?? sealed.expiresAt ?? null) as string | null;
  const tier = String(edgeRes.data.tier || sealed.tier || 'standard');
  const keyId = String(edgeRes.data.keyId || sealed.keyId);
  const boundEmail = String(edgeRes.data.boundEmail || sealed.boundEmail || '');

  verifiedSessionCache.set(cacheKey, {
    valid: true,
    verifiedAt: Date.now(),
    expiresAt,
    tier,
    keyId,
  });
  if (verifiedSessionCache.size > 2000) {
    const oldest = verifiedSessionCache.keys().next().value;
    if (oldest) verifiedSessionCache.delete(oldest);
  }

  return {
    authorized: true,
    keyId,
    keyHint: sealed.keyHint,
    boundEmail,
    tier,
    expiresAt,
  };
}

function resolveDeviceId(req: express.Request, bodyDeviceId?: string): string {
  const raw =
    typeof bodyDeviceId === 'string' && bodyDeviceId.trim()
      ? bodyDeviceId.trim().slice(0, 128)
      : String(req.headers['x-luffi-device-id'] || '').trim().slice(0, 128);
  if (raw) return raw;
  return crypto
    .createHash('sha256')
    .update(`${req.headers['user-agent'] || ''}:${req.ip || ''}`)
    .digest('hex')
    .slice(0, 24);
}

function issueAuthorizedCookieResponse(
  req: express.Request,
  res: express.Response,
  edgeData: Record<string, unknown>,
  keyHint: string,
  deviceId: string
): void {
  const now = Date.now();
  const expiresAt = (edgeData.expiresAt ?? null) as string | null;
  const keyExpMs = expiresAt ? Date.parse(expiresAt) : 0;
  const cookieExpMs =
    keyExpMs && !Number.isNaN(keyExpMs)
      ? Math.min(now + LICENSE_SESSION_MAX_MS, keyExpMs)
      : now + LICENSE_SESSION_MAX_MS;
  const maxAgeSeconds = Math.max(60, Math.floor((cookieExpMs - now) / 1000));
  const boundEmail = String(edgeData.boundEmail || '');

  const payload: LicenseCookiePayload = {
    edgeToken: String(edgeData.sessionToken),
    keyId: String(edgeData.keyId || ''),
    keyHint,
    boundEmail,
    deviceId,
    tier: String(edgeData.tier || 'standard'),
    expiresAt,
    iat: now,
    exp: cookieExpMs,
  };

  const sealedCookie = sealLicensePayload(payload);
  const cacheKey = crypto.createHash('sha256').update(payload.edgeToken).digest('hex');
  verifiedSessionCache.set(cacheKey, {
    valid: true,
    verifiedAt: now,
    expiresAt,
    tier: payload.tier,
    keyId: payload.keyId,
  });

  res.setHeader('Set-Cookie', formatLicenseSetCookie(req, sealedCookie, maxAgeSeconds));
  res.json({
    authorized: true,
    keyHint: payload.keyHint,
    boundEmail,
    tier: payload.tier,
    expiresAt,
  });
}

export function registerLicenseGateRoutes(app: express.Application): void {
  // Check current license authorization status (always live-revalidates against Supabase Edge Function)
  app.get('/api/license/session', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const result = await verifyLicenseRequest(req, true);
    if (!result.authorized) {
      res.setHeader('Set-Cookie', formatLicenseSetCookie(req, '', 0));
      res.json({
        authorized: false,
        errorCode: result.errorCode || 'LICENSE_REQUIRED',
        error: result.errorCode === 'LICENSE_REQUIRED' ? undefined : result.error,
      });
      return;
    }
    res.json({
      authorized: true,
      keyHint: result.keyHint,
      boundEmail: result.boundEmail,
      tier: result.tier,
      expiresAt: result.expiresAt,
    });
  });

  // Step 1: Precheck license key validity (returns pendingToken requiring Google account link)
  app.post('/api/license/activate', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isAllowedSameOriginPost(req)) {
      res.status(403).json({ authorized: false, errorCode: 'FORBIDDEN_ORIGIN', error: 'Cross-site request blocked.' });
      return;
    }

    const body = (req.body ?? {}) as { licenseKey?: string; deviceId?: string };
    const licenseKey = typeof body.licenseKey === 'string' ? body.licenseKey.trim() : '';
    if (!licenseKey) {
      res.status(400).json({
        authorized: false,
        errorCode: 'MISSING_KEY',
        error: 'Please enter your license key.',
      });
      return;
    }

    const deviceId = resolveDeviceId(req, body.deviceId);
    const edgeRes = await invokeEdgeVerifyLicense(
      {
        action: 'precheck',
        licenseKey,
        deviceId,
      },
      deviceId,
      String(req.headers['user-agent'] || ''),
      String(req.headers['x-forwarded-for'] || req.ip || '')
    );

    if (!edgeRes.ok || typeof edgeRes.data.pendingToken !== 'string') {
      res.status(edgeRes.status >= 400 ? edgeRes.status : 403).json({
        authorized: false,
        errorCode: String(edgeRes.data.errorCode || 'INVALID_KEY'),
        error: String(edgeRes.data.error || 'Invalid license key.'),
      });
      return;
    }

    res.json({
      authorized: false,
      requiresGoogleLink: true,
      pendingToken: edgeRes.data.pendingToken,
      keyHint: maskLicenseKey(licenseKey),
      alreadyBound: Boolean(edgeRes.data.alreadyBound),
      tier: String(edgeRes.data.tier || 'standard'),
      expiresAt: (edgeRes.data.expiresAt ?? null) as string | null,
    });
  });

  // Step 2: Bind validated license key to Google account and grant session cookie
  app.post('/api/license/bind-google', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isAllowedSameOriginPost(req)) {
      res.status(403).json({ authorized: false, errorCode: 'FORBIDDEN_ORIGIN', error: 'Cross-site request blocked.' });
      return;
    }

    const body = (req.body ?? {}) as {
      pendingToken?: string;
      licenseKey?: string;
      keyHint?: string;
      firebaseIdToken?: string;
      deviceId?: string;
    };

    const firebaseIdToken =
      typeof body.firebaseIdToken === 'string' ? body.firebaseIdToken.trim() : '';
    const pendingToken = typeof body.pendingToken === 'string' ? body.pendingToken.trim() : '';
    const licenseKey = typeof body.licenseKey === 'string' ? body.licenseKey.trim() : '';

    if (!firebaseIdToken) {
      res.status(400).json({
        authorized: false,
        errorCode: 'GOOGLE_AUTH_REQUIRED',
        error: 'Please sign in with Google to bind your license key.',
      });
      return;
    }

    if (!pendingToken && !licenseKey) {
      res.status(400).json({
        authorized: false,
        errorCode: 'MISSING_KEY',
        error: 'License verification expired. Please enter your license key again.',
      });
      return;
    }

    const deviceId = resolveDeviceId(req, body.deviceId);
    const verifiedUser = await verifyFirebaseIdTokenServer(firebaseIdToken);
    if (verifiedUser && isAdminEmailServer(verifiedUser.email)) {
      issueAuthorizedCookieResponse(
        req,
        res,
        {
          sessionToken: 'admin-bypass',
          keyId: 'admin-unlimited',
          tier: 'admin',
          expiresAt: null,
          boundEmail: verifiedUser.email,
        },
        'Admin',
        deviceId
      );
      return;
    }

    const edgeRes = await invokeEdgeVerifyLicense(
      {
        action: 'bind_google',
        pendingToken: pendingToken || undefined,
        licenseKey: licenseKey || undefined,
        firebaseIdToken,
        deviceId,
      },
      deviceId,
      String(req.headers['user-agent'] || ''),
      String(req.headers['x-forwarded-for'] || req.ip || '')
    );

    if (!edgeRes.ok || typeof edgeRes.data.sessionToken !== 'string') {
      res.status(edgeRes.status >= 400 ? edgeRes.status : 403).json({
        authorized: false,
        errorCode: String(edgeRes.data.errorCode || 'BIND_FAILED'),
        error: String(edgeRes.data.error || 'Unable to bind license key to Google account.'),
      });
      return;
    }

    const hint =
      typeof body.keyHint === 'string' && body.keyHint.trim()
        ? body.keyHint.trim()
        : licenseKey
        ? maskLicenseKey(licenseKey)
        : '••••';

    issueAuthorizedCookieResponse(req, res, edgeRes.data, hint, deviceId);
  });

  // Cross-device login: Sign in with Google without entering key if account already owns an active key
  app.post('/api/license/google-login', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isAllowedSameOriginPost(req)) {
      res.status(403).json({ authorized: false, errorCode: 'FORBIDDEN_ORIGIN', error: 'Cross-site request blocked.' });
      return;
    }

    const body = (req.body ?? {}) as { firebaseIdToken?: string; deviceId?: string };
    const firebaseIdToken =
      typeof body.firebaseIdToken === 'string' ? body.firebaseIdToken.trim() : '';

    if (!firebaseIdToken) {
      res.status(400).json({
        authorized: false,
        errorCode: 'GOOGLE_AUTH_REQUIRED',
        error: 'Please sign in with Google to continue.',
      });
      return;
    }

    const deviceId = resolveDeviceId(req, body.deviceId);
    const verifiedUser = await verifyFirebaseIdTokenServer(firebaseIdToken);
    if (verifiedUser && isAdminEmailServer(verifiedUser.email)) {
      issueAuthorizedCookieResponse(
        req,
        res,
        {
          sessionToken: 'admin-bypass',
          keyId: 'admin-unlimited',
          tier: 'admin',
          expiresAt: null,
          boundEmail: verifiedUser.email,
        },
        'Admin',
        deviceId
      );
      return;
    }

    const edgeRes = await invokeEdgeVerifyLicense(
      {
        action: 'google_login',
        firebaseIdToken,
        deviceId,
      },
      deviceId,
      String(req.headers['user-agent'] || ''),
      String(req.headers['x-forwarded-for'] || req.ip || '')
    );

    if (!edgeRes.ok || typeof edgeRes.data.sessionToken !== 'string') {
      const explicitCode = typeof edgeRes.data.errorCode === 'string' ? edgeRes.data.errorCode : '';
      const resolvedCode =
        explicitCode || (edgeRes.status === 404 ? 'NO_BOUND_KEY' : 'AUTH_ERROR');
      res.status(edgeRes.status >= 400 ? edgeRes.status : 404).json({
        authorized: false,
        errorCode: resolvedCode,
        error: String(
          edgeRes.data.error ||
            (resolvedCode === 'NO_BOUND_KEY'
              ? 'No license key is linked to this Google account yet.'
              : 'Unable to verify license status.')
        ),
        googleEmail: edgeRes.data.googleEmail || verifiedUser?.email,
      });
      return;
    }

    issueAuthorizedCookieResponse(req, res, edgeRes.data, 'Google-linked', deviceId);
  });

  // Clear license authorization cookie
  app.post('/api/license/logout', (req, res) => {
    const cookies = parseCookies(req);
    const sealed = unsealLicensePayload(cookies[LICENSE_COOKIE_NAME] || '');
    if (sealed?.edgeToken) {
      const cacheKey = crypto.createHash('sha256').update(sealed.edgeToken).digest('hex');
      verifiedSessionCache.delete(cacheKey);
    }
    res.setHeader('Set-Cookie', formatLicenseSetCookie(req, '', 0));
    res.json({ authorized: false });
  });
}

export function createLicenseEnforcementMiddleware(): express.RequestHandler {
  return async (req, res, next) => {
    const reqPath = req.path || '';
    const isProtectedData = reqPath.startsWith('/data/');
    const isProtectedProxy = reqPath === '/proxy_m3u8';
    const isProtectedApi =
      reqPath.startsWith('/api/') &&
      reqPath !== '/api/health' &&
      !reqPath.startsWith('/api/license/');

    if (!isProtectedData && !isProtectedProxy && !isProtectedApi) {
      next();
      return;
    }

    const result = await verifyLicenseRequest(req, false);
    if (!result.authorized) {
      res.status(401).json({
        status: 'error',
        errorCode: result.errorCode || 'LICENSE_REQUIRED',
        error: result.error || 'Valid Luffi license key required.',
      });
      return;
    }

    next();
  };
}
