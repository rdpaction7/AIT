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
  const universalStreamCache = new Map<string, { streamUrl: string; updatedAt: number }>();
  const universalExtractInFlight = new Map<string, Promise<string | null>>();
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

  function parseTmdbHintsFromUniversalUrl(rawUrl: string): {
    tmdbId: number | null;
    mediaType: 'movie' | 'tv' | '';
  } {
    try {
      const parsed = new URL(rawUrl.trim());
      const pathStr = parsed.pathname;
      const movieSlugMatch = pathStr.match(/\/m\/(?:[^/]*-)?(\d{1,10})(?:\/|$)/i);
      if (movieSlugMatch) {
        return { tmdbId: Number(movieSlugMatch[1]), mediaType: 'movie' };
      }
      const tvSlugMatch = pathStr.match(/\/(?:s|tv)\/(?:[^/]*-)?(\d{1,10})(?:\/|$)/i);
      if (tvSlugMatch) {
        return { tmdbId: Number(tvSlugMatch[1]), mediaType: 'tv' };
      }
      const tmdbPathMatch = pathStr.match(/\/(movie|tv)\/(\d{1,10})(?:[-/]|$)/i);
      if (tmdbPathMatch) {
        return {
          tmdbId: Number(tmdbPathMatch[2]),
          mediaType: tmdbPathMatch[1].toLowerCase() === 'tv' ? 'tv' : 'movie',
        };
      }
    } catch {}
    return { tmdbId: null, mediaType: '' };
  }

  async function resolveFreshUniversalStream(
    universalUrl: string,
    forceRefresh = false
  ): Promise<string | null> {
    const cleanUrl = universalUrl.trim();
    if (!cleanUrl) return null;

    if (!forceRefresh) {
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
        let ranked = (await extractStreamsWithStaticPass(safeUrl)).sort((a, b) => b.score - a.score);
        if (ranked.length === 0) {
          ranked = await extractStreamsWithHeadlessBrowser(safeUrl);
        }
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
        const cached = universalStreamCache.get(sealed.universalUrl);
        if (cached?.streamUrl) {
          targetUrl = cached.streamUrl;
        } else if (sealed.mediaUrl) {
          targetUrl = unwrapWrapperPlayerUrl(sealed.mediaUrl);
        } else {
          didRefreshUniversal = true;
          targetUrl = (await resolveFreshUniversalStream(sealed.universalUrl, false)) || '';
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
        if (probeAttempt) {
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
        validatePublicUrl(targetUrl, false);
        const probeInfo = cachedProbe || (await inspectMediaWithFfprobe(targetUrl));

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
      let { response: upstream, finalUrl } = await safeFetchWithRedirects(targetUrl, {
        method: 'GET',
        headers: buildPlayHeaders(isPresignedS3, reqRange),
        signal: controller.signal,
      });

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

      // If cached/sealed stream expired during playback start, automatically re-extract from Universal URL
      if (sealed.universalUrl && sealed.sourceType !== 'embed' && isUpstreamFailureOrHtml(upstream, finalUrl)) {
        await upstream.body?.cancel().catch(() => {});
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
        res.status(upstream.status === 429 ? 429 : 502).end();
        return;
      }

      const ct = upstream.headers.get('content-type');
      if (detectFormatFromHints(finalUrl, ct) === 'hls') {
        const text = await upstream.text();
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

  // --- TMDB Metadata Lookup Proxy (Admin Only) ---
  async function tmdbFetchJson(
    endpointBase: string,
    apiPath: string,
    clientKey?: string
  ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
    const cleanBase = validatePublicUrl(endpointBase || 'https://api.themoviedb.org/3', true)
      .toString()
      .replace(/\/+$/, '');
    const keyFromClient =
      typeof clientKey === 'string' && clientKey !== 'YOUR_TMDB_API_KEY_HERE'
        ? clientKey.trim()
        : '';
    const effectiveKey = keyFromClient || (process.env.TMDB_API_KEY || '').trim();
    if (!effectiveKey || effectiveKey === 'YOUR_TMDB_API_KEY_HERE') {
      throw new Error(
        'TMDB API key is not configured. Replace YOUR_TMDB_API_KEY_HERE in TMDB_API_CONFIG inside src/App.tsx or configure TMDB_API_KEY.'
      );
    }

    const url = new URL(`${cleanBase}${apiPath}`);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (effectiveKey.startsWith('eyJ')) {
      headers.Authorization = `Bearer ${effectiveKey}`;
    } else {
      url.searchParams.set('api_key', effectiveKey);
    }

    const upstream = await fetch(url.toString(), { method: 'GET', headers });
    const data = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: upstream.ok, status: upstream.status, data };
  }

  function mapTmdbGenres(rawGenres: Array<{ id?: number; name?: string }> | undefined): string[] {
    const out: string[] = [];
    for (const g of rawGenres || []) {
      const name = (g.name || '').trim();
      if (!name) continue;
      if (name === 'Science Fiction') out.push('Sci-Fi');
      else if (name === 'Action & Adventure') out.push('Action', 'Adventure');
      else if (name === 'Sci-Fi & Fantasy') out.push('Sci-Fi', 'Fantasy');
      else if (name === 'War & Politics') out.push('War', 'Politics');
      else out.push(name);
    }
    return Array.from(new Set(out)).slice(0, 8);
  }

  function classifyTmdbCategory(
    mediaType: 'movie' | 'tv',
    genres: Array<{ id?: number; name?: string }> | undefined,
    originalLanguage?: string,
    originCountries?: string[]
  ): 'movie' | 'tv_show' | 'anime' {
    const isAnimation = (genres || []).some(
      (g) => g.id === 16 || (g.name || '').toLowerCase() === 'animation'
    );
    const isJapanese =
      (originalLanguage || '').toLowerCase() === 'ja' ||
      (originCountries || []).some((c) => c.toUpperCase() === 'JP');
    if (isAnimation && isJapanese) return 'anime';
    return mediaType === 'tv' ? 'tv_show' : 'movie';
  }

  app.post('/api/tmdb/search', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      const { query: rawQuery = '', mediaType = 'multi', endpoint, apiKey } = (req.body ?? {}) as Record<string, string>;
      const q = String(rawQuery).trim();
      if (!q) {
        res.status(400).json({ error: 'Enter a movie/series title or TMDB code.' });
        return;
      }

      const typeSeg = mediaType === 'movie' || mediaType === 'tv' ? mediaType : 'multi';
      const { ok, status, data } = await tmdbFetchJson(
        endpoint || 'https://api.themoviedb.org/3',
        `/search/${typeSeg}?query=${encodeURIComponent(q)}&include_adult=false&language=en-US&page=1`,
        apiKey
      );
      if (!ok) {
        res.status(status === 401 ? 401 : 502).json({
          error: (data.status_message as string) || `TMDB returned HTTP ${status}.`,
        });
        return;
      }

      const rawResults = Array.isArray(data.results) ? (data.results as Array<Record<string, unknown>>) : [];
      const items = rawResults
        .filter((r) => {
          const mt = (r.media_type as string) || typeSeg;
          return mt === 'movie' || mt === 'tv';
        })
        .slice(0, 12)
        .map((r) => {
          const mt = ((r.media_type as string) || typeSeg) === 'tv' ? 'tv' : 'movie';
          const dateStr = String(r.release_date || r.first_air_date || '');
          const yearMatch = dateStr.match(/^(\d{4})/);
          return {
            tmdbId: Number(r.id),
            mediaType: mt as 'movie' | 'tv',
            title: String(r.title || r.name || ''),
            releaseYear: yearMatch ? Number(yearMatch[1]) : null,
            posterPath: typeof r.poster_path === 'string' ? r.poster_path : '',
            overview: typeof r.overview === 'string' ? r.overview : '',
            originalLanguage: typeof r.original_language === 'string' ? r.original_language : '',
          };
        });

      res.json({ results: items });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'TMDB search failed.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  async function resolveTmdbFallbackViaWikidataAndOmdb(
    numId: number,
    mediaType: string
  ): Promise<{
    tmdbId: number;
    tmdbMediaType: 'movie' | 'tv';
    title: string;
    description: string;
    releaseYear: number | null;
    posterPath: string;
    backdropPath: string;
    durationSeconds: number | null;
    authorOrCreator: string;
    category: 'movie' | 'tv_show' | 'anime';
    genres: string[];
    seasons: Array<{ seasonNumber: number; name: string; episodeCount: number }>;
  } | null> {
    let resolvedType: 'movie' | 'tv' = mediaType === 'tv' ? 'tv' : 'movie';
    let imdbId = '';
    let wdLabel = '';

    // 1) Fast Wikidata REST search via haswbstatement (usually <1s)
    const searchProps: Array<{ prop: 'P4947' | 'P4983'; kind: 'movie' | 'tv' }> =
      mediaType === 'tv'
        ? [{ prop: 'P4983', kind: 'tv' }]
        : mediaType === 'movie'
        ? [{ prop: 'P4947', kind: 'movie' }]
        : [
            { prop: 'P4947', kind: 'movie' },
            { prop: 'P4983', kind: 'tv' },
          ];

    for (const sp of searchProps) {
      const srResp = await fetch(
        `https://www.wikidata.org/w/api.php?action=query&list=search&srsearch=haswbstatement:${sp.prop}=${numId}&format=json`,
        {
          headers: { 'User-Agent': 'AIT-Media-App/1.0' },
          signal: AbortSignal.timeout(4500),
        }
      ).catch(() => null);
      const srJson = srResp?.ok
        ? ((await srResp.json().catch(() => null)) as {
            query?: { search?: Array<{ title?: string }> };
          } | null)
        : null;
      const qid = srJson?.query?.search?.[0]?.title?.trim();
      if (qid) {
        const entResp = await fetch(
          `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(
            qid
          )}&props=claims|labels&languages=en&format=json`,
          {
            headers: { 'User-Agent': 'AIT-Media-App/1.0' },
            signal: AbortSignal.timeout(4500),
          }
        ).catch(() => null);
        const entJson = entResp?.ok
          ? ((await entResp.json().catch(() => null)) as {
              entities?: Record<
                string,
                {
                  claims?: { P345?: Array<{ mainsnak?: { datavalue?: { value?: string } } }> };
                  labels?: { en?: { value?: string } };
                }
              >;
            } | null)
          : null;
        const entity = entJson?.entities?.[qid];
        imdbId = entity?.claims?.P345?.[0]?.mainsnak?.datavalue?.value?.trim() || '';
        wdLabel = entity?.labels?.en?.value?.trim() || '';
        resolvedType = sp.kind;
        if (imdbId || wdLabel) break;
      }
    }

    // 2) SPARQL fallback if REST search missed
    if (!imdbId && !wdLabel) {
      const propClause =
        mediaType === 'tv'
          ? `?item wdt:P4983 "${numId}".`
          : mediaType === 'movie'
          ? `?item wdt:P4947 "${numId}".`
          : `{ ?item wdt:P4947 "${numId}". BIND("movie" AS ?kind) } UNION { ?item wdt:P4983 "${numId}". BIND("tv" AS ?kind) }`;

      const sparql = `SELECT ?imdb ?label ?kind WHERE { ${propClause} OPTIONAL { ?item wdt:P345 ?imdb. } SERVICE wikibase:label { bd:serviceParam wikibase:language "en". ?item rdfs:label ?label. } } LIMIT 5`;
      const wdResp = await fetch(
        `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
        {
          headers: {
            'User-Agent': 'AIT-Media-App/1.0',
            Accept: 'application/sparql-results+json',
          },
          signal: AbortSignal.timeout(5000),
        }
      ).catch(() => null);

      const wdJson = wdResp?.ok
        ? ((await wdResp.json().catch(() => null)) as {
            results?: {
              bindings?: Array<{
                imdb?: { value?: string };
                label?: { value?: string };
                kind?: { value?: string };
              }>;
            };
          } | null)
        : null;

      const firstRow = wdJson?.results?.bindings?.[0];
      if (!firstRow) return null;
      if (mediaType === 'tv' || firstRow.kind?.value === 'tv') resolvedType = 'tv';
      imdbId = firstRow.imdb?.value?.trim() || '';
      wdLabel = firstRow.label?.value?.trim() || '';
    }

    if (!imdbId && !wdLabel) return null;

    const cineType = resolvedType === 'tv' ? 'series' : 'movie';
    const [omdbResp, cineResp] = await Promise.all([
      imdbId
        ? omdbFetchJson({ i: imdbId, plot: 'full' }).catch(() => null)
        : wdLabel
        ? omdbFetchJson({ t: wdLabel, type: cineType, plot: 'full' }).catch(() => null)
        : Promise.resolve(null),
      imdbId
        ? fetch(`https://v3-cinemeta.strem.io/meta/${cineType}/${imdbId}.json`, {
            signal: AbortSignal.timeout(5000),
          }).catch(() => null)
        : Promise.resolve(null),
    ]);

    const omdbData: Record<string, unknown> =
      omdbResp?.ok && omdbResp.data?.Response !== 'False' ? omdbResp.data : {};
    let cineMeta: Record<string, unknown> = {};
    if (cineResp?.ok) {
      const cineJson = (await cineResp.json().catch(() => ({}))) as {
        meta?: Record<string, unknown>;
      };
      cineMeta = cineJson.meta || {};
    }

    const title = String(omdbData.Title || cineMeta.name || wdLabel || '').trim();
    if (!title) return null;

    const rawPlot = String(omdbData.Plot || cineMeta.description || '').trim();
    const description = rawPlot && rawPlot !== 'N/A' ? rawPlot : '';
    const releaseYear =
      parseOmdbYear(String(omdbData.Year || cineMeta.releaseInfo || '')) || null;
    const omdbPoster =
      typeof omdbData.Poster === 'string' && omdbData.Poster !== 'N/A' ? omdbData.Poster : '';
    const cinePoster = typeof cineMeta.poster === 'string' ? cineMeta.poster : '';
    const posterPath = omdbPoster || cinePoster;
    const backdropPath = typeof cineMeta.background === 'string' ? cineMeta.background : '';
    const durationSeconds = parseOmdbDuration(String(omdbData.Runtime || cineMeta.runtime || ''));

    const rawDirector = String(
      omdbData.Director ||
        (Array.isArray(cineMeta.director) ? (cineMeta.director as string[]).join(', ') : '') ||
        omdbData.Writer ||
        ''
    ).trim();
    const authorOrCreator = rawDirector && rawDirector !== 'N/A' ? rawDirector : '';

    const rawGenreStr =
      typeof omdbData.Genre === 'string' && omdbData.Genre !== 'N/A'
        ? omdbData.Genre
        : Array.isArray(cineMeta.genres)
        ? (cineMeta.genres as string[]).join(', ')
        : '';
    const genres = rawGenreStr
      .split(',')
      .map((g) => g.trim())
      .filter((g) => g && g !== 'N/A')
      .map((g) => (g === 'Science Fiction' ? 'Sci-Fi' : g))
      .slice(0, 8);

    const category = classifyOmdbCategory(
      resolvedType === 'tv' ? 'series' : 'movie',
      rawGenreStr,
      typeof omdbData.Language === 'string' ? omdbData.Language : '',
      typeof omdbData.Country === 'string' ? omdbData.Country : ''
    );

    const totalSeasons = Number(omdbData.totalSeasons) || 0;
    const seasons =
      resolvedType === 'tv' && totalSeasons > 0
        ? Array.from({ length: Math.min(totalSeasons, 40) }, (_, idx) => ({
            seasonNumber: idx + 1,
            name: `Season ${idx + 1}`,
            episodeCount: 0,
          }))
        : [];

    return {
      tmdbId: numId,
      tmdbMediaType: resolvedType,
      title,
      description,
      releaseYear,
      posterPath,
      backdropPath,
      durationSeconds,
      authorOrCreator,
      category,
      genres,
      seasons,
    };
  }

  const tmdbDetailsCache = new Map<string, { payload: Record<string, unknown>; cachedAt: number }>();
  const tmdbDetailsInFlight = new Map<string, Promise<Record<string, unknown> | null>>();
  const TMDB_CACHE_TTL_MS = 15 * 60 * 1000;

  app.post('/api/tmdb/details', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      const { tmdbId, mediaType = 'auto', endpoint, apiKey } = (req.body ?? {}) as {
        tmdbId?: number | string;
        mediaType?: string;
        endpoint?: string;
        apiKey?: string;
      };

      const numId = Number(tmdbId);
      if (!Number.isInteger(numId) || numId <= 0) {
        res.status(400).json({ error: 'Valid numeric TMDB ID code is required.' });
        return;
      }

      const keyFromClient =
        typeof apiKey === 'string' && apiKey !== 'YOUR_TMDB_API_KEY_HERE' ? apiKey.trim() : '';
      const hasTmdbKey = Boolean(keyFromClient || (process.env.TMDB_API_KEY || '').trim());

      const cacheKey = `${mediaType}:${numId}:${hasTmdbKey ? 'tmdb' : 'fallback'}`;
      const cachedTmdb = tmdbDetailsCache.get(cacheKey);
      if (cachedTmdb && Date.now() - cachedTmdb.cachedAt < TMDB_CACHE_TTL_MS) {
        res.json(cachedTmdb.payload);
        return;
      }

      if (!hasTmdbKey) {
        let pending = tmdbDetailsInFlight.get(cacheKey);
        if (!pending) {
          pending = resolveTmdbFallbackViaWikidataAndOmdb(numId, mediaType).finally(() => {
            tmdbDetailsInFlight.delete(cacheKey);
          });
          tmdbDetailsInFlight.set(cacheKey, pending);
        }
        const fallback = await pending;
        if (fallback) {
          tmdbDetailsCache.set(cacheKey, { payload: fallback, cachedAt: Date.now() });
          res.json(fallback);
          return;
        }
        res.status(404).json({
          error: `Could not resolve TMDB ID ${numId} without a TMDB_API_KEY configured.`,
        });
        return;
      }

      const tryTypes: Array<'movie' | 'tv'> =
        mediaType === 'tv' ? ['tv'] : mediaType === 'movie' ? ['movie'] : ['movie', 'tv'];

      let resolvedType: 'movie' | 'tv' = tryTypes[0];
      let details: Record<string, unknown> | null = null;
      let lastError = 'TMDB item not found.';

      for (const t of tryTypes) {
        const resp = await tmdbFetchJson(
          endpoint || 'https://api.themoviedb.org/3',
          `/${t}/${numId}?append_to_response=credits&language=en-US`,
          apiKey
        );
        if (resp.ok) {
          resolvedType = t;
          details = resp.data;
          break;
        }
        lastError = (resp.data.status_message as string) || `TMDB returned HTTP ${resp.status}.`;
        if (resp.status === 401) {
          res.status(401).json({ error: lastError });
          return;
        }
      }

      if (!details) {
        res.status(404).json({ error: lastError });
        return;
      }

      const rawGenres = Array.isArray(details.genres)
        ? (details.genres as Array<{ id?: number; name?: string }>)
        : [];
      const originalLanguage =
        typeof details.original_language === 'string' ? details.original_language : '';
      const originCountries = Array.isArray(details.origin_country)
        ? (details.origin_country as string[])
        : [];

      const dateStr = String(details.release_date || details.first_air_date || '');
      const yearMatch = dateStr.match(/^(\d{4})/);

      let durationSeconds: number | null = null;
      if (typeof details.runtime === 'number' && details.runtime > 0) {
        durationSeconds = Math.round(details.runtime * 60);
      } else if (Array.isArray(details.episode_run_time) && details.episode_run_time.length > 0) {
        const mins = Number(details.episode_run_time[0]);
        if (mins > 0) durationSeconds = Math.round(mins * 60);
      }

      let authorOrCreator = '';
      if (resolvedType === 'movie') {
        const credits = details.credits as { crew?: Array<{ job?: string; name?: string }> } | undefined;
        const directors = (credits?.crew || [])
          .filter((c) => c.job === 'Director' && c.name)
          .map((c) => String(c.name));
        authorOrCreator = directors.slice(0, 2).join(', ');
      } else {
        const creators = Array.isArray(details.created_by)
          ? (details.created_by as Array<{ name?: string }>)
              .map((c) => String(c.name || '').trim())
              .filter(Boolean)
          : [];
        authorOrCreator = creators.slice(0, 2).join(', ');
      }

      const seasons = Array.isArray(details.seasons)
        ? (details.seasons as Array<Record<string, unknown>>)
            .filter((s) => Number(s.season_number) > 0)
            .map((s) => ({
              seasonNumber: Number(s.season_number),
              name: String(s.name || `Season ${s.season_number}`),
              episodeCount: Number(s.episode_count || 0),
            }))
        : [];

      res.json({
        tmdbId: numId,
        tmdbMediaType: resolvedType,
        title: String(details.title || details.name || ''),
        description: String(details.overview || ''),
        releaseYear: yearMatch ? Number(yearMatch[1]) : null,
        posterPath: typeof details.poster_path === 'string' ? details.poster_path : '',
        backdropPath: typeof details.backdrop_path === 'string' ? details.backdrop_path : '',
        durationSeconds,
        authorOrCreator,
        category: classifyTmdbCategory(resolvedType, rawGenres, originalLanguage, originCountries),
        genres: mapTmdbGenres(rawGenres),
        seasons,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch TMDB details.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
  });

  app.post('/api/tmdb/season', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await verifyAdminFirebaseToken(idToken);

      const { tmdbId, seasonNumber = 1, endpoint, apiKey } = (req.body ?? {}) as {
        tmdbId?: number | string;
        seasonNumber?: number | string;
        endpoint?: string;
        apiKey?: string;
      };
      const numId = Number(tmdbId);
      const sNum = Number(seasonNumber);
      if (!Number.isInteger(numId) || numId <= 0 || !Number.isInteger(sNum) || sNum <= 0) {
        res.status(400).json({ error: 'Valid TMDB ID and season number are required.' });
        return;
      }

      const { ok, status, data } = await tmdbFetchJson(
        endpoint || 'https://api.themoviedb.org/3',
        `/tv/${numId}/season/${sNum}?language=en-US`,
        apiKey
      );
      if (!ok) {
        res.status(status === 401 ? 401 : 502).json({
          error: (data.status_message as string) || `TMDB returned HTTP ${status}.`,
        });
        return;
      }

      const eps = Array.isArray(data.episodes)
        ? (data.episodes as Array<Record<string, unknown>>).map((ep) => ({
            episodeNumber: Number(ep.episode_number || 1),
            seasonNumber: Number(ep.season_number || sNum),
            title: String(ep.name || `Episode ${ep.episode_number}`),
            description: String(ep.overview || ''),
            durationSeconds:
              typeof ep.runtime === 'number' && ep.runtime > 0 ? Math.round(ep.runtime * 60) : null,
          }))
        : [];

      res.json({ episodes: eps });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch TMDB season.';
      res.status(msg.includes('Admin') ? 403 : 400).json({ error: msg });
    }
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
    // Exclude non-playable segment / asset files
    if (/\.(ts|m4s|vtt|srt|jpg|jpeg|png|webp|gif|css|js|svg|woff2?)(\?|$)/i.test(lower)) {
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

  function extractStaticCandidatesFromText(rawText: string, baseUrl: string): ExtractedCandidate[] {
    const candidates: ExtractedCandidate[] = [];
    const seen = new Set<string>();
    const addCandidate = (raw: string, label = 'Static Stream') => {
      try {
        const cleaned = raw.replace(/\\\//g, '/').replace(/&amp;/g, '&').trim();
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

    const unpacked = unpackDeanEdwardsPacker(rawText);
    const corpus = unpacked ? `${rawText}\n${unpacked}` : rawText;
    const unescaped = corpus.replace(/\\\//g, '/');

    const urlRegex = /(?:https?:)?\/\/[^\s"'<>`]+?\.(?:m3u8|mp4|mkv|webm)(?:\?[^\s"'<>`]*)?/gi;
    for (const m of unescaped.match(urlRegex) || []) {
      addCandidate(m, m.toLowerCase().includes('.m3u8') ? 'HLS Stream' : 'Direct Video');
    }

    // Check Base64 strings that decode to stream URLs
    const b64Regex = /\b(aHR0c[A-Za-z0-9+/=_-]{16,})\b/g;
    for (const b64 of unescaped.match(b64Regex) || []) {
      try {
        const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
        const decoded = Buffer.from(padded, 'base64').toString('utf8').trim();
        if (/^https?:\/\/.+\.(?:m3u8|mp4|mkv|webm)/i.test(decoded)) {
          addCandidate(decoded, 'Decoded Stream');
        }
      } catch {}
    }

    return candidates;
  }

  async function extractStreamsWithStaticPass(
    startUrl: string,
    depth = 0,
    visited = new Set<string>(),
    referer = ''
  ): Promise<ExtractedCandidate[]> {
    if (depth > 2 || visited.has(startUrl)) return [];
    visited.add(startUrl);

    const unwrapped = unwrapWrapperPlayerUrl(startUrl);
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

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const headers: Record<string, string> = {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/json,*/*',
      };
      if (referer) headers.Referer = referer;

      const { response: upstream, finalUrl } = await safeFetchWithRedirects(unwrapped, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('mpegurl')) {
        await upstream.body?.cancel().catch(() => {});
        return [
          {
            url: finalUrl,
            format: 'hls',
            score: scoreStreamUrl(finalUrl, { isFinalDirect: true, isMaster: true }),
            label: 'HLS Playlist',
          },
        ];
      }
      if (ct.startsWith('video/')) {
        await upstream.body?.cancel().catch(() => {});
        return [
          {
            url: finalUrl,
            format: 'direct',
            score: scoreStreamUrl(finalUrl, { isFinalDirect: true }),
            label: 'Direct Video',
          },
        ];
      }

      const text = await upstream.text();
      const found = extractStaticCandidatesFromText(text, finalUrl);
      if (found.length > 0) return found;

      // Follow up to 3 iframe embeds if current page had no direct stream
      if (depth < 2) {
        const iframeMatches = [...text.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)]
          .map((m) => m[1])
          .filter((src) => src && !src.startsWith('about:') && !src.includes('youtube.com'));
        for (const iframeSrc of iframeMatches.slice(0, 3)) {
          try {
            const absIframe = validatePublicUrl(new URL(iframeSrc, finalUrl).toString(), false).toString();
            const sub = await extractStreamsWithStaticPass(absIframe, depth + 1, visited, finalUrl);
            if (sub.length > 0) return sub;
          } catch {}
        }
      }
      return [];
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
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

  async function extractStreamsWithHeadlessBrowser(targetUrl: string): Promise<ExtractedCandidate[]> {
    const candidates = new Map<string, ExtractedCandidate>();
    const executablePath = resolveChromiumExecutable();
    const browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
      ],
    });

    try {
      const ctx = await browser.newContext({
        userAgent: BROWSER_UA,
        viewport: { width: 1280, height: 720 },
      });
      await ctx.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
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

      page.on('response', async (res) => {
        try {
          const status = res.status();
          if (status !== 200 && status !== 206) return;
          const resUrl = res.url();
          const headers = res.headers();
          const ct = (headers['content-type'] || '').toLowerCase();

          if (ct.includes('mpegurl') || /\.m3u8(\?|$)/i.test(resUrl)) {
            // Check if proxy header exposes clean final destination (e.g. x-final-destination) immediately
            const xFinal = headers['x-final-destination']?.trim();
            if (xFinal) {
              try {
                const safeFinal = validatePublicUrl(xFinal, false).toString();
                const directTest = await safeFetchWithRedirects(safeFinal, {
                  method: 'GET',
                  headers: { 'User-Agent': BROWSER_UA },
                  signal: AbortSignal.timeout(4500),
                });
                if (directTest.response.ok) {
                  const directText = await directTest.response.text().catch(() => '');
                  if (directText.includes('#EXTM3U')) {
                    const directMaster = directText.includes('#EXT-X-STREAM-INF');
                    const directAudioOnly =
                      !directMaster &&
                      directText.includes('#EXT-X-MAP') &&
                      /\/a[a-z]{2,3}\//i.test(safeFinal);
                    const score = scoreStreamUrl(safeFinal, {
                      isMaster: directMaster,
                      isFinalDirect: true,
                      isAudioOnly: directAudioOnly,
                    });
                    if (score > 0) {
                      candidates.set(safeFinal, {
                        url: safeFinal,
                        format: 'hls',
                        score,
                        label: directMaster ? 'Master HLS (Direct)' : 'HLS Stream (Direct)',
                      });
                    }
                  }
                } else {
                  await directTest.response.body?.cancel().catch(() => {});
                }
              } catch {}
            }

            const body = await res.text().catch(() => '');
            if (!body.includes('#EXTM3U')) return;
            const isMaster = body.includes('#EXT-X-STREAM-INF');
            const isAudioOnly =
              !isMaster &&
              body.includes('#EXT-X-MAP') &&
              (/\/a[a-z]{2,3}\//i.test(resUrl) || /\/a[a-z]{2,3}\//i.test(headers['x-final-destination'] || ''));

            const reqHeaders = res.request().headers();
            // Verify whether resUrl works directly without custom origin lock
            let worksDirectly = false;
            try {
              const probe = await safeFetchWithRedirects(resUrl, {
                method: 'GET',
                headers: { 'User-Agent': BROWSER_UA },
                signal: AbortSignal.timeout(3500),
              });
              worksDirectly = probe.response.ok;
              await probe.response.body?.cancel().catch(() => {});
            } catch {}

            if (worksDirectly || !reqHeaders['origin']) {
              const score = scoreStreamUrl(resUrl, {
                isMaster,
                isFinalDirect: worksDirectly,
                isAudioOnly,
              });
              if (score > 0) {
                candidates.set(resUrl, {
                  url: resUrl,
                  format: 'hls',
                  score,
                  label: isMaster ? 'Master HLS' : 'HLS Stream',
                });
              }
            }
          } else if (ct.startsWith('video/') || /\.(mp4|mkv|webm)(\?|$)/i.test(resUrl)) {
            const len = Number(headers['content-length'] || 0);
            if (!len || len > 150_000) {
              const score = scoreStreamUrl(resUrl, { isFinalDirect: true });
              if (score > 0) {
                candidates.set(resUrl, {
                  url: resUrl,
                  format: 'direct',
                  score,
                  label: 'Direct Video',
                });
              }
            }
          }
        } catch {}
      });

      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 22000 }).catch(() => {});

      for (let step = 0; step < 16; step += 1) {
        await page.waitForTimeout(1500);
        const domStreams = await page
          .evaluate(() => {
            const out: string[] = [];
            document.querySelectorAll('video, source').forEach((el) => {
              const src = (el as HTMLMediaElement).currentSrc || el.getAttribute('src') || '';
              if (src && /^https?:\/\//i.test(src)) out.push(src);
            });
            return out;
          })
          .catch(() => [] as string[]);

        for (const s of domStreams) {
          try {
            const safe = validatePublicUrl(s, false).toString();
            const score = scoreStreamUrl(safe, { isFinalDirect: true });
            if (score > 0 && !candidates.has(safe)) {
              candidates.set(safe, {
                url: safe,
                format: safe.toLowerCase().includes('.m3u8') ? 'hls' : 'direct',
                score,
                label: 'Player Video Element',
              });
            }
          } catch {}
        }

        const hasMaster = Array.from(candidates.values()).some((c) => c.score >= 1000);
        const videoAttached = await page
          .evaluate(() => Boolean(document.querySelector('video')?.currentSrc || document.querySelector('video')?.src))
          .catch(() => false);

        if (videoAttached && hasMaster) {
          await page.waitForTimeout(1500);
          break;
        }
        if (videoAttached && candidates.size > 0 && step >= 4) {
          await page.waitForTimeout(1000);
          break;
        }
      }

      return Array.from(candidates.values()).sort((a, b) => b.score - a.score);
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

      const { targetUrl = '', force = false } = (req.body ?? {}) as {
        targetUrl?: string;
        force?: boolean;
      };
      const cleanUrl = String(targetUrl).trim();
      if (!cleanUrl) {
        res.status(400).json({ error: 'Target extraction URL is required.' });
        return;
      }

      const parsed = validatePublicUrl(cleanUrl, false).toString();
      const tmdbHints = parseTmdbHintsFromUniversalUrl(parsed);

      if (force) {
        universalStreamCache.delete(parsed);
      }

      // 1) Fast static/JSON/iframe pass
      let ranked = (await extractStreamsWithStaticPass(parsed)).sort((a, b) => b.score - a.score);

      // 2) Full headless browser SPA network sniffer fallback (for React/Vite players like sleepy.lat)
      if (ranked.length === 0) {
        ranked = await extractStreamsWithHeadlessBrowser(parsed);
      }

      if (ranked.length > 0) {
        const best = ranked[0];
        universalStreamCache.set(parsed, {
          streamUrl: best.url,
          updatedAt: Date.now(),
        });
        res.json({
          streamUrl: best.url,
          format: best.format,
          detectedTmdbId: tmdbHints.tmdbId,
          detectedTmdbType: tmdbHints.mediaType,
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
