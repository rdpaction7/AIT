import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const CATALOG_PATH = path.resolve(ROOT_DIR, 'src/data/popularCatalog3000.json');

const BATCH_SIZE = Math.max(0, Number.parseInt(process.env.BATCH_SIZE || '25', 10) || 25);
const CHECK_EXISTING_LIMIT = Math.max(
  0,
  Number.parseInt(process.env.CHECK_EXISTING_LIMIT || '200', 10) || 200
);
const PRIORITY = (process.env.PRIORITY || 'newest_releases').trim();
const MAX_RUN_MINUTES = Math.max(
  5,
  Number.parseInt(process.env.MAX_RUN_MINUTES || '40', 10) || 40
);
const RETRY_FAILED_HOURS = Math.max(
  1,
  Number.parseInt(process.env.RETRY_FAILED_HOURS || '72', 10) || 72
);
const VERIFY_ONLY = String(process.env.VERIFY_ONLY || 'false').toLowerCase() === 'true';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function isBlockedHost(hostname) {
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

function validatePublicUrl(rawUrl) {
  const parsed = new URL(String(rawUrl || '').trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS protocols are permitted.');
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error('Target host is restricted.');
  }
  return parsed;
}

async function safeFetchWithRedirects(initialUrl, options = {}, maxRedirects = 5) {
  let currentUrl = validatePublicUrl(initialUrl).toString();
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
      currentUrl = validatePublicUrl(resolved).toString();
      continue;
    }
    return { response: res, finalUrl: currentUrl };
  }
  throw new Error('Too many redirects.');
}

async function verifyStreamWorking(streamUrl) {
  try {
    const parsed = validatePublicUrl(streamUrl);
    const tParam = parsed.searchParams.get('t');
    if (tParam && /^\d{10}$/.test(tParam)) {
      const expMs = Number(tParam) * 1000;
      if (expMs < Date.now() - 60_000) {
        return { working: false, reason: 'token_timestamp_expired' };
      }
    }

    const safe = parsed.toString();
    const isHls = /\.m3u8(\?|$)/i.test(safe) || safe.toLowerCase().includes('m3u8');
    const headers = { 'User-Agent': BROWSER_UA };
    if (!isHls) headers.Range = 'bytes=0-1';

    const { response, finalUrl } = await safeFetchWithRedirects(safe, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { working: false, reason: `http_${response.status}` };
    }

    const ct = (response.headers.get('content-type') || '').toLowerCase();
    if (isHls || ct.includes('mpegurl')) {
      const text = await response.text().catch(() => '');
      const head = text.slice(0, 128).replace(/^\uFEFF/, '').trimStart();
      if (!head.startsWith('#EXTM3U')) {
        return { working: false, reason: 'invalid_m3u8_header' };
      }

      if (text.includes('#EXT-X-STREAM-INF')) {
        const variantLine = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l && !l.startsWith('#'));
        if (variantLine) {
          const variantUrl = new URL(variantLine, finalUrl).toString();
          const varProbe = await safeFetchWithRedirects(variantUrl, {
            method: 'GET',
            headers: { 'User-Agent': BROWSER_UA },
            signal: AbortSignal.timeout(8000),
          });
          if (!varProbe.response.ok) {
            await varProbe.response.body?.cancel().catch(() => {});
            return { working: false, reason: `variant_http_${varProbe.response.status}` };
          }
          const varText = await varProbe.response.text().catch(() => '');
          const varHead = varText.slice(0, 128).replace(/^\uFEFF/, '').trimStart();
          if (!varHead.startsWith('#EXTM3U')) {
            return { working: false, reason: 'variant_invalid_m3u8' };
          }
        }
      }

      return { working: true, reason: 'ok' };
    }

    await response.body?.cancel().catch(() => {});
    const isVideo =
      ct.startsWith('video/') ||
      ct.includes('octet-stream') ||
      /\.(mp4|mkv|webm)(\?|$)/i.test(finalUrl);
    return { working: isVideo, reason: isVideo ? 'ok' : `unexpected_ct_${ct || 'empty'}` };
  } catch (err) {
    return { working: false, reason: err instanceof Error ? err.message : 'network_error' };
  }
}

