import React, { useEffect, useRef, useState } from 'react';
import { Check, Globe, Layers, X } from 'lucide-react';

interface AggregatorWelcomePopupProps {
  isOpen?: boolean;
  onOpen?: () => void;
  onClose?: () => void;
}

const OWNER_TEXT = 'Radioactive';
const THANKS_TEXT = 'Admin Jappi';
const TYPEWRITER_DURATION_MS = 3400; // Completes cleanly within 3-4 seconds
const ENTER_WAIT_SECONDS = 15;

/**
 * Detailed traditional Punjabi Pagri / Dastar (Turban) with pleated larh folds,
 * ornamental patka border, jewel sarpech brooch, and curved royal kalgi plume,
 * designed to sit right atop the capital letter "J" in Jappi.
 */
const PunjabiHatSvg: React.FC<{ className?: string }> = ({ className = '' }) => (
  <svg
    viewBox="0 0 96 78"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <defs>
      <linearGradient id="pagriMain" x1="12" y1="22" x2="84" y2="66" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#dc2626" />
        <stop offset="48%" stopColor="#991b1b" />
        <stop offset="100%" stopColor="#450a0a" />
      </linearGradient>
      <linearGradient id="pagriLeftFold" x1="8" y1="30" x2="54" y2="66" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#ef4444" />
        <stop offset="55%" stopColor="#b91c1c" />
        <stop offset="100%" stopColor="#7f1d1d" />
      </linearGradient>
      <linearGradient id="pagriRightFold" x1="88" y1="28" x2="42" y2="66" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#f87171" />
        <stop offset="45%" stopColor="#dc2626" />
        <stop offset="100%" stopColor="#7f1d1d" />
      </linearGradient>
      <linearGradient id="pagriGoldTrim" x1="16" y1="54" x2="80" y2="66" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#fef08a" />
        <stop offset="35%" stopColor="#f59e0b" />
        <stop offset="70%" stopColor="#fde047" />
        <stop offset="100%" stopColor="#b45309" />
      </linearGradient>
      <linearGradient id="kalgiFeather" x1="48" y1="2" x2="62" y2="28" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#ffffff" />
        <stop offset="55%" stopColor="#fde68a" />
        <stop offset="100%" stopColor="#f59e0b" />
      </linearGradient>
      <filter id="hatWhiteGlow" x="-20%" y="-20%" width="140%" height="140%">
        <feDropShadow dx="0" dy="0" stdDeviation="2.5" floodColor="#ffffff" floodOpacity="0.45" />
      </filter>
    </defs>

    <g filter="url(#hatWhiteGlow)">
      {/* Kalgi royal feather plume at the crest */}
      <path
        d="M49 26 C46 15, 53 6, 65 4 C61 10, 62 15, 58 19 C63 16, 68 15, 72 16 C64 20, 58 24, 53 28 Z"
        fill="url(#kalgiFeather)"
      />
      <path
        d="M52 24 C54 17, 58 11, 64 7"
        stroke="#fffbeb"
        strokeWidth="0.9"
        strokeLinecap="round"
        opacity="0.85"
      />
      <path
        d="M54 25 C58 21, 63 18, 68 17"
        stroke="#fef3c7"
        strokeWidth="0.8"
        strokeLinecap="round"
        opacity="0.75"
      />

      {/* Top Fifty (base peak peeking at crown) */}
      <path
        d="M36 28 C41 19, 55 19, 60 28 L48 34 Z"
        fill="#fef3c7"
        stroke="#f59e0b"
        strokeWidth="1"
      />

      {/* Back crown volume */}
      <path
        d="M17 48 C14 31, 29 20, 48 20 C67 20, 82 31, 79 48 C77 56, 66 61, 48 61 C30 61, 19 56, 17 48 Z"
        fill="url(#pagriMain)"
      />

      {/* Overlapping Larh (pleated layers) */}
      <path
        d="M31 24 C45 20, 68 24, 79 38 C81 44, 77 51, 69 54 C59 44, 42 36, 26 35 C27 30, 29 26, 31 24 Z"
        fill="url(#pagriRightFold)"
        stroke="#7f1d1d"
        strokeWidth="0.75"
      />
      <path
        d="M18 37 C26 26, 44 23, 58 28 C46 34, 34 44, 24 54 C17 50, 15 43, 18 37 Z"
        fill="url(#pagriLeftFold)"
        stroke="#7f1d1d"
        strokeWidth="0.75"
      />

      {/* Middle intersecting pleated folds forming classic Punjabi V-peak */}
      <path
        d="M21 46 C31 35, 45 31, 63 34 C53 41, 41 50, 31 61 C22 59, 17 53, 21 46 Z"
        fill="#b91c1c"
        stroke="#fca5a5"
        strokeOpacity="0.3"
        strokeWidth="0.7"
      />
      <path
        d="M75 45 C65 34, 51 31, 35 35 C46 42, 57 51, 66 61 C75 58, 79 52, 75 45 Z"
        fill="#dc2626"
        stroke="#fecaca"
        strokeOpacity="0.3"
        strokeWidth="0.7"
      />

      {/* Foreground crisp pleated bands */}
      <path
        d="M14 54 C15 47, 23 42, 36 44 C42 45, 47 49, 48 55 C39 59, 24 62, 16 60 C14 58, 14 56, 14 54 Z"
        fill="url(#pagriLeftFold)"
        stroke="#fef08a"
        strokeOpacity="0.35"
        strokeWidth="0.6"
      />
      <path
        d="M82 54 C81 47, 73 42, 60 44 C54 45, 49 49, 48 55 C57 59, 72 62, 80 60 C82 58, 82 56, 82 54 Z"
        fill="url(#pagriRightFold)"
        stroke="#fef08a"
        strokeOpacity="0.35"
        strokeWidth="0.6"
      />

      {/* Detailed gold zari border & bottom rim band */}
      <path
        d="M15 58 C26 65, 40 66, 48 63 C56 66, 70 65, 81 58 L79 64 C68 70, 55 71, 48 68 C41 71, 28 70, 17 64 Z"
        fill="url(#pagriGoldTrim)"
      />
      <circle cx="24" cy="64.2" r="0.9" fill="#ffffff" opacity="0.85" />
      <circle cx="31" cy="65.7" r="0.9" fill="#ffffff" opacity="0.85" />
      <circle cx="38" cy="66.2" r="0.9" fill="#ffffff" opacity="0.85" />
      <circle cx="58" cy="66.2" r="0.9" fill="#ffffff" opacity="0.85" />
      <circle cx="65" cy="65.7" r="0.9" fill="#ffffff" opacity="0.85" />
      <circle cx="72" cy="64.2" r="0.9" fill="#ffffff" opacity="0.85" />

      {/* Center Triangular Peak & Ornamental Sarpech Jewel Brooch */}
      <path
        d="M42 45 L48 31 L54 45 L48 59 Z"
        fill="url(#pagriGoldTrim)"
        stroke="#78350f"
        strokeWidth="0.7"
      />
      <ellipse cx="48" cy="44" rx="2.6" ry="3.8" fill="#10b981" stroke="#fef9c3" strokeWidth="0.8" />
      <circle cx="48" cy="37.2" r="1.2" fill="#ffffff" />
      <circle cx="48" cy="51.2" r="1.2" fill="#ffffff" />

      {/* Decorative Shimla / trailing side fan accent */}
      <path
        d="M78 52 C84 53, 88 57, 86 64 C83 62, 80 60, 77 58 Z"
        fill="#991b1b"
        stroke="#f59e0b"
        strokeWidth="0.7"
      />
    </g>
  </svg>
);

