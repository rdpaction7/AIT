import licensePublicConfig from '../../license-supabase-config.json';

export interface LicenseStatusResponse {
  authorized: boolean;
  keyHint?: string;
  tier?: string;
  expiresAt?: string | null;
  errorCode?: string;
  error?: string;
}

const DEVICE_ID_STORAGE_KEY = 'luffi_device_id_v1';
const EDGE_SESSION_STORAGE_KEY = 'luffi_edge_session_v1';

function getOrCreateDeviceId(): string {
  if (typeof window === 'undefined') return 'server-device';
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && existing.trim().length >= 8) {
      return existing.trim();
    }
    const generated =
      typeof window.crypto?.randomUUID === 'function'
        ? window.crypto.randomUUID()
        : `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return `dev_${Date.now().toString(36)}`;
  }
}

function getEdgeConfig() {
  const url = String(
    import.meta.env.VITE_LICENSE_SUPABASE_URL || licensePublicConfig.supabaseUrl || ''
  )
    .trim()
    .replace(/\/+$/, '');
  const anonKey = String(
    import.meta.env.VITE_LICENSE_SUPABASE_ANON_KEY || licensePublicConfig.publishableKey || ''
  ).trim();
  const edgeFn = String(
    import.meta.env.VITE_LICENSE_EDGE_FUNCTION_NAME ||
      licensePublicConfig.edgeFunctionName ||
      'verify-license'
  )
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  return { url, anonKey, edgeFn: edgeFn || 'verify-license' };
}

function readStoredEdgeSessionToken(): string {
  if (typeof window === 'undefined') return '';
  try {
    return (window.localStorage.getItem(EDGE_SESSION_STORAGE_KEY) || '').trim();
  } catch {
    return '';
  }
}

function writeStoredEdgeSessionToken(token: string): void {
  if (typeof window === 'undefined') return;
  try {
    if (token) {
      window.localStorage.setItem(EDGE_SESSION_STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(EDGE_SESSION_STORAGE_KEY);
    }
  } catch {
    // ignore storage quota errors
  }
}

async function isJsonResponse(res: Response): Promise<boolean> {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.includes('application/json');
}

async function callSupabaseEdgeFunction(
  payload: Record<string, unknown>,
  deviceId: string
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const { url, anonKey, edgeFn } = getEdgeConfig();
  if (!url || !anonKey) {
    return {
      ok: false,
      status: 503,
      data: {
        valid: false,
        errorCode: 'LICENSE_NOT_CONFIGURED',
        error:
          'License verification is not configured. Set LICENSE_SUPABASE_URL and LICENSE_SUPABASE_ANON_KEY (or VITE_LICENSE_SUPABASE_URL / VITE_LICENSE_SUPABASE_ANON_KEY).',
      },
    };
  }

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      apikey: anonKey,
      'x-luffi-device-id': deviceId,
    };
    if (anonKey.split('.').length === 3) {
      headers.Authorization = `Bearer ${anonKey}`;
    }

    const res = await fetch(`${url}/functions/v1/${edgeFn}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 404) {
      return {
        ok: false,
        status: 502,
        data: {
          valid: false,
          errorCode: 'EDGE_FUNCTION_NOT_DEPLOYED',
          error: `License Edge Function "${edgeFn}" is not deployed yet on Supabase.`,
        },
      };
    }
    return { ok: res.ok && Boolean(data.valid), status: res.status, data };
  } catch {
    return {
      ok: false,
      status: 502,
      data: {
        valid: false,
        errorCode: 'NETWORK_ERROR',
        error: 'Unable to connect to the license server. Please try again.',
      },
    };
  }
}

export async function checkLicenseSession(): Promise<LicenseStatusResponse> {
  const deviceId = getOrCreateDeviceId();

  // 1. Primary path: verify HttpOnly server-signed cookie via backend API
  try {
    const res = await fetch('/api/license/session', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'x-luffi-device-id': deviceId,
      },
    });
    if (await isJsonResponse(res)) {
      const data = (await res.json()) as LicenseStatusResponse;
      if (data.authorized) {
        return data;
      }
      // Backend explicitly said unauthorized; never trust any client fallback token when backend is present
      writeStoredEdgeSessionToken('');
      return {
        authorized: false,
        errorCode: data.errorCode,
        error: data.error,
      };
    }
  } catch {
    // Backend unavailable; fall through only for static Cloudflare Pages hosting
  }

  // 2. Static host fallback (e.g., Cloudflare Pages without /api backend):
  //    Always revalidate the opaque session token against the Supabase Edge Function.
  const token = readStoredEdgeSessionToken();
  if (!token) {
    return { authorized: false };
  }

  const edgeRes = await callSupabaseEdgeFunction(
    {
      action: 'validate',
      sessionToken: token,
      deviceId,
    },
    deviceId
  );

  if (!edgeRes.ok) {
    writeStoredEdgeSessionToken('');
    return {
      authorized: false,
      errorCode: String(edgeRes.data.errorCode || 'INVALID_SESSION'),
      error: String(edgeRes.data.error || 'Your access session expired or was revoked.'),
    };
  }

  return {
    authorized: true,
    tier: String(edgeRes.data.tier || 'standard'),
    expiresAt: (edgeRes.data.expiresAt ?? null) as string | null,
  };
}

export async function activateLicenseKey(licenseKey: string): Promise<LicenseStatusResponse> {
  const cleanKey = licenseKey.trim();
  if (!cleanKey) {
    return {
      authorized: false,
      errorCode: 'MISSING_KEY',
      error: 'Please enter your license key.',
    };
  }

  const deviceId = getOrCreateDeviceId();

  // 1. Primary path: activate via backend proxy (sets HttpOnly cookie + calls Supabase Edge Function)
  try {
    const res = await fetch('/api/license/activate', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'x-luffi-device-id': deviceId,
      },
      body: JSON.stringify({
        licenseKey: cleanKey,
        deviceId,
      }),
    });

    if (await isJsonResponse(res)) {
      const data = (await res.json()) as LicenseStatusResponse;
      if (res.ok && data.authorized) {
        writeStoredEdgeSessionToken('');
        return data;
      }
      return {
        authorized: false,
        errorCode: data.errorCode || 'INVALID_KEY',
        error: data.error || 'Invalid license key.',
      };
    }
  } catch {
    // Fall through to direct Supabase Edge Function if backend isn't mounted (Cloudflare Pages static)
  }

  // 2. Static host fallback: call Supabase Edge Function directly
  const edgeRes = await callSupabaseEdgeFunction(
    {
      action: 'activate',
      licenseKey: cleanKey,
      deviceId,
    },
    deviceId
  );

  if (!edgeRes.ok || typeof edgeRes.data.sessionToken !== 'string') {
    return {
      authorized: false,
      errorCode: String(edgeRes.data.errorCode || 'INVALID_KEY'),
      error: String(edgeRes.data.error || 'Invalid license key.'),
    };
  }

  writeStoredEdgeSessionToken(edgeRes.data.sessionToken);
  return {
    authorized: true,
    tier: String(edgeRes.data.tier || 'standard'),
    expiresAt: (edgeRes.data.expiresAt ?? null) as string | null,
  };
}
