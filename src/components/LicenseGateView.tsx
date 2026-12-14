import React, { useState } from 'react';
import { AlertCircle, ArrowLeft, ExternalLink, KeyRound, Loader2, LogIn } from 'lucide-react';
import { isAdminEmail } from '../lib/firebaseAuth';

export type GateStep = 'signin' | 'key';

interface LicenseGateViewProps {
  step: GateStep;
  initialError?: string | null;
  signedInEmail?: string | null;
  currentGoogleEmail?: string | null;
  onGoogleSignIn: (useExistingAccount?: boolean) => Promise<{
    authorized: boolean;
    needsKey?: boolean;
    redirected?: boolean;
    error?: string;
  }>;
  onAdminSignIn: (email: string, password: string) => Promise<{
    authorized: boolean;
    needsKey?: boolean;
    error?: string;
  }>;
  onBindKey: (licenseKey: string) => Promise<{
    authorized: boolean;
    error?: string;
  }>;
  onSwitchAccount: () => Promise<void> | void;
}

const GoogleMark: React.FC<{ className?: string }> = ({ className = 'w-4 h-4' }) => (
  <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
    <path
      fill="currentColor"
      d="M21.8 12.23c0-.72-.06-1.41-.19-2.08H12v3.94h5.49a4.7 4.7 0 0 1-2.04 3.08v2.56h3.3c1.93-1.78 3.05-4.4 3.05-7.5Z"
    />
    <path
      fill="currentColor"
      d="M12 22c2.76 0 5.07-.91 6.76-2.47l-3.3-2.56c-.91.61-2.08.98-3.46.98-2.66 0-4.92-1.8-5.73-4.22H2.86v2.64A10 10 0 0 0 12 22Z"
    />
    <path
      fill="currentColor"
      d="M6.27 13.73a6.03 6.03 0 0 1 0-3.46V7.63H2.86a10 10 0 0 0 0 8.74l3.41-2.64Z"
    />
    <path
      fill="currentColor"
      d="M12 6.05c1.5 0 2.85.52 3.91 1.53l2.93-2.93C17.06 2.99 14.76 2 12 2a10 10 0 0 0-9.14 5.63l3.41 2.64c.81-2.42 3.07-4.22 5.73-4.22Z"
    />
  </svg>
);

export const LicenseCheckingScreen: React.FC = () => {
  return (
    <div className="min-h-screen w-full bg-black text-white flex flex-col items-center justify-center px-4 select-none">
      <div className="flex flex-col items-center gap-3 text-center">
        <Loader2 className="w-6 h-6 text-white animate-spin" strokeWidth={1.75} />
        <p className="text-xs tracking-wide text-neutral-400">Verifying access...</p>
      </div>
    </div>
  );
};

