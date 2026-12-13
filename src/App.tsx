import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  LicenseCheckingScreen,
  LicenseGateView,
} from './components/LicenseGateView';
import {
  activateLicenseKey,
  checkLicenseSession,
} from './services/licenseService';

// Strictly defer loading the main Luffi application (and all Firebase, catalog,
// navigation, player, and admin modules) until server-side license verification succeeds.
const LuffiMainApp = lazy(() => import('./LuffiMainApp'));

type GateStatus = 'checking' | 'locked' | 'authorized';

export default function App() {
  const [status, setStatus] = useState<GateStatus>('checking');
  const [gateError, setGateError] = useState<string | null>(null);
  const lastRevalidateAtRef = useRef<number>(0);

  const verifyAccess = useCallback(async (isInitialCheck = false) => {
    if (isInitialCheck) {
      setStatus('checking');
    }
    const res = await checkLicenseSession();
    lastRevalidateAtRef.current = Date.now();
    if (res.authorized) {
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
    if (res.authorized) {
      lastRevalidateAtRef.current = Date.now();
      setGateError(null);
      setStatus('authorized');
      return { authorized: true };
    }
    const message = res.error || 'Invalid license key.';
    setGateError(message);
    return { authorized: false, error: message };
  }, []);

  if (status === 'checking') {
    return <LicenseCheckingScreen />;
  }

  if (status !== 'authorized') {
    return (
      <LicenseGateView
        initialError={gateError}
        onActivate={handleActivate}
      />
    );
  }

  return (
    <Suspense fallback={<LicenseCheckingScreen />}>
      <LuffiMainApp />
    </Suspense>
  );
}
