import {
  getRedirectResult,
  signInWithPopup,
  signInWithRedirect,
} from 'firebase/auth';
import licensePublicConfig from '../../license-supabase-config.json';
import {
  auth,
  formatAuthError,
  googleProvider,
  isAdminEmail,
  popupResolver,
  signInWithAdminPassword,
} from '../lib/firebaseAuth';

export interface LicenseStatusResponse {
  authorized: boolean;
  requiresGoogleLink?: boolean;
  pendingToken?: string;
  keyHint?: string;
  alreadyBound?: boolean;
  boundEmail?: string;
  googleEmail?: string;
  tier?: string;
  expiresAt?: string | null;
  errorCode?: string;
  error?: string;
}

export type PendingGoogleRedirectInput =
  | {
      mode: 'bind';
      pendingToken: string;
      keyHint?: string;
      alreadyBound?: boolean;
    }
  | {
      mode: 'login';
    };

export type PendingGoogleRedirectState = PendingGoogleRedirectInput & {
  createdAt: number;
};

const DEVICE_ID_STORAGE_KEY = 'luffi_device_id_v1';
const EDGE_SESSION_STORAGE_KEY = 'luffi_edge_session_v1';
const GOOGLE_REDIRECT_STATE_KEY = 'luffi_google_redirect_v1';
const REDIRECT_STATE_TTL_MS = 15 * 60 * 1000;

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

function maskKeyHint(key: string): string {
  const clean = key.trim();
  if (!clean) return '••••';
  if (clean.length <= 4) return '••••';
  return `${'•'.repeat(Math.min(8, clean.length - 4))}${clean.slice(-4)}`;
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
      'rapid-endpoint'
  )
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  return { url, anonKey, edgeFn: edgeFn || 'rapid-endpoint' };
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

