import React, { useMemo, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { categoryPluralLabel } from '../lib/validators';
import type { CategoryItem, MediaCategory, MediaItem, UserLibraryEntry } from '../types';
import { MediaCard } from './MediaCard';

interface CategoryBrowseViewProps {
  category: MediaCategory | 'videos';
  catalog: MediaItem[];
  categories: CategoryItem[];
  libraryMap: Record<string, UserLibraryEntry>;
  onBack: () => void;
  onSelectMedia: (mediaId: string) => void;
  onToggleBookmark?: (item: MediaItem) => void;
}

type SortOption = 'newest' | 'title' | 'year' | 'popular';

export const CategoryBrowseView: React.FC<CategoryBrowseViewProps> = ({
  category,
  catalog,
  categories,
  libraryMap,
  onBack,
  onSelectMedia,
  onToggleBookmark,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedGenre, setSelectedGenre] = useState<string>('all');
  const [sortBy, setSortBy] = useState<SortOption>('newest');
  const [videoSubFilter, setVideoSubFilter] = useState<'all' | 'movie' | 'tv_show' | 'anime'>('all');

  const baseItems = useMemo(() => {
    return catalog.filter((item) => {
      if (category === 'videos') {
        const isVid = item.category === 'movie' || item.category === 'tv_show' || item.category === 'anime';
        if (!isVid) return false;
        if (videoSubFilter !== 'all' && item.category !== videoSubFilter) return false;
        return true;
      }
      return item.category === category;
    });
  }, [catalog, category, videoSubFilter]);

  const availableGenres = useMemo(() => {
    const set = new Set<string>();
    baseItems.forEach((item) => item.genres.forEach((g) => set.add(g)));
    categories
      .filter((c) => c.mediaType === 'all' || c.mediaType === category)
      .forEach((c) => set.add(c.name));
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [baseItems, categories, category]);

  const filteredItems = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const list = baseItems.filter((item) => {
      if (selectedGenre !== 'all' && !item.genres.some((g) => g.toLowerCase() === selectedGenre.toLowerCase())) {
        return false;
      }
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.authorOrCreator.toLowerCase().includes(q)
      );
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'title') return a.title.localeCompare(b.title);
      if (sortBy === 'year') return (b.releaseYear || 0) - (a.releaseYear || 0);
      if (sortBy === 'popular') return (b.viewCount || 0) - (a.viewCount || 0);
      return 0;
    });
  }, [baseItems, searchTerm, selectedGenre, sortBy]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="min-w-[44px] min-h-[44px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900 transition-colors"
            aria-label="Go back"
          >
            <ArrowLeft className="w-5 h-5" strokeWidth={1.75} />
          </button>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-white">
              {categoryPluralLabel(category)}
            </h1>
            <p className="text-xs text-neutral-500 font-mono-tabular">
              {filteredItems.length} {filteredItems.length === 1 ? 'item' : 'items'}
            </p>
          </div>
        </div>
      </div>

      {/* Filters & Sort */}
      <div className="flex flex-col sm:flex-row gap-3">
        <input
          type="text"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          placeholder={`Filter ${categoryPluralLabel(category).toLowerCase()}...`}
          className="flex-1 h-11 px-4 rounded-full bg-black border border-neutral-800 text-sm text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-500"
        />
        <select
          value={selectedGenre}
          onChange={(e) => setSelectedGenre(e.target.value)}
          aria-label="Filter by genre"
          className="h-11 px-4 rounded-full bg-black border border-neutral-800 text-sm text-white focus:outline-none"
        >
          <option value="all">All genres</option>
          {availableGenres.map((g) => (
            <option key={g} value={g}>
              {g}
            </option>
          ))}
        </select>
        <select
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value as SortOption)}
          aria-label="Sort items"
          className="h-11 px-4 rounded-full bg-black border border-neutral-800 text-sm text-white focus:outline-none"
        >
          <option value="newest">Recently Added</option>
          <option value="popular">Most Viewed</option>
          <option value="title">Title A–Z</option>
          <option value="year">Release Year</option>
        </select>
      </div>

      {category === 'videos' && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {(['all', 'movie', 'tv_show', 'anime'] as const).map((sub) => (
            <button
              key={sub}
              type="button"
              onClick={() => setVideoSubFilter(sub)}
              className={`px-4 py-2 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                videoSubFilter === sub
                  ? 'bg-white text-black'
                  : 'bg-black text-neutral-400 border border-neutral-800 hover:text-white'
              }`}
            >
              {sub === 'all' ? 'All Videos' : categoryPluralLabel(sub)}
            </button>
          ))}
        </div>
      )}

      {filteredItems.length === 0 ? (
        <div className="border border-neutral-800 rounded-2xl p-8 text-center">
          <p className="text-sm text-neutral-400">
            No {categoryPluralLabel(category).toLowerCase()} match your current filter.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {filteredItems.map((item) => (
            <MediaCard
              key={item.id}
              item={item}
              libraryEntry={libraryMap[item.id]}
              onSelect={onSelectMedia}
              onToggleBookmark={onToggleBookmark}
            />
          ))}
        </div>
      )}
    </div>
  );
};
