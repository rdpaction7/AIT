import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Languages,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipForward,
  Subtitles,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { fetchEpisodes } from '../services/firestoreService';
import { fetchSeasonEpisodesPublic } from '../services/omdbService';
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
  isSignedIn?: boolean;
  authReady?: boolean;
  userUid?: string;
  onSignIn?: () => void;
}

const SPEED_VALUES = [0.5, 0.75, 1, 1.25, 1.5, 2];

const DEFAULT_PLAYBACK_WORKER = (
  (typeof window !== 'undefined' &&
    ((window as unknown as { LUFFI_PLAYBACK_WORKER_URL?: string }).LUFFI_PLAYBACK_WORKER_URL || '')) ||
  import.meta.env.VITE_PLAYBACK_WORKER_URL ||
  import.meta.env.VITE_CF_M3U8_WORKER_URL ||
  'https://orange-pond-d48f.tanishqlalwani202.workers.dev'
).replace(/\/+$/, '');
const DEFAULT_PAUSE_TIMEOUT_MS = 30 * 60 * 1000;

function parseTmdbEpisodeId(epId?: string): { season: number; episode: number } | null {
  if (!epId) return null;
  const m = epId.match(/^tmdb:(\d+):(\d+)$/i);
  if (!m) return null;
  return {
    season: Math.max(1, Number(m[1]) || 1),
    episode: Math.max(1, Number(m[2]) || 1),
  };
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
  onOpenPremium,
  isSignedIn = true,
  authReady = true,
  userUid = '',
  onSignIn,
}) => {
  const [episodes, setEpisodes] = useState<EpisodeItem[]>([]);
  const [hasFirestoreEpisodes, setHasFirestoreEpisodes] = useState(false);
  const [tmdbSeasons, setTmdbSeasons] = useState<
    Array<{ seasonNumber: number; name: string; episodeCount: number }>
  >([]);
  const [selectedSeason, setSelectedSeason] = useState<number>(() => {
    const parsed = parseTmdbEpisodeId(initialEpisodeId);
    return parsed ? parsed.season : 1;
  });
  const [activeEpisodeId, setActiveEpisodeId] = useState<string>(initialEpisodeId || '');
  const [animeDub, setAnimeDub] = useState<'sub' | 'dub'>('sub');
  const [probe, setProbe] = useState<StreamProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeNonce, setProbeNonce] = useState(0);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [sessionExpiredError, setSessionExpiredError] = useState(false);
  const [restrictionError, setRestrictionError] = useState<{
    code: 'PREMIUM_REQUIRED' | 'DAILY_LIMIT_EXCEEDED';
    message: string;
    tierName?: string;
  } | null>(null);
  const [buffering, setBuffering] = useState(false);
  const [hasFirstFrame, setHasFirstFrame] = useState(false);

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
  const [langMenuOpen, setLangMenuOpen] = useState(false);
  const [selectedLanguage, setSelectedLanguage] = useState<string>('English');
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

  // Playback security, 30m pause expiry & recovery state
  const sessionIdRef = useRef<string>('');
  const activePlaybackBaseRef = useRef<string>('');
  const pausedAtRef = useRef<number | null>(null);
  const pauseTimeoutMsRef = useRef<number>(DEFAULT_PAUSE_TIMEOUT_MS);
  const sessionExpiredRef = useRef<boolean>(false);
  const disableSessionHeartbeatRef = useRef<boolean>(false);
  const heartbeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
  const userExplicitLanguageRef = useRef<boolean>(false);

  const isTmdbEpisodic =
    (item.category === 'tv_show' || item.category === 'anime') &&
    Boolean(item.tmdbId || item.anilistId || item.malId) &&
    item.tmdbMediaType !== 'movie';

  const clearSecurityTimers = useCallback(() => {
    if (heartbeatIntervalRef.current) {
      clearInterval(heartbeatIntervalRef.current);
      heartbeatIntervalRef.current = null;
    }
    if (pauseTimerRef.current) {
      clearTimeout(pauseTimerRef.current);
      pauseTimerRef.current = null;
    }
  }, []);

  const revokePlayerSession = useCallback((sidToRevoke: string, useBeacon = false) => {
    if (!sidToRevoke) return;
    if (sessionIdRef.current === sidToRevoke) {
      sessionIdRef.current = '';
    }
    if (disableSessionHeartbeatRef.current) return;
    const targetRevokeUrl = activePlaybackBaseRef.current
      ? `${activePlaybackBaseRef.current}/api/player/revoke`
      : '/api/player/revoke';
    if (useBeacon && typeof navigator !== 'undefined' && navigator.sendBeacon) {
      try {
        navigator.sendBeacon(
          targetRevokeUrl,
          new Blob([JSON.stringify({ sid: sidToRevoke })], { type: 'text/plain' })
        );
        return;
      } catch {}
    }
    void fetch(targetRevokeUrl, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: sidToRevoke }),
    }).catch(() => {});
  }, []);

  const handleSessionExpired = useCallback(
    (msg: string) => {
      sessionExpiredRef.current = true;
      setSessionExpiredError(true);
      clearSecurityTimers();

      const sid = sessionIdRef.current;
      if (sid) revokePlayerSession(sid, false);

      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      const v = videoRef.current;
      if (v) {
        v.pause();
        v.removeAttribute('src');
        v.load();
      }
      setIsPlaying(false);
      setBuffering(false);
      setProbe(null);
      setMediaError(msg);
    },
    [clearSecurityTimers, revokePlayerSession]
  );

  useEffect(() => {
    const nextEp = initialEpisodeId || '';
    setActiveEpisodeId(nextEp);
    const parsed = parseTmdbEpisodeId(nextEp);
    if (parsed) setSelectedSeason(parsed.season);
  }, [initialEpisodeId]);

  useEffect(() => {
    setHasFirestoreEpisodes(false);
    setTmdbSeasons([]);
  }, [item.id]);

  // Fetch Firestore episodes or fallback to public TMDB seasons/episodes API
  useEffect(() => {
    let active = true;
    fetchEpisodes(item.id)
      .then(async (list) => {
        if (!active) return;
        if (list.length > 0) {
          setHasFirestoreEpisodes(true);
          setEpisodes(list);
          setTmdbSeasons([]);
          if (!activeEpisodeId) {
            setActiveEpisodeId(list[0].id);
          }
          return;
        }
        setHasFirestoreEpisodes(false);
        if (isTmdbEpisodic && (item.tmdbId || item.anilistId || item.malId)) {
          try {
            const seasonData = await fetchSeasonEpisodesPublic({
              tmdbId: item.tmdbId || 0,
              category: item.category,
              mediaType: item.tmdbMediaType === 'movie' ? 'movie' : 'tv',
              season: selectedSeason,
              imdbId: item.imdbId,
              anilistId: item.anilistId,
              malId: item.malId,
              title: item.title,
            });
            if (!active) return;
            setTmdbSeasons(seasonData.seasons || []);
            const mapped: EpisodeItem[] = (seasonData.episodes || []).map((ep) => ({
              id: `tmdb:${ep.seasonNumber}:${ep.episodeNumber}`,
              title: ep.title,
              episodeNumber: ep.episodeNumber,
              seasonNumber: ep.seasonNumber,
              description: ep.description || '',
              sourceType: 'direct',
              streamRef: '',
              hasSubtitle: true,
              durationSeconds: ep.durationSeconds,
            }));
            setEpisodes(mapped);
            if (!activeEpisodeId && mapped.length > 0) {
              setActiveEpisodeId(mapped[0].id);
            }
          } catch {
            if (active) setEpisodes([]);
          }
        } else {
          setEpisodes([]);
        }
      })
      .catch(() => {
        if (active) setEpisodes([]);
      });
    return () => {
      active = false;
    };
  }, [item.id, item.category, item.tmdbId, item.tmdbMediaType, item.imdbId, item.anilistId, item.malId, item.title, isTmdbEpisodic, selectedSeason]);

  // Tab-close / pagehide / beforeunload revocation
  useEffect(() => {
    const onPageHide = () => {
      if (sessionIdRef.current) {
        revokePlayerSession(sessionIdRef.current, true);
      }
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      clearSecurityTimers();
      if (sessionIdRef.current) {
        revokePlayerSession(sessionIdRef.current, true);
      }
    };
  }, [clearSecurityTimers, revokePlayerSession]);

  useEffect(() => {
    const syncViewport = () => {
      setIsPortraitViewport(window.innerHeight > window.innerWidth);
    };
    const onFsChange = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      const active = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
      setIsNativeFullscreen(active);
      syncViewport();
      if (active) {
        setControlsVisible(true);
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
    document.addEventListener('webkitfullscreenchange', onFsChange);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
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

  const parsedTmdbEp = useMemo(
    () => parseTmdbEpisodeId(activeEpisodeId),
    [activeEpisodeId]
  );

  const resolvedSeason =
    activeEpisode?.seasonNumber || parsedTmdbEp?.season || (isTmdbEpisodic ? selectedSeason : 1);
  const resolvedEpisode =
    activeEpisode?.episodeNumber || parsedTmdbEp?.episode || 1;

  const nextEpisode = useMemo(() => {
    if (!activeEpisode || episodes.length === 0) return null;
    const idx = episodes.findIndex((e) => e.id === activeEpisode.id);
    return idx >= 0 && idx < episodes.length - 1 ? episodes[idx + 1] : null;
  }, [episodes, activeEpisode]);

  const effectiveSourceType =
    (activeEpisode && hasFirestoreEpisodes ? activeEpisode.sourceType : undefined) ||
    item.sourceType;
  const effectiveStreamRef =
    (activeEpisode && hasFirestoreEpisodes ? activeEpisode.streamRef : undefined) ||
    item.streamRef;
  const effectiveHasSubtitle = Boolean(
    probe?.hasSubtitle ||
      probe?.subtitleUrl ||
      (activeEpisode ? activeEpisode.hasSubtitle : item.hasSubtitle)
  );
  const effectiveTitle = activeEpisode
    ? `${item.title} — S${activeEpisode.seasonNumber}·E${activeEpisode.episodeNumber}: ${activeEpisode.title}`
    : isTmdbEpisodic && parsedTmdbEp
    ? `${item.title} — S${parsedTmdbEp.season}·E${parsedTmdbEp.episode}`
    : item.title;

  const isPdf = item.category === 'pdf' || effectiveSourceType === 'pdf';
  const isMusic = item.category === 'music';
  const isJellyfin = Boolean(item.isJellyfin && item.jellyfinStreamUrl);

  const [streamOffsetSeconds, setStreamOffsetSeconds] = useState(0);
  const [inlinePlaylistBlobUrl, setInlinePlaylistBlobUrl] = useState('');
  const [inlineSubtitleBlobUrl, setInlineSubtitleBlobUrl] = useState('');

  useEffect(() => {
    if (!probe || probe.status !== 'ready' || !probe.inlinePlaylist || !Hls.isSupported()) {
      setInlinePlaylistBlobUrl('');
      return;
    }
    const blob = new Blob([probe.inlinePlaylist], { type: 'application/vnd.apple.mpegurl' });
    const objUrl = URL.createObjectURL(blob);
    setInlinePlaylistBlobUrl(objUrl);
    return () => {
      URL.revokeObjectURL(objUrl);
    };
  }, [probe]);

  useEffect(() => {
    if (!probe || probe.status !== 'ready' || !probe.inlineSubtitleVtt) {
      setInlineSubtitleBlobUrl('');
      return;
    }
    const blob = new Blob([probe.inlineSubtitleVtt], { type: 'text/vtt;charset=utf-8' });
    const objUrl = URL.createObjectURL(blob);
    setInlineSubtitleBlobUrl(objUrl);
    return () => {
      URL.revokeObjectURL(objUrl);
    };
  }, [probe]);

  const streamPlayUrl = useMemo(() => {
    if (isJellyfin) return item.jellyfinStreamUrl || '';
    if (!probe || probe.status !== 'ready') return '';
    if (probe.inlinePlaylist && Hls.isSupported()) {
      return inlinePlaylistBlobUrl;
    }
    return probe.streamUrl || '';
  }, [isJellyfin, item.jellyfinStreamUrl, probe, inlinePlaylistBlobUrl]);

  const subtitleProxyUrl = useMemo(() => {
    if (!effectiveHasSubtitle || !probe || probe.status !== 'ready') return '';
    if (probe.inlineSubtitleVtt) {
      return inlineSubtitleBlobUrl;
    }
    return probe.subtitleUrl || '';
  }, [effectiveHasSubtitle, probe, inlineSubtitleBlobUrl]);

  // Low-frequency heartbeat only for server-proxied segments; skipped for direct-browser 1-request streams
  useEffect(() => {
    if (
      isJellyfin ||
      isPdf ||
      isMusic ||
      probe?.format === 'embed' ||
      probe?.disableSessionHeartbeat
    ) {
      return;
    }

    if (isPlaying && sessionIdRef.current && !sessionExpiredRef.current) {
      if (
        pausedAtRef.current !== null &&
        Date.now() - pausedAtRef.current >= pauseTimeoutMsRef.current
      ) {
        handleSessionExpired(
          'Playback session expired after 30 minutes paused. Reload stream to continue.'
        );
        return;
      }

      pausedAtRef.current = null;
      if (pauseTimerRef.current) {
        clearTimeout(pauseTimerRef.current);
        pauseTimerRef.current = null;
      }

      const sendHeartbeat = async () => {
        const sid = sessionIdRef.current;
        if (!sid || sessionExpiredRef.current) return;
        try {
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (auth.currentUser) {
            try {
              const t = await auth.currentUser.getIdToken();
              if (t) headers.Authorization = `Bearer ${t}`;
            } catch {}
          }
          const targetHeartbeatUrl = activePlaybackBaseRef.current
            ? `${activePlaybackBaseRef.current}/api/player/heartbeat`
            : '/api/player/heartbeat';
          const res = await fetch(targetHeartbeatUrl, {
            method: 'POST',
            credentials: 'include',
            headers,
            body: JSON.stringify({ sid }),
          });
          if (res.status === 401) {
            setAuthRequired(true);
            handleSessionExpired('Sign in required to continue streaming.');
            return;
          }
          if (res.status === 410 || res.status === 403) {
            handleSessionExpired(
              'Playback session expired while paused. Reload stream to continue.'
            );
          }
        } catch {}
      };

      heartbeatIntervalRef.current = setInterval(() => {
        void sendHeartbeat();
      }, 15 * 60 * 1000);
    } else {
      if (heartbeatIntervalRef.current) {
        clearInterval(heartbeatIntervalRef.current);
        heartbeatIntervalRef.current = null;
      }
      if (sessionIdRef.current && !sessionExpiredRef.current && !probing) {
        if (pausedAtRef.current === null) {
          pausedAtRef.current = Date.now();
        }
        const elapsed = Date.now() - pausedAtRef.current;
        const remaining = Math.max(0, pauseTimeoutMsRef.current - elapsed);
        if (pauseTimerRef.current) clearTimeout(pauseTimerRef.current);
        pauseTimerRef.current = setTimeout(() => {
          handleSessionExpired(
            'Paused for 30 minutes — secure playback URL expired. Click Reload Stream to continue.'
          );
        }, remaining);
      }
    }

    return () => {
      if (heartbeatIntervalRef.current) {
        clearInterval(heartbeatIntervalRef.current);
        heartbeatIntervalRef.current = null;
      }
    };
  }, [isPlaying, isJellyfin, isPdf, isMusic, probe?.format, probing, handleSessionExpired]);

  // Mint opaque session-locked playback lease from /api/player/session (ONLY when signed in)
  useEffect(() => {
    setMediaError(null);
    setAuthRequired(false);
    setSessionExpiredError(false);
    setRestrictionError(null);
    setProbe(null);
    setBuffering(false);
    setHasFirstFrame(false);
    setIsPlaying(false);
    sessionExpiredRef.current = false;
    pausedAtRef.current = null;
    clearSecurityTimers();
    if (sessionIdRef.current) {
      revokePlayerSession(sessionIdRef.current, false);
    }
    disableSessionHeartbeatRef.current = false;
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.removeAttribute('src');
      videoRef.current.load();
    }

    hlsRecoveryInFlightRef.current = false;
    setStreamOffsetSeconds(0);
    setCurrentTime(0);
    setBufferedEnd(0);
    setDuration(0);
    setQualityLevels([]);
    setSelectedQuality(-1);
    setActiveAutoHeight(null);
    setQualityMenuOpen(false);
    setLangMenuOpen(false);
    userExplicitLanguageRef.current = false;
    initialResumeDoneRef.current = false;

    if (!authReady) {
      setProbing(true);
      return;
    }

    if (!isSignedIn || !userUid || !auth.currentUser) {
      setAuthRequired(true);
      setProbing(false);
      setMediaError('Sign in required to load and play this stream.');
      return;
    }

    if (isJellyfin) {
      setProbing(false);
      setProbe({
        status: 'ready',
        format: isMusic ? 'audio' : 'mp4',
        rangeSupported: true,
      });
      return;
    }

    let cancelled = false;
    setProbing(true);

    const requestSession = async (attempt = 0): Promise<void> => {
      let token = '';
      if (auth.currentUser) {
        try {
          token = await auth.currentUser.getIdToken();
        } catch {
          token = '';
        }
      }
      if (cancelled) return;
      if (!token) {
        setAuthRequired(true);
        setMediaError('Sign in required to load and play this stream.');
        return;
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      };

      const payload = {
        mediaId: item.id,
        category: item.category,
        title: item.title,
        imdbId: item.imdbId ?? null,
        tmdbId: item.tmdbId ?? null,
        tmdbMediaType:
          item.tmdbMediaType ||
          (item.category === 'tv_show' ? 'tv' : item.category === 'movie' ? 'movie' : ''),
        anilistId: item.anilistId ?? null,
        malId: item.malId ?? null,
        season: resolvedSeason,
        episode: resolvedEpisode,
        dub: animeDub,
        language: selectedLanguage,
        episodeId: activeEpisodeId || undefined,
        streamRef: effectiveStreamRef || undefined,
        forceRefresh: forceRefreshOnProbeRef.current,
      };
      forceRefreshOnProbeRef.current = false;

      let res: Response;
      let usedWorkerBase = '';
      try {
        res = await fetch('/api/player/session', {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify(payload),
        });
      } catch (networkErr) {
        if (!cancelled && DEFAULT_PLAYBACK_WORKER) {
          try {
            usedWorkerBase = DEFAULT_PLAYBACK_WORKER;
            res = await fetch(`${DEFAULT_PLAYBACK_WORKER}/api/player/session`, {
              method: 'POST',
              headers,
              body: JSON.stringify(payload),
            });
          } catch {
            if (attempt < 2 && !cancelled) {
              await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
              return requestSession(attempt + 1);
            }
            throw networkErr;
          }
        } else {
          if (attempt < 2 && !cancelled) {
            await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
            return requestSession(attempt + 1);
          }
          throw networkErr;
        }
      }

      if (cancelled) return;

      // Handle 405 Method Not Allowed (static asset host like Cloudflare Pages)
      if (res.status === 405 && DEFAULT_PLAYBACK_WORKER) {
        try {
          usedWorkerBase = DEFAULT_PLAYBACK_WORKER;
          res = await fetch(`${DEFAULT_PLAYBACK_WORKER}/api/player/session`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
          });
        } catch {}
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
        if ((res.status === 429 || res.status >= 502) && attempt < 2 && !cancelled) {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          return requestSession(attempt + 1);
        }
        const msg =
          res.status === 404
            ? 'This title is currently not available for streaming (unreleased or awaiting upstream source). Please try another title.'
            : `Streaming session returned an unexpected response (HTTP ${res.status}).`;
        setProbe({ status: 'error', error: msg });
        setMediaError(msg);
        return;
      }

      if (res.status === 401 || (data as { errorCode?: string })?.errorCode === 'AUTH_REQUIRED') {
        setAuthRequired(true);
        setMediaError(data.error || 'Sign in required to load and play this stream.');
        setProbe({ status: 'error', error: data.error || 'Sign in required.' });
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

      if (!res.ok || data.status !== 'ready') {
        if (data.sessionId) revokePlayerSession(data.sessionId, false);
        setProbe(data);
        const msg =
          res.status === 404 || (data as { errorCode?: string })?.errorCode === 'SOURCE_UNAVAILABLE'
            ? data.error || 'This title is currently not available for streaming (unreleased or awaiting upstream source). Please try another title.'
            : data.message || data.error || 'No playable stream is currently available.';
        setMediaError(msg);
        return;
      }

      sessionIdRef.current = data.sessionId || '';
      disableSessionHeartbeatRef.current = Boolean(data.disableSessionHeartbeat);
      activePlaybackBaseRef.current = usedWorkerBase;
      if (usedWorkerBase) {
        if (data.streamUrl && data.streamUrl.startsWith('/')) {
          data.streamUrl = `${usedWorkerBase}${data.streamUrl}`;
        }
        if (data.subtitleUrl && data.subtitleUrl.startsWith('/')) {
          data.subtitleUrl = `${usedWorkerBase}${data.subtitleUrl}`;
        }
      }
      pauseTimeoutMsRef.current = (data.pauseTimeoutSeconds || 1800) * 1000;
      pausedAtRef.current = null;
      if (data.language && !userExplicitLanguageRef.current && data.language !== selectedLanguage) {
        setSelectedLanguage(data.language);
      }
      setProbe(data);
    };

    requestSession(0)
      .catch(() => {
        if (!cancelled) {
          setProbe({ status: 'error', error: 'Unable to establish secure playback session.' });
          setMediaError('Unable to reach streaming server. Check connection and retry.');
        }
      })
      .finally(() => {
        if (!cancelled) setProbing(false);
      });

    return () => {
      cancelled = true;
      if (sessionIdRef.current) {
        revokePlayerSession(sessionIdRef.current, false);
      }
    };
  }, [
    item.id,
    item.category,
    item.tmdbId,
    item.tmdbMediaType,
    item.anilistId,
    item.malId,
    item.title,
    effectiveStreamRef,
    resolvedSeason,
    resolvedEpisode,
    animeDub,
    selectedLanguage,
    activeEpisodeId,
    isJellyfin,
    isMusic,
    probeNonce,
    isSignedIn,
    authReady,
    userUid,
    clearSecurityTimers,
    revokePlayerSession,
  ]);

  // Hand off music tracks to persistent background audio player
  useEffect(() => {
    if (isMusic && (effectiveStreamRef || isJellyfin || probe?.streamUrl) && probe?.status === 'ready') {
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
  }, [isMusic, probe?.status, probe?.streamUrl, effectiveStreamRef, activeEpisode?.id]);

  // Initialize HLS.js or progressive HTML5 video stream with HttpOnly credentials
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
          abrEwmaDefaultEstimate: 1_200_000,
          maxBufferLength: 18,
          maxMaxBufferLength: 36,
          maxBufferSize: 60 * 1000 * 1000,
          maxBufferHole: 0.6,
          highBufferWatchdogPeriod: 1,
          nudgeOffset: 0.25,
          nudgeMaxRetry: 6,
          backBufferLength: 30,
          xhrSetup: (xhr, url) => {
            const isSameOriginStreamProxy =
              url.startsWith('/api/stream/') ||
              (typeof window !== 'undefined' &&
                url.startsWith(`${window.location.origin}/api/stream/`));
            xhr.withCredentials = isSameOriginStreamProxy;
          },
          fragLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: 8000,
              maxLoadTimeMs: 25000,
              timeoutRetry: { maxNumRetry: 3, retryDelayMs: 300, maxRetryDelayMs: 2500 },
              errorRetry: {
                maxNumRetry: 3,
                retryDelayMs: 500,
                maxRetryDelayMs: 3000,
                backoff: 'exponential',
              },
            },
          },
          manifestLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: 8000,
              maxLoadTimeMs: 15000,
              timeoutRetry: { maxNumRetry: 2, retryDelayMs: 300, maxRetryDelayMs: 2500 },
              errorRetry: {
                maxNumRetry: 2,
                retryDelayMs: 500,
                maxRetryDelayMs: 3000,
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
              const w = Number(lvl.width || 0);
              const br = Number(lvl.bitrate || 0);
              const name = typeof lvl.name === 'string' ? lvl.name : '';

              let label = '';
              if (
                name &&
                (name.includes('4K') ||
                  name.includes('1080p') ||
                  name.includes('720p') ||
                  name.includes('480p'))
              ) {
                label = name;
              } else if (w >= 3800 || h >= 2100) {
                label = '4K (2160p)';
              } else if (w >= 2500 || h >= 1400) {
                label = '2K (1440p)';
              } else if (w >= 1900 || h >= 1000) {
                label = '1080p (Fast)';
              } else if (w >= 1200 || h >= 700) {
                label = '720p (Fast)';
              } else if (w >= 800 || h >= 450) {
                label = '480p (Data Saver)';
              } else if (h > 0) {
                label = `${h}p`;
              } else if (br > 0) {
                label = `${Math.round(br / 1000)}k`;
              } else {
                label = `Q${index + 1}`;
              }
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
            const matched = parsedLevels.find(
              (l) => l.label.toLowerCase() === prefQ || l.label.toLowerCase().startsWith(prefQ)
            );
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
          const pausedTooLong =
            pausedAtRef.current !== null &&
            Date.now() - pausedAtRef.current >= pauseTimeoutMsRef.current;

          // NEVER bypass 410 (session expired/revoked) or 30-min pause expiry
          if (httpCode === 410 || pausedTooLong || sessionExpiredRef.current) {
            handleSessionExpired(
              'Playback session expired after 30 minutes paused or closed. Reload stream to continue.'
            );
            return;
          }

          const isDefiniteExpiry =
            httpCode === 401 ||
            httpCode === 403 ||
            httpCode === 404 ||
            httpCode === 415;
          const isExpiredOrManifestError =
            isDefiniteExpiry ||
            httpCode === 502 ||
            data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR ||
            data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
            data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR;

          const triggerAutoRefresh = () => {
            if (hlsRecoveryInFlightRef.current || hlsAutoRecoveryRef.current >= 2) return false;
            hlsRecoveryInFlightRef.current = true;
            hlsAutoRecoveryRef.current += 1;
            lastAutoRecoveryAtRef.current = Date.now();
            recoverySeekRef.current = video.currentTime || recoverySeekRef.current || 0;
            shouldAutoPlayOnLoadRef.current = !video.paused || isPlaying || buffering;
            forceRefreshOnProbeRef.current = true;
            setSeekNotice('Reconnecting stream...');
            hls.destroy();
            hlsRef.current = null;
            setProbeNonce((n) => n + 1);
            return true;
          };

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
  }, [probe, streamPlayUrl, isPdf, isMusic, handleSessionExpired]);

  const scheduleHideControls = useCallback(() => {
    if (hideControlsTimerRef.current) {
      clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = null;
    }
    setControlsVisible(true);
    if (isPlaying && !speedMenuOpen && !qualityMenuOpen && !langMenuOpen && !isScrubbing) {
      hideControlsTimerRef.current = setTimeout(() => {
        setControlsVisible(false);
      }, 3200);
    }
  }, [isPlaying, speedMenuOpen, qualityMenuOpen, langMenuOpen, isScrubbing]);

  const handleStageTap = useCallback(() => {
    if (speedMenuOpen || qualityMenuOpen || langMenuOpen) {
      setSpeedMenuOpen(false);
      setQualityMenuOpen(false);
      setLangMenuOpen(false);
      scheduleHideControls();
      return;
    }
    if (!controlsVisible) {
      scheduleHideControls();
      return;
    }
    if (isPlaying) {
      if (hideControlsTimerRef.current) {
        clearTimeout(hideControlsTimerRef.current);
        hideControlsTimerRef.current = null;
      }
      setControlsVisible(false);
    }
  }, [controlsVisible, isPlaying, qualityMenuOpen, scheduleHideControls, speedMenuOpen, langMenuOpen]);

  useEffect(() => {
    if (!isPlaying || speedMenuOpen || qualityMenuOpen || langMenuOpen || isScrubbing) {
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
  }, [isPlaying, speedMenuOpen, qualityMenuOpen, langMenuOpen, isScrubbing, scheduleHideControls]);

  const availableLanguages = useMemo(() => {
    if (item.category === 'anime') {
      return ['Japanese (Sub)', 'English (Dub)'];
    }
    if (Array.isArray(probe?.availableLanguages) && probe.availableLanguages.length > 0) {
      return probe.availableLanguages;
    }
    return [selectedLanguage || 'English'];
  }, [item.category, probe?.availableLanguages, selectedLanguage]);

  const handleSelectLanguage = (lang: string) => {
    if (lang === selectedLanguage) {
      setLangMenuOpen(false);
      return;
    }
    userExplicitLanguageRef.current = true;
    setLangMenuOpen(false);
    setQualityMenuOpen(false);
    setSpeedMenuOpen(false);
    recoverySeekRef.current = streamOffsetSeconds + (videoRef.current?.currentTime || 0);
    shouldAutoPlayOnLoadRef.current = !videoRef.current?.paused || isPlaying;
    setSelectedLanguage(lang);
    if (item.category === 'anime') {
      if (lang.toLowerCase().includes('dub') || lang.toLowerCase().includes('english')) {
        setAnimeDub('dub');
      } else {
        setAnimeDub('sub');
      }
    }
    forceRefreshOnProbeRef.current = true;
    setSeekNotice(`Switching server for ${lang}...`);
    setProbeNonce((n) => n + 1);
  };

  const effectiveDuration = probe?.transcoded
    ? probe.durationSeconds ||
      item.durationSeconds ||
      (Number.isFinite(duration) && duration > 0 ? duration : 0)
    : Number.isFinite(duration) && duration > 0
    ? duration
    : probe?.durationSeconds ||
      (item.durationSeconds && item.durationSeconds < 86400 ? item.durationSeconds : 0) ||
      0;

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
      (!activeEpisodeId || libraryEntry.lastEpisodeId === activeEpisodeId)
    ) {
      initialResumeDoneRef.current = true;
      const canSeekSaved =
        probe?.rangeSupported ||
        probe?.format === 'hls' ||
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
    const dur =
      Number.isFinite(v.duration) && v.duration > 0
        ? v.duration
        : probe?.durationSeconds ||
          (item.durationSeconds && item.durationSeconds < 86400 ? item.durationSeconds : 0);
    onSaveProgress(
      item,
      streamOffsetSeconds + (v.currentTime || 0),
      dur,
      activeEpisodeId || '',
      0
    );
  };

  useEffect(() => {
    return () => {
      if (videoRef.current && videoRef.current.currentTime > 0) {
        const v = videoRef.current;
        const dur =
          Number.isFinite(v.duration) && v.duration > 0
            ? v.duration
            : probe?.durationSeconds || 0;
        onSaveProgress(
          item,
          streamOffsetSeconds + v.currentTime,
          dur,
          activeEpisodeId || '',
          0
        );
      }
    };
  }, [item.id, activeEpisodeId]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    scheduleHideControls();

    if (
      sessionExpiredRef.current ||
      (pausedAtRef.current !== null && Date.now() - pausedAtRef.current >= pauseTimeoutMsRef.current)
    ) {
      handleSessionExpired(
        'Playback session expired after 30 minutes paused. Click Reload Stream to continue.'
      );
      return;
    }

    if (v.paused) {
      if (v.readyState < 2) {
        setBuffering(true);
      }
      void v.play().catch((err: unknown) => {
        const errName = err instanceof DOMException ? err.name : '';
        if (errName === 'AbortError') return;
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

  const displayTime = scrubPreviewTime !== null ? scrubPreviewTime : streamOffsetSeconds + currentTime;

  const commitSeek = (targetTotalRaw: number) => {
    const v = videoRef.current;
    if (!v) return;
    scheduleHideControls();

    const maxD = effectiveDuration > 0 ? effectiveDuration : Number.MAX_SAFE_INTEGER;
    const targetTotal = Math.max(0, Math.min(maxD, targetTotalRaw));
    const bufMax = v.buffered.length > 0 ? v.buffered.end(v.buffered.length - 1) : 0;
    const hasSeekable = v.seekable.length > 0;
    const seekableStart = hasSeekable ? v.seekable.start(0) : 0;
    const seekableEnd = hasSeekable ? v.seekable.end(v.seekable.length - 1) : 0;
    const safeLocalMax = hasSeekable
      ? bufMax > 0
        ? Math.min(seekableEnd, Math.max(0, bufMax - 0.35))
        : seekableEnd
      : 0;

    if (probe?.rangeSupported || probe?.format === 'hls') {
      v.currentTime = targetTotal;
      setCurrentTime(targetTotal);
      return;
    }

    if (hasSeekable && targetTotal >= seekableStart && safeLocalMax > 0.2 && targetTotal <= safeLocalMax) {
      v.currentTime = targetTotal;
      setCurrentTime(targetTotal);
    } else {
      showSeekNotice('Seeking available within buffered playback.');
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
    const el = (isPdf ? pdfContainerRef.current : containerRef.current) as
      | (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> | void })
      | null;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };

    if (isFullscreen) {
      if (doc.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      } else if (doc.webkitFullscreenElement && doc.webkitExitFullscreen) {
        try {
          void Promise.resolve(doc.webkitExitFullscreen()).catch(() => {});
        } catch {}
      }
      setSimulatedFullscreen(false);
      try {
        (screen.orientation as { unlock?: () => void })?.unlock?.();
      } catch {}
      scheduleHideControls();
      return;
    }

    scheduleHideControls();
    if (el?.requestFullscreen) {
      el.requestFullscreen()
        .then(() => {
          lockLandscapeOrientation();
          scheduleHideControls();
        })
        .catch(() => {
          setSimulatedFullscreen(true);
          lockLandscapeOrientation();
          scheduleHideControls();
        });
    } else if (el?.webkitRequestFullscreen) {
      try {
        Promise.resolve(el.webkitRequestFullscreen())
          .then(() => {
            lockLandscapeOrientation();
            scheduleHideControls();
          })
          .catch(() => {
            setSimulatedFullscreen(true);
            lockLandscapeOrientation();
            scheduleHideControls();
          });
      } catch {
        setSimulatedFullscreen(true);
        lockLandscapeOrientation();
      }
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

  const streamingStatusText = useMemo(() => {
    if (probing) return 'Securing stream';
    if (sessionExpiredError) return 'Session Expired (30m Pause)';
    if (mediaError) return 'Unavailable';
    if (!probe || probe.status !== 'ready') return 'Connecting';
    if (probe.format === 'embed') return 'External Embed';
    const fmt = (probe.format || 'stream').toUpperCase();
    return probe.rangeSupported || probe.format === 'hls'
      ? `${fmt} · Protected Session`
      : `${fmt} · Direct Session`;
  }, [probing, sessionExpiredError, mediaError, probe]);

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

        <div className="flex items-center gap-2 shrink-0">
          {item.category === 'anime' && (
            <div className="inline-flex rounded-full border border-neutral-800 bg-neutral-950 p-0.5">
              {(['sub', 'dub'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => {
                    if (animeDub === mode) return;
                    recoverySeekRef.current =
                      streamOffsetSeconds + (videoRef.current?.currentTime || 0);
                    shouldAutoPlayOnLoadRef.current = true;
                    setAnimeDub(mode);
                  }}
                  className={`h-7 px-3 rounded-full text-xs font-medium uppercase transition-colors ${
                    animeDub === mode
                      ? 'bg-white text-black'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          )}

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
                {authRequired || restrictionError ? (
                  <div className="w-11 h-11 rounded-full bg-neutral-950 border border-neutral-800 flex items-center justify-center text-white">
                    <Lock className="w-5 h-5" />
                  </div>
                ) : (
                  <AlertCircle className="w-7 h-7 text-neutral-500" strokeWidth={1.5} />
                )}
                <p className="text-sm text-neutral-300 max-w-md">
                  {mediaError || 'No valid PDF source configured.'}
                </p>
                {authRequired && onSignIn ? (
                  <button
                    type="button"
                    onClick={onSignIn}
                    className="h-9 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                  >
                    Sign in to Continue
                  </button>
                ) : restrictionError && onOpenPremium ? (
                  <button
                    type="button"
                    onClick={onOpenPremium}
                    className="h-9 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                  >
                    Open Luffi Premium
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      sessionExpiredRef.current = false;
                      pausedAtRef.current = null;
                      setProbeNonce((n) => n + 1);
                    }}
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
                {authRequired || restrictionError ? (
                  <Lock className="w-4 h-4 text-white shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-neutral-500 shrink-0" />
                )}
                <span>{mediaError}</span>
              </div>
              {authRequired && onSignIn ? (
                <button
                  type="button"
                  onClick={onSignIn}
                  className="h-9 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                >
                  Sign in to Continue
                </button>
              ) : restrictionError && onOpenPremium ? (
                <button
                  type="button"
                  onClick={onOpenPremium}
                  className="h-9 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                >
                  Open Luffi Premium
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    sessionExpiredRef.current = false;
                    pausedAtRef.current = null;
                    setProbeNonce((n) => n + 1);
                  }}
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
          onPointerMove={(e) => {
            if (e.pointerType === 'mouse') {
              scheduleHideControls();
            }
          }}
          className={
            simulatedFullscreen
              ? 'fixed inset-0 z-[9999] bg-black flex items-center justify-center overflow-hidden'
              : isNativeFullscreen
              ? 'relative w-full h-full bg-black flex items-center justify-center overflow-hidden'
              : 'relative rounded-2xl overflow-hidden bg-black border border-neutral-900'
          }
        >
          <div
            onClick={handleStageTap}
            className={
              landscapeRotated
                ? 'relative shrink-0 w-[100dvh] h-[100vw] rotate-90 origin-center flex items-center justify-center bg-black touch-manipulation'
                : isFullscreen
                ? 'relative w-full h-full flex items-center justify-center bg-black touch-manipulation'
                : 'relative aspect-video w-full bg-black touch-manipulation'
            }
          >
            {!probing && !mediaError && streamPlayUrl ? (
              <>
                <video
                  ref={videoRef}
                  playsInline
                  preload="auto"
                  controlsList="nodownload noplaybackrate noremoteplayback"
                  disablePictureInPicture
                  disableRemotePlayback
                  draggable={false}
                  onDragStart={(e) => e.preventDefault()}
                  onContextMenu={(e) => e.preventDefault()}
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
                    const pausedTooLong =
                      pausedAtRef.current !== null &&
                      Date.now() - pausedAtRef.current >= pauseTimeoutMsRef.current;
                    if (pausedTooLong || sessionExpiredRef.current) {
                      handleSessionExpired(
                        'Playback session expired after 30 minutes paused. Click Reload Stream to continue.'
                      );
                      return;
                    }
                    if (hlsAutoRecoveryRef.current < 2 && probe?.format !== 'embed') {
                      hlsAutoRecoveryRef.current += 1;
                      lastAutoRecoveryAtRef.current = Date.now();
                      recoverySeekRef.current = streamOffsetSeconds + (videoRef.current?.currentTime || 0);
                      shouldAutoPlayOnLoadRef.current = isPlaying || !videoRef.current?.paused;
                      forceRefreshOnProbeRef.current = true;
                      setSeekNotice('Reconnecting stream...');
                      setProbeNonce((n) => n + 1);
                      return;
                    }
                    setMediaError(
                      'Stream playback failed or this session expired. Click Reload Stream to retry.'
                    );
                  }}
                  className="relative z-0 w-full h-full max-h-full max-w-full object-contain bg-black cursor-pointer"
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

                {isFullscreen && (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      scheduleHideControls();
                    }}
                    className={`absolute inset-x-0 top-0 z-30 [transform:translateZ(0)] bg-gradient-to-b from-black/85 via-black/45 to-transparent pt-[max(0.75rem,env(safe-area-inset-top))] pb-6 px-[max(1rem,env(safe-area-inset-left))] flex items-center justify-between gap-3 transition-opacity duration-200 ${
                      controlsVisible || !isPlaying || speedMenuOpen || qualityMenuOpen
                        ? 'opacity-100 pointer-events-auto'
                        : 'opacity-0 pointer-events-none'
                    }`}
                  >
                    <div className="min-w-0 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={toggleFullscreen}
                        className="w-9 h-9 rounded-full bg-black/50 border border-white/15 flex items-center justify-center text-white hover:bg-white/15 transition-colors shrink-0"
                        aria-label="Exit fullscreen"
                      >
                        <ArrowLeft className="w-4 h-4" />
                      </button>
                      <span className="text-xs sm:text-sm font-medium text-white truncate">
                        {effectiveTitle}
                      </span>
                    </div>
                  </div>
                )}

                {seekNotice && (
                  <div className="pointer-events-none absolute top-14 left-1/2 -translate-x-1/2 z-30 px-3 py-1.5 rounded-lg bg-black/85 border border-neutral-800 text-[11px] text-neutral-200 whitespace-nowrap max-w-[90%] truncate">
                    {seekNotice}
                  </div>
                )}

                {buffering && hasFirstFrame && (
                  <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/35">
                    <Loader2 className="w-8 h-8 text-white animate-spin" />
                  </div>
                )}

                {hasFirstFrame && !buffering && (
                  <div
                    className={`pointer-events-none absolute inset-0 z-20 [transform:translateZ(0)] flex items-center justify-center gap-6 transition-opacity duration-200 ${
                      controlsVisible || !isPlaying ? 'opacity-100' : 'opacity-0'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        seekBy(-10);
                      }}
                      className={`w-11 h-11 rounded-full bg-black/55 border border-white/15 text-white flex items-center justify-center hover:bg-black/80 transition-colors ${
                        controlsVisible || !isPlaying ? 'pointer-events-auto' : 'pointer-events-none'
                      }`}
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
                      className={`w-14 h-14 rounded-full bg-black/65 border border-white/25 text-white flex items-center justify-center hover:bg-black/85 transition-colors ${
                        controlsVisible || !isPlaying ? 'pointer-events-auto' : 'pointer-events-none'
                      }`}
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
                      className={`w-11 h-11 rounded-full bg-black/55 border border-white/15 text-white flex items-center justify-center hover:bg-black/80 transition-colors ${
                        controlsVisible || !isPlaying ? 'pointer-events-auto' : 'pointer-events-none'
                      }`}
                      aria-label="Forward 10 seconds"
                    >
                      <RotateCw className="w-4 h-4" />
                    </button>
                  </div>
                )}

                {/* Bottom Controls (Responsive, spacious, zero text collision) */}
                <div
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    scheduleHideControls();
                  }}
                  className={`absolute inset-x-0 bottom-0 z-30 [transform:translateZ(0)] bg-gradient-to-t from-black/95 via-black/75 to-transparent pt-8 pb-[max(0.65rem,env(safe-area-inset-bottom))] px-[max(0.75rem,env(safe-area-inset-left))] sm:px-4 transition-opacity duration-200 ${
                    controlsVisible || !isPlaying || speedMenuOpen || qualityMenuOpen || langMenuOpen
                      ? 'opacity-100 pointer-events-auto'
                      : 'opacity-0 pointer-events-none'
                  }`}
                >
                  {/* Time preview header row directly above the scrubber */}
                  <div className="flex items-center justify-between text-[11px] font-mono-tabular text-neutral-300 px-1 mb-1 pointer-events-none select-none">
                    <span className="font-medium text-white/95">
                      {scrubPreviewTime !== null
                        ? formatDuration(scrubPreviewTime)
                        : formatDuration(displayTime) || '0:00'}
                    </span>
                    <span className="text-neutral-400">
                      {formatDuration(effectiveDuration) || '0:00'}
                    </span>
                  </div>

                  {/* Scrubber bar */}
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
                      className="absolute w-3.5 h-3.5 -ml-[7px] rounded-full bg-white shadow-md transition-transform scale-95 group-hover:scale-110 pointer-events-none"
                      style={{ left: `${progressPct}%` }}
                    />
                  </div>

                  {/* Action buttons row */}
                  <div className="flex items-center justify-between gap-1 sm:gap-2 h-9 mt-1">
                    {/* Left: Play/Pause, Mute, Volume, Language selector */}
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
                          <Play className="w-4 h-4 ml-0.5" fill="#ffffff" />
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
                        className="hidden md:flex items-center w-16 h-6 cursor-pointer touch-none shrink-0"
                      >
                        <div className="w-full h-1 bg-white/25 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-white"
                            style={{ width: `${(muted ? 0 : volume) * 100}%` }}
                          />
                        </div>
                      </div>

                      {/* Language / Audio Switcher Pill */}
                      {availableLanguages.length > 0 && (
                        <div className="relative shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setLangMenuOpen((o) => !o);
                              setQualityMenuOpen(false);
                              setSpeedMenuOpen(false);
                            }}
                            className={`h-8 px-2 sm:px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 transition-colors shrink-0 ${
                              langMenuOpen
                                ? 'bg-white text-black font-semibold'
                                : 'text-neutral-200 hover:text-white hover:bg-white/10 bg-white/5 border border-white/10'
                            }`}
                            aria-label="Audio language"
                            title={`Audio: ${selectedLanguage}`}
                          >
                            <Languages className="w-3.5 h-3.5 shrink-0" />
                            <span className="max-w-[75px] sm:max-w-[105px] truncate text-[11px] sm:text-xs">
                              {selectedLanguage}
                            </span>
                            <ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
                          </button>

                          {langMenuOpen && (
                            <div className="absolute left-0 bottom-10 z-40 bg-black/95 backdrop-blur-md border border-neutral-800 rounded-xl py-1.5 shadow-2xl min-w-[140px] max-w-[200px] overflow-hidden">
                              <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-neutral-400 border-b border-neutral-800/80 mb-1">
                                Audio Server
                              </div>
                              {availableLanguages.map((lang) => {
                                const isSelected =
                                  lang.toLowerCase() === selectedLanguage.toLowerCase() ||
                                  (selectedLanguage.toLowerCase().includes('hindi') &&
                                    lang.toLowerCase().includes('hindi')) ||
                                  (selectedLanguage.toLowerCase().includes('english') &&
                                    lang.toLowerCase().includes('english'));
                                return (
                                  <button
                                    key={lang}
                                    type="button"
                                    onClick={() => handleSelectLanguage(lang)}
                                    className={`w-full px-3 py-2 text-left text-xs transition-colors flex items-center justify-between gap-2 ${
                                      isSelected
                                        ? 'bg-white text-black font-medium'
                                        : 'text-neutral-300 hover:bg-neutral-900 hover:text-white'
                                    }`}
                                  >
                                    <span className="truncate">{lang}</span>
                                    {isSelected && <Check className="w-3.5 h-3.5 shrink-0" />}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Right: Subtitles CC, Quality, Speed, Fullscreen */}
                    <div className="flex items-center gap-1 shrink-0 relative">
                      {subtitleProxyUrl && (
                        <button
                          type="button"
                          onClick={() => setSubtitlesOn((s) => !s)}
                          className={`h-8 px-2 rounded-lg text-xs inline-flex items-center gap-1 transition-colors shrink-0 ${
                            subtitlesOn
                              ? 'bg-white text-black font-medium'
                              : 'text-neutral-300 hover:text-white hover:bg-white/10'
                          }`}
                          aria-label="Toggle subtitles"
                        >
                          <Subtitles className="w-3.5 h-3.5 shrink-0" />
                          <span className="text-[11px] font-semibold">CC</span>
                        </button>
                      )}

                      {probe?.format === 'hls' && qualityLevels.length > 0 && (
                        <div className="relative shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setQualityMenuOpen((o) => !o);
                              setSpeedMenuOpen(false);
                              setLangMenuOpen(false);
                            }}
                            className={`h-8 px-2 rounded-lg text-[11px] sm:text-xs font-mono-tabular transition-colors whitespace-nowrap shrink-0 ${
                              qualityMenuOpen
                                ? 'bg-white text-black font-semibold'
                                : 'text-neutral-200 hover:text-white hover:bg-white/10'
                            }`}
                            aria-label="Video quality"
                          >
                            {selectedQuality === -1
                              ? activeAutoHeight
                                ? `${activeAutoHeight}p`
                                : 'Auto'
                              : qualityLevels
                                  .find((q) => q.index === selectedQuality)
                                  ?.label.replace(/\s*\(.*?\)/, '') || 'Auto'}
                          </button>

                          {qualityMenuOpen && (
                            <div className="absolute right-0 bottom-10 z-40 bg-black/95 backdrop-blur-md border border-neutral-800 rounded-xl py-1.5 shadow-2xl min-w-[124px]">
                              <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-neutral-400 border-b border-neutral-800/80 mb-1">
                                Quality
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedQuality(-1);
                                  if (hlsRef.current) hlsRef.current.currentLevel = -1;
                                  setQualityMenuOpen(false);
                                }}
                                className={`w-full px-3 py-1.5 text-left text-xs font-mono-tabular transition-colors flex items-center justify-between ${
                                  selectedQuality === -1
                                    ? 'bg-white text-black font-medium'
                                    : 'text-neutral-300 hover:bg-neutral-900 hover:text-white'
                                }`}
                              >
                                <span>Auto{activeAutoHeight ? ` (${activeAutoHeight}p)` : ''}</span>
                                {selectedQuality === -1 && <Check className="w-3.5 h-3.5" />}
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
                                  className={`w-full px-3 py-1.5 text-left text-xs font-mono-tabular transition-colors flex items-center justify-between ${
                                    selectedQuality === lvl.index
                                      ? 'bg-white text-black font-medium'
                                      : 'text-neutral-300 hover:bg-neutral-900 hover:text-white'
                                  }`}
                                >
                                  <span>{lvl.label}</span>
                                  {selectedQuality === lvl.index && (
                                    <Check className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      <div className="relative shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            setSpeedMenuOpen((o) => !o);
                            setQualityMenuOpen(false);
                            setLangMenuOpen(false);
                          }}
                          className={`h-8 px-2 rounded-lg text-[11px] sm:text-xs font-mono-tabular transition-colors whitespace-nowrap shrink-0 ${
                            speedMenuOpen
                              ? 'bg-white text-black font-semibold'
                              : 'text-neutral-200 hover:text-white hover:bg-white/10'
                          }`}
                          aria-label="Playback speed"
                        >
                          {playbackRate}x
                        </button>

                        {speedMenuOpen && (
                          <div className="absolute right-0 bottom-10 z-40 bg-black/95 backdrop-blur-md border border-neutral-800 rounded-xl py-1.5 shadow-2xl min-w-[90px]">
                            <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-neutral-400 border-b border-neutral-800/80 mb-1">
                              Speed
                            </div>
                            {SPEED_VALUES.map((val) => (
                              <button
                                key={val}
                                type="button"
                                onClick={() => {
                                  setPlaybackRate(val);
                                  if (videoRef.current) videoRef.current.playbackRate = val;
                                  setSpeedMenuOpen(false);
                                }}
                                className={`w-full px-3 py-1.5 text-left text-xs font-mono-tabular transition-colors flex items-center justify-between ${
                                  playbackRate === val
                                    ? 'bg-white text-black font-medium'
                                    : 'text-neutral-300 hover:bg-neutral-900 hover:text-white'
                                }`}
                              >
                                <span>{val}x</span>
                                {playbackRate === val && <Check className="w-3.5 h-3.5" />}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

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
              <div className="w-full h-full flex flex-col items-center justify-center p-5 text-center bg-black space-y-3">
                {authRequired || restrictionError ? (
                  <div className="w-10 h-10 rounded-full bg-neutral-950 border border-neutral-800 flex items-center justify-center text-white">
                    <Lock className="w-4 h-4" />
                  </div>
                ) : (
                  <AlertCircle className="w-6 h-6 text-neutral-500" strokeWidth={1.5} />
                )}
                <p className="text-xs sm:text-sm text-neutral-300 max-w-md leading-relaxed">
                  {mediaError || 'No streamable source available.'}
                </p>
                {authRequired && onSignIn ? (
                  <button
                    type="button"
                    onClick={onSignIn}
                    className="h-9 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                  >
                    Sign in to Watch
                  </button>
                ) : restrictionError && onOpenPremium ? (
                  <button
                    type="button"
                    onClick={onOpenPremium}
                    className="h-9 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                  >
                    {restrictionError.tierName
                      ? `Unlock ${restrictionError.tierName}`
                      : 'Open Luffi Premium'}
                  </button>
                ) : (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        sessionExpiredRef.current = false;
                        setSessionExpiredError(false);
                        pausedAtRef.current = null;
                        recoverySeekRef.current = currentTime;
                        shouldAutoPlayOnLoadRef.current = true;
                        setProbeNonce((n) => n + 1);
                      }}
                      className="h-9 px-4 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 transition-colors inline-flex items-center gap-1.5"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>{sessionExpiredError ? 'Reload Stream' : 'Retry'}</span>
                    </button>
                    {onBack && (
                      <button
                        type="button"
                        onClick={onBack}
                        className="h-9 px-4 rounded-full bg-neutral-900 border border-neutral-800 text-xs text-neutral-300 hover:text-white hover:bg-neutral-800 transition-colors"
                      >
                        Explore Other Titles
                      </button>
                    )}
                  </div>
                )}
              </div>
            ) : null}

            {(isInitialStageLoading || (buffering && !hasFirstFrame)) && (
              <ImmersiveMonochromeLoader />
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
      {(episodes.length > 0 || tmdbSeasons.length > 1) && (
        <div className="border border-neutral-900 rounded-2xl overflow-hidden bg-black">
          <div className="px-4 py-3 border-b border-neutral-900 flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-400">
            <span>Episodes ({episodes.length})</span>
            {!hasFirestoreEpisodes && tmdbSeasons.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {tmdbSeasons.map((s) => (
                  <button
                    key={s.seasonNumber}
                    type="button"
                    onClick={() => setSelectedSeason(s.seasonNumber)}
                    className={`h-7 px-2.5 rounded-full text-[11px] font-medium transition-colors ${
                      selectedSeason === s.seasonNumber
                        ? 'bg-white text-black'
                        : 'border border-neutral-800 text-neutral-300 hover:bg-neutral-900'
                    }`}
                  >
                    {s.name || `S${s.seasonNumber}`}
                  </button>
                ))}
              </div>
            )}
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

const ImmersiveMonochromeLoader: React.FC = () => {
  const [loadingStep, setLoadingStep] = useState(0);
  const steps = [
    'Establishing secure stream session...',
    'Allocating stream buffer & transcode pipeline...',
    'Fetching encrypted media segments...',
    'Synchronizing multi-variant HLS playlist...',
    'Optimizing playback frame delivery...'
  ];

  useEffect(() => {
    const interval = setInterval(() => {
      setLoadingStep((s) => (s + 1) % steps.length);
    }, 2200);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="pointer-events-auto absolute inset-0 z-20 bg-black flex flex-col items-center justify-center p-2.5 sm:p-5 text-center select-none overflow-hidden">
      {/* Background cinematic ambient rings */}
      <div className="absolute inset-0 flex items-center justify-center opacity-15 pointer-events-none">
        <div className="w-40 h-40 sm:w-80 sm:h-80 rounded-full border border-white animate-ping duration-1000" />
        <div className="absolute w-28 h-28 sm:w-56 sm:h-56 rounded-full border border-neutral-400 animate-pulse" />
      </div>

      <div className="relative z-10 w-full max-w-[260px] sm:max-w-sm max-h-full border border-neutral-800 bg-neutral-950/90 backdrop-blur-md p-3 sm:p-6 rounded-2xl sm:rounded-3xl shadow-2xl space-y-2 sm:space-y-4 flex flex-col justify-center overflow-hidden">
        {/* Radar / Pulse Icon */}
        <div className="relative w-8 h-8 sm:w-16 sm:h-16 mx-auto flex items-center justify-center shrink-0">
          <div className="absolute inset-0 rounded-full border border-white/20 animate-ping" />
          <div className="absolute inset-1 sm:inset-2 rounded-full border border-white/40 animate-pulse" />
          <div className="w-2.5 h-2.5 sm:w-4 sm:h-4 rounded-full bg-white shadow-[0_0_15px_rgba(255,255,255,0.8)]" />
        </div>

        {/* Animated Oscilloscope Waveform Bars */}
        <div className="flex items-center justify-center gap-1 sm:gap-1.5 h-4 sm:h-7 shrink-0">
          {[0.4, 0.8, 0.3, 1, 0.6, 0.9, 0.5, 0.7, 0.2].map((scale, i) => (
            <div
              key={i}
              className="w-0.5 sm:w-1 bg-white rounded-full animate-pulse"
              style={{
                height: `${Math.max(35, Math.round(scale * 100))}%`,
                animationDuration: `${0.6 + (i % 4) * 0.2}s`,
                animationDelay: `${i * 0.1}s`,
              }}
            />
          ))}
        </div>

        {/* Status Text & Progress */}
        <div className="space-y-1 sm:space-y-1.5 min-w-0">
          <div className="min-h-[16px] sm:h-5 flex items-center justify-center">
            <p className="text-[11px] sm:text-sm text-white font-mono tracking-wide truncate px-1">
              {steps[loadingStep]}
            </p>
          </div>
          <p className="text-[9px] sm:text-[11px] text-neutral-500 font-mono truncate">
            LUFFI SECURE STREAM ENGINE
          </p>
        </div>

        {/* Loading Progress Bar */}
        <div className="w-full h-1 bg-neutral-900 rounded-full overflow-hidden shrink-0">
          <div className="h-full bg-white animate-loading-bar" />
        </div>
      </div>

      <style>{`
        @keyframes loadingBar {
          0% { width: 10%; transform: translateX(-100%); }
          50% { width: 70%; transform: translateX(20%); }
          100% { width: 95% ; transform: translateX(50%); }
        }
        .animate-loading-bar {
          animation: loadingBar 3s infinite ease-in-out;
        }
      `}</style>
    </div>
  );
};


