import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertCircle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Server,
  SkipForward,
  Subtitles,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { fetchEpisodes } from '../services/firestoreService';
import {
  fetchStreamOnDemand,
  getCachedStream,
  saveStreamToExternalStore,
} from '../services/externalStreamStore';
import { categoryLabel, formatDuration } from '../lib/validators';
import { auth } from '../lib/firebase';
import type {
  EpisodeItem,
  MediaItem,
  StreamProbeResult,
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
  onOpenPremium?: () => void;
}

const SPEED_VALUES = [0.5, 0.75, 1, 1.25, 1.5, 2];

const STREAM_SERVERS = [
  { id: 1, name: 'Server 1', label: 'Primary Edge', status: 'Connecting to Server 1...' },
  { id: 2, name: 'Server 2', label: 'Fast CDN', status: 'Server 1 busy — switching automatically to Server 2...' },
  { id: 3, name: 'Server 3', label: 'Global Mirror', status: 'Optimizing route — switching to Server 3...' },
  { id: 4, name: 'Server 4', label: 'High-Speed Node', status: 'Switching automatically to Server 4...' },
  { id: 5, name: 'Server 5', label: 'Backup Direct', status: 'Finalizing stream on Server 5...' },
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
  const [probeNonce, setProbeNonce] = useState(0);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [restrictionError, setRestrictionError] = useState<{
    code: 'PREMIUM_REQUIRED' | 'DAILY_LIMIT_EXCEEDED';
    message: string;
    tierName?: string;
  } | null>(null);
  const [authToken, setAuthToken] = useState<string>('');
  const [buffering, setBuffering] = useState(false);
  const [hasFirstFrame, setHasFirstFrame] = useState(false);
  const [loadingElapsedMs, setLoadingElapsedMs] = useState(0);
  const [manualServerOffset, setManualServerOffset] = useState(0);
  const [isSwitchingServer, setIsSwitchingServer] = useState(false);

  // Video state
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const scrubTrackRef = useRef<HTMLDivElement>(null);
  const hideControlsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [simulatedFullscreen, setSimulatedFullscreen] = useState(false);
  const isFullscreen = isNativeFullscreen || simulatedFullscreen;
  const [isPortraitViewport, setIsPortraitViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerHeight > window.innerWidth : false
  );
  const landscapeRotated = isFullscreen && isPortraitViewport;
  const [controlsVisible, setControlsVisible] = useState(true);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
  const [qualityLevels, setQualityLevels] = useState<
    Array<{ index: number; height: number; bitrate: number; label: string }>
  >([]);
  const [selectedQuality, setSelectedQuality] = useState<number>(-1);
  const [activeAutoHeight, setActiveAutoHeight] = useState<number | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(preferences.defaultPlaybackSpeed || 1);
  const [subtitlesOn, setSubtitlesOn] = useState(true);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubPreviewTime, setScrubPreviewTime] = useState<number | null>(null);
  const [seekNotice, setSeekNotice] = useState<string | null>(null);

  // PDF state
  const [pdfPage, setPdfPage] = useState<number>(Math.max(1, libraryEntry?.lastPage || 1));
  const [pdfZoom, setPdfZoom] = useState<number>(100);
  const pdfContainerRef = useRef<HTMLDivElement>(null);

  const lastSavedRef = useRef<number>(0);
  const shouldAutoPlayOnLoadRef = useRef<boolean>(false);
  const initialResumeDoneRef = useRef<boolean>(false);
  const seekNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hlsAutoRecoveryRef = useRef<number>(0);
  const hlsTransientRecoveryRef = useRef<number>(0);
  const hlsRecoveryInFlightRef = useRef<boolean>(false);
  const lastAutoRecoveryAtRef = useRef<number>(0);
  const forceRefreshOnProbeRef = useRef<boolean>(false);
  const recoverySeekRef = useRef<number>(0);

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

  useEffect(() => {
    const syncViewport = () => {
      setIsPortraitViewport(window.innerHeight > window.innerWidth);
    };
    const onFsChange = () => {
      const active = Boolean(document.fullscreenElement);
      setIsNativeFullscreen(active);
      syncViewport();
      if (active) {
        try {
          (screen.orientation as { lock?: (o: string) => Promise<void> })
            ?.lock?.('landscape')
            .catch(() => {});
        } catch {}
      } else {
        try {
          (screen.orientation as { unlock?: () => void })?.unlock?.();
        } catch {}
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSimulatedFullscreen(false);
      }
    };
    syncViewport();
    document.addEventListener('fullscreenchange', onFsChange);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', syncViewport);
      if (seekNoticeTimerRef.current) clearTimeout(seekNoticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isFullscreen]);

  const activeEpisode = useMemo(
    () => episodes.find((ep) => ep.id === activeEpisodeId) || null,
    [episodes, activeEpisodeId]
  );

  const nextEpisode = useMemo(() => {
    if (!activeEpisode || episodes.length === 0) return null;
    const idx = episodes.findIndex((e) => e.id === activeEpisode.id);
    return idx >= 0 && idx < episodes.length - 1 ? episodes[idx + 1] : null;
  }, [episodes, activeEpisode]);

  const [resolvedStreamRef, setResolvedStreamRef] = useState<string>(() => {
    const cached = getCachedStream(item.id);
    return cached?.streamRef || '';
  });

  useEffect(() => {
    const cached = getCachedStream(item.id);
    setResolvedStreamRef(cached?.streamRef || '');
  }, [item.id]);

  const effectiveSourceType = activeEpisode?.sourceType || item.sourceType;
  const effectiveStreamRef = activeEpisode?.streamRef || resolvedStreamRef || item.streamRef;
  const effectiveHasSubtitle = activeEpisode ? activeEpisode.hasSubtitle : item.hasSubtitle;
  const effectiveTitle = activeEpisode
    ? `${item.title} — S${activeEpisode.seasonNumber}·E${activeEpisode.episodeNumber}: ${activeEpisode.title}`
    : item.title;

  const isPdf = item.category === 'pdf' || effectiveSourceType === 'pdf';
  const isMusic = item.category === 'music';
  const isJellyfin = Boolean(item.isJellyfin && item.jellyfinStreamUrl);

  const [streamOffsetSeconds, setStreamOffsetSeconds] = useState(0);

  const streamPlayUrl = useMemo(() => {
    if (isJellyfin) return item.jellyfinStreamUrl || '';
    if (!effectiveStreamRef || !probe || probe.status !== 'ready' || !probe.playbackTicket) {
      return '';
    }
    const params = new URLSearchParams({
      ref: effectiveStreamRef,
      mediaId: item.id,
      category: item.category,
      pt: probe.playbackTicket,
    });
    if (activeEpisode?.id) params.set('episodeId', activeEpisode.id);
    if (authToken) params.set('token', authToken);
    if (probe.transcoded) params.set('transcode', '1');
    if (probe.transcoded && streamOffsetSeconds > 0) {
      params.set('start', String(Math.floor(streamOffsetSeconds)));
    }
    return `/api/stream/play?${params.toString()}`;
  }, [
    isJellyfin,
    item.jellyfinStreamUrl,
    item.id,
    item.category,
    effectiveStreamRef,
    activeEpisode?.id,
    authToken,
    probe?.status,
    probe?.playbackTicket,
    probe?.transcoded,
    streamOffsetSeconds,
  ]);

  const subtitleProxyUrl = useMemo(() => {
    if (!effectiveHasSubtitle || !effectiveStreamRef || !probe?.playbackTicket) return '';
    return `/api/stream/sub?ref=${encodeURIComponent(effectiveStreamRef)}&pt=${encodeURIComponent(probe.playbackTicket)}`;
  }, [effectiveHasSubtitle, effectiveStreamRef, probe?.playbackTicket]);

  // On-Demand "Load on Play" + Probe stream format, premium entitlement, and HTTP Range support
  useEffect(() => {
    setMediaError(null);
    setRestrictionError(null);
    setProbe(null);
    setBuffering(false);
    setHasFirstFrame(false);
    setLoadingElapsedMs(0);
    setManualServerOffset(0);
    setIsSwitchingServer(false);
    setIsPlaying(false);
    hlsRecoveryInFlightRef.current = false;
    setStreamOffsetSeconds(0);
    setCurrentTime(0);
    setBufferedEnd(0);
    setDuration(0);
    setQualityLevels([]);
    setSelectedQuality(-1);
    setActiveAutoHeight(null);
    setQualityMenuOpen(false);
    initialResumeDoneRef.current = false;

    if (isJellyfin) {
      setProbe({
        status: 'ready',
        format: isMusic ? 'audio' : 'mp4',
        rangeSupported: true,
      });
      return;
    }

    let cancelled = false;
    setProbing(true);

    const runProbeAttempt = async (attempt = 0): Promise<void> => {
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

      // Step 1: On-Demand "Load on Play" resolution (In-memory session cache -> External Stream Store)
      let activeRef = effectiveStreamRef;
      const shouldResolveExternally =
        !activeEpisode?.streamRef && effectiveSourceType !== 'embed' && !isPdf;

      if (shouldResolveExternally) {
        const memCached = getCachedStream(item.id);
        if (memCached?.streamRef && !forceRefreshOnProbeRef.current) {
          activeRef = memCached.streamRef;
        } else {
          const onDemand = await fetchStreamOnDemand(item.id, undefined, token);
          if (cancelled) return;
          if (onDemand?.streamRef) {
            activeRef = onDemand.streamRef;
            setResolvedStreamRef(onDemand.streamRef);
          } else if (onDemand?.streamUrl) {
            await saveStreamToExternalStore({
              id: item.id,
              streamUrl: onDemand.streamUrl,
              universalUrl: onDemand.universalUrl,
              title: item.title,
            });
            const updatedCache = getCachedStream(item.id);
            if (updatedCache?.streamRef) {
              activeRef = updatedCache.streamRef;
              setResolvedStreamRef(updatedCache.streamRef);
            }
          }
        }
      } else if (!activeEpisode?.streamRef && !activeRef) {
        const onDemand = await fetchStreamOnDemand(item.id, undefined, token);
        if (cancelled) return;
        if (onDemand?.streamRef) {
          activeRef = onDemand.streamRef;
          setResolvedStreamRef(onDemand.streamRef);
        }
      }

      if (!activeRef) {
        setProbe({
          status: 'error',
          error: 'No extracted stream link found for this title yet. Run the extractor or check back shortly.',
        });
        setMediaError('No extracted stream link found for this title yet. Run the extractor or check back shortly.');
        return;
      }

      const params = new URLSearchParams({
        ref: activeRef,
        mediaId: item.id,
        category: item.category,
      });
      if (activeEpisode?.id) params.set('episodeId', activeEpisode.id);
      if (forceRefreshOnProbeRef.current) {
        params.set('refresh', '1');
        forceRefreshOnProbeRef.current = false;
      }

      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;

      let res: Response;
      try {
        res = await fetch(`/api/stream/probe?${params.toString()}`, { headers });
      } catch (networkErr) {
        if (attempt < 2 && !cancelled) {
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          return runProbeAttempt(attempt + 1);
        }
        throw networkErr;
      }

      if (cancelled) return;

      const rawText = await res.text();
      let data: (StreamProbeResult & {
        message?: string;
        requiredTier?: { name?: string };
      }) | null = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }

      if (!data) {
        const isRateLimited =
          res.status === 429 || /rate\s*exceeded|too\s*many\s*requests/i.test(rawText);
        if ((isRateLimited || res.status >= 502) && attempt < 3 && !cancelled) {
          await new Promise((r) => setTimeout(r, isRateLimited ? 1100 * (attempt + 1) : 700));
          return runProbeAttempt(attempt + 1);
        }
        const msg = isRateLimited
          ? 'Stream server is temporarily busy. Click Retry to connect.'
          : `Streaming proxy returned an unexpected response (HTTP ${res.status}).`;
        setProbe({ status: 'error', error: msg });
        setMediaError(msg);
        return;
      }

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

    runProbeAttempt(0)
      .catch(() => {
        if (!cancelled) {
          setProbe({ status: 'error', error: 'Unable to reach streaming proxy.' });
          setMediaError('Unable to reach streaming proxy. Check server connection and retry.');
        }
      })
      .finally(() => {
        if (!cancelled) setProbing(false);
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveStreamRef, isJellyfin, isMusic, item.id, item.category, activeEpisode?.id, probeNonce]);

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
        hlsTransientRecoveryRef.current = 0;
        hlsRecoveryInFlightRef.current = false;
        const resumePos = recoverySeekRef.current > 2 ? recoverySeekRef.current : -1;
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          startPosition: resumePos,
          startFragPrefetch: true,
          capLevelToPlayerSize: true,
          abrEwmaDefaultEstimate: 800_000,
          maxBufferLength: 16,
          maxMaxBufferLength: 35,
          maxBufferSize: 25 * 1000 * 1000,
          backBufferLength: 25,
          fragLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: 12000,
              maxLoadTimeMs: 30000,
              timeoutRetry: { maxNumRetry: 3, retryDelayMs: 600, maxRetryDelayMs: 3000 },
              errorRetry: {
                maxNumRetry: 3,
                retryDelayMs: 800,
                maxRetryDelayMs: 4000,
                backoff: 'exponential',
              },
            },
          },
          manifestLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: 12000,
              maxLoadTimeMs: 20000,
              timeoutRetry: { maxNumRetry: 2, retryDelayMs: 700, maxRetryDelayMs: 3000 },
              errorRetry: {
                maxNumRetry: 2,
                retryDelayMs: 900,
                maxRetryDelayMs: 4000,
                backoff: 'exponential',
              },
            },
          },
        });
        hlsRef.current = hls;
        hls.loadSource(streamPlayUrl);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
          hlsAutoRecoveryRef.current = 0;
          hlsTransientRecoveryRef.current = 0;
          const seenLabels = new Set<string>();
          const parsedLevels = data.levels
            .map((lvl, index) => {
              const h = Number(lvl.height || 0);
              const br = Number(lvl.bitrate || 0);
              const label = h > 0 ? `${h}p` : br > 0 ? `${Math.round(br / 1000)}k` : `Q${index + 1}`;
              return { index, height: h, bitrate: br, label };
            })
            .sort((a, b) => b.height - a.height || b.bitrate - a.bitrate)
            .filter((lvl) => {
              if (seenLabels.has(lvl.label)) return false;
              seenLabels.add(lvl.label);
              return true;
            });
          setQualityLevels(parsedLevels);

          const prefQ = (preferences.preferredQuality || 'auto').toLowerCase();
          if (prefQ && prefQ !== 'auto') {
            const matched = parsedLevels.find((l) => l.label.toLowerCase() === prefQ);
            if (matched) {
              hls.currentLevel = matched.index;
              setSelectedQuality(matched.index);
              return;
            }
          }
          hls.currentLevel = -1;
          setSelectedQuality(-1);
        });
        hls.on(Hls.Events.FRAG_BUFFERED, () => {
          hlsTransientRecoveryRef.current = 0;
          if (Date.now() - lastAutoRecoveryAtRef.current > 4000) {
            hlsAutoRecoveryRef.current = 0;
          }
          if (video.readyState >= 2) {
            setBuffering(false);
          }
        });
        hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
          const lvl = hls.levels?.[data.level];
          setActiveAutoHeight(lvl?.height ? Number(lvl.height) : null);
        });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (hlsRecoveryInFlightRef.current) return;

          const httpCode = Number(data.response?.code || 0);
          const isDefiniteExpiry =
            httpCode === 401 ||
            httpCode === 403 ||
            httpCode === 404 ||
            httpCode === 410 ||
            httpCode === 415;
          const isExpiredOrManifestError =
            isDefiniteExpiry ||
            httpCode === 502 ||
            data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR ||
            data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
            data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR;

          const triggerAutoRefresh = () => {
            if (hlsRecoveryInFlightRef.current || hlsAutoRecoveryRef.current >= 3) return false;
            hlsRecoveryInFlightRef.current = true;
            hlsAutoRecoveryRef.current += 1;
            lastAutoRecoveryAtRef.current = Date.now();
            recoverySeekRef.current = video.currentTime || recoverySeekRef.current || 0;
            shouldAutoPlayOnLoadRef.current = !video.paused || isPlaying || buffering;
            forceRefreshOnProbeRef.current = true;
            setSeekNotice('Refreshing expired stream...');
            hls.destroy();
            hlsRef.current = null;
            setProbeNonce((n) => n + 1);
            return true;
          };

          // Refresh immediately on 401/403/404/410 even before hls.js exhausts fragment retries
          if (isDefiniteExpiry && triggerAutoRefresh()) {
            return;
          }

          if (data.fatal) {
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && hlsTransientRecoveryRef.current < 1) {
              hlsTransientRecoveryRef.current += 1;
              hls.recoverMediaError();
              return;
            }

            if (
              data.type === Hls.ErrorTypes.NETWORK_ERROR &&
              !isExpiredOrManifestError &&
              hlsTransientRecoveryRef.current < 1
            ) {
              hlsTransientRecoveryRef.current += 1;
              setTimeout(() => {
                hlsRef.current?.startLoad();
              }, 800);
              return;
            }

            const shouldRefresh =
              data.type === Hls.ErrorTypes.NETWORK_ERROR || isExpiredOrManifestError;
            if (shouldRefresh && triggerAutoRefresh()) {
              return;
            }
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

  const scheduleHideControls = useCallback(() => {
    if (hideControlsTimerRef.current) {
      clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = null;
    }
    setControlsVisible(true);
    if (isPlaying && !speedMenuOpen && !qualityMenuOpen && !isScrubbing) {
      hideControlsTimerRef.current = setTimeout(() => {
        setControlsVisible(false);
      }, 2800);
    }
  }, [isPlaying, speedMenuOpen, qualityMenuOpen, isScrubbing]);

  useEffect(() => {
    if (!isPlaying || speedMenuOpen || qualityMenuOpen || isScrubbing) {
      if (hideControlsTimerRef.current) {
        clearTimeout(hideControlsTimerRef.current);
        hideControlsTimerRef.current = null;
      }
      setControlsVisible(true);
    } else {
      scheduleHideControls();
    }
    return () => {
      if (hideControlsTimerRef.current) clearTimeout(hideControlsTimerRef.current);
    };
  }, [isPlaying, speedMenuOpen, qualityMenuOpen, isScrubbing, scheduleHideControls]);

  const handleLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    if (Number.isFinite(v.duration) && v.duration > 0) {
      setDuration(v.duration);
    }
    v.playbackRate = playbackRate;
    setBuffering(false);

    if (recoverySeekRef.current > 2) {
      const targetResume = recoverySeekRef.current;
      recoverySeekRef.current = 0;
      setSeekNotice(null);
      if (probe?.transcoded && probe.seekSupported && streamOffsetSeconds === 0) {
        setBuffering(true);
        setStreamOffsetSeconds(Math.floor(targetResume));
        setCurrentTime(0);
        initialResumeDoneRef.current = true;
        return;
      }
      if (Number.isFinite(v.duration) && targetResume < v.duration && Math.abs(v.currentTime - targetResume) > 1.5) {
        v.currentTime = targetResume;
        setCurrentTime(targetResume);
      }
    }

    if (shouldAutoPlayOnLoadRef.current) {
      shouldAutoPlayOnLoadRef.current = false;
      initialResumeDoneRef.current = true;
      void v.play().catch(() => {});
      return;
    }

    if (
      streamOffsetSeconds === 0 &&
      !initialResumeDoneRef.current &&
      libraryEntry &&
      !libraryEntry.completed &&
      libraryEntry.progressSeconds > 3 &&
      (!activeEpisode || libraryEntry.lastEpisodeId === activeEpisode.id)
    ) {
      initialResumeDoneRef.current = true;
      const totalDur = effectiveDuration;
      if (totalDur <= 0 || libraryEntry.progressSeconds < totalDur - 5) {
        if (probe?.transcoded && probe.seekSupported && libraryEntry.progressSeconds > 8) {
          setBuffering(true);
          setStreamOffsetSeconds(Math.floor(libraryEntry.progressSeconds));
          setCurrentTime(0);
          return;
        }
        const canSeekSaved =
          probe?.rangeSupported ||
          (v.seekable.length > 0 && libraryEntry.progressSeconds <= v.seekable.end(v.seekable.length - 1));
        if (
          canSeekSaved &&
          Number.isFinite(v.duration) &&
          v.duration > 0 &&
          libraryEntry.progressSeconds < v.duration - 5
        ) {
          v.currentTime = libraryEntry.progressSeconds;
          setCurrentTime(libraryEntry.progressSeconds);
        }
      }
    } else {
      initialResumeDoneRef.current = true;
    }
  };

  const persistProgress = (force = false) => {
    const v = videoRef.current;
    if (!v) return;
    const now = Date.now();
    if (!force && now - lastSavedRef.current < 5000) return;
    lastSavedRef.current = now;
    const dur = probe?.transcoded
      ? probe.durationSeconds ||
        item.durationSeconds ||
        (Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0)
      : Number.isFinite(v.duration) && v.duration > 0
      ? v.duration
      : probe?.durationSeconds || item.durationSeconds || 0;
    onSaveProgress(
      item,
      streamOffsetSeconds + (v.currentTime || 0),
      dur,
      activeEpisode?.id || '',
      0
    );
  };

  useEffect(() => {
    return () => {
      if (videoRef.current && videoRef.current.currentTime > 0) {
        const v = videoRef.current;
        const dur = probe?.transcoded
          ? probe.durationSeconds ||
            item.durationSeconds ||
            (Number.isFinite(v.duration) ? v.duration : 0)
          : Number.isFinite(v.duration)
          ? v.duration
          : probe?.durationSeconds || item.durationSeconds || 0;
        onSaveProgress(
          item,
          streamOffsetSeconds + v.currentTime,
          dur,
          activeEpisode?.id || '',
          0
        );
      }
    };
  }, [item.id, activeEpisode?.id]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    scheduleHideControls();
    if (v.paused) {
      if (v.readyState < 2) {
        setBuffering(true);
      }
      void v.play().catch((err: unknown) => {
        const errName = err instanceof DOMException ? err.name : '';
        if (errName === 'AbortError') {
          return;
        }
        if (errName === 'NotAllowedError') {
          v.muted = true;
          setMuted(true);
          void v.play().catch(() => {
            setBuffering(false);
            showSeekNotice('Tap Play again to start audio.');
          });
          return;
        }
        if (errName === 'NotSupportedError' && !v.error) {
          shouldAutoPlayOnLoadRef.current = true;
          setBuffering(true);
          v.load();
          return;
        }
        setBuffering(false);
        setMediaError('Playback blocked or source unavailable.');
      });
    } else {
      v.pause();
      persistProgress(true);
    }
  };

  const showSeekNotice = (msg: string) => {
    setSeekNotice(msg);
    if (seekNoticeTimerRef.current) clearTimeout(seekNoticeTimerRef.current);
    seekNoticeTimerRef.current = setTimeout(() => setSeekNotice(null), 2600);
  };

  // On transcoded fragmented MP4 streams, browser video.duration starts at Infinity or grows per fragment;
  // always prefer ffprobe's true movie durationSeconds when transcoded.
  const effectiveDuration = probe?.transcoded
    ? probe.durationSeconds ||
      item.durationSeconds ||
      (Number.isFinite(duration) && duration > 0 ? duration : 0)
    : Number.isFinite(duration) && duration > 0
    ? duration
    : probe?.durationSeconds || item.durationSeconds || 0;

  const displayTime = scrubPreviewTime !== null ? scrubPreviewTime : streamOffsetSeconds + currentTime;

  const commitSeek = (targetTotalRaw: number) => {
    const v = videoRef.current;
    if (!v) return;
    scheduleHideControls();

    const maxD = effectiveDuration > 0 ? effectiveDuration : Number.MAX_SAFE_INTEGER;
    const targetTotal = Math.max(0, Math.min(maxD, targetTotalRaw));
    const localTarget = targetTotal - streamOffsetSeconds;
    const bufMax = v.buffered.length > 0 ? v.buffered.end(v.buffered.length - 1) : 0;
    const hasSeekable = v.seekable.length > 0;
    const seekableStart = hasSeekable ? v.seekable.start(0) : 0;
    const seekableEnd = hasSeekable ? v.seekable.end(v.seekable.length - 1) : 0;
    const safeLocalMax = hasSeekable
      ? bufMax > 0
        ? Math.min(seekableEnd, Math.max(0, bufMax - 0.35))
        : seekableEnd
      : 0;

    if (probe?.transcoded) {
      if (hasSeekable && localTarget >= seekableStart && localTarget <= safeLocalMax && safeLocalMax > 0.2) {
        v.currentTime = localTarget;
        setCurrentTime(localTarget);
        return;
      }
      if (probe.seekSupported) {
        shouldAutoPlayOnLoadRef.current = !v.paused;
        setBuffering(true);
        setStreamOffsetSeconds(Math.floor(targetTotal));
        setCurrentTime(0);
        return;
      }
      showSeekNotice('This host only allows scrubbing within buffered playback.');
      return;
    }

    // Non-transcoded progressive/HLS stream
    if (probe?.rangeSupported || probe?.format === 'hls') {
      v.currentTime = targetTotal;
      setCurrentTime(targetTotal);
      return;
    }

    if (hasSeekable && targetTotal >= seekableStart && safeLocalMax > 0.2 && targetTotal <= safeLocalMax) {
      v.currentTime = targetTotal;
      setCurrentTime(targetTotal);
    } else {
      showSeekNotice('This host only allows scrubbing within buffered playback.');
    }
  };

  const seekBy = (delta: number) => {
    const v = videoRef.current;
    if (!v) return;
    const baseTime = scrubPreviewTime !== null ? scrubPreviewTime : streamOffsetSeconds + v.currentTime;
    commitSeek(baseTime + delta);
  };

  const getSeekTimeFromClientPos = (clientX: number, clientY: number): number => {
    const track = scrubTrackRef.current;
    if (!track || !effectiveDuration) return displayTime;
    const rect = track.getBoundingClientRect();
    const ratio = landscapeRotated
      ? Math.max(0, Math.min(1, (clientY - rect.top) / (rect.height || 1)))
      : Math.max(0, Math.min(1, (clientX - rect.left) / (rect.width || 1)));
    return ratio * effectiveDuration;
  };

  const lockLandscapeOrientation = () => {
    try {
      (screen.orientation as { lock?: (o: string) => Promise<void> })
        ?.lock?.('landscape')
        .catch(() => {});
    } catch {}
  };

  const toggleFullscreen = () => {
    const el = isPdf ? pdfContainerRef.current : containerRef.current;
    if (isFullscreen) {
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      }
      setSimulatedFullscreen(false);
      try {
        (screen.orientation as { unlock?: () => void })?.unlock?.();
      } catch {}
      return;
    }

    if (el?.requestFullscreen) {
      el.requestFullscreen()
        .then(() => {
          lockLandscapeOrientation();
        })
        .catch(() => {
          setSimulatedFullscreen(true);
          lockLandscapeOrientation();
        });
    } else {
      setSimulatedFullscreen(true);
      lockLandscapeOrientation();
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

  const isEmbed = probe?.format === 'embed' && Boolean(probe.embedUrl);
  const isInitialStageLoading =
    !isPdf &&
    !isMusic &&
    !isEmbed &&
    !mediaError &&
    (probing || (!hasFirstFrame && Boolean(streamPlayUrl)));

  useEffect(() => {
    if (!isInitialStageLoading) return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setLoadingElapsedMs(Date.now() - startedAt);
    }, 250);
    return () => clearInterval(timer);
  }, [isInitialStageLoading, probeNonce, item.id, activeEpisode?.id]);

  const autoServerIndex = useMemo(() => {
    if (loadingElapsedMs < 3500) return 0;
    if (loadingElapsedMs < 8000) return 1;
    if (loadingElapsedMs < 13500) return 2;
    if (loadingElapsedMs < 20000) return 3;
    return 4 + Math.floor((loadingElapsedMs - 20000) / 7000);
  }, [loadingElapsedMs]);

  const activeServerIndex = (autoServerIndex + manualServerOffset) % STREAM_SERVERS.length;
  const activeServer = STREAM_SERVERS[activeServerIndex];

  const prevServerIndexRef = useRef<number>(0);
  useEffect(() => {
    if (!isInitialStageLoading) {
      prevServerIndexRef.current = activeServerIndex;
      setIsSwitchingServer(false);
      return;
    }
    if (activeServerIndex !== prevServerIndexRef.current) {
      prevServerIndexRef.current = activeServerIndex;
      setIsSwitchingServer(true);
      const t = setTimeout(() => setIsSwitchingServer(false), 1100);
      return () => clearTimeout(t);
    }
  }, [activeServerIndex, manualServerOffset, isInitialStageLoading]);

  const loadingProgressPct = useMemo(() => {
    const base = Math.round(10 + 84 * (1 - Math.exp(-loadingElapsedMs / 10500)));
    if (!probing && streamPlayUrl && !hasFirstFrame) {
      return Math.min(96, Math.max(84, base));
    }
    return Math.min(93, Math.max(10, base));
  }, [loadingElapsedMs, probing, streamPlayUrl, hasFirstFrame]);

  const handleManualServerSwitch = () => {
    setManualServerOffset((prev) => prev + 1);
    setIsSwitchingServer(true);
    if (!probing && streamPlayUrl && !hasFirstFrame) {
      forceRefreshOnProbeRef.current = true;
      setProbeNonce((n) => n + 1);
    }
  };

  const streamingStatusText = useMemo(() => {
    if (isInitialStageLoading) {
      return `${activeServer.name} · ${activeServer.label}`;
    }
    if (probing) return 'Checking stream';
    if (mediaError) return 'Unavailable';
    if (!probe || probe.status !== 'ready') return 'Connecting';
    if (probe.format === 'embed') return 'External Embed';
    if (probe.transcoded) {
      return probe.seekSupported ? 'MKV · Seekable Stream' : 'MKV · Live Stream';
    }
    const fmt = (probe.format || 'stream').toUpperCase();
    return probe.rangeSupported ? `${fmt} · Seekable` : `${fmt} · Direct Stream`;
  }, [isInitialStageLoading, activeServer, probing, mediaError, probe]);

  const progressPct = effectiveDuration > 0 ? Math.min(100, (displayTime / effectiveDuration) * 100) : 0;
  const bufferedPct =
    effectiveDuration > 0
      ? Math.min(100, ((streamOffsetSeconds + bufferedEnd) / effectiveDuration) * 100)
      : 0;

  return (
    <div className="space-y-5 select-none" onContextMenu={(e) => e.preventDefault()}>
      {/* Compact Header */}
      <div className="flex items-center justify-between gap-3">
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
            className="h-9 px-3.5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <span>Next Ep</span>
            <SkipForward className="w-3.5 h-3.5" strokeWidth={1.75} />
          </button>
        )}
      </div>

      {/* Player Surface */}
      {isPdf ? (
        <div
          ref={pdfContainerRef}
          className={
            simulatedFullscreen
              ? 'fixed inset-0 z-[9999] bg-black flex items-center justify-center overflow-hidden'
              : isNativeFullscreen
              ? 'w-full h-full bg-black flex items-center justify-center overflow-hidden'
              : 'border border-neutral-900 rounded-2xl overflow-hidden bg-black'
          }
        >
          <div
            className={
              landscapeRotated
                ? 'relative shrink-0 w-[100dvh] h-[100vw] rotate-90 origin-center flex flex-col bg-black'
                : isFullscreen
                ? 'w-full h-full flex flex-col bg-black'
                : 'w-full flex flex-col bg-black'
            }
          >
          <div className="flex items-center justify-between gap-2 px-3 py-2.5 border-b border-neutral-900 bg-black shrink-0">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => updatePdfPage(pdfPage - 1)}
                disabled={pdfPage <= 1}
                className="min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center text-white disabled:opacity-35 hover:bg-neutral-900"
                aria-label="Previous page"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="text-xs font-mono-tabular text-neutral-300 px-1.5 whitespace-nowrap">
                Page {pdfPage}
              </span>
              <button
                type="button"
                onClick={() => updatePdfPage(pdfPage + 1)}
                className="min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center text-white hover:bg-neutral-900"
                aria-label="Next page"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setPdfZoom((z) => Math.max(50, z - 25))}
                className="min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center text-white hover:bg-neutral-900"
                aria-label="Zoom out"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <span className="text-xs font-mono-tabular text-neutral-300 w-11 text-center">
                {pdfZoom}%
              </span>
              <button
                type="button"
                onClick={() => setPdfZoom((z) => Math.min(200, z + 25))}
                className="min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center text-white hover:bg-neutral-900"
                aria-label="Zoom in"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={toggleFullscreen}
                className="min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center text-white hover:bg-neutral-900"
                aria-label="Fullscreen PDF"
              >
                {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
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
              className={isFullscreen ? 'w-full flex-1 bg-neutral-950' : 'w-full h-[70vh] bg-neutral-950'}
            />
          ) : (
            <div className="h-[46vh] flex flex-col items-center justify-center p-6 text-center space-y-3">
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
              {restrictionError && onOpenPremium ? (
                <button
                  type="button"
                  onClick={onOpenPremium}
                  className="h-9 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                >
                  Open AIT Premium
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setProbeNonce((n) => n + 1)}
                  className="h-9 px-4 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 inline-flex items-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              )}
            </div>
          )}
          </div>
        </div>
      ) : isMusic ? (
        <div className="border border-neutral-900 rounded-2xl p-6 bg-black space-y-4">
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
              {restrictionError && onOpenPremium ? (
                <button
                  type="button"
                  onClick={onOpenPremium}
                  className="h-9 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                >
                  Open AIT Premium
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setProbeNonce((n) => n + 1)}
                  className="h-9 px-4 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900"
                >
                  Retry
                </button>
              )}
            </div>
          )}
        </div>
      ) : isEmbed && probe?.embedUrl ? (
        <div
          ref={containerRef}
          className={
            simulatedFullscreen
              ? 'fixed inset-0 z-[9999] bg-black flex items-center justify-center overflow-hidden'
              : isNativeFullscreen
              ? 'w-full h-full bg-black flex items-center justify-center overflow-hidden'
              : 'border border-neutral-900 rounded-2xl overflow-hidden bg-black'
          }
        >
          <div
            className={
              landscapeRotated
                ? 'relative shrink-0 w-[100dvh] h-[100vw] rotate-90 origin-center flex flex-col bg-black'
                : isFullscreen
                ? 'w-full h-full flex flex-col bg-black'
                : 'w-full flex flex-col bg-black'
            }
          >
            <div
              className={
                isFullscreen
                  ? 'relative flex-1 w-full bg-black'
                  : 'relative aspect-video w-full bg-black'
              }
            >
              <iframe
                src={probe.embedUrl}
                title={effectiveTitle}
                allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
                allowFullScreen
                onContextMenu={(e) => e.preventDefault()}
                className="w-full h-full border-0"
              />
            </div>
            <div className="flex items-center justify-between px-4 py-2.5 border-t border-neutral-900 bg-black shrink-0">
              <span className="text-xs text-neutral-500">External Embed Player</span>
              <button
                type="button"
                onClick={toggleFullscreen}
                className="h-8 px-3 rounded-lg text-xs text-neutral-300 hover:text-white hover:bg-neutral-900 inline-flex items-center gap-1.5"
              >
                {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
                <span>{isFullscreen ? 'Exit' : 'Fullscreen'}</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div
          ref={containerRef}
          onMouseMove={scheduleHideControls}
          className={
            simulatedFullscreen
              ? 'fixed inset-0 z-[9999] bg-black flex items-center justify-center overflow-hidden'
              : isNativeFullscreen
              ? 'relative w-full h-full bg-black flex items-center justify-center overflow-hidden'
              : 'relative rounded-2xl overflow-hidden bg-black border border-neutral-900'
          }
        >
          <div
            className={
              landscapeRotated
                ? 'relative shrink-0 w-[100dvh] h-[100vw] rotate-90 origin-center flex items-center justify-center bg-black'
                : isFullscreen
                ? 'relative w-full h-full flex items-center justify-center bg-black'
                : 'relative aspect-video w-full bg-black'
            }
          >
            {!probing && !mediaError && streamPlayUrl ? (
              <>
                <video
                  ref={videoRef}
                  playsInline
                  preload={probe?.transcoded ? 'auto' : 'metadata'}
                  controlsList="nodownload noplaybackrate noremoteplayback"
                  disablePictureInPicture
                  disableRemotePlayback
                  draggable={false}
                  onDragStart={(e) => e.preventDefault()}
                  onContextMenu={(e) => e.preventDefault()}
                  onClick={() => {
                    if (speedMenuOpen || qualityMenuOpen) {
                      setSpeedMenuOpen(false);
                      setQualityMenuOpen(false);
                      return;
                    }
                    if (!controlsVisible) {
                      scheduleHideControls();
                    } else {
                      togglePlay();
                    }
                  }}
                  onLoadedMetadata={handleLoadedMetadata}
                  onLoadedData={() => {
                    setBuffering(false);
                    setHasFirstFrame(true);
                  }}
                  onDurationChange={() => {
                    const v = videoRef.current;
                    if (v && Number.isFinite(v.duration) && v.duration > 0) {
                      setDuration(v.duration);
                    }
                  }}
                  onWaiting={() => setBuffering(true)}
                  onSeeking={() => setBuffering(true)}
                  onSeeked={() => setBuffering(false)}
                  onCanPlay={() => {
                    setBuffering(false);
                    setHasFirstFrame(true);
                    if (shouldAutoPlayOnLoadRef.current && videoRef.current) {
                      shouldAutoPlayOnLoadRef.current = false;
                      void videoRef.current.play().catch(() => {});
                    }
                  }}
                  onPlaying={() => {
                    setBuffering(false);
                    setHasFirstFrame(true);
                    setIsPlaying(true);
                    if (Date.now() - lastAutoRecoveryAtRef.current > 4000) {
                      hlsAutoRecoveryRef.current = 0;
                    }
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
                    if (hlsAutoRecoveryRef.current < 3 && probe?.format !== 'embed') {
                      hlsAutoRecoveryRef.current += 1;
                      lastAutoRecoveryAtRef.current = Date.now();
                      recoverySeekRef.current = streamOffsetSeconds + (videoRef.current?.currentTime || 0);
                      shouldAutoPlayOnLoadRef.current = isPlaying || !videoRef.current?.paused;
                      forceRefreshOnProbeRef.current = true;
                      setSeekNotice('Refreshing expired stream...');
                      setProbeNonce((n) => n + 1);
                      return;
                    }
                    const errCode = videoRef.current?.error?.code;
                    if (probe?.format === 'mkv' && errCode === 4) {
                      setMediaError(
                        'This MKV stream or audio track is not supported by your current browser. Try Chrome on desktop/Android or an MP4/HLS source.'
                      );
                    } else {
                      setMediaError(
                        'Stream playback failed. The external link may have expired or blocked browser streaming.'
                      );
                    }
                  }}
                  className="w-full h-full max-h-full max-w-full object-contain bg-black cursor-pointer"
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

                {/* Non-intrusive seek hint toast */}
                {seekNotice && (
                  <div className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 z-30 px-3 py-1.5 rounded-lg bg-black/85 border border-neutral-800 text-[11px] text-neutral-200 whitespace-nowrap max-w-[90%] truncate">
                    {seekNotice}
                  </div>
                )}

                {/* Buffering indicator (after initial stream has started) */}
                {buffering && hasFirstFrame && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/35">
                    <Loader2 className="w-8 h-8 text-white animate-spin" />
                  </div>
                )}

                {/* Center Cinema Transport (visible when paused or tapping) */}
                {hasFirstFrame && !buffering && (controlsVisible || !isPlaying) && (
                  <div
                    className={`pointer-events-none absolute inset-0 flex items-center justify-center gap-6 transition-opacity duration-200 ${
                      controlsVisible || !isPlaying ? 'opacity-100' : 'opacity-0'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        seekBy(-10);
                      }}
                      className="pointer-events-auto w-11 h-11 rounded-full bg-black/55 border border-white/15 text-white flex items-center justify-center hover:bg-black/80 transition-colors"
                      aria-label="Rewind 10 seconds"
                    >
                      <RotateCcw className="w-4 h-4" />
                    </button>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        togglePlay();
                      }}
                      className="pointer-events-auto w-14 h-14 rounded-full bg-black/65 border border-white/25 text-white flex items-center justify-center hover:bg-black/85 transition-colors"
                      aria-label={isPlaying ? 'Pause' : 'Play'}
                    >
                      {isPlaying ? (
                        <Pause className="w-5 h-5" fill="#ffffff" />
                      ) : (
                        <Play className="w-5 h-5 ml-0.5" fill="#ffffff" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        seekBy(10);
                      }}
                      className="pointer-events-auto w-11 h-11 rounded-full bg-black/55 border border-white/15 text-white flex items-center justify-center hover:bg-black/80 transition-colors"
                      aria-label="Forward 10 seconds"
                    >
                      <RotateCw className="w-4 h-4" />
                    </button>
                  </div>
                )}

                {/* Sleek Overlaid Bottom Control Bar (Single Line, Zero Native Sliders) */}
                <div
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={scheduleHideControls}
                  className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent pt-8 pb-2 px-3 sm:px-4 transition-opacity duration-200 ${
                    controlsVisible || !isPlaying || speedMenuOpen || qualityMenuOpen
                      ? 'opacity-100'
                      : 'opacity-0 pointer-events-none'
                  }`}
                >
                  {/* Custom Precision Progress Track */}
                  <div
                    ref={scrubTrackRef}
                    role="slider"
                    aria-label="Seek video"
                    aria-valuemin={0}
                    aria-valuemax={effectiveDuration || 0}
                    aria-valuenow={displayTime}
                    onPointerDown={(e) => {
                      e.preventDefault();
                      setIsScrubbing(true);
                      let latestTime = getSeekTimeFromClientPos(e.clientX, e.clientY);
                      setScrubPreviewTime(latestTime);
                      const onMove = (ev: PointerEvent) => {
                        latestTime = getSeekTimeFromClientPos(ev.clientX, ev.clientY);
                        setScrubPreviewTime(latestTime);
                      };
                      const onUp = () => {
                        setIsScrubbing(false);
                        setScrubPreviewTime(null);
                        commitSeek(latestTime);
                        window.removeEventListener('pointermove', onMove);
                        window.removeEventListener('pointerup', onUp);
                        window.removeEventListener('pointercancel', onUp);
                      };
                      window.addEventListener('pointermove', onMove);
                      window.addEventListener('pointerup', onUp);
                      window.addEventListener('pointercancel', onUp);
                    }}
                    className="group relative h-5 flex items-center cursor-pointer touch-none"
                  >
                    <div className="relative w-full h-1 group-hover:h-1.5 bg-white/20 rounded-full overflow-hidden transition-all">
                      <div
                        className="absolute inset-y-0 left-0 bg-white/30"
                        style={{ width: `${bufferedPct}%` }}
                      />
                      <div
                        className="absolute inset-y-0 left-0 bg-white"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                    <div
                      className="absolute w-3 h-3 -ml-1.5 rounded-full bg-white shadow transition-transform scale-90 group-hover:scale-110 pointer-events-none"
                      style={{ left: `${progressPct}%` }}
                    />
                  </div>

                  {/* Single Clean Control Row */}
                  <div className="flex items-center justify-between gap-2 h-9">
                    <div className="flex items-center gap-1 sm:gap-2 min-w-0">
                      <button
                        type="button"
                        onClick={togglePlay}
                        className="w-9 h-9 rounded-lg flex items-center justify-center text-white hover:bg-white/10 transition-colors shrink-0"
                        aria-label={isPlaying ? 'Pause' : 'Play'}
                      >
                        {isPlaying ? (
                          <Pause className="w-4 h-4" fill="#ffffff" />
                        ) : (
                          <Play className="w-4 h-4" fill="#ffffff" />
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
                        className="w-9 h-9 rounded-lg flex items-center justify-center text-white hover:bg-white/10 transition-colors shrink-0"
                        aria-label={muted ? 'Unmute' : 'Mute'}
                      >
                        {muted || volume === 0 ? (
                          <VolumeX className="w-4 h-4" />
                        ) : (
                          <Volume2 className="w-4 h-4" />
                        )}
                      </button>

                      {/* Clean inline volume track on sm+ only (keeps mobile uncluttered) */}
                      <div
                        role="slider"
                        aria-label="Volume"
                        aria-valuemin={0}
                        aria-valuemax={1}
                        aria-valuenow={muted ? 0 : volume}
                        onPointerDown={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect();
                          const updateVol = (clientX: number, clientY: number) => {
                            const vol = landscapeRotated
                              ? Math.max(0, Math.min(1, (clientY - rect.top) / (rect.height || 1)))
                              : Math.max(0, Math.min(1, (clientX - rect.left) / (rect.width || 1)));
                            setVolume(vol);
                            setMuted(vol === 0);
                            if (videoRef.current) {
                              videoRef.current.volume = vol;
                              videoRef.current.muted = vol === 0;
                            }
                          };
                          updateVol(e.clientX, e.clientY);
                          const onMove = (ev: PointerEvent) => updateVol(ev.clientX, ev.clientY);
                          const onUp = () => {
                            window.removeEventListener('pointermove', onMove);
                            window.removeEventListener('pointerup', onUp);
                          };
                          window.addEventListener('pointermove', onMove);
                          window.addEventListener('pointerup', onUp);
                        }}
                        className="hidden sm:flex items-center w-16 h-6 cursor-pointer touch-none"
                      >
                        <div className="w-full h-1 bg-white/25 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-white"
                            style={{ width: `${(muted ? 0 : volume) * 100}%` }}
                          />
                        </div>
                      </div>

                      <span className="text-[11px] font-mono-tabular text-neutral-300 whitespace-nowrap pl-1">
                        {formatDuration(displayTime) || '0:00'}
                        <span className="text-neutral-500 mx-1">/</span>
                        {formatDuration(effectiveDuration) || '0:00'}
                      </span>
                    </div>

                    <div className="flex items-center gap-1 shrink-0 relative">
                      {probe?.format === 'hls' && qualityLevels.length > 0 && (
                        <div className="relative">
                          <button
                            type="button"
                            onClick={() => {
                              setQualityMenuOpen((o) => !o);
                              setSpeedMenuOpen(false);
                            }}
                            className="h-8 px-2.5 rounded-lg text-xs font-mono-tabular text-neutral-200 hover:text-white hover:bg-white/10 transition-colors whitespace-nowrap"
                            aria-label="Video quality"
                          >
                            {selectedQuality === -1
                              ? activeAutoHeight
                                ? `Auto (${activeAutoHeight}p)`
                                : 'Auto'
                              : qualityLevels.find((q) => q.index === selectedQuality)?.label || 'Quality'}
                          </button>

                          {qualityMenuOpen && (
                            <div className="absolute right-0 bottom-10 z-30 bg-black border border-neutral-800 rounded-xl py-1 shadow-xl min-w-[116px]">
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedQuality(-1);
                                  if (hlsRef.current) hlsRef.current.currentLevel = -1;
                                  setQualityMenuOpen(false);
                                }}
                                className={`w-full px-3 py-1.5 text-left text-xs font-mono-tabular transition-colors ${
                                  selectedQuality === -1
                                    ? 'bg-white text-black font-medium'
                                    : 'text-neutral-300 hover:bg-neutral-900 hover:text-white'
                                }`}
                              >
                                Auto{activeAutoHeight ? ` (${activeAutoHeight}p)` : ''}
                              </button>
                              {qualityLevels.map((lvl) => (
                                <button
                                  key={lvl.index}
                                  type="button"
                                  onClick={() => {
                                    setSelectedQuality(lvl.index);
                                    if (hlsRef.current) hlsRef.current.currentLevel = lvl.index;
                                    setQualityMenuOpen(false);
                                  }}
                                  className={`w-full px-3 py-1.5 text-left text-xs font-mono-tabular transition-colors ${
                                    selectedQuality === lvl.index
                                      ? 'bg-white text-black font-medium'
                                      : 'text-neutral-300 hover:bg-neutral-900 hover:text-white'
                                  }`}
                                >
                                  {lvl.label}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setSpeedMenuOpen((o) => !o);
                          setQualityMenuOpen(false);
                        }}
                        className="h-8 px-2.5 rounded-lg text-xs font-mono-tabular text-neutral-200 hover:text-white hover:bg-white/10 transition-colors whitespace-nowrap"
                        aria-label="Playback speed"
                      >
                        {playbackRate}x
                      </button>

                      {speedMenuOpen && (
                        <div className="absolute right-0 bottom-10 z-30 bg-black border border-neutral-800 rounded-xl py-1 shadow-xl min-w-[78px]">
                          {SPEED_VALUES.map((val) => (
                            <button
                              key={val}
                              type="button"
                              onClick={() => {
                                setPlaybackRate(val);
                                if (videoRef.current) videoRef.current.playbackRate = val;
                                setSpeedMenuOpen(false);
                              }}
                              className={`w-full px-3 py-1.5 text-left text-xs font-mono-tabular transition-colors ${
                                playbackRate === val
                                  ? 'bg-white text-black font-medium'
                                  : 'text-neutral-300 hover:bg-neutral-900 hover:text-white'
                              }`}
                            >
                              {val}x
                            </button>
                          ))}
                        </div>
                      )}

                      {subtitleProxyUrl && (
                        <button
                          type="button"
                          onClick={() => setSubtitlesOn((s) => !s)}
                          className={`h-8 px-2 rounded-lg text-xs inline-flex items-center gap-1 transition-colors ${
                            subtitlesOn
                              ? 'bg-white text-black font-medium'
                              : 'text-neutral-300 hover:text-white hover:bg-white/10'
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
                        className="w-9 h-9 rounded-lg flex items-center justify-center text-white hover:bg-white/10 transition-colors shrink-0"
                        aria-label="Fullscreen"
                      >
                        {isFullscreen ? (
                          <Minimize2 className="w-4 h-4" />
                        ) : (
                          <Maximize2 className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              </>
            ) : !probing ? (
              /* Clean Minimal Error State inside 16:9 Stage (zero dangling dead sliders below) */
              <div className="w-full h-full flex flex-col items-center justify-center p-5 text-center bg-black space-y-3">
                {restrictionError ? (
                  <div className="w-10 h-10 rounded-full bg-neutral-950 border border-neutral-800 flex items-center justify-center text-white">
                    <Lock className="w-4 h-4" />
                  </div>
                ) : (
                  <AlertCircle className="w-6 h-6 text-neutral-500" strokeWidth={1.5} />
                )}
                <p className="text-xs sm:text-sm text-neutral-300 max-w-md leading-relaxed">
                  {mediaError || 'No streamable source available.'}
                </p>
                {restrictionError && onOpenPremium ? (
                  <button
                    type="button"
                    onClick={onOpenPremium}
                    className="h-9 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                  >
                    {restrictionError.tierName
                      ? `Unlock ${restrictionError.tierName}`
                      : 'Open AIT Premium'}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setProbeNonce((n) => n + 1)}
                    className="h-9 px-4 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 transition-colors inline-flex items-center gap-1.5"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Retry</span>
                  </button>
                )}
              </div>
            ) : null}

            {/* Staged Loading Screen & Automatic Server Switcher Overlay */}
            {isInitialStageLoading && (
              <div className="absolute inset-0 z-20 bg-black flex flex-col items-center justify-center px-6 text-center overflow-hidden">
                {item.thumbnailUrl && (
                  <img
                    src={item.thumbnailUrl}
                    alt=""
                    aria-hidden="true"
                    className="absolute inset-0 w-full h-full object-cover opacity-15 blur-xl scale-110 pointer-events-none"
                  />
                )}
                <div className="relative z-10 w-full max-w-sm space-y-5">
                  <div className="flex flex-col items-center gap-3">
                    <div className="w-12 h-12 rounded-full border border-neutral-700 bg-black/80 flex items-center justify-center">
                      <Loader2 className="w-5 h-5 text-white animate-spin" />
                    </div>
                    <div className="space-y-1">
                      <p className="text-sm font-medium text-white">
                        {isSwitchingServer
                          ? `Auto-switching to ${activeServer.name}...`
                          : !probing && streamPlayUrl
                          ? `Buffering HD playback on ${activeServer.name}...`
                          : activeServer.status}
                      </p>
                      <p className="text-xs text-neutral-400">
                        {activeServer.name} · {activeServer.label}
                      </p>
                    </div>
                  </div>

                  {/* Smooth Progress Bar */}
                  <div className="space-y-2">
                    <div className="w-full h-1.5 bg-neutral-900 rounded-full overflow-hidden border border-neutral-800">
                      <div
                        className="h-full bg-white rounded-full transition-all duration-500 ease-out"
                        style={{ width: `${loadingProgressPct}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px] font-mono-tabular text-neutral-500">
                      <span>{activeServer.name}</span>
                      <span>{loadingProgressPct}%</span>
                    </div>
                  </div>

                  {/* Automatic Server Switch Nodes */}
                  <div className="grid grid-cols-5 gap-1.5">
                    {STREAM_SERVERS.map((srv, idx) => {
                      const isActive = idx === activeServerIndex;
                      const isTried = idx < activeServerIndex;
                      return (
                        <button
                          key={srv.id}
                          type="button"
                          onClick={() => {
                            setManualServerOffset(
                              (idx - autoServerIndex + STREAM_SERVERS.length * 10) %
                                STREAM_SERVERS.length
                            );
                            setIsSwitchingServer(true);
                            if (!probing && streamPlayUrl && !hasFirstFrame) {
                              forceRefreshOnProbeRef.current = true;
                              setProbeNonce((n) => n + 1);
                            }
                          }}
                          className={`h-8 rounded-lg border text-[11px] font-mono-tabular transition-colors flex items-center justify-center gap-1 ${
                            isActive
                              ? 'bg-white text-black border-white font-medium'
                              : isTried
                              ? 'bg-neutral-950 text-neutral-500 border-neutral-800'
                              : 'bg-black/70 text-neutral-300 border-neutral-800 hover:border-neutral-600'
                          }`}
                        >
                          <span>S{srv.id}</span>
                        </button>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    onClick={handleManualServerSwitch}
                    className="h-8 px-3.5 rounded-lg border border-neutral-800 bg-black/70 text-xs text-neutral-300 hover:text-white hover:border-neutral-600 transition-colors inline-flex items-center gap-1.5"
                  >
                    <Server className="w-3.5 h-3.5" />
                    <span>Switch Server</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Clean Unboxed Title Details below player */}
      {!isPdf && (
        <div className="pt-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500">
            <span>{categoryLabel(item.category)}</span>
            {item.releaseYear ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono-tabular">{item.releaseYear}</span>
              </>
            ) : null}
            {item.authorOrCreator ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{item.authorOrCreator}</span>
              </>
            ) : null}
            {item.genres?.length > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>{item.genres.slice(0, 3).join(', ')}</span>
              </>
            )}
          </div>
          {item.description && (
            <p className="text-xs sm:text-sm text-neutral-400 leading-relaxed max-w-3xl">
              {item.description}
            </p>
          )}
        </div>
      )}

      {/* Episode Switcher inside player */}
      {episodes.length > 0 && (
        <div className="border border-neutral-900 rounded-2xl overflow-hidden bg-black">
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