export const AggregatorWelcomePopup: React.FC<AggregatorWelcomePopupProps> = ({
  isOpen: controlledOpen,
  onOpen,
  onClose,
}) => {
  const [internalOpen, setInternalOpen] = useState(true);
  const isOpen = controlledOpen !== undefined ? controlledOpen : internalOpen;

  const [ownerTypedCount, setOwnerTypedCount] = useState(0);
  const [thanksTypedCount, setThanksTypedCount] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState(ENTER_WAIT_SECONDS);
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [legalPreview, setLegalPreview] = useState<'privacy' | 'terms' | null>(null);
  const [glitchText, setGlitchText] = useState(OWNER_TEXT);
  const wasHiddenRef = useRef(false);

  const canEnter = secondsLeft === 0 && acceptedTerms;

  const openPopup = () => {
    setInternalOpen(true);
    onOpen?.();
  };

  const handleDismiss = () => {
    if (!canEnter) return;
    setInternalOpen(false);
    onClose?.();
  };

  // Re-open automatically every time the user opens or returns to the site
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        openPopup();
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        wasHiddenRef.current = true;
      } else if (document.visibilityState === 'visible' && wasHiddenRef.current) {
        wasHiddenRef.current = false;
        openPopup();
      }
    };

    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  // Reset & run 3.4s typewriter for both names + 15s Enter Site countdown + reset acceptance whenever popup opens
  useEffect(() => {
    if (!isOpen) return;

    setOwnerTypedCount(0);
    setThanksTypedCount(0);
    setSecondsLeft(ENTER_WAIT_SECONDS);
    setAcceptedTerms(false);
    setLegalPreview(null);
    setGlitchText(OWNER_TEXT);

    const ownerStepMs = Math.floor(TYPEWRITER_DURATION_MS / OWNER_TEXT.length);
    const thanksStepMs = Math.floor(TYPEWRITER_DURATION_MS / THANKS_TEXT.length);

    let ownerCount = 0;
    const ownerTimer = window.setInterval(() => {
      ownerCount += 1;
      setOwnerTypedCount(ownerCount);
      if (ownerCount >= OWNER_TEXT.length) {
        window.clearInterval(ownerTimer);
      }
    }, ownerStepMs);

    let thanksCount = 0;
    const thanksTimer = window.setInterval(() => {
      thanksCount += 1;
      setThanksTypedCount(thanksCount);
      if (thanksCount >= THANKS_TEXT.length) {
        window.clearInterval(thanksTimer);
      }
    }, thanksStepMs);

    const countdownTimer = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          window.clearInterval(countdownTimer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      window.clearInterval(ownerTimer);
      window.clearInterval(thanksTimer);
      window.clearInterval(countdownTimer);
    };
  }, [isOpen]);

  // Escape key dismissal only once 15s countdown completes AND terms are accepted
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && canEnter) {
        handleDismiss();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, canEnter]);

  const ownerTypingDone = ownerTypedCount >= OWNER_TEXT.length;
  const thanksTypingDone = thanksTypedCount >= THANKS_TEXT.length;

  // Brief hacked character glitch flash for "Radioactive" after typewriter completes
  useEffect(() => {
    if (!isOpen || !ownerTypingDone) return;
    const glyphs = '410@3';
    let timeoutId: number | undefined;
    let restoreId: number | undefined;

    const triggerBurst = () => {
      const scrambled = OWNER_TEXT.split('')
        .map((ch, idx) =>
          idx === 1 || idx === 4
            ? glyphs[Math.floor(Math.random() * glyphs.length)]
            : ch
        )
        .join('');
      setGlitchText(scrambled);

      restoreId = window.setTimeout(() => {
        setGlitchText(OWNER_TEXT);
      }, 95);

      timeoutId = window.setTimeout(triggerBurst, 2600 + Math.random() * 1400);
    };

    timeoutId = window.setTimeout(triggerBurst, 800);
    return () => {
      if (timeoutId) window.clearTimeout(timeoutId);
      if (restoreId) window.clearTimeout(restoreId);
    };
  }, [isOpen, ownerTypingDone]);

  if (!isOpen) return null;

  const visibleOwnerText = ownerTypingDone
    ? glitchText
    : OWNER_TEXT.slice(0, ownerTypedCount);

  const typedThanks = THANKS_TEXT.slice(0, thanksTypedCount);
  const adminPart = typedThanks.slice(0, 6); // "Admin "
  const hasTypedJ = typedThanks.length >= 7; // index 6 is 'J'
  const appiRest = typedThanks.slice(7); // "appi"

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/60 backdrop-blur-2xl"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ait-aggregator-popup-title"
      onClick={handleDismiss}
    >
      <div
        className="ait-popup-enter relative w-full max-w-sm rounded-2xl border border-neutral-800 bg-[#070707]/95 text-white shadow-[0_24px_80px_rgba(0,0,0,0.95)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Subtle hacked scanline overlay + sweep */}
        <div className="pointer-events-none absolute inset-0 ait-scanlines opacity-85" />
        <div
          className="pointer-events-none absolute inset-x-0 top-0 h-14 ait-scan-beam opacity-25"
          style={{
            background:
              'linear-gradient(180deg, transparent 0%, rgba(57, 255, 20, 0.28) 50%, transparent 100%)',
          }}
        />

        {/* Top close button (locked during 15s wait and until accepted) */}
        <button
          type="button"
          disabled={!canEnter}
          onClick={handleDismiss}
          aria-label="Close popup"
          className={`absolute top-3 right-3 z-20 w-8 h-8 rounded-full border flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 ${
            !canEnter
              ? 'border-neutral-800/60 bg-neutral-950/60 text-neutral-700 cursor-not-allowed'
              : 'border-neutral-800 bg-neutral-950/90 text-neutral-400 hover:text-white hover:border-neutral-600'
          }`}
        >
          <X className="w-3.5 h-3.5" />
        </button>

        <div className="relative z-10 p-4 sm:p-5 space-y-3.5">
          {/* Header & Aggregator Notice */}
          <div className="space-y-1.5 pr-7">
            <div className="flex items-center gap-1.5 text-[11px] text-neutral-400">
              <Globe className="w-3 h-3 text-neutral-300 shrink-0" />
              <span>AIT Stream Aggregator</span>
            </div>

            <h2
              id="ait-aggregator-popup-title"
              className="text-base sm:text-lg font-semibold tracking-tight text-white leading-snug"
              style={{ textWrap: 'balance' }}
            >
              Streaming Aggregator Notice
            </h2>

            <p className="text-xs sm:text-[13px] text-neutral-300 leading-relaxed">
              We are a streaming aggregator indexing links from various external sources across the web. No media files are hosted on our servers.
            </p>
          </div>

          {/* Hairline Divider */}
          <div className="h-px bg-neutral-800/90" />

          {/* Ownership & Special Thanks Section */}
          <div className="space-y-2.5">
            {/* Owned by Radioactive (Typewriter -> Radioactive Green + Readable Hacked Shakes) */}
            <div className="flex items-center justify-between gap-2 rounded-xl border border-[#39ff14]/40 bg-[#030e03]/95 px-3.5 py-2.5 shadow-[inset_0_0_24px_rgba(57,255,20,0.12),0_0_18px_rgba(57,255,20,0.14)]">
              <div className="flex items-center gap-1.5 text-[11px] font-mono-tabular uppercase tracking-wider text-[#39ff14]/85 shrink-0">
                <Layers className="w-3 h-3 text-[#39ff14] shrink-0" />
                <span>Owned by</span>
              </div>

              <div className="flex items-center gap-1 min-h-[28px]">
                <span
                  data-text={visibleOwnerText}
                  className={`${
                    ownerTypingDone ? 'ait-radioactive-glitch' : 'text-[#39ff14] drop-shadow-[0_0_8px_rgba(57,255,20,0.8)]'
                  } font-mono-tabular text-lg sm:text-xl font-extrabold tracking-wide select-none`}
                >
                  {visibleOwnerText}
                </span>
                <span
                  aria-hidden="true"
                  className="inline-block w-1.5 h-4 bg-[#39ff14] animate-pulse shadow-[0_0_12px_#39ff14]"
                />
              </div>
            </div>

            {/* Special thanks to Admin Jappi (Typewriter + Detailed Punjabi Hat on top of J + White Effects) */}
            <div className="flex items-center justify-between gap-3 rounded-xl border border-white/15 bg-neutral-950/90 px-3.5 py-3 pt-5 min-h-[58px]">
              <span className="text-[11px] font-medium uppercase tracking-wider text-neutral-400 shrink-0">
                Special thanks to
              </span>

              <div className="flex items-baseline pt-2 leading-none min-h-[26px]">
                <span className="ait-white-glow-text text-base sm:text-lg font-bold tracking-tight leading-none whitespace-pre">
                  {adminPart}
                </span>

                {hasTypedJ && (
                  <span className="relative inline-flex items-baseline text-base sm:text-lg font-bold tracking-tight leading-none">
                    <span className="relative inline-block leading-none">
                      <span
                        className="pointer-events-none absolute -top-[21px] sm:-top-[23px] left-1/2 -translate-x-[52%] w-8 sm:w-9 h-6 sm:h-7 z-10"
                        aria-hidden="true"
                      >
                        <PunjabiHatSvg className="w-full h-full" />
                      </span>
                      <span className="ait-white-glow-text relative z-0 leading-none">J</span>
                    </span>
                    <span className="ait-white-glow-text leading-none">{appiRest}</span>
                  </span>
                )}

                {!thanksTypingDone && (
                  <span
                    aria-hidden="true"
                    className="inline-block w-[2px] h-4 bg-white ml-0.5 self-center animate-pulse shadow-[0_0_8px_#ffffff]"
                  />
                )}
              </div>
            </div>
          </div>

          {/* Inline Privacy & Terms Preview if tapped */}
          {legalPreview && (
            <div className="rounded-xl border border-neutral-800 bg-neutral-950/95 p-3 space-y-1.5 text-[11px] text-neutral-300 leading-relaxed max-h-28 overflow-y-auto">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-white">
                  {legalPreview === 'privacy' ? 'Privacy Policy' : 'Terms of Service'}
                </span>
                <button
                  type="button"
                  onClick={() => setLegalPreview(null)}
                  className="text-neutral-400 hover:text-white text-[11px]"
                >
                  Hide
                </button>
              </div>
              {legalPreview === 'privacy' ? (
                <p>
                  AIT only stores your optional account preferences, watchlist, and playback progress. External stream links are fetched directly from third-party hosts subject to their own privacy policies.
                </p>
              ) : (
                <p>
                  AIT acts strictly as a search index and stream aggregator without hosting or uploading any media files. By continuing, you acknowledge all content originates from external providers.
                </p>
              )}
            </div>
          )}

          {/* I Accept Privacy Policy & Terms Checkbox */}
          <button
            type="button"
            role="checkbox"
            aria-checked={acceptedTerms}
            onClick={() => setAcceptedTerms((v) => !v)}
            className="w-full flex items-center gap-2.5 rounded-xl border border-neutral-800/90 bg-neutral-950/70 px-3 py-2 text-left hover:border-neutral-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
          >
            <span
              className={`w-4 h-4 rounded flex items-center justify-center border shrink-0 transition-colors ${
                acceptedTerms
                  ? 'bg-white border-white text-black'
                  : 'bg-black border-neutral-600 text-transparent'
              }`}
            >
              <Check className="w-3 h-3" strokeWidth={2.75} />
            </span>
            <span className="text-[11.5px] text-neutral-300 leading-snug">
              I accept{' '}
              <span
                role="button"
                tabIndex={0}
                onClick={(e) => {
                  e.stopPropagation();
                  setLegalPreview((prev) => (prev === 'privacy' ? null : 'privacy'));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    setLegalPreview((prev) => (prev === 'privacy' ? null : 'privacy'));
                  }
                }}
                className="text-white underline underline-offset-2 hover:text-neutral-200"
              >
                Privacy Policy
              </span>{' '}
              and{' '}
              <span
                role="button"
                tabIndex={0}
                onClick={(e) => {
                  e.stopPropagation();
                  setLegalPreview((prev) => (prev === 'terms' ? null : 'terms'));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    setLegalPreview((prev) => (prev === 'terms' ? null : 'terms'));
                  }
                }}
                className="text-white underline underline-offset-2 hover:text-neutral-200"
              >
                Terms of Service
              </span>
            </span>
          </button>

          {/* Primary Action: Greyed out for 15s AND until user taps Accept */}
          <button
            type="button"
            disabled={!canEnter}
            onClick={handleDismiss}
            className={`w-full h-9 px-4 rounded-xl text-xs font-semibold transition-all whitespace-nowrap font-mono-tabular focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 ${
              !canEnter
                ? 'bg-neutral-800 text-neutral-500 border border-neutral-700/60 cursor-not-allowed'
                : 'bg-white text-black hover:bg-neutral-200 active:scale-[0.99] cursor-pointer'
            }`}
          >
            {secondsLeft > 0 ? `Enter Site (${secondsLeft}s)` : 'Enter Site'}
          </button>
        </div>
      </div>
    </div>
  );
};
