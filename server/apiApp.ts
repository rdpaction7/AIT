import child_process from 'child_process';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import type { MediaCategory } from '../src/types.ts';
import {
  createLicenseEnforcementMiddleware,
  registerLicenseGateRoutes,
} from './licenseGate.ts';
import { premiumManager } from './premiumManager.ts';
import {
  extractStreamIdsFromUrl,
  fetchSeasonEpisodesMetadata,
  lookupTmdbAutoMagic,
  parseTmdbAdminInput,
  probeSealedMediaUrl,
  resolveTmdbIdFromImdbOrTitle,
  resolveVumetoStream,
} from './vumetoEngine.ts';
import {
  resolveConsumetAnimeStream,
  resolveConsumetAudio,
  resolveConsumetBookOrPdf,
} from './consumetEngine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const IS_SERVERLESS = Boolean(
  process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NOW_REGION
);

export const ADMIN_EMAILS = new Set([
  'sapnalalwani0000@gmail.com',
  'tanishqlalwani202@gmail.com',
]);

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PLAYBACK_COOKIE_NAME = 'ait_ps';
const PAUSE_EXPIRY_MS = 30 * 60 * 1000; // 30 minutes paused expiry
const HARD_SESSION_MAX_MS = 12 * 60 * 60 * 1000; // 12 hours max session ceiling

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

function isHttpsRequest(req: express.Request): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return Boolean(req.secure || xfProto.includes('https'));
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

