import { onRequest as handleApiRequest, type PagesEnv } from '../functions/api/[[path]].ts';
import { handleProxyM3u8Request } from '../functions/proxy_m3u8.ts';

interface ExecutionCtx {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export default {
  async fetch(request: Request, env: PagesEnv, ctx?: ExecutionCtx): Promise<Response> {
    const reqUrl = new URL(request.url);
    const path = reqUrl.pathname;
    const waitUntil =
      ctx && typeof ctx.waitUntil === 'function' ? ctx.waitUntil.bind(ctx) : () => {};

    if (path === '/proxy_m3u8' || path === '/proxy_m3u8/') {
      return handleProxyM3u8Request(request, '/proxy_m3u8');
    }

    if (path === '/api' || path.startsWith('/api/')) {
      const rest = path.length > 5 ? path.slice(5) : '';
      const segments = rest ? rest.split('/').filter(Boolean) : [];
      return handleApiRequest({
        request,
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

    return new Response('Not found.', { status: 404 });
  },
};
