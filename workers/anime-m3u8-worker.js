/**
 * Cloudflare Worker for aryaniiil/anime-api + Ultra-Low-Request HLS (/proxy_m3u8)
 *
 * Reduces proxy requests from 300+ `.ts` segment calls down to 1-2 `.m3u8`
 * playlist calls per anime episode by keeping `.ts` / `.m4s` media segments
 * as direct absolute upstream CDN URLs while rewriting variant `.m3u8` URLs.
 */

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range, Authorization',
};

function isBlockedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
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
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [, a, b] = ipv4.map(Number);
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

function validatePublicUrl(raw) {
  const parsed = new URL(String(raw || '').trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http/https URLs are allowed');
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error('Restricted host');
  }
  return parsed;
}

function buildProxyUrl(workerOrigin, targetUrl, referer) {
  const u = new URL('/proxy_m3u8', workerOrigin);
  u.searchParams.set('url', targetUrl);
  if (referer) u.searchParams.set('referer', referer);
  return u.toString();
}

function rewritePlaylist(text, baseUrl, workerOrigin, referer) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uriVal) => {
          try {
            const abs = new URL(uriVal, baseUrl).toString();
            const parsed = validatePublicUrl(abs);
            if (parsed.pathname.toLowerCase().endsWith('.m3u8')) {
              return `URI="${buildProxyUrl(workerOrigin, abs, referer)}"`;
            }
            return `URI="${abs}"`;
          } catch {
            return 'URI=""';
          }
        });
      }

      try {
        const abs = new URL(trimmed, baseUrl).toString();
        const parsed = validatePublicUrl(abs);
        if (parsed.pathname.toLowerCase().endsWith('.m3u8')) {
          return buildProxyUrl(workerOrigin, abs, referer);
        }
        return abs;
      } catch {
        return line;
      }
    })
    .join('\n');
}

async function handleProxyM3u8(request, reqUrl) {
  const rawTarget = reqUrl.searchParams.get('url') || '';
  if (!rawTarget) {
    return new Response(JSON.stringify({ error: 'Missing url parameter' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  let safeTarget;
  try {
    safeTarget = validatePublicUrl(rawTarget);
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  let safeReferer = '';
  const rawReferer = (reqUrl.searchParams.get('referer') || '').replace(/[\r\n]+/g, '').trim();
  if (rawReferer) {
    try {
      safeReferer = validatePublicUrl(rawReferer).toString();
    } catch {
      safeReferer = '';
    }
  }

  const upstreamHeaders = {
    'User-Agent': BROWSER_UA,
    Accept: 'application/vnd.apple.mpegurl, application/x-mpegurl, text/plain, */*',
  };
  if (safeReferer) {
    upstreamHeaders.Referer = safeReferer;
    try {
      upstreamHeaders.Origin = new URL(safeReferer).origin;
    } catch {}
  }

  // Edge cache check for playlist GETs
  const cache = caches.default;
  const cacheKey = new Request(reqUrl.toString(), { method: 'GET' });
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  let currentUrl = safeTarget.toString();
  let upstreamRes = null;
  for (let hop = 0; hop <= 5; hop += 1) {
    const res = await fetch(currentUrl, {
      method: 'GET',
      headers: upstreamHeaders,
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        upstreamRes = res;
        break;
      }
      await res.body?.cancel().catch(() => {});
      const resolved = new URL(location, currentUrl).toString();
      currentUrl = validatePublicUrl(resolved).toString();
      continue;
    }
    upstreamRes = res;
    break;
  }

  if (!upstreamRes || !upstreamRes.ok) {
    const statusCode = upstreamRes?.status || 502;
    return new Response(
      JSON.stringify({ error: `Upstream returned HTTP ${statusCode}` }),
      {
        status: statusCode === 403 ? 403 : 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      }
    );
  }

  const finalUrl = currentUrl;
  validatePublicUrl(finalUrl);

  const playlistText = await upstreamRes.text();
  if (!playlistText.trimStart().startsWith('#EXTM3U')) {
    return new Response(JSON.stringify({ error: 'Upstream response is not a valid M3U8' }), {
      status: 502,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  const rewritten = rewritePlaylist(playlistText, finalUrl, reqUrl.origin, safeReferer);
  const response = new Response(rewritten, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'public, max-age=120',
    },
  });

  return response;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const reqUrl = new URL(request.url);

    if (reqUrl.pathname === '/proxy_m3u8' || reqUrl.pathname === '/api/proxy_m3u8') {
      const response = await handleProxyM3u8(request, reqUrl);
      if (response.status === 200 && request.method === 'GET') {
        ctx.waitUntil(caches.default.put(new Request(reqUrl.toString(), { method: 'GET' }), response.clone()));
      }
      return response;
    }

    // Optional edge-cached reverse proxy for aryaniiil/anime-api backend routes (/anime/*)
    if (reqUrl.pathname.startsWith('/anime/') && env.ANIME_API_ORIGIN) {
      const cache = caches.default;
      const cacheKey = new Request(reqUrl.toString(), { method: 'GET' });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      const origin = String(env.ANIME_API_ORIGIN).replace(/\/+$/, '');
      const target = `${origin}${reqUrl.pathname}${reqUrl.search}`;
      const upstream = await fetch(target, {
        method: request.method,
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'application/json',
        },
      });

      const body = await upstream.text();
      const proxied = new Response(body, {
        status: upstream.status,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': upstream.headers.get('Content-Type') || 'application/json',
          'Cache-Control': upstream.ok ? 'public, max-age=180' : 'no-store',
        },
      });
      if (upstream.ok && request.method === 'GET') {
        ctx.waitUntil(cache.put(cacheKey, proxied.clone()));
      }
      return proxied;
    }

    return new Response(
      JSON.stringify({
        ok: true,
        service: 'anime-m3u8-cloudflare-worker',
        endpoints: ['/proxy_m3u8?url=<m3u8>&referer=<referer>'],
      }),
      { status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
    );
  },
};
