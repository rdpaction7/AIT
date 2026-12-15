// Supabase Edge Function: generate-keys
// Securely generates Luffi license keys, enforces the 1,000 keys/day UTC quota,
// and verifies admin authorization via Firebase ID token or secret key.

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response> | Response): void;
};

const DEFAULT_FIREBASE_PROJECT_ID = 'aliveinternet-2be17';
const ADMIN_EMAILS = new Set(['sapnalalwani0000@gmail.com', 'tanishqlalwani202@gmail.com']);
const DAILY_KEY_QUOTA = 1000;

function getAllowedCorsOrigin(req: Request): string {
  const origin = (req.headers.get('origin') || '').trim();
  if (!origin) return 'https://luffi.tech';
  try {
    const host = new URL(origin).hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === 'luffi.tech' ||
      host.endsWith('.luffi.tech') ||
      host.endsWith('.pages.dev') ||
      host.endsWith('.vercel.app') ||
      host.endsWith('.run.app')
    ) {
      return origin;
    }
  } catch {}
  return 'https://luffi.tech';
}

function buildCorsHeaders(req: Request): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': getAllowedCorsOrigin(req),
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, apikey, x-client-info, x-admin-key',
    Vary: 'Origin',
    'Cache-Control': 'no-store',
  };
}

function jsonResponse(req: Request, status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...buildCorsHeaders(req),
    },
  });
}

function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

let cachedGoogleJwks: { keys: Array<Record<string, unknown>>; expiresAt: number } | null = null;

async function fetchGooglePublicJwks(): Promise<Array<Record<string, unknown>>> {
  if (cachedGoogleJwks && Date.now() < cachedGoogleJwks.expiresAt) {
    return cachedGoogleJwks.keys;
  }
  const res = await fetch(
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
  );
  if (!res.ok) throw new Error('Failed to fetch Google auth certificates.');
  const json = (await res.json()) as { keys?: Array<Record<string, unknown>> };
  const keys = Array.isArray(json.keys) ? json.keys : [];
  cachedGoogleJwks = { keys, expiresAt: Date.now() + 300_000 };
  return keys;
}

async function verifyAdminFirebaseToken(idToken: string): Promise<boolean> {
  try {
    const parts = idToken.trim().split('.');
    if (parts.length !== 3) return false;
    const header = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0]))) as {
      alg?: string;
      kid?: string;
    };
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1]))) as {
      iss?: string;
      aud?: string;
      email?: string;
      exp?: number;
    };

    const projectId = (Deno.env.get('FIREBASE_PROJECT_ID') || DEFAULT_FIREBASE_PROJECT_ID).trim();
    const nowSec = Math.floor(Date.now() / 1000);

    if (header.alg !== 'RS256' || !header.kid) return false;
    if (payload.aud !== projectId || payload.iss !== `https://securetoken.google.com/${projectId}`) {
      return false;
    }
    if (!payload.exp || payload.exp <= nowSec) return false;

    const email = String(payload.email || '').trim().toLowerCase();
    if (!email || !ADMIN_EMAILS.has(email)) return false;

    const jwks = await fetchGooglePublicJwks();
    const jwk = jwks.find((k) => k.kid === header.kid);
    if (!jwk) return false;

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = fromBase64Url(parts[2]);
    const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, sigBytes, signedData);
  } catch {
    return false;
  }
}

function generateRandomKeyString(): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const segments: string[] = [];
  for (let s = 0; s < 4; s++) {
    let seg = '';
    for (let i = 0; i < 4; i++) {
      seg += alphabet[bytes[s * 4 + i] % alphabet.length];
    }
    segments.push(seg);
  }
  return `LUFFI-${segments.join('-')}`;
}

