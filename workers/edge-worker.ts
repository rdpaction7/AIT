import { onRequest as handleApiRequest, type PagesEnv } from '../functions/api/[[path]].ts';
import { handleProxyM3u8Request } from '../functions/proxy_m3u8.ts';

interface ExecutionCtx {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, HEAD',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, Range, x-luffi-device-id, x-luffi-edge-token, apikey',
  'Access-Control-Allow-Credentials': 'true',
};

export default {
  async fetch(request: Request, env: PagesEnv, ctx?: ExecutionCtx): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const reqUrl = new URL(request.url);
    const path = reqUrl.pathname;
    const waitUntil =
      ctx && typeof ctx.waitUntil === 'function' ? ctx.waitUntil.bind(ctx) : () => {};

    if (path === '/proxy_m3u8' || path === '/proxy_m3u8/' || path === '/api/proxy_m3u8') {
      return handleProxyM3u8Request(request, path);
    }

    // Support both /api/* and non-prefixed playback endpoints (/player/session, /stream/play, etc.)
    const isApiRoute = path === '/api' || path.startsWith('/api/');
    const isDirectPlaybackRoute =
      path.startsWith('/player/') || path.startsWith('/stream/') || path.startsWith('/license/');

    if (isApiRoute || isDirectPlaybackRoute) {
      const normalizedPath = isApiRoute ? path : `/api${path}`;
      const rest = normalizedPath.length > 5 ? normalizedPath.slice(5) : '';
      const segments = rest ? rest.split('/').filter(Boolean) : [];

      const normalizedRequest = isApiRoute
        ? request
        : new Request(new URL(normalizedPath, request.url).toString(), request);

      return handleApiRequest({
        request: normalizedRequest,
        env,
        params: { path: segments },
        waitUntil,
        next: () =>
          env.ASSETS
            ? env.ASSETS.fetch(request)
            : Promise.resolve(new Response('Not found.', { status: 404 })),
      });
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response(
      JSON.stringify({
        ok: true,
        service: 'luffi-playback-worker',
        endpoints: [
          '/api/player/session',
          '/api/player/heartbeat',
          '/api/player/revoke',
          '/api/stream/play',
          '/proxy_m3u8?url=<m3u8>',
        ],
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          ...CORS_HEADERS,
        },
      }
    );
  },
};
