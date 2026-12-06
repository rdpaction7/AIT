import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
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
import {
  formatDuration,
  isSafeHttpUrl,
  normalizeEmbedUrl,
} from '../lib/validators';
import type {
  EpisodeItem,
  MediaItem,
  UserLibraryEntry,
  UserPreferences,
} from '../types';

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
}

export const MediaPlayerView: React.FC<MediaPlayerViewProps> = ({
  item,
  initialEpisodeId,
  libraryEntry,
  preferences,
  onBack,
  onSaveProgress,
  onStartAudioTrack,
  onSelectEpisode,
}) => {
  const [episodes, setEpisodes] = useState<EpisodeItem[]>([]);
  const [activeEpisodeId, setActiveEpisodeId] = useState<string>(initialEpisodeId || '');
  const [mediaError, setMediaError] = useState<string | null>(null);

  // Video state
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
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
  const effectiveMediaUrl = activeEpisode?.mediaUrl || item.mediaUrl;
  const effectiveEmbedUrl = activeEpisode?.embedUrl || item.embedUrl;
  const effectiveSubtitleUrl = activeEpisode?.subtitleUrl || item.subtitleUrl;
  const effectiveTitle = activeEpisode
    ? `${item.title} — S${activeEpisode.seasonNumber}E${activeEpisode.episodeNumber}: ${activeEpisode.title}`
    : item.title;

  const isPdf = item.category === 'pdf' || effectiveSourceType === 'pdf';
  const isMusic = item.category === 'music';
  const isEmbed =
    !isPdf &&
    (effectiveSourceType === 'embed' || (!effectiveMediaUrl && Boolean(effectiveEmbedUrl)));

  const safeDirectUrl = isSafeHttpUrl(effectiveMediaUrl) ? effectiveMediaUrl : '';
  const safeEmbedUrl = normalizeEmbedUrl(effectiveEmbedUrl);
  const safeSubUrl = isSafeHttpUrl(effectiveSubtitleUrl) ? effectiveSubtitleUrl : '';

  // Hand off music playback to global background audio player
  useEffect(() => {
    if (isMusic && safeDirectUrl) {
      const startSec =
        libraryEntry && !libraryEntry.completed ? libraryEntry.progressSeconds : 0;
      onStartAudioTrack(
        activeEpisode
          ? {
              ...item,
              title: effectiveTitle,
              mediaUrl: safeDirectUrl,
              durationSeconds: activeEpisode.durationSeconds ?? item.durationSeconds,
            }
          : item,
        startSec
      );
    }
  }, [isMusic, safeDirectUrl, activeEpisode?.id]);

  // Apply playback speed & resume time on video load
  const handleLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    setDuration(Number.isFinite(v.duration) ? v.duration : 0);
    v.playbackRate = playbackRate;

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

  useEffect(() => {
    setMediaError(null);
  }, [effectiveMediaUrl, effectiveEmbedUrl, activeEpisodeId]);

  const pdfViewerUrl = useMemo(() => {
    const target = safeDirectUrl || safeEmbedUrl;
    if (!target) return '';
    const base = target.split('#')[0];
    return `${base}#page=${pdfPage}&zoom=${pdfZoom}`;
  }, [safeDirectUrl, safeEmbedUrl, pdfPage, pdfZoom]);

  return (
    <div className="space-y-6">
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
          <h1 className="text-base sm:text-lg font-medium text-white truncate">
            {effectiveTitle}
          </h1>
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
              {pdfViewerUrl && (
                <a
                  href={safeDirectUrl || safeEmbedUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="h-10 px-3.5 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 flex items-center gap-1.5"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open</span>
                </a>
              )}
            </div>
          </div>

          {pdfViewerUrl ? (
            <iframe
              key={`${pdfPage}-${pdfZoom}`}
              src={pdfViewerUrl}
              title={effectiveTitle}
              className="w-full h-[70vh] bg-neutral-950"
            />
          ) : (
            <div className="h-[50vh] flex flex-col items-center justify-center p-6 text-center">
              <AlertCircle className="w-7 h-7 text-neutral-500 mb-3" strokeWidth={1.5} />
              <p className="text-sm text-neutral-300">No valid PDF source URL configured.</p>
            </div>
          )}
        </div>
      ) : isMusic ? (
        <div className="border border-neutral-800 rounded-2xl p-6 sm:p-8 bg-black space-y-4">
          <p className="text-sm text-neutral-400">
            Audio playback is active in the bottom player bar and supports queue management and background playback.
          </p>
          {!safeDirectUrl && (
            <div className="flex items-center gap-2 text-sm text-neutral-300">
              <AlertCircle className="w-4 h-4 text-neutral-500" />
              <span>No valid audio stream URL is configured for this track.</span>
            </div>
          )}
        </div>
      ) : isEmbed ? (
        <div
          ref={containerRef}
          className="border border-neutral-800 rounded-2xl overflow-hidden bg-black"
        >
          {safeEmbedUrl ? (
            <div className="relative aspect-video w-full bg-black">
              <iframe
                src={safeEmbedUrl}
                title={effectiveTitle}
                allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
                allowFullScreen
                className="w-full h-full border-0"
              />
            </div>
          ) : (
            <div className="aspect-video w-full flex flex-col items-center justify-center p-6 text-center">
              <AlertCircle className="w-7 h-7 text-neutral-500 mb-3" strokeWidth={1.5} />
              <p className="text-sm text-neutral-300">Embed source URL is unavailable or invalid.</p>
            </div>
          )}
          <div className="flex items-center justify-between px-4 py-3 border-t border-neutral-900">
            <span className="text-xs text-neutral-500">External Embed Player</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={toggleFullscreen}
                className="h-9 px-3 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 flex items-center gap-1.5"
              >
                <Maximize2 className="w-3.5 h-3.5" />
                <span>Fullscreen</span>
              </button>
              {safeEmbedUrl && (
                <a
                  href={safeEmbedUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="h-9 px-3 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 flex items-center gap-1.5"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open Source</span>
                </a>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div
          ref={containerRef}
          className="border border-neutral-800 rounded-2xl overflow-hidden bg-black flex flex-col"
        >
          {safeDirectUrl && !mediaError ? (
            <div className="relative aspect-video w-full bg-black">
              <video
                ref={videoRef}
                src={safeDirectUrl}
                playsInline
                crossOrigin={safeSubUrl ? 'anonymous' : undefined}
                onClick={togglePlay}
                onLoadedMetadata={handleLoadedMetadata}
                onPlay={() => setIsPlaying(true)}
                onPause={() => {
                  setIsPlaying(false);
                  persistProgress(true);
                }}
                onTimeUpdate={() => {
                  if (videoRef.current) {
                    setCurrentTime(videoRef.current.currentTime);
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
                onError={() =>
                  setMediaError(
                    'Unable to load this media stream. The external source may be offline or disallow direct playback.'
                  )
                }
                className="w-full h-full object-contain bg-black cursor-pointer"
              >
                {safeSubUrl && subtitlesOn && (
                  <track
                    kind="subtitles"
                    src={safeSubUrl}
                    srcLang="en"
                    label="Subtitles"
                    default
                  />
                )}
              </video>
            </div>
          ) : (
            <div className="aspect-video w-full flex flex-col items-center justify-center p-6 text-center bg-black">
              <AlertCircle className="w-7 h-7 text-neutral-500 mb-3" strokeWidth={1.5} />
              <p className="text-sm text-neutral-300 max-w-md">
                {mediaError || 'No valid direct media URL configured for this item.'}
              </p>
              {safeDirectUrl && (
                <a
                  href={safeDirectUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-4 h-10 px-4 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 flex items-center gap-1.5"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open Source Directly</span>
                </a>
              )}
            </div>
          )}

          {/* Custom Minimalist Controls */}
          <div className="px-4 py-3 border-t border-neutral-900 space-y-2.5 bg-black">
            <div className="flex items-center gap-3">
              <span className="text-[11px] font-mono-tabular text-neutral-400 w-12">
                {formatDuration(currentTime) || '0:00'}
              </span>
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
                className="flex-1 accent-white h-1 bg-neutral-800 rounded-full cursor-pointer"
              />
              <span className="text-[11px] font-mono-tabular text-neutral-400 w-12 text-right">
                {formatDuration(duration) || '0:00'}
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={togglePlay}
                  className="min-w-[40px] min-h-[40px] rounded-full bg-white text-black flex items-center justify-center hover:bg-neutral-200 transition-colors"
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
                <select
                  value={playbackRate}
                  onChange={(e) => {
                    const rate = Number(e.target.value);
                    setPlaybackRate(rate);
                    if (videoRef.current) videoRef.current.playbackRate = rate;
                  }}
                  aria-label="Playback speed"
                  className="h-9 px-3 rounded-full bg-black border border-neutral-800 text-xs font-mono-tabular text-white focus:outline-none"
                >
                  {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => (
                    <option key={r} value={r}>
                      {r}x
                    </option>
                  ))}
                </select>

                {safeSubUrl && (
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
