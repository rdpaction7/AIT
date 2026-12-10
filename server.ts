import { spawn } from 'child_process';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { chromium } from 'playwright-core';
import { premiumManager } from './server/premiumManager.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ADMIN_EMAILS = new Set([
  'sapnalalwani0000@gmail.com',
  'tanishqlalwani202@gmail.com',
]);

// Read Firebase web config safely for ID token verification (requires zero IAM)
let FIREBASE_API_KEY = '';
try {
  const fbRaw = fs.readFileSync(path.resolve(__dirname, 'firebase-applet-config.json'), 'utf8');
  const fbJson = JSON.parse(fbRaw) as { apiKey?: string };
  FIREBASE_API_KEY = fbJson.apiKey || '';
} catch {
  FIREBASE_API_KEY = '';
}

// Signing / encryption key for opaque streamRef tokens (AES-256-GCM)
function loadOrCreateStreamKey(): Buffer {
  const envSecret = process.env.STREAM_SIGNING_SECRET?.trim();
  if (envSecret) {
    return crypto.createHash('sha256').update(envSecret).digest();
  }
  const keyFile = path.resolve(__dirname, '.env.stream');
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
    // Non-writable filesystem fallback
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

/**
 * Unwraps wrapper web-player links such as `https://hbplay.pages.dev/?u=<base64-url>`
 * into the underlying direct cloud storage / presigned media URL while enforcing SSRF checks.
 */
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

async function verifyFirebaseUserToken(idToken: string): Promise<{ uid: string; email: string; isAdmin: boolean }> {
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

/**
 * Fetches an external URL while manually validating every redirect hop against SSRF.
 */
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
      if (!location) {
        return { response: res, finalUrl: currentUrl };
      }
      // Cancel unread redirect body immediately
      await res.body?.cancel().catch(() => {});
      const resolved = new URL(location, currentUrl).toString();
      currentUrl = validatePublicUrl(resolved, false).toString();
      continue;
    }
    return { response: res, finalUrl: currentUrl };
  }
  throw new Error('Too many redirects from external media source.');
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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