export function savePendingGoogleRedirect(state: PendingGoogleRedirectInput): void {
  if (typeof window === 'undefined') return;
  try {
    const payload: PendingGoogleRedirectState = {
      ...state,
      createdAt: Date.now(),
    };
    window.sessionStorage.setItem(GOOGLE_REDIRECT_STATE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage failures
  }
}

export function consumePendingGoogleRedirect(): PendingGoogleRedirectState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(GOOGLE_REDIRECT_STATE_KEY);
    window.sessionStorage.removeItem(GOOGLE_REDIRECT_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingGoogleRedirectState;
    if (!parsed || !parsed.createdAt || Date.now() - parsed.createdAt > REDIRECT_STATE_TTL_MS) {
      return null;
    }
    return parsed;
  } catch {
    return null;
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
    };
    const firebaseJwt =
      typeof payload.firebaseIdToken === 'string' && payload.firebaseIdToken.split('.').length === 3
        ? payload.firebaseIdToken.trim()
        : '';
    if (firebaseJwt) {
      headers.Authorization = `Bearer ${firebaseJwt}`;
    } else if (anonKey.split('.').length === 3) {
      headers.Authorization = `Bearer ${anonKey}`;
    }

    const res = await fetch(`${url}/functions/v1/${edgeFn}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const isMissingFunction404 =
      data.code === 'NOT_FOUND' ||
      (res.status === 404 && !data.errorCode && typeof data.valid !== 'boolean');
    if (isMissingFunction404) {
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

export async function logoutLicenseSession(): Promise<void> {
  writeStoredEdgeSessionToken('');
  try {
    await fetch('/api/license/logout', {
      method: 'POST',
      credentials: 'include',
    });
  } catch {
    // Backend unavailable on static hosting; local token already cleared
  }
}

export async function checkLicenseSession(): Promise<LicenseStatusResponse> {
  const deviceId = getOrCreateDeviceId();
  const storedEdgeToken = readStoredEdgeSessionToken();

  // 1. Primary path: verify HttpOnly server-signed cookie via backend API
  try {
    const reqHeaders: Record<string, string> = {
      'x-luffi-device-id': deviceId,
    };
    if (storedEdgeToken && storedEdgeToken !== 'admin-bypass') {
      reqHeaders['x-luffi-edge-token'] = storedEdgeToken;
    }
    const res = await fetch('/api/license/session', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: reqHeaders,
    });
    if (await isJsonResponse(res)) {
      const data = (await res.json()) as LicenseStatusResponse;
      if (data.authorized) {
        writeStoredEdgeSessionToken('');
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
  //    Always revalidate the opaque session token against the Supabase Edge Function,
  //    or confirm active Firebase admin session.
  const token = readStoredEdgeSessionToken();
  if (!token) {
    try {
      await auth.authStateReady();
    } catch {
      // ignore
    }
    if (auth.currentUser && isAdminEmail(auth.currentUser.email)) {
      writeStoredEdgeSessionToken('admin-bypass');
      return {
        authorized: true,
        keyHint: 'Admin',
        boundEmail: auth.currentUser.email || undefined,
        tier: 'admin',
        expiresAt: null,
      };
    }
    return { authorized: false };
  }

  if (token === 'admin-bypass') {
    try {
      await auth.authStateReady();
    } catch {
      // ignore
    }
    if (auth.currentUser && isAdminEmail(auth.currentUser.email)) {
      return {
        authorized: true,
        keyHint: 'Admin',
        boundEmail: auth.currentUser.email || undefined,
        tier: 'admin',
        expiresAt: null,
      };
    }
    writeStoredEdgeSessionToken('');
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
    boundEmail: typeof edgeRes.data.boundEmail === 'string' ? edgeRes.data.boundEmail : undefined,
    tier: String(edgeRes.data.tier || 'standard'),
    expiresAt: (edgeRes.data.expiresAt ?? null) as string | null,
  };
}

// Step 1: Validate the license key and return a short-lived pendingToken requiring Google account binding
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

  // 1. Primary path: precheck via backend proxy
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
      if (res.ok && data.requiresGoogleLink && data.pendingToken) {
        return {
          authorized: false,
          requiresGoogleLink: true,
          pendingToken: data.pendingToken,
          keyHint: data.keyHint || maskKeyHint(cleanKey),
          alreadyBound: Boolean(data.alreadyBound),
          tier: data.tier || 'standard',
          expiresAt: data.expiresAt ?? null,
        };
      }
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

  // 2. Static host fallback: call Supabase Edge Function directly with action='precheck'
  const edgeRes = await callSupabaseEdgeFunction(
    {
      action: 'precheck',
      licenseKey: cleanKey,
      deviceId,
    },
    deviceId
  );

  if (!edgeRes.ok || typeof edgeRes.data.pendingToken !== 'string') {
    return {
      authorized: false,
      errorCode: String(edgeRes.data.errorCode || 'INVALID_KEY'),
      error: String(edgeRes.data.error || 'Invalid license key.'),
    };
  }

  return {
    authorized: false,
    requiresGoogleLink: true,
    pendingToken: edgeRes.data.pendingToken,
    keyHint: maskKeyHint(cleanKey),
    alreadyBound: Boolean(edgeRes.data.alreadyBound),
    tier: String(edgeRes.data.tier || 'standard'),
    expiresAt: (edgeRes.data.expiresAt ?? null) as string | null,
  };
}

// Step 2: Cryptographically bind the validated license key to the signed-in account
export async function bindGoogleAccountToLicense(params: {
  pendingToken?: string;
  licenseKey?: string;
  keyHint?: string;
  firebaseIdToken: string;
}): Promise<LicenseStatusResponse> {
  const cleanKey = params.licenseKey?.trim() || '';
  if (!params.pendingToken && !cleanKey) {
    return {
      authorized: false,
      errorCode: 'MISSING_KEY',
      error: 'Please enter your license key.',
    };
  }

  const deviceId = getOrCreateDeviceId();
  const keyHint = params.keyHint || (cleanKey ? maskKeyHint(cleanKey) : '••••');

  // 1. Primary path: backend proxy sets HttpOnly cookie
  try {
    const res = await fetch('/api/license/bind-google', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'x-luffi-device-id': deviceId,
      },
      body: JSON.stringify({
        pendingToken: params.pendingToken || undefined,
        licenseKey: cleanKey || undefined,
        keyHint,
        firebaseIdToken: params.firebaseIdToken,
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
        errorCode: data.errorCode || 'BIND_FAILED',
        error: data.error || 'Unable to bind license key to this account.',
      };
    }
  } catch {
    // Fall through for static hosting
  }

  // 2. Static host fallback
  const edgeRes = await callSupabaseEdgeFunction(
    {
      action: 'bind_google',
      pendingToken: params.pendingToken || undefined,
      licenseKey: cleanKey || undefined,
      firebaseIdToken: params.firebaseIdToken,
      deviceId,
    },
    deviceId
  );

  if (!edgeRes.ok || typeof edgeRes.data.sessionToken !== 'string') {
    return {
      authorized: false,
      errorCode: String(edgeRes.data.errorCode || 'BIND_FAILED'),
      error: String(edgeRes.data.error || 'Unable to bind license key to this account.'),
    };
  }

  writeStoredEdgeSessionToken(edgeRes.data.sessionToken);
  return {
    authorized: true,
    keyHint,
    boundEmail: typeof edgeRes.data.boundEmail === 'string' ? edgeRes.data.boundEmail : undefined,
    tier: String(edgeRes.data.tier || 'standard'),
    expiresAt: (edgeRes.data.expiresAt ?? null) as string | null,
  };
}

// Cross-device unlock: Sign in with Google without entering the license key again
export async function unlockWithGoogleAccount(
  firebaseIdToken: string
): Promise<LicenseStatusResponse> {
  const deviceId = getOrCreateDeviceId();

  // 1. Primary path: backend proxy sets HttpOnly cookie
  try {
    const res = await fetch('/api/license/google-login', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'x-luffi-device-id': deviceId,
      },
      body: JSON.stringify({
        firebaseIdToken,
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
        errorCode: data.errorCode || 'NO_BOUND_KEY',
        error: data.error || 'No license key is linked to this Google account yet.',
        googleEmail: data.googleEmail,
      };
    }
  } catch {
    // Fall through for static hosting
  }

  // 2. Static host fallback
  if (auth.currentUser && isAdminEmail(auth.currentUser.email)) {
    writeStoredEdgeSessionToken('admin-bypass');
    return {
      authorized: true,
      keyHint: 'Admin',
      boundEmail: auth.currentUser.email || undefined,
      tier: 'admin',
      expiresAt: null,
    };
  }

  const edgeRes = await callSupabaseEdgeFunction(
    {
      action: 'google_login',
      firebaseIdToken,
      deviceId,
    },
    deviceId
  );

  if (!edgeRes.ok || typeof edgeRes.data.sessionToken !== 'string') {
    const explicitCode = typeof edgeRes.data.errorCode === 'string' ? edgeRes.data.errorCode : '';
    const resolvedCode =
      explicitCode || (edgeRes.status === 404 ? 'NO_BOUND_KEY' : 'AUTH_ERROR');
    return {
      authorized: false,
      errorCode: resolvedCode,
      error: String(
        edgeRes.data.error ||
          (resolvedCode === 'NO_BOUND_KEY'
            ? 'No license key is linked to this Google account yet.'
            : 'Unable to verify license status.')
      ),
      googleEmail:
        typeof edgeRes.data.googleEmail === 'string' ? edgeRes.data.googleEmail : undefined,
    };
  }

  writeStoredEdgeSessionToken(edgeRes.data.sessionToken);
  return {
    authorized: true,
    keyHint: 'Google-linked',
    boundEmail: typeof edgeRes.data.boundEmail === 'string' ? edgeRes.data.boundEmail : undefined,
    tier: String(edgeRes.data.tier || 'standard'),
    expiresAt: (edgeRes.data.expiresAt ?? null) as string | null,
  };
}

export async function authenticateGoogleForGate(
  redirectState: PendingGoogleRedirectInput,
  options: { useExistingIfSignedIn?: boolean } = {}
): Promise<
  | { redirected: true }
  | { redirected: false; idToken: string; email: string }
> {
  if (options.useExistingIfSignedIn && auth.currentUser) {
    const idToken = await auth.currentUser.getIdToken(true);
    return {
      redirected: false,
      idToken,
      email: auth.currentUser.email || '',
    };
  }

  try {
    const cred = await signInWithPopup(auth, googleProvider, popupResolver);
    const idToken = await cred.user.getIdToken(true);
    return {
      redirected: false,
      idToken,
      email: cred.user.email || '',
    };
  } catch (err: unknown) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';

    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/operation-not-supported-in-this-environment'
    ) {
      savePendingGoogleRedirect(redirectState);
      await signInWithRedirect(auth, googleProvider, popupResolver);
      return { redirected: true };
    }

    throw new Error(formatAuthError(err).message);
  }
}

export async function authenticateAdminEmailForGate(
  email: string,
  password: string
): Promise<{ idToken: string; email: string }> {
  const cred = await signInWithAdminPassword(email, password);
  const idToken = await cred.user.getIdToken(true);
  return {
    idToken,
    email: cred.user.email || email.trim().toLowerCase(),
  };
}

export async function completePendingGoogleRedirectIfAny(): Promise<{
  handled: boolean;
  response?: LicenseStatusResponse;
  pendingState?: PendingGoogleRedirectState | null;
  signedInEmail?: string;
}> {
  const pendingState = consumePendingGoogleRedirect();
  let redirectCred = null;
  try {
    redirectCred = await getRedirectResult(auth, popupResolver);
  } catch (err: unknown) {
    if (pendingState) {
      return {
        handled: true,
        pendingState,
        response: {
          authorized: false,
          errorCode: 'GOOGLE_REDIRECT_FAILED',
          error: formatAuthError(err).message,
        },
      };
    }
    return { handled: false };
  }

  if (!redirectCred?.user || !pendingState) {
    return { handled: false };
  }

  const signedInEmail = redirectCred.user.email || '';
  const idToken = await redirectCred.user.getIdToken(true);
  if (pendingState.mode === 'bind') {
    const response = await bindGoogleAccountToLicense({
      pendingToken: pendingState.pendingToken,
      keyHint: pendingState.keyHint,
      firebaseIdToken: idToken,
    });
    return { handled: true, pendingState, response, signedInEmail };
  }

  const response = await unlockWithGoogleAccount(idToken);
  return { handled: true, pendingState, response, signedInEmail };
}
