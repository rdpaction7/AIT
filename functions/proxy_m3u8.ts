const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
};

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

function validatePublicUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS protocols are permitted.');
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error('Target host is restricted for security reasons.');
  }
  return parsed;
}

async function safeFetchWithRedirects(
  initialUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxRedirects = 5
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = validatePublicUrl(initialUrl).toString();
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        return { response: res, finalUrl: currentUrl };
      }
      await res.body?.cancel().catch(() => {});
      const resolved = new URL(location, currentUrl).toString();
      currentUrl = validatePublicUrl(resolved).toString();
      continue;
    }
    return { response: res, finalUrl: currentUrl };
  }
  throw new Error('Too many redirects from external media source.');
}

function buildProxyLink(proxyPath: string, targetUrl: string, referer: string): string {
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
  return playlistText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uriVal: string) => {
          try {
            const abs = new URL(uriVal, baseUrl).toString();
            const parsed = validatePublicUrl(abs);
            if (parsed.pathname.toLowerCase().endsWith('.m3u8')) {
              return `URI="${buildProxyLink(proxyPath, abs, referer)}"`;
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
          return buildProxyLink(proxyPath, abs, referer);
        }
        return abs;
      } catch {
        return line;
      }
    })
    .join('\n');
}

export async function handleProxyM3u8Request(request: Request, proxyPath: string): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const reqUrl = new URL(request.url);
  const rawUrl = (reqUrl.searchParams.get('url') || '').trim();
  if (!rawUrl) {
    return new Response(JSON.stringify({ error: 'Missing required "url" query parameter.' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  let safeTarget: URL;
  try {
    safeTarget = validatePublicUrl(rawUrl);
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid or restricted upstream playlist URL.' }), {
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

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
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

    const { response: upstream, finalUrl } = await safeFetchWithRedirects(
      safeTarget.toString(),
      headers,
      controller.signal
    );
    clearTimeout(timeoutId);

    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      return new Response(
        JSON.stringify({ error: `Upstream playlist returned status ${upstream.status}.` }),
        {
          status: upstream.status === 403 ? 403 : 502,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        }
      );
    }

    const text = await upstream.text();
    if (!text.slice(0, 128).replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) {
      return new Response(JSON.stringify({ error: 'Upstream response is not a valid M3U8 playlist.' }), {
        status: 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }
    if (text.length > 2 * 1024 * 1024) {
      return new Response(JSON.stringify({ error: 'Playlist exceeded maximum size.' }), {
        status: 413,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const rewritten = rewriteDirectSegmentM3u8(text, finalUrl, proxyPath, safeReferer);
    return new Response(rewritten, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'public, max-age=120',
      },
    });
  } catch {
    clearTimeout(timeoutId);
    return new Response(JSON.stringify({ error: 'Unable to fetch upstream M3U8 playlist.' }), {
      status: 502,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }
}

export async function onRequest(context: { request: Request }): Promise<Response> {
  return handleProxyM3u8Request(context.request, '/proxy_m3u8');
}
