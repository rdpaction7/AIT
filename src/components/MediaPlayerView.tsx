import React, { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertCircle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Clock,
  Loader2,
  Lock,
  Maximize2,
  Pause,
  Play,
  SkipForward,
  Subtitles,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { fetchEpisodes } from '../services/firestoreService';
import { formatDuration } from '../lib/validators';
import { auth } from '../lib/firebase';
import type {
  EpisodeItem,
  MediaItem,
  StreamProbeResult,
  UserLibraryEntry,
  UserPreferences,
} from '../types';
import { CustomSelect } from './CustomSelect';

interface MediaPlayerViewProps {
  item: MediaItem;
  initialEpisodeId?: string;
  libraryEntry?: UserLibraryEntry;
  preferences: UserPreferences;
  onBack: () => void;
  onSaveProgress: (
    item: MediaItem,
    progressSeconds: number,
    durationSeconds: number,
    episodeId: string,
    lastPage?: number
  ) => void;
  onStartAudioTrack: (item: MediaItem, startAtSeconds?: number) => void;
  onSelectEpisode: (episodeId: string) => void;
  onOpenPremium?: () => void;
}

const SPEED_OPTIONS = [
  { value: '0.5', label: '0.5x' },
  { value: '0.75', label: '0.75x' },
  { value: '1', label: '1x' },
  { value: '1.25', label: '1.25x' },
  { value: '1.5', label: '1.5x' },
  { value: '2', label: '2x' },
];

export const MediaPlayerView: React.FC<MediaPlayerViewProps> = ({
  item,
  initialEpisodeId,
  libraryEntry,
  preferences,
  onBack,
  onSaveProgress,
  onStartAudioTrack,
  onSelectEpisode,
  onOpenPremium,
}) => {
  const [episodes, setEpisodes] = useState<EpisodeItem[]>([]);
  const [activeEpisodeId, setActiveEpisodeId] = useState<string>(initialEpisodeId || '');
  const [probe, setProbe] = useState<StreamProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [restrictionError, setRestrictionError] = useState<{
    code: 'PREMIUM_REQUIRED' | 'DAILY_LIMIT_EXCEEDED';
    message: string;
    tierName?: string;
  } | null>(null);
  const [authToken, setAuthToken] = useState<string>('');
  const [buffering, setBuffering] = useState(false);

  // Video state
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(preferences.defaultPlaybackSpeed || 1);
  const [subtitlesOn, setSubtitlesOn] = useState(true);

  // PDF state
  const [pdfPage, setPdfPage] = useState<number>(Math.max(1, libraryEntry?.lastPage || 1));
  const [pdfZoom, setPdfZoom] = useState<number>(100);
  const pdfContainerRef = useRef<HTMLDivElement>(null);

  const lastSavedRef = useRef<number>(0);

  useEffect(() => {
    setActiveEpisodeId(initialEpisodeId || '');
  }, [initialEpisodeId]);

  useEffect(() => {
    let active = true;
    fetchEpisodes(item.id)
      .then((list) => {
        if (!active) return;
        setEpisodes(list);
        if (!activeEpisodeId && list.length > 0) {
          setActiveEpisodeId(list[0].id);
        }
      })
      .catch(() => {
        if (active) setEpisodes([]);
      });
    return () => {
      active = false;
    };
  }, [item.id]);

  const activeEpisode = useMemo(
    () => episodes.find((ep) => ep.id === activeEpisodeId) || null,
    [episodes, activeEpisodeId]
  );

  const nextEpisode = useMemo(() => {
    if (!activeEpisode || episodes.length === 0) return null;
    const idx = episodes.findIndex((e) => e.id === activeEpisode.id);
    return idx >= 0 && idx < episodes.length - 1 ? episodes[idx + 1] : null;
  }, [episodes, activeEpisode]);

  const effectiveSourceType = activeEpisode?.sourceType || item.sourceType;
  const effectiveStreamRef = activeEpisode?.streamRef || item.streamRef;
  const effectiveHasSubtitle = activeEpisode ? activeEpisode.hasSubtitle : item.hasSubtitle;
  const effectiveTitle = activeEpisode
    ? `${item.title} — S${activeEpisode.seasonNumber}E${activeEpisode.episodeNumber}: ${activeEpisode.title}`
    : item.title;

  const isPdf = item.category === 'pdf' || effectiveSourceType === 'pdf';
  const isMusic = item.category === 'music';
  const isJellyfin = Boolean(item.isJellyfin && item.jellyfinStreamUrl);

  const streamPlayUrl = useMemo(() => {
    if (isJellyfin) return item.jellyfinStreamUrl || '';
    if (!effectiveStreamRef) return '';
    const params = new URLSearchParams({
      ref: effectiveStreamRef,
      mediaId: item.id,
      category: item.category,
    });
    if (activeEpisode?.id) params.set('episodeId', activeEpisode.id);
    if (authToken) params.set('token', authToken);
    return `/api/stream/play?${params.toString()}`;
  }, [isJellyfin, item.jellyfinStreamUrl, item.id, item.category, effectiveStreamRef, activeEpisode?.id, authToken]);

  const subtitleProxyUrl = useMemo(() => {
    if (!effectiveHasSubtitle || !effectiveStreamRef) return '';
    return `/api/stream/sub?ref=${encodeURIComponent(effectiveStreamRef)}`;
  }, [effectiveHasSubtitle, effectiveStreamRef]);

  // Probe stream format, premium entitlement, and HTTP Range support before playback
  useEffect(() => {
    setMediaError(null);
    setRestrictionError(null);
    setProbe(null);
    setBuffering(false);

    if (isJellyfin) {
      setProbe({
        status: 'ready',
        format: isMusic ? 'audio' : 'mp4',
        rangeSupported: true,
      });
      return;
    }

    if (!effectiveStreamRef) {
      setProbe({
        status: 'error',
        error: 'No playable stream source is configured for this item.',
      });
      setMediaError('No playable stream source is configured for this item.');
      return;
    }

    let cancelled = false;
    setProbing(true);

    const runProbe = async () => {
      let token = '';
      if (auth.currentUser) {
        try {
          token = await auth.currentUser.getIdToken();
        } catch {
          token = '';
        }
      }
      if (cancelled) return;
      setAuthToken(token);

      const params = new URLSearchParams({
        ref: effectiveStreamRef,
        mediaId: item.id,
        category: item.category,
      });
      if (activeEpisode?.id) params.set('episodeId', activeEpisode.id);

      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await fetch(`/api/stream/probe?${params.toString()}`, { headers });
      const data = (await res.json()) as StreamProbeResult & {
        message?: string;
        requiredTier?: { name?: string };
      };
      if (cancelled) return;

      if (res.status === 403 && (data.error === 'PREMIUM_REQUIRED' || data.error === 'DAILY_LIMIT_EXCEEDED')) {
        const msg = data.message || 'Access restricted by current tier or daily limit.';
        setRestrictionError({
          code: data.error,
          message: msg,
          tierName: data.requiredTier?.name,
        });
        setMediaError(msg);
        setProbe({ status: 'error', error: msg });
        return;
      }

      setProbe(data);
      if (!res.ok || data.status === 'error') {
        setMediaError(data.error || data.message || 'External media source is unavailable.');
      }
    };

    runProbe()
      .catch(() => {
        if (!cancelled) {
          setProbe({ status: 'error', error: 'Unable to reach streaming proxy.' });
          setMediaError('Unable to reach streaming proxy.');
        }
      })
      .finally(() => {
        if (!cancelled) setProbing(false);
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveStreamRef, isJellyfin, isMusic, item.id, item.category, activeEpisode?.id]);

  // Hand off music tracks to persistent background audio player
  useEffect(() => {
    if (isMusic && (effectiveStreamRef || isJellyfin) && probe?.status === 'ready') {
      const startSec =
        libraryEntry && !libraryEntry.completed ? libraryEntry.progressSeconds : 0;
      onStartAudioTrack(
        activeEpisode
          ? {
              ...item,
              title: effectiveTitle,
              streamRef: effectiveStreamRef,
              hasSubtitle: effectiveHasSubtitle,
              durationSeconds: activeEpisode.durationSeconds ?? item.durationSeconds,
            }
          : item,
        startSec
      );
    }
  }, [isMusic, probe?.status, effectiveStreamRef, activeEpisode?.id]);

  // Initialize HLS.js or progressive HTML5 video stream
  useEffect(() => {
    if (isPdf || isMusic || !probe || probe.status !== 'ready' || probe.format === 'embed') {
      return;
    }
    const video = videoRef.current;
    if (!video || !streamPlayUrl) return;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    if (probe.format === 'hls') {
      if (Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 60,
        });
        hlsRef.current = hls;
        hls.loadSource(streamPlayUrl);
        hls.attachMedia(video);
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) {
            setMediaError('HLS stream failed or is incompatible.');
            hls.destroy();
          }
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = streamPlayUrl;
      } else {
        setMediaError('HLS playback is not supported in this browser.');
      }
    } else {
      video.src = streamPlayUrl;
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [probe, streamPlayUrl, isPdf, isMusic]);

  const handleLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    setDuration(Number.isFinite(v.duration) ? v.duration : 0);
    v.playbackRate = playbackRate;
    setBuffering(false);

    if (
      libraryEntry &&
      !libraryEntry.completed &&
      libraryEntry.progressSeconds > 3 &&
      (!activeEpisode || libraryEntry.lastEpisodeId === activeEpisode.id)
    ) {
      if (v.duration && libraryEntry.progressSeconds < v.duration - 5) {
        v.currentTime = libraryEntry.progressSeconds;
        setCurrentTime(libraryEntry.progressSeconds);
      }
    }
  };

  const persistProgress = (force = false) => {
    const v = videoRef.current;
    if (!v) return;
    const now = Date.now();
    if (!force && now - lastSavedRef.current < 5000) return;
    lastSavedRef.current = now;
    onSaveProgress(
      item,
      v.currentTime || 0,
      Number.isFinite(v.duration) ? v.duration : 0,
      activeEpisode?.id || '',
      0
    );
  };

  useEffect(() => {
    return () => {
      if (videoRef.current && videoRef.current.currentTime > 0) {
        onSaveProgress(
          item,
          videoRef.current.currentTime,
          Number.isFinite(videoRef.current.duration) ? videoRef.current.duration : 0,
          activeEpisode?.id || '',
          0
        );
      }
    };
  }, [item.id, activeEpisode?.id]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      void v.play().catch(() => setMediaError('Playback blocked or source unavailable.'));
    } else {
      v.pause();
      persistProgress(true);
    }
  };

  const toggleFullscreen = () => {
    const el = isPdf ? pdfContainerRef.current : containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void el.requestFullscreen?.();
    }
  };

  const updatePdfPage = (nextPage: number) => {
    const clamped = Math.max(1, nextPage);
    setPdfPage(clamped);
    onSaveProgress(item, clamped, 100, '', clamped);
  };

  const pdfViewerUrl = useMemo(() => {
    if (!streamPlayUrl) return '';
    return `${streamPlayUrl}#page=${pdfPage}&zoom=${pdfZoom}&toolbar=0`;
  }, [streamPlayUrl, pdfPage, pdfZoom]);

  const streamingStatusText = useMemo(() => {
    if (probing) return 'Checking stream...';
    if (mediaError) return 'Unavailable';
    if (!probe || probe.status !== 'ready') return 'Connecting';
    if (probe.format === 'embed') return 'External Embed';
    const fmt = (probe.format || 'stream').toUpperCase();
    return probe.rangeSupported
      ? `${fmt} · Progressive Range (206)`
      : `${fmt} · Progressive Stream`;
  }, [probing, mediaError, probe]);

  const isEmbed = probe?.format === 'embed' && Boolean(probe.embedUrl);

  return (
    <div className="space-y-6 select-none" onContextMenu={(e) => e.preventDefault()}>
      {/* Header */}
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="min-w-[44px] min-h-[44px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900 transition-colors shrink-0"
            aria-label="Back to details"
          >
            <ArrowLeft className="w-5 h-5" strokeWidth={1.75} />
          </button>
          <div className="min-w-0">
            <h1 className="text-base sm:text-lg font-medium text-white truncate">
              {effectiveTitle}
            </h1>
            <p className="text-xs text-neutral-500 truncate">{streamingStatusText}</p>
          </div>
        </div>

        {nextEpisode && (
          <button
            type="button"
            onClick={() => {
              setActiveEpisodeId(nextEpisode.id);
              onSelectEpisode(nextEpisode.id);
            }}
            className="h-10 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <span>Next Episode</span>
            <SkipForward className="w-3.5 h-3.5" strokeWidth={1.75} />
          </button>
        )}
      </div>

      {/* Player Surface */}
      {isPdf ? (
        <div
          ref={pdfContainerRef}
          className="border border-neutral-800 rounded-2xl overflow-hidden bg-black flex flex-col"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-neutral-900 bg-black">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => updatePdfPage(pdfPage - 1)}
                disabled={pdfPage <= 1}
                className="min-w-[40px] min-h-[40px] rounded-full border border-neutral-800 flex items-center justify-center text-white disabled:opacity-40 hover:bg-neutral-900"
                aria-label="Previous page"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="text-xs font-mono-tabular text-neutral-300 px-2">
                Page {pdfPage}
              </span>
              <button
                type="button"
                onClick={() => updatePdfPage(pdfPage + 1)}
                className="min-w-[40px] min-h-[40px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900"
                aria-label="Next page"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPdfZoom((z) => Math.max(50, z - 25))}
                className="min-w-[40px] min-h-[40px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900"
                aria-label="Zoom out"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <span className="text-xs font-mono-tabular text-neutral-300 w-12 text-center">
                {pdfZoom}%
              </span>
              <button
                type="button"
                onClick={() => setPdfZoom((z) => Math.min(200, z + 25))}
                className="min-w-[40px] min-h-[40px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900"
                aria-label="Zoom in"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={toggleFullscreen}
                className="min-w-[40px] min-h-[40px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900"
                aria-label="Fullscreen PDF"
              >
                <Maximize2 className="w-4 h-4" />
              </button>
            </div>
          </div>

          {probing ? (
            <div className="h-[55vh] flex flex-col items-center justify-center gap-3">
              <Loader2 className="w-6 h-6 text-white animate-spin" />
              <p className="text-xs text-neutral-400">Loading document stream...</p>
            </div>
          ) : pdfViewerUrl && !mediaError ? (
            <iframe
              key={`${pdfPage}-${pdfZoom}`}
              src={pdfViewerUrl}
              title={effectiveTitle}
              className="w-full h-[70vh] bg-neutral-950"
            />
          ) : (
            <div className="h-[50vh] flex flex-col items-center justify-center p-6 text-center space-y-3">
              {restrictionError ? (
                <div className="w-11 h-11 rounded-full bg-neutral-950 border border-neutral-800 flex items-center justify-center text-white">
                  <Lock className="w-5 h-5" />
                </div>
              ) : (
                <AlertCircle className="w-7 h-7 text-neutral-500" strokeWidth={1.5} />
              )}
              <p className="text-sm text-neutral-300 max-w-md">
                {mediaError || 'No valid PDF source configured.'}
              </p>
              {restrictionError && onOpenPremium && (
                <button
                  type="button"
                  onClick={onOpenPremium}
                  className="h-10 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                >
                  Open AIT Premium
                </button>
              )}
            </div>
          )}
        </div>
      ) : isMusic ? (
        <div className="border border-neutral-800 rounded-2xl p-6 sm:p-8 bg-black space-y-4">
          <p className="text-sm text-neutral-400">
            Audio streaming is active in the bottom player bar and supports queue management and background playback.
          </p>
          {mediaError && (
            <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-xl border border-neutral-800 bg-neutral-950">
              <div className="flex items-center gap-2 text-sm text-neutral-300">
                {restrictionError ? (
                  <Lock className="w-4 h-4 text-white shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-neutral-500 shrink-0" />
                )}
                <span>{mediaError}</span>
              </div>
              {restrictionError && onOpenPremium && (
                <button
                  type="button"
                  onClick={onOpenPremium}
                  className="h-9 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                >
                  Open AIT Premium
                </button>
              )}
            </div>
          )}
        </div>
      ) : isEmbed && probe?.embedUrl ? (
        <div
          ref={containerRef}
          className="border border-neutral-800 rounded-2xl overflow-hidden bg-black"
        >
          <div className="relative aspect-video w-full bg-black">
            <iframe
              src={probe.embedUrl}
              title={effectiveTitle}
              allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
              allowFullScreen
              className="w-full h-full border-0"
            />
          </div>
          <div className="flex items-center justify-between px-4 py-3 border-t border-neutral-900">
            <span className="text-xs text-neutral-500">External Embed Player</span>
            <button
              type="button"
              onClick={toggleFullscreen}
              className="h-9 px-3 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 flex items-center gap-1.5"
            >
              <Maximize2 className="w-3.5 h-3.5" />
              <span>Fullscreen</span>
            </button>
          </div>
        </div>
      ) : (
        <div
          ref={containerRef}
          className="border border-neutral-800 rounded-2xl overflow-hidden bg-black flex flex-col"
        >
          <div className="relative aspect-video w-full bg-black">
            {probing ? (
              <div className="w-full h-full flex flex-col items-center justify-center gap-3">
                <Loader2 className="w-7 h-7 text-white animate-spin" />
                <p className="text-xs text-neutral-400">Verifying progressive stream...</p>
              </div>
            ) : !mediaError && streamPlayUrl ? (
              <>
                <video
                  ref={videoRef}
                  playsInline
                  preload="metadata"
                  controlsList="nodownload noplaybackrate"
                  disablePictureInPicture
                  onContextMenu={(e) => e.preventDefault()}
                  onClick={togglePlay}
                  onLoadedMetadata={handleLoadedMetadata}
                  onWaiting={() => setBuffering(true)}
                  onSeeking={() => setBuffering(true)}
                  onSeeked={() => setBuffering(false)}
                  onCanPlay={() => setBuffering(false)}
                  onPlaying={() => {
                    setBuffering(false);
                    setIsPlaying(true);
                  }}
                  onPlay={() => setIsPlaying(true)}
                  onPause={() => {
                    setIsPlaying(false);
                    persistProgress(true);
                  }}
                  onProgress={() => {
                    const v = videoRef.current;
                    if (v && v.buffered.length > 0) {
                      setBufferedEnd(v.buffered.end(v.buffered.length - 1));
                    }
                  }}
                  onTimeUpdate={() => {
                    const v = videoRef.current;
                    if (v) {
                      setCurrentTime(v.currentTime);
                      if (v.buffered.length > 0) {
                        setBufferedEnd(v.buffered.end(v.buffered.length - 1));
                      }
                      persistProgress(false);
                    }
                  }}
                  onEnded={() => {
                    setIsPlaying(false);
                    persistProgress(true);
                    if (preferences.autoplayNext && nextEpisode) {
                      setActiveEpisodeId(nextEpisode.id);
                      onSelectEpisode(nextEpisode.id);
                    }
                  }}
                  onError={() => {
                    setBuffering(false);
                    setMediaError(
                      'Unable to play this video format or stream. The external source may use an unsupported codec or block streaming.'
                    );
                  }}
                  className="w-full h-full object-contain bg-black cursor-pointer"
                >
                  {subtitleProxyUrl && subtitlesOn && (
                    <track
                      kind="subtitles"
                      src={subtitleProxyUrl}
                      srcLang="en"
                      label="Subtitles"
                      default
                    />
                  )}
                </video>
                {buffering && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/40">
                    <Loader2 className="w-8 h-8 text-white animate-spin" />
                  </div>
                )}
              </>
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center bg-black space-y-3">
                {restrictionError ? (
                  <div className="w-11 h-11 rounded-full bg-neutral-950 border border-neutral-800 flex items-center justify-center text-white">
                    <Lock className="w-5 h-5" />
                  </div>
                ) : (
                  <AlertCircle className="w-7 h-7 text-neutral-500" strokeWidth={1.5} />
                )}
                <p className="text-sm text-neutral-300 max-w-md">
                  {mediaError || 'No streamable source available.'}
                </p>
                {restrictionError && onOpenPremium && (
                  <button
                    type="button"
                    onClick={onOpenPremium}
                    className="h-10 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                  >
                    {restrictionError.tierName
                      ? `Unlock ${restrictionError.tierName}`
                      : 'Open AIT Premium'}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Custom Minimalist Controls (no native download menu) */}
          <div className="px-4 py-3 border-t border-neutral-900 space-y-2.5 bg-black">
            <div className="flex items-center gap-3">
              <span className="text-[11px] font-mono-tabular text-neutral-400 w-12">
                {formatDuration(currentTime) || '0:00'}
              </span>
              <div className="relative flex-1 flex items-center">
                <div className="absolute left-0 right-0 h-1 bg-neutral-900 rounded-full overflow-hidden pointer-events-none">
                  <div
                    className="h-full bg-neutral-700"
                    style={{
                      width: `${duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0}%`,
                    }}
                  />
                </div>
                <input
                  type="range"
                  min={0}
                  max={duration || 100}
                  value={Math.min(currentTime, duration || 100)}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (videoRef.current) {
                      videoRef.current.currentTime = val;
                      setCurrentTime(val);
                    }
                  }}
                  aria-label="Seek video"
                  className="relative z-10 w-full accent-white h-1 bg-transparent rounded-full cursor-pointer"
                />
              </div>
              <span className="text-[11px] font-mono-tabular text-neutral-400 w-12 text-right">
                {formatDuration(duration) || '0:00'}
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={togglePlay}
                  disabled={Boolean(mediaError) || probing}
                  className="min-w-[40px] min-h-[40px] rounded-full bg-white text-black flex items-center justify-center hover:bg-neutral-200 disabled:opacity-40 transition-colors"
                  aria-label={isPlaying ? 'Pause' : 'Play'}
                >
                  {isPlaying ? (
                    <Pause className="w-4 h-4" fill="#000000" />
                  ) : (
                    <Play className="w-4 h-4" fill="#000000" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (!videoRef.current) return;
                    const nextMuted = !muted;
                    videoRef.current.muted = nextMuted;
                    setMuted(nextMuted);
                  }}
                  className="min-w-[40px] min-h-[40px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900"
                  aria-label={muted ? 'Unmute' : 'Mute'}
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="w-4 h-4" />
                  ) : (
                    <Volume2 className="w-4 h-4" />
                  )}
                </button>

                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    const vol = Number(e.target.value);
                    setVolume(vol);
                    setMuted(vol === 0);
                    if (videoRef.current) {
                      videoRef.current.volume = vol;
                      videoRef.current.muted = vol === 0;
                    }
                  }}
                  aria-label="Volume"
                  className="w-20 accent-white h-1 bg-neutral-800 rounded-full cursor-pointer"
                />
              </div>

              <div className="flex items-center gap-2">
                <CustomSelect
                  value={String(playbackRate)}
                  options={SPEED_OPTIONS}
                  onChange={(val) => {
                    const rate = Number(val);
                    setPlaybackRate(rate);
                    if (videoRef.current) videoRef.current.playbackRate = rate;
                  }}
                  variant="compact"
                  ariaLabel="Playback speed"
                  className="w-20"
                />

                {subtitleProxyUrl && (
                  <button
                    type="button"
                    onClick={() => setSubtitlesOn((s) => !s)}
                    className={`h-9 px-3 rounded-full border text-xs flex items-center gap-1.5 ${
                      subtitlesOn
                        ? 'bg-white text-black border-white'
                        : 'border-neutral-800 text-white hover:bg-neutral-900'
                    }`}
                    aria-label="Toggle subtitles"
                  >
                    <Subtitles className="w-3.5 h-3.5" />
                    <span>CC</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={toggleFullscreen}
                  className="min-w-[40px] min-h-[40px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900"
                  aria-label="Fullscreen"
                >
                  <Maximize2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Episode Switcher inside player */}
      {episodes.length > 0 && (
        <div className="border border-neutral-800 rounded-2xl overflow-hidden">
          <div className="px-4 py-3 border-b border-neutral-900 text-xs text-neutral-400">
            Episodes ({episodes.length})
          </div>
          <div className="divide-y divide-neutral-900 max-h-64 overflow-y-auto">
            {episodes.map((ep) => {
              const active = ep.id === activeEpisode?.id;
              return (
                <button
                  key={ep.id}
                  type="button"
                  onClick={() => {
                    setActiveEpisodeId(ep.id);
                    onSelectEpisode(ep.id);
                  }}
                  className={`w-full px-4 py-3 text-left flex items-center justify-between gap-3 transition-colors ${
                    active ? 'bg-neutral-900 text-white' : 'hover:bg-neutral-950 text-neutral-300'
                  }`}
                >
                  <span className="text-sm truncate">
                    <span className="font-mono-tabular text-neutral-500 mr-2">
                      S{ep.seasonNumber}·E{ep.episodeNumber}
                    </span>
                    {ep.title}
                  </span>
                  {ep.durationSeconds ? (
                    <span className="text-xs font-mono-tabular text-neutral-500 shrink-0">
                      {formatDuration(ep.durationSeconds)}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
