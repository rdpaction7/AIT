import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { AggregatorWelcomePopup } from './components/AggregatorWelcomePopup';
import {
  LicenseCheckingScreen,
  LicenseGateView,
  type GateStep,
} from './components/LicenseGateView';
import { auth, isAdminEmail, isAllowedAuthSession } from './lib/firebaseAuth';
import {
  authenticateAdminEmailForGate,
  authenticateGoogleForGate,
  bindGoogleAccountToLicense,
  checkLicenseSession,
  completePendingGoogleRedirectIfAny,
  logoutLicenseSession,
  unlockWithGoogleAccount,
} from './services/licenseService';

// Strictly defer loading the main Luffi application (and all Firestore, catalog,
// navigation, player, and admin modules) until aggregator popup and license verification succeed.
const LuffiMainApp = lazy(() => import('./LuffiMainApp'));

type GateStatus = 'checking' | 'locked' | 'authorized';

const CREDITS_POPUP_SEEN_KEY = 'ait_credits_popup_seen_v1';

export default function App() {
  const [showAggregatorPopup, setShowAggregatorPopup] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    try {
      return window.localStorage.getItem(CREDITS_POPUP_SEEN_KEY) !== '1';
    } catch {
      return true;
    }
  });

  const [status, setStatus] = useState<GateStatus>('checking');
  const [gateStep, setGateStep] = useState<GateStep>('signin');
  const [gateError, setGateError] = useState<string | null>(null);
  const [signedInEmail, setSignedInEmail] = useState<string | null>(null);
  const [currentGoogleEmail, setCurrentGoogleEmail] = useState<string | null>(() => {
    const u = auth.currentUser;
    return u && isAllowedAuthSession(u) ? u.email ?? null : null;
  });
  const lastRevalidateAtRef = useRef<number>(0);
  const statusRef = useRef<GateStatus>('checking');
  const wasSignedInRef = useRef<boolean>(Boolean(auth.currentUser));

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const handleSignedOut = useCallback(() => {
    setCurrentGoogleEmail(null);
    setSignedInEmail(null);
    setGateError(null);
    setGateStep('signin');
    setStatus('locked');
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      if (user && !isAllowedAuthSession(user)) {
        wasSignedInRef.current = false;
        void signOut(auth);
        void logoutLicenseSession();
        setCurrentGoogleEmail(null);
        setSignedInEmail(null);
        setGateStep('signin');
        setGateError(
          'Email sign-in is disabled for non-admin accounts. Please use Sign in with Google.'
        );
        setStatus('locked');
        return;
      }

      if (user) {
        wasSignedInRef.current = true;
        setCurrentGoogleEmail(user.email ?? null);
        return;
      }

      const previouslySignedIn = wasSignedInRef.current;
      wasSignedInRef.current = false;
      setCurrentGoogleEmail(null);
      if (previouslySignedIn && statusRef.current === 'authorized') {
        void logoutLicenseSession();
        handleSignedOut();
      }
    });
    return () => unsubscribe();
  }, [handleSignedOut]);

  const verifyAccess = useCallback(async (isInitialCheck = false) => {
    if (isInitialCheck) {
      setStatus('checking');

      // Complete mobile Google OAuth redirect if returning from signInWithRedirect
      const redirectOutcome = await completePendingGoogleRedirectIfAny();
      if (redirectOutcome.handled) {
        const res = redirectOutcome.response;
        if (res?.authorized) {
          lastRevalidateAtRef.current = Date.now();
          setGateError(null);
          setStatus('authorized');
          return;
        }
        if (res?.errorCode === 'NO_BOUND_KEY') {
          setSignedInEmail(
            redirectOutcome.signedInEmail || res.googleEmail || auth.currentUser?.email || null
          );
          setGateStep('key');
          setGateError(null);
          setStatus('locked');
          return;
        }
        if (res?.errorCode === 'REVOKED_KEY' || res?.errorCode === 'EXPIRED_KEY') {
          setSignedInEmail(
            redirectOutcome.signedInEmail || res.googleEmail || auth.currentUser?.email || null
          );
          setGateStep('key');
          setGateError(res.error || 'Please enter a valid license key.');
          setStatus('locked');
          return;
        }
        setGateStep('signin');
        setGateError(res?.error || 'Google authentication failed. Please try again.');
        setStatus('locked');
        return;
      }
    }

    const res = await checkLicenseSession();
    lastRevalidateAtRef.current = Date.now();
    if (res.authorized) {
      setGateError(null);
      setStatus('authorized');
      return;
    }

    // If user is already signed into Firebase as an exempted admin email,
    // immediately mint their admin session without prompting for a license key.
    try {
      await auth.authStateReady();
    } catch {
      // ignore
    }
    if (auth.currentUser && isAdminEmail(auth.currentUser.email)) {
      try {
        const idToken = await auth.currentUser.getIdToken(true);
        const adminRes = await unlockWithGoogleAccount(idToken);
        if (adminRes.authorized) {
          lastRevalidateAtRef.current = Date.now();
          setGateError(null);
          setSignedInEmail(null);
          setStatus('authorized');
          return;
        }
      } catch {
        // fall through to sign-in screen
      }
    }

    setGateStep('signin');
    setGateError(res.error || null);
    setStatus('locked');
  }, []);

  useEffect(() => {
    if (showAggregatorPopup) return;
    void verifyAccess(true);
  }, [showAggregatorPopup, verifyAccess]);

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

  const handleAccountLookupOutcome = useCallback(
    (
      res: Awaited<ReturnType<typeof unlockWithGoogleAccount>>,
      accountEmail: string
    ) => {
      if (res.authorized) {
        lastRevalidateAtRef.current = Date.now();
        setGateError(null);
        setSignedInEmail(null);
        setStatus('authorized');
        return { authorized: true };
      }

      if (res.errorCode === 'NO_BOUND_KEY') {
        setSignedInEmail(accountEmail || res.googleEmail || null);
        setGateStep('key');
        setGateError(null);
        return { authorized: false, needsKey: true };
      }

      if (res.errorCode === 'REVOKED_KEY' || res.errorCode === 'EXPIRED_KEY') {
        setSignedInEmail(accountEmail || res.googleEmail || null);
        setGateStep('key');
        const msg = res.error || 'Your linked key is no longer active. Enter a new key.';
        setGateError(msg);
        return { authorized: false, needsKey: true, error: msg };
      }

      const message = res.error || 'Unable to verify account license.';
      setGateError(message);
      return { authorized: false, error: message };
    },
    []
  );

  const handleGoogleSignIn = useCallback(
    async (useExistingAccount = false) => {
      const googleAuth = await authenticateGoogleForGate(
        { mode: 'login' },
        { useExistingIfSignedIn: useExistingAccount }
      );

      if (googleAuth.redirected) {
        return { authorized: false, redirected: true };
      }

      const res = await unlockWithGoogleAccount(googleAuth.idToken);
      return handleAccountLookupOutcome(res, googleAuth.email);
    },
    [handleAccountLookupOutcome]
  );

  const handleAdminSignIn = useCallback(
    async (email: string, password: string) => {
      const adminAuth = await authenticateAdminEmailForGate(email, password);
      const res = await unlockWithGoogleAccount(adminAuth.idToken);
      return handleAccountLookupOutcome(res, adminAuth.email);
    },
    [handleAccountLookupOutcome]
  );

  const handleBindKey = useCallback(async (licenseKey: string) => {
    const activeUser = auth.currentUser;
    if (!activeUser || !isAllowedAuthSession(activeUser)) {
      setGateStep('signin');
      const msg = 'Please sign in first to link your license key.';
      setGateError(msg);
      return { authorized: false, error: msg };
    }

    const idToken = await activeUser.getIdToken(true);
    const res = await bindGoogleAccountToLicense({
      licenseKey,
      firebaseIdToken: idToken,
    });

    if (res.authorized) {
      lastRevalidateAtRef.current = Date.now();
      setGateError(null);
      setSignedInEmail(null);
      setStatus('authorized');
      return { authorized: true };
    }

    const message = res.error || 'Invalid license key.';
    setGateError(message);
    return { authorized: false, error: message };
  }, []);

  const handleSwitchAccount = useCallback(async () => {
    try {
      await logoutLicenseSession();
      await signOut(auth);
    } catch {
      // ignore signOut failure
    }
    setCurrentGoogleEmail(null);
    setSignedInEmail(null);
    setGateError(null);
    setGateStep('signin');
  }, []);

  // Show Aggregator Welcome Popup FIRST before license gate and app load
  if (showAggregatorPopup) {
    return (
      <div className="min-h-screen w-full bg-black">
        <AggregatorWelcomePopup
          isOpen={showAggregatorPopup}
          onClose={() => setShowAggregatorPopup(false)}
        />
      </div>
    );
  }

  if (status === 'checking') {
    return <LicenseCheckingScreen />;
  }

  if (status !== 'authorized') {
    return (
      <LicenseGateView
        step={gateStep}
        initialError={gateError}
        signedInEmail={signedInEmail}
        currentGoogleEmail={currentGoogleEmail}
        onGoogleSignIn={handleGoogleSignIn}
        onAdminSignIn={handleAdminSignIn}
        onBindKey={handleBindKey}
        onSwitchAccount={handleSwitchAccount}
      />
    );
  }

  return (
    <Suspense fallback={<LicenseCheckingScreen />}>
      <LuffiMainApp onSignedOut={handleSignedOut} />
    </Suspense>
  );
}
