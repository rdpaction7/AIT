import React, { useState } from 'react';
import { Bookmark, BookOpen, Film, GraduationCap, Lock, Music, Tv } from 'lucide-react';
import { categoryLabel } from '../lib/validators';
import type { MediaCategory, MediaItem, UserLibraryEntry } from '../types';

interface MediaCardProps {
  item: MediaItem;
  libraryEntry?: UserLibraryEntry;
  onSelect: (mediaId: string) => void;
  onToggleBookmark?: (item: MediaItem) => void;
  isLocked?: boolean;
  requiredTierBadge?: string;
  requiredTierColor?: string;
}

function CategoryGlyph({ category }: { category: MediaCategory }) {
  switch (category) {
    case 'movie':
      return <Film className="w-6 h-6 text-neutral-600" strokeWidth={1.5} />;
    case 'tv_show':
    case 'anime':
      return <Tv className="w-6 h-6 text-neutral-600" strokeWidth={1.5} />;
    case 'music':
      return <Music className="w-6 h-6 text-neutral-600" strokeWidth={1.5} />;
    case 'course':
      return <GraduationCap className="w-6 h-6 text-neutral-600" strokeWidth={1.5} />;
    case 'pdf':
      return <BookOpen className="w-6 h-6 text-neutral-600" strokeWidth={1.5} />;
  }
}

export const MediaCard: React.FC<MediaCardProps> = ({
  item,
  libraryEntry,
  onSelect,
  onToggleBookmark,
  isLocked,
  requiredTierBadge = 'PASS',
  requiredTierColor = '#EAB308',
}) => {
  const [imgFailed, setImgFailed] = useState(false);
  const hasImage = Boolean(item.thumbnailUrl) && !imgFailed;
  const progress = libraryEntry?.progressPercent ?? 0;

  return (
    <div className="group flex flex-col">
      <div className="relative aspect-[4/3] w-full rounded-2xl overflow-hidden border border-neutral-800 bg-neutral-950">
        <button
          type="button"
          onClick={() => onSelect(item.id)}
          className="w-full h-full block text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          aria-label={`Open ${item.title}`}
        >
          {hasImage ? (
            <img
              src={item.thumbnailUrl}
              alt={item.title}
              referrerPolicy="no-referrer"
              loading="lazy"
              onError={() => setImgFailed(true)}
              className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
            />
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center p-3 bg-neutral-950">
              <CategoryGlyph category={item.category} />
              <span className="mt-2 text-[11px] text-neutral-500 text-center line-clamp-2">
                {item.title}
              </span>
            </div>
          )}
        </button>

        {isLocked && (
          <div
            className="absolute top-2 left-2 z-10 flex items-center gap-1 px-2 py-0.5 rounded-lg bg-black/85 backdrop-blur-md border text-[10px] font-black uppercase tracking-wider"
            style={{
              borderColor: `${requiredTierColor}40`,
              color: requiredTierColor,
            }}
          >
            <Lock className="w-3 h-3" />
            <span>{requiredTierBadge}</span>
          </div>
        )}

        {onToggleBookmark && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleBookmark(item);
            }}
            aria-label={libraryEntry?.bookmarked ? 'Remove bookmark' : 'Bookmark item'}
            className="absolute top-2 right-2 min-w-[36px] min-h-[36px] rounded-full bg-black/85 border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900 transition-colors"
          >
            <Bookmark
              className="w-4 h-4"
              strokeWidth={1.75}
              fill={libraryEntry?.bookmarked ? '#ffffff' : 'none'}
            />
          </button>
        )}

        {progress > 0 && progress < 100 && (
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-neutral-800">
            <div
              className="h-full bg-white"
              style={{ width: `${Math.min(100, Math.max(4, progress))}%` }}
            />
          </div>
        )}
      </div>

      <button
        type="button"
        onClick={() => onSelect(item.id)}
        className="mt-2.5 text-left focus-visible:outline-none"
      >
        <h3 className="text-sm font-medium text-white truncate">{item.title}</h3>
        <p className="text-xs text-neutral-500 truncate mt-0.5">
          {categoryLabel(item.category)}
          {item.releaseYear ? ` · ${item.releaseYear}` : ''}
          {item.isJellyfin ? ' · Jellyfin' : ''}
        </p>
      </button>
    </div>
  );
};
