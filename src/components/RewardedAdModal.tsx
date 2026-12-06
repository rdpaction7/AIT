import React, { useState, useEffect, useRef } from 'react';
import {
  X,
  Volume2,
  VolumeX,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Sparkles,
  ExternalLink,
} from 'lucide-react';
import type { PremiumTier } from '../types';
import {
  initiateAdSession,
  verifyAdSession,
  type AdInitiateResponse,
  type AdVerifyResponse,
} from '../services/premiumService';

interface RewardedAdModalProps {
  isOpen: boolean;
  tier: PremiumTier;
  onClose: () => void;
  onAdCompleted: (result: AdVerifyResponse) => void;
}

const AD_CREATIVES = [
  {
    sponsor: 'Nordic VPN Pro',
    tagline: 'Ultra-fast streaming servers with military-grade encryption.',
    cta: 'Learn More',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4',
  },
  {
    sponsor: 'AudioCraft Hi-Fi',
    tagline: 'Lossless spatial audio streaming crafted for true cinephiles.',
    cta: 'Explore AudioCraft',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerJoyBlazes.mp4',
  },
  {
    sponsor: 'Quantum Cloud Storage',
    tagline: 'Zero-knowledge media backups at blazing multi-gigabit speeds.',
    cta: 'Get 50GB Free',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerEscapes.mp4',
  },
];

