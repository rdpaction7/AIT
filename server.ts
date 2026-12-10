import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { chromium } from 'playwright-core';
import {
  BROWSER_UA,
  createApiApp,
  safeFetchWithRedirects,
  unwrapWrapperPlayerUrl,
  validatePublicUrl,
  type ExtractedCandidate,
} from './server/apiApp.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function scoreStreamUrl(
  rawUrl: string,
  opts?: { isMaster?: boolean; isFinalDirect?: boolean; isAudioOnly?: boolean; isSubOnly?: boolean }
): number {
  const lower = rawUrl.toLowerCase();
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
      .replace(/(['"`])\s*\+\s*\1/g, '');

    const urlRegex = /(?:https?:)?\/\/[^\s"'<>\\`]+?\.(?:m3u8|mp4|mkv|webm)(?:\?[^\s"'<>\\`]*)?/gi;
    for (const m of normalized.match(urlRegex) || []) {
      addCandidate(m, sourceLabel || (m.toLowerCase().includes('.m3u8') ? 'HLS Stream' : 'Direct Video'));
    }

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

  scanTextForStreams(corpus);

  const dataB64Regex = /base64,([A-Za-z0-9+/=_-]{8,})/gi;
  for (const m of corpus.matchAll(dataB64Regex)) {
    const decoded = decodeBase64Flexible(m[1]);
    if (decoded) scanTextForStreams(decoded, 'Decoded Base64 Stream');
  }

  const atobRegex = /\batob\s*\(\s*['"]([A-Za-z0-9+/=_-]{12,})['"]\s*\)/gi;
  for (const m of corpus.matchAll(atobRegex)) {
    const decoded = decodeBase64Flexible(m[1]);
    if (decoded) scanTextForStreams(decoded, 'Decoded Base64 Stream');
  }

  const b64HttpRegex = /\b(aHR0c[A-Za-z0-9+/=_-]{12,})\b/g;
  for (const b64 of corpus.match(b64HttpRegex) || []) {
    const decoded = decodeBase64Flexible(b64);
    if (decoded) scanTextForStreams(decoded, 'Decoded Base64 Stream');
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
        candidates.set(safe, { url: safe, format, score, label });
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

      if (
        window.XMLHttpRequest &&
        XMLHttpRequest.prototype &&
        typeof XMLHttpRequest.prototype.send === 'function'
      ) {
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
                  const txt =
                    typeof this.response === 'string' ? this.response : JSON.stringify(this.response);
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
                addScoredCandidate(
                  resUrl,
                  isMasterFromBody ? 'Master HLS (Session)' : 'HLS Stream (Session)',
                  {
                    isMaster: isMasterFromBody,
                    isFinalDirect: false,
                    isAudioOnly: isAudioOnlyFromBody,
                    formatHint: 'hls',
                  }
                );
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

            try {
              const w = window as unknown as {
                jwplayer?: (
                  id?: string
                ) => { getPlaylist?: () => Array<{ file?: string; sources?: Array<{ file?: string }> }> };
                videojs?: {
                  getPlayers?: () => Record<
                    string,
                    { currentSources?: () => Array<{ src?: string }> }
                  >;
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
                const all =
                  typeof w.videojs.getPlayers === 'function' ? w.videojs.getPlayers() : w.videojs.players;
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
              return {
                domUrls,
                playerUrls,
                hits: [] as Array<{ raw: string; via: string }>,
                hasVideo: false,
              };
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
                addScoredCandidate(
                  c.url,
                  p.ok ? `${c.label} (${hit.via}, Verified)` : `${c.label} (${hit.via})`,
                  {
                    isMaster: p.ok ? p.isMaster : false,
                    isFinalDirect: p.ok,
                    isAudioOnly: p.isAudioOnly,
                    formatHint: p.ok ? (p.isHls ? 'hls' : 'direct') : c.format,
                    bonus: p.ok && p.isMaster ? 400 : 0,
                  }
                );
              })
            );
          }),
        ]);
        for (const s of frameInfo.playerUrls) {
          addScoredCandidate(s, 'Player Playlist', { isFinalDirect: true });
        }
      }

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

async function startServer() {
  const app = createApiApp({ extractStreamsWithHeadlessBrowser });
  const PORT = Number(process.env.PORT) || 3000;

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
