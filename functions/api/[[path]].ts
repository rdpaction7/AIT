import firebaseConfig from '../../firebase-applet-config.json';
import licenseConfig from '../../license-supabase-config.json';
import type { MediaCategory, PremiumGlobalSettings, PremiumTier } from '../../src/types.ts';
import {
  extractStreamIdsFromUrl,
  fetchSeasonEpisodesMetadata,
  lookupTmdbAutoMagic,
  parseTmdbAdminInput,
  probeSealedMediaUrl,
  resolveTmdbIdFromImdbOrTitle,
  resolveVumetoStream,
} from '../../server/vumetoEngine.ts';
import {
  resolveConsumetAnimeStream,
  resolveConsumetAudio,
  resolveConsumetBookOrPdf,
} from '../../server/consumetEngine.ts';
import { handleProxyM3u8Request } from '../proxy_m3u8.ts';
import { callSupabaseLicenseRpc } from '../lib/licenseValidator.ts';

export interface PagesEnv {
  ASSETS?: { fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> };
  API_ORIGIN?: string;
  STREAM_SIGNING_SECRET?: string;
  LICENSE_SESSION_SECRET?: string;
  LICENSE_SUPABASE_URL?: string;
  LICENSE_SUPABASE_ANON_KEY?: string;
  LICENSE_SUPABASE_SERVICE_ROLE_KEY?: string;
  LICENSE_EDGE_FUNCTION_NAME?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_API_KEY?: string;
  NVIDIA_API_KEY?: string;
  OMDB_API_KEY?: string;
  OMDB_API_KEYS?: string;
  CF_M3U8_WORKER_URL?: string;
  [key: string]: unknown;
}

