import React, { useEffect, useRef, useState } from 'react';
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
import { fetchStreamOnDemand } from '../services/externalStreamStore';
import type { MediaItem } from '../types';

interface MiniAudioPlayerProps {
  queue: MediaItem[];
  currentIndex: number;
  startAtSeconds?: number;
  onChangeIndex: (index: number) => void;
  onRemoveFromQueue: (index: number) => void;
  onClearQueue: () => void;
  onSaveProgress: (item: MediaItem, currentTime: number, duration: number) => void;
}

export const MiniAudioPlayer: React.FC<MiniAudioPlayerProps> = ({
  queue,
  currentIndex,
  startAtSeconds = 0,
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

  const track = queue[currentIndex] || null;
  const directJellyfinUrl =
    track && track.isJellyfin && track.jellyfinStreamUrl ? track.jellyfinStreamUrl : '';

  useEffect(() => {
    setAudioError(null);
    if (!track || !audioRef.current) return;
    const audio = audioRef.current;
    let cancelled = false;

    const loadAudio = async () => {
      let resolvedUrl = directJellyfinUrl;
      let activeRef = track.streamRef;
      let token = '';
      if (!resolvedUrl && auth.currentUser) {
        try {
          token = await auth.currentUser.getIdToken();
        } catch {
          token = '';
        }
      }
      let directFallbackUrl = '';
      if (!resolvedUrl && track.sourceType !== 'embed') {
        const onDemand = await fetchStreamOnDemand(track.id, undefined, token);
        if (onDemand?.streamUrl) directFallbackUrl = onDemand.streamUrl;
        if (onDemand?.streamRef) {
          activeRef = onDemand.streamRef;
        }
      }
      if (!resolvedUrl && !activeRef && !directFallbackUrl && !track.id) {
        if (!cancelled) {
          setAudioError('No extracted stream link found for this audio track yet.');
        }
        return;
      }
      if (!resolvedUrl && (activeRef || track.id)) {
        const probeParams = new URLSearchParams({
          mediaId: track.id,
          category: track.category,
        });
        if (activeRef) probeParams.set('ref', activeRef);
        if (forceRefreshRef.current) {
          probeParams.set('refresh', '1');
          forceRefreshRef.current = false;
        }
        const headers: Record<string, string> = {};
        if (token) headers.Authorization = `Bearer ${token}`;

        const probeRes = await fetch(`/api/stream/probe?${probeParams.toString()}`, { headers });
        const probeData = (await probeRes.json().catch(() => null)) as {
          status?: string;
          streamRef?: string;
          playbackTicket?: string;
          error?: string;
          message?: string;
        } | null;

        if (!probeData) {
          if (probeRes.status === 404 && directFallbackUrl && !/nap\.sleepy\.lat/i.test(directFallbackUrl)) {
            resolvedUrl = directFallbackUrl;
          } else {
            if (!cancelled) {
              setAudioError(`Streaming proxy returned HTTP ${probeRes.status}.`);
            }
            return;
          }
        } else if (!probeRes.ok || probeData.status === 'error' || !probeData.playbackTicket) {
          if (!cancelled) {
            setAudioError(probeData.message || probeData.error || 'Audio source unavailable.');
          }
          return;
        } else {
          const finalRef = probeData.streamRef || activeRef || '';
          const playParams = new URLSearchParams({
            ref: finalRef,
            mediaId: track.id,
            category: track.category,
            pt: probeData.playbackTicket,
          });
          if (token) playParams.set('token', token);
          resolvedUrl = `/api/stream/play?${playParams.toString()}`;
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
        artist: track.authorOrCreator || 'AIT',
        artwork: track.thumbnailUrl ? [{ src: track.thumbnailUrl }] : [],
      });
      navigator.mediaSession.setActionHandler('play', () => {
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
    };
  }, [track?.id, track?.streamRef, directJellyfinUrl, refreshNonce]);

  if (!track) return null;

  const handleToggle = () => {
    const audio = audioRef.current;
    if (!audio) return;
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
          if (!directJellyfinUrl && track.streamRef && autoRecoveryCountRef.current < 2) {
            autoRecoveryCountRef.current += 1;
            resumeAtRef.current = audioRef.current?.currentTime || 0;
            forceRefreshRef.current = true;
            setAudioError('Refreshing expired stream...');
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
          <div className="text-xs text-neutral-500 truncate font-mono-tabular">
            {audioError || `${formatDuration(currentTime) || '0:00'} / ${formatDuration(duration) || '0:00'}`}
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
            onClick={onClearQueue}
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