export const LicenseGateView: React.FC<LicenseGateViewProps> = ({
  step,
  initialError = null,
  signedInEmail = null,
  currentGoogleEmail = null,
  onGoogleSignIn,
  onAdminSignIn,
  onBindKey,
  onSwitchAccount,
}) => {
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [licenseKey, setLicenseKey] = useState('');
  const [googleBusy, setGoogleBusy] = useState(false);
  const [adminBusy, setAdminBusy] = useState(false);
  const [keyBusy, setKeyBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayedError = localError ?? initialError;
  const anyBusy = googleBusy || adminBusy || keyBusy;

  const handleGoogleClick = async (useExisting = false) => {
    if (anyBusy) return;
    setGoogleBusy(true);
    setLocalError(null);
    try {
      const res = await onGoogleSignIn(useExisting);
      if (!res.authorized && !res.needsKey && !res.redirected) {
        setLocalError(res.error || 'Unable to sign in with Google.');
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Unable to sign in with Google.');
    } finally {
      setGoogleBusy(false);
    }
  };

  const handleAdminSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (anyBusy) return;
    const cleanEmail = adminEmail.trim().toLowerCase();
    if (!cleanEmail || !adminPassword) {
      setLocalError('Please enter your admin email and password.');
      return;
    }
    if (!isAdminEmail(cleanEmail)) {
      setLocalError(
        'Email sign-in is disabled for non-admin accounts. Please use Sign in with Google.'
      );
      return;
    }

    setAdminBusy(true);
    setLocalError(null);
    try {
      const res = await onAdminSignIn(cleanEmail, adminPassword);
      if (!res.authorized && !res.needsKey) {
        setLocalError(res.error || 'Invalid admin credentials.');
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Admin sign-in failed.');
    } finally {
      setAdminBusy(false);
    }
  };

  const handleKeySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (anyBusy) return;
    const trimmed = licenseKey.trim();
    if (!trimmed) {
      setLocalError('Please enter your license key.');
      return;
    }

    setKeyBusy(true);
    setLocalError(null);
    try {
      const res = await onBindKey(trimmed);
      if (!res.authorized) {
        setLocalError(res.error || 'Invalid license key.');
      }
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Unable to verify license key. Please try again.'
      );
    } finally {
      setKeyBusy(false);
    }
  };

  // Screen 2: Account is signed in, prompt for license key to bind & unlock
  if (step === 'key') {
    const accountLabel = signedInEmail || currentGoogleEmail || '';
    return (
      <div className="min-h-screen w-full bg-black text-white flex items-center justify-center px-4 py-8">
        <div className="w-full max-w-md border border-neutral-800 rounded-lg bg-black p-6 sm:p-8 space-y-6">
          <div className="space-y-2 text-center">
            <div className="w-10 h-10 mx-auto rounded-lg border border-neutral-800 flex items-center justify-center text-white mb-3">
              <KeyRound className="w-4 h-4" strokeWidth={1.75} />
            </div>
            {accountLabel ? (
              <div className="inline-flex items-center px-3 py-1 rounded-md border border-neutral-800 bg-neutral-950 text-[11px] text-neutral-300">
                <span className="truncate max-w-[260px]">{accountLabel}</span>
              </div>
            ) : null}
            <h1 className="text-2xl font-semibold tracking-tight text-white pt-1">
              Enter license key
            </h1>
            <p className="text-sm text-neutral-400">
              Enter your access key to link it to your account.
            </p>
          </div>

          <form onSubmit={handleKeySubmit} className="space-y-4">
            {displayedError && (
              <div
                role="alert"
                className="flex items-start gap-2.5 border border-neutral-700 rounded-lg px-3.5 py-2.5 text-xs text-white bg-neutral-950"
              >
                <AlertCircle className="w-4 h-4 text-neutral-300 shrink-0 mt-0.5" strokeWidth={1.75} />
                <span className="leading-relaxed">{displayedError}</span>
              </div>
            )}

            <div>
              <input
                type="text"
                value={licenseKey}
                onChange={(e) => {
                  setLicenseKey(e.target.value);
                  if (localError) setLocalError(null);
                }}
                placeholder="Enter your license key"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                disabled={anyBusy}
                className="w-full h-11 px-4 rounded-lg bg-neutral-950 border border-neutral-800 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-neutral-500 transition-colors disabled:opacity-60"
              />
            </div>

            <button
              type="submit"
              disabled={anyBusy}
              className="w-full h-11 px-5 rounded-lg bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-60 transition-colors flex items-center justify-center gap-2 cursor-pointer"
            >
              {keyBusy ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
                  <span>Verifying...</span>
                </>
              ) : (
                <span>Continue</span>
              )}
            </button>
          </form>

          <div className="pt-3 border-t border-neutral-900 flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => {
                setLocalError(null);
                setLicenseKey('');
                void onSwitchAccount();
              }}
              disabled={anyBusy}
              className="inline-flex items-center gap-1.5 text-xs text-neutral-400 hover:text-white transition-colors disabled:opacity-50 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Switch account</span>
            </button>

            <a
              href="https://gen.luffi.tech"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-neutral-800 bg-neutral-950 text-xs font-medium text-neutral-200 hover:text-white hover:border-neutral-600 transition-colors"
            >
              <span>Get key</span>
              <ExternalLink className="w-3 h-3" strokeWidth={1.75} />
            </a>
          </div>
        </div>
      </div>
    );
  }

  // Screen 1: Sign in first (Google + Admin email/password, soft square corners)
  return (
    <div className="min-h-screen w-full bg-black text-white flex items-center justify-center px-4 py-8">
      <div className="w-full max-w-md border border-neutral-800 rounded-lg bg-black p-6 sm:p-8 space-y-6">
        <div className="space-y-1.5 text-center">
          <div className="w-10 h-10 mx-auto rounded-lg border border-neutral-800 flex items-center justify-center text-white mb-3">
            <LogIn className="w-4 h-4" strokeWidth={1.75} />
          </div>
          <p className="text-[11px] uppercase tracking-widest text-neutral-500">Luffi</p>
          <h1 className="text-2xl font-semibold tracking-tight text-white">Sign in</h1>
          <p className="text-sm text-neutral-400">Sign in to continue.</p>
        </div>

        {displayedError && (
          <div
            role="alert"
            className="flex items-start gap-2.5 border border-neutral-700 rounded-lg px-3.5 py-2.5 text-xs text-white bg-neutral-950"
          >
            <AlertCircle className="w-4 h-4 text-neutral-300 shrink-0 mt-0.5" strokeWidth={1.75} />
            <span className="leading-relaxed">{displayedError}</span>
          </div>
        )}

        <div className="space-y-2.5">
          {currentGoogleEmail ? (
            <>
              <button
                type="button"
                onClick={() => void handleGoogleClick(true)}
                disabled={anyBusy}
                className="w-full h-11 px-5 rounded-lg bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-60 transition-colors flex items-center justify-center gap-2.5 cursor-pointer"
              >
                {googleBusy ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
                    <span>Checking account...</span>
                  </>
                ) : (
                  <>
                    <GoogleMark className="w-4 h-4 shrink-0" />
                    <span className="truncate">Continue as {currentGoogleEmail}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => void handleGoogleClick(false)}
                disabled={anyBusy}
                className="w-full h-10 px-4 rounded-lg border border-neutral-800 bg-neutral-950 text-xs font-medium text-neutral-300 hover:text-white hover:border-neutral-600 disabled:opacity-60 transition-colors flex items-center justify-center gap-2 cursor-pointer"
              >
                <span>Use another Google account</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void handleGoogleClick(false)}
              disabled={anyBusy}
              className="w-full h-11 px-5 rounded-lg bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-60 transition-colors flex items-center justify-center gap-2.5 cursor-pointer"
            >
              {googleBusy ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
                  <span>Signing in...</span>
                </>
              ) : (
                <>
                  <GoogleMark className="w-4 h-4 shrink-0" />
                  <span>Sign in with Google</span>
                </>
              )}
            </button>
          )}
        </div>

        <div className="relative flex items-center">
          <div className="flex-grow border-t border-neutral-800" />
          <span className="flex-shrink mx-3 text-[11px] text-neutral-500 uppercase tracking-wider">
            or admin sign-in
          </span>
          <div className="flex-grow border-t border-neutral-800" />
        </div>

        <form onSubmit={handleAdminSubmit} className="space-y-3">
          <input
            type="email"
            value={adminEmail}
            onChange={(e) => {
              setAdminEmail(e.target.value);
              if (localError) setLocalError(null);
            }}
            placeholder="Admin Email"
            autoComplete="email"
            disabled={anyBusy}
            className="w-full h-11 px-4 rounded-lg bg-neutral-950 border border-neutral-800 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-neutral-500 transition-colors disabled:opacity-60"
          />
          <input
            type="password"
            value={adminPassword}
            onChange={(e) => {
              setAdminPassword(e.target.value);
              if (localError) setLocalError(null);
            }}
            placeholder="Password"
            autoComplete="current-password"
            disabled={anyBusy}
            className="w-full h-11 px-4 rounded-lg bg-neutral-950 border border-neutral-800 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-neutral-500 transition-colors disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={anyBusy}
            className="w-full h-11 px-5 rounded-lg border border-neutral-700 bg-black text-white text-sm font-medium hover:bg-neutral-900 disabled:opacity-60 transition-colors flex items-center justify-center gap-2 cursor-pointer"
          >
            {adminBusy ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
                <span>Signing in...</span>
              </>
            ) : (
              <span>Sign in</span>
            )}
          </button>
        </form>
      </div>
    </div>
  );
};