function formatPlaybackSetCookie(req: express.Request, value: string, maxAgeSeconds: number): string {
  const parts = [
    `${PLAYBACK_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/api',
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

function loadFirebaseApiKey(): string {
  const envKey = (process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || '').trim();
  if (envKey) return envKey;
  const candidates = [
    path.resolve(ROOT_DIR, 'firebase-applet-config.json'),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const fbRaw = fs.readFileSync(filePath, 'utf8');
        const fbJson = JSON.parse(fbRaw) as { apiKey?: string };
        if (fbJson.apiKey) return fbJson.apiKey;
      }
    } catch {
      // Try next path
    }
  }
  return '';
}

const FIREBASE_API_KEY = loadFirebaseApiKey();

// Signing / encryption key for opaque streamRef tokens (AES-256-GCM)
function loadOrCreateStreamKey(): Buffer {
  const envSecret = process.env.STREAM_SIGNING_SECRET?.trim();
  if (envSecret) {
    return crypto.createHash('sha256').update(envSecret).digest();
  }

  // In serverless environments (e.g., Vercel), cold starts must share a deterministic key
  // so streamRef and playbackTicket tokens verify across separate lambda invocations.
  if (IS_SERVERLESS) {
    const seedMaterial =
      process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
      `ait-serverless-stream-key-2026:${FIREBASE_API_KEY || 'ufmkryifvrcxxggpeogm'}`;
    return crypto.createHash('sha256').update(seedMaterial).digest();
  }

  const keyFile = path.resolve(ROOT_DIR, '.env.stream');
  try {
    const existing = fs.readFileSync(keyFile, 'utf8').trim();
    if (existing.length >= 32) {
      return crypto.createHash('sha256').update(existing).digest();
    }
  } catch {
    // Key file not created yet
  }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(keyFile, `${generated}\n`, { mode: 0o600 });
  } catch {
    const fallbackMaterial = `ait-fallback-stream-key-2026:${FIREBASE_API_KEY || 'ufmkryifvrcxxggpeogm'}`;
    return crypto.createHash('sha256').update(fallbackMaterial).digest();
  }
  return crypto.createHash('sha256').update(generated).digest();
}

const STREAM_KEY: Buffer = loadOrCreateStreamKey();

interface SealedSourcePayload {
  mediaUrl: string;
  embedUrl: string;
  subtitleUrl: string;
  universalUrl?: string;
  sourceType: string;
  iat: number;
}

function sealToken(payload: unknown): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', STREAM_KEY, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function unsealToken<T>(token: string): T | null {
  try {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') return null;
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', STREAM_KEY, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  } catch {
    return null;
  }
}

function computeUaHash(ua: string): string {
  return crypto.createHash('sha256').update(ua.trim().toLowerCase()).digest('hex').slice(0, 24);
}

const BLOCKED_DOWNLOADER_UA_RE =
  /\b(curl|wget|yt-dlp|youtube-dl|aria2|idm|fdm|python-requests|python-urllib|aiohttp|httpx|scrapy|httpie|go-http-client|libwww-perl|axel|jdownloader|streamlink|ffmpeg|vlc|mpv)\b/i;

function isBlockedExtractionRequest(
  req: express.Request,
  opts?: { allowIframeDest?: boolean }
): boolean {
  const ua = String(req.headers['user-agent'] || '').trim();
  if (!ua || BLOCKED_DOWNLOADER_UA_RE.test(ua)) {
    return true;
  }
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') {
    return true;
  }
  const secFetchDest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
  if (secFetchDest === 'document') {
    return true;
  }
  const secFetchMode = String(req.headers['sec-fetch-mode'] || '').toLowerCase();
  if (secFetchMode === 'navigate' && !(opts?.allowIframeDest && secFetchDest === 'iframe')) {
    return true;
  }
  return false;
}

function applyStreamSecurityHeaders(res: express.Response): void {
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, noarchive, nosnippet');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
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

export function validatePublicUrl(rawUrl: string, requireHttps = false): URL {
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

export function unwrapWrapperPlayerUrl(rawUrl: string, depth = 0): string {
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
          const normalized = val.replace(/-/g, '+').replace(/_/g, '/');
          const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
          const decoded = Buffer.from(padded, 'base64').toString('utf8').trim();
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
        } catch {
          // Ignore invalid/blocked candidate URLs
        }
      }
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

export function resolveUpstreamReferer(_targetUrl: string, fallbackRef?: string): string {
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

export function buildUpstreamHeaders(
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
    const ref = extra?.referer || resolveUpstreamReferer(targetUrl, fallbackRef);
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

async function verifyAdminFirebaseToken(idToken: string): Promise<{ uid: string; email: string }> {
  if (!FIREBASE_API_KEY) {
    throw new Error('Firebase configuration missing on server.');
  }
  const resp = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    }
  );
  if (!resp.ok) {
    throw new Error('Invalid authentication token.');
  }
  const data = (await resp.json().catch(() => ({}))) as {
    users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
  };
  const user = data.users?.[0];
  const emailLower = (user?.email || '').toLowerCase();
  if (!user || !user.emailVerified || !emailLower || !ADMIN_EMAILS.has(emailLower) || !user.localId) {
    throw new Error('Admin authorization required.');
  }
  return { uid: user.localId, email: user.email! };
}

async function verifyFirebaseUserToken(
  idToken: string
): Promise<{ uid: string; email: string; isAdmin: boolean }> {
  if (!FIREBASE_API_KEY) {
    throw new Error('Firebase configuration missing on server.');
  }
  const resp = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    }
  );
  if (!resp.ok) {
    throw new Error('Invalid authentication token.');
  }
  const data = (await resp.json().catch(() => ({}))) as {
    users?: Array<{
      localId?: string;
      email?: string;
      emailVerified?: boolean;
      providerUserInfo?: Array<{ providerId?: string }>;
    }>;
  };
  const user = data.users?.[0];
  if (!user || !user.localId) {
    throw new Error('User not found.');
  }
  const email = user.email || '';
  const emailLower = email.toLowerCase();
  const isListedAdminEmail = Boolean(emailLower && ADMIN_EMAILS.has(emailLower));

  // Enforce non-admin email sign-in disablement server-side too
  let signInProvider = '';
  try {
    const tokenParts = idToken.split('.');
    if (tokenParts.length === 3) {
      const payload = JSON.parse(Buffer.from(tokenParts[1], 'base64url').toString('utf8')) as {
        firebase?: { sign_in_provider?: string };
      };
      signInProvider = String(payload.firebase?.sign_in_provider || '').toLowerCase();
    }
  } catch {
    signInProvider = '';
  }

  if (!isListedAdminEmail && signInProvider && signInProvider !== 'google.com') {
    throw new Error('Email sign-in is disabled for non-admin accounts.');
  }

  const isAdmin = Boolean(user.emailVerified && isListedAdminEmail);
  return { uid: user.localId, email, isAdmin };
}

function extractBearerToken(req: express.Request): string {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  if (typeof req.query.token === 'string') return req.query.token.trim();
  return '';
}

export async function safeFetchWithRedirects(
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
      if (!location) {
        return { response: res, finalUrl: currentUrl };
      }
      await res.body?.cancel().catch(() => {});
      const resolved = new URL(location, currentUrl).toString();
      currentUrl = validatePublicUrl(resolved, false).toString();
      continue;
    }
    return { response: res, finalUrl: currentUrl };
  }
  throw new Error('Too many redirects from external media source.');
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

const TRANSCODE_CACHE_DIR = path.resolve('/tmp', 'ait_transcode_cache');
try {
  if (!fs.existsSync(TRANSCODE_CACHE_DIR)) {
    fs.mkdirSync(TRANSCODE_CACHE_DIR, { recursive: true });
  }
} catch {}

const inFlightTranscodes = new Map<string, Promise<{ filePath?: string; fallbackOriginal?: boolean }>>();
const sessionSegmentSequences = new Map<string, string[]>();

function pruneTranscodeCacheIfNeeded() {
  try {
    if (!fs.existsSync(TRANSCODE_CACHE_DIR)) return;
    const files = fs.readdirSync(TRANSCODE_CACHE_DIR);
    if (files.length <= 500) return;
    const fileStats = files.map((f) => {
      const full = path.join(TRANSCODE_CACHE_DIR, f);
      try {
        const s = fs.statSync(full);
        return { name: f, path: full, mtime: s.mtimeMs, size: s.size };
      } catch {
        return { name: f, path: full, mtime: 0, size: 0 };
      }
    });
    fileStats.sort((a, b) => a.mtime - b.mtime);
    const toRemove = fileStats.slice(0, 150);
    for (const f of toRemove) {
      try {
        fs.unlinkSync(f.path);
      } catch {}
    }
  } catch {}
}

async function getOrTranscodeSegment(
  url: string,
  headers: Record<string, string> = {},
  quality: '1080p' | '720p' | '480p'
): Promise<{ filePath?: string; fallbackOriginal?: boolean }> {
  const urlHash = crypto.createHash('md5').update(url).digest('hex');
  const cacheKey = `${urlHash}_${quality}`;
  const cachedPath = path.join(TRANSCODE_CACHE_DIR, `${cacheKey}.ts`);

  if (fs.existsSync(cachedPath)) {
    try {
      const stat = fs.statSync(cachedPath);
      if (stat.size > 1024) {
        return { filePath: cachedPath };
      }
    } catch {}
  }

  const existingInFlight = inFlightTranscodes.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const transcodePromise = (async () => {
    const tempIn = path.join(TRANSCODE_CACHE_DIR, `in_${cacheKey}_${Date.now()}.ts`);
    const tempOut = path.join(TRANSCODE_CACHE_DIR, `out_${cacheKey}_${Date.now()}.ts`);

    try {
      const upstream = await safeFetchWithRedirects(url, {
        method: 'GET',
        headers: {
          'User-Agent': BROWSER_UA,
          Referer: 'https://vumeto.xyz/',
          Origin: 'https://vumeto.xyz',
          ...headers,
        },
      });

      if (!upstream.response.ok && upstream.response.status !== 206) {
        await upstream.response.body?.cancel().catch(() => {});
        return { fallbackOriginal: true };
      }

      const buf = Buffer.from(await upstream.response.arrayBuffer());
      if (buf.length < 512) {
        return { fallbackOriginal: true };
      }

      fs.writeFileSync(tempIn, buf);

      // Scaling filter guarantees even width and height for H.264
      let scaleFilter = 'scale=w=1280:h=-2:flags=fast_bilinear,pad=ceil(iw/2)*2:ceil(ih/2)*2';
      let crf = '26';
      if (quality === '1080p') {
        scaleFilter = 'scale=w=1920:h=-2:flags=fast_bilinear,pad=ceil(iw/2)*2:ceil(ih/2)*2';
        crf = '24';
      } else if (quality === '480p') {
        scaleFilter = 'scale=w=854:h=-2:flags=fast_bilinear,pad=ceil(iw/2)*2:ceil(ih/2)*2';
        crf = '28';
      }

      await new Promise<void>((resolve, reject) => {
        child_process.execFile(
          'ffmpeg',
          [
            '-y',
            '-threads',
            '0',
            '-i',
            tempIn,
            '-vf',
            scaleFilter,
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-tune',
            'zerolatency',
            '-crf',
            crf,
            '-c:a',
            'copy',
            '-sn',
            '-f',
            'mpegts',
            tempOut,
          ],
          { timeout: 18000 },
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });

      if (fs.existsSync(tempOut) && fs.statSync(tempOut).size > 1024) {
        fs.renameSync(tempOut, cachedPath);
        pruneTranscodeCacheIfNeeded();
        return { filePath: cachedPath };
      }
      return { fallbackOriginal: true };
    } catch {
      return { fallbackOriginal: true };
    } finally {
      inFlightTranscodes.delete(cacheKey);
      try {
        if (fs.existsSync(tempIn)) fs.unlinkSync(tempIn);
      } catch {}
      try {
        if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
      } catch {}
    }
  })();

  inFlightTranscodes.set(cacheKey, transcodePromise);
  return transcodePromise;
}

function rewriteHlsPlaylist(
  playlistText: string,
  baseUrl: string,
  sid: string,
  ua = '',
  upstreamHeaders: Record<string, string> = {},
  degradeQuality?: '1080p' | '720p' | '480p',
  originPrefix = ''
): string {
  const lines = playlistText.split(/\r?\n/);
  const uaHash = computeUaHash(ua);
  const exp = Date.now() + HARD_SESSION_MAX_MS;

  const isMaster = lines.some((l) => l.trim().startsWith('#EXT-X-STREAM-INF'));

  if (isMaster) {
    const variants: Array<{ infLine: string; uriLine: string; bandwidth: number; width: number; height: number }> = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        let uri = '';
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j].trim();
          if (next && !next.startsWith('#')) {
            uri = next;
            break;
          }
        }
        const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
        const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
        const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;
        const width = resMatch ? Number(resMatch[1]) : 0;
        const height = resMatch ? Number(resMatch[2]) : 0;
        variants.push({ infLine: line, uriLine: uri, bandwidth, width, height });
      }
    }

    const hasUltraOr4k = variants.some((v) => v.width >= 2500 || v.height >= 1400 || v.bandwidth >= 14000000);
    const hasOnly4kOrFew = variants.length <= 2 && (hasUltraOr4k || variants.some((v) => v.bandwidth >= 8000000));

    if (hasUltraOr4k || hasOnly4kOrFew) {
      const primaryVariant = variants.reduce(
        (max, cur) => (cur.bandwidth > max.bandwidth ? cur : max),
        variants[0]
      );
      if (primaryVariant && primaryVariant.uriLine) {
        const absPrimaryUrl = new URL(primaryVariant.uriLine, baseUrl).toString();

        const makeVariantToken = (q?: '1080p' | '720p' | '480p') => {
          const segToken = sealToken({
            sid,
            url: absPrimaryUrl,
            uaHash,
            exp,
            iat: Date.now(),
            headers: upstreamHeaders,
            degradeQuality: q,
          });
          return `/api/stream/hls-seg?t=${encodeURIComponent(segToken)}`;
        };

        const outLines: string[] = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-INDEPENDENT-SEGMENTS'];

        // 480p Data Saver
        outLines.push(
          '#EXT-X-STREAM-INF:BANDWIDTH=750000,AVERAGE-BANDWIDTH=650000,RESOLUTION=854x480,FRAME-RATE=24.000,NAME="480p (Data Saver)"'
        );
        outLines.push(makeVariantToken('480p'));

        // 720p Fast HD
        outLines.push(
          '#EXT-X-STREAM-INF:BANDWIDTH=1800000,AVERAGE-BANDWIDTH=1600000,RESOLUTION=1280x720,FRAME-RATE=24.000,NAME="720p (Fast)"'
        );
        outLines.push(makeVariantToken('720p'));

        // 1080p Fast Full HD
        outLines.push(
          '#EXT-X-STREAM-INF:BANDWIDTH=4200000,AVERAGE-BANDWIDTH=3800000,RESOLUTION=1920x1080,FRAME-RATE=24.000,NAME="1080p (Fast)"'
        );
        outLines.push(makeVariantToken('1080p'));

        // Original 4K (2160p)
        const originalBw = Math.max(21000000, primaryVariant.bandwidth || 21000000);
        const originalRes =
          primaryVariant.width && primaryVariant.height
            ? `${primaryVariant.width}x${primaryVariant.height}`
            : '3840x2160';
        outLines.push(
          `#EXT-X-STREAM-INF:BANDWIDTH=${originalBw},AVERAGE-BANDWIDTH=${Math.floor(
            originalBw * 0.9
          )},RESOLUTION=${originalRes},FRAME-RATE=24.000,NAME="4K (2160p)"`
        );
        outLines.push(makeVariantToken(undefined));

        return outLines.join('\n');
      }
    }
  }

  const segmentUrls: string[] = [];
  let segIndex = 0;

  const rewritten = lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uriVal: string) => {
          try {
            const abs = new URL(uriVal, baseUrl).toString();
            validatePublicUrl(abs, false);
            const segToken = sealToken({
              sid,
              url: abs,
              uaHash,
              exp,
              iat: Date.now(),
              headers: upstreamHeaders,
              degradeQuality,
              seqIndex: segIndex,
            });
            return `URI="${originPrefix}/api/stream/hls-seg?t=${encodeURIComponent(segToken)}"`;
          } catch {
            return `URI=""`;
          }
        });
      }
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        validatePublicUrl(abs, false);
        const currentIdx = segIndex++;
        segmentUrls.push(abs);
        const segToken = sealToken({
          sid,
          url: abs,
          uaHash,
          exp,
          iat: Date.now(),
          headers: upstreamHeaders,
          degradeQuality,
          seqIndex: currentIdx,
        });
        return `${originPrefix}/api/stream/hls-seg?t=${encodeURIComponent(segToken)}`;
      } catch {
        return line;
      }
    })
    .join('\n');

  if (degradeQuality && segmentUrls.length > 0) {
    sessionSegmentSequences.set(`${sid}_${degradeQuality}`, segmentUrls);
    if (sessionSegmentSequences.size > 100) {
      const firstKey = sessionSegmentSequences.keys().next().value;
      if (firstKey) sessionSegmentSequences.delete(firstKey);
    }
  }

  return rewritten;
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

async function checkDirectBrowserCorsNode(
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

async function prepareInlineHlsAndSubtitlesNode(
  req: express.Request,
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
  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
  const proto = req.protocol || 'http';
  const host = req.get('host') || 'localhost:3000';
  const reqOrigin = `${proto}://${host}`;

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
        const varCors = await checkDirectBrowserCorsNode(firstVariantUrl, reqOrigin, false);
        if (varCors.ok && varCors.responseText && isPlaylistBody(varCors.responseText)) {
          const vLines = varCors.responseText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const firstSegRef = vLines.find((l) => !l.startsWith('#'));
          if (firstSegRef) {
            const firstSegUrl = validatePublicUrl(
              new URL(firstSegRef, varCors.finalUrl).toString(),
              false
            ).toString();
            const segCors = await checkDirectBrowserCorsNode(firstSegUrl, reqOrigin, true);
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
        const segCors = await checkDirectBrowserCorsNode(firstSegUrl, reqOrigin, true);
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
      const rewritten = rewriteHlsPlaylist(
        chosenText,
        chosenBase,
        sid,
        ua,
        headers,
        undefined,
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

function buildProxyM3u8Link(proxyPath: string, targetUrl: string, referer: string): string {
  const qs = new URLSearchParams({ url: targetUrl });
  if (referer) qs.set('referer', referer);
  return `${proxyPath}?${qs.toString()}`;
}

function rewriteDirectSegmentM3u8(
  playlistText: string,
  baseUrl: string,
  proxyPath: string,
  referer = ''
): string {
  const lines = playlistText.split(/\r?\n/);
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uriVal: string) => {
          try {
            const abs = new URL(uriVal, baseUrl).toString();
            const parsed = validatePublicUrl(abs, false);
            if (parsed.pathname.toLowerCase().endsWith('.m3u8')) {
              return `URI="${buildProxyM3u8Link(proxyPath, abs, referer)}"`;
            }
            return `URI="${abs}"`;
          } catch {
            return `URI=""`;
          }
        });
      }

      try {
        const abs = new URL(trimmed, baseUrl).toString();
        const parsed = validatePublicUrl(abs, false);
        if (parsed.pathname.toLowerCase().endsWith('.m3u8')) {
          return buildProxyM3u8Link(proxyPath, abs, referer);
        }
        return abs;
      } catch {
        return line;
      }
    })
    .join('\n');
}

