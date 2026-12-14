// Supabase Edge Function: validate-session
// Dedicated session revalidation alias forwarding cleanly to verify-license.

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response> | Response): void;
};

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const targetUrl = `${url.origin}/functions/v1/rapid-endpoint`;

  const forwardHeaders = new Headers();
  for (const name of [
    'authorization',
    'apikey',
    'origin',
    'x-luffi-device-id',
    'user-agent',
    'x-forwarded-for',
  ]) {
    const val = req.headers.get(name);
    if (val) forwardHeaders.set(name, val);
  }

  if (req.method === 'OPTIONS') {
    return fetch(targetUrl, {
      method: 'OPTIONS',
      headers: forwardHeaders,
    });
  }

  forwardHeaders.set('content-type', 'application/json');
  const rawBody = req.method === 'POST' ? await req.text().catch(() => '{}') : '{}';
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(rawBody || '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }

  return fetch(targetUrl, {
    method: req.method,
    headers: forwardHeaders,
    body: req.method === 'POST' ? JSON.stringify({ ...parsed, action: 'validate' }) : undefined,
  });
});
