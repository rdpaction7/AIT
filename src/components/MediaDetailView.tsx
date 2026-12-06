import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Bookmark, BookOpen, Crown, Heart, ListMusic, Lock, Play } from 'lucide-react';
import { fetchEpisodes } from '../services/firestoreService';
import { categoryLabel, formatDuration } from '../lib/validators';
import type { EpisodeItem, MediaItem, PremiumTier, UserLibraryEntry } from '../types';
import { MediaCard } from './MediaCard';

interface MediaDetailViewProps {
  item: MediaItem;
  catalog: MediaItem[];
  libraryEntry?: UserLibraryEntry;
  onBack: () => void;
  onPlay: (mediaId: string, episodeId?: string) => void;
  onSelectRelated: (mediaId: string) => void;
  onToggleBookmark?: (item: MediaItem) => void;
  onToggleFavorite?: (item: MediaItem) => void;
  onAddToQueue?: (item: MediaItem) => void;
  isLocked?: boolean;
  requiredTier?: PremiumTier;
  onUnlockTier?: (tier: PremiumTier) => void;
}

export const MediaDetailView: React.FC<MediaDetailViewProps> = ({
  item,
  catalog,
  libraryEntry,
  onBack,
  onPlay,
  onSelectRelated,
  onToggleBookmark,
  onToggleFavorite,
  onAddToQueue,
  isLocked,
  requiredTier,
  onUnlockTier,
}) => {
  const [episodes, setEpisodes] = useState<EpisodeItem[]>([]);
  const [loadingEpisodes, setLoadingEpisodes] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    let active = true;
    if (
      item.category === 'tv_show' ||
      item.category === 'anime' ||
      item.category === 'course' ||
      item.category === 'music'
    ) {
      setLoadingEpisodes(true);
      fetchEpisodes(item.id)
        .then((list) => {
          if (active) setEpisodes(list);
        })
        .catch(() => {
          if (active) setEpisodes([]);
        })
        .finally(() => {
          if (active) setLoadingEpisodes(false);
        });
    } else {
      setEpisodes([]);
    }
    return () => {
      active = false;
    };
  }, [item.id, item.category]);

  const related = useMemo(() => {
    return catalog
      .filter(
        (other) =>
          other.id !== item.id &&
          (other.category === item.category ||
            other.genres.some((g) => item.genres.includes(g)))
      )
      .slice(0, 4);
  }, [catalog, item]);

  const isPdf = item.category === 'pdf' || item.sourceType === 'pdf';
  const hasResume = Boolean(
    libraryEntry && libraryEntry.progressPercent > 0 && !libraryEntry.completed
  );

  return (
    <div className="space-y-8" onContextMenu={(e) => e.preventDefault()}>
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onBack}
          className="min-w-[44px] min-h-[44px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900 transition-colors"
          aria-label="Go back"
        >
          <ArrowLeft className="w-5 h-5" strokeWidth={1.75} />
        </button>
        <span className="text-sm text-neutral-400 truncate">{categoryLabel(item.category)}</span>
      </div>

      {/* Main Details Split */}
      <div className="grid grid-cols-1 md:grid-cols-12 gap-6 items-start">
        <div className="md:col-span-5">
          <div className="aspect-[4/3] w-full rounded-2xl overflow-hidden border border-neutral-800 bg-neutral-950">
            {item.thumbnailUrl && !imgFailed ? (
              <img
                src={item.thumbnailUrl}
                alt={item.title}
                referrerPolicy="no-referrer"
                onError={() => setImgFailed(true)}
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full flex items-center justify-center p-6 text-neutral-500 text-sm text-center">
                {item.title}
              </div>
            )}
          </div>
        </div>

        <div className="md:col-span-7 space-y-4">
          <div>
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-white">
              {item.title}
            </h1>
            <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-400 mt-2">
              <span>{categoryLabel(item.category)}</span>
              {item.releaseYear && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">{item.releaseYear}</span>
                </>
              )}
              {item.authorOrCreator && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{item.authorOrCreator}</span>
                </>
              )}
              {item.durationSeconds ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">{formatDuration(item.durationSeconds)}</span>
                </>
              ) : null}
              {item.genres.length > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{item.genres.join(', ')}</span>
                </>
              )}
            </div>
          </div>

          <p className="text-sm text-neutral-300 leading-relaxed whitespace-pre-line">
            {item.description || 'No description provided.'}
          </p>

          <div className="text-xs text-neutral-500">
            Playback:{' '}
            <span className="text-neutral-300">
              {item.sourceType === 'embed'
                ? 'Protected Embed Stream'
                : item.sourceType === 'pdf'
                ? 'Integrated Document Viewer'
                : item.sourceType === 'jellyfin'
                ? 'Jellyfin Stream'
                : 'Progressive Stream'}
            </span>
          </div>

          {isLocked && requiredTier && (
            <div className="p-4 rounded-2xl bg-neutral-950 border border-neutral-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div
                  className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border"
                  style={{
                    backgroundColor: `${requiredTier.color || '#EAB308'}15`,
                    borderColor: `${requiredTier.color || '#EAB308'}40`,
                    color: requiredTier.color || '#EAB308',
                  }}
                >
                  <Crown className="w-5 h-5" />
                </div>
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-white">
                      Requires {requiredTier.name}
                    </span>
                    <span
                      className="text-[10px] font-black px-1.5 py-0.2 rounded uppercase"
                      style={{
                        backgroundColor: `${requiredTier.color || '#EAB308'}20`,
                        color: requiredTier.color || '#EAB308',
                      }}
                    >
                      {requiredTier.badge}
                    </span>
                  </div>
                  <p className="text-xs text-neutral-400">
                    Watch {requiredTier.adsRequired} verified ads to unlock full HD playback for {requiredTier.validityDuration} {requiredTier.validityUnit}.
                  </p>
                </div>
              </div>

              {onUnlockTier && (
                <button
                  type="button"
                  onClick={() => onUnlockTier(requiredTier)}
                  className="px-5 py-2.5 rounded-xl text-xs font-bold text-black bg-white hover:bg-neutral-200 transition-colors shadow-md shrink-0 inline-flex items-center gap-2"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Watch Ads to Unlock ({requiredTier.adsRequired})</span>
                </button>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              onClick={() => onPlay(item.id, libraryEntry?.lastEpisodeId || episodes[0]?.id)}
              className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 transition-colors flex items-center gap-2"
            >
              {isPdf ? (
                <BookOpen className="w-4 h-4" strokeWidth={1.75} />
              ) : (
                <Play className="w-4 h-4" strokeWidth={1.75} fill="#000000" />
              )}
              <span>
                {isPdf
                  ? libraryEntry?.lastPage
                    ? `Resume Reading (p. ${libraryEntry.lastPage})`
                    : 'Read Document'
                  : hasResume
                  ? `Resume (${Math.round(libraryEntry?.progressPercent || 0)}%)`
                  : item.category === 'music'
                  ? 'Listen Now'
                  : 'Watch Now'}
              </span>
            </button>

            {item.category === 'music' && onAddToQueue && (
              <button
                type="button"
                onClick={() => onAddToQueue(item)}
                className="h-11 px-4 rounded-full border border-neutral-800 text-white text-sm hover:bg-neutral-900 transition-colors flex items-center gap-2"
              >
                <ListMusic className="w-4 h-4" strokeWidth={1.75} />
                <span>Add to Queue</span>
              </button>
            )}

            {onToggleBookmark && (
              <button
                type="button"
                onClick={() => onToggleBookmark(item)}
                aria-label="Toggle bookmark"
                className={`h-11 px-4 rounded-full border text-sm transition-colors flex items-center gap-2 ${
                  libraryEntry?.bookmarked
                    ? 'border-white bg-white text-black'
                    : 'border-neutral-800 text-white hover:bg-neutral-900'
                }`}
              >
                <Bookmark
                  className="w-4 h-4"
                  strokeWidth={1.75}
                  fill={libraryEntry?.bookmarked ? '#000000' : 'none'}
                />
                <span>{libraryEntry?.bookmarked ? 'Bookmarked' : 'Bookmark'}</span>
              </button>
            )}

            {onToggleFavorite && (
              <button
                type="button"
                onClick={() => onToggleFavorite(item)}
                aria-label="Toggle favorite"
                className={`h-11 w-11 rounded-full border flex items-center justify-center transition-colors ${
                  libraryEntry?.favorited
                    ? 'border-white bg-white text-black'
                    : 'border-neutral-800 text-white hover:bg-neutral-900'
                }`}
              >
                <Heart
                  className="w-4 h-4"
                  strokeWidth={1.75}
                  fill={libraryEntry?.favorited ? '#000000' : 'none'}
                />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Episodes / Tracks / Course Modules */}
      {(loadingEpisodes || episodes.length > 0) && (
        <section className="space-y-3 pt-2 border-t border-neutral-900">
          <h2 className="text-base font-semibold text-white">
            {item.category === 'course'
              ? 'Lessons'
              : item.category === 'music'
              ? 'Tracks'
              : 'Episodes'}
          </h2>
          {loadingEpisodes ? (
            <div className="space-y-2">
              <div className="h-14 rounded-xl bg-neutral-950 border border-neutral-900 animate-pulse" />
              <div className="h-14 rounded-xl bg-neutral-950 border border-neutral-900 animate-pulse" />
            </div>
          ) : (
            <div className="divide-y divide-neutral-900 border border-neutral-800 rounded-2xl overflow-hidden">
              {episodes.map((ep) => (
                <button
                  key={ep.id}
                  type="button"
                  onClick={() => onPlay(item.id, ep.id)}
                  className="w-full px-4 py-3.5 text-left flex items-center justify-between gap-4 hover:bg-neutral-950 transition-colors"
                >
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-white truncate">
                      <span className="font-mono-tabular text-neutral-500 mr-2">
                        S{ep.seasonNumber}·E{ep.episodeNumber}
                      </span>
                      {ep.title}
                    </div>
                    {ep.description && (
                      <p className="text-xs text-neutral-500 truncate mt-0.5">{ep.description}</p>
                    )}
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    {ep.durationSeconds ? (
                      <span className="text-xs font-mono-tabular text-neutral-500">
                        {formatDuration(ep.durationSeconds)}
                      </span>
                    ) : null}
                    <Play className="w-4 h-4 text-white" strokeWidth={1.75} />
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Related Content */}
      {related.length > 0 && (
        <section className="space-y-3 pt-2 border-t border-neutral-900">
          <h2 className="text-base font-semibold text-white">Related</h2>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {related.map((rel) => (
              <MediaCard
                key={rel.id}
                item={rel}
                onSelect={onSelectRelated}
                onToggleBookmark={onToggleBookmark}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
