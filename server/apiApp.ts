import { spawn } from 'child_process';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { premiumManager } from './premiumManager.ts';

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

export interface ExtractedCandidate {
  url: string;
  format: 'hls' | 'direct';
  score: number;
  label: string;
}

export type HeadlessStreamExtractor = (
  targetUrl: string,
  opts?: { referer?: string; cookie?: string }
) => Promise<ExtractedCandidate[]>;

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

const PLAYBACK_TICKET_TTL_MS = 4 * 60 * 60 * 1000;

interface PlaybackTicketPayload {
  refHash: string;
  uaHash: string;
  allowAppleCoreMedia?: boolean;
  iat: number;
  exp: number;
}

function computeRefHash(refToken: string): string {
  return crypto.createHash('sha256').update(refToken).digest('hex').slice(0, 24);
}

function computeUaHash(ua: string): string {
  return crypto.createHash('sha256').update(ua.trim().toLowerCase()).digest('hex').slice(0, 24);
}

function mintPlaybackTicket(refToken: string, ua: string): string {
  const now = Date.now();
  const uaLower = ua.toLowerCase();
  const allowAppleCoreMedia =
    uaLower.includes('safari') ||
    uaLower.includes('iphone') ||
    uaLower.includes('ipad') ||
    uaLower.includes('macintosh');
  const payload: PlaybackTicketPayload = {
    refHash: computeRefHash(refToken),
    uaHash: computeUaHash(ua),
    allowAppleCoreMedia,
    iat: now,
    exp: now + PLAYBACK_TICKET_TTL_MS,
  };
  const dataB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = crypto.createHmac('sha256', STREAM_KEY).update(dataB64).digest('base64url');
  return `pt1.${dataB64}.${sigB64}`;
}

function verifyPlaybackTicket(ticket: string, refToken: string, ua: string): boolean {
  try {
    const parts = ticket.split('.');
    if (parts.length !== 3 || parts[0] !== 'pt1') return false;
    const expected = crypto.createHmac('sha256', STREAM_KEY).update(parts[1]).digest();
    const actual = Buffer.from(parts[2], 'base64url');
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      return false;
    }
    const payload = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8')
    ) as PlaybackTicketPayload;
    if (!payload || typeof payload.exp !== 'number' || payload.exp <= Date.now()) {
      return false;
    }
    if (payload.refHash !== computeRefHash(refToken)) {
      return false;
    }
    const uaLower = ua.trim().toLowerCase();
    if (payload.uaHash === computeUaHash(ua)) {
      return true;
    }
    if (payload.allowAppleCoreMedia && uaLower.includes('applecoremedia/')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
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

export function resolveUpstreamReferer(targetUrl: string, universalUrl?: string): string {
  try {
    const targetHost = new URL(targetUrl).hostname.toLowerCase();
    if (targetHost === 'sleepy.lat' || targetHost.endsWith('.sleepy.lat')) {
      return 'https://sleepy.lat/';
    }
  } catch {}
  if (universalUrl) {
    try {
      const univ = new URL(universalUrl);
      if (univ.protocol === 'http:' || univ.protocol === 'https:') {
        return `${univ.origin}/`;
      }
    } catch {}
  }
  return '';
}

export function buildUpstreamHeaders(
  targetUrl: string,
  universalUrl?: string,
  extra?: { range?: string; referer?: string; skipReferer?: boolean }
): Record<string, string> {
  const isPresignedS3 = /X-Amz-|r2\.cloudflarestorage\.com|amazonaws\.com/i.test(targetUrl);
  if (isPresignedS3) {
    return {};
  }
  const hdrs: Record<string, string> = {
    'User-Agent': BROWSER_UA,
    Accept: '*/*',
  };
  if (!extra?.skipReferer) {
    const ref = extra?.referer || resolveUpstreamReferer(targetUrl, universalUrl);
    if (ref) {
      hdrs.Referer = ref;
      try {
        hdrs.Origin = new URL(ref).origin;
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
    users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
  };
  const user = data.users?.[0];
  if (!user || !user.localId) {
    throw new Error('User not found.');
  }
  const email = user.email || '';
  const isAdmin = Boolean(user.emailVerified && ADMIN_EMAILS.has(email.toLowerCase()));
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

interface FfprobeStreamSummary {
  videoCodec: string;
  pixFmt: string;
  audioCodec: string;
  durationSeconds: number | null;
  needsVideoTranscode: boolean;
  needsAudioTranscode: boolean;
  needsRemux: boolean;
  checkedAt: number;
}

const ffprobeCache = new Map<string, FfprobeStreamSummary>();

async function inspectMediaWithFfprobe(
  targetUrl: string,
  universalUrl?: string
): Promise<FfprobeStreamSummary> {
  const cached = ffprobeCache.get(targetUrl);
  if (cached && Date.now() - cached.checkedAt < 10 * 60 * 1000) {
    return cached;
  }

  return new Promise((resolve) => {
    const fallbackNoTranscode: FfprobeStreamSummary = {
      videoCodec: '',
      pixFmt: '',
      audioCodec: '',
      durationSeconds: null,
      needsVideoTranscode: false,
      needsAudioTranscode: false,
      needsRemux: false,
      checkedAt: Date.now(),
    };

    const ref = resolveUpstreamReferer(targetUrl, universalUrl);
    const args = ['-v', 'error', '-user_agent', BROWSER_UA];
    if (ref) {
      args.push('-headers', `Referer: ${ref}\r\n`);
    }
    args.push(
      '-probesize',
      '5000000',
      '-analyzeduration',
      '5000000',
      '-show_entries',
      'stream=codec_type,codec_name,pix_fmt,duration',
      '-show_entries',
      'format=duration,format_name',
      '-of',
      'json',
      targetUrl
    );

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve(fallbackNoTranscode);
      return;
    }

    let stdout = '';
    let settled = false;
    const finish = (summary: FfprobeStreamSummary) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(summary);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish(fallbackNoTranscode);
    }, 9000);

    child.on('error', () => {
      // ffprobe not installed (e.g., serverless Vercel runtime) -> play directly without remux
      finish(fallbackNoTranscode);
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    child.on('close', () => {
      try {
        const parsed = JSON.parse(stdout) as {
          streams?: Array<{
            codec_type?: string;
            codec_name?: string;
            pix_fmt?: string;
            duration?: string;
          }>;
          format?: { duration?: string; format_name?: string };
        };
        const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
        const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');
        const videoCodec = (videoStream?.codec_name || '').toLowerCase();
        const pixFmt = (videoStream?.pix_fmt || '').toLowerCase();
        const audioCodec = (audioStream?.codec_name || '').toLowerCase();
        const formatName = (parsed.format?.format_name || '').toLowerCase();
        const rawDur = Number(parsed.format?.duration);
        const streamDur = Number(videoStream?.duration);
        const durNum = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : streamDur;
        const durationSeconds = Number.isFinite(durNum) && durNum > 0 ? Math.round(durNum) : null;

        const browserVideoCodecs = new Set(['h264', 'vp8', 'vp9', 'av1']);
        const browserAudioCodecs = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
        const is10Bit = pixFmt.includes('10') || pixFmt.includes('12');

        const needsVideoTranscode = Boolean(
          videoCodec && (!browserVideoCodecs.has(videoCodec) || is10Bit)
        );
        const needsAudioTranscode = Boolean(
          audioCodec && !browserAudioCodecs.has(audioCodec)
        );
        const needsRemux =
          formatName.includes('matroska') || needsVideoTranscode || needsAudioTranscode;

        const summary: FfprobeStreamSummary = {
          videoCodec,
          pixFmt,
          audioCodec,
          durationSeconds,
          needsVideoTranscode,
          needsAudioTranscode,
          needsRemux,
          checkedAt: Date.now(),
        };
        ffprobeCache.set(targetUrl, summary);
        finish(summary);
      } catch {
        finish(fallbackNoTranscode);
      }
    });
  });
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
  contentDisposition?: string | null
): string {
  const ct = (upstreamCt || '').split(';')[0].trim().toLowerCase();
  const cd = (contentDisposition || '').toLowerCase();
  const cleanPath = urlStr.split('?')[0].split('#')[0].toLowerCase();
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

function rewriteHlsPlaylist(
  playlistText: string,
  baseUrl: string,
  ua = '',
  allowDirectCors = false,
  referer = ''
): string {
  const lines = playlistText.split(/\r?\n/);
  const uaHash = computeUaHash(ua);
  const exp = Date.now() + PLAYBACK_TICKET_TTL_MS;
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uriVal: string) => {
          try {
            const abs = new URL(uriVal, baseUrl).toString();
            validatePublicUrl(abs, false);
            if (allowDirectCors) {
              return `URI="${abs}"`;
            }
            const segToken = sealToken({
              url: abs,
              uaHash,
              exp,
              iat: Date.now(),
              ...(referer ? { referer } : {}),
            });
            return `URI="/api/stream/hls-seg?t=${encodeURIComponent(segToken)}"`;
          } catch {
            return `URI=""`;
          }
        });
      }
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        validatePublicUrl(abs, false);
        if (allowDirectCors) {
          return abs;
        }
        const segToken = sealToken({
          url: abs,
          uaHash,
          exp,
          iat: Date.now(),
          ...(referer ? { referer } : {}),
        });
        return `/api/stream/hls-seg?t=${encodeURIComponent(segToken)}`;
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

function parseTitleSlugFromUniversalUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const segMatch = parsed.pathname.match(/\/(?:m|s|tv)\/([^/]+)(?:\/|$)/i);
    if (segMatch && segMatch[1]) {
      const cleanedSlug = segMatch[1].replace(/-\d{1,10}$/, '').trim();
      if (cleanedSlug && !/^\d+$/.test(cleanedSlug)) {
        const title = cleanedSlug.replace(/[-_]+/g, ' ').trim();
        if (title) return title;
      }
    }
  } catch {}
  return null;
}

