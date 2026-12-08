import { initializeApp } from 'firebase/app';
import {
  browserPopupRedirectResolver,
  getAuth,
  GoogleAuthProvider,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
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
  if (cleanEmail !== 'tanishqlalwani202@gmail.com') {
    throw new Error('Sign-in disabled by admin for this email account.');
  }
  if (pass !== 'Ilovecodes0*') {
    throw new Error('Incorrect password.');
  }
  try {
    return await signInWithEmailAndPassword(auth, cleanEmail, pass);
  } catch (err: unknown) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code === 'auth/user-not-found' || code === 'auth/invalid-credential') {
      try {
        return await createUserWithEmailAndPassword(auth, cleanEmail, pass);
      } catch (createErr: unknown) {
        const createCode = typeof createErr === 'object' && createErr !== null && 'code' in createErr ? String((createErr as { code?: unknown }).code) : '';
        if (createCode === 'auth/email-already-in-use') {
          return await signInWithEmailAndPassword(auth, cleanEmail, pass);
        }
        throw createErr;
      }
    }
    throw err;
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
        message: `Google Sign-In is not enabled in Firebase Authentication for project ${firebaseConfig.projectId}.`,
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
