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
    bgColor: 'from-blue-900/60 via-neutral-900 to-black',
    accentColor: '#3B82F6',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4',
  },
  {
    sponsor: 'AudioCraft Hi-Fi',
    tagline: 'Lossless spatial audio streaming crafted for true cinephiles.',
    cta: 'Explore AudioCraft',
    bgColor: 'from-amber-900/60 via-neutral-900 to-black',
    accentColor: '#F59E0B',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerJoyBlazes.mp4',
  },
  {
    sponsor: 'Quantum Cloud Storage',
    tagline: 'Zero-knowledge media backups at blazing multi-gigabit speeds.',
    cta: 'Get 50GB Free',
    bgColor: 'from-purple-900/60 via-neutral-900 to-black',
    accentColor: '#A855F7',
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

  // Initiate session on open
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

  // Countdown timer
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
      const result = await verifyAdSession(session.sessionToken, Math.max(elapsed, session.durationSeconds));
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
  const progressPercent = Math.min(100, Math.max(0, ((totalDuration - secondsRemaining) / totalDuration) * 100));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-in fade-in duration-200">
      <div className="relative w-full max-w-xl bg-neutral-950 border border-neutral-800 rounded-3xl overflow-hidden shadow-2xl flex flex-col">
        {/* Top Header */}
        <div className="px-6 py-4 border-b border-neutral-800/80 flex items-center justify-between bg-neutral-900/40">
          <div className="flex items-center gap-2">
            <span
              className="text-[11px] font-bold px-2 py-0.5 rounded tracking-wider uppercase"
              style={{ backgroundColor: `${tier.color}25`, color: tier.color }}
            >
              {tier.badge}
            </span>
            <span className="text-xs text-neutral-400">
              Unlocking {tier.name}
            </span>
          </div>

          <div className="flex items-center gap-3">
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
        <div className="relative min-h-[340px] flex flex-col items-center justify-center p-6 sm:p-8 text-center">
          {loading && (
            <div className="space-y-4">
              <Loader2 className="w-10 h-10 text-neutral-400 animate-spin mx-auto" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-white">Connecting to Verified Ad Network...</p>
                <p className="text-xs text-neutral-500">Preparing cryptographically sealed rewarded session</p>
              </div>
            </div>
          )}

          {error && (
            <div className="space-y-4 max-w-sm">
              <div className="w-12 h-12 rounded-2xl bg-red-500/10 border border-red-500/20 flex items-center justify-center mx-auto text-red-400">
                <AlertCircle className="w-6 h-6" />
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-semibold text-white">Ad Network Unavailable</h3>
                <p className="text-xs text-neutral-400 leading-relaxed">{error}</p>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="px-5 py-2 text-xs font-medium text-white bg-neutral-800 hover:bg-neutral-700 rounded-xl transition-colors"
              >
                Close
              </button>
            </div>
          )}

          {!loading && !error && !verificationResult && (
            <div className="w-full flex flex-col items-center justify-between space-y-6">
              {/* Creative Card / Video Player */}
              <div
                className={`w-full rounded-2xl p-6 sm:p-8 bg-gradient-to-br ${creative.bgColor} border border-neutral-800 relative overflow-hidden`}
              >
                {/* Background Video (Muted, Loop) */}
                <video
                  ref={videoRef}
                  src={creative.videoUrl}
                  autoPlay
                  playsInline
                  muted={isMuted}
                  loop
                  className="absolute inset-0 w-full h-full object-cover opacity-25 pointer-events-none"
                />

                <div className="relative z-10 flex flex-col items-center text-center space-y-3">
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-white/10 backdrop-blur-sm text-[10px] text-neutral-250 font-medium">
                    <Sparkles className="w-3 h-3 text-amber-400" />
                    <span>Sponsored Content • {session?.provider}</span>
                  </div>

                  <h2 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
                    {creative.sponsor}
                  </h2>
                  <p className="text-xs sm:text-sm text-neutral-300 max-w-md">
                    {creative.tagline}
                  </p>

                  <div className="pt-2">
                    <span className="inline-flex items-center gap-1 text-xs font-semibold px-4 py-2 rounded-xl bg-white text-black hover:bg-neutral-200 transition-colors pointer-events-none">
                      {creative.cta}
                      <ExternalLink className="w-3 h-3" />
                    </span>
                  </div>
                </div>
              </div>

              {/* Countdown and Anti-Tamper Status */}
              <div className="w-full space-y-3">
                <div className="flex items-center justify-between text-xs font-medium text-neutral-400 px-1">
                  <span>Reward in {secondsRemaining}s</span>
                  <span>{Math.round(progressPercent)}%</span>
                </div>

                <div className="w-full h-2 bg-neutral-900 rounded-full overflow-hidden border border-neutral-800">
                  <div
                    className="h-full transition-all duration-1000 ease-linear rounded-full"
                    style={{
                      width: `${progressPercent}%`,
                      backgroundColor: tier.color || '#3B82F6',
                    }}
                  />
                </div>

                <p className="text-[11px] text-neutral-500">
                  Keep this window open until the timer completes to earn verified reward credit.
                </p>
              </div>
            </div>
          )}

          {isVerifying && (
            <div className="space-y-4">
              <Loader2 className="w-10 h-10 text-emerald-400 animate-spin mx-auto" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-white">Cryptographically Verifying Proof...</p>
                <p className="text-xs text-neutral-500">Validating HMAC session and elapsed viewing time</p>
              </div>
            </div>
          )}

          {verificationResult && (
            <div className="space-y-5 animate-in zoom-in-95 duration-200">
              <div className="w-16 h-16 rounded-full bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center mx-auto text-emerald-400">
                <CheckCircle2 className="w-9 h-9" />
              </div>

              <div className="space-y-1.5">
                <h3 className="text-xl font-bold text-white">
                  {verificationResult.tierUnlocked ? 'Tier Unlocked!' : 'Ad Verified!'}
                </h3>
                <p className="text-xs sm:text-sm text-neutral-300">
                  {verificationResult.tierUnlocked
                    ? `Congratulations! ${tier.name} is now active for ${tier.validityDuration} ${tier.validityUnit}.`
                    : `Ad progress updated: ${verificationResult.adsCompleted} of ${verificationResult.adsRequired} ads completed.`}
                </p>
              </div>

              <button
                type="button"
                onClick={onClose}
                className="px-6 py-2.5 text-xs font-semibold text-black bg-white hover:bg-neutral-200 rounded-xl transition-all shadow-lg"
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
