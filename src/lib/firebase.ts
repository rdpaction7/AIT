import { initializeApp } from 'firebase/app';
import {
  browserPopupRedirectResolver,
  getAuth,
  GoogleAuthProvider,
  sendEmailVerification,
  signInWithEmailAndPassword,
} from 'firebase/auth';
import { doc, getDocFromServer, getFirestore } from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import firebaseConfig from '../../firebase-applet-config.json';

export const ADMIN_EMAIL = 'sapnalalwani0000@gmail.com';
export const ADMIN_EMAILS = ['sapnalalwani0000@gmail.com', 'tanishqlalwani202@gmail.com'];

const app = initializeApp(firebaseConfig);

// CRITICAL: Pass firebaseConfig.firestoreDatabaseId so Enterprise Firestore database is targeted
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const storage = getStorage(app);
export const popupResolver = browserPopupRedirectResolver;
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export async function signInWithAdminPassword(email: string, pass: string) {
  const cleanEmail = email.trim().toLowerCase();
  const isAllowedAdmin = ADMIN_EMAILS.some(
    (adminEmail) => adminEmail.toLowerCase() === cleanEmail
  );
  if (!isAllowedAdmin) {
    throw new Error('Sign-in disabled by admin for this email account.');
  }
  try {
    const cred = await signInWithEmailAndPassword(auth, cleanEmail, pass);
    if (cred.user && !cred.user.emailVerified) {
      await sendEmailVerification(cred.user).catch(() => {});
      throw new Error(
        'Email is not verified yet. Check your inbox for the verification link (or sign in once with Google) to activate admin access.'
      );
    }
    return cred;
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

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration — Firestore client is offline.');
      return false;
    }
    // Permission denied on /test/connection confirms server connectivity is live
    return true;
  }
}

void testConnection();