async function supabaseRestFetch(
  supabaseUrl: string,
  serviceRoleKey: string,
  restPath: string,
  init: RequestInit = {}
): Promise<Response> {
  const base = supabaseUrl.replace(/\/+$/, '');
  const headers = new Headers(init.headers || {});
  headers.set('apikey', serviceRoleKey);
  headers.set('Authorization', `Bearer ${serviceRoleKey}`);
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(`${base}${restPath}`, { ...init, headers });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: buildCorsHeaders(req) });
  }

  const supabaseUrl = (
    Deno.env.get('LICENSE_SUPABASE_URL') ||
    Deno.env.get('SUPABASE_URL') ||
    ''
  ).trim();
  const serviceRoleKey = (
    Deno.env.get('LICENSE_SUPABASE_SERVICE_ROLE_KEY') ||
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ||
    ''
  ).trim();

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse(req, 500, {
      ok: false,
      error: 'License service is missing Supabase configuration.',
    });
  }

  // Admin verification: bearer JWT, x-admin-key header, or service role key
  const authHeader = (req.headers.get('authorization') || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const adminKeyHeader = (req.headers.get('x-admin-key') || '').trim();
  const configuredAdminKey = (Deno.env.get('ADMIN_SECRET_KEY') || '').trim();

  let isAdmin = false;
  if (configuredAdminKey && adminKeyHeader === configuredAdminKey) {
    isAdmin = true;
  } else if (bearerToken === serviceRoleKey) {
    isAdmin = true;
  } else if (bearerToken) {
    isAdmin = await verifyAdminFirebaseToken(bearerToken);
  }

  if (!isAdmin) {
    return jsonResponse(req, 401, {
      ok: false,
      error: 'Admin authorization required to generate license keys.',
    });
  }

  // GET: Check quota usage
  const dayStart = new Date(
    Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate())
  ).toISOString();

  if (req.method === 'GET') {
    const quotaRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?created_at=gte.${encodeURIComponent(dayStart)}&select=id`,
      { method: 'HEAD', headers: { Prefer: 'count=exact' } }
    );
    const range = quotaRes.headers.get('content-range') || '';
    const slashIdx = range.indexOf('/');
    const createdToday = slashIdx !== -1 ? Number(range.slice(slashIdx + 1)) || 0 : 0;
    return jsonResponse(req, 200, {
      ok: true,
      dailyLimit: DAILY_KEY_QUOTA,
      createdToday,
      remainingToday: Math.max(0, DAILY_KEY_QUOTA - createdToday),
      resetsAt: new Date(Date.parse(dayStart) + 86400000).toISOString(),
    });
  }

  if (req.method !== 'POST') {
    return jsonResponse(req, 405, { ok: false, error: 'Method not allowed.' });
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const count = Math.min(Math.max(1, Number(body.count || 1)), 50);
  const tier = String(body.tier || 'standard').trim();
  const maxActivations = Math.max(1, Number(body.maxActivations || 1));
  const expiresAt =
    typeof body.expiresAt === 'string' && body.expiresAt ? body.expiresAt.trim() : null;

  // Check daily quota
  const countRes = await supabaseRestFetch(
    supabaseUrl,
    serviceRoleKey,
    `/rest/v1/keys?created_at=gte.${encodeURIComponent(dayStart)}&select=id`,
    { method: 'HEAD', headers: { Prefer: 'count=exact' } }
  );
  const range = countRes.headers.get('content-range') || '';
  const slashIdx = range.indexOf('/');
  const createdToday = slashIdx !== -1 ? Number(range.slice(slashIdx + 1)) || 0 : 0;

  if (createdToday + count > DAILY_KEY_QUOTA) {
    return jsonResponse(req, 429, {
      ok: false,
      errorCode: 'DAILY_QUOTA_EXCEEDED',
      error: `Generating ${count} keys would exceed the daily quota of ${DAILY_KEY_QUOTA} keys per day. Remaining today: ${Math.max(0, DAILY_KEY_QUOTA - createdToday)}.`,
      dailyLimit: DAILY_KEY_QUOTA,
      createdToday,
      remainingToday: Math.max(0, DAILY_KEY_QUOTA - createdToday),
    });
  }

  const generatedRows: Array<Record<string, unknown>> = [];
  const keysList: string[] = [];

  for (let i = 0; i < count; i++) {
    const rawKey = generateRandomKeyString();
    keysList.push(rawKey);
    generatedRows.push({
      key: rawKey,
      status: 'active',
      revoked: false,
      tier,
      max_activations: maxActivations,
      activations_count: 0,
      expires_at: expiresAt,
      created_at: new Date().toISOString(),
    });
  }

  const insertRes = await supabaseRestFetch(supabaseUrl, serviceRoleKey, '/rest/v1/keys', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(generatedRows),
  });

  if (!insertRes.ok) {
    const errText = await insertRes.text();
    return jsonResponse(req, 502, {
      ok: false,
      error: 'Failed to insert generated keys into database.',
      details: errText,
    });
  }

  const inserted = (await insertRes.json().catch(() => [])) as Array<Record<string, unknown>>;
  const newCreatedToday = createdToday + inserted.length;

  return jsonResponse(req, 201, {
    ok: true,
    keys: keysList,
    count: inserted.length,
    tier,
    maxActivations,
    expiresAt,
    dailyLimit: DAILY_KEY_QUOTA,
    createdToday: newCreatedToday,
    remainingToday: Math.max(0, DAILY_KEY_QUOTA - newCreatedToday),
  });
});
