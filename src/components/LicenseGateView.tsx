import React, { useState } from 'react';
import { AlertCircle, KeyRound, Loader2 } from 'lucide-react';

interface LicenseGateViewProps {
  initialError?: string | null;
  onActivate: (licenseKey: string) => Promise<{ authorized: boolean; error?: string }>;
}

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
  onActivate,
}) => {
  const [licenseKey, setLicenseKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmed = licenseKey.trim();
    if (!trimmed) {
      setError('Please enter your license key.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const result = await onActivate(trimmed);
      if (!result.authorized) {
        setError(result.error || 'Invalid license key.');
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Unable to verify license key. Please try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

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

        <form onSubmit={handleSubmit} className="space-y-4">
          {error && (
            <div
              role="alert"
              className="flex items-start gap-2.5 border border-neutral-700 rounded-xl px-3.5 py-2.5 text-xs text-white bg-neutral-950"
            >
              <AlertCircle className="w-4 h-4 text-neutral-300 shrink-0 mt-0.5" strokeWidth={1.75} />
              <span className="leading-relaxed">{error}</span>
            </div>
          )}

          <div>
            <input
              type="text"
              value={licenseKey}
              onChange={(e) => {
                setLicenseKey(e.target.value);
                if (error) setError(null);
              }}
              placeholder="Enter your license key"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              disabled={submitting}
              className="w-full h-11 px-4 rounded-xl bg-neutral-950 border border-neutral-800 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-neutral-500 transition-colors disabled:opacity-60"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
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
      </div>
    </div>
  );
};
