import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ListMusic,
  Pause,
  Play,
  Repeat,
  SkipBack,
  SkipForward,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { auth } from '../lib/firebase';
import { formatDuration } from '../lib/validators';
import type { MediaItem } from '../types';

interface MiniAudioPlayerProps {
  queue: MediaItem[];
  currentIndex: number;
  startAtSeconds?: number;
  authReady?: boolean;
  userUid?: string;
  onSignIn?: () => void;
  onChangeIndex: (index: number) => void;
  onRemoveFromQueue: (index: number) => void;
  onClearQueue: () => void;
  onSaveProgress: (item: MediaItem, currentTime: number, duration: number) => void;
}

const DEFAULT_PAUSE_TIMEOUT_MS = 30 * 60 * 1000;

const DEFAULT_PLAYBACK_WORKER = (
  (typeof window !== 'undefined' &&
    ((window as unknown as { LUFFI_PLAYBACK_WORKER_URL?: string }).LUFFI_PLAYBACK_WORKER_URL || '')) ||
  import.meta.env.VITE_PLAYBACK_WORKER_URL ||
  import.meta.env.VITE_CF_M3U8_WORKER_URL ||
  'https://orange-pond-d48f.tanishqlalwani202.workers.dev'
).replace(/\/+$/, '');

export const MiniAudioPlayer: React.FC<MiniAudioPlayerProps> = ({
  queue,
  currentIndex,
  startAtSeconds = 0,
  authReady = true,
  userUid = '',
  onSignIn,
  onChangeIndex,
  onRemoveFromQueue,
  onClearQueue,
  onSaveProgress,
}) => {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [repeatOne, setRepeatOne] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const lastSavedRef = useRef<number>(0);
  const autoRecoveryCountRef = useRef<number>(0);
  const forceRefreshRef = useRef<boolean>(false);
  const resumeAtRef = useRef<number>(0);

  const sessionIdRef = useRef<string>('');
  const activePlaybackBaseRef = useRef<string>('');
  const pausedAtRef = useRef<number | null>(null);
  const pauseTimeoutMsRef = useRef<number>(DEFAULT_PAUSE_TIMEOUT_MS);
  const sessionExpiredRef = useRef<boolean>(false);
  const heartbeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const track = queue[currentIndex] || null;
  const directJellyfinUrl =
    track && track.isJellyfin && track.jellyfinStreamUrl ? track.jellyfinStreamUrl : '';

  const clearTimers = useCallback(() => {
    if (heartbeatIntervalRef.current) {
      clearInterval(heartbeatIntervalRef.current);
      heartbeatIntervalRef.current = null;
    }
    if (pauseTimerRef.current) {
      clearTimeout(pauseTimerRef.current);
      pauseTimerRef.current = null;
    }
  }, []);

  const revokeAudioSession = useCallback((sidToRevoke: string, useBeacon = false) => {
    if (!sidToRevoke) return;
    if (sessionIdRef.current === sidToRevoke) {
      sessionIdRef.current = '';
    }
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

  const expireAudioSession = useCallback(
    (msg: string) => {
      sessionExpiredRef.current = true;
      clearTimers();
      const sid = sessionIdRef.current;
      if (sid) revokeAudioSession(sid, false);
      const a = audioRef.current;
      if (a) {
        a.pause();
        a.removeAttribute('src');
        a.load();
      }
      setPlaying(false);
      setAudioError(msg);
    },
    [clearTimers, revokeAudioSession]
  );

  // Revoke audio session immediately when tab/window closes
  useEffect(() => {
    const onPageHide = () => {
      if (sessionIdRef.current) {
        revokeAudioSession(sessionIdRef.current, true);
      }
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      clearTimers();
      if (sessionIdRef.current) {
        revokeAudioSession(sessionIdRef.current, true);
      }
    };
  }, [clearTimers, revokeAudioSession]);

  // Manage active-only heartbeat & 30-minute pause expiry
  useEffect(() => {
    if (directJellyfinUrl || !track) return;

    if (playing && sessionIdRef.current && !sessionExpiredRef.current) {
      if (
        pausedAtRef.current !== null &&
        Date.now() - pausedAtRef.current >= pauseTimeoutMsRef.current
      ) {
        expireAudioSession('Paused for 30 minutes — session expired. Tap Play to reload.');
        return;
      }
      pausedAtRef.current = null;
      if (pauseTimerRef.current) {
        clearTimeout(pauseTimerRef.current);
        pauseTimerRef.current = null;
      }

      const sendBeat = async () => {
        const sid = sessionIdRef.current;
        if (!sid || sessionExpiredRef.current) return;
        try {
          const targetHeartbeatUrl = activePlaybackBaseRef.current
            ? `${activePlaybackBaseRef.current}/api/player/heartbeat`
            : '/api/player/heartbeat';
          const r = await fetch(targetHeartbeatUrl, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sid }),
          });
          if (r.status === 410 || r.status === 403) {
            expireAudioSession('Session expired while paused. Tap Play to reload.');
          }
        } catch {}
      };

      void sendBeat();
      heartbeatIntervalRef.current = setInterval(() => {
        void sendBeat();
      }, 25000);
    } else {
      if (heartbeatIntervalRef.current) {
        clearInterval(heartbeatIntervalRef.current);
        heartbeatIntervalRef.current = null;
      }
      if (sessionIdRef.current && !sessionExpiredRef.current) {
        if (pausedAtRef.current === null) {
          pausedAtRef.current = Date.now();
        }
        const elapsed = Date.now() - pausedAtRef.current;
        const remaining = Math.max(0, pauseTimeoutMsRef.current - elapsed);
        if (pauseTimerRef.current) clearTimeout(pauseTimerRef.current);
        pauseTimerRef.current = setTimeout(() => {
          expireAudioSession('Paused for 30 minutes — session expired.');
        }, remaining);
      }
    }

    return () => {
      if (heartbeatIntervalRef.current) {
        clearInterval(heartbeatIntervalRef.current);
        heartbeatIntervalRef.current = null;
      }
    };
  }, [playing, directJellyfinUrl, track?.id, expireAudioSession]);

  useEffect(() => {
    setAudioError(null);
    sessionExpiredRef.current = false;
    pausedAtRef.current = null;
    clearTimers();
    if (sessionIdRef.current) {
      revokeAudioSession(sessionIdRef.current, false);
    }

    if (!track || !audioRef.current) return;
    const audio = audioRef.current;

    if (!authReady) return;
    if (!userUid || !auth.currentUser) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      setPlaying(false);
      setAudioError('Sign in required to play audio.');
      return;
    }

    let cancelled = false;

    const loadAudio = async () => {
      let resolvedUrl = directJellyfinUrl;

      if (!resolvedUrl) {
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
          setAudioError('Sign in required to play audio.');
          return;
        }

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        };

        let sessionRes: Response;
        let usedWorkerBase = '';
        try {
          sessionRes = await fetch('/api/player/session', {
            method: 'POST',
            credentials: 'include',
            headers,
            body: JSON.stringify({
              mediaId: track.id,
              category: track.category,
              title: track.title,
              imdbId: track.imdbId ?? null,
              tmdbId: track.tmdbId ?? null,
              tmdbMediaType: track.tmdbMediaType || '',
              streamRef: track.streamRef || undefined,
              forceRefresh: forceRefreshRef.current,
            }),
          });
        } catch (netErr) {
          if (!cancelled && DEFAULT_PLAYBACK_WORKER) {
            try {
              usedWorkerBase = DEFAULT_PLAYBACK_WORKER;
              sessionRes = await fetch(`${DEFAULT_PLAYBACK_WORKER}/api/player/session`, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  mediaId: track.id,
                  category: track.category,
                  title: track.title,
                  imdbId: track.imdbId ?? null,
                  tmdbId: track.tmdbId ?? null,
                  tmdbMediaType: track.tmdbMediaType || '',
                  streamRef: track.streamRef || undefined,
                  forceRefresh: forceRefreshRef.current,
                }),
              });
            } catch {
              throw netErr;
            }
          } else {
            throw netErr;
          }
        }
        forceRefreshRef.current = false;

        if (cancelled) return;

        // Handle 405 Method Not Allowed (static asset host)
        if (sessionRes.status === 405 && DEFAULT_PLAYBACK_WORKER) {
          try {
            usedWorkerBase = DEFAULT_PLAYBACK_WORKER;
            sessionRes = await fetch(`${DEFAULT_PLAYBACK_WORKER}/api/player/session`, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                mediaId: track.id,
                category: track.category,
                title: track.title,
                imdbId: track.imdbId ?? null,
                tmdbId: track.tmdbId ?? null,
                tmdbMediaType: track.tmdbMediaType || '',
                streamRef: track.streamRef || undefined,
              }),
            });
          } catch {}
        }

        if (cancelled) return;

        const sessionData = (await sessionRes.json().catch(() => null)) as {
          status?: string;
          sessionId?: string;
          streamUrl?: string;
          pauseTimeoutSeconds?: number;
          errorCode?: string;
          error?: string;
          message?: string;
        } | null;

        if (cancelled) {
          if (sessionData?.sessionId) {
            revokeAudioSession(sessionData.sessionId, false);
          }
          return;
        }

        if (sessionRes.status === 401 || sessionData?.errorCode === 'AUTH_REQUIRED') {
          setAudioError('Sign in required to play audio.');
          return;
        }

        if (!sessionData || !sessionRes.ok || sessionData.status !== 'ready' || !sessionData.streamUrl) {
          setAudioError(
            sessionData?.message ||
              sessionData?.error ||
              `Audio source unavailable (HTTP ${sessionRes.status}).`
          );
          return;
        }

        sessionIdRef.current = sessionData.sessionId || '';
        activePlaybackBaseRef.current = usedWorkerBase;
        pauseTimeoutMsRef.current =
          (sessionData.pauseTimeoutSeconds || 1800) * 1000;
        resolvedUrl = sessionData.streamUrl;
        if (usedWorkerBase && resolvedUrl && resolvedUrl.startsWith('/')) {
          resolvedUrl = `${usedWorkerBase}${resolvedUrl}`;
        }
      }

      if (cancelled || !resolvedUrl) return;
      (audio as HTMLAudioElement & { disableRemotePlayback?: boolean }).disableRemotePlayback = true;
      audio.src = resolvedUrl;
      audio.load();
      audio
        .play()
        .then(() => setPlaying(true))
        .catch(() => setPlaying(false));
    };

    void loadAudio().catch(() => {
      if (!cancelled) setAudioError('Unable to reach audio stream.');
    });

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.authorOrCreator || 'Luffi',
        artwork: track.thumbnailUrl ? [{ src: track.thumbnailUrl }] : [],
      });
      navigator.mediaSession.setActionHandler('play', () => {
        if (sessionExpiredRef.current) {
          setRefreshNonce((n) => n + 1);
          return;
        }
        void audio.play();
        setPlaying(true);
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        audio.pause();
        setPlaying(false);
      });
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        if (currentIndex > 0) onChangeIndex(currentIndex - 1);
      });
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        if (currentIndex < queue.length - 1) onChangeIndex(currentIndex + 1);
      });
    }

    return () => {
      cancelled = true;
      if (sessionIdRef.current) {
        revokeAudioSession(sessionIdRef.current, false);
      }
    };
  }, [
    track?.id,
    track?.streamRef,
    directJellyfinUrl,
    refreshNonce,
    authReady,
    userUid,
    clearTimers,
    revokeAudioSession,
  ]);

  if (!track) return null;

  const handleToggle = () => {
    const audio = audioRef.current;
    if (!audio) return;

    if (
      sessionExpiredRef.current ||
      (pausedAtRef.current !== null && Date.now() - pausedAtRef.current >= pauseTimeoutMsRef.current)
    ) {
      resumeAtRef.current = currentTime;
      setRefreshNonce((n) => n + 1);
      return;
    }

    if (audio.paused) {
      void audio
        .play()
        .then(() => setPlaying(true))
        .catch(() => setAudioError('Unable to play audio stream.'));
    } else {
      audio.pause();
      setPlaying(false);
      onSaveProgress(track, audio.currentTime, Number.isFinite(audio.duration) ? audio.duration : 0);
    }
  };

  return (
    <div
      className="fixed bottom-16 md:bottom-0 left-0 md:left-56 right-0 z-40 bg-black border-t border-neutral-800 select-none"
      onContextMenu={(e) => e.preventDefault()}
    >
      <audio
        ref={audioRef}
        controlsList="nodownload noplaybackrate noremoteplayback"
        onLoadedMetadata={() => {
          const a = audioRef.current;
          if (!a) return;
          setDuration(Number.isFinite(a.duration) ? a.duration : 0);
          const resumeTarget = resumeAtRef.current > 2 ? resumeAtRef.current : startAtSeconds;
          resumeAtRef.current = 0;
          if (resumeTarget > 2 && a.duration && resumeTarget < a.duration - 3) {
            a.currentTime = resumeTarget;
          }
        }}
        onPlaying={() => {
          autoRecoveryCountRef.current = 0;
          setPlaying(true);
        }}
        onPause={() => {
          setPlaying(false);
        }}
        onTimeUpdate={() => {
          const a = audioRef.current;
          if (!a) return;
          setCurrentTime(a.currentTime);
          const now = Date.now();
          if (now - lastSavedRef.current > 6000) {
            lastSavedRef.current = now;
            onSaveProgress(track, a.currentTime, Number.isFinite(a.duration) ? a.duration : 0);
          }
        }}
        onEnded={() => {
          if (repeatOne && audioRef.current) {
            audioRef.current.currentTime = 0;
            void audioRef.current.play();
          } else if (currentIndex < queue.length - 1) {
            onChangeIndex(currentIndex + 1);
          } else {
            setPlaying(false);
          }
        }}
        onError={() => {
          setPlaying(false);
          const pausedExpired =
            sessionExpiredRef.current ||
            (pausedAtRef.current !== null &&
              Date.now() - pausedAtRef.current >= pauseTimeoutMsRef.current);
          if (pausedExpired) {
            expireAudioSession('Paused for 30 minutes — session expired. Tap Play to reload.');
            return;
          }
          if (!directJellyfinUrl && autoRecoveryCountRef.current < 2) {
            autoRecoveryCountRef.current += 1;
            resumeAtRef.current = audioRef.current?.currentTime || 0;
            forceRefreshRef.current = true;
            setAudioError('Refreshing stream session...');
            setRefreshNonce((n) => n + 1);
            return;
          }
          setAudioError('Audio source unavailable.');
        }}
      />

      {showQueue && (
        <div className="border-b border-neutral-800 max-h-64 overflow-y-auto bg-black">
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-neutral-900">
            <span className="text-xs font-medium text-white">
              Queue ({queue.length})
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClearQueue}
                className="text-xs text-neutral-400 hover:text-white"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => setShowQueue(false)}
                className="p-1 text-neutral-400 hover:text-white"
                aria-label="Close queue"
              >
                <ChevronDown className="w-4 h-4" />
              </button>
            </div>
          </div>
          <div className="divide-y divide-neutral-900">
            {queue.map((qItem, idx) => (
              <div
                key={`${qItem.id}-${idx}`}
                className={`flex items-center justify-between px-4 py-2.5 ${
                  idx === currentIndex ? 'bg-neutral-900' : ''
                }`}
              >
                <button
                  type="button"
                  onClick={() => onChangeIndex(idx)}
                  className="text-left flex-1 min-w-0 pr-3"
                >
                  <div className="text-sm text-white truncate">{qItem.title}</div>
                  <div className="text-xs text-neutral-500 truncate">
                    {qItem.authorOrCreator || 'Music'}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => onRemoveFromQueue(idx)}
                  className="p-1.5 text-neutral-500 hover:text-white"
                  aria-label="Remove from queue"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <input
        type="range"
        min={0}
        max={duration || 100}
        value={Math.min(currentTime, duration || 100)}
        onChange={(e) => {
          const val = Number(e.target.value);
          if (audioRef.current) {
            audioRef.current.currentTime = val;
            setCurrentTime(val);
          }
        }}
        aria-label="Seek audio"
        className="w-full block accent-white h-1 bg-neutral-900 cursor-pointer"
      />

      <div className="px-4 py-2.5 flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-white truncate">{track.title}</div>
          <div className="flex items-center gap-2 text-xs text-neutral-500 truncate font-mono-tabular">
            <span className="truncate">
              {audioError || `${formatDuration(currentTime) || '0:00'} / ${formatDuration(duration) || '0:00'}`}
            </span>
            {!userUid && onSignIn && (
              <button
                type="button"
                onClick={onSignIn}
                className="text-white underline hover:text-neutral-200 shrink-0 font-sans"
              >
                Sign in
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={() => currentIndex > 0 && onChangeIndex(currentIndex - 1)}
            disabled={currentIndex === 0}
            className="min-w-[36px] min-h-[36px] rounded-full flex items-center justify-center text-white disabled:opacity-30 hover:bg-neutral-900"
            aria-label="Previous track"
          >
            <SkipBack className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={handleToggle}
            className="min-w-[40px] min-h-[40px] rounded-full bg-white text-black flex items-center justify-center hover:bg-neutral-200"
            aria-label={playing ? 'Pause music' : 'Play music'}
          >
            {playing ? (
              <Pause className="w-4 h-4" fill="#000000" />
            ) : (
              <Play className="w-4 h-4" fill="#000000" />
            )}
          </button>

          <button
            type="button"
            onClick={() => currentIndex < queue.length - 1 && onChangeIndex(currentIndex + 1)}
            disabled={currentIndex >= queue.length - 1}
            className="min-w-[36px] min-h-[36px] rounded-full flex items-center justify-center text-white disabled:opacity-30 hover:bg-neutral-900"
            aria-label="Next track"
          >
            <SkipForward className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setRepeatOne((r) => !r)}
            className={`hidden sm:flex min-w-[36px] min-h-[36px] rounded-full items-center justify-center ${
              repeatOne ? 'bg-white text-black' : 'text-neutral-400 hover:text-white'
            }`}
            aria-label="Repeat track"
          >
            <Repeat className="w-4 h-4" />
          </button>

          <div className="hidden md:flex items-center gap-1.5 px-2">
            <Volume2 className="w-4 h-4 text-neutral-400" />
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              onChange={(e) => {
                const v = Number(e.target.value);
                setVolume(v);
                if (audioRef.current) audioRef.current.volume = v;
              }}
              aria-label="Audio volume"
              className="w-16 accent-white h-1 bg-neutral-800 cursor-pointer"
            />
          </div>

          <button
            type="button"
            onClick={() => setShowQueue((s) => !s)}
            className="min-w-[36px] min-h-[36px] rounded-full flex items-center justify-center text-neutral-400 hover:text-white"
            aria-label="Toggle queue"
          >
            <ListMusic className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => {
              if (sessionIdRef.current) revokeAudioSession(sessionIdRef.current, false);
              onClearQueue();
            }}
            className="min-w-[36px] min-h-[36px] rounded-full flex items-center justify-center text-neutral-400 hover:text-white"
            aria-label="Close audio player"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
};