export function createApiApp(options?: {
  extractStreamsWithHeadlessBrowser?: HeadlessStreamExtractor;
}): express.Application {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const extractStreamsWithHeadlessBrowser = options?.extractStreamsWithHeadlessBrowser;

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'ait-media-platform',
      runtime: IS_SERVERLESS ? 'serverless' : 'server',
    });
  });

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
  // --- AIT Premium & Rewarded Ad Endpoints ---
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

  // --- External Stream Cache & Supabase Resolver (ZERO hardcoded dead links) ---
  const STREAM_CACHE_TTL_MS = 5 * 60 * 1000;
  const universalStreamCache = new Map<string, { streamUrl: string; updatedAt: number }>();
  const itemStreamCache = new Map<
    string,
    { streamUrl: string; universalUrl?: string; updatedAt: number }
  >();
  const itemUniversalUrlMap = new Map<string, string>();
  const STREAM_CACHE_FILE = IS_SERVERLESS
    ? path.join(os.tmpdir(), 'universal_streams.json')
    : path.resolve(ROOT_DIR, 'universal_streams.json');

  function loadStreamCacheFromDisk(): void {
    try {
      if (!fs.existsSync(STREAM_CACHE_FILE)) return;
      const raw = fs.readFileSync(STREAM_CACHE_FILE, 'utf8');
      const data = JSON.parse(raw) as Record<string, unknown>;
      if (typeof data !== 'object' || data === null) return;
      for (const [key, val] of Object.entries(data)) {
        if (typeof val === 'string' && val.trim()) {
          if (key.startsWith('http://') || key.startsWith('https://')) {
            universalStreamCache.set(key, { streamUrl: val.trim(), updatedAt: Date.now() });
          } else {
            itemStreamCache.set(key, { streamUrl: val.trim(), updatedAt: Date.now() });
          }
        } else if (typeof val === 'object' && val !== null) {
          const obj = val as Record<string, unknown>;
          const sUrl = typeof obj.streamUrl === 'string' ? obj.streamUrl.trim() : '';
          const uUrl = typeof obj.universalUrl === 'string' ? obj.universalUrl.trim() : '';
          const upd = Number(obj.updatedAt) || Date.now();
          if (sUrl) {
            if (key.startsWith('http://') || key.startsWith('https://')) {
              universalStreamCache.set(key, { streamUrl: sUrl, updatedAt: upd });
            } else {
              itemStreamCache.set(key, {
                streamUrl: sUrl,
                universalUrl: uUrl || undefined,
                updatedAt: upd,
              });
              if (uUrl) {
                universalStreamCache.set(uUrl, { streamUrl: sUrl, updatedAt: upd });
              }
            }
          }
        }
      }
    } catch {
      // Ignore read errors
    }
  }

  function persistStreamCacheToDisk(): void {
    if (IS_SERVERLESS) return;
    try {
      const data: Record<string, { streamUrl: string; universalUrl?: string; updatedAt: number }> =
        {};
      for (const [key, val] of universalStreamCache.entries()) {
        if (val?.streamUrl) {
          data[key] = { streamUrl: val.streamUrl, updatedAt: val.updatedAt };
        }
      }
      for (const [key, val] of itemStreamCache.entries()) {
        if (val?.streamUrl) {
          data[key] = {
            streamUrl: val.streamUrl,
            ...(val.universalUrl ? { universalUrl: val.universalUrl } : {}),
            updatedAt: val.updatedAt,
          };
        }
      }
      fs.writeFileSync(STREAM_CACHE_FILE, JSON.stringify(data, null, 2), 'utf8');
    } catch {
      // Ignore disk persistence errors
    }
  }

  loadStreamCacheFromDisk();

  async function lookupStreamInSupabase(
    itemId: string,
    universalUrl?: string
  ): Promise<{ streamUrl: string; universalUrl?: string } | null> {
    const sbUrl = (
      process.env.SUPABASE_URL ||
      process.env.VITE_SUPABASE_URL ||
      'https://ufmkryifvrcxxggpeogm.supabase.co'
    ).replace(/\/+$/, '');
    const sbKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_ANON_KEY ||
      process.env.VITE_SUPABASE_ANON_KEY ||
      'sb_publishable_-GqYOLrNTMcHJ8MH4CKmGQ_Zr7RpYtw';
    const sbTable = process.env.SUPABASE_TABLE || 'streams';
    if (!sbUrl || sbUrl.includes('xyzcompany') || !sbKey) return null;

    const orFilters: string[] = [];
    if (itemId) orFilters.push(`id.eq.${encodeURIComponent(itemId)}`);
    if (universalUrl) orFilters.push(`universal_url.eq.${encodeURIComponent(universalUrl)}`);
    if (orFilters.length === 0) return null;

    try {
      const res = await fetch(
        `${sbUrl}/rest/v1/${sbTable}?or=(${orFilters.join(',')})&select=id,stream_url,universal_url,updated_at&limit=1`,
        {
          headers: {
            apikey: sbKey,
            Authorization: `Bearer ${sbKey}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(4500),
        }
      );
      if (!res.ok) return null;
      const rows = (await res.json()) as Array<{
        id?: string;
        stream_url?: string;
        universal_url?: string;
      }>;
      if (Array.isArray(rows) && rows.length > 0 && rows[0]?.stream_url) {
        return {
          streamUrl: rows[0].stream_url.trim(),
          universalUrl: rows[0].universal_url?.trim() || universalUrl,
        };
      }
    } catch {}
    return null;
  }

  function cacheResolvedStream(itemId: string, streamUrl: string, universalUrl?: string): void {
    const now = Date.now();
    if (itemId) {
      itemStreamCache.set(itemId, {
        streamUrl,
        universalUrl: universalUrl || undefined,
        updatedAt: now,
      });
    }
    if (universalUrl) {
      universalStreamCache.set(universalUrl, {
        streamUrl,
        updatedAt: now,
      });
    }
  }

  const universalExtractInFlight = new Map<string, Promise<string | null>>();

  function resolveCatalogJsonPath(): string {
    const candidates = [
      path.resolve(ROOT_DIR, 'src', 'data', 'popularCatalog3000.json'),
      path.resolve(process.cwd(), 'src', 'data', 'popularCatalog3000.json'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return candidates[0];
  }

  const CATALOG_JSON_PATH = resolveCatalogJsonPath();
  let lastLoadedCatalogMtimeMs = 0;
  let lastCatalogMtimeCheckMs = 0;

  interface CatalogSearchCard {
    id: string;
    title: string;
    description: string;
    category: 'movie';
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
    tmdbMediaType: 'movie';
    createdBy: string;
  }
  let catalogSearchIndex: CatalogSearchCard[] = [];

  function refreshUniversalCacheFromCatalogDisk(force = false) {
    const now = Date.now();
    if (!force && now - lastCatalogMtimeCheckMs < 30000) return;
    lastCatalogMtimeCheckMs = now;
    try {
      const stat = fs.statSync(CATALOG_JSON_PATH);
      if (!force && stat.mtimeMs <= lastLoadedCatalogMtimeMs) return;
      const list = JSON.parse(fs.readFileSync(CATALOG_JSON_PATH, 'utf8')) as Array<{
        tmdbId?: number;
        imdbId?: string;
        title?: string;
        description?: string;
        releaseYear?: number;
        posterUrl?: string;
        durationSeconds?: number;
        authorOrCreator?: string;
        genres?: string[];
        universalUrl?: string;
      }>;
      if (Array.isArray(list)) {
        const nextIndex: CatalogSearchCard[] = [];
        for (const item of list) {
          const itemId = item?.tmdbId ? `u_${item.tmdbId}` : '';
          const u = typeof item?.universalUrl === 'string' ? item.universalUrl.trim() : '';
          if (itemId && u) {
            itemUniversalUrlMap.set(itemId, u);
          }
          if (item?.tmdbId && item?.title) {
            nextIndex.push({
              id: itemId,
              title: String(item.title),
              description: String(item.description || ''),
              category: 'movie',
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
              tmdbId: Number(item.tmdbId),
              tmdbMediaType: 'movie',
              createdBy: '',
            });
          }
        }
        catalogSearchIndex = nextIndex;
      }
      lastLoadedCatalogMtimeMs = stat.mtimeMs;
    } catch {
      // Ignore if file missing
    }
  }
  refreshUniversalCacheFromCatalogDisk(true);

  app.get('/api/catalog/search', (req, res) => {
    refreshUniversalCacheFromCatalogDisk(false);
    const q = String(req.query.q || '').trim().toLowerCase();
    const genre = String(req.query.genre || '').trim().toLowerCase();
    const limitNum = Math.min(80, Math.max(1, Number(req.query.limit || 48) || 48));

    if (!q && (!genre || genre === 'all')) {
      res.json({ items: catalogSearchIndex.slice(0, limitNum) });
      return;
    }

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

    res.json({ items: matched });
  });

  const hlsMasterManifestCache = new Map<
    string,
    {
      text: string;
      finalUrl: string;
      contentType: string | null;
      allowDirectCors: boolean;
      referer: string;
      cachedAt: number;
    }
  >();
  const HLS_MANIFEST_CACHE_TTL_MS = 30 * 1000;

  async function resolveFreshUniversalStream(
    universalUrl: string,
    forceRefresh = false,
    mediaId = ''
  ): Promise<string | null> {
    const cleanUrl = universalUrl.trim();
    if (!cleanUrl && !mediaId) return null;

    if (!forceRefresh && cleanUrl) {
      const cached = universalStreamCache.get(cleanUrl);
      if (cached?.streamUrl && Date.now() - cached.updatedAt < STREAM_CACHE_TTL_MS) {
        return cached.streamUrl;
      }
    }

    // Check Supabase before attempting headless Chromium extraction
    const sbHit = await lookupStreamInSupabase(mediaId, cleanUrl || undefined);
    if (sbHit?.streamUrl) {
      const prev = cleanUrl ? universalStreamCache.get(cleanUrl)?.streamUrl : '';
      if (!forceRefresh || sbHit.streamUrl !== prev) {
        cacheResolvedStream(mediaId, sbHit.streamUrl, sbHit.universalUrl || cleanUrl);
        return sbHit.streamUrl;
      }
    }

    if (!cleanUrl || !extractStreamsWithHeadlessBrowser) {
      return sbHit?.streamUrl || null;
    }

    const existingPromise = universalExtractInFlight.get(cleanUrl);
    if (existingPromise) {
      return existingPromise;
    }

    const job = (async (): Promise<string | null> => {
      try {
        const safeUrl = validatePublicUrl(cleanUrl, false).toString();
        const ranked = await extractStreamsWithHeadlessBrowser(safeUrl);
        const bestUrl = ranked[0]?.url || '';
        if (bestUrl) {
          cacheResolvedStream(mediaId, bestUrl, cleanUrl);
          return bestUrl;
        }
        return sbHit?.streamUrl || null;
      } catch {
        return sbHit?.streamUrl || null;
      } finally {
        universalExtractInFlight.delete(cleanUrl);
      }
    })();

    universalExtractInFlight.set(cleanUrl, job);
    return job;
  }

  async function probeUpstreamCandidate(
    candidateUrl: string,
    signal: AbortSignal,
    universalUrl?: string
  ): Promise<{
    upstream: Response;
    finalUrl: string;
    forcedNoRange: boolean;
    invalidHlsManifest?: boolean;
    usedReferer?: string;
  }> {
    const resolvedRef = resolveUpstreamReferer(candidateUrl, universalUrl);
    const baseHeaders = buildUpstreamHeaders(candidateUrl, universalUrl);

    if (detectFormatFromHints(candidateUrl, null) === 'hls') {
      let { response: upstream, finalUrl } = await safeFetchWithRedirects(candidateUrl, {
        method: 'GET',
        headers: baseHeaders,
        signal,
      });
      let usedReferer = baseHeaders.Referer || '';

      // If non-sleepy.lat CDN rejected Referer with 403, retry without Referer
      if (upstream.status === 403 && usedReferer && !/\.?sleepy\.lat$/i.test(new URL(candidateUrl).hostname)) {
        await upstream.body?.cancel().catch(() => {});
        const noRefAttempt = await safeFetchWithRedirects(candidateUrl, {
          method: 'GET',
          headers: buildUpstreamHeaders(candidateUrl, universalUrl, { skipReferer: true }),
          signal,
        });
        upstream = noRefAttempt.response;
        finalUrl = noRefAttempt.finalUrl;
        usedReferer = '';
      }

      const ct = upstream.headers.get('content-type');
      if (upstream.ok && !(ct || '').toLowerCase().includes('text/html')) {
        const text = await upstream.text().catch(() => '');
        if (text.trimStart().startsWith('#EXTM3U') && text.length <= 2 * 1024 * 1024) {
          const corsHeader = (upstream.headers.get('access-control-allow-origin') || '').trim();
          const allowDirectCors = corsHeader === '*' || corsHeader.length > 0;
          const entry = {
            text,
            finalUrl,
            contentType: ct,
            allowDirectCors,
            referer: usedReferer,
            cachedAt: Date.now(),
          };
          hlsMasterManifestCache.set(candidateUrl, entry);
          hlsMasterManifestCache.set(finalUrl, entry);
          return { upstream, finalUrl, forcedNoRange: true, usedReferer };
        }
        return { upstream, finalUrl, forcedNoRange: true, invalidHlsManifest: true, usedReferer };
      }

      return { upstream, finalUrl, forcedNoRange: true, usedReferer };
    }

    const isPresignedS3 = /X-Amz-|r2\.cloudflarestorage\.com|amazonaws\.com/i.test(candidateUrl);

    if (isPresignedS3) {
      let { response: upstream, finalUrl } = await safeFetchWithRedirects(candidateUrl, {
        method: 'HEAD',
        headers: {},
        signal,
      });
      if (upstream.status === 405 || upstream.status === 501 || upstream.status === 400) {
        await upstream.body?.cancel().catch(() => {});
        const getAttempt = await safeFetchWithRedirects(candidateUrl, {
          method: 'GET',
          headers: {},
          signal,
        });
        upstream = getAttempt.response;
        finalUrl = getAttempt.finalUrl;
      }
      return { upstream, finalUrl, forcedNoRange: false, usedReferer: '' };
    }

    // Non-presigned progressive streams (MP4/MKV/WebM/Audio/PDF):
    // Probe with GET Range: bytes=0-1 directly (many Cloudflare workers like nap.sleepy.lat hang on HEAD)
    let { response: upstream, finalUrl } = await safeFetchWithRedirects(candidateUrl, {
      method: 'GET',
      headers: buildUpstreamHeaders(candidateUrl, universalUrl, {
        range: 'bytes=0-1',
        referer: resolvedRef,
      }),
      signal,
    });
    let usedReferer = resolvedRef;

    let forcedNoRange = false;
    if (upstream.status === 403 || upstream.status === 416) {
      await upstream.body?.cancel().catch(() => {});
      const plainAttempt = await safeFetchWithRedirects(finalUrl, {
        method: 'GET',
        headers: buildUpstreamHeaders(finalUrl, universalUrl, { referer: resolvedRef }),
        signal,
      });
      upstream = plainAttempt.response;
      finalUrl = plainAttempt.finalUrl;
      if (plainAttempt.response.ok) {
        forcedNoRange = true;
      }
    }

    if (
      upstream.status === 403 &&
      usedReferer &&
      !/\.?sleepy\.lat$/i.test(new URL(candidateUrl).hostname)
    ) {
      await upstream.body?.cancel().catch(() => {});
      const noRefAttempt = await safeFetchWithRedirects(candidateUrl, {
        method: 'GET',
        headers: buildUpstreamHeaders(candidateUrl, universalUrl, {
          range: 'bytes=0-1',
          skipReferer: true,
        }),
        signal,
      });
      upstream = noRefAttempt.response;
      finalUrl = noRefAttempt.finalUrl;
      usedReferer = '';
    }

    return { upstream, finalUrl, forcedNoRange, usedReferer };
  }

  function isUpstreamFailureOrHtml(
    upstream: Response,
    _finalUrl: string,
    invalidHlsManifest = false
  ): boolean {
    if (invalidHlsManifest) return true;
    if (!upstream.ok && upstream.status !== 206) return true;
    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    return ct.includes('text/html');
  }

  async function resolveStreamRecordForRequest(
    mediaId: string,
    universalUrlInput: string,
    forceRefresh: boolean
  ): Promise<{ streamUrl: string; universalUrl: string }> {
    refreshUniversalCacheFromCatalogDisk(false);
    const universalUrl =
      universalUrlInput || (mediaId && itemUniversalUrlMap.get(mediaId)) || '';
    const now = Date.now();

    if (!forceRefresh) {
      const itemHit = mediaId ? itemStreamCache.get(mediaId) : undefined;
      if (itemHit?.streamUrl && now - itemHit.updatedAt < STREAM_CACHE_TTL_MS) {
        return {
          streamUrl: itemHit.streamUrl,
          universalUrl: itemHit.universalUrl || universalUrl,
        };
      }
      const univHit = universalUrl ? universalStreamCache.get(universalUrl) : undefined;
      if (univHit?.streamUrl && now - univHit.updatedAt < STREAM_CACHE_TTL_MS) {
        return {
          streamUrl: univHit.streamUrl,
          universalUrl,
        };
      }
    }

    // Query Supabase external stream store (authoritative source written by GitHub Actions)
    if (mediaId || universalUrl) {
      const sbHit = await lookupStreamInSupabase(mediaId, universalUrl || undefined);
      if (sbHit?.streamUrl) {
        const finalUniv = sbHit.universalUrl || universalUrl;
        cacheResolvedStream(mediaId, sbHit.streamUrl, finalUniv);
        return {
          streamUrl: sbHit.streamUrl,
          universalUrl: finalUniv,
        };
      }
    }

    if (forceRefresh && universalUrl && extractStreamsWithHeadlessBrowser) {
      const extracted = await resolveFreshUniversalStream(universalUrl, true, mediaId);
      if (extracted) {
        return { streamUrl: extracted, universalUrl };
      }
    }

    // Stale memory fallback only if Supabase didn't answer
    const staleItemHit = mediaId ? itemStreamCache.get(mediaId) : undefined;
    if (staleItemHit?.streamUrl) {
      return {
        streamUrl: staleItemHit.streamUrl,
        universalUrl: staleItemHit.universalUrl || universalUrl,
      };
    }
    const staleUnivHit = universalUrl ? universalStreamCache.get(universalUrl) : undefined;
    if (staleUnivHit?.streamUrl) {
      return { streamUrl: staleUnivHit.streamUrl, universalUrl };
    }

    return { streamUrl: '', universalUrl };
  }

  // --- Universal Streaming Engine: Probe Format & HTTP Range Support ---
  app.get('/api/stream/probe', async (req, res) => {
    if (isBlockedExtractionRequest(req)) {
      res.status(403).json({ status: 'error', error: 'Direct stream extraction is blocked.' });
      return;
    }

    const rawRefToken = typeof req.query.ref === 'string' ? req.query.ref : '';
    const mediaId = typeof req.query.mediaId === 'string' ? req.query.mediaId.trim() : '';
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const episodeId = typeof req.query.episodeId === 'string' ? req.query.episodeId : undefined;
    const queryUniversalUrl =
      typeof req.query.universalUrl === 'string' ? req.query.universalUrl.trim() : '';
    const forceRefresh = req.query.refresh === '1';

    let userUid = '';
    let isUserAdmin = false;
    const token = extractBearerToken(req);
    if (token) {
      try {
        const u = await verifyFirebaseUserToken(token);
        userUid = u.uid;
        isUserAdmin = u.isAdmin;
      } catch {}
    }

    if (mediaId && !isUserAdmin) {
      const access = premiumManager.checkContentAccess(mediaId, category, episodeId, userUid);
      if (!access.allowed) {
        res.status(403).json({
          status: 'error',
          error: 'PREMIUM_REQUIRED',
          message: access.reason || 'This title requires an active AIT Premium tier pass.',
          requiredTier: access.requiredTier,
        });
        return;
      }

      if (userUid) {
        const quota = premiumManager.checkDailyQuota(userUid, mediaId);
        if (!quota.allowed) {
          res.status(403).json({
            status: 'error',
            error: 'DAILY_LIMIT_EXCEEDED',
            message: quota.error || 'Daily watch limit reached.',
          });
          return;
        }
      }
    }

    let refToken = rawRefToken;
    let sealed = unsealToken<SealedSourcePayload>(refToken);

    // Support probing directly by mediaId (or universalUrl) when Supabase stream_ref is null
    if (!sealed && (mediaId || queryUniversalUrl)) {
      const resolved = await resolveStreamRecordForRequest(
        mediaId,
        queryUniversalUrl,
        forceRefresh
      );
      if (resolved.streamUrl || resolved.universalUrl) {
        sealed = {
          mediaUrl: resolved.streamUrl,
          embedUrl: '',
          subtitleUrl: '',
          ...(resolved.universalUrl ? { universalUrl: resolved.universalUrl } : {}),
          sourceType: 'direct',
          iat: Date.now(),
        };
        refToken = sealToken(sealed);
      }
    }

    if (!sealed) {
      res.status(400).json({
        status: 'error',
        error: 'Stream reference is invalid or not found yet.',
      });
      return;
    }

    const playbackTicket = mintPlaybackTicket(refToken, String(req.headers['user-agent'] || ''));

    const unwrappedEmbed =
      sealed.sourceType === 'embed' && !sealed.mediaUrl && sealed.embedUrl
        ? unwrapWrapperPlayerUrl(sealed.embedUrl)
        : '';
    const isUnwrappedEmbedStream = Boolean(
      sealed.embedUrl && unwrappedEmbed && unwrappedEmbed !== sealed.embedUrl
    );

    if (
      sealed.sourceType === 'embed' &&
      !sealed.mediaUrl &&
      !sealed.universalUrl &&
      sealed.embedUrl &&
      !isUnwrappedEmbedStream
    ) {
      if (mediaId && userUid && !isUserAdmin) {
        const quota = premiumManager.recordMediaPlayback(userUid, mediaId, category);
        if (!quota.allowed) {
          res.status(403).json({
            status: 'error',
            error: 'DAILY_LIMIT_EXCEEDED',
            message: quota.error || 'Daily watch limit reached.',
          });
          return;
        }
      }
      res.json({
        status: 'ready',
        format: 'embed',
        rangeSupported: false,
        embedUrl: sealed.embedUrl,
        streamRef: refToken,
        playbackTicket,
      });
      return;
    }

    let didRefreshUniversal = false;
    let targetUrl = '';
    const effectiveUniversalUrl =
      sealed.universalUrl || queryUniversalUrl || (mediaId && itemUniversalUrlMap.get(mediaId)) || '';

    if (sealed.sourceType !== 'embed' && (effectiveUniversalUrl || mediaId)) {
      const resolved = await resolveStreamRecordForRequest(
        mediaId,
        effectiveUniversalUrl,
        forceRefresh
      );
      if (resolved.streamUrl) {
        targetUrl = resolved.streamUrl;
        if (forceRefresh) didRefreshUniversal = true;
      } else if (sealed.mediaUrl) {
        targetUrl = unwrapWrapperPlayerUrl(sealed.mediaUrl);
      } else if (effectiveUniversalUrl) {
        didRefreshUniversal = true;
        targetUrl = (await resolveFreshUniversalStream(effectiveUniversalUrl, false, mediaId)) || '';
      }
    } else {
      const rawTargetUrl = isUnwrappedEmbedStream ? unwrappedEmbed : sealed.mediaUrl || sealed.embedUrl;
      targetUrl = rawTargetUrl ? unwrapWrapperPlayerUrl(rawTargetUrl) : '';
    }

    if (!targetUrl) {
      res.status(404).json({
        status: 'error',
        error: effectiveUniversalUrl
          ? 'No extracted stream link found yet for this title. Please retry shortly.'
          : 'No playable URL configured.',
      });
      return;
    }

    // Ensure returned streamRef reflects latest resolved targetUrl + universalUrl
    if (targetUrl !== sealed.mediaUrl || (effectiveUniversalUrl && !sealed.universalUrl)) {
      const updatedPayload: SealedSourcePayload = {
        ...sealed,
        mediaUrl: targetUrl,
        ...(effectiveUniversalUrl ? { universalUrl: effectiveUniversalUrl } : {}),
      };
      refToken = sealToken(updatedPayload);
    }
    const finalPlaybackTicket = mintPlaybackTicket(
      refToken,
      String(req.headers['user-agent'] || '')
    );

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      let probeAttempt: {
        upstream: Response;
        finalUrl: string;
        forcedNoRange: boolean;
        invalidHlsManifest?: boolean;
        usedReferer?: string;
      } | null = null;
      let probeErr: unknown = null;
      try {
        probeAttempt = await probeUpstreamCandidate(
          targetUrl,
          controller.signal,
          effectiveUniversalUrl
        );
      } catch (err) {
        probeErr = err;
      }

      if (
        effectiveUniversalUrl &&
        sealed.sourceType !== 'embed' &&
        !didRefreshUniversal &&
        (!probeAttempt ||
          isUpstreamFailureOrHtml(
            probeAttempt.upstream,
            probeAttempt.finalUrl,
            probeAttempt.invalidHlsManifest
          ))
      ) {
        clearTimeout(timeoutId);
        hlsMasterManifestCache.delete(targetUrl);
        if (probeAttempt) {
          hlsMasterManifestCache.delete(probeAttempt.finalUrl);
          await probeAttempt.upstream.body?.cancel().catch(() => {});
        }
        didRefreshUniversal = true;
        const refreshedUrl = await resolveFreshUniversalStream(effectiveUniversalUrl, true, mediaId);
        if (refreshedUrl && refreshedUrl !== targetUrl) {
          targetUrl = refreshedUrl;
          refToken = sealToken({
            ...sealed,
            mediaUrl: refreshedUrl,
            universalUrl: effectiveUniversalUrl,
          });
          probeErr = null;
          const retryController = new AbortController();
          const retryTimer = setTimeout(() => retryController.abort(), 15000);
          try {
            probeAttempt = await probeUpstreamCandidate(
              refreshedUrl,
              retryController.signal,
              effectiveUniversalUrl
            );
          } finally {
            clearTimeout(retryTimer);
          }
        }
      }

      if (!probeAttempt) {
        throw probeErr || new Error('Failed to probe external media source.');
      }

      const { upstream, finalUrl, forcedNoRange } = probeAttempt;

      if (!upstream.ok && upstream.status !== 206) {
        let upstreamMessage = '';
        try {
          const snippet = (await upstream.text()).slice(0, 1500).trim();
          if (snippet.startsWith('{')) {
            const parsed = JSON.parse(snippet) as {
              error?: { message?: string } | string;
              message?: string;
            };
            upstreamMessage =
              (typeof parsed.error === 'object' ? parsed.error?.message : parsed.error) ||
              parsed.message ||
              '';
          }
        } catch {}
        await upstream.body?.cancel().catch(() => {});
        const defaultMsg =
          upstream.status === 401 || upstream.status === 403
            ? 'External stream URL returned HTTP 403 (link expired or origin blocked).'
            : `External source returned HTTP ${upstream.status}.`;
        res.status(upstream.status === 401 || upstream.status === 403 ? 403 : 502).json({
          status: 'error',
          statusCode: upstream.status,
          error: upstreamMessage || defaultMsg,
        });
        return;
      }

      await upstream.body?.cancel().catch(() => {});

      const ct = upstream.headers.get('content-type');
      const cd = upstream.headers.get('content-disposition') || '';
      const cdLower = cd.toLowerCase();
      const acceptRanges = (upstream.headers.get('accept-ranges') || '').toLowerCase();
      const contentRange = upstream.headers.get('content-range');
      const contentLength = upstream.headers.get('content-length');

      if (ct && ct.toLowerCase().includes('text/html') && !finalUrl.toLowerCase().includes('.m3u8')) {
        res.status(415).json({
          status: 'error',
          error: 'Source URL returned an HTML webpage instead of a streamable media file.',
        });
        return;
      }

      const detectedFormat = detectFormatFromHints(finalUrl, ct, cd);
      let rangeSupported = !forcedNoRange && (upstream.status === 206 || acceptRanges.includes('bytes'));

      if (
        detectedFormat !== 'hls' &&
        detectedFormat !== 'pdf' &&
        !forcedNoRange &&
        !rangeSupported &&
        upstream.status === 200
      ) {
        const rangeCtrl = new AbortController();
        const rangeTimer = setTimeout(() => rangeCtrl.abort(), 2500);
        try {
          const rangeCheck = await safeFetchWithRedirects(finalUrl, {
            method: 'GET',
            headers: buildUpstreamHeaders(finalUrl, effectiveUniversalUrl, { range: 'bytes=0-1' }),
            signal: rangeCtrl.signal,
          });
          rangeSupported =
            rangeCheck.response.status === 206 ||
            (rangeCheck.response.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');
          await rangeCheck.response.body?.cancel().catch(() => {});
          rangeCtrl.abort();
        } catch {
        } finally {
          clearTimeout(rangeTimer);
        }
      }

      let totalBytes: number | null = null;
      if (contentRange) {
        const m = contentRange.match(/\/(\d+)$/);
        if (m) totalBytes = Number(m[1]);
      } else if (contentLength) {
        totalBytes = Number(contentLength);
      }

      if (
        detectedFormat === 'mkv' ||
        (detectedFormat === 'unknown' && category !== 'pdf' && category !== 'music') ||
        (detectedFormat === 'mp4' && !rangeSupported)
      ) {
        const probeInfo = await inspectMediaWithFfprobe(finalUrl, effectiveUniversalUrl);
        if (probeInfo.needsRemux) {
          res.json({
            status: 'ready',
            format: 'mp4',
            transcoded: true,
            rangeSupported: false,
            seekSupported: rangeSupported,
            durationSeconds: probeInfo.durationSeconds,
            forcedAttachment: cdLower.includes('attachment'),
            contentType: 'video/mp4',
            totalBytes: null,
            hasSubtitle: Boolean(sealed.subtitleUrl),
            streamRef: refToken,
            playbackTicket: finalPlaybackTicket,
          });
          return;
        }
        res.json({
          status: 'ready',
          format: detectedFormat === 'unknown' ? 'mp4' : detectedFormat,
          rangeSupported,
          seekSupported: rangeSupported,
          durationSeconds: probeInfo.durationSeconds,
          forcedAttachment: cdLower.includes('attachment'),
          contentType: inferInlineContentType(finalUrl, ct, cd),
          totalBytes,
          hasSubtitle: Boolean(sealed.subtitleUrl),
          streamRef: refToken,
          playbackTicket: finalPlaybackTicket,
        });
        return;
      }

      res.json({
        status: 'ready',
        format: detectedFormat,
        rangeSupported,
        seekSupported: rangeSupported,
        forcedAttachment: cdLower.includes('attachment'),
        contentType: inferInlineContentType(finalUrl, ct, cd),
        totalBytes,
        hasSubtitle: Boolean(sealed.subtitleUrl),
        streamRef: refToken,
        playbackTicket: finalPlaybackTicket,
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.name === 'AbortError'
          ? 'Timed out probing external media source.'
          : err instanceof Error
          ? err.message
          : 'Failed to probe external media source.';
      res.status(502).json({ status: 'error', error: msg });
    } finally {
      clearTimeout(timeoutId);
    }
  });

  // --- Universal Streaming Engine: Progressive Range & HLS Proxy ---
  app.get('/api/stream/play', async (req, res) => {
    const refToken = typeof req.query.ref === 'string' ? req.query.ref : '';
    const playbackTicket = typeof req.query.pt === 'string' ? req.query.pt : '';
    const mediaId = typeof req.query.mediaId === 'string' ? req.query.mediaId.trim() : '';
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const episodeId = typeof req.query.episodeId === 'string' ? req.query.episodeId : undefined;
    const ua = String(req.headers['user-agent'] || '');

    if (!refToken || !playbackTicket || !verifyPlaybackTicket(playbackTicket, refToken, ua)) {
      res.status(403).json({ error: 'Playback session invalid or expired. Reload player to watch.' });
      return;
    }

    if (isBlockedExtractionRequest(req, { allowIframeDest: category === 'pdf' })) {
      res.status(403).json({ error: 'Direct stream extraction is blocked.' });
      return;
    }

    let userUid = '';
    let isUserAdmin = false;
    const token = extractBearerToken(req);
    if (token) {
      try {
        const u = await verifyFirebaseUserToken(token);
        userUid = u.uid;
        isUserAdmin = u.isAdmin;
      } catch {}
    }

    if (mediaId && !isUserAdmin) {
      const access = premiumManager.checkContentAccess(mediaId, category, episodeId, userUid);
      if (!access.allowed) {
        res.status(403).json({
          error: 'PREMIUM_REQUIRED',
          message: access.reason || 'This title requires an active AIT Premium tier pass.',
          requiredTier: access.requiredTier,
        });
        return;
      }

      if (userUid) {
        const quota = premiumManager.recordMediaPlayback(userUid, mediaId, category);
        if (!quota.allowed) {
          res.status(403).json({
            error: 'DAILY_LIMIT_EXCEEDED',
            message: quota.error || 'You have reached your daily watch limit.',
          });
          return;
        }
      }
    }

    const sealed = unsealToken<SealedSourcePayload>(refToken);
    if (!sealed || (!sealed.mediaUrl && !sealed.embedUrl && !sealed.universalUrl)) {
      res.status(400).json({ error: 'Invalid or expired stream token.' });
      return;
    }
    const secFetchDest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
    if (secFetchDest === 'iframe' && category !== 'pdf' && sealed.sourceType !== 'pdf') {
      res.status(403).json({ error: 'Direct frame extraction is blocked.' });
      return;
    }

    let targetUrl = '';
    const effectiveUniversalUrl =
      sealed.universalUrl || (mediaId && itemUniversalUrlMap.get(mediaId)) || '';

    if (sealed.mediaUrl) {
      targetUrl = unwrapWrapperPlayerUrl(sealed.mediaUrl);
    } else if (sealed.sourceType !== 'embed' && (effectiveUniversalUrl || mediaId)) {
      const resolved = await resolveStreamRecordForRequest(mediaId, effectiveUniversalUrl, false);
      targetUrl = resolved.streamUrl;
    } else {
      targetUrl = unwrapWrapperPlayerUrl(sealed.embedUrl);
    }

    if (!targetUrl) {
      res.status(404).json({ error: 'No active playable stream URL could be resolved.' });
      return;
    }

    const wantTranscode = req.query.transcode === '1';
    const startSec = Math.max(0, Number(req.query.start) || 0);

    // Live FFmpeg remux / transcode pipeline (only when ffprobe/ffmpeg exist on full Node server)
    const cachedProbe = ffprobeCache.get(targetUrl);
    if (!IS_SERVERLESS && (wantTranscode || cachedProbe?.needsRemux)) {
      try {
        if (effectiveUniversalUrl && sealed.sourceType !== 'embed') {
          try {
            const quickCheck = await probeUpstreamCandidate(
              targetUrl,
              AbortSignal.timeout(6000),
              effectiveUniversalUrl
            );
            const expired = isUpstreamFailureOrHtml(
              quickCheck.upstream,
              quickCheck.finalUrl,
              quickCheck.invalidHlsManifest
            );
            await quickCheck.upstream.body?.cancel().catch(() => {});
            if (expired) {
              const fresh = await resolveFreshUniversalStream(effectiveUniversalUrl, true, mediaId);
              if (fresh) targetUrl = fresh;
            }
          } catch {
            const fresh = await resolveFreshUniversalStream(effectiveUniversalUrl, true, mediaId);
            if (fresh) targetUrl = fresh;
          }
        }
        validatePublicUrl(targetUrl, false);
        const probeInfo =
          ffprobeCache.get(targetUrl) ||
          (await inspectMediaWithFfprobe(targetUrl, effectiveUniversalUrl));

        const refHdr = resolveUpstreamReferer(targetUrl, effectiveUniversalUrl);
        const ffArgs: string[] = [
          '-hide_banner',
          '-loglevel',
          'error',
          '-user_agent',
          BROWSER_UA,
          ...(refHdr ? ['-headers', `Referer: ${refHdr}\r\n`] : []),
          '-probesize',
          '1000000',
          '-analyzeduration',
          '1000000',
        ];
        if (startSec > 0) {
          ffArgs.push('-ss', String(startSec));
        }
        ffArgs.push('-i', targetUrl, '-map', '0:v:0', '-map', '0:a:0?');

        if (!probeInfo.needsVideoTranscode && probeInfo.videoCodec === 'h264') {
          ffArgs.push('-c:v', 'copy');
        } else {
          ffArgs.push(
            '-vf',
            "scale='min(720,iw)':-2",
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-tune',
            'zerolatency',
            '-profile:v',
            'main',
            '-crf',
            '24',
            '-pix_fmt',
            'yuv420p',
            '-g',
            '48',
            '-keyint_min',
            '24',
            '-sc_threshold',
            '0'
          );
        }

        if (!probeInfo.needsAudioTranscode && (probeInfo.audioCodec === 'aac' || probeInfo.audioCodec === 'mp3')) {
          ffArgs.push('-c:a', 'copy');
        } else {
          ffArgs.push('-c:a', 'aac', '-ac', '2', '-b:a', '160k');
        }

        ffArgs.push(
          '-f',
          'mp4',
          '-movflags',
          'frag_keyframe+empty_moov+default_base_moof',
          '-frag_duration',
          '1000000',
          'pipe:1'
        );

        res.status(200);
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Accept-Ranges', 'none');
        applyStreamSecurityHeaders(res);

        const ffProc = spawn('ffmpeg', ffArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        let killed = false;
        const stopFfmpeg = () => {
          if (killed) return;
          killed = true;
          try {
            ffProc.kill('SIGTERM');
          } catch {}
          setTimeout(() => {
            try {
              ffProc.kill('SIGKILL');
            } catch {}
          }, 1000);
        };

        res.on('close', () => {
          if (!res.writableEnded) stopFfmpeg();
        });

        ffProc.stdout.pipe(res);
        ffProc.on('error', () => {
          if (!res.headersSent) res.status(502).end();
          else res.end();
        });
        ffProc.on('close', () => {
          if (!res.writableEnded) res.end();
        });
        return;
      } catch (err) {
        if (!res.headersSent) {
          res.status(502).json({
            error: err instanceof Error ? err.message : 'Failed to transcode media stream.',
          });
        }
        return;
      }
    }

    // Fast serve HLS master playlist cached during /api/stream/probe
    if (!wantTranscode) {
      const cachedHls = hlsMasterManifestCache.get(targetUrl);
      if (cachedHls && Date.now() - cachedHls.cachedAt < HLS_MANIFEST_CACHE_TTL_MS) {
        const rewritten = rewriteHlsPlaylist(
          cachedHls.text,
          cachedHls.finalUrl,
          ua,
          cachedHls.allowDirectCors,
          cachedHls.referer
        );
        res.status(200);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        applyStreamSecurityHeaders(res);
        res.send(rewritten);
        return;
      }
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const reqRange = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      let upstream: Response | null = null;
      let finalUrl = targetUrl;
      let usedReferer = resolveUpstreamReferer(targetUrl, effectiveUniversalUrl);

      try {
        const initialAttempt = await safeFetchWithRedirects(targetUrl, {
          method: 'GET',
          headers: buildUpstreamHeaders(targetUrl, effectiveUniversalUrl, { range: reqRange }),
          signal: controller.signal,
        });
        upstream = initialAttempt.response;
        finalUrl = initialAttempt.finalUrl;

        // Retry without Range header if upstream rejects ranged requests with 403/416 (keep Referer!)
        if ((upstream.status === 403 || upstream.status === 416) && reqRange) {
          await upstream.body?.cancel().catch(() => {});
          const retry = await safeFetchWithRedirects(finalUrl, {
            method: 'GET',
            headers: buildUpstreamHeaders(finalUrl, effectiveUniversalUrl),
            signal: controller.signal,
          });
          upstream = retry.response;
          finalUrl = retry.finalUrl;
        }

        // If non-sleepy.lat host rejected Referer, retry without Referer
        if (
          upstream.status === 403 &&
          usedReferer &&
          !/\.?sleepy\.lat$/i.test(new URL(targetUrl).hostname)
        ) {
          await upstream.body?.cancel().catch(() => {});
          const noRefRetry = await safeFetchWithRedirects(finalUrl, {
            method: 'GET',
            headers: buildUpstreamHeaders(finalUrl, effectiveUniversalUrl, {
              range: reqRange,
              skipReferer: true,
            }),
            signal: controller.signal,
          });
          upstream = noRefRetry.response;
          finalUrl = noRefRetry.finalUrl;
          usedReferer = '';
        }
      } catch (initialErr) {
        if (!effectiveUniversalUrl || sealed.sourceType === 'embed') {
          throw initialErr;
        }
        upstream = null;
      }

      if (
        effectiveUniversalUrl &&
        sealed.sourceType !== 'embed' &&
        (!upstream || isUpstreamFailureOrHtml(upstream, finalUrl))
      ) {
        hlsMasterManifestCache.delete(targetUrl);
        hlsMasterManifestCache.delete(finalUrl);
        if (upstream) {
          await upstream.body?.cancel().catch(() => {});
        }
        const refreshedUrl = await resolveFreshUniversalStream(effectiveUniversalUrl, true, mediaId);
        if (refreshedUrl && refreshedUrl !== targetUrl) {
          targetUrl = refreshedUrl;
          usedReferer = resolveUpstreamReferer(refreshedUrl, effectiveUniversalUrl);
          const refreshedResp = await safeFetchWithRedirects(refreshedUrl, {
            method: 'GET',
            headers: buildUpstreamHeaders(refreshedUrl, effectiveUniversalUrl, { range: reqRange }),
            signal: controller.signal,
          });
          upstream = refreshedResp.response;
          finalUrl = refreshedResp.finalUrl;
        }
      }

      if (!upstream) {
        throw new Error('Failed to fetch upstream media stream.');
      }

      clearTimeout(timeoutId);

      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {});
        res.status(upstream.status === 401 || upstream.status === 403 ? 403 : 502).json({
          error: `Upstream source returned HTTP ${upstream.status}.`,
        });
        return;
      }

      const ct = upstream.headers.get('content-type');
      const cd = upstream.headers.get('content-disposition');
      if (ct && ct.toLowerCase().includes('text/html') && !finalUrl.toLowerCase().includes('.m3u8')) {
        await upstream.body?.cancel().catch(() => {});
        res.status(415).json({ error: 'External URL points to an HTML page, not a playable stream.' });
        return;
      }

      const format = detectFormatFromHints(finalUrl, ct, cd);

      if (format === 'hls') {
        let text = await upstream.text();
        if (!text.trimStart().startsWith('#EXTM3U') && effectiveUniversalUrl && sealed.sourceType !== 'embed') {
          const refreshedUrl = await resolveFreshUniversalStream(effectiveUniversalUrl, true, mediaId);
          if (refreshedUrl) {
            const refreshedResp = await safeFetchWithRedirects(refreshedUrl, {
              method: 'GET',
              headers: buildUpstreamHeaders(refreshedUrl, effectiveUniversalUrl),
              signal: AbortSignal.timeout(15000),
            });
            if (refreshedResp.response.ok) {
              const refreshedText = await refreshedResp.response.text();
              if (refreshedText.trimStart().startsWith('#EXTM3U')) {
                text = refreshedText;
                finalUrl = refreshedResp.finalUrl;
              }
            } else {
              await refreshedResp.response.body?.cancel().catch(() => {});
            }
          }
        }
        if (text.length > 2 * 1024 * 1024) {
          res.status(413).json({ error: 'HLS manifest exceeded maximum allowed size.' });
          return;
        }
        const corsHeader = (upstream.headers.get('access-control-allow-origin') || '').trim();
        const allowDirectCors = corsHeader === '*' || corsHeader.length > 0;
        if (text.trimStart().startsWith('#EXTM3U')) {
          const entry = {
            text,
            finalUrl,
            contentType: ct,
            allowDirectCors,
            referer: usedReferer,
            cachedAt: Date.now(),
          };
          hlsMasterManifestCache.set(targetUrl, entry);
          hlsMasterManifestCache.set(finalUrl, entry);
        }
        const rewritten = rewriteHlsPlaylist(text, finalUrl, ua, allowDirectCors, usedReferer);
        res.status(200);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        applyStreamSecurityHeaders(res);
        res.send(rewritten);
        return;
      }

      // Progressive Binary Stream (HTTP 206 Partial Content / 200 OK)
      const contentType = inferInlineContentType(finalUrl, ct, cd);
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
    } catch (err) {
      clearTimeout(timeoutId);
      if (!res.headersSent) {
        const msg =
          err instanceof Error && err.name === 'AbortError'
            ? 'Upstream stream timed out.'
            : err instanceof Error
            ? err.message
            : 'Streaming proxy failure.';
        res.status(502).json({ error: msg });
      }
    }
  });

  // --- HLS Segment & Child Playlist Proxy ---
  app.get('/api/stream/hls-seg', async (req, res) => {
    if (isBlockedExtractionRequest(req)) {
      res.status(403).end();
      return;
    }

    const token = typeof req.query.t === 'string' ? req.query.t : '';
    const ua = String(req.headers['user-agent'] || '');
    const sealed = unsealToken<{ url: string; uaHash?: string; exp?: number; referer?: string }>(token);
    if (!sealed?.url) {
      res.status(403).json({ error: 'Invalid HLS segment token.' });
      return;
    }
    if (typeof sealed.exp === 'number' && sealed.exp <= Date.now()) {
      res.status(403).json({ error: 'Expired HLS segment token.' });
      return;
    }
    if (
      sealed.uaHash &&
      sealed.uaHash !== computeUaHash(ua) &&
      !ua.toLowerCase().includes('applecoremedia/')
    ) {
      res.status(403).json({ error: 'Session mismatch on HLS segment.' });
      return;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const headers = buildUpstreamHeaders(sealed.url, sealed.referer, {
        range: typeof req.headers.range === 'string' ? req.headers.range : undefined,
        referer: sealed.referer,
      });

      let { response: upstream, finalUrl } = await safeFetchWithRedirects(sealed.url, {
        method: 'GET',
        headers,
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
          headers,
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
      if (ct && ct.toLowerCase().includes('text/html') && !finalUrl.toLowerCase().includes('.m3u8')) {
        await upstream.body?.cancel().catch(() => {});
        res.status(410).json({ error: 'EXPIRED_STREAM_SEGMENT' });
        return;
      }

      if (detectFormatFromHints(finalUrl, ct) === 'hls') {
        const text = await upstream.text();
        if (!text.trimStart().startsWith('#EXTM3U')) {
          res.status(410).json({ error: 'EXPIRED_STREAM_PLAYLIST' });
          return;
        }
        res.status(200);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        applyStreamSecurityHeaders(res);
        res.send(rewriteHlsPlaylist(text, finalUrl, ua, false, sealed.referer || ''));
        return;
      }

      res.status(upstream.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', inferInlineContentType(finalUrl, ct));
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

  // --- Subtitle Proxy ---
  app.get('/api/stream/sub', async (req, res) => {
    if (isBlockedExtractionRequest(req)) {
      res.status(403).end();
      return;
    }

    const refToken = typeof req.query.ref === 'string' ? req.query.ref : '';
    const playbackTicket = typeof req.query.pt === 'string' ? req.query.pt : '';
    const ua = String(req.headers['user-agent'] || '');
    if (!refToken || !playbackTicket || !verifyPlaybackTicket(playbackTicket, refToken, ua)) {
      res.status(403).end();
      return;
    }

    const sealed = unsealToken<SealedSourcePayload>(refToken);
    if (!sealed?.subtitleUrl) {
      res.status(404).end();
      return;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    try {
      const { response: upstream, finalUrl } = await safeFetchWithRedirects(sealed.subtitleUrl, {
        method: 'GET',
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

  app.post('/api/tmdb/*', (_req, res) => {
    res.status(404).json({ error: 'TMDB has been removed in favor of OMDb. Use /api/omdb/* instead.' });
  });

  // --- OMDb Metadata Lookup Proxy ---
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

  // --- Admin Stream Extractor (requires Playwright runtime on full server) ---
  app.post('/api/admin/extract-hls', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      if (!extractStreamsWithHeadlessBrowser) {
        res.status(501).json({
          error:
            'Headless browser extraction is handled by the GitHub Actions workflow on serverless deployments.',
        });
        return;
      }

      const {
        targetUrl = '',
        force = false,
        referer = '',
        cookie = '',
      } = (req.body ?? {}) as {
        targetUrl?: string;
        force?: boolean;
        referer?: string;
        cookie?: string;
      };
      const cleanUrl = String(targetUrl).trim();
      if (!cleanUrl) {
        res.status(400).json({ error: 'Target extraction URL is required.' });
        return;
      }

      const parsed = validatePublicUrl(cleanUrl, false).toString();
      const detectedTitle = parseTitleSlugFromUniversalUrl(parsed);

      if (force) {
        universalStreamCache.delete(parsed);
      }

      const ranked = await extractStreamsWithHeadlessBrowser(parsed, {
        referer: String(referer).trim() || undefined,
        cookie: String(cookie).trim() || undefined,
      });

      if (ranked.length > 0) {
        const best = ranked[0];
        universalStreamCache.set(parsed, {
          streamUrl: best.url,
          updatedAt: Date.now(),
        });
        persistStreamCacheToDisk();
        res.json({
          streamUrl: best.url,
          format: best.format,
          detectedTitle,
          candidates: ranked.slice(0, 6).map((c) => ({
            url: c.url,
            format: c.format,
            label: c.label,
          })),
        });
        return;
      }

      res.status(404).json({
        error:
          'No playable stream (.m3u8 or video file) could be automatically extracted from this URL.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Stream extraction failed.';
      res.status(msg.includes('Admin') ? 403 : 502).json({ error: msg });
    }
  });

  app.get('/api/admin/universal-cache', async (req, res) => {
    try {
      const idToken = extractBearerToken(req);
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      const streams: Record<string, { streamUrl: string; updatedAt: number }> = {};
      for (const [key, val] of universalStreamCache.entries()) {
        if (val?.streamUrl) {
          streams[key] = { streamUrl: val.streamUrl, updatedAt: val.updatedAt };
        }
      }
      res.json({ streams });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load stream cache.';
      res.status(msg.includes('Admin') ? 403 : 401).json({ error: msg });
    }
  });

  // --- On-Demand "Load on Play" Stream Resolver (External Stream Store, ZERO Firestore Reads) ---
  app.get('/api/stream/resolve', async (req, res) => {
    try {
      const itemId = typeof req.query.id === 'string' ? req.query.id.trim() : '';
      const universalUrlInput =
        typeof req.query.universalUrl === 'string' ? req.query.universalUrl.trim() : '';
      const forceRefresh = req.query.refresh === '1';

      const { streamUrl: resolvedUrl, universalUrl: resolvedUniv } =
        await resolveStreamRecordForRequest(itemId, universalUrlInput, forceRefresh);

      if (!resolvedUrl) {
        res.status(404).json({
          found: false,
          error: 'No extracted stream link found in external stream store for this title yet.',
        });
        return;
      }

      const streamRef = sealToken({
        mediaUrl: resolvedUrl,
        embedUrl: '',
        subtitleUrl: '',
        ...(resolvedUniv ? { universalUrl: resolvedUniv } : {}),
        sourceType: 'direct',
        iat: Date.now(),
      });

      res.json({
        found: true,
        streamUrl: resolvedUrl,
        streamRef,
        universalUrl: resolvedUniv,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Stream resolution failed.';
      res.status(500).json({ found: false, error: msg });
    }
  });

  // --- External / GitHub Actions Stream Ingestion API ---
  app.post('/api/stream/ingest', async (req, res) => {
    try {
      const configuredKey = (
        process.env.EXTRACTOR_API_KEY ||
        process.env.STREAM_INGEST_KEY ||
        'ait-stream-key-2026'
      ).trim();
      const headerKey = (req.headers['x-api-key'] || req.headers['x-stream-key'] || '')
        .toString()
        .trim();
      const bearer = extractBearerToken(req);
      const queryKey = (typeof req.query.key === 'string' ? req.query.key : '').trim();

      let authorized = false;
      if (headerKey && headerKey === configuredKey) authorized = true;
      else if (bearer && bearer === configuredKey) authorized = true;
      else if (queryKey && queryKey === configuredKey) authorized = true;
      else if (bearer) {
        try {
          await verifyAdminFirebaseToken(bearer);
          authorized = true;
        } catch {}
      }

      if (!authorized) {
        res.status(401).json({
          error:
            'Unauthorized. Provide header "x-api-key: ait-stream-key-2026" or "Authorization: Bearer ait-stream-key-2026".',
        });
        return;
      }

      interface IngestStreamItem {
        id?: string;
        universalUrl: string;
        streamUrl: string;
        title?: string;
      }

      const itemsToProcess: IngestStreamItem[] = [];

      const pushEntry = (entry: Record<string, unknown>, fallbackKey?: string) => {
        const u =
          entry.universalUrl ||
          entry.targetUrl ||
          entry.url ||
          entry.pageUrl ||
          (fallbackKey && fallbackKey.startsWith('http') ? fallbackKey : '');
        const s = entry.streamUrl || entry.mediaUrl || entry.hlsUrl || entry.stream;
        const id =
          typeof entry.id === 'string'
            ? entry.id.trim()
            : typeof entry.itemId === 'string'
            ? entry.itemId.trim()
            : typeof entry.mediaId === 'string'
            ? entry.mediaId.trim()
            : fallbackKey && !fallbackKey.startsWith('http')
            ? fallbackKey
            : '';
        if (s && (u || id)) {
          itemsToProcess.push({
            id: id || undefined,
            universalUrl: String(u || ''),
            streamUrl: String(s),
            title: typeof entry.title === 'string' ? entry.title : undefined,
          });
        }
      };

      if (Array.isArray(req.body)) {
        for (const entry of req.body) {
          if (entry && typeof entry === 'object') {
            pushEntry(entry as Record<string, unknown>);
          }
        }
      } else if (req.body && typeof req.body === 'object') {
        const bodyObj = req.body as Record<string, unknown>;
        if (Array.isArray(bodyObj.streams)) {
          for (const entry of bodyObj.streams) {
            if (entry && typeof entry === 'object') {
              pushEntry(entry as Record<string, unknown>);
            }
          }
        } else if (bodyObj.streams && typeof bodyObj.streams === 'object') {
          for (const [k, v] of Object.entries(bodyObj.streams as Record<string, unknown>)) {
            if (typeof v === 'string' && v) {
              itemsToProcess.push({
                id: k.startsWith('http') ? undefined : k,
                universalUrl: k.startsWith('http') ? k : '',
                streamUrl: v,
              });
            } else if (typeof v === 'object' && v !== null) {
              pushEntry(v as Record<string, unknown>, k);
            }
          }
        } else {
          pushEntry(bodyObj);
        }
      }

      if (itemsToProcess.length === 0) {
        res.status(400).json({
          error:
            'No valid stream mapping found. Expected { id?, universalUrl?, streamUrl } or { streams: [...] }.',
        });
        return;
      }

      const savedEntries: Array<{
        id?: string;
        universalUrl?: string;
        streamUrl: string;
        streamRef: string;
        title?: string;
      }> = [];

      const now = Date.now();
      for (const item of itemsToProcess) {
        try {
          const cleanStream = validatePublicUrl(item.streamUrl.trim(), false).toString();
          const cleanUniversal = item.universalUrl
            ? validatePublicUrl(item.universalUrl.trim(), false).toString()
            : '';
          const cleanId = item.id || '';

          cacheResolvedStream(cleanId, cleanStream, cleanUniversal || undefined);

          const streamRef = sealToken({
            mediaUrl: cleanStream,
            embedUrl: '',
            subtitleUrl: '',
            ...(cleanUniversal ? { universalUrl: cleanUniversal } : {}),
            sourceType: 'direct',
            iat: now,
          });
          savedEntries.push({
            id: cleanId || undefined,
            universalUrl: cleanUniversal || undefined,
            streamUrl: cleanStream,
            streamRef,
            title: item.title,
          });
        } catch (itemErr) {
          console.warn('[StreamIngest] Skipped invalid URL pair:', item, itemErr);
        }
      }

      persistStreamCacheToDisk();

      res.json({
        success: true,
        message: `Successfully saved ${savedEntries.length} stream(s) to external stream store.`,
        savedCount: savedEntries.length,
        streams: savedEntries,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Stream ingestion failed.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/stream/cache', (_req, res) => {
    const list: Record<string, { streamUrl: string; updatedAt: number; streamRef: string }> = {};
    for (const [key, val] of universalStreamCache.entries()) {
      if (val?.streamUrl) {
        list[key] = {
          streamUrl: val.streamUrl,
          updatedAt: val.updatedAt,
          streamRef: sealToken({
            mediaUrl: val.streamUrl,
            embedUrl: '',
            subtitleUrl: '',
            universalUrl: key,
            sourceType: 'direct',
            iat: Date.now(),
          }),
        };
      }
    }
    for (const [key, val] of itemStreamCache.entries()) {
      if (val?.streamUrl) {
        list[key] = {
          streamUrl: val.streamUrl,
          updatedAt: val.updatedAt,
          streamRef: sealToken({
            mediaUrl: val.streamUrl,
            embedUrl: '',
            subtitleUrl: '',
            ...(val.universalUrl ? { universalUrl: val.universalUrl } : {}),
            sourceType: 'direct',
            iat: Date.now(),
          }),
        };
      }
    }
    res.json({
      success: true,
      totalCached: Object.keys(list).length,
      streams: list,
    });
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