function convertSrtToVtt(srtText: string): string {
  const normalized = srtText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const converted = normalized.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${converted}`;
}

export function createApiApp(): express.Application {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.text({ type: 'text/plain', limit: '64kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'luffi-media-platform',
      runtime: IS_SERVERLESS ? 'serverless' : 'server',
    });
  });

  // --- Mandatory Luffi License Gate Routes & Backend Data Protection ---
  registerLicenseGateRoutes(app);
  app.use(createLicenseEnforcementMiddleware());

  // --- GET /proxy_m3u8 & /api/proxy_m3u8: Low-Request M3U8 Proxy (1-2 requests/episode; direct CDN .ts/.m4s segments) ---
  const handleProxyM3u8 = async (req: express.Request, res: express.Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'Missing required "url" query parameter.' });
      return;
    }

    let safeTarget: URL;
    try {
      safeTarget = validatePublicUrl(rawUrl, false);
    } catch {
      res.status(400).json({ error: 'Invalid or restricted upstream playlist URL.' });
      return;
    }

    let safeReferer = '';
    const rawReferer =
      typeof req.query.referer === 'string' ? req.query.referer.replace(/[\r\n]+/g, '').trim() : '';
    if (rawReferer) {
      try {
        safeReferer = validatePublicUrl(rawReferer, false).toString();
      } catch {
        safeReferer = '';
      }
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const headers: Record<string, string> = {
        'User-Agent': BROWSER_UA,
        Accept: 'application/vnd.apple.mpegurl, application/x-mpegurl, text/plain, */*',
      };
      if (safeReferer) {
        headers.Referer = safeReferer;
        try {
          headers.Origin = new URL(safeReferer).origin;
        } catch {}
      }

      const { response: upstream, finalUrl } = await safeFetchWithRedirects(safeTarget.toString(), {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {});
        res.status(upstream.status === 403 ? 403 : 502).json({
          error: `Upstream playlist returned status ${upstream.status}.`,
        });
        return;
      }

      const text = await upstream.text();
      if (!isPlaylistBody(text)) {
        res.status(502).json({ error: 'Upstream response is not a valid M3U8 playlist.' });
        return;
      }
      if (text.length > 2 * 1024 * 1024) {
        res.status(413).json({ error: 'Playlist exceeded maximum size.' });
        return;
      }

      const proxyPath = req.path.startsWith('/api/') ? '/api/proxy_m3u8' : '/proxy_m3u8';
      const rewritten = rewriteDirectSegmentM3u8(text, finalUrl, proxyPath, safeReferer);

      res.status(200);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'public, max-age=120');
      res.send(rewritten);
    } catch {
      clearTimeout(timeoutId);
      if (!res.headersSent) {
        res.status(502).json({ error: 'Unable to fetch upstream M3U8 playlist.' });
      }
    }
  };

  app.options(['/proxy_m3u8', '/api/proxy_m3u8'], handleProxyM3u8);
  app.get(['/proxy_m3u8', '/api/proxy_m3u8'], handleProxyM3u8);

  // --- Admin-only Source Sealing Endpoint (Hides Real Provider URLs from Users) ---
  app.post('/api/admin/seal-source', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      const {
        mediaUrl = '',
        embedUrl = '',
        subtitleUrl = '',
        universalUrl = '',
        sourceType = 'direct',
      } = (req.body ?? {}) as Record<string, string>;

      const cleanMediaRaw =
        typeof mediaUrl === 'string' && mediaUrl.trim() ? validatePublicUrl(mediaUrl).toString() : '';
      const cleanMedia = cleanMediaRaw ? unwrapWrapperPlayerUrl(cleanMediaRaw) : '';
      const cleanEmbed =
        typeof embedUrl === 'string' && embedUrl.trim() ? validatePublicUrl(embedUrl).toString() : '';
      const cleanSub =
        typeof subtitleUrl === 'string' && subtitleUrl.trim()
          ? validatePublicUrl(subtitleUrl).toString()
          : '';
      const cleanUniversal =
        typeof universalUrl === 'string' && universalUrl.trim()
          ? validatePublicUrl(universalUrl).toString()
          : '';

      if (!cleanMedia && !cleanEmbed && !cleanUniversal) {
        res.json({ streamRef: '', hasSubtitle: Boolean(cleanSub) });
        return;
      }

      const payload: SealedSourcePayload = {
        mediaUrl: cleanMedia,
        embedUrl: cleanEmbed,
        subtitleUrl: cleanSub,
        ...(cleanUniversal ? { universalUrl: cleanUniversal } : {}),
        sourceType: typeof sourceType === 'string' ? sourceType : 'direct',
        iat: Date.now(),
      };

      res.json({
        streamRef: sealToken(payload),
        hasSubtitle: Boolean(cleanSub),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to seal media source.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.post('/api/admin/seal-sources-batch', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      if (items.length === 0) {
        res.json({ results: {} });
        return;
      }
      if (items.length > 500) {
        res.status(400).json({ error: 'Maximum 500 items per batch seal request.' });
        return;
      }

      const results: Record<string, { streamRef: string; hasSubtitle: boolean }> = {};
      const now = Date.now();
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
          streamRef: sealToken(payload),
          hasSubtitle: Boolean(cleanSub),
        };
      }

      res.json({ results });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to batch seal media sources.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  // ==========================================
  // --- Luffi Premium & Rewarded Ad Endpoints ---
  // ==========================================

  app.get('/api/premium/tiers', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      let isAdmin = false;
      if (token) {
        try {
          const user = await verifyFirebaseUserToken(token);
          isAdmin = user.isAdmin;
        } catch {}
      }
      const includeDisabled = req.query.all === 'true' && isAdmin;
      const tiers = premiumManager.getTiers(includeDisabled);
      res.json({ tiers });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to retrieve tiers.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/premium/settings', (_req, res) => {
    res.json(premiumManager.getSettings());
  });

  app.get('/api/premium/entitlement', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const user = await verifyFirebaseUserToken(token);
      const entitlement = premiumManager.getUserEntitlement(user.uid);
      const { usage, limit, remaining } = premiumManager.getUserDailyUsage(user.uid);
      const maxProfiles = premiumManager.getMaxProfilesForUser(user.uid);
      const profiles = premiumManager.getUserProfiles(user.uid);

      res.json({
        entitlement,
        dailyUsage: {
          ...usage,
          limit,
          remainingShows: remaining,
        },
        maxProfiles,
        profilesCount: profiles.length,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to retrieve entitlement.';
      res.status(401).json({ error: msg });
    }
  });

  app.post('/api/premium/ad/initiate', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const user = await verifyFirebaseUserToken(token);
      const { tierId } = req.body ?? {};
      if (typeof tierId !== 'string' || !tierId.trim()) {
        res.status(400).json({ error: 'tierId is required.' });
        return;
      }

      const session = premiumManager.createAdSession(user.uid, tierId.trim());
      res.json(session);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to initiate ad session.';
      const statusCode = msg.includes('offline') ? 503 : 400;
      res.status(statusCode).json({ error: msg });
    }
  });

  app.post('/api/premium/ad/verify', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const user = await verifyFirebaseUserToken(token);
      const { sessionToken, elapsedSeconds = 0 } = req.body ?? {};
      if (typeof sessionToken !== 'string' || !sessionToken.trim()) {
        res.status(400).json({ error: 'sessionToken is required.' });
        return;
      }

      const result = premiumManager.verifyAdSession(
        user.uid,
        sessionToken.trim(),
        Number(elapsedSeconds) || 0
      );

      if (!result.success) {
        res.status(400).json(result);
        return;
      }

      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Ad verification failed.';
      res.status(400).json({ error: msg });
    }
  });

  app.get('/api/premium/profiles', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const user = await verifyFirebaseUserToken(token);
      const profiles = premiumManager.getUserProfiles(user.uid);
      const maxProfiles = premiumManager.getMaxProfilesForUser(user.uid);
      res.json({ profiles, maxProfiles });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to get profiles.';
      res.status(401).json({ error: msg });
    }
  });

  app.post('/api/premium/profiles', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const user = await verifyFirebaseUserToken(token);
      const { name, avatar, isKids } = req.body ?? {};
      if (typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'Profile name is required.' });
        return;
      }

      const result = premiumManager.addUserProfile(user.uid, {
        name: name.trim(),
        avatar: typeof avatar === 'string' ? avatar.trim() : undefined,
        isKids: Boolean(isKids),
      });

      if (!result.success) {
        res.status(403).json({ error: result.error });
        return;
      }

      res.status(201).json(result.profile);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to add profile.';
      res.status(400).json({ error: msg });
    }
  });

  app.delete('/api/premium/profiles/:profileId', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const user = await verifyFirebaseUserToken(token);
      const result = premiumManager.deleteUserProfile(user.uid, req.params.profileId);
      if (!result.success) {
        res.status(400).json({ error: result.error });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete profile.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/premium/admin/tiers', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(token);
      const saved = premiumManager.saveTier(req.body);
      res.status(201).json(saved);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create tier.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.put('/api/premium/admin/tiers/:tierId', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(token);
      const saved = premiumManager.saveTier({ ...req.body, id: req.params.tierId });
      res.json(saved);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update tier.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.delete('/api/premium/admin/tiers/:tierId', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(token);
      const deleted = premiumManager.deleteTier(req.params.tierId);
      if (!deleted) {
        res.status(404).json({ error: 'Tier not found.' });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete tier.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.put('/api/premium/admin/settings', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(token);
      const updated = premiumManager.updateSettings(req.body);
      res.json(updated);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update settings.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.post('/api/premium/admin/grant', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(token);
      const { userId, tierId, durationHours } = req.body ?? {};
      if (!userId || !tierId) {
        res.status(400).json({ error: 'userId and tierId are required.' });
        return;
      }
      const granted = premiumManager.grantUserEntitlement(userId, tierId, 'admin', durationHours);
      res.json(granted);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to grant entitlement.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.post('/api/premium/admin/revoke', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(token);
      const { userId } = req.body ?? {};
      if (!userId) {
        res.status(400).json({ error: 'userId is required.' });
        return;
      }
      const revoked = premiumManager.revokeUserEntitlement(userId);
      res.json({ success: revoked });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to revoke entitlement.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.get('/api/premium/admin/stats', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(token);
      res.json(premiumManager.getAdminStats());
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to get stats.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.get('/api/premium/admin/users', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(token);
      res.json({ entitlements: premiumManager.getAllEntitlements() });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to get users.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  // --- Dynamic Multi-Category Catalog Index (Movies, TV Series, Anime, etc.) ---
  function resolveCatalogJsonPath(): string {
    const dirs = [
      path.resolve(ROOT_DIR, 'public', 'data'),
      path.resolve(process.cwd(), 'public', 'data'),
      path.resolve(ROOT_DIR, 'dist', 'data'),
      path.resolve(process.cwd(), 'dist', 'data'),
    ];
    let bestDynamicPath = '';
    let bestDynamicCount = -1;
    let bestIsUncompressed = false;
    for (const dir of dirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        const files = fs.readdirSync(dir);
        for (const f of files) {
          const m = /^catalog(\d+)\.json(\.gz)?$/i.exec(f);
          if (!m) continue;
          const num = parseInt(m[1], 10) || 0;
          const isRaw = !m[2];
          const full = path.join(dir, f);
          if (num > bestDynamicCount || (num === bestDynamicCount && isRaw && !bestIsUncompressed)) {
            bestDynamicCount = num;
            bestDynamicPath = full;
            bestIsUncompressed = isRaw;
          }
        }
      } catch {
        // ignore unreadable dir
      }
    }
    if (bestDynamicPath) return bestDynamicPath;

    const candidates = [
      path.resolve(ROOT_DIR, 'public', 'data', 'catalog120000.json'),
      path.resolve(ROOT_DIR, 'public', 'data', 'catalog120000.json.gz'),
      path.resolve(process.cwd(), 'public', 'data', 'catalog120000.json'),
      path.resolve(process.cwd(), 'public', 'data', 'catalog120000.json.gz'),
      path.resolve(ROOT_DIR, 'dist', 'data', 'catalog120000.json'),
      path.resolve(ROOT_DIR, 'dist', 'data', 'catalog120000.json.gz'),
      path.resolve(ROOT_DIR, 'src', 'data', 'popularCatalog5000.json'),
      path.resolve(process.cwd(), 'src', 'data', 'popularCatalog5000.json'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return candidates[0];
  }

  let currentCatalogJsonPath = resolveCatalogJsonPath();
  let lastLoadedCatalogMtimeMs = 0;
  let lastCatalogMtimeCheckMs = 0;

  interface CatalogSearchCard {
    id: string;
    title: string;
    description: string;
    category: MediaCategory;
    genres: string[];
    releaseYear: number | null;
    thumbnailUrl: string;
    sourceType: 'direct';
    streamRef: string;
    hasSubtitle: boolean;
    durationSeconds: number | null;
    authorOrCreator: string;
    featured: boolean;
    viewCount: number;
    imdbId: string | null;
    tmdbId: number | null;
    tmdbMediaType: 'movie' | 'tv';
    anilistId: number | null;
    malId: number | null;
    totalEpisodes: number | null;
    createdBy: string;
  }

  let catalogSearchIndex: CatalogSearchCard[] = [];
  let catalogCategoryCounts: Record<MediaCategory | 'videos', number> = {
    videos: 0,
    movie: 0,
    tv_show: 0,
    anime: 0,
    music: 0,
    course: 0,
    pdf: 0,
  };
  const catalogById = new Map<string, CatalogSearchCard>();
  const catalogByTmdb = new Map<string, CatalogSearchCard>();

  function readCatalogListFromPath(filePath: string): Array<Record<string, unknown>> {
    const rawBuf = fs.readFileSync(filePath);
    const jsonText = filePath.toLowerCase().endsWith('.gz')
      ? zlib.gunzipSync(rawBuf).toString('utf8')
      : rawBuf.toString('utf8');
    const parsed = JSON.parse(jsonText);
    return Array.isArray(parsed) ? parsed : [];
  }

  function refreshCatalogIndexFromDisk(force = false) {
    const now = Date.now();
    if (!force && now - lastCatalogMtimeCheckMs < 30000) return;
    lastCatalogMtimeCheckMs = now;
    try {
      const resolved = resolveCatalogJsonPath();
      if (resolved !== currentCatalogJsonPath) {
        currentCatalogJsonPath = resolved;
        lastLoadedCatalogMtimeMs = 0;
      }
      const stat = fs.statSync(currentCatalogJsonPath);
      if (!force && stat.mtimeMs <= lastLoadedCatalogMtimeMs) return;
      const list = readCatalogListFromPath(currentCatalogJsonPath) as Array<{
        id?: string;
        tmdbId?: number;
        tmdbMediaType?: 'movie' | 'tv';
        anilistId?: number;
        malId?: number;
        imdbId?: string;
        title?: string;
        description?: string;
        releaseYear?: number;
        posterUrl?: string;
        durationSeconds?: number;
        authorOrCreator?: string;
        genres?: string[];
        category?: MediaCategory;
        totalEpisodes?: number;
      }>;
      if (Array.isArray(list)) {
        const nextIndex: CatalogSearchCard[] = [];
        const nextById = new Map<string, CatalogSearchCard>();
        const nextByTmdb = new Map<string, CatalogSearchCard>();
        const nextCounts: Record<MediaCategory | 'videos', number> = {
          videos: 0,
          movie: 0,
          tv_show: 0,
          anime: 0,
          music: 0,
          course: 0,
          pdf: 0,
        };
        for (const item of list) {
          const cat: MediaCategory =
            item?.category === 'tv_show' ||
            item?.category === 'anime' ||
            item?.category === 'music' ||
            item?.category === 'course' ||
            item?.category === 'pdf'
              ? item.category
              : 'movie';
          const mType: 'movie' | 'tv' =
            item?.tmdbMediaType === 'tv' || cat === 'tv_show' ? 'tv' : 'movie';
          const tmdbNum = Number(item?.tmdbId) || 0;
          const itemId = String(
            item?.id ||
              (cat === 'tv_show'
                ? `u_tv_${tmdbNum}`
                : cat === 'anime'
                ? `u_an_${mType}_${tmdbNum}`
                : `u_${tmdbNum}`)
          ).trim();
          if (!itemId || !item?.title) continue;
          const card: CatalogSearchCard = {
            id: itemId,
            title: String(item.title),
            description: String(item.description || ''),
            category: cat,
            genres: Array.isArray(item.genres) ? item.genres.map(String) : [],
            releaseYear: typeof item.releaseYear === 'number' ? item.releaseYear : null,
            thumbnailUrl: String(item.posterUrl || ''),
            sourceType: 'direct',
            streamRef: '',
            hasSubtitle: false,
            durationSeconds: typeof item.durationSeconds === 'number' ? item.durationSeconds : null,
            authorOrCreator: String(item.authorOrCreator || ''),
            featured: false,
            viewCount: 0,
            imdbId: item.imdbId ? String(item.imdbId) : null,
            tmdbId: tmdbNum || null,
            tmdbMediaType: mType,
            anilistId: typeof item.anilistId === 'number' ? item.anilistId : null,
            malId: typeof item.malId === 'number' ? item.malId : null,
            totalEpisodes: typeof item.totalEpisodes === 'number' ? item.totalEpisodes : null,
            createdBy: '',
          };
          nextIndex.push(card);
          nextCounts[cat] = (nextCounts[cat] || 0) + 1;
          if (cat === 'movie' || cat === 'tv_show' || cat === 'anime') {
            nextCounts.videos += 1;
          }
          nextById.set(itemId, card);
          if (tmdbNum) {
            nextByTmdb.set(`${mType}:${tmdbNum}`, card);
            if (!nextByTmdb.has(String(tmdbNum))) nextByTmdb.set(String(tmdbNum), card);
          }
        }
        catalogSearchIndex = nextIndex;
        catalogCategoryCounts = nextCounts;
        catalogById.clear();
        for (const [k, v] of nextById) catalogById.set(k, v);
        catalogByTmdb.clear();
        for (const [k, v] of nextByTmdb) catalogByTmdb.set(k, v);
      }
      lastLoadedCatalogMtimeMs = stat.mtimeMs;
    } catch {
      // Ignore if catalog missing
    }
  }
  refreshCatalogIndexFromDisk(true);

  const gzipDataCache = new Map<
    string,
    { mtimeMs: number; gzipped: Buffer }
  >();

  app.get('/api/catalog/stats', (_req, res) => {
    refreshCatalogIndexFromDisk(false);
    const filename = path.basename(currentCatalogJsonPath).replace(/\.gz$/i, '');
    const catalogUrl = filename.startsWith('catalog') ? `/data/${filename}` : '/data/catalog120000.json';
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      total: catalogSearchIndex.length,
      counts: catalogCategoryCounts,
      catalogUrl,
      mtimeMs: lastLoadedCatalogMtimeMs,
    });
  });

  // Serve compressed /data/*.json responses to slash mobile transfer sizes (~40MB -> ~4.7MB)
  app.get('/data/:filename', (req, res, next) => {
    const filename = String(req.params.filename || '');
    if (!/^[a-zA-Z0-9_.-]+\.json$/i.test(filename)) {
      next();
      return;
    }
    const candidateDirs = [
      path.resolve(ROOT_DIR, 'public', 'data'),
      path.resolve(process.cwd(), 'public', 'data'),
      path.resolve(ROOT_DIR, 'dist', 'data'),
      path.resolve(process.cwd(), 'dist', 'data'),
    ];
    let rawPath = '';
    let gzPath = '';
    for (const dir of candidateDirs) {
      const candidate = path.join(dir, filename);
      const candidateGz = `${candidate}.gz`;
      if (!rawPath && fs.existsSync(candidate)) rawPath = candidate;
      if (!gzPath && fs.existsSync(candidateGz)) gzPath = candidateGz;
    }
    if (!rawPath && !gzPath) {
      next();
      return;
    }

    const acceptEncoding = String(req.headers['accept-encoding'] || '').toLowerCase();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', 'public, max-age=300');

    if (acceptEncoding.includes('gzip')) {
      if (gzPath) {
        res.setHeader('Content-Encoding', 'gzip');
        res.sendFile(gzPath);
        return;
      }
      const stat = fs.statSync(rawPath);
      const cached = gzipDataCache.get(rawPath);
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        res.setHeader('Content-Encoding', 'gzip');
        res.send(cached.gzipped);
        return;
      }
      fs.readFile(rawPath, (readErr, rawBuf) => {
        if (readErr) {
          next();
          return;
        }
        zlib.gzip(rawBuf, { level: 6 }, (gzErr, gzBuf) => {
          if (gzErr) {
            res.send(rawBuf);
            return;
          }
          gzipDataCache.set(rawPath, {
            mtimeMs: stat.mtimeMs,
            gzipped: gzBuf,
          });
          res.setHeader('Content-Encoding', 'gzip');
          res.send(gzBuf);
        });
      });
      return;
    }

    if (rawPath) {
      res.sendFile(rawPath);
      return;
    }
    // Client didn't advertise gzip and only .gz exists on disk
    fs.readFile(gzPath, (readErr, gzBuf) => {
      if (readErr) {
        next();
        return;
      }
      zlib.gunzip(gzBuf, (unErr, rawBuf) => {
        if (unErr) {
          next();
          return;
        }
        res.send(rawBuf);
      });
    });
  });

  app.get('/api/catalog/search', (req, res) => {
    refreshCatalogIndexFromDisk(false);
    const q = String(req.query.q || '').trim().toLowerCase();
    const genre = String(req.query.genre || '').trim().toLowerCase();
    const catParam = String(req.query.category || 'all').trim().toLowerCase();
    const limitNum = Math.min(120, Math.max(1, Number(req.query.limit || 48) || 48));

    const matchesCategory = (c: MediaCategory): boolean => {
      if (!catParam || catParam === 'all') return true;
      if (catParam === 'videos') return c === 'movie' || c === 'tv_show' || c === 'anime';
      return c === catParam;
    };

    const genreAliases: Record<string, string[]> = {
      funny: ['comedy', 'parody', 'sitcom'],
      scary: ['horror', 'thriller'],
      spooky: ['horror'],
      cartoon: ['animation'],
      animated: ['animation'],
      love: ['romance'],
      space: ['sci-fi', 'science fiction'],
      scifi: ['sci-fi', 'science fiction'],
      fight: ['action'],
    };
    const aliasMatches = genreAliases[q] || [];

    const matched: CatalogSearchCard[] = [];
    for (const item of catalogSearchIndex) {
      if (!matchesCategory(item.category)) continue;
      if (genre && genre !== 'all') {
        const hasGenre = item.genres.some((g) => g.toLowerCase() === genre);
        if (!hasGenre) continue;
      }
      if (q) {
        const hit =
          item.title.toLowerCase().includes(q) ||
          item.authorOrCreator.toLowerCase().includes(q) ||
          item.description.toLowerCase().includes(q) ||
          item.genres.some((g) => {
            const gl = g.toLowerCase();
            return gl.includes(q) || aliasMatches.some((a) => gl.includes(a));
          });
        if (!hit) continue;
      }
      matched.push(item);
      if (matched.length >= limitNum) break;
    }

    res.json({ items: matched, totalIndexed: catalogSearchIndex.length });
  });

  // =========================================================================
  // --- Zero-Leak Ephemeral Playback Session Engine & Anti-Extraction Proxy ---
  // =========================================================================
  interface ActivePlaybackSession {
    sid: string;
    uid: string;
    uaHash: string;
    allowAppleCoreMedia: boolean;
    lastActiveAt: number;
    createdAt: number;
    url: string;
    headers: Record<string, string>;
    subtitleUrl: string;
    format: string;
    category: string;
    sourceType: string;
    mediaId: string;
  }

  const activePlaybackSessions = new Map<string, ActivePlaybackSession>();
  const revokedSessionIds = new Set<string>();

  function revokeSessionId(sid: string) {
    if (!sid) return;
    activePlaybackSessions.delete(sid);
    revokedSessionIds.add(sid);
    if (revokedSessionIds.size > 10000) {
      const oldest = revokedSessionIds.values().next().value;
      if (oldest) revokedSessionIds.delete(oldest);
    }
  }

  function validatePlaybackSession(
    req: express.Request,
    res: express.Response,
    requiredSid: string
  ): { ok: true; cookiePayload: PlaybackCookiePayload; memSession?: ActivePlaybackSession } | { ok: false } {
    if (!requiredSid || revokedSessionIds.has(requiredSid)) {
      res.status(410).json({
        status: 'error',
        errorCode: 'SESSION_REVOKED',
        error: 'Playback session closed. Reload the player to watch.',
      });
      return { ok: false };
    }

    const cookies = parseCookies(req);
    const rawCookie = cookies[PLAYBACK_COOKIE_NAME] || '';
    const cookiePayload = unsealToken<PlaybackCookiePayload>(rawCookie);
    if (!cookiePayload || cookiePayload.sid !== requiredSid || !cookiePayload.uid) {
      res.status(403).json({
        status: 'error',
        errorCode: 'SESSION_UNAUTHORIZED',
        error: 'Sign in required inside the Luffi player to stream.',
      });
      return { ok: false };
    }

    const ua = String(req.headers['user-agent'] || '');
    const uaLower = ua.trim().toLowerCase();
    const uaOk =
      cookiePayload.uaHash === computeUaHash(ua) ||
      Boolean(cookiePayload.allowAppleCoreMedia && uaLower.includes('applecoremedia/'));
    if (!uaOk) {
      res.status(403).json({
        status: 'error',
        errorCode: 'SESSION_UA_MISMATCH',
        error: 'Browser session mismatch.',
      });
      return { ok: false };
    }

    const now = Date.now();
    const memSession = activePlaybackSessions.get(requiredSid);
    const effectiveLastActive = memSession
      ? Math.max(memSession.lastActiveAt, cookiePayload.lastActiveAt)
      : cookiePayload.lastActiveAt;

    if (now > cookiePayload.exp || now - effectiveLastActive > PAUSE_EXPIRY_MS) {
      revokeSessionId(requiredSid);
      res.setHeader('Set-Cookie', formatPlaybackSetCookie(req, '', 0));
      res.status(410).json({
        status: 'error',
        errorCode: 'SESSION_EXPIRED_PAUSED',
        error: 'Playback session expired after 30 minutes paused. Reload stream to continue.',
      });
      return { ok: false };
    }

    return { ok: true, cookiePayload, memSession };
  }

  function mintSessionAndCookie(
    req: express.Request,
    res: express.Response,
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
  ): { sid: string; leaseToken: string } {
    const sid = crypto.randomBytes(18).toString('base64url');
    const now = Date.now();
    const ua = String(req.headers['user-agent'] || '');
    const uaLower = ua.toLowerCase();
    const allowAppleCoreMedia =
      uaLower.includes('safari') ||
      uaLower.includes('iphone') ||
      uaLower.includes('ipad') ||
      uaLower.includes('macintosh');

    const cookiePayload: PlaybackCookiePayload = {
      sid,
      uid: params.uid,
      uaHash: computeUaHash(ua),
      allowAppleCoreMedia,
      lastActiveAt: now,
      createdAt: now,
      exp: now + HARD_SESSION_MAX_MS,
    };

    const mem: ActivePlaybackSession = {
      sid,
      uid: params.uid,
      uaHash: cookiePayload.uaHash,
      allowAppleCoreMedia,
      lastActiveAt: now,
      createdAt: now,
      url: params.url,
      headers: params.headers,
      subtitleUrl: params.subtitleUrl || '',
      format: params.format,
      category: params.category,
      sourceType: params.sourceType,
      mediaId: params.mediaId,
    };
    activePlaybackSessions.set(sid, mem);
    if (activePlaybackSessions.size > 2000) {
      const oldest = activePlaybackSessions.keys().next().value;
      if (oldest) activePlaybackSessions.delete(oldest);
    }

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

    res.setHeader(
      'Set-Cookie',
      formatPlaybackSetCookie(req, sealToken(cookiePayload), Math.floor(HARD_SESSION_MAX_MS / 1000))
    );
    return { sid, leaseToken: sealToken(leasePayload) };
  }

  // --- POST /api/player/session: Issues opaque session URLs ONLY; upstream links stay on server ---
  app.post('/api/player/session', async (req, res) => {
    if (isBlockedExtractionRequest(req) || !isAllowedSameOriginPost(req)) {
      res.status(403).json({ status: 'error', error: 'Direct stream extraction is blocked.' });
      return;
    }

    refreshCatalogIndexFromDisk(false);

    const body = (req.body ?? {}) as {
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
    };

    const mediaId = typeof body.mediaId === 'string' ? body.mediaId.trim() : '';
    const catalogMatch = mediaId ? catalogById.get(mediaId) : undefined;
    const category = String(body.category || catalogMatch?.category || 'movie').trim();
    const episodeId = typeof body.episodeId === 'string' ? body.episodeId.trim() : undefined;

    const token = extractBearerToken(req);
    if (!token) {
      res.setHeader('Set-Cookie', formatPlaybackSetCookie(req, '', 0));
      res.status(401).json({
        status: 'error',
        errorCode: 'AUTH_REQUIRED',
        error: 'Sign in required to load and play streams.',
      });
      return;
    }

    let userUid = '';
    let isUserAdmin = false;
    try {
      const u = await verifyFirebaseUserToken(token);
      userUid = u.uid;
      isUserAdmin = u.isAdmin;
    } catch {
      res.setHeader('Set-Cookie', formatPlaybackSetCookie(req, '', 0));
      res.status(401).json({
        status: 'error',
        errorCode: 'AUTH_REQUIRED',
        error: 'Sign in expired. Please sign in again to load this stream.',
      });
      return;
    }

    if (mediaId && !isUserAdmin) {
      const access = premiumManager.checkContentAccess(mediaId, category, episodeId, userUid);
      if (!access.allowed) {
        res.status(403).json({
          status: 'error',
          error: 'PREMIUM_REQUIRED',
          message: access.reason || 'This title requires an active Luffi Premium tier pass.',
          requiredTier: access.requiredTier,
        });
        return;
      }
      if (userUid) {
        const quota = premiumManager.recordMediaPlayback(userUid, mediaId, category);
        if (!quota.allowed) {
          res.status(403).json({
            status: 'error',
            error: 'DAILY_LIMIT_EXCEEDED',
            message: quota.error || 'You have reached your daily watch limit.',
          });
          return;
        }
      }
    }

    const rawRef = typeof body.streamRef === 'string' ? body.streamRef.trim() : '';
    const sealed = rawRef ? unsealToken<SealedSourcePayload>(rawRef) : null;

    // 1. Extract fallback IDs from any legacy sealed URLs (sleepy.lat, TMDB/IMDb URLs, embeds)
    let tmdbIdNum = Number(body.tmdbId ?? catalogMatch?.tmdbId ?? 0) || 0;
    let tmdbMediaType: 'movie' | 'tv' | '' =
      body.tmdbMediaType === 'tv' || body.tmdbMediaType === 'movie'
        ? body.tmdbMediaType
        : catalogMatch?.tmdbMediaType || (category === 'tv_show' ? 'tv' : category === 'movie' ? 'movie' : '');
    const anilistIdNum = Number(body.anilistId ?? catalogMatch?.anilistId ?? 0) || null;
    const malIdNum = Number(body.malId ?? catalogMatch?.malId ?? 0) || null;
    const itemTitle = String(body.title || catalogMatch?.title || '').trim();
    let itemImdbId = String(body.imdbId || catalogMatch?.imdbId || '').trim() || null;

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
      res.json({
        status: 'ready',
        format: 'embed',
        rangeSupported: false,
        embedUrl: sealed.embedUrl,
        pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1000),
      });
      return;
    }

    let capturedEmbedFallback = '';

    // 2. Direct sealed media / PDF / Music / Universal URL (only return immediately if live & not HTML embed)
    const directCandidates = [
      sealed?.mediaUrl && !/sleepy\.lat/i.test(sealed.mediaUrl) ? sealed.mediaUrl : '',
      sealed?.universalUrl && !/sleepy\.lat/i.test(sealed.universalUrl) ? sealed.universalUrl : '',
    ].filter(Boolean);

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
        if (probeState === 'dead') {
          continue;
        }

        const detected = sealed?.sourceType === 'pdf' ? 'pdf' : detectFormatFromHints(targetUrl, null);
        const format = detected === 'unknown' ? (category === 'music' ? 'audio' : 'mp4') : detected;
        const { sid, leaseToken } = mintSessionAndCookie(req, res, {
          uid: userUid,
          url: targetUrl,
          headers: hdrs,
          subtitleUrl: sealed?.subtitleUrl || '',
          format: detected === 'pdf' ? 'pdf' : detectFormatFromHints(targetUrl, null),
          category,
          sourceType: sealed?.sourceType || (detected === 'pdf' ? 'pdf' : 'direct'),
          mediaId,
        });
        const rawCfWorker = (process.env.CF_M3U8_WORKER_URL || '').trim().replace(/\/+$/, '');
        const cfWorkerBase =
          rawCfWorker && rawCfWorker !== 'https://orange-pond-d48f.tanishqlalwani202.workers.dev'
            ? rawCfWorker
            : '';
        const useWorkerProxyForSealed =
          format === 'hls' && (category === 'anime' || Boolean(anilistIdNum)) && Boolean(cfWorkerBase);
        const sealedStreamUrl = useWorkerProxyForSealed
          ? `${cfWorkerBase}/proxy_m3u8?${new URLSearchParams({
              url: targetUrl,
              ...(hdrs.Referer ? { referer: hdrs.Referer } : {}),
            }).toString()}`
          : `/api/stream/play?sid=${encodeURIComponent(sid)}&lt=${encodeURIComponent(leaseToken)}`;
        const inlineSealed = await prepareInlineHlsAndSubtitlesNode(req, {
          sid,
          targetUrl,
          headers: hdrs,
          subtitleUrl: sealed?.subtitleUrl || '',
          format,
          skipPlaylist: useWorkerProxyForSealed,
        });
        res.json({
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
        });
        return;
      } catch {
        continue;
      }
    }

    // 3. Server-Side Multi-Server Resolution (Server 1 cinepro-org/core -> Server 2 StreamProvider -> Server 3 vidsrc-scraper -> Server 4 vumeto)
    let resolved: any = null;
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
      category === 'music' ||
      catalogMatch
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

    // 4. Legacy admin-configured sealed.embedUrl only if direct servers returned null (never ad-filled external embeds)
    if (!resolved) {
      const legacyEmbed = sealed?.embedUrl || capturedEmbedFallback;
      if (legacyEmbed) {
        try {
          const safeEmbed = validatePublicUrl(legacyEmbed, false).toString();
          res.json({
            status: 'ready',
            format: 'embed',
            rangeSupported: false,
            embedUrl: safeEmbed,
            pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1000),
          });
          return;
        } catch {}
      }

      res.status(404).json({
        status: 'error',
        errorCode: 'SOURCE_UNAVAILABLE',
        error:
          'This title is currently not available for streaming (unreleased or awaiting upstream source). Please try another title or check back closer to release.',
      });
      return;
    }

    const effectiveSubtitleUrl = resolved.subtitleUrl || sealed?.subtitleUrl || '';
    const { sid, leaseToken } = mintSessionAndCookie(req, res, {
      uid: userUid,
      url: resolved.url,
      headers: resolved.headers,
      subtitleUrl: effectiveSubtitleUrl,
      format: resolved.format,
      category,
      sourceType: resolved.format === 'pdf' ? 'pdf' : 'direct',
      mediaId,
    });

    const rawCfWorker = (process.env.CF_M3U8_WORKER_URL || '').trim().replace(/\/+$/, '');
    const cfWorkerBase =
      rawCfWorker && rawCfWorker !== 'https://orange-pond-d48f.tanishqlalwani202.workers.dev'
        ? rawCfWorker
        : '';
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

    const inlineResolved = await prepareInlineHlsAndSubtitlesNode(req, {
      sid,
      targetUrl: resolved.url,
      headers: resolved.headers,
      subtitleUrl: effectiveSubtitleUrl,
      format: resolved.format,
      skipPlaylist: useDirectSegmentProxy,
    });

    const responseFormat = category === 'music' ? 'audio' : resolved.format;

    res.json({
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
        (category === 'anime'
          ? ['Japanese (Sub)', 'English (Dub)']
          : ['English']),
    });
    return;
  });

  // --- POST /api/player/heartbeat: Keeps lease alive ONLY while actively playing (stops on pause -> 30m timeout) ---
  app.post('/api/player/heartbeat', async (req, res) => {
    if (!isAllowedSameOriginPost(req)) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }
    const sid = typeof req.body?.sid === 'string' ? req.body.sid.trim() : '';
    const check = validatePlaybackSession(req, res, sid);
    if (!check.ok) return;

    const bearer = extractBearerToken(req);
    if (bearer) {
      try {
        const u = await verifyFirebaseUserToken(bearer);
        if (u.uid !== check.cookiePayload.uid) {
          revokeSessionId(sid);
          res.setHeader('Set-Cookie', formatPlaybackSetCookie(req, '', 0));
          res.status(401).json({ errorCode: 'AUTH_REQUIRED', error: 'Account mismatch.' });
          return;
        }
      } catch {
        revokeSessionId(sid);
        res.setHeader('Set-Cookie', formatPlaybackSetCookie(req, '', 0));
        res.status(401).json({ errorCode: 'AUTH_REQUIRED', error: 'Session expired.' });
        return;
      }
    }

    const now = Date.now();
    if (check.memSession) {
      check.memSession.lastActiveAt = now;
    }
    const updatedCookie: PlaybackCookiePayload = {
      ...check.cookiePayload,
      lastActiveAt: now,
    };
    const remainingMs = Math.max(0, updatedCookie.exp - now);
    res.setHeader(
      'Set-Cookie',
      formatPlaybackSetCookie(req, sealToken(updatedCookie), Math.floor(remainingMs / 1000))
    );
    res.json({ ok: true, pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1000) });
  });

  // --- POST /api/player/revoke: Immediately kills playback session & expires cookie on tab close ---
  app.post('/api/player/revoke', (req, res) => {
    if (!isAllowedSameOriginPost(req)) {
      res.status(403).end();
      return;
    }
    let sid = '';
    if (typeof req.body === 'string') {
      try {
        const parsed = JSON.parse(req.body) as { sid?: string };
        sid = typeof parsed?.sid === 'string' ? parsed.sid.trim() : '';
      } catch {}
    } else if (req.body && typeof req.body === 'object') {
      sid = typeof (req.body as { sid?: string }).sid === 'string'
        ? (req.body as { sid: string }).sid.trim()
        : '';
    }
    const cookies = parseCookies(req);
    const cookiePayload = unsealToken<PlaybackCookiePayload>(cookies[PLAYBACK_COOKIE_NAME] || '');
    if (sid) revokeSessionId(sid);
    if (cookiePayload?.sid) revokeSessionId(cookiePayload.sid);

    res.setHeader('Set-Cookie', formatPlaybackSetCookie(req, '', 0));
    res.status(204).end();
  });

  // --- GET /api/stream/play: Zero-Leak Ephemeral Stream Proxy ---
  app.get('/api/stream/play', async (req, res) => {
    const sid = typeof req.query.sid === 'string' ? req.query.sid.trim() : '';
    const lt = typeof req.query.lt === 'string' ? req.query.lt.trim() : '';

    if (!sid || !lt) {
      res.status(403).json({ error: 'Playback session missing or expired.' });
      return;
    }

    const lease = unsealToken<SealedLeasePayload>(lt);
    if (!lease || lease.sid !== sid || lease.exp <= Date.now() || !lease.url) {
      res.status(403).json({ error: 'Playback session invalid or expired.' });
      return;
    }

    const sessionCheck = validatePlaybackSession(req, res, sid);
    if (!sessionCheck.ok) return;

    if (isBlockedExtractionRequest(req, { allowIframeDest: lease.category === 'pdf' || lease.sourceType === 'pdf' })) {
      res.status(403).json({ error: 'Direct stream extraction is blocked.' });
      return;
    }

    const secFetchDest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
    if (secFetchDest === 'iframe' && lease.category !== 'pdf' && lease.sourceType !== 'pdf') {
      res.status(403).json({ error: 'Direct frame extraction is blocked.' });
      return;
    }

    const targetUrl = sessionCheck.memSession?.url || lease.url;
    const baseUpstreamHeaders = sessionCheck.memSession?.headers || lease.headers || {};

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      validatePublicUrl(targetUrl, false);
      const reqRange = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      const reqHdrs = buildUpstreamHeaders(targetUrl, undefined, {
        range: reqRange,
        customHeaders: baseUpstreamHeaders,
      });

      let { response: upstream, finalUrl } = await safeFetchWithRedirects(targetUrl, {
        method: 'GET',
        headers: reqHdrs,
        signal: controller.signal,
      });

      if ((upstream.status === 403 || upstream.status === 416) && reqRange) {
        await upstream.body?.cancel().catch(() => {});
        const retry = await safeFetchWithRedirects(finalUrl, {
          method: 'GET',
          headers: buildUpstreamHeaders(finalUrl, undefined, { customHeaders: baseUpstreamHeaders }),
          signal: controller.signal,
        });
        upstream = retry.response;
        finalUrl = retry.finalUrl;
      }

      clearTimeout(timeoutId);

      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {});
        res.status(upstream.status === 401 || upstream.status === 403 ? 403 : 502).json({
          error: 'Stream source temporarily unavailable. Please retry playback.',
        });
        return;
      }

      const ct = upstream.headers.get('content-type');
      const cd = upstream.headers.get('content-disposition');
      const format = lease.format === 'hls' ? 'hls' : detectFormatFromHints(finalUrl, ct, cd);

      if (format === 'hls' || (ct || '').toLowerCase().includes('mpegurl')) {
        const text = await upstream.text();
        if (!isPlaylistBody(text)) {
          res.status(502).json({ error: 'Stream playlist unavailable. Please try again.' });
          return;
        }
        if (text.length > 2 * 1024 * 1024) {
          res.status(413).json({ error: 'Playlist exceeded maximum size.' });
          return;
        }
        const ua = String(req.headers['user-agent'] || '');
        const rewritten = rewriteHlsPlaylist(text, finalUrl, sid, ua, baseUpstreamHeaders);
        res.status(200);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        applyStreamSecurityHeaders(res);
        res.send(rewritten);
        return;
      }

      if (ct && ct.toLowerCase().includes('text/html')) {
        await upstream.body?.cancel().catch(() => {});
        res.status(415).json({ error: 'Media source did not return playable content.' });
        return;
      }

      const contentType = inferInlineContentType(finalUrl, ct, cd, false);
      const contentLength = upstream.headers.get('content-length');
      const contentRange = upstream.headers.get('content-range');
      const upstreamAcceptRanges = (upstream.headers.get('accept-ranges') || '').toLowerCase();
      const supportsRanges = upstream.status === 206 || upstreamAcceptRanges.includes('bytes');

      res.status(upstream.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', supportsRanges ? 'bytes' : 'none');
      applyStreamSecurityHeaders(res);
      if (contentLength) res.setHeader('Content-Length', contentLength);
      if (contentRange) res.setHeader('Content-Range', contentRange);

      if (!upstream.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(
        upstream.body as unknown as import('stream/web').ReadableStream
      );
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else res.end();
      });
      res.on('close', () => {
        if (!res.writableEnded) nodeStream.destroy();
      });
      nodeStream.pipe(res);
    } catch {
      clearTimeout(timeoutId);
      if (!res.headersSent) {
        res.status(502).json({ error: 'Unable to connect to media stream. Please retry.' });
      }
    }
  });

  // --- GET /api/stream/hls-seg: Fully Masked Segment & Sub-Playlist Proxy ---
  app.get('/api/stream/hls-seg', async (req, res) => {
    if (isBlockedExtractionRequest(req)) {
      res.status(403).end();
      return;
    }

    const token = typeof req.query.t === 'string' ? req.query.t : '';
    const ua = String(req.headers['user-agent'] || '');
    const sealed = unsealToken<{
      sid: string;
      url: string;
      uaHash?: string;
      exp?: number;
      headers?: Record<string, string>;
      degradeQuality?: '1080p' | '720p' | '480p';
      seqIndex?: number;
    }>(token);

    if (!sealed?.url || !sealed.sid) {
      res.status(403).json({ error: 'Invalid HLS segment token.' });
      return;
    }
    if (typeof sealed.exp === 'number' && sealed.exp <= Date.now()) {
      res.status(410).json({ error: 'Expired HLS segment token.' });
      return;
    }

    const sessionCheck = validatePlaybackSession(req, res, sealed.sid);
    if (!sessionCheck.ok) return;

    // Check if this is a video segment requesting fast quality degradation
    const isPlaylistReq =
      detectFormatFromHints(sealed.url, null) === 'hls' || /\.m3u8(\?|$)/i.test(sealed.url);

    if (sealed.degradeQuality && !isPlaylistReq) {
      try {
        const segRes = await getOrTranscodeSegment(
          sealed.url,
          sealed.headers || {},
          sealed.degradeQuality
        );
        if (segRes.filePath && fs.existsSync(segRes.filePath)) {
          const stat = fs.statSync(segRes.filePath);
          res.status(200);
          res.setHeader('Content-Type', 'video/mp2t');
          res.setHeader('Content-Length', stat.size);
          applyStreamSecurityHeaders(res);

          // Asynchronous lookahead pre-transcoding for next segment
          if (typeof sealed.seqIndex === 'number') {
            const seqKey = `${sealed.sid}_${sealed.degradeQuality}`;
            const seq = sessionSegmentSequences.get(seqKey);
            const nextUrl = seq?.[sealed.seqIndex + 1];
            if (nextUrl) {
              getOrTranscodeSegment(nextUrl, sealed.headers || {}, sealed.degradeQuality).catch(
                () => {}
              );
            }
          }

          const fileStream = fs.createReadStream(segRes.filePath);
          fileStream.on('error', () => res.end());
          res.on('close', () => {
            if (!res.writableEnded) fileStream.destroy();
          });
          fileStream.pipe(res);
          return;
        }
      } catch (err) {
        console.warn('[HLS Degradation] Fast transcode fallback to direct upstream:', err);
      }
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const segHeaders = buildUpstreamHeaders(sealed.url, undefined, {
        range: typeof req.headers.range === 'string' ? req.headers.range : undefined,
        customHeaders: sealed.headers || {},
      });

      let { response: upstream, finalUrl } = await safeFetchWithRedirects(sealed.url, {
        method: 'GET',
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
          method: 'GET',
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
        res
          .status(upstream.status === 429 ? 429 : isExpiredStatus ? 410 : 502)
          .json({ error: isExpiredStatus ? 'EXPIRED_STREAM_SEGMENT' : 'UPSTREAM_SEGMENT_ERROR' });
        return;
      }

      const ct = upstream.headers.get('content-type');
      if (detectFormatFromHints(finalUrl, ct) === 'hls') {
        const text = await upstream.text();
        if (!isPlaylistBody(text)) {
          res.status(410).json({ error: 'EXPIRED_STREAM_PLAYLIST' });
          return;
        }
        res.status(200);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        applyStreamSecurityHeaders(res);
        res.send(
          rewriteHlsPlaylist(
            text,
            finalUrl,
            sealed.sid,
            ua,
            sealed.headers || {},
            sealed.degradeQuality
          )
        );
        return;
      }

      if (ct && ct.toLowerCase().includes('text/html')) {
        await upstream.body?.cancel().catch(() => {});
        res.status(410).json({ error: 'EXPIRED_STREAM_SEGMENT' });
        return;
      }

      res.status(upstream.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', inferInlineContentType(finalUrl, ct, null, true));
      applyStreamSecurityHeaders(res);
      const len = upstream.headers.get('content-length');
      const range = upstream.headers.get('content-range');
      if (len) res.setHeader('Content-Length', len);
      if (range) res.setHeader('Content-Range', range);

      if (!upstream.body) {
        res.end();
        return;
      }
      const nodeStream = Readable.fromWeb(
        upstream.body as unknown as import('stream/web').ReadableStream
      );
      nodeStream.on('error', () => res.end());
      res.on('close', () => {
        if (!res.writableEnded) nodeStream.destroy();
      });
      nodeStream.pipe(res);
    } catch {
      clearTimeout(timeoutId);
      if (!res.headersSent) res.status(502).end();
    }
  });

  // --- GET /api/stream/sub: Ephemeral Subtitle Proxy ---
  app.get('/api/stream/sub', async (req, res) => {
    if (isBlockedExtractionRequest(req)) {
      res.status(403).end();
      return;
    }

    const sid = typeof req.query.sid === 'string' ? req.query.sid.trim() : '';
    const lt = typeof req.query.lt === 'string' ? req.query.lt.trim() : '';
    const lease = lt ? unsealToken<SealedLeasePayload>(lt) : null;

    if (!sid || !lease || lease.sid !== sid || lease.exp <= Date.now()) {
      res.status(403).end();
      return;
    }

    const sessionCheck = validatePlaybackSession(req, res, sid);
    if (!sessionCheck.ok) return;

    const subUrl = sessionCheck.memSession?.subtitleUrl || lease.subtitleUrl || '';
    if (!subUrl) {
      res.status(404).end();
      return;
    }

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
      if (!upstream.ok) {
        res.status(404).end();
        return;
      }
      const text = await upstream.text();
      const vtt =
        finalUrl.toLowerCase().includes('.srt') || !text.trim().startsWith('WEBVTT')
          ? convertSrtToVtt(text)
          : text;
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      applyStreamSecurityHeaders(res);
      res.send(vtt);
    } catch {
      clearTimeout(timeoutId);
      res.status(502).end();
    }
  });

  // --- OMDb Metadata Helpers & Proxy ---
  const envOmdbKeys = (process.env.OMDB_API_KEYS || process.env.OMDB_API_KEY || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  const OMDB_API_KEYS = Array.from(new Set([...envOmdbKeys, '493ad2ce', '74ec3cf3', 'e6de6623']));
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

  function classifyOmdbCategory(
    type?: string,
    genreStr?: string,
    language?: string,
    country?: string
  ): 'movie' | 'tv_show' | 'anime' {
    const isAnimation = (genreStr || '').toLowerCase().includes('animation');
    const isJapanese =
      (language || '').toLowerCase().includes('japanese') ||
      (country || '').toLowerCase().includes('japan');
    if (isAnimation && isJapanese) return 'anime';
    if ((type || '').toLowerCase() === 'series') return 'tv_show';
    return 'movie';
  }

  function parseOmdbDuration(runtimeStr?: string): number | null {
    if (!runtimeStr || runtimeStr === 'N/A') return null;
    const match = runtimeStr.match(/(\d+)\s*min/i);
    if (!match) return null;
    const minutes = Number(match[1]);
    return Number.isFinite(minutes) && minutes > 0 ? minutes * 60 : null;
  }

  function parseOmdbYear(yearStr?: string): number | null {
    if (!yearStr || yearStr === 'N/A') return null;
    const match = yearStr.match(/(\d{4})/);
    return match ? Number(match[1]) : null;
  }

  function parseOmdbGenres(genreStr?: string): string[] {
    if (!genreStr || genreStr === 'N/A') return [];
    return genreStr
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean)
      .slice(0, 8);
  }

  function parseOmdbAuthor(director?: string, writer?: string, actors?: string): string {
    if (director && director !== 'N/A') return director.split(',')[0].trim();
    if (writer && writer !== 'N/A') return writer.split(',')[0].trim();
    if (actors && actors !== 'N/A') return actors.split(',')[0].trim();
    return '';
  }

  async function omdbFetchJson(params: Record<string, string>): Promise<{
    ok: boolean;
    status: number;
    data: Record<string, unknown>;
  }> {
    const now = Date.now();
    const total = OMDB_API_KEYS.length;
    const orderedIndices: number[] = [];
    for (let offset = 0; offset < total; offset += 1) {
      const idx = (currentOmdbKeyIndex + offset) % total;
      const key = OMDB_API_KEYS[idx];
      if ((omdbCooldownUntil.get(key) || 0) <= now) {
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
      const apiKey = OMDB_API_KEYS[idx];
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

  app.post('/api/omdb/details', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      const { imdbId = '', title = '', mediaType = '' } = (req.body ?? {}) as {
        imdbId?: string;
        title?: string;
        mediaType?: string;
      };

      const cleanImdb = String(imdbId).trim();
      const cleanTitle = String(title).trim();

      if (!cleanImdb && !cleanTitle) {
        res.status(400).json({ error: 'Enter an IMDb ID (e.g. tt1375666) or Title.' });
        return;
      }

      const params: Record<string, string> = { plot: 'full' };
      if (cleanImdb) {
        params.i = cleanImdb;
      } else {
        params.t = cleanTitle;
        if (mediaType === 'movie' || mediaType === 'series') {
          params.type = mediaType;
        }
      }

      const { ok, status, data } = await omdbFetchJson(params);
      if (!ok) {
        res.status(status === 401 ? 401 : 502).json({
          error: (data.Error as string) || `OMDb returned HTTP ${status}.`,
        });
        return;
      }

      if (data.Response === 'False') {
        res.status(404).json({
          error: (data.Error as string) || 'Movie/Show not found on OMDb.',
        });
        return;
      }

      const rawType = String(data.Type || '').toLowerCase();
      const resolvedMediaType: 'movie' | 'tv' = rawType === 'series' ? 'tv' : 'movie';
      const rawGenres = String(data.Genre || '');
      const rawLanguage = String(data.Language || '');
      const rawCountry = String(data.Country || '');
      const totalSeasons = Number(data.totalSeasons) || 0;

      const seasons =
        totalSeasons > 0
          ? Array.from({ length: totalSeasons }, (_, i) => ({
              seasonNumber: i + 1,
              name: `Season ${i + 1}`,
            }))
          : [];

      res.json({
        imdbId: String(data.imdbID || cleanImdb || ''),
        title: String(data.Title || cleanTitle),
        description: data.Plot && data.Plot !== 'N/A' ? String(data.Plot) : '',
        releaseYear: parseOmdbYear(String(data.Year || '')),
        posterUrl: data.Poster && data.Poster !== 'N/A' ? String(data.Poster) : '',
        durationSeconds: parseOmdbDuration(String(data.Runtime || '')),
        authorOrCreator: parseOmdbAuthor(
          String(data.Director || ''),
          String(data.Writer || ''),
          String(data.Actors || '')
        ),
        category: classifyOmdbCategory(rawType, rawGenres, rawLanguage, rawCountry),
        genres: parseOmdbGenres(rawGenres),
        seasons,
        totalSeasons,
        imdbRating: data.imdbRating && data.imdbRating !== 'N/A' ? String(data.imdbRating) : '',
        mediaType: resolvedMediaType,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch OMDb details.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.post('/api/omdb/search', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      const { query = '', mediaType = '' } = (req.body ?? {}) as {
        query?: string;
        mediaType?: string;
      };

      const q = String(query).trim();
      if (!q) {
        res.status(400).json({ error: 'Enter a movie or series title to search.' });
        return;
      }

      const params: Record<string, string> = { s: q, page: '1' };
      if (mediaType === 'movie' || mediaType === 'series') {
        params.type = mediaType;
      }

      const { ok, status, data } = await omdbFetchJson(params);
      if (!ok) {
        res.status(status === 401 ? 401 : 502).json({
          error: (data.Error as string) || `OMDb returned HTTP ${status}.`,
        });
        return;
      }

      if (data.Response === 'False') {
        res.json({ results: [] });
        return;
      }

      const rawResults = Array.isArray(data.Search)
        ? (data.Search as Array<Record<string, unknown>>)
        : [];
      const items = rawResults
        .filter((r) => r.Title && r.imdbID)
        .slice(0, 10)
        .map((r) => ({
          imdbId: String(r.imdbID),
          title: String(r.Title),
          releaseYear: parseOmdbYear(String(r.Year || '')),
          posterUrl: r.Poster && r.Poster !== 'N/A' ? String(r.Poster) : '',
          mediaType: String(r.Type || '').toLowerCase() === 'series' ? 'tv' : 'movie',
        }));

      res.json({ results: items });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OMDb search failed.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.post('/api/omdb/season', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      const { imdbId = '', seasonNumber = 1 } = (req.body ?? {}) as {
        imdbId?: string;
        seasonNumber?: number | string;
      };

      const cleanImdb = String(imdbId).trim();
      const sNum = Number(seasonNumber) || 1;
      if (!cleanImdb) {
        res.status(400).json({ error: 'Valid IMDb ID is required.' });
        return;
      }

      const { ok, status, data } = await omdbFetchJson({
        i: cleanImdb,
        Season: String(sNum),
      });

      if (!ok) {
        res.status(status === 401 ? 401 : 502).json({
          error: (data.Error as string) || `OMDb returned HTTP ${status}.`,
        });
        return;
      }

      if (data.Response === 'False') {
        res.status(404).json({
          error: (data.Error as string) || `No episodes found for Season ${sNum}.`,
        });
        return;
      }

      const rawEps = Array.isArray(data.Episodes)
        ? (data.Episodes as Array<Record<string, unknown>>)
        : [];

      const episodes = rawEps.map((ep) => ({
        episodeNumber: Number(ep.Episode) || 1,
        seasonNumber: sNum,
        title: String(ep.Title || `Episode ${ep.Episode}`),
        description: `Released: ${ep.Released || 'N/A'} · IMDb Rating: ${ep.imdbRating || 'N/A'}`,
        durationSeconds: null,
        imdbId: ep.imdbID && ep.imdbID !== 'N/A' ? String(ep.imdbID) : undefined,
      }));

      res.json({ episodes });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch OMDb season episodes.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  // --- NVIDIA AI Proxy ---
  app.post('/api/nvidia/chat', async (req, res) => {
    try {
      const { endpoint, model, apiKey, messages, temperature = 0.2, max_tokens = 1024 } =
        req.body ?? {};

      if (typeof endpoint !== 'string' || typeof model !== 'string' || !Array.isArray(messages)) {
        res.status(400).json({
          error: 'Invalid request payload: endpoint, model, and messages are required.',
        });
        return;
      }

      const parsedEndpoint = validatePublicUrl(endpoint, true);
      const clientKey =
        typeof apiKey === 'string' && apiKey !== 'YOUR_NVIDIA_API_KEY_HERE' ? apiKey.trim() : '';
      const serverKey = (process.env.NVIDIA_API_KEY || '').trim();
      const effectiveKey = clientKey || serverKey;

      if (!effectiveKey) {
        res.status(400).json({
          error:
            'NVIDIA API key is not configured. Add your key in NVIDIA_AI_CONFIG inside src/App.tsx or configure NVIDIA_API_KEY.',
        });
        return;
      }

      const upstream = await fetch(parsedEndpoint.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${effectiveKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: typeof temperature === 'number' ? Math.min(Math.max(temperature, 0), 1.5) : 0.2,
          max_tokens: typeof max_tokens === 'number' ? Math.min(Math.max(max_tokens, 64), 2048) : 1024,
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
        res.status(upstream.status).json({
          error: `NVIDIA API returned ${upstream.status}`,
          details: responseJson,
        });
        return;
      }

      res.json(responseJson);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to reach NVIDIA AI endpoint.';
      res.status(502).json({ error: message });
    }
  });

  // --- Admin TMDB Auto-Magic Lookup (Movies, Series, Anime) ---
  app.post('/api/admin/tmdb-lookup', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      const body = (req.body ?? {}) as {
        input?: string;
        tmdbId?: number | string;
        category?: MediaCategory | 'auto';
      };

      const rawInput = String(body.input || body.tmdbId || '').trim();
      const parsed = parseTmdbAdminInput(rawInput);
      const categoryHint = body.category || 'auto';

      if (!parsed.tmdbId) {
        res.status(400).json({
          error: 'Enter a numeric TMDB ID (e.g. 27205) or full themoviedb.org URL.',
        });
        return;
      }

      refreshCatalogIndexFromDisk(false);
      const preferredType: 'movie' | 'tv' | '' =
        parsed.mediaTypeHint ||
        (categoryHint === 'tv_show' ? 'tv' : categoryHint === 'movie' ? 'movie' : '');
      const catalogEntry =
        (preferredType ? catalogByTmdb.get(`${preferredType}:${parsed.tmdbId}`) : undefined) ||
        catalogByTmdb.get(String(parsed.tmdbId)) ||
        null;

      const result = await lookupTmdbAutoMagic({
        tmdbId: parsed.tmdbId,
        categoryHint,
        tmdbMediaTypeHint: preferredType,
        catalogEntry,
        omdbFetchJson,
      });

      if (!result) {
        res.status(404).json({
          error: `Could not resolve metadata for TMDB ID ${parsed.tmdbId}. Check the ID and category.`,
        });
        return;
      }

      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'TMDB lookup failed.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  // --- Public Cached Season & Episode Metadata Endpoint ---
  app.get('/api/tmdb/seasons', async (req, res) => {
    try {
      const tmdbId = Number(req.query.tmdbId) || 0;
      const category = String(req.query.category || 'tv_show').trim();
      const mediaType: 'movie' | 'tv' =
        req.query.mediaType === 'movie' || category === 'movie' ? 'movie' : 'tv';
      const seasonNumber = Math.max(1, Number(req.query.season) || 1);
      const imdbIdParam = typeof req.query.imdbId === 'string' ? req.query.imdbId.trim() : '';

      if (!tmdbId) {
        res.status(400).json({ error: 'Valid tmdbId is required.' });
        return;
      }

      refreshCatalogIndexFromDisk(false);
      const catalogEntry =
        catalogByTmdb.get(`${mediaType}:${tmdbId}`) || catalogByTmdb.get(String(tmdbId));

      const data = await fetchSeasonEpisodesMetadata({
        tmdbId,
        mediaType,
        seasonNumber,
        imdbId: imdbIdParam || catalogEntry?.imdbId || '',
        totalEpisodesHint: catalogEntry?.totalEpisodes ?? null,
        omdbFetchJson,
      });

      res.json(data);
    } catch {
      res.status(502).json({ error: 'Unable to load season and episode list.' });
    }
  });

  // --- Jellyfin Public Server Proxy ---
  app.post('/api/jellyfin/proxy', async (req, res) => {
    try {
      const { serverUrl, apiPath, method = 'GET', headers = {}, body } = req.body ?? {};

      if (typeof serverUrl !== 'string' || typeof apiPath !== 'string') {
        res.status(400).json({ error: 'serverUrl and apiPath are required.' });
        return;
      }

      if (!apiPath.startsWith('/') || apiPath.includes('..') || apiPath.includes('://')) {
        res.status(400).json({ error: 'Invalid Jellyfin API path.' });
        return;
      }

      const safeMethod = method === 'POST' ? 'POST' : 'GET';
      const base = validatePublicUrl(serverUrl.replace(/\/+$/, ''), false);
      const targetUrl = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}${apiPath}`);

      if (targetUrl.origin !== base.origin) {
        res.status(400).json({ error: 'Origin mismatch detected.' });
        return;
      }

      const forwardHeaders: Record<string, string> = { Accept: 'application/json' };
      if (typeof headers['Content-Type'] === 'string') {
        forwardHeaders['Content-Type'] = headers['Content-Type'];
      }
      if (typeof headers['X-Emby-Authorization'] === 'string') {
        forwardHeaders['X-Emby-Authorization'] = headers['X-Emby-Authorization'];
      }
      if (typeof headers['X-Emby-Token'] === 'string') {
        forwardHeaders['X-Emby-Token'] = headers['X-Emby-Token'];
      }

      const upstream = await fetch(targetUrl.toString(), {
        method: safeMethod,
        headers: forwardHeaders,
        body: safeMethod === 'POST' && body ? JSON.stringify(body) : undefined,
      });

      const text = await upstream.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }

      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `Jellyfin server returned ${upstream.status}`,
          details: parsed,
        });
        return;
      }

      res.json(parsed);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to connect to Jellyfin server.';
      res.status(502).json({ error: message });
    }
  });

  return app;
}