function scoreStreamUrl(rawUrl, opts = {}) {
  const lower = rawUrl.toLowerCase();
  if (
    /\.(ts|m4s|vtt|srt|jpg|jpeg|png|webp|gif|css|js|svg|woff2?)(\?|$)/i.test(lower) ||
    /\/(?:fragment|chunk|seg[_-]?\d+)(?:[/?]|$)/i.test(lower)
  ) {
    return -1000;
  }
  let score = 0;
  if (opts.isMaster) score += 1000;
  if (opts.isFinalDirect) score += 600;
  if (/\.m3u8(\?|$)/i.test(lower) || lower.includes('m3u8')) score += 300;
  else if (/\.(mp4|mkv|webm)(\?|$)/i.test(lower)) score += 150;

  if (lower.includes('master')) score += 220;
  else if (lower.includes('playlist') || lower.includes('index')) score += 90;

  if (lower.includes('2160') || lower.includes('4k')) score += 140;
  else if (lower.includes('1080')) score += 120;
  else if (lower.includes('720')) score += 80;
  else if (lower.includes('480')) score += 30;

  if (opts.isAudioOnly || /\/a[a-z]{2,3}\//i.test(lower) || lower.includes('audio')) score -= 600;
  if (opts.isSubOnly || /\/s[a-z]{2,3}\//i.test(lower) || lower.includes('subtitle')) score -= 600;
  if (lower.includes('preview') || lower.includes('trailer') || lower.includes('sample')) score -= 200;
  return score;
}

function unpackDeanEdwardsPacker(source) {
  const match = source.match(
    /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\)/
  );
  if (!match) return '';
  try {
    const payload = match[1];
    const radix = Number(match[2]);
    let count = Number(match[3]);
    const dict = match[4].split('|');
    const encode = (c) =>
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

function decodeBase64Flexible(b64) {
  try {
    const normalized = b64.trim().replace(/-/g, '+').replace(/_/g, '/');
    if (normalized.length < 8) return '';
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    return Buffer.from(padded, 'base64').toString('utf8').trim();
  } catch {
    return '';
  }
}

function extractStaticCandidatesFromText(rawText, baseUrl) {
  const candidates = [];
  const seen = new Set();
  const addCandidate = (raw, label = 'Static Stream') => {
    try {
      const cleaned = raw
        .replace(/\\\//g, '/')
        .replace(/\\u002[fF]/g, '/')
        .replace(/\\x2[fF]/gi, '/')
        .replace(/&amp;/g, '&')
        .trim();
      const abs = new URL(cleaned, baseUrl).toString();
      const validated = validatePublicUrl(abs).toString();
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

  const scanText = (text, label) => {
    const normalized = text
      .replace(/\\\//g, '/')
      .replace(/\\u002[fF]/g, '/')
      .replace(/\\x2[fF]/gi, '/')
      .replace(/&amp;/g, '&')
      .replace(/(['"`])\s*\+\s*\1/g, '');

    const urlRegex = /(?:https?:)?\/\/[^\s"'<>\\`]+?\.(?:m3u8|mp4|mkv|webm)(?:\?[^\s"'<>\\`]*)?/gi;
    for (const m of normalized.match(urlRegex) || []) {
      addCandidate(m, label || (m.toLowerCase().includes('.m3u8') ? 'HLS Stream' : 'Direct Video'));
    }

    const encodedRegex = /https?%3A%2F%2F[^\s"'<>\\`&]+?\.(?:m3u8|mp4|mkv|webm)(?:[^\s"'<>\\`]*)/gi;
    for (const enc of normalized.match(encodedRegex) || []) {
      try {
        const decodedUrl = decodeURIComponent(enc);
        if (/^https?:\/\//i.test(decodedUrl)) addCandidate(decodedUrl, label || 'Decoded URL Stream');
      } catch {}
    }
  };

  const unpacked = unpackDeanEdwardsPacker(rawText);
  const corpus = unpacked ? `${rawText}\n${unpacked}` : rawText;
  scanText(corpus);

  for (const m of corpus.matchAll(/base64,([A-Za-z0-9+/=_-]{8,})/gi)) {
    const decoded = decodeBase64Flexible(m[1]);
    if (decoded) scanText(decoded, 'Decoded Base64 Stream');
  }
  for (const m of corpus.matchAll(/\batob\s*\(\s*['"]([A-Za-z0-9+/=_-]{12,})['"]\s*\)/gi)) {
    const decoded = decodeBase64Flexible(m[1]);
    if (decoded) scanText(decoded, 'Decoded Base64 Stream');
  }
  for (const b64 of corpus.match(/\b(aHR0c[A-Za-z0-9+/=_-]{12,})\b/g) || []) {
    const decoded = decodeBase64Flexible(b64);
    if (decoded) scanText(decoded, 'Decoded Base64 Stream');
  }

  return candidates;
}

function resolveChromiumExecutable() {
  try {
    const defaultPath = chromium.executablePath();
    if (defaultPath && fs.existsSync(defaultPath)) return defaultPath;
  } catch {}
  for (const p of [
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ]) {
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

async function extractStreamsWithHeadlessBrowser(targetUrl) {
  const candidates = new Map();
  const addScoredCandidate = (rawUrl, label, scoreOpts = {}) => {
    try {
      const safe = validatePublicUrl(rawUrl).toString();
      const score = scoreStreamUrl(safe, scoreOpts) + (scoreOpts.bonus || 0);
      if (score <= 0) return;
      const prev = candidates.get(safe);
      const format =
        scoreOpts.formatHint ||
        (safe.toLowerCase().includes('.m3u8') || scoreOpts.isMaster ? 'hls' : 'direct');
      const verified = Boolean(scoreOpts.isFinalDirect);
      if (!prev || prev.score < score || (verified && !prev.verified)) {
        candidates.set(safe, {
          url: safe,
          format,
          score,
          label,
          verified: verified || Boolean(prev?.verified),
        });
      }
    } catch {}
  };

  const probeCache = new Map();
  const probeDirectCandidate = (candidateUrl, expectHls) => {
    const existing = probeCache.get(candidateUrl);
    if (existing) return existing;
    const job = (async () => {
      try {
        const safe = validatePublicUrl(candidateUrl).toString();
        const probeHeaders = { 'User-Agent': BROWSER_UA };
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
          const isAudioOnly =
            !isMaster && text.includes('#EXT-X-MAP') && /\/a[a-z]{2,3}\//i.test(safe);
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
    });

    await ctx.addInitScript(() => {
      try {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
        Object.defineProperty(navigator, 'platform', { get: () => 'Linux x86_64' });
        Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
        Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
        if (!window.chrome) {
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

      if (!Array.isArray(window.__aitMediaHits)) {
        window.__aitMediaHits = [];
      }
      const pushHit = (raw, via) => {
        if (!raw || window.__aitMediaHits.length >= 200) return;
        window.__aitMediaHits.push({ raw, via });
      };
      const HINT_RE =
        /\.(?:m3u8|mp4|mkv|webm)(?![a-z0-9])|aHR0c|https?%3A%2F%2F|format=(?:m3u8|hls)|stream_type=hls/i;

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
                      if (txt && txt.length <= 524288 && HINT_RE.test(txt)) pushHit(txt, 'fetch-body');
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
                if (this.responseURL && HINT_RE.test(this.responseURL)) pushHit(this.responseURL, 'xhr-url');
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
          if (payload && payload.length <= 131072 && HINT_RE.test(payload)) pushHit(payload, 'postMessage');
        } catch {}
      });
    });

    const page = await ctx.newPage();
    await page.route('**/*', (route) => {
      const reqUrl = route.request().url();
      if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
        route.continue().catch(() => {});
        return;
      }
      try {
        validatePublicUrl(reqUrl);
        route.continue().catch(() => {});
      } catch {
        route.abort().catch(() => {});
      }
    });

    const HLS_QUERY_SIG_RE =
      /(?:format=(?:m3u8|hls)|stream_type=hls|protocol=hls|\/(?:manifest|playlist|master)\.m3u8|\/hls\/)/i;
    const pendingSniffs = [];
    const seenHitKeys = new Set();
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
                addScoredCandidate(xFinal, xProbe.isMaster ? 'Master HLS (Direct)' : 'HLS Stream (Direct)', {
                  isMaster: xProbe.isMaster,
                  isFinalDirect: true,
                  isAudioOnly: xProbe.isAudioOnly,
                  formatHint: 'hls',
                  bonus: xProbe.isMaster ? 500 : 120,
                });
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
          }
        } catch {}
      })();
      pendingSniffs.push(task);
    });

    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 18000 }).catch(() => {});

    let clickedPlayOnce = false;
    for (let step = 0; step < 40; step += 1) {
      if (Date.now() - startTimeMs > 56000) break;
      await page.mouse
        .move(240 + ((step * 27) % 760), 220 + (step % 5) * 20, { steps: 3 })
        .catch(() => {});
      await page.waitForTimeout(1400);

      let videoAttached = false;
      for (const frame of page.frames()) {
        const frameUrl = frame.url() || targetUrl;
        const frameInfo = await frame
          .evaluate(() => {
            const domUrls = [];
            const playerUrls = [];
            const collect = (root) => {
              root.querySelectorAll('video, source').forEach((el) => {
                const src = el.currentSrc || el.getAttribute('src') || '';
                if (src && /^https?:\/\//i.test(src)) domUrls.push(src);
              });
              root.querySelectorAll('*').forEach((el) => {
                if (el.shadowRoot) collect(el.shadowRoot);
              });
            };
            collect(document);

            const hits = Array.isArray(window.__aitMediaHits) ? window.__aitMediaHits.slice(-40) : [];
            const hasVideo = Boolean(
              document.querySelector('video')?.currentSrc || document.querySelector('video')?.src
            );
            return { domUrls, playerUrls, hits, hasVideo };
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
                addScoredCandidate(c.url, p.ok ? `${c.label} (${hit.via}, Verified)` : c.label, {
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
      }

      if (!clickedPlayOnce && step === 4 && candidates.size === 0) {
        clickedPlayOnce = true;
        for (const frame of page.frames()) {
          await frame
            .evaluate(() => {
              for (const sel of [
                '.jw-display-icon-container',
                '.vjs-big-play-button',
                '.plyr__control--overlaid',
                'button[aria-label*="play" i]',
                '[data-testid*="play" i]',
              ]) {
                const btn = document.querySelector(sel);
                if (btn && typeof btn.click === 'function') {
                  btn.click();
                  break;
                }
              }
            })
            .catch(() => {});
        }
      }

      const hasVerifiedMaster = Array.from(candidates.values()).some(
        (c) => c.verified && c.score >= 1600
      );
      const hasVerifiedStream = Array.from(candidates.values()).some(
        (c) => c.verified && c.score >= 600
      );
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
    return Array.from(candidates.values()).sort(
      (a, b) => Number(b.verified) - Number(a.verified) || b.score - a.score
    );
  } catch {
    return [];
  } finally {
    await browser.close().catch(() => {});
  }
}

const SUPABASE_URL = (
  process.env.SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL ||
  'https://ufmkryifvrcxxggpeogm.supabase.co'
).replace(/\/+$/, '');
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  '';
const SUPABASE_TABLE = process.env.SUPABASE_TABLE || 'streams';
const AIT_INGEST_URL = (
  process.env.AIT_INGEST_URL ||
  process.env.APP_URL ||
  'https://aliveinternet.vercel.app'
).replace(/\/+$/, '');
const EXTRACTOR_API_KEY = process.env.EXTRACTOR_API_KEY || 'ait-stream-key-2026';

async function fetchExistingStreamsFromStore() {
  const storeMap = new Map();
  // 1. Fetch from Supabase if configured
  if (SUPABASE_URL && !SUPABASE_URL.includes('xyzcompany') && SUPABASE_KEY) {
    try {
      const res = await fetch(
        `${SUPABASE_URL}/rest/v1/${SUPABASE_TABLE}?select=id,stream_url,universal_url,verified_at,updated_at&limit=5000`,
        {
          headers: {
            apikey: SUPABASE_KEY,
            Authorization: `Bearer ${SUPABASE_KEY}`,
            Accept: 'application/json',
          },
        }
      );
      if (res.ok) {
        const rows = await res.json();
        for (const row of rows) {
          if (row?.stream_url) {
            if (row.id) storeMap.set(row.id, row);
            if (row.universal_url) storeMap.set(row.universal_url.trim(), row);
          }
        }
        console.log(`[Store] Loaded ${storeMap.size} existing stream(s) from Supabase.`);
        return storeMap;
      }
    } catch (err) {
      console.warn(`[Store] Could not load from Supabase: ${err.message}`);
    }
  }

  // 2. Fetch from AIT Ingest cache API if available
  if (AIT_INGEST_URL) {
    try {
      const res = await fetch(`${AIT_INGEST_URL}/api/stream/cache`, {
        headers: { Accept: 'application/json' },
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.streams) {
          for (const [u, val] of Object.entries(data.streams)) {
            if (val?.streamUrl) {
              storeMap.set(u, { stream_url: val.streamUrl, updated_at: val.updatedAt });
            }
          }
        }
      }
    } catch {}
  }
  return storeMap;
}

async function saveStreamToStore(movie, streamUrl) {
  const itemId = `u_${movie.tmdbId}`;
  const universalUrl = movie.universalUrl;
  const title = movie.title;

  // 1. Save to Supabase Postgres `streams` table
  if (SUPABASE_URL && !SUPABASE_URL.includes('xyzcompany') && SUPABASE_KEY) {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/${SUPABASE_TABLE}`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates',
        },
        body: JSON.stringify({
          id: itemId,
          stream_url: streamUrl,
          universal_url: universalUrl,
          title,
          updated_at: Date.now(),
          verified_at: Date.now(),
        }),
      });
      if (res.ok) {
        console.log(`  [Store:Supabase] Saved ${movie.title} to streams table.`);
      } else {
        const text = await res.text().catch(() => '');
        console.warn(`  [Store:Supabase] HTTP ${res.status}: ${text}`);
      }
    } catch (err) {
      console.warn(`  [Store:Supabase] Error: ${err.message}`);
    }
  }

  // 2. Ingest to AIT Media Hub live cache API
  if (AIT_INGEST_URL) {
    try {
      const res = await fetch(`${AIT_INGEST_URL}/api/stream/ingest`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': EXTRACTOR_API_KEY,
        },
        body: JSON.stringify({
          id: itemId,
          universalUrl,
          streamUrl,
          title,
        }),
      });
      if (res.ok) {
        console.log(`  [Store:Ingest] Ingested ${movie.title} into app live cache.`);
      }
    } catch (err) {
      console.warn(`  [Store:Ingest] Error: ${err.message}`);
    }
  }
}

async function deleteStreamFromStore(movie) {
  const itemId = `u_${movie.tmdbId}`;
  if (SUPABASE_URL && !SUPABASE_URL.includes('xyzcompany') && SUPABASE_KEY) {
    try {
      await fetch(`${SUPABASE_URL}/rest/v1/${SUPABASE_TABLE}?id=eq.${encodeURIComponent(itemId)}`, {
        method: 'DELETE',
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
        },
      });
    } catch {}
  }
}

async function main() {
  const runStartMs = Date.now();
  const maxRunMs = MAX_RUN_MINUTES * 60 * 1000;
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));

  // 1. Fetch existing streams from External Store (NOT from Git JSON)
  const existingStore = await fetchExistingStreamsFromStore();

  const withStreams = catalog
    .map((movie, index) => {
      const stored = existingStore.get(`u_${movie.tmdbId}`) || existingStore.get(movie.universalUrl);
      return {
        movie,
        index,
        mediaUrl: stored?.stream_url || '',
        verifiedAt: stored?.verified_at || stored?.updated_at || 0,
      };
    })
    .filter((entry) => Boolean(entry.mediaUrl && entry.mediaUrl.trim()))
    .sort((a, b) => a.verifiedAt - b.verifiedAt);

  const toVerify = CHECK_EXISTING_LIMIT > 0 ? withStreams.slice(0, CHECK_EXISTING_LIMIT) : [];
  let checkedCount = 0;
  let workingCount = 0;
  let expiredCount = 0;
  const expiredIndices = new Set();

  for (let i = 0; i < toVerify.length; i += 12) {
    const chunk = toVerify.slice(i, i + 12);
    const results = await Promise.all(
      chunk.map(async ({ movie, index, mediaUrl }) => ({
        index,
        movie,
        mediaUrl,
        res: await verifyStreamWorking(mediaUrl),
      }))
    );
    for (const { index, movie, mediaUrl, res } of results) {
      checkedCount += 1;
      if (res.working) {
        workingCount += 1;
      } else {
        expiredCount += 1;
        expiredIndices.add(index);
        await deleteStreamFromStore(movie);
        console.log(`[EXPIRED] ${movie.title} (${movie.releaseYear}): ${res.reason}`);
      }
    }
  }

  console.log(
    `Verification pass: checked=${checkedCount}, working=${workingCount}, expired=${expiredCount}`
  );

  let extractedCount = 0;
  let failedCount = 0;

  if (!VERIFY_ONLY && BATCH_SIZE > 0) {
    const retryCutoffMs = Date.now() - RETRY_FAILED_HOURS * 60 * 60 * 1000;

    const sortByPriority = (a, b) => {
      if (PRIORITY === 'newly_added_reverse') {
        return b.index - a.index;
      }
      if (PRIORITY === 'catalog_order') {
        return a.index - b.index;
      }
      // Default 'newest_releases': newest releaseYear first, then newly added index
      const yearDiff = (b.movie.releaseYear || 0) - (a.movie.releaseYear || 0);
      return yearDiff !== 0 ? yearDiff : b.index - a.index;
    };

    const expiredQueue = Array.from(expiredIndices)
      .map((index) => ({ movie: catalog[index], index }))
      .sort(sortByPriority);

    const untriedQueue = catalog
      .map((movie, index) => ({ movie, index }))
      .filter(
        ({ movie, index }) =>
          !expiredIndices.has(index) &&
          !existingStore.has(`u_${movie.tmdbId}`) &&
          !existingStore.has(movie.universalUrl)
      )
      .sort(sortByPriority);

    const targetQueue = [...expiredQueue, ...untriedQueue].slice(0, BATCH_SIZE);
    console.log(
      `Extraction queue: ${targetQueue.length} movies (expired=${expiredQueue.length}, untried=${untriedQueue.length})`
    );

    for (let i = 0; i < targetQueue.length; i += 1) {
      if (Date.now() - runStartMs >= maxRunMs) {
        console.log(`Reached MAX_RUN_MINUTES (${MAX_RUN_MINUTES}m); stopping cleanly.`);
        break;
      }
      const { movie } = targetQueue[i];
      const t0 = Date.now();
      console.log(`[${i + 1}/${targetQueue.length}] Extracting: ${movie.title} (${movie.releaseYear}) -> ${movie.universalUrl}`);
      const ranked = await extractStreamsWithHeadlessBrowser(movie.universalUrl);
      let best = null;
      for (const candidate of ranked.slice(0, 5)) {
        if (candidate.verified) {
          best = candidate;
          break;
        }
        const check = await verifyStreamWorking(candidate.url);
        if (check.working) {
          best = candidate;
          break;
        }
      }
      const sec = ((Date.now() - t0) / 1000).toFixed(1);

      if (best?.url) {
        await saveStreamToStore(movie, best.url);
        existingStore.set(`u_${movie.tmdbId}`, { stream_url: best.url });
        extractedCount += 1;
        console.log(`  [OK ${sec}s] ${best.label}: ${best.url}`);
      } else {
        failedCount += 1;
        console.log(`  [MISS ${sec}s] No playable HLS/video stream found.`);
      }
    }
  }

  const totalExtractedNow = existingStore.size;
  const totalRemaining = Math.max(0, catalog.length - totalExtractedNow);
  console.log(
    `DONE: total=${catalog.length}, activeStreams=${totalExtractedNow}, remaining=${totalRemaining}, newlyExtracted=${extractedCount}, missed=${failedCount}`
  );

  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = [
      '### AIT Stream Auto-Extraction Summary',
      `- **Verified Existing:** ${checkedCount} checked (${workingCount} working, ${expiredCount} expired)`,
      `- **Batch Extracted:** ${extractedCount} succeeded, ${failedCount} no stream found`,
      `- **Catalog Coverage:** ${totalExtractedNow} / ${catalog.length} movies with active HLS URLs (${totalRemaining} remaining)`,
      '',
    ].join('\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
}

main().catch((err) => {
  console.error('Fatal extractor error:', err);
  process.exit(1);
});
