import React, { useState } from 'react';
import { AlertCircle, ArrowLeft, KeyRound, Loader2, ShieldCheck } from 'lucide-react';

export interface PendingLicenseLink {
  pendingToken: string;
  keyHint?: string;
  alreadyBound?: boolean;
}

interface LicenseGateViewProps {
  initialError?: string | null;
  pendingLink?: PendingLicenseLink | null;
  currentGoogleEmail?: string | null;
  onActivate: (licenseKey: string) => Promise<{
    authorized: boolean;
    requiresGoogleLink?: boolean;
    error?: string;
  }>;
  onBindGoogle: (useExistingAccount?: boolean) => Promise<{
    authorized: boolean;
    redirected?: boolean;
    error?: string;
  }>;
  onGoogleUnlock: (useExistingAccount?: boolean) => Promise<{
    authorized: boolean;
    redirected?: boolean;
    error?: string;
  }>;
  onBackToKey: () => void;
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
  initialError = null,
  pendingLink = null,
  currentGoogleEmail = null,
  onActivate,
  onBindGoogle,
  onGoogleUnlock,
  onBackToKey,
}) => {
  const [licenseKey, setLicenseKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [googleSubmitting, setGoogleSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayedError = localError ?? initialError;

  const handleSubmitKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || googleSubmitting) return;
    const trimmed = licenseKey.trim();
    if (!trimmed) {
      setLocalError('Please enter your license key.');
      return;
    }

    setSubmitting(true);
    setLocalError(null);
    try {
      const result = await onActivate(trimmed);
      if (!result.authorized && !result.requiresGoogleLink) {
        setLocalError(result.error || 'Invalid license key.');
      }
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Unable to verify license key. Please try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleBindGoogleClick = async (useExistingAccount = false) => {
    if (submitting || googleSubmitting) return;
    setGoogleSubmitting(true);
    setLocalError(null);
    try {
      const result = await onBindGoogle(useExistingAccount);
      if (!result.authorized && !result.redirected) {
        setLocalError(result.error || 'Unable to link Google account.');
      }
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Unable to link Google account. Please try again.'
      );
    } finally {
      setGoogleSubmitting(false);
    }
  };

  const handleGoogleUnlockClick = async (useExistingAccount = false) => {
    if (submitting || googleSubmitting) return;
    setGoogleSubmitting(true);
    setLocalError(null);
    try {
      const result = await onGoogleUnlock(useExistingAccount);
      if (!result.authorized && !result.redirected) {
        setLocalError(result.error || 'No license key is linked to this Google account.');
      }
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Unable to sign in with Google. Please try again.'
      );
    } finally {
      setGoogleSubmitting(false);
    }
  };

  // Step 2: Key is valid -> prompt user to sign in with Google and bind key to their account
  if (pendingLink) {
    return (
      <div className="min-h-screen w-full bg-black text-white flex items-center justify-center px-4 py-8">
        <div className="w-full max-w-md border border-neutral-800 rounded-2xl bg-black p-6 sm:p-8 space-y-6">
          <div className="space-y-2 text-center">
            <div className="w-10 h-10 mx-auto rounded-full border border-neutral-800 flex items-center justify-center text-white mb-3">
              <ShieldCheck className="w-4 h-4" strokeWidth={1.75} />
            </div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-neutral-800 bg-neutral-950 text-[11px] text-neutral-300">
              <span>Key verified</span>
              {pendingLink.keyHint ? (
                <span className="text-neutral-500 font-mono">{pendingLink.keyHint}</span>
              ) : null}
            </div>
            <h1 className="text-2xl font-semibold tracking-tight text-white pt-1">
              Link your Google account
            </h1>
            <p className="text-sm text-neutral-400">
              {pendingLink.alreadyBound
                ? 'This key is linked to an account. Sign in with that Google account to unlock Luffi.'
                : "Sign in with Google to bind this key to your account so you don't need to re-enter it on other devices."}
            </p>
          </div>

          {displayedError && (
            <div
              role="alert"
              className="flex items-start gap-2.5 border border-neutral-700 rounded-xl px-3.5 py-2.5 text-xs text-white bg-neutral-950"
            >
              <AlertCircle className="w-4 h-4 text-neutral-300 shrink-0 mt-0.5" strokeWidth={1.75} />
              <span className="leading-relaxed">{displayedError}</span>
            </div>
          )}

          <div className="space-y-3">
            {currentGoogleEmail ? (
              <>
                <button
                  type="button"
                  onClick={() => void handleBindGoogleClick(true)}
                  disabled={googleSubmitting}
                  className="w-full h-11 px-5 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-60 transition-colors flex items-center justify-center gap-2.5 cursor-pointer"
                >
                  {googleSubmitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
                      <span>Linking account...</span>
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
                  onClick={() => void handleBindGoogleClick(false)}
                  disabled={googleSubmitting}
                  className="w-full h-11 px-5 rounded-full border border-neutral-800 bg-neutral-950 text-white text-sm font-medium hover:border-neutral-600 disabled:opacity-60 transition-colors flex items-center justify-center gap-2 cursor-pointer"
                >
                  <span>Use another Google account</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => void handleBindGoogleClick(false)}
                disabled={googleSubmitting}
                className="w-full h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-60 transition-colors flex items-center justify-center gap-2.5 cursor-pointer"
              >
                {googleSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
                    <span>Linking Google account...</span>
                  </>
                ) : (
                  <>
                    <GoogleMark className="w-4 h-4 shrink-0" />
                    <span>Continue with Google</span>
                  </>
                )}
              </button>
            )}
          </div>

          <div className="pt-2 border-t border-neutral-900 flex justify-center">
            <button
              type="button"
              onClick={() => {
                setLocalError(null);
                onBackToKey();
              }}
              disabled={googleSubmitting}
              className="inline-flex items-center gap-1.5 text-xs text-neutral-400 hover:text-white transition-colors disabled:opacity-50 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Use a different key</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Step 1: Minimal full-screen key activation page + cross-device Google unlock option
  return (
    <div className="min-h-screen w-full bg-black text-white flex items-center justify-center px-4 py-8">
      <div className="w-full max-w-md border border-neutral-800 rounded-2xl bg-black p-6 sm:p-8 space-y-6">
        <div className="space-y-2 text-center">
          <div className="w-10 h-10 mx-auto rounded-full border border-neutral-800 flex items-center justify-center text-white mb-3">
            <KeyRound className="w-4 h-4" strokeWidth={1.75} />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            Welcome to Luffi
          </h1>
          <p className="text-sm text-neutral-400">
            Enter your access key to continue.
          </p>
        </div>

        <form onSubmit={handleSubmitKey} className="space-y-4">
          {displayedError && (
            <div
              role="alert"
              className="flex items-start gap-2.5 border border-neutral-700 rounded-xl px-3.5 py-2.5 text-xs text-white bg-neutral-950"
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
              disabled={submitting || googleSubmitting}
              className="w-full h-11 px-4 rounded-xl bg-neutral-950 border border-neutral-800 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-neutral-500 transition-colors disabled:opacity-60"
            />
          </div>

          <button
            type="submit"
            disabled={submitting || googleSubmitting}
            className="w-full h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-60 transition-colors flex items-center justify-center gap-2 cursor-pointer"
          >
            {submitting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
                <span>Verifying...</span>
              </>
            ) : (
              <span>Continue</span>
            )}
          </button>
        </form>

        <div className="pt-4 border-t border-neutral-900 space-y-2.5 text-center">
          <button
            type="button"
            onClick={() => void handleGoogleUnlockClick(false)}
            disabled={submitting || googleSubmitting}
            className="w-full h-10 px-4 rounded-full border border-neutral-800 bg-neutral-950 text-xs font-medium text-neutral-200 hover:text-white hover:border-neutral-600 disabled:opacity-60 transition-colors flex items-center justify-center gap-2 cursor-pointer"
          >
            {googleSubmitting ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
                <span>Checking linked account...</span>
              </>
            ) : (
              <>
                <GoogleMark className="w-3.5 h-3.5 shrink-0" />
                <span>Already linked a key? Sign in with Google</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
