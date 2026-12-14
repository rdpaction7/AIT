import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  LicenseCheckingScreen,
  LicenseGateView,
  type PendingLicenseLink,
} from './components/LicenseGateView';
import { auth } from './lib/firebaseAuth';
import {
  activateLicenseKey,
  authenticateGoogleForGate,
  bindGoogleAccountToLicense,
  checkLicenseSession,
  completePendingGoogleRedirectIfAny,
  unlockWithGoogleAccount,
} from './services/licenseService';

// Strictly defer loading the main Luffi application (and all Firestore, catalog,
// navigation, player, and admin modules) until server-side license + Google verification succeeds.
const LuffiMainApp = lazy(() => import('./LuffiMainApp'));

type GateStatus = 'checking' | 'locked' | 'authorized';

export default function App() {
  const [status, setStatus] = useState<GateStatus>('checking');
  const [gateError, setGateError] = useState<string | null>(null);
  const [pendingLink, setPendingLink] = useState<PendingLicenseLink | null>(null);
  const [currentGoogleEmail, setCurrentGoogleEmail] = useState<string | null>(
    () => auth.currentUser?.email ?? null
  );
  const lastRevalidateAtRef = useRef<number>(0);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setCurrentGoogleEmail(user?.email ?? null);
    });
    return () => unsubscribe();
  }, []);

  const verifyAccess = useCallback(async (isInitialCheck = false) => {
    if (isInitialCheck) {
      setStatus('checking');

      // Handle mobile Google OAuth redirect completion before checking cookie/session
      const redirectOutcome = await completePendingGoogleRedirectIfAny();
      if (redirectOutcome.handled) {
        const res = redirectOutcome.response;
        if (res?.authorized) {
          lastRevalidateAtRef.current = Date.now();
          setPendingLink(null);
          setGateError(null);
          setStatus('authorized');
          return;
        }
        if (
          redirectOutcome.pendingState?.mode === 'bind' &&
          res?.errorCode !== 'PENDING_EXPIRED' &&
          res?.errorCode !== 'MISSING_KEY'
        ) {
          setPendingLink({
            pendingToken: redirectOutcome.pendingState.pendingToken,
            keyHint: redirectOutcome.pendingState.keyHint,
            alreadyBound: redirectOutcome.pendingState.alreadyBound,
          });
        } else {
          setPendingLink(null);
        }
        setGateError(res?.error || 'Google authentication failed. Please try again.');
        setStatus('locked');
        return;
      }
    }

    const res = await checkLicenseSession();
    lastRevalidateAtRef.current = Date.now();
    if (res.authorized) {
      setPendingLink(null);
      setGateError(null);
      setStatus('authorized');
    } else {
      setGateError(res.error || null);
      setStatus('locked');
    }
  }, []);

  useEffect(() => {
    void verifyAccess(true);
  }, [verifyAccess]);

  // Periodically revalidate on tab refocus so revoked or expired keys lock immediately
  useEffect(() => {
    if (status !== 'authorized') return;
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastRevalidateAtRef.current < 60_000) return;
      void verifyAccess(false);
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [status, verifyAccess]);

  const handleActivate = useCallback(async (licenseKey: string) => {
    const res = await activateLicenseKey(licenseKey);
    if (res.requiresGoogleLink && res.pendingToken) {
      setGateError(null);
      setPendingLink({
        pendingToken: res.pendingToken,
        keyHint: res.keyHint,
        alreadyBound: res.alreadyBound,
      });
      return { authorized: false, requiresGoogleLink: true };
    }
    if (res.authorized) {
      lastRevalidateAtRef.current = Date.now();
      setPendingLink(null);
      setGateError(null);
      setStatus('authorized');
      return { authorized: true };
    }
    const message = res.error || 'Invalid license key.';
    setGateError(message);
    return { authorized: false, error: message };
  }, []);

  const handleBindGoogle = useCallback(
    async (useExistingAccount = false) => {
      if (!pendingLink) {
        return {
          authorized: false,
          error: 'Please enter your license key first.',
        };
      }

      const googleAuth = await authenticateGoogleForGate(
        {
          mode: 'bind',
          pendingToken: pendingLink.pendingToken,
          keyHint: pendingLink.keyHint,
          alreadyBound: pendingLink.alreadyBound,
        },
        { useExistingIfSignedIn: useExistingAccount }
      );

      if (googleAuth.redirected) {
        return { authorized: false, redirected: true };
      }

      const res = await bindGoogleAccountToLicense({
        pendingToken: pendingLink.pendingToken,
        keyHint: pendingLink.keyHint,
        firebaseIdToken: googleAuth.idToken,
      });

      if (res.authorized) {
        lastRevalidateAtRef.current = Date.now();
        setPendingLink(null);
        setGateError(null);
        setStatus('authorized');
        return { authorized: true };
      }

      const message = res.error || 'Unable to bind license key to this Google account.';
      if (res.errorCode === 'PENDING_EXPIRED' || res.errorCode === 'MISSING_KEY') {
        setPendingLink(null);
      }
      setGateError(message);
      return { authorized: false, error: message };
    },
    [pendingLink]
  );

  const handleGoogleUnlock = useCallback(async (useExistingAccount = false) => {
    const googleAuth = await authenticateGoogleForGate(
      { mode: 'login' },
      { useExistingIfSignedIn: useExistingAccount }
    );

    if (googleAuth.redirected) {
      return { authorized: false, redirected: true };
    }

    const res = await unlockWithGoogleAccount(googleAuth.idToken);
    if (res.authorized) {
      lastRevalidateAtRef.current = Date.now();
      setPendingLink(null);
      setGateError(null);
      setStatus('authorized');
      return { authorized: true };
    }

    const message =
      res.error || 'No license key is linked to this Google account yet.';
    setGateError(message);
    return { authorized: false, error: message };
  }, []);

  const handleBackToKey = useCallback(() => {
    setPendingLink(null);
    setGateError(null);
  }, []);

  if (status === 'checking') {
    return <LicenseCheckingScreen />;
  }

  if (status !== 'authorized') {
    return (
      <LicenseGateView
        initialError={gateError}
        pendingLink={pendingLink}
        currentGoogleEmail={currentGoogleEmail}
        onActivate={handleActivate}
        onBindGoogle={handleBindGoogle}
        onGoogleUnlock={handleGoogleUnlock}
        onBackToKey={handleBackToKey}
      />
    );
  }

  return (
    <Suspense fallback={<LicenseCheckingScreen />}>
      <LuffiMainApp />
    </Suspense>
  );
}
