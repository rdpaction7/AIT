import { getApps, initializeApp } from 'firebase/app';
import {
  browserPopupRedirectResolver,
  getAuth,
  GoogleAuthProvider,
  signInWithEmailAndPassword,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const ADMIN_EMAIL = 'sapnalalwani0000@gmail.com';
export const ADMIN_EMAILS = ['sapnalalwani0000@gmail.com', 'tanishqlalwani202@gmail.com'];

export const firebaseApp =
  getApps().length > 0 ? getApps()[0]! : initializeApp(firebaseConfig);

export const auth = getAuth(firebaseApp);
export const popupResolver = browserPopupRedirectResolver;
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function isAdminEmail(email?: string | null): boolean {
  const cleanEmail = (email || '').trim().toLowerCase();
  if (!cleanEmail) return false;
  return ADMIN_EMAILS.some((adminEmail) => adminEmail.toLowerCase() === cleanEmail);
}

export function isAllowedAuthSession(user: User | null): boolean {
  if (!user) return false;
  if (isAdminEmail(user.email)) return true;
  const providers = (user.providerData || []).map((p) => (p.providerId || '').toLowerCase());
  return providers.includes('google.com');
}

export async function signInWithAdminPassword(email: string, pass: string) {
  const cleanEmail = email.trim().toLowerCase();
  if (!isAdminEmail(cleanEmail)) {
    throw new Error(
      'Email sign-in is disabled for non-admin accounts. Only admin emails can sign in with email & password; please use Continue with Google.'
    );
  }
  try {
    return await signInWithEmailAndPassword(auth, cleanEmail, pass);
  } catch (err: unknown) {
    const formatted = formatAuthError(err);
    throw new Error(formatted.message);
  }
}

export function formatAuthError(err: unknown): { code: string; message: string } {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const rawMessage = err instanceof Error ? err.message : String(err || 'Sign-in failed.');

  switch (code) {
    case 'auth/popup-blocked':
      return {
        code,
        message:
          'Google sign-in popup was blocked by your browser. Allow popups for this site or open the app in a new tab to sign in.',
      };
    case 'auth/popup-closed-by-user':
      return {
        code,
        message: 'Sign-in window was closed before completing Google authentication. Please try again.',
      };
    case 'auth/cancelled-popup-request':
      return {
        code,
        message: 'A Google sign-in window is already open. Please finish or close it and try again.',
      };
    case 'auth/unauthorized-domain':
      return {
        code,
        message: `This domain (${typeof window !== 'undefined' ? window.location.hostname : ''}) is not authorized in Firebase Authentication for project ${firebaseConfig.projectId}.`,
      };
    case 'auth/operation-not-allowed':
      return {
        code,
        message: `This sign-in provider is not enabled in Firebase Authentication for project ${firebaseConfig.projectId}. Enable Email/Password and Google Sign-In in the Firebase Console.`,
      };
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return {
        code,
        message: 'Invalid admin email or password in Firebase Authentication.',
      };
    case 'auth/operation-not-supported-in-this-environment':
      return {
        code,
        message:
          'This embedded browser environment blocks popup sign-in. Open the app in a new tab to sign in with Google.',
      };
    case 'auth/network-request-failed':
      return {
        code,
        message: 'Network error while reaching Google Sign-In. Check your connection and try again.',
      };
    default:
      return {
        code,
        message: code ? `${rawMessage} (${code})` : rawMessage,
      };
  }
}