export const RewardedAdModal: React.FC<RewardedAdModalProps> = ({
  isOpen,
  tier,
  onClose,
  onAdCompleted,
}) => {
  const [session, setSession] = useState<AdInitiateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [secondsRemaining, setSecondsRemaining] = useState(15);
  const [isMuted, setIsMuted] = useState(true);
  const [isVerifying, setIsVerifying] = useState(false);
  const [verificationResult, setVerificationResult] = useState<AdVerifyResponse | null>(null);
  const [creativeIndex] = useState(() => Math.floor(Math.random() * AD_CREATIVES.length));

  const startTimeRef = useRef<number>(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const creative = AD_CREATIVES[creativeIndex];

  useEffect(() => {
    if (!isOpen) return;
    let isCancelled = false;

    setLoading(true);
    setError(null);
    setSession(null);
    setVerificationResult(null);
    setIsVerifying(false);

    initiateAdSession(tier.id)
      .then((sess) => {
        if (isCancelled) return;
        setSession(sess);
        setSecondsRemaining(sess.durationSeconds || 15);
        startTimeRef.current = Date.now();
        setLoading(false);
      })
      .catch((err) => {
        if (isCancelled) return;
        const msg = err instanceof Error ? err.message : 'Ad network unavailable.';
        setError(msg);
        setLoading(false);
      });

    return () => {
      isCancelled = true;
    };
  }, [isOpen, tier.id]);

  useEffect(() => {
    if (!session || loading || isVerifying || verificationResult || error) return;

    const timer = setInterval(() => {
      setSecondsRemaining((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          void handleAdFinished();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [session, loading, isVerifying, verificationResult, error]);

  const handleAdFinished = async () => {
    if (!session || isVerifying) return;
    setIsVerifying(true);

    const elapsed = (Date.now() - startTimeRef.current) / 1000;
    try {
      const result = await verifyAdSession(
        session.sessionToken,
        Math.max(elapsed, session.durationSeconds)
      );
      setVerificationResult(result);
      setIsVerifying(false);
      onAdCompleted(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Ad verification failed.';
      setError(msg);
      setIsVerifying(false);
    }
  };

  if (!isOpen) return null;

  const totalDuration = session?.durationSeconds || 15;
  const progressPercent = Math.min(
    100,
    Math.max(0, ((totalDuration - secondsRemaining) / totalDuration) * 100)
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/90">
      <div className="relative w-full max-w-xl bg-black border border-neutral-800 rounded-2xl overflow-hidden flex flex-col">
        {/* Top Header */}
        <div className="px-5 py-3.5 border-b border-neutral-900 flex items-center justify-between bg-black">
          <div className="flex items-center gap-2">
            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full border border-neutral-700 text-neutral-300 uppercase tracking-wider">
              {tier.badge}
            </span>
            <span className="text-xs text-neutral-400 truncate">
              Unlocking {tier.name}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {!loading && !verificationResult && (
              <button
                type="button"
                onClick={() => setIsMuted(!isMuted)}
                className="p-1.5 text-neutral-400 hover:text-white transition-colors"
                title={isMuted ? 'Unmute' : 'Mute'}
              >
                {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-neutral-400 hover:text-white transition-colors rounded-full"
              title="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Content Body */}
        <div className="relative min-h-[320px] flex flex-col items-center justify-center p-6 text-center bg-black">
          {loading && (
            <div className="space-y-3">
              <Loader2 className="w-8 h-8 text-neutral-400 animate-spin mx-auto" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-white">Connecting to Ad Network...</p>
                <p className="text-xs text-neutral-500">Preparing verified rewarded session</p>
              </div>
            </div>
          )}

          {error && (
            <div className="space-y-4 max-w-sm">
              <div className="w-11 h-11 rounded-full bg-neutral-950 border border-neutral-800 flex items-center justify-center mx-auto text-white">
                <AlertCircle className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-white">Ad Network Unavailable</h3>
                <p className="text-xs text-neutral-400 leading-relaxed">{error}</p>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="h-9 px-5 text-xs font-medium text-black bg-white hover:bg-neutral-200 rounded-full transition-colors"
              >
                Close
              </button>
            </div>
          )}

          {!loading && !error && !verificationResult && (
            <div className="w-full flex flex-col items-center justify-between space-y-5">
              {/* Minimal Monochrome Video Card */}
              <div className="w-full rounded-2xl p-6 sm:p-8 bg-neutral-950 border border-neutral-800 relative overflow-hidden">
                <video
                  ref={videoRef}
                  src={creative.videoUrl}
                  autoPlay
                  playsInline
                  muted={isMuted}
                  loop
                  className="absolute inset-0 w-full h-full object-cover opacity-30 pointer-events-none"
                />

                <div className="relative z-10 flex flex-col items-center text-center space-y-3">
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-black/80 border border-neutral-800 text-[10px] text-neutral-300 font-medium">
                    <Sparkles className="w-3 h-3 text-white" />
                    <span>Sponsored · {session?.provider}</span>
                  </div>

                  <h2 className="text-lg sm:text-xl font-semibold text-white tracking-tight">
                    {creative.sponsor}
                  </h2>
                  <p className="text-xs sm:text-sm text-neutral-300 max-w-md">
                    {creative.tagline}
                  </p>

                  <div className="pt-1">
                    <span className="inline-flex items-center gap-1 text-xs font-medium px-4 py-2 rounded-full bg-white text-black pointer-events-none">
                      {creative.cta}
                      <ExternalLink className="w-3 h-3" />
                    </span>
                  </div>
                </div>
              </div>

              {/* Countdown */}
              <div className="w-full space-y-2">
                <div className="flex items-center justify-between text-xs text-neutral-400 font-mono-tabular">
                  <span>Reward in {secondsRemaining}s</span>
                  <span>{Math.round(progressPercent)}%</span>
                </div>

                <div className="w-full h-1.5 bg-neutral-900 rounded-full overflow-hidden border border-neutral-800">
                  <div
                    className="h-full bg-white transition-all duration-1000 ease-linear rounded-full"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>

                <p className="text-[11px] text-neutral-500">
                  Keep this dialog open until the timer completes to receive verified credit.
                </p>
              </div>
            </div>
          )}

          {isVerifying && (
            <div className="space-y-3">
              <Loader2 className="w-8 h-8 text-white animate-spin mx-auto" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-white">Verifying Completion...</p>
                <p className="text-xs text-neutral-500">Validating session proof</p>
              </div>
            </div>
          )}

          {verificationResult && (
            <div className="space-y-4">
              <div className="w-12 h-12 rounded-full bg-neutral-950 border border-neutral-800 flex items-center justify-center mx-auto text-white">
                <CheckCircle2 className="w-6 h-6" />
              </div>

              <div className="space-y-1">
                <h3 className="text-base font-semibold text-white">
                  {verificationResult.tierUnlocked ? 'Pass Activated' : 'Ad Verified'}
                </h3>
                <p className="text-xs text-neutral-400">
                  {verificationResult.tierUnlocked
                    ? `${tier.name} is now active for ${tier.validityDuration} ${tier.validityUnit}.`
                    : `Progress: ${verificationResult.adsCompleted} of ${verificationResult.adsRequired} ads completed.`}
                </p>
              </div>

              <button
                type="button"
                onClick={onClose}
                className="h-10 px-6 text-xs font-medium text-black bg-white hover:bg-neutral-200 rounded-full transition-colors"
              >
                {verificationResult.tierUnlocked ? 'Start Watching' : 'Continue'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