async function inspectMediaWithFfprobe(targetUrl: string): Promise<FfprobeStreamSummary> {
  const cached = ffprobeCache.get(targetUrl);
  if (cached && Date.now() - cached.checkedAt < 10 * 60 * 1000) {
    return cached;
  }

  return new Promise((resolve) => {
    const args = [
      '-v',
      'error',
      '-user_agent',
      BROWSER_UA,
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
      targetUrl,
    ];
    const child = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve({
        videoCodec: '',
        pixFmt: '',
        audioCodec: '',
        durationSeconds: null,
        needsVideoTranscode: true,
        needsAudioTranscode: true,
        needsRemux: true,
        checkedAt: Date.now(),
      });
    }, 9000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    child.on('close', () => {
      clearTimeout(timer);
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
        resolve(summary);
      } catch {
        const fallback: FfprobeStreamSummary = {
          videoCodec: '',
          pixFmt: '',
          audioCodec: '',
          durationSeconds: null,
          needsVideoTranscode: true,
          needsAudioTranscode: true,
          needsRemux: true,
          checkedAt: Date.now(),
        };
        resolve(fallback);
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
  allowDirectCors = false
): string {
  const lines = playlistText.split(/\r?\n/);
  const uaHash = computeUaHash(ua);
  const exp = Date.now() + PLAYBACK_TICKET_TTL_MS;
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." attributes inside tags like #EXT-X-KEY or #EXT-X-MAP or #EXT-X-MEDIA
        return line.replace(/URI="([^"]+)"/g, (_match, uriVal: string) => {
          try {
            const abs = new URL(uriVal, baseUrl).toString();
            validatePublicUrl(abs, false);
            if (allowDirectCors) {
              return `URI="${abs}"`;
            }
            const segToken = sealToken({ url: abs, uaHash, exp, iat: Date.now() });
            return `URI="/api/stream/hls-seg?t=${encodeURIComponent(segToken)}"`;
          } catch {
            return `URI=""`;
          }
        });
      }
      // Segment or variant playlist URL
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        validatePublicUrl(abs, false);
        if (allowDirectCors) {
          return abs;
        }
        const segToken = sealToken({ url: abs, uaHash, exp, iat: Date.now() });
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

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'ait-media-platform' });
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

      const cleanMediaRaw = typeof mediaUrl === 'string' && mediaUrl.trim() ? validatePublicUrl(mediaUrl).toString() : '';
      const cleanMedia = cleanMediaRaw ? unwrapWrapperPlayerUrl(cleanMediaRaw) : '';
      const cleanEmbed = typeof embedUrl === 'string' && embedUrl.trim() ? validatePublicUrl(embedUrl).toString() : '';
      const cleanSub = typeof subtitleUrl === 'string' && subtitleUrl.trim() ? validatePublicUrl(subtitleUrl).toString() : '';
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

  // Public: List Available Tiers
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

  // Public: Get Global Settings
  app.get('/api/premium/settings', (_req, res) => {
    res.json(premiumManager.getSettings());
  });

  // User: Current Entitlement & Quotas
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

  // User: Initiate Rewarded Ad Session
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

  // User: Verify Completed Rewarded Ad Session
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

  // User: Multi-Profiles Management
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

  // Admin: Tiers Management & Content Access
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

  // Admin: Settings Update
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

  // Admin: Manual Grant / Revoke / Stats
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

  // --- Universal URL Live Stream Cache & Auto-Re-Extraction ---
  const universalStreamCache = new Map<string, { streamUrl: string; updatedAt: number }>([
    [
      'https://sleepy.lat/m/obsession-1339713/w',
      {
        streamUrl:
          'https://hls.shegu.net/39135465.m3u8?sign=8d4a1df2cb8c9a56480b71ac0d9ab5ddfab21cbeH02&t=1796836739&client=febbox&KEY7=febbox_oauth_file_get_play_url_user&KEY8=2561274&IP=31.56.52.116',
        updatedAt: Date.now(),
      },
    ],
    [
      'https://sleepy.lat/m/ramayana-rise-of-a-legend-656908/w',
      {
        streamUrl:
          'https://hls.shegu.net/40095071.m3u8?sign=a59def1194d70bc63fbddbca954f5472c96b735cHs5&t=1796836867&client=febbox&KEY7=febbox_oauth_file_get_play_url_user&KEY8=2554410&IP=31.56.52.116',
        updatedAt: Date.now(),
      },
    ],
    [
      'https://sleepy.lat/m/12th-fail-1163258/w',
      {
        streamUrl:
          'https://hls.shegu.net/9376895.m3u8?sign=c62a7717cd7101a7cbba0a3866fe10e73857edb7H02&t=1796836525&client=febbox&KEY7=febbox_oauth_file_get_play_url_user&KEY8=2565040&IP=31.56.52.116',
        updatedAt: Date.now(),
      },
    ],
    [
      'https://sleepy.lat/m/3-idiots-20453/w',
      {
        streamUrl: 'https://cookiebakers23blog.xyz/play/6c8b118154df842f/master.m3u8',
        updatedAt: Date.now(),
      },
    ],
    [
      'https://sleepy.lat/m/rrr-579974/w',
      {
        streamUrl: 'https://cookiebakers23blog.xyz/play/d9bc747a25eb097e/master.m3u8',
        updatedAt: Date.now(),
      },
    ],
    [
      'https://sleepy.lat/m/interstellar-157336/w',
      {
        streamUrl: 'https://cookiebakers23blog.xyz/play/99ed9774b64515ad/master.m3u8',
        updatedAt: Date.now(),
      },
    ],
    [
      'https://sleepy.lat/m/cars-920/w',
      {
        streamUrl: 'https://cookiebakers23blog.xyz/play/710804e5e58a03d2/master.m3u8',
        updatedAt: Date.now(),
      },
    ],
  ]);
  const itemStreamCache = new Map<string, { streamUrl: string; universalUrl?: string; updatedAt: number }>();
  const itemUniversalUrlMap = new Map<string, string>();
  const STREAM_CACHE_FILE = path.resolve(__dirname, 'universal_streams.json');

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
              itemStreamCache.set(key, { streamUrl: sUrl, universalUrl: uUrl || undefined, updatedAt: upd });
              if (uUrl) {
                universalStreamCache.set(uUrl, { streamUrl: sUrl, updatedAt: upd });
              }
            }
          }
        }
      }
      console.log(
        `[ExternalStreamStore] Loaded ${itemStreamCache.size} item stream(s) and ${universalStreamCache.size} universal URL stream(s).`
      );
    } catch (err) {
      console.warn('[ExternalStreamStore] Could not read stream cache file:', err);
    }
  }

  function persistStreamCacheToDisk(): void {
    try {
      const data: Record<string, { streamUrl: string; universalUrl?: string; updatedAt: number }> = {};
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
    } catch (err) {
      console.warn('[ExternalStreamStore] Failed persisting stream cache file:', err);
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

  const universalExtractInFlight = new Map<string, Promise<string | null>>();
  const CATALOG_JSON_PATH = path.resolve(__dirname, 'src/data/popularCatalog3000.json');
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
        mediaUrl?: string;
        extractedAt?: number;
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
          const m = typeof item?.mediaUrl === 'string' ? item.mediaUrl.trim() : '';
          if (!u || !m) continue;
          const prev = universalStreamCache.get(u);
          const itemUpdatedAt = typeof item.extractedAt === 'number' ? item.extractedAt : stat.mtimeMs;
          if (!prev || itemUpdatedAt >= prev.updatedAt) {
            universalStreamCache.set(u, { streamUrl: m, updatedAt: itemUpdatedAt });
          }
          if (itemId && !itemStreamCache.has(itemId)) {
            itemStreamCache.set(itemId, { streamUrl: m, universalUrl: u, updatedAt: itemUpdatedAt });
          }
        }
        catalogSearchIndex = nextIndex;
      }
      lastLoadedCatalogMtimeMs = stat.mtimeMs;
    } catch {
      // Ignore if file missing during minimal container runs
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
      cachedAt: number;
    }
  >();
  const HLS_MANIFEST_CACHE_TTL_MS = 30 * 1000;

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

  async function resolveFreshUniversalStream(
    universalUrl: string,
    forceRefresh = false
  ): Promise<string | null> {
    const cleanUrl = universalUrl.trim();
    if (!cleanUrl) return null;

    if (!forceRefresh) {
      refreshUniversalCacheFromCatalogDisk(false);
      const cached = universalStreamCache.get(cleanUrl);
      if (cached && cached.streamUrl) {
        return cached.streamUrl;
      }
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
          universalStreamCache.set(cleanUrl, {
            streamUrl: bestUrl,
            updatedAt: Date.now(),
          });
          return bestUrl;
        }
        return null;
      } catch {
        return null;
      } finally {
        universalExtractInFlight.delete(cleanUrl);
      }
    })();

    universalExtractInFlight.set(cleanUrl, job);
    return job;
  }

  async function probeUpstreamCandidate(
    candidateUrl: string,
    signal: AbortSignal
  ): Promise<{
    upstream: Response;
    finalUrl: string;
    forcedNoRange: boolean;
    invalidHlsManifest?: boolean;
  }> {
    const isPresignedS3 = /X-Amz-|r2\.cloudflarestorage\.com|amazonaws\.com/i.test(candidateUrl);
    const baseHeaders: Record<string, string> = isPresignedS3
      ? {}
      : { 'User-Agent': BROWSER_UA, Accept: '*/*' };

    // Fast path for HLS manifests: single GET validates #EXTM3U and caches master playlist for instant /play
    if (detectFormatFromHints(candidateUrl, null) === 'hls') {
      const { response: upstream, finalUrl } = await safeFetchWithRedirects(candidateUrl, {
        method: 'GET',
        headers: baseHeaders,
        signal,
      });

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
            cachedAt: Date.now(),
          };
          hlsMasterManifestCache.set(candidateUrl, entry);
          hlsMasterManifestCache.set(finalUrl, entry);
          return { upstream, finalUrl, forcedNoRange: true };
        }
        return { upstream, finalUrl, forcedNoRange: true, invalidHlsManifest: true };
      }

      return { upstream, finalUrl, forcedNoRange: true };
    }

    let { response: upstream, finalUrl } = await safeFetchWithRedirects(candidateUrl, {
      method: 'HEAD',
      headers: baseHeaders,
      signal,
    });

    if (
      upstream.status === 405 ||
      upstream.status === 501 ||
      upstream.status === 400 ||
      upstream.status === 403 ||
      (upstream.ok && !upstream.headers.get('content-type'))
    ) {
      await upstream.body?.cancel().catch(() => {});
      const getAttempt = await safeFetchWithRedirects(candidateUrl, {
        method: 'GET',
        headers: isPresignedS3
          ? {}
          : {
              Range: 'bytes=0-1',
              'User-Agent': BROWSER_UA,
              Accept: '*/*',
            },
        signal,
      });
      upstream = getAttempt.response;
      finalUrl = getAttempt.finalUrl;
    }

    let forcedNoRange = false;
    if (!isPresignedS3 && (upstream.status === 403 || upstream.status === 416)) {
      await upstream.body?.cancel().catch(() => {});
      const plainAttempt = await safeFetchWithRedirects(finalUrl, {
        method: 'GET',
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: '*/*',
        },
        signal,
      });
      upstream = plainAttempt.response;
      finalUrl = plainAttempt.finalUrl;
      if (plainAttempt.response.ok) {
        forcedNoRange = true;
      }
    }

    return { upstream, finalUrl, forcedNoRange };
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

  // --- Universal Streaming Engine: Probe Format & HTTP Range Support ---
  app.get('/api/stream/probe', async (req, res) => {
    if (isBlockedExtractionRequest(req)) {
      res.status(403).json({ status: 'error', error: 'Direct stream extraction is blocked.' });
      return;
    }

    const refToken = typeof req.query.ref === 'string' ? req.query.ref : '';
    const mediaId = typeof req.query.mediaId === 'string' ? req.query.mediaId : '';
    const category = typeof req.query.category === 'string' ? req.query.category : '';
    const episodeId = typeof req.query.episodeId === 'string' ? req.query.episodeId : undefined;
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

    // Enforce content tier access & daily quota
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

    const sealed = unsealToken<SealedSourcePayload>(refToken);
    if (!sealed) {
      res.status(400).json({
        status: 'error',
        error: 'Stream reference is invalid or expired. Ask an administrator to re-save this item.',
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
        playbackTicket,
      });
      return;
    }

    let didRefreshUniversal = false;
    let targetUrl = '';

    if (sealed.universalUrl && sealed.sourceType !== 'embed') {
      if (forceRefresh) {
        didRefreshUniversal = true;
        targetUrl = (await resolveFreshUniversalStream(sealed.universalUrl, true)) || '';
      } else {
        refreshUniversalCacheFromCatalogDisk(false);
        const itemHit = mediaId ? itemStreamCache.get(mediaId) : undefined;
        const cached = universalStreamCache.get(sealed.universalUrl);
        if (itemHit?.streamUrl) {
          targetUrl = itemHit.streamUrl;
        } else if (cached?.streamUrl) {
          targetUrl = cached.streamUrl;
        } else {
          const sbHit = await lookupStreamInSupabase(mediaId, sealed.universalUrl);
          if (sbHit?.streamUrl) {
            targetUrl = sbHit.streamUrl;
            const now = Date.now();
            universalStreamCache.set(sealed.universalUrl, { streamUrl: sbHit.streamUrl, updatedAt: now });
            if (mediaId) {
              itemStreamCache.set(mediaId, {
                streamUrl: sbHit.streamUrl,
                universalUrl: sealed.universalUrl,
                updatedAt: now,
              });
            }
          } else if (sealed.mediaUrl) {
            targetUrl = unwrapWrapperPlayerUrl(sealed.mediaUrl);
          } else {
            didRefreshUniversal = true;
            targetUrl = (await resolveFreshUniversalStream(sealed.universalUrl, false)) || '';
          }
        }
      }
    } else {
      const rawTargetUrl = isUnwrappedEmbedStream ? unwrappedEmbed : sealed.mediaUrl || sealed.embedUrl;
      targetUrl = rawTargetUrl ? unwrapWrapperPlayerUrl(rawTargetUrl) : '';
    }

    if (!targetUrl) {
      res.status(404).json({
        status: 'error',
        error: sealed.universalUrl
          ? 'Could not extract an active stream from the Universal URL right now. Please retry.'
          : 'No playable URL configured.',
      });
      return;
    }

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
      } | null = null;
      let probeErr: unknown = null;
      try {
        probeAttempt = await probeUpstreamCandidate(targetUrl, controller.signal);
      } catch (err) {
        probeErr = err;
      }

      // Auto-re-extract when an extracted stream URL expires or returns HTML/error
      if (
        sealed.universalUrl &&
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
        const refreshedUrl = await resolveFreshUniversalStream(sealed.universalUrl, true);
        if (refreshedUrl) {
          targetUrl = refreshedUrl;
          probeErr = null;
          const retryController = new AbortController();
          const retryTimer = setTimeout(() => retryController.abort(), 15000);
          try {
            probeAttempt = await probeUpstreamCandidate(refreshedUrl, retryController.signal);
          } finally {
            clearTimeout(retryTimer);
          }
        }
      }

      if (!probeAttempt) {
        throw probeErr || new Error('Failed to probe external media source.');
      }

      let { upstream, finalUrl } = probeAttempt;
      const { forcedNoRange } = probeAttempt;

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
        } catch {
          // Ignore parse errors on error body
        }
        await upstream.body?.cancel().catch(() => {});
        const defaultMsg =
          upstream.status === 401 || upstream.status === 403
            ? 'External stream URL returned HTTP 403 (link expired, access denied, or host download quota exceeded).'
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

      // Skip unnecessary Range GET check on HLS playlists and PDFs to eliminate startup delay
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
            headers: {
              Range: 'bytes=0-1',
              'User-Agent': BROWSER_UA,
            },
            signal: rangeCtrl.signal,
          });
          rangeSupported =
            rangeCheck.response.status === 206 ||
            (rangeCheck.response.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');
          await rangeCheck.response.body?.cancel().catch(() => {});
          rangeCtrl.abort();
        } catch {
          // Keep rangeSupported as false if range probe failed/timed out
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

      // Inspect MKV / octet-stream / unknown / range-less video downloads via ffprobe
      if (
        detectedFormat === 'mkv' ||
        (detectedFormat === 'unknown' && category !== 'pdf' && category !== 'music') ||
        (detectedFormat === 'mp4' && !rangeSupported)
      ) {
        const probeInfo = await inspectMediaWithFfprobe(finalUrl);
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
            playbackTicket,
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
          playbackTicket,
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
        playbackTicket,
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
    const mediaId = typeof req.query.mediaId === 'string' ? req.query.mediaId : '';
    const category = typeof req.query.category === 'string' ? req.query.category : '';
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
    if (sealed.universalUrl && sealed.sourceType !== 'embed') {
      refreshUniversalCacheFromCatalogDisk(false);
      const cached = universalStreamCache.get(sealed.universalUrl);
      if (cached?.streamUrl) {
        targetUrl = cached.streamUrl;
      } else if (sealed.mediaUrl) {
        targetUrl = unwrapWrapperPlayerUrl(sealed.mediaUrl);
      } else {
        targetUrl = (await resolveFreshUniversalStream(sealed.universalUrl, false)) || '';
      }
    } else {
      targetUrl = unwrapWrapperPlayerUrl(sealed.mediaUrl || sealed.embedUrl);
    }
    if (!targetUrl) {
      res.status(404).json({ error: 'No active playable stream URL could be resolved.' });
      return;
    }

    const wantTranscode = req.query.transcode === '1';
    const startSec = Math.max(0, Number(req.query.start) || 0);

    // Live FFmpeg remux / transcode pipeline for MKV, HEVC 10-bit, EAC3/AC3/DTS direct downloads
    const cachedProbe = ffprobeCache.get(targetUrl);
    if (wantTranscode || cachedProbe?.needsRemux) {
      try {
        if (sealed.universalUrl && sealed.sourceType !== 'embed') {
          try {
            const quickCheck = await probeUpstreamCandidate(targetUrl, AbortSignal.timeout(6000));
            const expired = isUpstreamFailureOrHtml(
              quickCheck.upstream,
              quickCheck.finalUrl,
              quickCheck.invalidHlsManifest
            );
            await quickCheck.upstream.body?.cancel().catch(() => {});
            if (expired) {
              const fresh = await resolveFreshUniversalStream(sealed.universalUrl, true);
              if (fresh) targetUrl = fresh;
            }
          } catch {
            const fresh = await resolveFreshUniversalStream(sealed.universalUrl, true);
            if (fresh) targetUrl = fresh;
          }
        }
        validatePublicUrl(targetUrl, false);
        const probeInfo = ffprobeCache.get(targetUrl) || (await inspectMediaWithFfprobe(targetUrl));

        const ffArgs: string[] = [
          '-hide_banner',
          '-loglevel',
          'error',
          '-user_agent',
          BROWSER_UA,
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

    // Fast serve HLS master playlist cached during /api/stream/probe (0ms extra upstream latency)
    if (!wantTranscode) {
      const cachedHls = hlsMasterManifestCache.get(targetUrl);
      if (cachedHls && Date.now() - cachedHls.cachedAt < HLS_MANIFEST_CACHE_TTL_MS) {
        const rewritten = rewriteHlsPlaylist(
          cachedHls.text,
          cachedHls.finalUrl,
          ua,
          cachedHls.allowDirectCors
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
      let isPresignedS3 = /X-Amz-|r2\.cloudflarestorage\.com|amazonaws\.com/i.test(targetUrl);
      const buildPlayHeaders = (presigned: boolean, rangeHeader?: string): Record<string, string> => {
        const hdrs: Record<string, string> = presigned
          ? {}
          : { 'User-Agent': BROWSER_UA, Accept: '*/*' };
        if (!presigned && rangeHeader) hdrs.Range = rangeHeader;
        return hdrs;
      };

      const reqRange = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      let upstream: Response | null = null;
      let finalUrl = targetUrl;

      try {
        const initialAttempt = await safeFetchWithRedirects(targetUrl, {
          method: 'GET',
          headers: buildPlayHeaders(isPresignedS3, reqRange),
          signal: controller.signal,
        });
        upstream = initialAttempt.response;
        finalUrl = initialAttempt.finalUrl;

        // Retry without Range header if upstream rejects ranged requests with 403/416
        if (!isPresignedS3 && (upstream.status === 403 || upstream.status === 416) && reqRange) {
          await upstream.body?.cancel().catch(() => {});
          const retry = await safeFetchWithRedirects(finalUrl, {
            method: 'GET',
            headers: {
              'User-Agent': BROWSER_UA,
              Accept: '*/*',
            },
            signal: controller.signal,
          });
          upstream = retry.response;
          finalUrl = retry.finalUrl;
        }
      } catch (initialErr) {
        if (!sealed.universalUrl || sealed.sourceType === 'embed') {
          throw initialErr;
        }
        upstream = null;
      }

      // If cached/sealed stream expired or errored on fetch, automatically re-extract from Universal URL
      if (
        sealed.universalUrl &&
        sealed.sourceType !== 'embed' &&
        (!upstream || isUpstreamFailureOrHtml(upstream, finalUrl))
      ) {
        hlsMasterManifestCache.delete(targetUrl);
        hlsMasterManifestCache.delete(finalUrl);
        if (upstream) {
          await upstream.body?.cancel().catch(() => {});
        }
        const refreshedUrl = await resolveFreshUniversalStream(sealed.universalUrl, true);
        if (refreshedUrl) {
          targetUrl = refreshedUrl;
          isPresignedS3 = /X-Amz-|r2\.cloudflarestorage\.com|amazonaws\.com/i.test(refreshedUrl);
          const refreshedResp = await safeFetchWithRedirects(refreshedUrl, {
            method: 'GET',
            headers: buildPlayHeaders(isPresignedS3, reqRange),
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

      // HLS Manifest Rewriting (keeps segment URLs completely hidden from browser)
      if (format === 'hls') {
        let text = await upstream.text();
        if (!text.trimStart().startsWith('#EXTM3U') && sealed.universalUrl && sealed.sourceType !== 'embed') {
          const refreshedUrl = await resolveFreshUniversalStream(sealed.universalUrl, true);
          if (refreshedUrl) {
            const refreshedPresigned = /X-Amz-|r2\.cloudflarestorage\.com|amazonaws\.com/i.test(refreshedUrl);
            const refreshedResp = await safeFetchWithRedirects(refreshedUrl, {
              method: 'GET',
              headers: buildPlayHeaders(refreshedPresigned),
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
            cachedAt: Date.now(),
          };
          hlsMasterManifestCache.set(targetUrl, entry);
          hlsMasterManifestCache.set(finalUrl, entry);
        }
        const rewritten = rewriteHlsPlaylist(text, finalUrl, ua, allowDirectCors);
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

      const nodeStream = Readable.fromWeb(upstream.body as unknown as import('stream/web').ReadableStream);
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
    const sealed = unsealToken<{ url: string; uaHash?: string; exp?: number }>(token);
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
      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      };
      if (typeof req.headers.range === 'string') {
        headers.Range = req.headers.range;
      }

      let { response: upstream, finalUrl } = await safeFetchWithRedirects(sealed.url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      if ((upstream.status === 429 || upstream.status === 502 || upstream.status === 503) && !controller.signal.aborted) {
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
        res.send(rewriteHlsPlaylist(text, finalUrl, ua));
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
      const nodeStream = Readable.fromWeb(upstream.body as unknown as import('stream/web').ReadableStream);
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

  // --- Subtitle Proxy (Supports VTT & SRT without exposing provider URL) ---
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
      const vtt = finalUrl.toLowerCase().includes('.srt') || !text.trim().startsWith('WEBVTT')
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

  // --- TMDB Metadata Lookup Proxy (Deprecated — Replaced by OMDb) ---
  app.post('/api/tmdb/*', (_req, res) => {
    res.status(404).json({ error: 'TMDB has been removed in favor of OMDb. Use /api/omdb/* instead.' });
  });


  // --- OMDb Metadata Lookup Proxy (Admin Only, auto-rotating key pool on quota exhaustion) ---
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
    return minutes > 0 ? minutes * 60 : null;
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
    // If all keys are currently marked cooled down, try all keys anyway in rotation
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

      const rawResults = Array.isArray(data.Search) ? (data.Search as Array<Record<string, unknown>>) : [];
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
        res.status(400).json({ error: 'Invalid request payload: endpoint, model, and messages are required.' });
        return;
      }

      const parsedEndpoint = validatePublicUrl(endpoint, true);
      const clientKey =
        typeof apiKey === 'string' && apiKey !== 'YOUR_NVIDIA_API_KEY_HERE' ? apiKey.trim() : '';
      const serverKey = (process.env.NVIDIA_API_KEY || '').trim();
      const effectiveKey = clientKey || serverKey;

      if (!effectiveKey) {
        res.status(400).json({
          error: 'NVIDIA API key is not configured. Add your key in NVIDIA_AI_CONFIG inside src/App.tsx or configure NVIDIA_API_KEY.',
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

  // --- Automatic HLS / Stream Extractor Endpoint ---
  interface ExtractedCandidate {
    url: string;
    format: 'hls' | 'direct';
    score: number;
    label: string;
  }

  function scoreStreamUrl(
    rawUrl: string,
    opts?: { isMaster?: boolean; isFinalDirect?: boolean; isAudioOnly?: boolean; isSubOnly?: boolean }
  ): number {
    const lower = rawUrl.toLowerCase();
    // Exclude non-playable segment / fragment / asset files
    if (
      /\.(ts|m4s|vtt|srt|jpg|jpeg|png|webp|gif|css|js|svg|woff2?)(\?|$)/i.test(lower) ||
      /\/(?:fragment|chunk|seg[_-]?\d+)(?:[/?]|$)/i.test(lower)
    ) {
      return -1000;
    }
    let score = 0;
    if (opts?.isMaster) score += 1000;
    if (opts?.isFinalDirect) score += 600;
    if (/\.m3u8(\?|$)/i.test(lower) || lower.includes('m3u8')) score += 300;
    else if (/\.(mp4|mkv|webm)(\?|$)/i.test(lower)) score += 150;

    if (lower.includes('master')) score += 220;
    else if (lower.includes('playlist') || lower.includes('index')) score += 90;

    if (lower.includes('2160') || lower.includes('4k')) score += 140;
    else if (lower.includes('1080')) score += 120;
    else if (lower.includes('720')) score += 80;
    else if (lower.includes('480')) score += 30;

    if (opts?.isAudioOnly || /\/a[a-z]{2,3}\//i.test(lower) || lower.includes('audio')) score -= 600;
    if (opts?.isSubOnly || /\/s[a-z]{2,3}\//i.test(lower) || lower.includes('subtitle')) score -= 600;
    if (lower.includes('preview') || lower.includes('trailer') || lower.includes('sample')) score -= 200;

    return score;
  }

  function unpackDeanEdwardsPacker(source: string): string {
    const match = source.match(
      /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\)/
    );
    if (!match) return '';
    try {
      const payload = match[1];
      const radix = Number(match[2]);
      let count = Number(match[3]);
      const dict = match[4].split('|');
      const encode = (c: number): string =>
        (c < radix ? '' : encode(Math.floor(c / radix))) +
        ((c % radix) > 35 ? String.fromCharCode((c % radix) + 29) : (c % radix).toString(36));
      let unpacked = payload;
      while (count--) {
        if (dict[count]) {
          const token = encode(count);
          unpacked = unpacked.replace(new RegExp(`\\b${token}\\b`, 'g'), dict[count]);
        }
      }
      return unpacked;
    } catch {
      return '';
    }
  }

  function decodeBase64Flexible(b64: string): string {
    try {
      const normalized = b64.trim().replace(/-/g, '+').replace(/_/g, '/');
      if (normalized.length < 8) return '';
      const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
      return Buffer.from(padded, 'base64').toString('utf8').trim();
    } catch {
      return '';
    }
  }

  function extractStaticCandidatesFromText(rawText: string, baseUrl: string): ExtractedCandidate[] {
    const candidates: ExtractedCandidate[] = [];
    const seen = new Set<string>();
    const addCandidate = (raw: string, label = 'Static Stream') => {
      try {
        const cleaned = raw
          .replace(/\\\//g, '/')
          .replace(/\\u002[fF]/g, '/')
          .replace(/\\x2[fF]/gi, '/')
          .replace(/&amp;/g, '&')
          .trim();
        const abs = new URL(cleaned, baseUrl).toString();
        const validated = validatePublicUrl(abs, false).toString();
        const score = scoreStreamUrl(validated);
        if (score <= 0 || seen.has(validated)) return;
        seen.add(validated);
        candidates.push({
          url: validated,
          format: validated.toLowerCase().includes('.m3u8') ? 'hls' : 'direct',
          score,
          label,
        });
      } catch {}
    };

    const scanTextForStreams = (text: string, sourceLabel?: string) => {
      const normalized = text
        .replace(/\\\//g, '/')
        .replace(/\\u002[fF]/g, '/')
        .replace(/\\x2[fF]/gi, '/')
        .replace(/&amp;/g, '&')
        // Rejoin split JS string fragments such as 'https://cdn.' + 'example.com/master.m3u8'
        .replace(/(['"`])\s*\+\s*\1/g, '');

      // Fast direct m3u8 / video URL grep (matching https?://[^"'\s]+\.m3u8...)
      const urlRegex = /(?:https?:)?\/\/[^\s"'<>\\`]+?\.(?:m3u8|mp4|mkv|webm)(?:\?[^\s"'<>\\`]*)?/gi;
      for (const m of normalized.match(urlRegex) || []) {
        addCandidate(m, sourceLabel || (m.toLowerCase().includes('.m3u8') ? 'HLS Stream' : 'Direct Video'));
      }

      // Check URL-encoded stream URLs (e.g. https%3A%2F%2F...m3u8...)
      const encodedRegex = /https?%3A%2F%2F[^\s"'<>\\`&]+?\.(?:m3u8|mp4|mkv|webm)(?:[^\s"'<>\\`]*)/gi;
      for (const enc of normalized.match(encodedRegex) || []) {
        try {
          const decodedUrl = decodeURIComponent(enc);
          if (/^https?:\/\//i.test(decodedUrl)) {
            addCandidate(decodedUrl, sourceLabel || 'Decoded URL Stream');
          }
        } catch {}
      }
    };

    const unpacked = unpackDeanEdwardsPacker(rawText);
    const corpus = unpacked ? `${rawText}\n${unpacked}` : rawText;

    // 1) Direct + split-JS pass
    scanTextForStreams(corpus);

    // 2) `base64,<payload>` pass (HTML data URIs / embedded base64 payloads)
    const dataB64Regex = /base64,([A-Za-z0-9+/=_-]{8,})/gi;
    for (const m of corpus.matchAll(dataB64Regex)) {
      const decoded = decodeBase64Flexible(m[1]);
      if (decoded) {
        scanTextForStreams(decoded, 'Decoded Base64 Stream');
      }
    }

    // 3) `atob("...")` / standalone `aHR0c...` base64 tokens
    const atobRegex = /\batob\s*\(\s*['"]([A-Za-z0-9+/=_-]{12,})['"]\s*\)/gi;
    for (const m of corpus.matchAll(atobRegex)) {
      const decoded = decodeBase64Flexible(m[1]);
      if (decoded) {
        scanTextForStreams(decoded, 'Decoded Base64 Stream');
      }
    }

    const b64HttpRegex = /\b(aHR0c[A-Za-z0-9+/=_-]{12,})\b/g;
    for (const b64 of corpus.match(b64HttpRegex) || []) {
      const decoded = decodeBase64Flexible(b64);
      if (decoded) {
        scanTextForStreams(decoded, 'Decoded Base64 Stream');
      }
    }

    return candidates;
  }

  function resolveChromiumExecutable(): string | undefined {
    try {
      const defaultPath = chromium.executablePath();
      if (defaultPath && fs.existsSync(defaultPath)) return defaultPath;
    } catch {}
    const directCandidates = [
      '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
    ];
    for (const p of directCandidates) {
      if (fs.existsSync(p)) return p;
    }
    try {
      const pwDir = process.env.PLAYWRIGHT_BROWSERS_PATH || '/ms-playwright';
      if (fs.existsSync(pwDir)) {
        for (const entry of fs.readdirSync(pwDir)) {
          if (entry.startsWith('chromium')) {
            const p1 = path.join(pwDir, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
            const p2 = path.join(pwDir, entry, 'chrome-linux', 'chrome');
            if (fs.existsSync(p1)) return p1;
            if (fs.existsSync(p2)) return p2;
          }
        }
      }
    } catch {}
    return undefined;
  }

  async function extractStreamsWithHeadlessBrowser(
    targetUrl: string,
    opts?: { referer?: string; cookie?: string }
  ): Promise<ExtractedCandidate[]> {
    const unwrapped = unwrapWrapperPlayerUrl(targetUrl);
    if (/\.(m3u8|mp4|mkv|webm)(\?|$)/i.test(unwrapped.split('#')[0])) {
      return [
        {
          url: unwrapped,
          format: unwrapped.toLowerCase().includes('.m3u8') ? 'hls' : 'direct',
          score: scoreStreamUrl(unwrapped, { isFinalDirect: true }),
          label: 'Direct Stream URL',
        },
      ];
    }

    const candidates = new Map<string, ExtractedCandidate>();
    const addScoredCandidate = (
      rawUrl: string,
      label: string,
      scoreOpts?: {
        isMaster?: boolean;
        isFinalDirect?: boolean;
        isAudioOnly?: boolean;
        formatHint?: 'hls' | 'direct';
        bonus?: number;
      }
    ) => {
      try {
        const safe = validatePublicUrl(rawUrl, false).toString();
        const score = scoreStreamUrl(safe, scoreOpts) + (scoreOpts?.bonus || 0);
        if (score <= 0) return;
        const prev = candidates.get(safe);
        const format =
          scoreOpts?.formatHint ||
          (safe.toLowerCase().includes('.m3u8') || scoreOpts?.isMaster ? 'hls' : 'direct');
        if (!prev || prev.score < score) {
          candidates.set(safe, {
            url: safe,
            format,
            score,
            label,
          });
        }
      } catch {}
    };

    const probeCache = new Map<
      string,
      Promise<{ ok: boolean; isMaster: boolean; isAudioOnly: boolean; isHls: boolean; isVideo: boolean }>
    >();
    const probeDirectCandidate = (candidateUrl: string, expectHls: boolean) => {
      const existing = probeCache.get(candidateUrl);
      if (existing) return existing;
      const job = (async () => {
        try {
          const safe = validatePublicUrl(candidateUrl, false).toString();
          const probeHeaders: Record<string, string> = { 'User-Agent': BROWSER_UA };
          if (!expectHls && !/\.m3u8(\?|$)/i.test(safe)) {
            probeHeaders.Range = 'bytes=0-1';
          }
          const probe = await safeFetchWithRedirects(safe, {
            method: 'GET',
            headers: probeHeaders,
            signal: AbortSignal.timeout(4000),
          });
          const pCt = (probe.response.headers.get('content-type') || '').toLowerCase();
          if (!probe.response.ok) {
            await probe.response.body?.cancel().catch(() => {});
            return { ok: false, isMaster: false, isAudioOnly: false, isHls: false, isVideo: false };
          }
          if (expectHls || pCt.includes('mpegurl') || /\.m3u8(\?|$)/i.test(safe)) {
            const text = await probe.response.text().catch(() => '');
            const head = text.slice(0, 128).replace(/^\uFEFF/, '').trimStart();
            if (!head.startsWith('#EXTM3U')) {
              return { ok: false, isMaster: false, isAudioOnly: false, isHls: false, isVideo: false };
            }
            const isMaster = text.includes('#EXT-X-STREAM-INF');
            const isAudioOnly = !isMaster && text.includes('#EXT-X-MAP') && /\/a[a-z]{2,3}\//i.test(safe);
            return { ok: true, isMaster, isAudioOnly, isHls: true, isVideo: false };
          }
          await probe.response.body?.cancel().catch(() => {});
          const isVideo =
            pCt.startsWith('video/') ||
            pCt.includes('octet-stream') ||
            /\.(mp4|mkv|webm)(\?|$)/i.test(safe);
          return { ok: isVideo, isMaster: false, isAudioOnly: false, isHls: false, isVideo };
        } catch {
          return { ok: false, isMaster: false, isAudioOnly: false, isHls: false, isVideo: false };
        }
      })();
      probeCache.set(candidateUrl, job);
      return job;
    };

    const executablePath = resolveChromiumExecutable();
    const browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--window-size=1280,720',
        '--use-gl=angle',
        '--use-angle=swiftshader',
      ],
    });

    try {
      const browserVersion = browser.version() || '131.0.0.0';
      const majorVersion = (browserVersion.match(/^(\d+)/) || [])[1] || '131';
      const stealthUa = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`;

      const ctx = await browser.newContext({
        userAgent: stealthUa,
        viewport: { width: 1280, height: 720 },
        locale: 'en-US',
        timezoneId: 'America/New_York',
        ...(opts?.referer ? { extraHTTPHeaders: { Referer: opts.referer } } : {}),
      });
      if (opts?.cookie) {
        const cookieEntries = opts.cookie
          .split(';')
          .map((part) => {
            const eq = part.indexOf('=');
            if (eq <= 0) return null;
            return {
              name: part.slice(0, eq).trim(),
              value: part.slice(eq + 1).trim(),
              url: unwrapped,
            };
          })
          .filter((c): c is { name: string; value: string; url: string } => Boolean(c && c.name));
        if (cookieEntries.length > 0) {
          await ctx.addCookies(cookieEntries).catch(() => {});
        }
      }

      // Stealth navigator hooks + stream extraction interceptors in every frame
      await ctx.addInitScript(() => {
        try {
          Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
          Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
          Object.defineProperty(navigator, 'platform', { get: () => 'Linux x86_64' });
          Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
          Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
          const wChrome = window as unknown as { chrome?: Record<string, unknown> };
          if (!wChrome.chrome) {
            Object.defineProperty(window, 'chrome', {
              value: { runtime: {}, app: {} },
              configurable: true,
            });
          }
          Object.defineProperty(navigator, 'plugins', {
            get: () => [
              { name: 'PDF Viewer' },
              { name: 'Chrome PDF Viewer' },
              { name: 'Chromium PDF Viewer' },
            ],
          });
        } catch {}

          const w = window as unknown as {
            __aitMediaHits?: Array<{ raw: string; via: string }>;
          };
          if (!Array.isArray(w.__aitMediaHits)) {
            w.__aitMediaHits = [];
          }
          const pushHit = (raw: string, via: string) => {
            if (!raw || !w.__aitMediaHits || w.__aitMediaHits.length >= 200) return;
            w.__aitMediaHits.push({ raw, via });
          };

          const HINT_RE = /\.(?:m3u8|mp4|mkv|webm)(?![a-z0-9])|aHR0c|https?%3A%2F%2F|format=(?:m3u8|hls)|stream_type=hls/i;

          if (typeof window.fetch === 'function') {
            const origFetch = window.fetch;
            window.fetch = function (...args) {
              try {
                const req = args[0];
                const reqUrl = typeof req === 'string' ? req : req && 'url' in req ? req.url : '';
                if (reqUrl && HINT_RE.test(reqUrl)) pushHit(reqUrl, 'fetch-url');
              } catch {}
              return origFetch.apply(this, args).then((res) => {
                try {
                  if (res && res.type !== 'opaque' && typeof res.clone === 'function' && res.headers) {
                    const ct = (res.headers.get('content-type') || '').toLowerCase();
                    const cl = Number(res.headers.get('content-length') || 0);
                    if ((ct.includes('json') || ct.includes('text')) && cl <= 524288) {
                      res
                        .clone()
                        .text()
                        .then((txt) => {
                          if (txt && txt.length <= 524288 && HINT_RE.test(txt)) {
                            pushHit(txt, 'fetch-body');
                          }
                        })
                        .catch(() => {});
                    }
                  }
                } catch {}
                return res;
              });
            };
          }

          if (window.XMLHttpRequest && XMLHttpRequest.prototype && typeof XMLHttpRequest.prototype.send === 'function') {
            const origSend = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.send = function (...args) {
              try {
                this.addEventListener('load', function () {
                  try {
                    if (this.responseURL && HINT_RE.test(this.responseURL)) {
                      pushHit(this.responseURL, 'xhr-url');
                    }
                    const ct = (this.getResponseHeader('content-type') || '').toLowerCase();
                    if (ct && !ct.includes('json') && !ct.includes('text')) return;
                    if (this.responseType === '' || this.responseType === 'text') {
                      const txt = this.responseText || '';
                      if (txt.length <= 524288 && HINT_RE.test(txt)) pushHit(txt, 'xhr-body');
                    } else if (this.responseType === 'json' && this.response) {
                      const txt = typeof this.response === 'string' ? this.response : JSON.stringify(this.response);
                      if (txt.length <= 524288 && HINT_RE.test(txt)) pushHit(txt, 'xhr-json');
                    }
                  } catch {}
                });
              } catch {}
              return origSend.apply(this, args);
            };
          }

          window.addEventListener('message', (ev) => {
            try {
              const payload = typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data || '');
              if (payload && payload.length <= 131072 && HINT_RE.test(payload)) {
                pushHit(payload, 'postMessage');
              }
            } catch {}
          });
      });

      const page = await ctx.newPage();

      // SSRF guard inside headless browser network layer
      await page.route('**/*', (route) => {
        const reqUrl = route.request().url();
        if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
          route.continue().catch(() => {});
          return;
        }
        try {
          validatePublicUrl(reqUrl, false);
          route.continue().catch(() => {});
        } catch {
          route.abort().catch(() => {});
        }
      });

      const HLS_QUERY_SIG_RE =
        /(?:format=(?:m3u8|hls)|stream_type=hls|protocol=hls|\/(?:manifest|playlist|master)\.m3u8|\/hls\/)/i;

      const parseTotalMediaBytes = (headers: Record<string, string>): number => {
        const cr = headers['content-range'] || '';
        const crMatch = cr.match(/\bbytes\s+\d+-\d+\/(\d+)/i);
        if (crMatch && crMatch[1]) return Number(crMatch[1]);
        return Number(headers['content-length'] || 0);
      };

      const pendingSniffs: Array<Promise<void>> = [];
      const seenHitKeys = new Set<string>();
      const startTimeMs = Date.now();

      page.on('response', (res) => {
        const task = (async () => {
          try {
            const status = res.status();
            if (status !== 200 && status !== 206) return;
            const resUrl = res.url();
            const headers = res.headers();
            const ct = (headers['content-type'] || '').toLowerCase();
            const cd = (headers['content-disposition'] || '').toLowerCase();
            const cl = Number(headers['content-length'] || 0);
            const xFinal = headers['x-final-destination']?.trim() || '';

            const isLikelyPlaylist =
              ct.includes('mpegurl') ||
              /\.m3u8(\?|$)/i.test(resUrl) ||
              cd.includes('.m3u8') ||
              HLS_QUERY_SIG_RE.test(resUrl);

            const isStaticThirdPartyJs =
              ct.includes('javascript') &&
              (resUrl.includes('/assets/') ||
                resUrl.includes('challenges.cloudflare.com') ||
                resUrl.includes('gstatic.com') ||
                resUrl.includes('cloudflareinsights.com') ||
                cl > 262144);

            const isSniffableText =
              !isLikelyPlaylist &&
              !isStaticThirdPartyJs &&
              (!cl || cl <= 524288) &&
              (ct.includes('text/plain') ||
                ct.includes('application/octet-stream') ||
                ct.includes('application/json') ||
                ct.includes('javascript'));

            if (isLikelyPlaylist || isSniffableText) {
              const body = await res.text().catch(() => '');
              const trimmedHead = body.slice(0, 128).replace(/^\uFEFF/, '').trimStart();

              if (trimmedHead.startsWith('#EXTM3U')) {
                const isMasterFromBody = body.includes('#EXT-X-STREAM-INF');
                const isAudioOnlyFromBody =
                  !isMasterFromBody &&
                  body.includes('#EXT-X-MAP') &&
                  (/\/a[a-z]{2,3}\//i.test(resUrl) || /\/a[a-z]{2,3}\//i.test(xFinal));

                const [xProbe, resProbe] = await Promise.all([
                  xFinal && !/\.(ts|m4s|vtt|srt)(\?|$)/i.test(xFinal)
                    ? probeDirectCandidate(xFinal, true)
                    : Promise.resolve(null),
                  probeDirectCandidate(resUrl, true),
                ]);

                if (xProbe?.ok && xFinal) {
                  addScoredCandidate(
                    xFinal,
                    xProbe.isMaster ? 'Master HLS (Direct)' : 'HLS Stream (Direct)',
                    {
                      isMaster: xProbe.isMaster,
                      isFinalDirect: true,
                      isAudioOnly: xProbe.isAudioOnly,
                      formatHint: 'hls',
                      bonus: xProbe.isMaster ? 500 : 120,
                    }
                  );
                }

                if (resProbe.ok) {
                  addScoredCandidate(resUrl, resProbe.isMaster ? 'Master HLS' : 'HLS Stream', {
                    isMaster: resProbe.isMaster,
                    isFinalDirect: true,
                    isAudioOnly: resProbe.isAudioOnly,
                    formatHint: 'hls',
                  });
                } else {
                  addScoredCandidate(resUrl, isMasterFromBody ? 'Master HLS (Session)' : 'HLS Stream (Session)', {
                    isMaster: isMasterFromBody,
                    isFinalDirect: false,
                    isAudioOnly: isAudioOnlyFromBody,
                    formatHint: 'hls',
                  });
                }
                return;
              }

              // Scan JSON / JS / text payloads for hidden/escaped/base64 stream URLs in parallel
              if (body && (ct.includes('json') || ct.includes('javascript') || ct.includes('text/'))) {
                const extracted = extractStaticCandidatesFromText(body, resUrl).slice(0, 8);
                await Promise.all(
                  extracted.map(async (c) => {
                    const p = await probeDirectCandidate(c.url, c.format === 'hls');
                    addScoredCandidate(c.url, p.ok ? `${c.label} (Verified)` : c.label, {
                      isMaster: p.ok ? p.isMaster : false,
                      isFinalDirect: p.ok,
                      isAudioOnly: p.isAudioOnly,
                      formatHint: p.ok ? (p.isHls ? 'hls' : 'direct') : c.format,
                      bonus: p.ok && p.isMaster ? 400 : 0,
                    });
                  })
                );
              }
            } else if (
              ct.startsWith('video/') ||
              /\.(mp4|mkv|webm)(\?|$)/i.test(resUrl) ||
              /\.(mp4|mkv|webm)\b/i.test(cd)
            ) {
              const totalBytes = parseTotalMediaBytes(headers);
              if (!totalBytes || totalBytes > 150_000) {
                const [xProbe, resProbe] = await Promise.all([
                  xFinal && !/\.(ts|m4s|vtt|srt)(\?|$)/i.test(xFinal)
                    ? probeDirectCandidate(xFinal, false)
                    : Promise.resolve(null),
                  probeDirectCandidate(resUrl, false),
                ]);

                if (xProbe?.ok && xFinal) {
                  addScoredCandidate(xFinal, 'Direct Video', {
                    isFinalDirect: true,
                    formatHint: xProbe.isHls ? 'hls' : 'direct',
                    bonus: 200,
                  });
                }
                if (resProbe.ok) {
                  addScoredCandidate(resUrl, 'Direct Video (Verified)', {
                    isFinalDirect: true,
                    formatHint: 'direct',
                    bonus: 180,
                  });
                } else {
                  addScoredCandidate(resUrl, 'Video Stream (Session)', {
                    isFinalDirect: false,
                    formatHint: 'direct',
                    bonus: 100,
                  });
                }
              }
            }
          } catch {}
        })();
        pendingSniffs.push(task);
      });

      await page.goto(unwrapped, { waitUntil: 'domcontentloaded', timeout: 18000 }).catch(() => {});

      let clickedPlayOnce = false;
      for (let step = 0; step < 40; step += 1) {
        if (Date.now() - startTimeMs > 56000) break;
        await page.mouse
          .move(240 + ((step * 27) % 760), 220 + (step % 5) * 20, { steps: 3 })
          .catch(() => {});
        await page.waitForTimeout(1400);

        let videoAttached = false;
        for (const frame of page.frames()) {
          const frameUrl = frame.url() || unwrapped;
          const frameInfo = await frame
            .evaluate(() => {
              const domUrls: string[] = [];
              const playerUrls: string[] = [];

              const collectElements = (root: Document | ShadowRoot) => {
                root.querySelectorAll('video, source').forEach((el) => {
                  const src = (el as HTMLMediaElement).currentSrc || el.getAttribute('src') || '';
                  if (src && /^https?:\/\//i.test(src)) domUrls.push(src);
                });
                root.querySelectorAll('*').forEach((el) => {
                  if ((el as HTMLElement).shadowRoot) {
                    collectElements((el as HTMLElement).shadowRoot!);
                  }
                });
              };
              collectElements(document);

              // JW Player / video.js inspection (from jrcramos/video_link_extractor addon2-page.js)
              try {
                const w = window as unknown as {
                  jwplayer?: (id?: string) => { getPlaylist?: () => Array<{ file?: string; sources?: Array<{ file?: string }> }> };
                  videojs?: {
                    getPlayers?: () => Record<string, { currentSources?: () => Array<{ src?: string }>; playlist?: () => Array<{ sources?: Array<{ src?: string }> }> }>;
                    players?: Record<string, { currentSources?: () => Array<{ src?: string }> }>;
                  };
                  __aitMediaHits?: Array<{ raw: string; via: string }>;
                };
                if (typeof w.jwplayer === 'function') {
                  document.querySelectorAll('.jwplayer.jw-reset[id]').forEach((el) => {
                    try {
                      const pl = w.jwplayer?.(el.id)?.getPlaylist?.() || [];
                      for (const item of pl) {
                        if (item?.file) playerUrls.push(item.file);
                        item?.sources?.forEach((s) => s?.file && playerUrls.push(s.file));
                      }
                    } catch {}
                  });
                }
                if (w.videojs) {
                  const all = typeof w.videojs.getPlayers === 'function' ? w.videojs.getPlayers() : w.videojs.players;
                  Object.values(all || {}).forEach((p) => {
                    try {
                      p?.currentSources?.()?.forEach((s) => s?.src && playerUrls.push(s.src));
                    } catch {}
                  });
                }

                const hits = Array.isArray(w.__aitMediaHits) ? w.__aitMediaHits.slice(-40) : [];
                const hasVideo = Boolean(
                  document.querySelector('video')?.currentSrc || document.querySelector('video')?.src
                );
                return { domUrls, playerUrls, hits, hasVideo };
              } catch {
                return { domUrls, playerUrls, hits: [] as Array<{ raw: string; via: string }>, hasVideo: false };
              }
            })
            .catch(() => null);

          if (!frameInfo) continue;
          if (frameInfo.hasVideo) videoAttached = true;

          await Promise.all([
            ...frameInfo.domUrls.map(async (s) => {
              const p = await probeDirectCandidate(s, /\.m3u8(\?|$)/i.test(s));
              addScoredCandidate(s, p.ok ? 'Player Video Element (Verified)' : 'Player Video Element', {
                isMaster: p.isMaster,
                isFinalDirect: p.ok,
                isAudioOnly: p.isAudioOnly,
                formatHint: p.isHls ? 'hls' : 'direct',
                bonus: p.ok && !/\.m3u8(\?|$)/i.test(s) ? 180 : 0,
              });
            }),
            ...frameInfo.hits.map(async (hit) => {
              const hitKey = `${hit.via}:${hit.raw.slice(0, 120)}:${hit.raw.length}`;
              if (seenHitKeys.has(hitKey)) return;
              seenHitKeys.add(hitKey);
              const extracted = extractStaticCandidatesFromText(hit.raw, frameUrl).slice(0, 6);
              await Promise.all(
                extracted.map(async (c) => {
                  const p = await probeDirectCandidate(c.url, c.format === 'hls');
                  addScoredCandidate(c.url, p.ok ? `${c.label} (${hit.via}, Verified)` : `${c.label} (${hit.via})`, {
                    isMaster: p.ok ? p.isMaster : false,
                    isFinalDirect: p.ok,
                    isAudioOnly: p.isAudioOnly,
                    formatHint: p.ok ? (p.isHls ? 'hls' : 'direct') : c.format,
                    bonus: p.ok && p.isMaster ? 400 : 0,
                  });
                })
              );
            }),
          ]);
          for (const s of frameInfo.playerUrls) {
            addScoredCandidate(s, 'Player Playlist', { isFinalDirect: true });
          }
        }

        // If no stream candidates yet by step 4, attempt clicking standard player play buttons once
        if (!clickedPlayOnce && step === 4 && candidates.size === 0) {
          clickedPlayOnce = true;
          for (const frame of page.frames()) {
            await frame
              .evaluate(() => {
                const selectors = [
                  '.jw-display-icon-container',
                  '.vjs-big-play-button',
                  '.plyr__control--overlaid',
                  'button[aria-label*="play" i]',
                  '[data-testid*="play" i]',
                ];
                for (const sel of selectors) {
                  const btn = document.querySelector(sel) as HTMLElement | null;
                  if (btn && typeof btn.click === 'function') {
                    btn.click();
                    break;
                  }
                }
              })
              .catch(() => {});
          }
        }

        const hasVerifiedMaster = Array.from(candidates.values()).some((c) => c.score >= 1600);
        const hasVerifiedStream = Array.from(candidates.values()).some((c) => c.score >= 600);
        if (hasVerifiedMaster && (videoAttached || step >= 2)) {
          await page.waitForTimeout(800);
          break;
        }
        if (videoAttached && hasVerifiedStream && step >= 4) {
          await page.waitForTimeout(800);
          break;
        }
      }

      await Promise.allSettled(pendingSniffs.slice(-24));
      return Array.from(candidates.values()).sort((a, b) => b.score - a.score);
    } catch {
      return [];
    } finally {
      await browser.close().catch(() => {});
    }
  }

  app.post('/api/admin/extract-hls', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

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

  // Admin: Return live server-cached extracted HLS URLs keyed by Universal URL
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
      let universalUrl =
        typeof req.query.universalUrl === 'string' ? req.query.universalUrl.trim() : '';

      if (!universalUrl && itemId && itemUniversalUrlMap.has(itemId)) {
        universalUrl = itemUniversalUrlMap.get(itemId)!;
      }

      // 1. Check in-memory itemId / universalUrl caches first
      const itemHit = itemId ? itemStreamCache.get(itemId) : undefined;
      const univHit = universalUrl ? universalStreamCache.get(universalUrl) : undefined;
      let resolvedUrl = itemHit?.streamUrl || univHit?.streamUrl || '';
      let resolvedUniv = itemHit?.universalUrl || universalUrl || '';

      // 2. Query Supabase external stream store if not in memory
      if (!resolvedUrl && (itemId || universalUrl)) {
        const sbHit = await lookupStreamInSupabase(itemId, universalUrl);
        if (sbHit?.streamUrl) {
          resolvedUrl = sbHit.streamUrl;
          resolvedUniv = sbHit.universalUrl || resolvedUniv;
          const now = Date.now();
          if (itemId) {
            itemStreamCache.set(itemId, {
              streamUrl: resolvedUrl,
              universalUrl: resolvedUniv || undefined,
              updatedAt: now,
            });
          }
          if (resolvedUniv) {
            universalStreamCache.set(resolvedUniv, {
              streamUrl: resolvedUrl,
              updatedAt: now,
            });
          }
        }
      }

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

          if (cleanUniversal) {
            universalStreamCache.set(cleanUniversal, { streamUrl: cleanStream, updatedAt: now });
          }
          if (cleanId) {
            itemStreamCache.set(cleanId, {
              streamUrl: cleanStream,
              universalUrl: cleanUniversal || undefined,
              updatedAt: now,
            });
          }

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

  // View cached stream mappings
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
        res.status(upstream.status).json({ error: `Jellyfin server returned ${upstream.status}`, details: parsed });
        return;
      }

      res.json(parsed);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to connect to Jellyfin server.';
      res.status(502).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AIT server listening on port ${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start AIT server:', err);
  process.exit(1);
});