export interface PagesContext {
  request: Request;
  env: PagesEnv;
  params: Record<string, string | string[]>;
  waitUntil(promise: Promise<unknown>): void;
  next(): Promise<Response>;
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ADMIN_EMAILS = new Set(['sapnalalwani0000@gmail.com', 'tanishqlalwani202@gmail.com']);
const PLAYBACK_COOKIE_NAME = 'ait_ps';
const LICENSE_COOKIE_NAME = 'luffi_lic';
const PAUSE_EXPIRY_MS = 30 * 60 * 1000;
const HARD_SESSION_MAX_MS = 12 * 60 * 60 * 1000;
const LICENSE_SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const VALIDATED_CACHE_TTL_MS = 15 * 60 * 1000;
const SESSION_REVALIDATE_TTL_MS = 5 * 60 * 1000;

const revokedSessionIds = new Set<string>();
const verifiedSessionCache = new Map<
  string,
  { valid: boolean; verifiedAt: number; expiresAt: string | null; tier: string; keyId: string; boundEmail?: string }
>();
let cachedGoogleJwks: { keys: Array<Record<string, unknown>>; expiresAt: number } | null = null;
const streamKeyCache = new Map<string, Promise<CryptoKey>>();
const licenseKeyCache = new Map<string, Promise<CryptoKey>>();

interface PlaybackCookiePayload {
  sid: string;
  uid: string;
  uaHash: string;
  allowAppleCoreMedia?: boolean;
  lastActiveAt: number;
  createdAt: number;
  exp: number;
}

interface SealedLeasePayload {
  sid: string;
  url: string;
  headers?: Record<string, string>;
  subtitleUrl?: string;
  format?: string;
  category?: string;
  sourceType?: string;
  mediaId?: string;
  iat: number;
  exp: number;
}

interface SealedSourcePayload {
  mediaUrl: string;
  embedUrl: string;
  subtitleUrl: string;
  universalUrl?: string;
  sourceType: string;
  iat: number;
}

interface LicenseCookiePayload {
  edgeToken: string;
  keyId: string;
  keyHint: string;
  boundEmail?: string;
  deviceId: string;
  tier: string;
  expiresAt: string | null;
  iat: number;
  lastVerifiedAt?: number;
  exp: number;
}

interface LicenseVerifyResult {
  authorized: boolean;
  keyId?: string;
  keyHint?: string;
  boundEmail?: string;
  tier?: string;
  expiresAt?: string | null;
  errorCode?: string;
  error?: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function envStr(env: PagesEnv, key: string): string {
  const val = env[key];
  return typeof val === 'string' ? val.trim() : '';
}

function isAdminEmailServer(email?: string | null): boolean {
  const clean = String(email || '').trim().toLowerCase();
  return Boolean(clean && ADMIN_EMAILS.has(clean));
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
  setCookies: string[] = []
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  for (const cookie of setCookies) {
    if (cookie) headers.append('Set-Cookie', cookie);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    bin += String.fromCharCode(...sub);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(b64u: string): Uint8Array<ArrayBuffer> {
  const norm = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function randomBase64Url(byteLength: number): string {
  const buf = new Uint8Array(new ArrayBuffer(byteLength));
  crypto.getRandomValues(buf);
  return bytesToBase64Url(buf);
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function computeUaHash(ua: string): Promise<string> {
  return (await sha256Hex(ua.trim().toLowerCase())).slice(0, 24);
}

async function importAesGcmKeyFromMaterial(material: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(material));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function getStreamAesKey(env: PagesEnv): Promise<CryptoKey> {
  const secret = envStr(env, 'STREAM_SIGNING_SECRET');
  const fallback = `ait-serverless-stream-key-2026:${envStr(env, 'FIREBASE_API_KEY') || firebaseConfig.apiKey || 'ufmkryifvrcxxggpeogm'}`;
  const material = secret || envStr(env, 'SUPABASE_SERVICE_ROLE_KEY') || fallback;
  let cached = streamKeyCache.get(material);
  if (!cached) {
    cached = importAesGcmKeyFromMaterial(material);
    streamKeyCache.set(material, cached);
  }
  return cached;
}

function getLicenseAesKey(env: PagesEnv): Promise<CryptoKey> {
  const explicit = envStr(env, 'LICENSE_SESSION_SECRET');
  const serviceRole = envStr(env, 'LICENSE_SUPABASE_SERVICE_ROLE_KEY');
  const anon = envStr(env, 'LICENSE_SUPABASE_ANON_KEY') || licenseConfig.publishableKey || '';
  const material = explicit
    ? explicit
    : serviceRole
    ? `luffi-license-cookie-v1:${serviceRole}`
    : `luffi-license-serverless-v1:${anon || 'luffi'}`;
  let cached = licenseKeyCache.get(material);
  if (!cached) {
    cached = importAesGcmKeyFromMaterial(material);
    licenseKeyCache.set(material, cached);
  }
  return cached;
}

async function sealAesToken(keyPromise: Promise<CryptoKey>, prefix: 'v1' | 'lc1', payload: unknown): Promise<string> {
  const key = await keyPromise;
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const encryptedBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  const combined = new Uint8Array(encryptedBuf);
  const ct = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  return `${prefix}.${bytesToBase64Url(iv)}.${bytesToBase64Url(tag)}.${bytesToBase64Url(ct)}`;
}

async function unsealAesToken<T>(
  keyPromise: Promise<CryptoKey>,
  expectedPrefix: 'v1' | 'lc1',
  token: string
): Promise<T | null> {
  try {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 4 || parts[0] !== expectedPrefix) return null;
    const iv = base64UrlToBytes(parts[1]);
    const tag = base64UrlToBytes(parts[2]);
    const ct = base64UrlToBytes(parts[3]);
    if (iv.length !== 12 || tag.length !== 16) return null;
    const ctAndTag = new Uint8Array(new ArrayBuffer(ct.length + tag.length));
    ctAndTag.set(ct, 0);
    ctAndTag.set(tag, ct.length);
    const key = await keyPromise;
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ctAndTag);
    return JSON.parse(textDecoder.decode(plainBuf)) as T;
  } catch {
    return null;
  }
}

function parseCookies(request: Request): Record<string, string> {
  const raw = request.headers.get('cookie') || '';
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

function isHttpsRequest(request: Request): boolean {
  const url = new URL(request.url);
  if (url.protocol === 'https:') return true;
  const xfProto = (request.headers.get('x-forwarded-proto') || '').toLowerCase();
  return xfProto.includes('https');
}

function formatCookie(
  request: Request,
  name: string,
  cookiePath: string,
  value: string,
  maxAgeSeconds: number
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${cookiePath}`,
    'HttpOnly',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (isHttpsRequest(request)) {
    const secFetchDest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
    if (secFetchDest === 'iframe') {
      parts.push('Secure', 'SameSite=None', 'Partitioned');
    } else {
      parts.push('Secure', 'SameSite=Lax');
    }
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

function isAllowedPlaybackOrigin(origin: string, reqHost: string): boolean {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return (
      host === reqHost ||
      host === 'luffi.tech' ||
      host.endsWith('.luffi.tech') ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.pages.dev') ||
      host.endsWith('.workers.dev') ||
      host.endsWith('.run.app')
    );
  } catch {
    return false;
  }
}

function isAllowedSameOriginPost(request: Request): boolean {
  const reqHost = new URL(request.url).host.toLowerCase();
  const origin = (request.headers.get('origin') || '').trim();
  if (origin && isAllowedPlaybackOrigin(origin, reqHost)) {
    return true;
  }
  const referer = (request.headers.get('referer') || '').trim();
  if (referer && isAllowedPlaybackOrigin(referer, reqHost)) {
    return true;
  }
  const secFetchSite = (request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  return true;
}

const BLOCKED_DOWNLOADER_UA_RE =
  /\b(curl|wget|yt-dlp|youtube-dl|aria2|idm|fdm|python-requests|python-urllib|aiohttp|httpx|scrapy|httpie|go-http-client|libwww-perl|axel|jdownloader|streamlink|ffmpeg|vlc|mpv)\b/i;

function isBlockedExtractionRequest(
  request: Request,
  opts?: { allowIframeDest?: boolean }
): boolean {
  const ua = (request.headers.get('user-agent') || '').trim();
  if (!ua || BLOCKED_DOWNLOADER_UA_RE.test(ua)) return true;
  const origin = (request.headers.get('origin') || request.headers.get('referer') || '').trim();
  const reqHost = new URL(request.url).hostname.toLowerCase();
  const isAllowedCaller = isAllowedPlaybackOrigin(origin, reqHost);
  const secFetchSite = (request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (secFetchSite === 'cross-site' && !isAllowedCaller) return true;
  const secFetchDest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
  if (secFetchDest === 'document') return true;
  const secFetchMode = (request.headers.get('sec-fetch-mode') || '').toLowerCase();
  if (secFetchMode === 'navigate' && !(opts?.allowIframeDest && secFetchDest === 'iframe')) {
    return true;
  }
  return false;
}

function applyStreamSecurityHeaders(headers: Headers): void {
  headers.set('Content-Disposition', 'inline');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Robots-Tag', 'noindex, noarchive, nosnippet');
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  headers.set('Pragma', 'no-cache');
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  headers.set('Access-Control-Allow-Origin', '*');
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (
      a === 127 ||
      a === 10 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
    return true;
  }
  return false;
}

function validatePublicUrl(rawUrl: string, requireHttps = false): URL {
  const parsed = new URL(rawUrl.trim());
  if (requireHttps && parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS endpoints are permitted.');
  }
  if (!requireHttps && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS protocols are permitted.');
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error('Target host is restricted for security reasons.');
  }
  return parsed;
}

function unwrapWrapperPlayerUrl(rawUrl: string, depth = 0): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || depth >= 2) return trimmed;
  try {
    const parsed = validatePublicUrl(trimmed, false);
    const candidateKeys = ['u', 'url', 'file', 'src', 'link', 'video'];
    for (const key of candidateKeys) {
      const val = parsed.searchParams.get(key)?.trim();
      if (!val) continue;
      let candidate = '';
      if (/^https?:\/\//i.test(val)) {
        candidate = val;
      } else if (/^https?%3A%2F%2F/i.test(val)) {
        try {
          candidate = decodeURIComponent(val);
        } catch {
          candidate = '';
        }
      } else if (/^[A-Za-z0-9+/_-]{16,}={0,2}$/.test(val)) {
        try {
          const decoded = textDecoder.decode(base64UrlToBytes(val)).trim();
          if (/^https?:\/\//i.test(decoded)) {
            candidate = decoded;
          } else if (/^https?%3A%2F%2F/i.test(decoded)) {
            candidate = decodeURIComponent(decoded);
          }
        } catch {
          candidate = '';
        }
      }
      if (candidate) {
        try {
          const safeInner = validatePublicUrl(candidate, false).toString();
          return unwrapWrapperPlayerUrl(safeInner, depth + 1);
        } catch {}
      }
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

function resolveUpstreamReferer(fallbackRef?: string): string {
  if (fallbackRef) {
    try {
      const u = new URL(fallbackRef);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        return `${u.origin}/`;
      }
    } catch {}
  }
  return '';
}

function buildUpstreamHeaders(
  targetUrl: string,
  fallbackRef?: string,
  extra?: { range?: string; referer?: string; skipReferer?: boolean; customHeaders?: Record<string, string> }
): Record<string, string> {
  const isPresignedS3 = /X-Amz-|r2\.cloudflarestorage\.com|amazonaws\.com/i.test(targetUrl);
  if (isPresignedS3 && !extra?.range) {
    return {};
  }
  const hdrs: Record<string, string> = {
    'User-Agent': BROWSER_UA,
    Accept: '*/*',
    ...(extra?.customHeaders || {}),
  };
  if (!extra?.skipReferer && !hdrs.Referer) {
    const ref = extra?.referer || resolveUpstreamReferer(fallbackRef);
    if (ref) {
      hdrs.Referer = ref;
      try {
        if (!hdrs.Origin) hdrs.Origin = new URL(ref).origin;
      } catch {}
    }
  }
  if (extra?.range) {
    hdrs.Range = extra.range;
  }
  return hdrs;
}

async function safeFetchWithRedirects(
  initialUrl: string,
  options: {
    method?: 'GET' | 'HEAD';
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
  maxRedirects = 5
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = validatePublicUrl(initialUrl, false).toString();
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetch(currentUrl, {
      method: options.method || 'GET',
      headers: options.headers,
      redirect: 'manual',
      signal: options.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return { response: res, finalUrl: currentUrl };
      await res.body?.cancel().catch(() => {});
      const resolved = new URL(location, currentUrl).toString();
      currentUrl = validatePublicUrl(resolved, false).toString();
      continue;
    }
    return { response: res, finalUrl: currentUrl };
  }
  throw new Error('Too many redirects from external media source.');
}

async function fetchGoogleJwks(): Promise<Array<Record<string, unknown>>> {
  if (cachedGoogleJwks && Date.now() < cachedGoogleJwks.expiresAt) {
    return cachedGoogleJwks.keys;
  }
  const res = await fetch(
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
  );
  if (!res.ok) throw new Error('Failed to fetch Google signing certificates.');
  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Math.min(3600, Number(maxAgeMatch[1])) * 1000 : 300_000;
  const json = (await res.json()) as { keys?: Array<Record<string, unknown>> };
  const keys = Array.isArray(json.keys) ? json.keys : [];
  cachedGoogleJwks = { keys, expiresAt: Date.now() + ttlMs };
  return keys;
}

async function verifyFirebaseIdTokenEdge(
  env: PagesEnv,
  idToken: string
): Promise<{ uid: string; email: string; emailVerified: boolean; signInProvider: string; isAdmin: boolean } | null> {
  try {
    const parts = idToken.trim().split('.');
    if (parts.length !== 3) return null;
    const header = JSON.parse(textDecoder.decode(base64UrlToBytes(parts[0]))) as {
      alg?: string;
      kid?: string;
    };
    const payload = JSON.parse(textDecoder.decode(base64UrlToBytes(parts[1]))) as {
      iss?: string;
      aud?: string;
      sub?: string;
      email?: string;
      email_verified?: boolean;
      exp?: number;
      iat?: number;
      firebase?: { sign_in_provider?: string };
    };

    const projectId = envStr(env, 'FIREBASE_PROJECT_ID') || firebaseConfig.projectId || 'aliveinternet-2be17';
    const nowSec = Math.floor(Date.now() / 1000);
    if (header.alg !== 'RS256' || !header.kid) return null;
    if (payload.aud !== projectId) return null;
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
    if (!payload.sub || typeof payload.sub !== 'string') return null;
    if (!payload.exp || payload.exp <= nowSec) return null;
    if (payload.iat && payload.iat > nowSec + 300) return null;

    let jwks = await fetchGoogleJwks();
    let jwk = jwks.find((k) => k.kid === header.kid);
    if (!jwk) {
      cachedGoogleJwks = null;
      jwks = await fetchGoogleJwks();
      jwk = jwks.find((k) => k.kid === header.kid);
      if (!jwk) return null;
    }

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk as JsonWebKey,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlToBytes(parts[2]);
    const dataBytes = textEncoder.encode(`${parts[0]}.${parts[1]}`);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, sigBytes, dataBytes);
    if (!ok) return null;

    const email = String(payload.email || '').trim().toLowerCase();
    const signInProvider = String(payload.firebase?.sign_in_provider || '').toLowerCase();
    const emailVerified = Boolean(payload.email_verified);
    const isAdmin = isAdminEmailServer(email);
    if (!email) return null;
    if (signInProvider !== 'google.com' && !(signInProvider === 'password' && isAdmin)) {
      return null;
    }
    if (!emailVerified && !isAdmin) {
      return null;
    }
    return {
      uid: payload.sub,
      email,
      emailVerified,
      signInProvider,
      isAdmin: Boolean(isAdmin && (emailVerified || signInProvider === 'password')),
    };
  } catch {
    return null;
  }
}

function maskLicenseKey(rawKey: string): string {
  const clean = rawKey.trim();
  if (clean.length <= 6) return '••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

async function invokeEdgeVerifyLicense(
  env: PagesEnv,
  payload: Record<string, unknown>,
  deviceId: string,
  userAgent: string,
  forwardedFor: string
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  return callSupabaseLicenseRpc(env, payload, {
    deviceId,
    userAgent,
    forwardedFor,
  });
}

function getDefaultEdgeCache(): Cache | null {
  try {
    const g = globalThis as unknown as { caches?: { default?: Cache } };
    return g.caches?.default || null;
  } catch {
    return null;
  }
}

async function readEdgeLicenseCache(cacheKey: string): Promise<{
  valid: boolean;
  verifiedAt: number;
  expiresAt: string | null;
  tier: string;
  keyId: string;
  boundEmail?: string;
} | null> {
  const mem = verifiedSessionCache.get(cacheKey);
  if (mem) return mem;
  const cfCache = getDefaultEdgeCache();
  if (!cfCache) return null;
  try {
    const hit = await cfCache.match(`https://luffi-cache.internal/lic/${cacheKey}`);
    if (!hit) return null;
    const parsed = (await hit.json()) as {
      valid: boolean;
      verifiedAt: number;
      expiresAt: string | null;
      tier: string;
      keyId: string;
      boundEmail?: string;
    };
    if (parsed && typeof parsed.verifiedAt === 'number') {
      verifiedSessionCache.set(cacheKey, parsed);
      return parsed;
    }
  } catch {
    // ignore edge cache read failure
  }
  return null;
}

async function writeEdgeLicenseCache(
  cacheKey: string,
  entry: {
    valid: boolean;
    verifiedAt: number;
    expiresAt: string | null;
    tier: string;
    keyId: string;
    boundEmail?: string;
  }
): Promise<void> {
  verifiedSessionCache.set(cacheKey, entry);
  if (verifiedSessionCache.size > 2000) {
    const oldest = verifiedSessionCache.keys().next().value;
    if (oldest) verifiedSessionCache.delete(oldest);
  }
  const cfCache = getDefaultEdgeCache();
  if (!cfCache) return;
  try {
    await cfCache.put(
      `https://luffi-cache.internal/lic/${cacheKey}`,
      new Response(JSON.stringify(entry), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${Math.floor(VALIDATED_CACHE_TTL_MS / 1000)}`,
        },
      })
    );
  } catch {
    // ignore edge cache write failure
  }
}

async function deleteEdgeLicenseCache(cacheKey: string): Promise<void> {
  verifiedSessionCache.delete(cacheKey);
  const cfCache = getDefaultEdgeCache();
  if (!cfCache) return;
  try {
    await cfCache.delete(`https://luffi-cache.internal/lic/${cacheKey}`);
  } catch {
    // ignore
  }
}

async function resolveDeviceId(request: Request, bodyDeviceId?: string): Promise<string> {
  const raw =
    typeof bodyDeviceId === 'string' && bodyDeviceId.trim()
      ? bodyDeviceId.trim().slice(0, 128)
      : (request.headers.get('x-luffi-device-id') || '').trim().slice(0, 128);
  if (raw) return raw;
  const ua = request.headers.get('user-agent') || '';
  const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '';
  return (await sha256Hex(`${ua}:${ip}`)).slice(0, 24);
}

async function verifyLicenseRequest(
  request: Request,
  env: PagesEnv,
  forceLiveCheck: boolean | 'strict'
): Promise<LicenseVerifyResult & { upgradeCookie?: string }> {
  const cookies = parseCookies(request);
  const rawCookie = cookies[LICENSE_COOKIE_NAME] || '';
  const licKey = getLicenseAesKey(env);
  const sealed = await unsealAesToken<LicenseCookiePayload>(licKey, 'lc1', rawCookie);

  if (sealed && sealed.exp && Date.now() <= sealed.exp) {
    const now = Date.now();
    if (sealed.expiresAt && Date.parse(sealed.expiresAt) <= now) {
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

    const freshWindowMs = forceLiveCheck ? SESSION_REVALIDATE_TTL_MS : VALIDATED_CACHE_TTL_MS;
    const cookieVerifiedAt = sealed.lastVerifiedAt ?? sealed.iat ?? 0;
    if (forceLiveCheck !== 'strict' && cookieVerifiedAt && now - cookieVerifiedAt < freshWindowMs) {
      return {
        authorized: true,
        keyId: sealed.keyId,
        keyHint: sealed.keyHint,
        boundEmail: sealed.boundEmail,
        tier: sealed.tier,
        expiresAt: sealed.expiresAt,
      };
    }

    const cacheKey = await sha256Hex(sealed.edgeToken);
    const cached = forceLiveCheck === 'strict' ? null : await readEdgeLicenseCache(cacheKey);
    if (cached && now - cached.verifiedAt < freshWindowMs) {
      if (!cached.valid) {
        return {
          authorized: false,
          errorCode: 'REVOKED_KEY',
          error: 'This license key is no longer active.',
        };
      }
      let upgradeCookie: string | undefined;
      if (now - cookieVerifiedAt >= 60_000) {
        const refreshedMaxAge = Math.max(60, Math.floor((sealed.exp - now) / 1000));
        const refreshedCookie = await sealAesToken(licKey, 'lc1', {
          ...sealed,
          expiresAt: cached.expiresAt,
          tier: cached.tier,
          keyId: cached.keyId,
          boundEmail: cached.boundEmail || sealed.boundEmail,
          lastVerifiedAt: cached.verifiedAt,
        } satisfies LicenseCookiePayload);
        upgradeCookie = formatCookie(request, LICENSE_COOKIE_NAME, '/', refreshedCookie, refreshedMaxAge);
      }
      return {
        authorized: true,
        keyId: cached.keyId,
        keyHint: sealed.keyHint,
        boundEmail: cached.boundEmail || sealed.boundEmail,
        tier: cached.tier,
        expiresAt: cached.expiresAt,
        upgradeCookie,
      };
    }

    const edgeRes = await invokeEdgeVerifyLicense(
      env,
      {
        action: 'validate',
        sessionToken: sealed.edgeToken,
        deviceId: sealed.deviceId,
      },
      sealed.deviceId,
      request.headers.get('user-agent') || '',
      request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || ''
    );

    if (!edgeRes.ok) {
      await deleteEdgeLicenseCache(cacheKey);
      return {
        authorized: false,
        errorCode: String(edgeRes.data.errorCode || 'INVALID_SESSION'),
        error: String(edgeRes.data.error || 'License authorization is invalid or revoked.'),
      };
    }

    const verifiedNow = Date.now();
    const expiresAt = (edgeRes.data.expiresAt ?? sealed.expiresAt ?? null) as string | null;
    const tier = String(edgeRes.data.tier || sealed.tier || 'standard');
    const keyId = String(edgeRes.data.keyId || sealed.keyId);
    const boundEmail = String(edgeRes.data.boundEmail || sealed.boundEmail || '');

    await writeEdgeLicenseCache(cacheKey, {
      valid: true,
      verifiedAt: verifiedNow,
      expiresAt,
      tier,
      keyId,
      boundEmail,
    });

    const refreshedMaxAge = Math.max(60, Math.floor((sealed.exp - verifiedNow) / 1000));
    const refreshedCookie = await sealAesToken(licKey, 'lc1', {
      ...sealed,
      keyId,
      boundEmail,
      tier,
      expiresAt,
      lastVerifiedAt: verifiedNow,
    } satisfies LicenseCookiePayload);

    return {
      authorized: true,
      keyId,
      keyHint: sealed.keyHint,
      boundEmail,
      tier,
      expiresAt,
      upgradeCookie: formatCookie(request, LICENSE_COOKIE_NAME, '/', refreshedCookie, refreshedMaxAge),
    };
  }

  // Optional upgrade path for pre-existing static-host edge session tokens
  const headerEdgeToken = (request.headers.get('x-luffi-edge-token') || '').trim();
  if (headerEdgeToken && headerEdgeToken !== 'admin-bypass') {
    const deviceId = await resolveDeviceId(request);
    const edgeRes = await invokeEdgeVerifyLicense(
      env,
      {
        action: 'validate',
        sessionToken: headerEdgeToken,
        deviceId,
      },
      deviceId,
      request.headers.get('user-agent') || '',
      request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || ''
    );
    if (edgeRes.ok) {
      const now = Date.now();
      const expiresAt = (edgeRes.data.expiresAt ?? null) as string | null;
      const keyExpMs = expiresAt ? Date.parse(expiresAt) : 0;
      const cookieExpMs =
        keyExpMs && !Number.isNaN(keyExpMs)
          ? Math.min(now + LICENSE_SESSION_MAX_MS, keyExpMs)
          : now + LICENSE_SESSION_MAX_MS;
      const maxAgeSeconds = Math.max(60, Math.floor((cookieExpMs - now) / 1000));
      const boundEmail = String(edgeRes.data.boundEmail || '');
      const tier = String(edgeRes.data.tier || 'standard');
      const keyId = String(edgeRes.data.keyId || '');
      const payload: LicenseCookiePayload = {
        edgeToken: headerEdgeToken,
        keyId,
        keyHint: boundEmail ? 'Google-linked' : '••••',
        boundEmail,
        deviceId,
        tier,
        expiresAt,
        iat: now,
        lastVerifiedAt: now,
        exp: cookieExpMs,
      };
      const cacheKey = await sha256Hex(headerEdgeToken);
      await writeEdgeLicenseCache(cacheKey, {
        valid: true,
        verifiedAt: now,
        expiresAt,
        tier,
        keyId,
        boundEmail,
      });
      const sealedCookie = await sealAesToken(licKey, 'lc1', payload);
      return {
        authorized: true,
        keyId,
        keyHint: payload.keyHint,
        boundEmail,
        tier,
        expiresAt,
        upgradeCookie: formatCookie(request, LICENSE_COOKIE_NAME, '/', sealedCookie, maxAgeSeconds),
      };
    }
  }

  return {
    authorized: false,
    errorCode: 'LICENSE_REQUIRED',
    error: 'Valid Luffi license key required.',
  };
}

async function issueAuthorizedCookieResponse(
  request: Request,
  env: PagesEnv,
  edgeData: Record<string, unknown>,
  keyHint: string,
  deviceId: string
): Promise<Response> {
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
    lastVerifiedAt: now,
    exp: cookieExpMs,
  };

  const sealedCookie = await sealAesToken(getLicenseAesKey(env), 'lc1', payload);
  const cacheKey = await sha256Hex(payload.edgeToken);
  await writeEdgeLicenseCache(cacheKey, {
    valid: true,
    verifiedAt: now,
    expiresAt,
    tier: payload.tier,
    keyId: payload.keyId,
    boundEmail,
  });

  return jsonResponse(
    {
      authorized: true,
      keyHint: payload.keyHint,
      boundEmail,
      tier: payload.tier,
      expiresAt,
    },
    200,
    {},
    [formatCookie(request, LICENSE_COOKIE_NAME, '/', sealedCookie, maxAgeSeconds)]
  );
}

function isPlaylistBody(text: string): boolean {
  return text.slice(0, 128).replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U');
}

function detectFormatFromHints(
  urlStr: string,
  contentType: string | null,
  contentDisposition?: string | null
): string {
  const ct = (contentType || '').toLowerCase();
  const cd = (contentDisposition || '').toLowerCase();
  const cleanPath = urlStr.split('?')[0].split('#')[0].toLowerCase();
  if (ct.includes('mpegurl') || cleanPath.endsWith('.m3u8') || cd.includes('.m3u8')) return 'hls';
  if (ct.includes('video/webm') || cleanPath.endsWith('.webm') || cd.includes('.webm')) return 'webm';
  if (
    ct.includes('matroska') ||
    ct.includes('video/mkv') ||
    ct.includes('/x-mkv') ||
    cleanPath.endsWith('.mkv') ||
    cd.includes('.mkv')
  ) {
    return 'mkv';
  }
  if (
    ct.includes('video/mp4') ||
    cleanPath.endsWith('.mp4') ||
    cleanPath.endsWith('.m4v') ||
    cd.includes('.mp4') ||
    cd.includes('.m4v')
  ) {
    return 'mp4';
  }
  if (
    ct.startsWith('audio/') ||
    cleanPath.endsWith('.mp3') ||
    cleanPath.endsWith('.aac') ||
    cleanPath.endsWith('.ogg') ||
    cleanPath.endsWith('.flac') ||
    cd.includes('.mp3') ||
    cd.includes('.flac')
  ) {
    return 'audio';
  }
  if (ct.includes('application/pdf') || cleanPath.endsWith('.pdf') || cd.includes('.pdf')) {
    return 'pdf';
  }
  if (ct.startsWith('video/')) return 'mp4';
  return 'unknown';
}

function inferInlineContentType(
  urlStr: string,
  upstreamCt: string | null,
  contentDisposition?: string | null,
  isHlsSegment = false
): string {
  const ct = (upstreamCt || '').split(';')[0].trim().toLowerCase();
  const cd = (contentDisposition || '').toLowerCase();
  const cleanPath = urlStr.split('?')[0].split('#')[0].toLowerCase();
  if (isHlsSegment) {
    if (cleanPath.endsWith('.m4s') || cleanPath.endsWith('.mp4') || ct.includes('iso.segment') || ct === 'video/mp4') {
      return 'video/iso.segment';
    }
    if (cleanPath.endsWith('.vtt')) return 'text/vtt';
    if (cleanPath.endsWith('.key')) return 'application/octet-stream';
    if (
      cleanPath.endsWith('.ts') ||
      cleanPath.endsWith('.jpg') ||
      cleanPath.endsWith('.jpeg') ||
      cleanPath.endsWith('.png') ||
      cleanPath.endsWith('.txt') ||
      ct.startsWith('image/') ||
      ct.startsWith('text/plain') ||
      ct.includes('octet-stream') ||
      !ct
    ) {
      return 'video/mp2t';
    }
    return ct;
  }
  if (
    cleanPath.endsWith('.mkv') ||
    cd.includes('.mkv') ||
    ct === 'video/x-matroska' ||
    ct === 'video/mkv' ||
    ct === 'video/x-mkv'
  ) {
    return 'video/webm';
  }
  if (ct && ct !== 'application/octet-stream' && ct !== 'binary/octet-stream') {
    return ct;
  }
  if (cleanPath.endsWith('.m3u8') || cd.includes('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (cleanPath.endsWith('.ts')) return 'video/mp2t';
  if (cleanPath.endsWith('.m4s')) return 'video/iso.segment';
  if (cleanPath.endsWith('.webm') || cd.includes('.webm')) return 'video/webm';
  if (cleanPath.endsWith('.mp3') || cd.includes('.mp3')) return 'audio/mpeg';
  if (cleanPath.endsWith('.ogg') || cd.includes('.ogg')) return 'audio/ogg';
  if (cleanPath.endsWith('.pdf') || cd.includes('.pdf')) return 'application/pdf';
  return 'video/mp4';
}

function convertSrtToVtt(srtText: string): string {
  const normalized = srtText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const converted = normalized.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${converted}`;
}

async function rewriteHlsPlaylist(
  env: PagesEnv,
  playlistText: string,
  baseUrl: string,
  sid: string,
  ua = '',
  upstreamHeaders: Record<string, string> = {},
  originPrefix = ''
): Promise<string> {
  const lines = playlistText.split(/\r?\n/);
  const uaHash = await computeUaHash(ua);
  const now = Date.now();
  const exp = now + HARD_SESSION_MAX_MS;
  const keyPromise = Promise.resolve(await getStreamAesKey(env));
  let segIndex = 0;

  const lineIndices = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return segIndex;
    return segIndex++;
  });

  const outLines = await Promise.all(
    lines.map(async (line, idx) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      const currentIdx = lineIndices[idx];

      if (trimmed.startsWith('#')) {
        const uriMatches = Array.from(line.matchAll(/URI="([^"]+)"/g));
        if (uriMatches.length === 0) return line;
        let rebuilt = line;
        for (const m of uriMatches) {
          const uriVal = m[1];
          let replacement = 'URI=""';
          try {
            const abs = new URL(uriVal, baseUrl).toString();
            validatePublicUrl(abs, false);
            const segToken = await sealAesToken(keyPromise, 'v1', {
              sid,
              url: abs,
              uaHash,
              exp,
              iat: now,
              headers: upstreamHeaders,
              seqIndex: currentIdx,
            });
            replacement = `URI="${originPrefix}/api/stream/hls-seg?t=${encodeURIComponent(segToken)}"`;
          } catch {
            replacement = 'URI=""';
          }
          rebuilt = rebuilt.replace(m[0], replacement);
        }
        return rebuilt;
      }

      try {
        const abs = new URL(trimmed, baseUrl).toString();
        validatePublicUrl(abs, false);
        const segToken = await sealAesToken(keyPromise, 'v1', {
          sid,
          url: abs,
          uaHash,
          exp,
          iat: now,
          headers: upstreamHeaders,
          seqIndex: currentIdx,
        });
        return `${originPrefix}/api/stream/hls-seg?t=${encodeURIComponent(segToken)}`;
      } catch {
        return line;
      }
    })
  );
  return outLines.join('\n');
}

function rewriteDirectBrowserPlaylist(playlistText: string, baseUrl: string): string {
  return playlistText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uriVal: string) => {
          try {
            const abs = new URL(uriVal, baseUrl).toString();
            validatePublicUrl(abs, false);
            return `URI="${abs}"`;
          } catch {
            return 'URI=""';
          }
        });
      }
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        validatePublicUrl(abs, false);
        return abs;
      } catch {
        return line;
      }
    })
    .join('\n');
}

async function checkDirectBrowserCors(
  url: string,
  reqOrigin: string,
  rangeBytes = false
): Promise<{ ok: boolean; responseText?: string; finalUrl: string }> {
  try {
    const safe = validatePublicUrl(url, false).toString();
    const hdrs: Record<string, string> = {
      'User-Agent': BROWSER_UA,
      Accept: '*/*',
      Origin: reqOrigin,
      Referer: `${reqOrigin}/`,
    };
    if (rangeBytes) hdrs.Range = 'bytes=0-1';
    const res = await fetch(safe, {
      method: 'GET',
      headers: hdrs,
      signal: AbortSignal.timeout(2500),
    });
    const acao = (res.headers.get('access-control-allow-origin') || '').trim();
    const corsOk = acao === '*' || acao === reqOrigin;
    if ((!res.ok && res.status !== 206) || !corsOk) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, finalUrl: res.url || safe };
    }
    if (rangeBytes) {
      await res.body?.cancel().catch(() => {});
      return { ok: true, finalUrl: res.url || safe };
    }
    const text = await res.text().catch(() => '');
    return { ok: true, responseText: text, finalUrl: res.url || safe };
  } catch {
    return { ok: false, finalUrl: url };
  }
}

async function prepareInlineHlsAndSubtitles(
  request: Request,
  env: PagesEnv,
  reqOrigin: string,
  params: {
    sid: string;
    targetUrl: string;
    headers: Record<string, string>;
    subtitleUrl?: string;
    format: string;
    skipPlaylist?: boolean;
  }
): Promise<{
  inlinePlaylist?: string;
  inlineSubtitleVtt?: string;
  directBrowser: boolean;
  disableSessionHeartbeat: boolean;
}> {
  const { sid, targetUrl, headers, subtitleUrl = '', format, skipPlaylist = false } = params;
  const ua = request.headers.get('user-agent') || '';

  const subTask = (async (): Promise<string | undefined> => {
    if (!subtitleUrl) return undefined;
    try {
      const { response: subRes, finalUrl } = await safeFetchWithRedirects(subtitleUrl, {
        method: 'GET',
        headers: {
          'User-Agent': BROWSER_UA,
          ...(headers.Referer ? { Referer: headers.Referer } : {}),
        },
        signal: AbortSignal.timeout(2500),
      });
      if (!subRes.ok) {
        await subRes.body?.cancel().catch(() => {});
        return undefined;
      }
      const text = await subRes.text();
      if (!text || text.length > 512 * 1024) return undefined;
      return finalUrl.toLowerCase().includes('.srt') || !text.trimStart().startsWith('WEBVTT')
        ? convertSrtToVtt(text)
        : text;
    } catch {
      return undefined;
    }
  })();

  const hlsTask = (async (): Promise<{
    inlinePlaylist?: string;
    directBrowser: boolean;
  }> => {
    if (format !== 'hls' || skipPlaylist) {
      return { directBrowser: false };
    }
    try {
      validatePublicUrl(targetUrl, false);
      const { response: upstream, finalUrl } = await safeFetchWithRedirects(targetUrl, {
        method: 'GET',
        headers: buildUpstreamHeaders(targetUrl, undefined, { customHeaders: headers }),
        signal: AbortSignal.timeout(5000),
      });
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {});
        return { directBrowser: false };
      }
      const text = await upstream.text();
      if (!isPlaylistBody(text) || text.length > 2 * 1024 * 1024) {
        return { directBrowser: false };
      }

      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
      const nonCommentLines = lines.filter((l) => !l.startsWith('#'));

      let directBrowser = false;
      let singleVariantText = '';
      let singleVariantUrl = '';

      if (isMaster && nonCommentLines.length > 0) {
        const firstVariantUrl = validatePublicUrl(
          new URL(nonCommentLines[0], finalUrl).toString(),
          false
        ).toString();
        const varCors = await checkDirectBrowserCors(firstVariantUrl, reqOrigin, false);
        if (varCors.ok && varCors.responseText && isPlaylistBody(varCors.responseText)) {
          const vLines = varCors.responseText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const firstSegRef = vLines.find((l) => !l.startsWith('#'));
          if (firstSegRef) {
            const firstSegUrl = validatePublicUrl(
              new URL(firstSegRef, varCors.finalUrl).toString(),
              false
            ).toString();
            const segCors = await checkDirectBrowserCors(firstSegUrl, reqOrigin, true);
            directBrowser = segCors.ok;
          }
          if (nonCommentLines.length === 1) {
            singleVariantText = varCors.responseText;
            singleVariantUrl = varCors.finalUrl;
          }
        }
      } else if (nonCommentLines.length > 0) {
        const firstSegUrl = validatePublicUrl(
          new URL(nonCommentLines[0], finalUrl).toString(),
          false
        ).toString();
        const segCors = await checkDirectBrowserCors(firstSegUrl, reqOrigin, true);
        directBrowser = segCors.ok;
      }

      if (directBrowser) {
        const chosenText = singleVariantText || text;
        const chosenBase = singleVariantUrl || finalUrl;
        return {
          inlinePlaylist: rewriteDirectBrowserPlaylist(chosenText, chosenBase),
          directBrowser: true,
        };
      }

      // If single-variant master playlist where browser failed CORS, still resolve that single variant if easy
      if (isMaster && nonCommentLines.length === 1 && !singleVariantText) {
        try {
          const vUrl = validatePublicUrl(new URL(nonCommentLines[0], finalUrl).toString(), false).toString();
          const { response: vRes, finalUrl: vFinal } = await safeFetchWithRedirects(vUrl, {
            method: 'GET',
            headers: buildUpstreamHeaders(vUrl, undefined, { customHeaders: headers }),
            signal: AbortSignal.timeout(4000),
          });
          if (vRes.ok) {
            const vTxt = await vRes.text();
            if (isPlaylistBody(vTxt) && vTxt.length <= 2 * 1024 * 1024) {
              singleVariantText = vTxt;
              singleVariantUrl = vFinal;
            }
          } else {
            await vRes.body?.cancel().catch(() => {});
          }
        } catch {}
      }

      const chosenText = singleVariantText || text;
      const chosenBase = singleVariantUrl || finalUrl;
      const rewritten = await rewriteHlsPlaylist(
        env,
        chosenText,
        chosenBase,
        sid,
        ua,
        headers,
        reqOrigin
      );
      return {
        inlinePlaylist: rewritten,
        directBrowser: false,
      };
    } catch {
      return { directBrowser: false };
    }
  })();

  const [inlineSubtitleVtt, hlsResult] = await Promise.all([subTask, hlsTask]);
  return {
    inlinePlaylist: hlsResult.inlinePlaylist,
    inlineSubtitleVtt,
    directBrowser: hlsResult.directBrowser,
    disableSessionHeartbeat: hlsResult.directBrowser,
  };
}

async function mintSessionAndCookie(
  request: Request,
  env: PagesEnv,
  params: {
    uid: string;
    url: string;
    headers: Record<string, string>;
    subtitleUrl?: string;
    format: string;
    category: string;
    sourceType: string;
    mediaId: string;
  }
): Promise<{ sid: string; leaseToken: string; setCookieHeader: string }> {
  const sid = randomBase64Url(18);
  const now = Date.now();
  const ua = request.headers.get('user-agent') || '';
  const uaLower = ua.toLowerCase();
  const allowAppleCoreMedia =
    uaLower.includes('safari') ||
    uaLower.includes('iphone') ||
    uaLower.includes('ipad') ||
    uaLower.includes('macintosh');

  const cookiePayload: PlaybackCookiePayload = {
    sid,
    uid: params.uid,
    uaHash: await computeUaHash(ua),
    allowAppleCoreMedia,
    lastActiveAt: now,
    createdAt: now,
    exp: now + HARD_SESSION_MAX_MS,
  };

  const leasePayload: SealedLeasePayload = {
    sid,
    url: params.url,
    headers: params.headers,
    subtitleUrl: params.subtitleUrl || '',
    format: params.format,
    category: params.category,
    sourceType: params.sourceType,
    mediaId: params.mediaId,
    iat: now,
    exp: now + HARD_SESSION_MAX_MS,
  };

  const keyPromise = getStreamAesKey(env);
  const [sealedCookie, leaseToken] = await Promise.all([
    sealAesToken(keyPromise, 'v1', cookiePayload),
    sealAesToken(keyPromise, 'v1', leasePayload),
  ]);

  const setCookieHeader = formatCookie(
    request,
    PLAYBACK_COOKIE_NAME,
    '/api',
    sealedCookie,
    Math.floor(HARD_SESSION_MAX_MS / 1000)
  );
  return { sid, leaseToken, setCookieHeader };
}

async function validatePlaybackSession(
  request: Request,
  env: PagesEnv,
  requiredSid: string
): Promise<
  | { ok: true; cookiePayload: PlaybackCookiePayload }
  | { ok: false; response: Response }
> {
  if (!requiredSid || revokedSessionIds.has(requiredSid)) {
    return {
      ok: false,
      response: jsonResponse(
        {
          status: 'error',
          errorCode: 'SESSION_REVOKED',
          error: 'Playback session closed. Reload the player to watch.',
        },
        410
      ),
    };
  }

  const cookies = parseCookies(request);
  const rawCookie = cookies[PLAYBACK_COOKIE_NAME] || '';
  const cookiePayload = await unsealAesToken<PlaybackCookiePayload>(
    getStreamAesKey(env),
    'v1',
    rawCookie
  );

  if (!cookiePayload || cookiePayload.sid !== requiredSid || !cookiePayload.uid) {
    return {
      ok: false,
      response: jsonResponse(
        {
          status: 'error',
          errorCode: 'SESSION_UNAUTHORIZED',
          error: 'Sign in required inside the Luffi player to stream.',
        },
        403
      ),
    };
  }

  const ua = request.headers.get('user-agent') || '';
  const uaLower = ua.trim().toLowerCase();
  const expectedUaHash = await computeUaHash(ua);
  const uaOk =
    cookiePayload.uaHash === expectedUaHash ||
    Boolean(cookiePayload.allowAppleCoreMedia && uaLower.includes('applecoremedia/'));
  if (!uaOk) {
    return {
      ok: false,
      response: jsonResponse(
        {
          status: 'error',
          errorCode: 'SESSION_UA_MISMATCH',
          error: 'Browser session mismatch.',
        },
        403
      ),
    };
  }

  const now = Date.now();
  if (now > cookiePayload.exp || now - cookiePayload.lastActiveAt > PAUSE_EXPIRY_MS) {
    revokedSessionIds.add(requiredSid);
    return {
      ok: false,
      response: jsonResponse(
        {
          status: 'error',
          errorCode: 'SESSION_EXPIRED_PAUSED',
          error: 'Playback session expired after 30 minutes paused. Reload stream to continue.',
        },
        410,
        {},
        [formatCookie(request, PLAYBACK_COOKIE_NAME, '/api', '', 0)]
      ),
    };
  }

  return { ok: true, cookiePayload };
}

function extractBearerToken(request: Request, url: URL): string {
  const header = request.headers.get('authorization') || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  const qToken = url.searchParams.get('token');
  return qToken ? qToken.trim() : '';
}

async function readJsonBody<T = Record<string, unknown>>(request: Request): Promise<T> {
  const raw = await request.text();
  if (!raw.trim()) return {} as T;
  return JSON.parse(raw) as T;
}

async function readJsonBodySafe<T = Record<string, unknown>>(request: Request): Promise<T> {
  try {
    return await readJsonBody<T>(request);
  } catch {
    return {} as T;
  }
}

let currentOmdbKeyIndex = 0;
const omdbCooldownUntil = new Map<string, number>();

function isOmdbQuotaOrAuthError(status: number, data: Record<string, unknown>): boolean {
  if (status === 401 || status === 403 || status === 429) return true;
  const errText = typeof data.Error === 'string' ? data.Error.toLowerCase() : '';
  return (
    errText.includes('limit') ||
    errText.includes('quota') ||
    errText.includes('invalid api key') ||
    errText.includes('unauthorized')
  );
}

async function omdbFetchJson(
  env: PagesEnv,
  params: Record<string, string>
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const envKeys = (envStr(env, 'OMDB_API_KEYS') || envStr(env, 'OMDB_API_KEY'))
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  const keys = Array.from(new Set([...envKeys, '493ad2ce', '74ec3cf3', 'e6de6623']));
  const now = Date.now();
  const total = keys.length;
  const orderedIndices: number[] = [];
  for (let offset = 0; offset < total; offset += 1) {
    const idx = (currentOmdbKeyIndex + offset) % total;
    if ((omdbCooldownUntil.get(keys[idx]) || 0) <= now) {
      orderedIndices.push(idx);
    }
  }
  if (orderedIndices.length === 0) {
    for (let offset = 0; offset < total; offset += 1) {
      orderedIndices.push((currentOmdbKeyIndex + offset) % total);
    }
  }

  let lastResult: { ok: boolean; status: number; data: Record<string, unknown> } = {
    ok: false,
    status: 502,
    data: { Response: 'False', Error: 'All OMDb API keys exhausted.' },
  };

  for (const idx of orderedIndices) {
    const apiKey = keys[idx];
    const url = new URL('https://www.omdbapi.com/');
    url.searchParams.set('apikey', apiKey);
    for (const [k, v] of Object.entries(params)) {
      if (v) url.searchParams.set(k, v);
    }
    const upstream = await fetch(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const data = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    lastResult = { ok: upstream.ok, status: upstream.status, data };
    if (isOmdbQuotaOrAuthError(upstream.status, data)) {
      omdbCooldownUntil.set(apiKey, Date.now() + 6 * 60 * 60 * 1000);
      currentOmdbKeyIndex = (idx + 1) % total;
      continue;
    }
    currentOmdbKeyIndex = idx;
    omdbCooldownUntil.delete(apiKey);
    return lastResult;
  }
  return lastResult;
}

const DEFAULT_PREMIUM_SETTINGS: PremiumGlobalSettings = {
  resetHourUtc: 0,
  adProviderEnabled: true,
  adProviderName: 'Luffi Verified Ad Network',
  adDurationSeconds: 15,
  freeTierDailyShowLimit: 3,
  freeTierMaxProfiles: 1,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const DEFAULT_PREMIUM_TIERS: PremiumTier[] = [
  {
    id: 'tier_gold',
    name: 'Luffi Gold Pass',
    description:
      'Unlock full catalog access, HD streams, and up to 3 device profiles for 24 hours by watching 3 verified ads.',
    badge: 'GOLD',
    color: '#EAB308',
    icon: 'Crown',
    adsRequired: 3,
    validityDuration: 1,
    validityUnit: 'days',
    validityHours: 24,
    maxProfiles: 3,
    dailyShowLimit: 12,
    order: 1,
    enabled: true,
    accessScope: 'all',
    includedMediaIds: [],
    excludedMediaIds: [],
    includedEpisodeIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'tier_vip',
    name: 'Luffi VIP Pass',
    description:
      'Unlimited viewing across movies, series, and masterclasses with 6 family profiles for 3 days.',
    badge: 'VIP',
    color: '#A855F7',
    icon: 'Sparkles',
    adsRequired: 5,
    validityDuration: 3,
    validityUnit: 'days',
    validityHours: 72,
    maxProfiles: 6,
    dailyShowLimit: 0,
    order: 2,
    enabled: true,
    accessScope: 'all',
    includedMediaIds: [],
    excludedMediaIds: [],
    includedEpisodeIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'tier_cinema',
    name: 'Cinema Explorer Pass',
    description:
      'Watch 1 quick verified ad to unlock 6 hours of movie playback and 2 profiles.',
    badge: 'CINEMA',
    color: '#3B82F6',
    icon: 'Film',
    adsRequired: 1,
    validityDuration: 6,
    validityUnit: 'hours',
    validityHours: 6,
    maxProfiles: 2,
    dailyShowLimit: 5,
    order: 3,
    enabled: true,
    accessScope: 'all',
    includedMediaIds: [],
    excludedMediaIds: [],
    includedEpisodeIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

function applyCors(request: Request, response: Response): Response {
  const origin = (request.headers.get('origin') || '').trim();
  const reqHost = new URL(request.url).hostname.toLowerCase();
  let allowedOrigin = '*';
  if (origin && isAllowedPlaybackOrigin(origin, reqHost)) {
    allowedOrigin = origin;
  }
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', allowedOrigin);
  headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, HEAD');
  headers.set(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Range, x-luffi-device-id, x-luffi-edge-token'
  );
  if (allowedOrigin !== '*') {
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Vary', 'Origin');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleApiRequestInner(
  context: PagesContext,
  extraCookies: string[]
): Promise<Response> {
  const { request, env } = context;
  const reqUrl = new URL(request.url);
  const path = reqUrl.pathname;
  const method = request.method.toUpperCase();

  // Optional reverse-proxy override if API_ORIGIN is explicitly configured in Cloudflare Pages env
  const apiOrigin = envStr(env, 'API_ORIGIN').replace(/\/+$/, '');
  if (apiOrigin) {
    try {
      const targetUrl = `${apiOrigin}${reqUrl.pathname}${reqUrl.search}`;
      const fwdHeaders = new Headers(request.headers);
      fwdHeaders.delete('host');
      const proxied = await fetch(targetUrl, {
        method: request.method,
        headers: fwdHeaders,
        body: method === 'GET' || method === 'HEAD' ? undefined : request.body,
        redirect: 'manual',
      });
      return proxied;
    } catch {
      return jsonResponse({ error: 'Upstream API origin unreachable.' }, 502);
    }
  }

  // Handle OPTIONS preflight cleanly without 404/405
  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        Allow: 'GET, POST, OPTIONS',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers':
          'Content-Type, Authorization, Range, x-luffi-device-id, x-luffi-edge-token',
      },
    });
  }

  // 1. Health endpoint
  if (path === '/api/health' && method === 'GET') {
    return jsonResponse({
      status: 'ok',
      service: 'luffi-media-platform',
      runtime: 'cloudflare-pages',
    });
  }

  // 2. License Gate Routes (/api/license/*)
  if (path === '/api/license/session' && method === 'GET') {
    const strictForce = reqUrl.searchParams.get('force') === '1';
    const result = await verifyLicenseRequest(request, env, strictForce ? 'strict' : true);
    if (!result.authorized) {
      return jsonResponse(
        {
          authorized: false,
          errorCode: result.errorCode || 'LICENSE_REQUIRED',
          error: result.errorCode === 'LICENSE_REQUIRED' ? undefined : result.error,
        },
        200,
        { 'Cache-Control': 'no-store' },
        [formatCookie(request, LICENSE_COOKIE_NAME, '/', '', 0)]
      );
    }
    return jsonResponse(
      {
        authorized: true,
        keyHint: result.keyHint,
        boundEmail: result.boundEmail,
        tier: result.tier,
        expiresAt: result.expiresAt,
      },
      200,
      { 'Cache-Control': 'no-store' },
      result.upgradeCookie ? [result.upgradeCookie] : []
    );
  }

  if (path === '/api/license/activate' && method === 'POST') {
    if (!isAllowedSameOriginPost(request)) {
      return jsonResponse(
        { authorized: false, errorCode: 'FORBIDDEN_ORIGIN', error: 'Cross-site request blocked.' },
        403,
        { 'Cache-Control': 'no-store' }
      );
    }
    const body = await readJsonBody<{ licenseKey?: string; deviceId?: string }>(request).catch(
      () => ({ licenseKey: '', deviceId: '' })
    );
    const licenseKey = typeof body.licenseKey === 'string' ? body.licenseKey.trim() : '';
    if (!licenseKey) {
      return jsonResponse(
        { authorized: false, errorCode: 'MISSING_KEY', error: 'Please enter your license key.' },
        400,
        { 'Cache-Control': 'no-store' }
      );
    }
    const deviceId = await resolveDeviceId(request, body.deviceId);
    const edgeRes = await invokeEdgeVerifyLicense(
      env,
      { action: 'precheck', licenseKey, deviceId },
      deviceId,
      request.headers.get('user-agent') || '',
      request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || ''
    );
    if (!edgeRes.ok || typeof edgeRes.data.pendingToken !== 'string') {
      return jsonResponse(
        {
          authorized: false,
          errorCode: String(edgeRes.data.errorCode || 'INVALID_KEY'),
          error: String(edgeRes.data.error || 'Invalid license key.'),
        },
        edgeRes.status >= 400 ? edgeRes.status : 403,
        { 'Cache-Control': 'no-store' }
      );
    }
    return jsonResponse(
      {
        authorized: false,
        requiresGoogleLink: true,
        pendingToken: edgeRes.data.pendingToken,
        keyHint: maskLicenseKey(licenseKey),
        alreadyBound: Boolean(edgeRes.data.alreadyBound),
        tier: String(edgeRes.data.tier || 'standard'),
        expiresAt: (edgeRes.data.expiresAt ?? null) as string | null,
      },
      200,
      { 'Cache-Control': 'no-store' }
    );
  }

  if (path === '/api/license/bind-google' && method === 'POST') {
    if (!isAllowedSameOriginPost(request)) {
      return jsonResponse(
        { authorized: false, errorCode: 'FORBIDDEN_ORIGIN', error: 'Cross-site request blocked.' },
        403,
        { 'Cache-Control': 'no-store' }
      );
    }
    const body = await readJsonBodySafe<{
      pendingToken?: string;
      licenseKey?: string;
      keyHint?: string;
      firebaseIdToken?: string;
      deviceId?: string;
    }>(request);
    const firebaseIdToken = typeof body.firebaseIdToken === 'string' ? body.firebaseIdToken.trim() : '';
    const pendingToken = typeof body.pendingToken === 'string' ? body.pendingToken.trim() : '';
    const licenseKey = typeof body.licenseKey === 'string' ? body.licenseKey.trim() : '';
    if (!firebaseIdToken) {
      return jsonResponse(
        {
          authorized: false,
          errorCode: 'GOOGLE_AUTH_REQUIRED',
          error: 'Please sign in with Google to bind your license key.',
        },
        400,
        { 'Cache-Control': 'no-store' }
      );
    }
    if (!pendingToken && !licenseKey) {
      return jsonResponse(
        {
          authorized: false,
          errorCode: 'MISSING_KEY',
          error: 'License verification expired. Please enter your license key again.',
        },
        400,
        { 'Cache-Control': 'no-store' }
      );
    }
    const deviceId = await resolveDeviceId(request, body.deviceId);
    const verifiedUser = await verifyFirebaseIdTokenEdge(env, firebaseIdToken);
    if (verifiedUser && verifiedUser.isAdmin) {
      return issueAuthorizedCookieResponse(
        request,
        env,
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
    }
    const edgeRes = await invokeEdgeVerifyLicense(
      env,
      {
        action: 'bind_google',
        pendingToken: pendingToken || undefined,
        licenseKey: licenseKey || undefined,
        firebaseIdToken,
        deviceId,
      },
      deviceId,
      request.headers.get('user-agent') || '',
      request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || ''
    );
    if (!edgeRes.ok || typeof edgeRes.data.sessionToken !== 'string') {
      return jsonResponse(
        {
          authorized: false,
          errorCode: String(edgeRes.data.errorCode || 'BIND_FAILED'),
          error: String(edgeRes.data.error || 'Unable to bind license key to Google account.'),
        },
        edgeRes.status >= 400 ? edgeRes.status : 403,
        { 'Cache-Control': 'no-store' }
      );
    }
    const hint =
      typeof body.keyHint === 'string' && body.keyHint.trim()
        ? body.keyHint.trim()
        : licenseKey
        ? maskLicenseKey(licenseKey)
        : '••••';
    return issueAuthorizedCookieResponse(request, env, edgeRes.data, hint, deviceId);
  }

  if (path === '/api/license/google-login' && method === 'POST') {
    if (!isAllowedSameOriginPost(request)) {
      return jsonResponse(
        { authorized: false, errorCode: 'FORBIDDEN_ORIGIN', error: 'Cross-site request blocked.' },
        403,
        { 'Cache-Control': 'no-store' }
      );
    }
    const body = await readJsonBodySafe<{ firebaseIdToken?: string; deviceId?: string }>(request);
    const firebaseIdToken = typeof body.firebaseIdToken === 'string' ? body.firebaseIdToken.trim() : '';
    if (!firebaseIdToken) {
      return jsonResponse(
        {
          authorized: false,
          errorCode: 'GOOGLE_AUTH_REQUIRED',
          error: 'Please sign in with Google to continue.',
        },
        400,
        { 'Cache-Control': 'no-store' }
      );
    }
    const deviceId = await resolveDeviceId(request, body.deviceId);
    const verifiedUser = await verifyFirebaseIdTokenEdge(env, firebaseIdToken);
    if (verifiedUser && verifiedUser.isAdmin) {
      return issueAuthorizedCookieResponse(
        request,
        env,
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
    }
    const edgeRes = await invokeEdgeVerifyLicense(
      env,
      { action: 'google_login', firebaseIdToken, deviceId },
      deviceId,
      request.headers.get('user-agent') || '',
      request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || ''
    );
    if (!edgeRes.ok || typeof edgeRes.data.sessionToken !== 'string') {
      const explicitCode = typeof edgeRes.data.errorCode === 'string' ? edgeRes.data.errorCode : '';
      const resolvedCode =
        explicitCode || (edgeRes.status === 404 ? 'NO_BOUND_KEY' : 'AUTH_ERROR');
      return jsonResponse(
        {
          authorized: false,
          errorCode: resolvedCode,
          error: String(
            edgeRes.data.error ||
              (resolvedCode === 'NO_BOUND_KEY'
                ? 'No license key is linked to this Google account yet.'
                : 'Unable to verify license status.')
          ),
          googleEmail: edgeRes.data.googleEmail || verifiedUser?.email,
        },
        edgeRes.status >= 400 ? edgeRes.status : 404,
        { 'Cache-Control': 'no-store' }
      );
    }
    return issueAuthorizedCookieResponse(request, env, edgeRes.data, 'Google-linked', deviceId);
  }

  if (path === '/api/license/logout' && method === 'POST') {
    const cookies = parseCookies(request);
    const rawCookie = cookies[LICENSE_COOKIE_NAME] || '';
    const sealed = await unsealAesToken<LicenseCookiePayload>(
      getLicenseAesKey(env),
      'lc1',
      rawCookie
    );
    if (sealed?.edgeToken) {
      await deleteEdgeLicenseCache(await sha256Hex(sealed.edgeToken));
    }
    return jsonResponse(
      { authorized: false },
      200,
      { 'Cache-Control': 'no-store' },
      [formatCookie(request, LICENSE_COOKIE_NAME, '/', '', 0)]
    );
  }

  // Enforce license authorization for all remaining /api/* endpoints
  // (admin Firebase JWT Bearer token also grants access if cookie wasn't set yet)
  const licCheck = await verifyLicenseRequest(request, env, false);
  if (licCheck.authorized && licCheck.upgradeCookie) {
    extraCookies.push(licCheck.upgradeCookie);
  }
  if (!licCheck.authorized) {
    const bearer = extractBearerToken(request, reqUrl);
    const bearerUser = bearer ? await verifyFirebaseIdTokenEdge(env, bearer) : null;
    if (!bearerUser?.isAdmin) {
      return jsonResponse(
        {
          status: 'error',
          errorCode: licCheck.errorCode || 'LICENSE_REQUIRED',
          error: licCheck.error || 'Valid Luffi license key required.',
        },
        401
      );
    }
  }

  // 3. M3U8 Proxy (/api/proxy_m3u8)
  if (path === '/api/proxy_m3u8' && (method === 'GET' || method === 'OPTIONS')) {
    return handleProxyM3u8Request(request, '/api/proxy_m3u8');
  }

  // 4. POST /api/player/session
  if (path === '/api/player/session' && method === 'POST') {
    if (isBlockedExtractionRequest(request) || !isAllowedSameOriginPost(request)) {
      return jsonResponse({ status: 'error', error: 'Direct stream extraction is blocked.' }, 403);
    }

    const token = extractBearerToken(request, reqUrl);
    if (!token) {
      return jsonResponse(
        {
          status: 'error',
          errorCode: 'AUTH_REQUIRED',
          error: 'Sign in required to load and play streams.',
        },
        401,
        {},
        [formatCookie(request, PLAYBACK_COOKIE_NAME, '/api', '', 0)]
      );
    }

    const fbUser = await verifyFirebaseIdTokenEdge(env, token);
    if (!fbUser) {
      return jsonResponse(
        {
          status: 'error',
          errorCode: 'AUTH_REQUIRED',
          error: 'Sign in expired. Please sign in again to load this stream.',
        },
        401,
        {},
        [formatCookie(request, PLAYBACK_COOKIE_NAME, '/api', '', 0)]
      );
    }

    const body = await readJsonBodySafe<{
      mediaId?: string;
      category?: string;
      title?: string;
      imdbId?: string | null;
      tmdbId?: number | string | null;
      tmdbMediaType?: 'movie' | 'tv' | '';
      anilistId?: number | string | null;
      malId?: number | string | null;
      season?: number;
      episode?: number;
      dub?: 'sub' | 'dub';
      language?: string;
      episodeId?: string;
      streamRef?: string;
      forceRefresh?: boolean;
    }>(request);

    const mediaId = typeof body.mediaId === 'string' ? body.mediaId.trim() : '';
    const category = String(body.category || 'movie').trim();
    const rawRef = typeof body.streamRef === 'string' ? body.streamRef.trim() : '';
    const sealed = rawRef
      ? await unsealAesToken<SealedSourcePayload>(getStreamAesKey(env), 'v1', rawRef)
      : null;

    let tmdbIdNum = Number(body.tmdbId ?? 0) || 0;
    let tmdbMediaType: 'movie' | 'tv' | '' =
      body.tmdbMediaType === 'tv' || body.tmdbMediaType === 'movie'
        ? body.tmdbMediaType
        : category === 'tv_show'
        ? 'tv'
        : category === 'movie'
        ? 'movie'
        : '';
    const anilistIdNum = Number(body.anilistId ?? 0) || null;
    const malIdNum = Number(body.malId ?? 0) || null;
    const itemTitle = String(body.title || '').trim();
    let itemImdbId = String(body.imdbId || '').trim() || null;

    for (const candidateUrl of [sealed?.mediaUrl, sealed?.universalUrl, sealed?.embedUrl]) {
      if (!candidateUrl) continue;
      const extracted = extractStreamIdsFromUrl(candidateUrl);
      if (!tmdbIdNum && extracted.tmdbId) tmdbIdNum = extracted.tmdbId;
      if (!tmdbMediaType && extracted.mediaType) tmdbMediaType = extracted.mediaType;
      if (!itemImdbId && extracted.imdbId) itemImdbId = extracted.imdbId;
    }

    if (
      sealed?.sourceType === 'embed' &&
      !sealed.mediaUrl &&
      sealed.embedUrl &&
      !tmdbIdNum &&
      !itemImdbId &&
      !anilistIdNum
    ) {
      return jsonResponse({
        status: 'ready',
        format: 'embed',
        rangeSupported: false,
        embedUrl: sealed.embedUrl,
        pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1000),
      });
    }

    let capturedEmbedFallback = '';
    const directCandidates = [
      sealed?.mediaUrl && !/sleepy\.lat/i.test(sealed.mediaUrl) ? sealed.mediaUrl : '',
      sealed?.universalUrl && !/sleepy\.lat/i.test(sealed.universalUrl) ? sealed.universalUrl : '',
    ].filter(Boolean);

    const rawCfWorker = envStr(env, 'CF_M3U8_WORKER_URL').replace(/\/+$/, '');
    const cfWorkerBase =
      rawCfWorker && rawCfWorker !== 'https://orange-pond-d48f.tanishqlalwani202.workers.dev'
        ? rawCfWorker
        : '';

    for (const rawDirectUrl of directCandidates) {
      try {
        const targetUrl = validatePublicUrl(unwrapWrapperPlayerUrl(rawDirectUrl), false).toString();
        const hdrs = buildUpstreamHeaders(targetUrl);
        const probeState = await probeSealedMediaUrl(
          targetUrl,
          hdrs,
          category,
          sealed?.sourceType || 'direct',
          validatePublicUrl
        );
        if (probeState === 'html_embed') {
          if (!capturedEmbedFallback) capturedEmbedFallback = targetUrl;
          continue;
        }
        if (probeState === 'dead') continue;

        const detected = sealed?.sourceType === 'pdf' ? 'pdf' : detectFormatFromHints(targetUrl, null);
        const format = detected === 'unknown' ? (category === 'music' ? 'audio' : 'mp4') : detected;
        const { sid, leaseToken, setCookieHeader } = await mintSessionAndCookie(request, env, {
          uid: fbUser.uid,
          url: targetUrl,
          headers: hdrs,
          subtitleUrl: sealed?.subtitleUrl || '',
          format: detected === 'pdf' ? 'pdf' : detectFormatFromHints(targetUrl, null),
          category,
          sourceType: sealed?.sourceType || (detected === 'pdf' ? 'pdf' : 'direct'),
          mediaId,
        });

        const useWorkerProxyForSealed =
          format === 'hls' && (category === 'anime' || Boolean(anilistIdNum)) && Boolean(cfWorkerBase);
        const sealedStreamUrl = useWorkerProxyForSealed
          ? `${cfWorkerBase}/proxy_m3u8?${new URLSearchParams({
              url: targetUrl,
              ...(hdrs.Referer ? { referer: hdrs.Referer } : {}),
            }).toString()}`
          : `/api/stream/play?sid=${encodeURIComponent(sid)}&lt=${encodeURIComponent(leaseToken)}`;

        const inlineSealed = await prepareInlineHlsAndSubtitles(request, env, reqUrl.origin, {
          sid,
          targetUrl,
          headers: hdrs,
          subtitleUrl: sealed?.subtitleUrl || '',
          format,
          skipPlaylist: useWorkerProxyForSealed,
        });

        return jsonResponse(
          {
            status: 'ready',
            sessionId: sid,
            streamUrl: sealedStreamUrl,
            ...(inlineSealed.inlinePlaylist ? { inlinePlaylist: inlineSealed.inlinePlaylist } : {}),
            ...(inlineSealed.inlineSubtitleVtt
              ? { inlineSubtitleVtt: inlineSealed.inlineSubtitleVtt }
              : sealed?.subtitleUrl
              ? {
                  subtitleUrl: `/api/stream/sub?sid=${encodeURIComponent(sid)}&lt=${encodeURIComponent(leaseToken)}`,
                }
              : {}),
            directBrowser: inlineSealed.directBrowser,
            disableSessionHeartbeat: inlineSealed.disableSessionHeartbeat,
            format,
            seekSupported: format !== 'hls' && format !== 'pdf',
            rangeSupported: format !== 'hls' && format !== 'pdf',
            hasSubtitle: Boolean(inlineSealed.inlineSubtitleVtt || sealed?.subtitleUrl),
            pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1000),
          },
          200,
          {},
          [setCookieHeader]
        );
      } catch {
        continue;
      }
    }

    // Server-side multi-server resolution
    let resolved: {
      url: string;
      format: string;
      headers: Record<string, string>;
      subtitleUrl?: string;
      durationSeconds?: number | null;
      directSegmentProxy?: boolean;
      language?: string;
      availableLanguages?: string[];
    } | null = null;
    const season = Math.max(1, Number(body.season) || 1);
    const episode = Math.max(1, Number(body.episode) || 1);
    const dub: 'sub' | 'dub' = body.dub === 'dub' ? 'dub' : 'sub';

    if (
      category === 'anime' ||
      anilistIdNum ||
      malIdNum ||
      tmdbIdNum ||
      itemImdbId ||
      itemTitle ||
      category === 'pdf' ||
      category === 'course' ||
      category === 'music'
    ) {
      if (category === 'anime' || anilistIdNum || malIdNum) {
        resolved = await resolveConsumetAnimeStream({
          anilistId: anilistIdNum,
          malId: malIdNum,
          tmdbId: tmdbIdNum,
          title: itemTitle,
          season,
          episode,
          dub,
          validateUrl: validatePublicUrl,
        });
      }

      if (!resolved && (category === 'pdf' || category === 'course')) {
        resolved = await resolveConsumetBookOrPdf({
          query: itemTitle || mediaId,
          validateUrl: validatePublicUrl,
        });
      }

      if (!resolved && category === 'music') {
        resolved = await resolveConsumetAudio({
          query: itemTitle || mediaId,
          validateUrl: validatePublicUrl,
        });
      }

      if (
        !resolved &&
        !tmdbIdNum &&
        (category === 'movie' || category === 'tv_show' || category === 'anime') &&
        (itemImdbId || itemTitle)
      ) {
        const lookedUp = await resolveTmdbIdFromImdbOrTitle({
          imdbId: itemImdbId,
          title: itemTitle,
          category,
        });
        if (lookedUp?.tmdbId) {
          tmdbIdNum = lookedUp.tmdbId;
          if (!tmdbMediaType) tmdbMediaType = lookedUp.mediaType;
        }
      }

      if (!resolved && (tmdbIdNum || anilistIdNum)) {
        resolved = await resolveVumetoStream({
          tmdbId: tmdbIdNum,
          category,
          tmdbMediaType,
          season,
          episode,
          dub,
          anilistId: anilistIdNum,
          imdbId: itemImdbId,
          title: itemTitle,
          language: body.language || null,
          forceRefresh: Boolean(body.forceRefresh),
          validateUrl: validatePublicUrl,
        });
      }
    }

    if (!resolved) {
      const legacyEmbed = sealed?.embedUrl || capturedEmbedFallback;
      if (legacyEmbed) {
        try {
          const safeEmbed = validatePublicUrl(legacyEmbed, false).toString();
          return jsonResponse({
            status: 'ready',
            format: 'embed',
            rangeSupported: false,
            embedUrl: safeEmbed,
            pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1000),
          });
        } catch {}
      }

      return jsonResponse(
        {
          status: 'error',
          errorCode: 'SOURCE_UNAVAILABLE',
          error:
            'This title is currently not available for streaming (unreleased or awaiting upstream source). Please try another title or check back closer to release.',
        },
        404
      );
    }

    const effectiveSubtitleUrl = resolved.subtitleUrl || sealed?.subtitleUrl || '';
    const { sid, leaseToken, setCookieHeader } = await mintSessionAndCookie(request, env, {
      uid: fbUser.uid,
      url: resolved.url,
      headers: resolved.headers,
      subtitleUrl: effectiveSubtitleUrl,
      format: resolved.format,
      category,
      sourceType: resolved.format === 'pdf' ? 'pdf' : 'direct',
      mediaId,
    });

    const useDirectSegmentProxy =
      resolved.format === 'hls' && Boolean(resolved.directSegmentProxy) && Boolean(cfWorkerBase);
    let finalStreamUrl = `/api/stream/play?sid=${encodeURIComponent(sid)}&lt=${encodeURIComponent(leaseToken)}`;
    if (useDirectSegmentProxy) {
      const qs = new URLSearchParams({ url: resolved.url });
      const refHeader = resolved.headers?.Referer || resolved.headers?.referer || '';
      if (refHeader) qs.set('referer', refHeader);
      finalStreamUrl = cfWorkerBase
        ? `${cfWorkerBase}/proxy_m3u8?${qs.toString()}`
        : `/api/proxy_m3u8?${qs.toString()}`;
    }

    const inlineResolved = await prepareInlineHlsAndSubtitles(request, env, reqUrl.origin, {
      sid,
      targetUrl: resolved.url,
      headers: resolved.headers,
      subtitleUrl: effectiveSubtitleUrl,
      format: resolved.format,
      skipPlaylist: useDirectSegmentProxy,
    });

    const responseFormat = category === 'music' ? 'audio' : resolved.format;
    return jsonResponse(
      {
        status: 'ready',
        sessionId: sid,
        streamUrl: finalStreamUrl,
        ...(inlineResolved.inlinePlaylist ? { inlinePlaylist: inlineResolved.inlinePlaylist } : {}),
        ...(inlineResolved.inlineSubtitleVtt
          ? { inlineSubtitleVtt: inlineResolved.inlineSubtitleVtt }
          : effectiveSubtitleUrl
          ? {
              subtitleUrl: `/api/stream/sub?sid=${encodeURIComponent(sid)}&lt=${encodeURIComponent(leaseToken)}`,
            }
          : {}),
        directBrowser: inlineResolved.directBrowser,
        disableSessionHeartbeat: inlineResolved.disableSessionHeartbeat,
        format: responseFormat,
        durationSeconds: resolved.durationSeconds ?? null,
        seekSupported: resolved.format !== 'hls' && resolved.format !== 'pdf',
        rangeSupported: resolved.format !== 'hls' && resolved.format !== 'pdf',
        hasSubtitle: Boolean(inlineResolved.inlineSubtitleVtt || effectiveSubtitleUrl),
        pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1000),
        language:
          resolved.language ||
          body.language ||
          (category === 'anime'
            ? dub === 'dub'
              ? 'English (Dub)'
              : 'Japanese (Sub)'
            : 'English'),
        availableLanguages:
          resolved.availableLanguages ||
          (category === 'anime' ? ['Japanese (Sub)', 'English (Dub)'] : ['English']),
      },
      200,
      {},
      [setCookieHeader]
    );
  }

  // 5. POST /api/player/heartbeat
  if (path === '/api/player/heartbeat' && method === 'POST') {
    if (!isAllowedSameOriginPost(request)) {
      return jsonResponse({ error: 'Forbidden.' }, 403);
    }
    const body = await readJsonBody<{ sid?: string }>(request).catch(() => ({ sid: '' }));
    const sid = typeof body.sid === 'string' ? body.sid.trim() : '';
    const check = await validatePlaybackSession(request, env, sid);
    if (!check.ok) return check.response;

    const bearer = extractBearerToken(request, reqUrl);
    if (bearer) {
      const u = await verifyFirebaseIdTokenEdge(env, bearer);
      if (!u) {
        revokedSessionIds.add(sid);
        return jsonResponse(
          { errorCode: 'AUTH_REQUIRED', error: 'Session expired.' },
          401,
          {},
          [formatCookie(request, PLAYBACK_COOKIE_NAME, '/api', '', 0)]
        );
      }
      if (u.uid !== check.cookiePayload.uid) {
        revokedSessionIds.add(sid);
        return jsonResponse(
          { errorCode: 'AUTH_REQUIRED', error: 'Account mismatch.' },
          401,
          {},
          [formatCookie(request, PLAYBACK_COOKIE_NAME, '/api', '', 0)]
        );
      }
    }

    const now = Date.now();
    const updatedCookie: PlaybackCookiePayload = {
      ...check.cookiePayload,
      lastActiveAt: now,
    };
    const remainingMs = Math.max(0, updatedCookie.exp - now);
    const sealedCookie = await sealAesToken(getStreamAesKey(env), 'v1', updatedCookie);
    return jsonResponse(
      { ok: true, pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1000) },
      200,
      {},
      [formatCookie(request, PLAYBACK_COOKIE_NAME, '/api', sealedCookie, Math.floor(remainingMs / 1000))]
    );
  }

  // 6. POST /api/player/revoke
  if (path === '/api/player/revoke' && method === 'POST') {
    if (!isAllowedSameOriginPost(request)) {
      return new Response(null, { status: 403 });
    }
    const body = await readJsonBody<{ sid?: string }>(request).catch(() => ({ sid: '' }));
    const sid = typeof body.sid === 'string' ? body.sid.trim() : '';
    if (sid) revokedSessionIds.add(sid);
    const cookies = parseCookies(request);
    const cookiePayload = await unsealAesToken<PlaybackCookiePayload>(
      getStreamAesKey(env),
      'v1',
      cookies[PLAYBACK_COOKIE_NAME] || ''
    );
    if (cookiePayload?.sid) revokedSessionIds.add(cookiePayload.sid);
    if (revokedSessionIds.size > 10000) {
      const oldest = revokedSessionIds.values().next().value;
      if (oldest) revokedSessionIds.delete(oldest);
    }
    return new Response(null, {
      status: 204,
      headers: {
        'Set-Cookie': formatCookie(request, PLAYBACK_COOKIE_NAME, '/api', '', 0),
      },
    });
  }

  // 7. GET /api/stream/play
  if (path === '/api/stream/play' && (method === 'GET' || method === 'HEAD')) {
    const sid = (reqUrl.searchParams.get('sid') || '').trim();
    const lt = (reqUrl.searchParams.get('lt') || '').trim();
    if (!sid || !lt) {
      return jsonResponse({ error: 'Playback session missing or expired.' }, 403);
    }

    const lease = await unsealAesToken<SealedLeasePayload>(getStreamAesKey(env), 'v1', lt);
    if (!lease || lease.sid !== sid || lease.exp <= Date.now() || !lease.url) {
      return jsonResponse({ error: 'Playback session invalid or expired.' }, 403);
    }

    const sessionCheck = await validatePlaybackSession(request, env, sid);
    if (!sessionCheck.ok) return sessionCheck.response;

    if (
      isBlockedExtractionRequest(request, {
        allowIframeDest: lease.category === 'pdf' || lease.sourceType === 'pdf',
      })
    ) {
      return jsonResponse({ error: 'Direct stream extraction is blocked.' }, 403);
    }

    const secFetchDest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
    if (secFetchDest === 'iframe' && lease.category !== 'pdf' && lease.sourceType !== 'pdf') {
      return jsonResponse({ error: 'Direct frame extraction is blocked.' }, 403);
    }

    const targetUrl = lease.url;
    const baseUpstreamHeaders = lease.headers || {};
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    try {
      validatePublicUrl(targetUrl, false);
      const reqRange = request.headers.get('range') || undefined;
      const reqHdrs = buildUpstreamHeaders(targetUrl, undefined, {
        range: reqRange,
        customHeaders: baseUpstreamHeaders,
      });

      let { response: upstream, finalUrl } = await safeFetchWithRedirects(targetUrl, {
        method: method === 'HEAD' ? 'HEAD' : 'GET',
        headers: reqHdrs,
        signal: controller.signal,
      });

      if ((upstream.status === 403 || upstream.status === 416) && reqRange) {
        await upstream.body?.cancel().catch(() => {});
        const retry = await safeFetchWithRedirects(finalUrl, {
          method: method === 'HEAD' ? 'HEAD' : 'GET',
          headers: buildUpstreamHeaders(finalUrl, undefined, { customHeaders: baseUpstreamHeaders }),
          signal: controller.signal,
        });
        upstream = retry.response;
        finalUrl = retry.finalUrl;
      }

      clearTimeout(timeoutId);

      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {});
        return jsonResponse(
          { error: 'Stream source temporarily unavailable. Please retry playback.' },
          upstream.status === 401 || upstream.status === 403 ? 403 : 502
        );
      }

      const ct = upstream.headers.get('content-type');
      const cd = upstream.headers.get('content-disposition');
      const format = lease.format === 'hls' ? 'hls' : detectFormatFromHints(finalUrl, ct, cd);

      if (format === 'hls' || (ct || '').toLowerCase().includes('mpegurl')) {
        const text = await upstream.text();
        if (!isPlaylistBody(text)) {
          return jsonResponse({ error: 'Stream playlist unavailable. Please try again.' }, 502);
        }
        if (text.length > 2 * 1024 * 1024) {
          return jsonResponse({ error: 'Playlist exceeded maximum size.' }, 413);
        }
        const ua = request.headers.get('user-agent') || '';
        const rewritten = await rewriteHlsPlaylist(env, text, finalUrl, sid, ua, baseUpstreamHeaders);
        const outHeaders = new Headers({
          'Content-Type': 'application/vnd.apple.mpegurl',
        });
        applyStreamSecurityHeaders(outHeaders);
        return new Response(rewritten, { status: 200, headers: outHeaders });
      }

      if (ct && ct.toLowerCase().includes('text/html')) {
        await upstream.body?.cancel().catch(() => {});
        return jsonResponse({ error: 'Media source did not return playable content.' }, 415);
      }

      const contentType = inferInlineContentType(finalUrl, ct, cd, false);
      const contentLength = upstream.headers.get('content-length');
      const contentRange = upstream.headers.get('content-range');
      const upstreamAcceptRanges = (upstream.headers.get('accept-ranges') || '').toLowerCase();
      const supportsRanges = upstream.status === 206 || upstreamAcceptRanges.includes('bytes');

      const outHeaders = new Headers({
        'Content-Type': contentType,
        'Accept-Ranges': supportsRanges ? 'bytes' : 'none',
      });
      applyStreamSecurityHeaders(outHeaders);
      if (contentLength) outHeaders.set('Content-Length', contentLength);
      if (contentRange) outHeaders.set('Content-Range', contentRange);

      return new Response(method === 'HEAD' ? null : upstream.body, {
        status: upstream.status === 206 ? 206 : 200,
        headers: outHeaders,
      });
    } catch {
      clearTimeout(timeoutId);
      return jsonResponse({ error: 'Unable to connect to media stream. Please retry.' }, 502);
    }
  }

  // 8. GET /api/stream/hls-seg
  if (path === '/api/stream/hls-seg' && (method === 'GET' || method === 'HEAD')) {
    if (isBlockedExtractionRequest(request)) {
      return new Response(null, { status: 403 });
    }
    const token = reqUrl.searchParams.get('t') || '';
    const ua = request.headers.get('user-agent') || '';
    const sealed = await unsealAesToken<{
      sid: string;
      url: string;
      uaHash?: string;
      exp?: number;
      headers?: Record<string, string>;
      seqIndex?: number;
    }>(getStreamAesKey(env), 'v1', token);

    if (!sealed?.url || !sealed.sid) {
      return jsonResponse({ error: 'Invalid HLS segment token.' }, 403);
    }
    if (typeof sealed.exp === 'number' && sealed.exp <= Date.now()) {
      return jsonResponse({ error: 'Expired HLS segment token.' }, 410);
    }

    const sessionCheck = await validatePlaybackSession(request, env, sealed.sid);
    if (!sessionCheck.ok) return sessionCheck.response;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    try {
      const segHeaders = buildUpstreamHeaders(sealed.url, undefined, {
        range: request.headers.get('range') || undefined,
        customHeaders: sealed.headers || {},
      });

      let { response: upstream, finalUrl } = await safeFetchWithRedirects(sealed.url, {
        method: method === 'HEAD' ? 'HEAD' : 'GET',
        headers: segHeaders,
        signal: controller.signal,
      });

      if (
        (upstream.status === 429 || upstream.status === 502 || upstream.status === 503) &&
        !controller.signal.aborted
      ) {
        await upstream.body?.cancel().catch(() => {});
        await new Promise((r) => setTimeout(r, 350));
        const retry = await safeFetchWithRedirects(sealed.url, {
          method: method === 'HEAD' ? 'HEAD' : 'GET',
          headers: segHeaders,
          signal: controller.signal,
        });
        upstream = retry.response;
        finalUrl = retry.finalUrl;
      }

      clearTimeout(timeoutId);
      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {});
        const isExpiredStatus =
          upstream.status === 401 ||
          upstream.status === 403 ||
          upstream.status === 404 ||
          upstream.status === 410;
        return jsonResponse(
          { error: isExpiredStatus ? 'EXPIRED_STREAM_SEGMENT' : 'UPSTREAM_SEGMENT_ERROR' },
          upstream.status === 429 ? 429 : isExpiredStatus ? 410 : 502
        );
      }

      const ct = upstream.headers.get('content-type');
      if (detectFormatFromHints(finalUrl, ct) === 'hls') {
        const text = await upstream.text();
        if (!isPlaylistBody(text)) {
          return jsonResponse({ error: 'EXPIRED_STREAM_PLAYLIST' }, 410);
        }
        const outHeaders = new Headers({
          'Content-Type': 'application/vnd.apple.mpegurl',
        });
        applyStreamSecurityHeaders(outHeaders);
        const rewritten = await rewriteHlsPlaylist(
          env,
          text,
          finalUrl,
          sealed.sid,
          ua,
          sealed.headers || {}
        );
        return new Response(rewritten, { status: 200, headers: outHeaders });
      }

      if (ct && ct.toLowerCase().includes('text/html')) {
        await upstream.body?.cancel().catch(() => {});
        return jsonResponse({ error: 'EXPIRED_STREAM_SEGMENT' }, 410);
      }

      const outHeaders = new Headers({
        'Content-Type': inferInlineContentType(finalUrl, ct, null, true),
      });
      applyStreamSecurityHeaders(outHeaders);
      const len = upstream.headers.get('content-length');
      const range = upstream.headers.get('content-range');
      if (len) outHeaders.set('Content-Length', len);
      if (range) outHeaders.set('Content-Range', range);

      return new Response(method === 'HEAD' ? null : upstream.body, {
        status: upstream.status === 206 ? 206 : 200,
        headers: outHeaders,
      });
    } catch {
      clearTimeout(timeoutId);
      return new Response(null, { status: 502 });
    }
  }

  // 9. GET /api/stream/sub
  if (path === '/api/stream/sub' && method === 'GET') {
    if (isBlockedExtractionRequest(request)) {
      return new Response(null, { status: 403 });
    }
    const sid = (reqUrl.searchParams.get('sid') || '').trim();
    const lt = (reqUrl.searchParams.get('lt') || '').trim();
    const lease = lt
      ? await unsealAesToken<SealedLeasePayload>(getStreamAesKey(env), 'v1', lt)
      : null;
    if (!sid || !lease || lease.sid !== sid || lease.exp <= Date.now()) {
      return new Response(null, { status: 403 });
    }
    const sessionCheck = await validatePlaybackSession(request, env, sid);
    if (!sessionCheck.ok) return sessionCheck.response;

    const subUrl = lease.subtitleUrl || '';
    if (!subUrl) return new Response(null, { status: 404 });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    try {
      const { response: upstream, finalUrl } = await safeFetchWithRedirects(subUrl, {
        method: 'GET',
        headers: {
          'User-Agent': BROWSER_UA,
          ...(lease.headers?.Referer ? { Referer: lease.headers.Referer } : {}),
        },
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (!upstream.ok) return new Response(null, { status: 404 });
      const text = await upstream.text();
      const vtt =
        finalUrl.toLowerCase().includes('.srt') || !text.trim().startsWith('WEBVTT')
          ? convertSrtToVtt(text)
          : text;
      const outHeaders = new Headers({ 'Content-Type': 'text/vtt; charset=utf-8' });
      applyStreamSecurityHeaders(outHeaders);
      return new Response(vtt, { status: 200, headers: outHeaders });
    } catch {
      clearTimeout(timeoutId);
      return new Response(null, { status: 502 });
    }
  }

  // 10. GET /api/catalog/stats & /api/catalog/search
  if (path === '/api/catalog/stats' && method === 'GET') {
    if (env.ASSETS) {
      try {
        const assetRes = await env.ASSETS.fetch(new URL('/data/catalog-stats.json', reqUrl.origin).toString());
        if (assetRes.ok) {
          const text = await assetRes.text();
          return new Response(text, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          });
        }
      } catch {}
    }
    return jsonResponse(
      {
        total: 120000,
        counts: { videos: 120000, movie: 80000, tv_show: 20000, anime: 20000, music: 0, course: 0, pdf: 0 },
        catalogUrl: '/data/catalog120000.json',
        mtimeMs: 0,
      },
      200,
      { 'Cache-Control': 'no-store' }
    );
  }

  if (path === '/api/catalog/search' && method === 'GET') {
    return jsonResponse({ items: [], totalIndexed: 0 });
  }

  // 11. GET /api/tmdb/seasons
  if (path === '/api/tmdb/seasons' && method === 'GET') {
    try {
      const tmdbId = Number(reqUrl.searchParams.get('tmdbId')) || 0;
      const category = String(reqUrl.searchParams.get('category') || 'tv_show').trim();
      const mediaType: 'movie' | 'tv' =
        reqUrl.searchParams.get('mediaType') === 'movie' || category === 'movie' ? 'movie' : 'tv';
      const seasonNumber = Math.max(1, Number(reqUrl.searchParams.get('season')) || 1);
      const imdbIdParam = (reqUrl.searchParams.get('imdbId') || '').trim();
      if (!tmdbId) {
        return jsonResponse({ error: 'Valid tmdbId is required.' }, 400);
      }
      const data = await fetchSeasonEpisodesMetadata({
        tmdbId,
        mediaType,
        seasonNumber,
        imdbId: imdbIdParam,
        totalEpisodesHint: null,
        omdbFetchJson: (p) => omdbFetchJson(env, p),
      });
      return jsonResponse(data);
    } catch {
      return jsonResponse({ error: 'Unable to load season and episode list.' }, 502);
    }
  }

  // 12. Admin TMDB, OMDb & Source Sealing Routes
  if (path === '/api/admin/seal-source' && method === 'POST') {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? 'Admin authorization required.' : 'Authentication required.' }, admin ? 403 : 401);
    }
    try {
      const body = await readJsonBody<Record<string, string>>(request);
      const cleanMediaRaw =
        typeof body.mediaUrl === 'string' && body.mediaUrl.trim()
          ? validatePublicUrl(body.mediaUrl).toString()
          : '';
      const cleanMedia = cleanMediaRaw ? unwrapWrapperPlayerUrl(cleanMediaRaw) : '';
      const cleanEmbed =
        typeof body.embedUrl === 'string' && body.embedUrl.trim()
          ? validatePublicUrl(body.embedUrl).toString()
          : '';
      const cleanSub =
        typeof body.subtitleUrl === 'string' && body.subtitleUrl.trim()
          ? validatePublicUrl(body.subtitleUrl).toString()
          : '';
      const cleanUniversal =
        typeof body.universalUrl === 'string' && body.universalUrl.trim()
          ? validatePublicUrl(body.universalUrl).toString()
          : '';

      if (!cleanMedia && !cleanEmbed && !cleanUniversal) {
        return jsonResponse({ streamRef: '', hasSubtitle: Boolean(cleanSub) });
      }
      const payload: SealedSourcePayload = {
        mediaUrl: cleanMedia,
        embedUrl: cleanEmbed,
        subtitleUrl: cleanSub,
        ...(cleanUniversal ? { universalUrl: cleanUniversal } : {}),
        sourceType: typeof body.sourceType === 'string' ? body.sourceType : 'direct',
        iat: Date.now(),
      };
      return jsonResponse({
        streamRef: await sealAesToken(getStreamAesKey(env), 'v1', payload),
        hasSubtitle: Boolean(cleanSub),
      });
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Failed to seal media source.' },
        400
      );
    }
  }

  if (path === '/api/admin/seal-sources-batch' && method === 'POST') {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? 'Admin authorization required.' : 'Authentication required.' }, admin ? 403 : 401);
    }
    try {
      const body = await readJsonBody<{ items?: Array<Record<string, string>> }>(request);
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) return jsonResponse({ results: {} });
      if (items.length > 500) {
        return jsonResponse({ error: 'Maximum 500 items per batch seal request.' }, 400);
      }
      const results: Record<string, { streamRef: string; hasSubtitle: boolean }> = {};
      const now = Date.now();
      const keyPromise = getStreamAesKey(env);
      for (const rawItem of items) {
        const id = typeof rawItem?.id === 'string' ? rawItem.id.trim() : '';
        if (!id) continue;
        const cleanMediaRaw =
          typeof rawItem.mediaUrl === 'string' && rawItem.mediaUrl.trim()
            ? validatePublicUrl(rawItem.mediaUrl).toString()
            : '';
        const cleanMedia = cleanMediaRaw ? unwrapWrapperPlayerUrl(cleanMediaRaw) : '';
        const cleanEmbed =
          typeof rawItem.embedUrl === 'string' && rawItem.embedUrl.trim()
            ? validatePublicUrl(rawItem.embedUrl).toString()
            : '';
        const cleanSub =
          typeof rawItem.subtitleUrl === 'string' && rawItem.subtitleUrl.trim()
            ? validatePublicUrl(rawItem.subtitleUrl).toString()
            : '';
        const cleanUniversal =
          typeof rawItem.universalUrl === 'string' && rawItem.universalUrl.trim()
            ? validatePublicUrl(rawItem.universalUrl).toString()
            : '';
        if (!cleanMedia && !cleanEmbed && !cleanUniversal) {
          results[id] = { streamRef: '', hasSubtitle: Boolean(cleanSub) };
          continue;
        }
        const payload: SealedSourcePayload = {
          mediaUrl: cleanMedia,
          embedUrl: cleanEmbed,
          subtitleUrl: cleanSub,
          ...(cleanUniversal ? { universalUrl: cleanUniversal } : {}),
          sourceType: typeof rawItem.sourceType === 'string' ? rawItem.sourceType : 'direct',
          iat: now,
        };
        results[id] = {
          streamRef: await sealAesToken(keyPromise, 'v1', payload),
          hasSubtitle: Boolean(cleanSub),
        };
      }
      return jsonResponse({ results });
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Failed to batch seal media sources.' },
        400
      );
    }
  }

  if (path === '/api/admin/tmdb-lookup' && method === 'POST') {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? 'Admin authorization required.' : 'Authentication required.' }, admin ? 403 : 401);
    }
    try {
      const body = await readJsonBody<{
        input?: string;
        tmdbId?: number | string;
        category?: MediaCategory | 'auto';
      }>(request);
      const rawInput = String(body.input || body.tmdbId || '').trim();
      const parsed = parseTmdbAdminInput(rawInput);
      const categoryHint = body.category || 'auto';
      if (!parsed.tmdbId) {
        return jsonResponse(
          { error: 'Enter a numeric TMDB ID (e.g. 27205) or full themoviedb.org URL.' },
          400
        );
      }
      const preferredType: 'movie' | 'tv' | '' =
        parsed.mediaTypeHint ||
        (categoryHint === 'tv_show' ? 'tv' : categoryHint === 'movie' ? 'movie' : '');
      const result = await lookupTmdbAutoMagic({
        tmdbId: parsed.tmdbId,
        categoryHint,
        tmdbMediaTypeHint: preferredType,
        catalogEntry: null,
        omdbFetchJson: (p) => omdbFetchJson(env, p),
      });
      if (!result) {
        return jsonResponse(
          { error: `Could not resolve metadata for TMDB ID ${parsed.tmdbId}. Check the ID and category.` },
          404
        );
      }
      return jsonResponse(result);
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : 'TMDB lookup failed.' }, 400);
    }
  }

  if (path === '/api/omdb/search' && method === 'POST') {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? 'Admin authorization required.' : 'Authentication required.' }, admin ? 403 : 401);
    }
    const body = await readJsonBody<{ query?: string; mediaType?: string }>(request).catch(() => ({
      query: '',
      mediaType: '',
    }));
    const q = String(body.query || '').trim();
    if (!q) return jsonResponse({ error: 'Enter a movie or series title to search.' }, 400);
    const params: Record<string, string> = { s: q, page: '1' };
    if (body.mediaType === 'movie' || body.mediaType === 'series') params.type = body.mediaType;
    const { ok, status, data } = await omdbFetchJson(env, params);
    if (!ok) {
      return jsonResponse(
        { error: (data.Error as string) || `OMDb returned HTTP ${status}.` },
        status === 401 ? 401 : 502
      );
    }
    if (data.Response === 'False') return jsonResponse({ results: [] });
    const rawResults = Array.isArray(data.Search)
      ? (data.Search as Array<Record<string, unknown>>)
      : [];
    const items = rawResults
      .filter((r) => r.Title && r.imdbID)
      .slice(0, 10)
      .map((r) => {
        const yMatch = String(r.Year || '').match(/(\d{4})/);
        return {
          imdbId: String(r.imdbID),
          title: String(r.Title),
          releaseYear: yMatch ? Number(yMatch[1]) : null,
          posterUrl: r.Poster && r.Poster !== 'N/A' ? String(r.Poster) : '',
          mediaType: String(r.Type || '').toLowerCase() === 'series' ? 'tv' : 'movie',
        };
      });
    return jsonResponse({ results: items });
  }

  if (path === '/api/omdb/details' && method === 'POST') {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? 'Admin authorization required.' : 'Authentication required.' }, admin ? 403 : 401);
    }
    const body = await readJsonBody<{ imdbId?: string; title?: string; mediaType?: string }>(
      request
    ).catch(() => ({ imdbId: '', title: '', mediaType: '' }));
    const cleanImdb = String(body.imdbId || '').trim();
    const cleanTitle = String(body.title || '').trim();
    if (!cleanImdb && !cleanTitle) {
      return jsonResponse({ error: 'Enter an IMDb ID (e.g. tt1375666) or Title.' }, 400);
    }
    const params: Record<string, string> = { plot: 'full' };
    if (cleanImdb) params.i = cleanImdb;
    else {
      params.t = cleanTitle;
      if (body.mediaType === 'movie' || body.mediaType === 'series') params.type = body.mediaType;
    }
    const { ok, status, data } = await omdbFetchJson(env, params);
    if (!ok) {
      return jsonResponse(
        { error: (data.Error as string) || `OMDb returned HTTP ${status}.` },
        status === 401 ? 401 : 502
      );
    }
    if (data.Response === 'False') {
      return jsonResponse({ error: (data.Error as string) || 'Movie/Show not found on OMDb.' }, 404);
    }
    const rawType = String(data.Type || '').toLowerCase();
    const rawGenres = String(data.Genre || '');
    const rawLang = String(data.Language || '');
    const rawCountry = String(data.Country || '');
    const isAnime =
      rawGenres.toLowerCase().includes('animation') &&
      (rawLang.toLowerCase().includes('japanese') || rawCountry.toLowerCase().includes('japan'));
    const category = isAnime ? 'anime' : rawType === 'series' ? 'tv_show' : 'movie';
    const yMatch = String(data.Year || '').match(/(\d{4})/);
    const rtMatch = String(data.Runtime || '').match(/(\d+)\s*min/i);
    const totalSeasons = Number(data.totalSeasons) || 0;
    const director = String(data.Director || '');
    const writer = String(data.Writer || '');
    const actors = String(data.Actors || '');
    const author =
      director && director !== 'N/A'
        ? director.split(',')[0].trim()
        : writer && writer !== 'N/A'
        ? writer.split(',')[0].trim()
        : actors && actors !== 'N/A'
        ? actors.split(',')[0].trim()
        : '';
    return jsonResponse({
      imdbId: String(data.imdbID || cleanImdb || ''),
      title: String(data.Title || cleanTitle),
      description: data.Plot && data.Plot !== 'N/A' ? String(data.Plot) : '',
      releaseYear: yMatch ? Number(yMatch[1]) : null,
      posterUrl: data.Poster && data.Poster !== 'N/A' ? String(data.Poster) : '',
      durationSeconds: rtMatch ? Number(rtMatch[1]) * 60 : null,
      authorOrCreator: author,
      category,
      genres:
        rawGenres && rawGenres !== 'N/A'
          ? rawGenres.split(',').map((g) => g.trim()).filter(Boolean).slice(0, 8)
          : [],
      seasons:
        totalSeasons > 0
          ? Array.from({ length: totalSeasons }, (_, i) => ({
              seasonNumber: i + 1,
              name: `Season ${i + 1}`,
            }))
          : [],
      totalSeasons,
      imdbRating: data.imdbRating && data.imdbRating !== 'N/A' ? String(data.imdbRating) : '',
      mediaType: rawType === 'series' ? 'tv' : 'movie',
    });
  }

  if (path === '/api/omdb/season' && method === 'POST') {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? 'Admin authorization required.' : 'Authentication required.' }, admin ? 403 : 401);
    }
    const body = await readJsonBody<{ imdbId?: string; seasonNumber?: number | string }>(
      request
    ).catch(() => ({ imdbId: '', seasonNumber: 1 }));
    const cleanImdb = String(body.imdbId || '').trim();
    const sNum = Number(body.seasonNumber) || 1;
    if (!cleanImdb) return jsonResponse({ error: 'Valid IMDb ID is required.' }, 400);
    const { ok, status, data } = await omdbFetchJson(env, { i: cleanImdb, Season: String(sNum) });
    if (!ok) {
      return jsonResponse(
        { error: (data.Error as string) || `OMDb returned HTTP ${status}.` },
        status === 401 ? 401 : 502
      );
    }
    if (data.Response === 'False') {
      return jsonResponse(
        { error: (data.Error as string) || `No episodes found for Season ${sNum}.` },
        404
      );
    }
    const rawEps = Array.isArray(data.Episodes)
      ? (data.Episodes as Array<Record<string, unknown>>)
      : [];
    return jsonResponse({
      episodes: rawEps.map((ep) => ({
        episodeNumber: Number(ep.Episode) || 1,
        seasonNumber: sNum,
        title: String(ep.Title || `Episode ${ep.Episode}`),
        description: `Released: ${ep.Released || 'N/A'} · IMDb Rating: ${ep.imdbRating || 'N/A'}`,
        durationSeconds: null,
        imdbId: ep.imdbID && ep.imdbID !== 'N/A' ? String(ep.imdbID) : undefined,
      })),
    });
  }

  // 13. NVIDIA AI & Jellyfin Proxies
  if (path === '/api/nvidia/chat' && method === 'POST') {
    try {
      const body = await readJsonBody<{
        endpoint?: unknown;
        model?: unknown;
        apiKey?: unknown;
        messages?: unknown;
        temperature?: unknown;
        max_tokens?: unknown;
      }>(request);
      if (typeof body.endpoint !== 'string' || typeof body.model !== 'string' || !Array.isArray(body.messages)) {
        return jsonResponse(
          { error: 'Invalid request payload: endpoint, model, and messages are required.' },
          400
        );
      }
      const parsedEndpoint = validatePublicUrl(body.endpoint, true);
      const clientKey =
        typeof body.apiKey === 'string' && body.apiKey !== 'YOUR_NVIDIA_API_KEY_HERE'
          ? body.apiKey.trim()
          : '';
      const serverKey = envStr(env, 'NVIDIA_API_KEY');
      const effectiveKey = clientKey || serverKey;
      if (!effectiveKey) {
        return jsonResponse({ error: 'NVIDIA API key is not configured.' }, 400);
      }
      const upstream = await fetch(parsedEndpoint.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${effectiveKey}`,
        },
        body: JSON.stringify({
          model: body.model,
          messages: body.messages,
          temperature:
            typeof body.temperature === 'number'
              ? Math.min(Math.max(body.temperature, 0), 1.5)
              : 0.2,
          max_tokens:
            typeof body.max_tokens === 'number'
              ? Math.min(Math.max(body.max_tokens, 64), 2048)
              : 1024,
          stream: false,
        }),
      });
      const responseText = await upstream.text();
      let responseJson: unknown;
      try {
        responseJson = JSON.parse(responseText);
      } catch {
        responseJson = { raw: responseText };
      }
      if (!upstream.ok) {
        return jsonResponse(
          { error: `NVIDIA API returned ${upstream.status}`, details: responseJson },
          upstream.status
        );
      }
      return jsonResponse(responseJson);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Failed to reach NVIDIA AI endpoint.' },
        502
      );
    }
  }

  if (path === '/api/jellyfin/proxy' && method === 'POST') {
    try {
      const body = await readJsonBody<{
        serverUrl?: unknown;
        apiPath?: unknown;
        method?: unknown;
        headers?: Record<string, unknown>;
        body?: unknown;
      }>(request);
      if (typeof body.serverUrl !== 'string' || typeof body.apiPath !== 'string') {
        return jsonResponse({ error: 'serverUrl and apiPath are required.' }, 400);
      }
      if (!body.apiPath.startsWith('/') || body.apiPath.includes('..') || body.apiPath.includes('://')) {
        return jsonResponse({ error: 'Invalid Jellyfin API path.' }, 400);
      }
      const safeMethod = body.method === 'POST' ? 'POST' : 'GET';
      const base = validatePublicUrl(body.serverUrl.replace(/\/+$/, ''), false);
      const targetUrl = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}${body.apiPath}`);
      if (targetUrl.origin !== base.origin) {
        return jsonResponse({ error: 'Origin mismatch detected.' }, 400);
      }
      const forwardHeaders: Record<string, string> = { Accept: 'application/json' };
      const reqHeaders = body.headers || {};
      if (typeof reqHeaders['Content-Type'] === 'string') forwardHeaders['Content-Type'] = reqHeaders['Content-Type'];
      if (typeof reqHeaders['X-Emby-Authorization'] === 'string') {
        forwardHeaders['X-Emby-Authorization'] = reqHeaders['X-Emby-Authorization'];
      }
      if (typeof reqHeaders['X-Emby-Token'] === 'string') forwardHeaders['X-Emby-Token'] = reqHeaders['X-Emby-Token'];

      const upstream = await fetch(targetUrl.toString(), {
        method: safeMethod,
        headers: forwardHeaders,
        body: safeMethod === 'POST' && body.body ? JSON.stringify(body.body) : undefined,
      });
      const text = await upstream.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
      if (!upstream.ok) {
        return jsonResponse(
          { error: `Jellyfin server returned ${upstream.status}`, details: parsed },
          upstream.status
        );
      }
      return jsonResponse(parsed);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Failed to connect to Jellyfin server.' },
        502
      );
    }
  }

  // 14. Default Premium Read Endpoints
  if (path === '/api/premium/tiers' && method === 'GET') {
    return jsonResponse({ tiers: DEFAULT_PREMIUM_TIERS });
  }
  if (path === '/api/premium/settings' && method === 'GET') {
    return jsonResponse(DEFAULT_PREMIUM_SETTINGS);
  }
  if (path === '/api/premium/entitlement' && method === 'GET') {
    const token = extractBearerToken(request, reqUrl);
    const user = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!user) return jsonResponse({ error: 'Authentication required.' }, 401);
    const today = new Date().toISOString().slice(0, 10);
    return jsonResponse({
      entitlement: null,
      dailyUsage: {
        userId: user.uid,
        dateKey: today,
        showsCount: 0,
        movieCount: 0,
        episodeCount: 0,
        viewedMediaIds: [],
        limit: DEFAULT_PREMIUM_SETTINGS.freeTierDailyShowLimit,
        remainingShows: DEFAULT_PREMIUM_SETTINGS.freeTierDailyShowLimit,
      },
      maxProfiles: DEFAULT_PREMIUM_SETTINGS.freeTierMaxProfiles,
      profilesCount: 0,
    });
  }
  if (path === '/api/premium/profiles' && method === 'GET') {
    const token = extractBearerToken(request, reqUrl);
    const user = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!user) return jsonResponse({ error: 'Authentication required.' }, 401);
    return jsonResponse({
      profiles: [],
      maxProfiles: DEFAULT_PREMIUM_SETTINGS.freeTierMaxProfiles,
    });
  }

  return jsonResponse({ error: 'Not found.' }, 404);
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const extraCookies: string[] = [];
  let res = await handleApiRequestInner(context, extraCookies);
  if (extraCookies.length > 0) {
    const headers = new Headers(res.headers);
    for (const c of extraCookies) {
      if (c) headers.append('Set-Cookie', c);
    }
    res = new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
  return applyCors(context.request, res);
}
