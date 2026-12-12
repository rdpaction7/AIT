import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { DocumentData, QueryDocumentSnapshot } from 'firebase/firestore';
import { categoryPluralLabel, formatCompactNumber } from '../lib/validators';
import { fetchMediaPage, searchFirestoreMediaByPrefix } from '../services/firestoreService';
import type { CategoryItem, MediaCategory, MediaItem, UserLibraryEntry } from '../types';
import { CustomSelect } from './CustomSelect';
import { MediaCard } from './MediaCard';

interface CategoryBrowseViewProps {
  category: MediaCategory | 'videos';
  initialGenre?: string;
  catalog: MediaItem[];
  categories: CategoryItem[];
  libraryMap: Record<string, UserLibraryEntry>;
  totalCount?: number;
  expectedCounts?: Record<MediaCategory | 'videos', number>;
  onBack: () => void;
  onSelectMedia: (mediaId: string, candidate?: MediaItem) => void;
  onToggleBookmark?: (item: MediaItem) => void;
  getMediaLock?: (item: MediaItem) => { locked: boolean; badge?: string };
}

type SortOption = 'newest' | 'title' | 'year' | 'popular';

export const CategoryBrowseView: React.FC<CategoryBrowseViewProps> = ({
  category,
  initialGenre,
  catalog,
  categories,
  libraryMap,
  totalCount,
  expectedCounts,
  onBack,
  onSelectMedia,
  onToggleBookmark,
  getMediaLock,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedGenre, setSelectedGenre] = useState<string>(initialGenre || 'all');
  const [sortBy, setSortBy] = useState<SortOption>('newest');
  const [videoSubFilter, setVideoSubFilter] = useState<'all' | 'movie' | 'tv_show' | 'anime'>('all');
  const [visibleCount, setVisibleCount] = useState(48);

  // Firestore cursor-paginated items for this category
  const [pagedItems, setPagedItems] = useState<MediaItem[]>([]);
  const [pageCursor, setPageCursor] = useState<QueryDocumentSnapshot<DocumentData> | null>(null);
  const [hasMorePages, setHasMorePages] = useState(false);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  // Metadata-only search/genre results from server + Firestore prefix query (zero URLs loaded)
  const [remoteFilterItems, setRemoteFilterItems] = useState<MediaItem[]>([]);
  const [loadingRemoteFilter, setLoadingRemoteFilter] = useState(false);

  const effectiveQueryCategory: MediaCategory | 'videos' =
    category === 'videos' && videoSubFilter !== 'all' ? videoSubFilter : category;

  const activeRequestKeyRef = useRef(0);

  useEffect(() => {
    setSelectedGenre(initialGenre || 'all');
    setVisibleCount(48);
  }, [initialGenre, category]);

  useEffect(() => {
    const reqId = ++activeRequestKeyRef.current;
    setPagedItems([]);
    setPageCursor(null);
    setHasMorePages(false);
    setLoadingInitial(true);

    fetchMediaPage({
      pageSize: 48,
      category: effectiveQueryCategory,
    })
      .then((res) => {
        if (activeRequestKeyRef.current !== reqId) return;
        setPagedItems(res.items);
        setPageCursor(res.cursor);
        setHasMorePages(res.hasMore);
      })
      .catch(() => {
        if (activeRequestKeyRef.current !== reqId) return;
        setPagedItems([]);
        setPageCursor(null);
        setHasMorePages(false);
      })
      .finally(() => {
        if (activeRequestKeyRef.current === reqId) {
          setLoadingInitial(false);
        }
      });
  }, [effectiveQueryCategory]);

  // Fetch metadata-only matches across full catalog when searching or filtering by genre
  useEffect(() => {
    const q = searchTerm.trim();
    const hasGenre = selectedGenre !== 'all';
    if (!q && !hasGenre) {
      setRemoteFilterItems([]);
      setLoadingRemoteFilter(false);
      return;
    }

    const supportsCatalogApi =
      effectiveQueryCategory === 'movie' ||
      effectiveQueryCategory === 'tv_show' ||
      effectiveQueryCategory === 'anime' ||
      effectiveQueryCategory === 'videos';

    if (!supportsCatalogApi && !q) {
      setRemoteFilterItems([]);
      return;
    }

    let cancelled = false;
    setLoadingRemoteFilter(true);
    const timer = window.setTimeout(async () => {
      try {
        const tasks: Promise<MediaItem[]>[] = [];
        if (supportsCatalogApi) {
          const params = new URLSearchParams();
          if (q) params.set('q', q);
          params.set('category', effectiveQueryCategory);
          if (hasGenre) params.set('genre', selectedGenre);
          params.set('limit', '80');
          tasks.push(
            fetch(`/api/catalog/search?${params.toString()}`)
              .then((r) => (r.ok ? (r.json() as Promise<{ items?: MediaItem[] }>) : { items: [] }))
              .then((d) => (Array.isArray(d.items) ? d.items : []))
              .catch(() => [])
          );
        }
        if (q) {
          tasks.push(searchFirestoreMediaByPrefix(q, 24).catch(() => []));
        }

        const lists = await Promise.all(tasks);
        if (cancelled) return;
        const merged: MediaItem[] = [];
        const seen = new Set<string>();
        for (const list of lists) {
          for (const item of list) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              merged.push(item);
            }
          }
        }
        setRemoteFilterItems(merged);
      } finally {
        if (!cancelled) setLoadingRemoteFilter(false);
      }
    }, 220);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchTerm, selectedGenre, effectiveQueryCategory]);

  const handleLoadMoreFromServer = useCallback(async () => {
    if (loadingMore || !hasMorePages || !pageCursor) return;
    setLoadingMore(true);
    const reqId = activeRequestKeyRef.current;
    try {
      const res = await fetchMediaPage({
        pageSize: 48,
        cursor: pageCursor,
        category: effectiveQueryCategory,
      });
      if (activeRequestKeyRef.current !== reqId) return;
      setPagedItems((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        const additions = res.items.filter((i) => !seen.has(i.id));
        return [...prev, ...additions];
      });
      setPageCursor(res.cursor);
      setHasMorePages(res.hasMore);
      setVisibleCount((c) => c + 48);
    } catch {
      // ignore transient pagination error
    } finally {
      if (activeRequestKeyRef.current === reqId) {
        setLoadingMore(false);
      }
    }
  }, [loadingMore, hasMorePages, pageCursor, effectiveQueryCategory]);

  const baseItems = useMemo(() => {
    const merged: MediaItem[] = [];
    const seenIds = new Set<string>();
    const seenTmdb = new Set<string>();

    const pushIfNew = (item: MediaItem) => {
      if (category === 'videos') {
        const isVid =
          item.category === 'movie' || item.category === 'tv_show' || item.category === 'anime';
        if (!isVid) return;
        if (videoSubFilter !== 'all' && item.category !== videoSubFilter) return;
      } else if (item.category !== category) {
        return;
      }
      if (seenIds.has(item.id)) return;
      const tmdbKey = item.tmdbId
        ? item.category === 'anime'
          ? `${item.category}:${item.tmdbId}:${item.anilistId || item.malId || item.id}`
          : `${item.category}:${item.tmdbId}`
        : '';
      if (tmdbKey && seenTmdb.has(tmdbKey)) return;
      seenIds.add(item.id);
      if (tmdbKey) seenTmdb.add(tmdbKey);
      merged.push(item);
    };

    // Prioritize full Firestore paged items + pre-loaded catalog items, then metadata-only search hits
    pagedItems.forEach(pushIfNew);
    catalog.forEach(pushIfNew);
    if (searchTerm.trim() || selectedGenre !== 'all') {
      remoteFilterItems.forEach(pushIfNew);
    }
    return merged;
  }, [pagedItems, catalog, remoteFilterItems, category, videoSubFilter, searchTerm, selectedGenre]);

  const availableGenres = useMemo(() => {
    const set = new Set<string>();
    baseItems.forEach((item) => item.genres.forEach((g) => set.add(g)));
    categories
      .filter((c) => c.mediaType === 'all' || c.mediaType === category)
      .forEach((c) => set.add(c.name));
    if (selectedGenre !== 'all') set.add(selectedGenre);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [baseItems, categories, category, selectedGenre]);

  const genreOptions = useMemo(
    () => [
      { value: 'all', label: 'All genres' },
      ...availableGenres.map((g) => ({ value: g, label: g })),
    ],
    [availableGenres]
  );

  const sortOptions = [
    { value: 'newest', label: 'Recently Added' },
    { value: 'popular', label: 'Most Viewed' },
    { value: 'title', label: 'Title A–Z' },
    { value: 'year', label: 'Release Year' },
  ];

  const filteredItems = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const aliases: Record<string, string[]> = {
      funny: ['comedy', 'parody', 'sitcom'],
      scary: ['horror', 'thriller'],
      cartoon: ['animation'],
      love: ['romance'],
      space: ['sci-fi', 'science fiction'],
    };
    const aliasMatches = aliases[q] || [];

    const list = baseItems.filter((item) => {
      if (
        selectedGenre !== 'all' &&
        !item.genres.some((g) => g.toLowerCase() === selectedGenre.toLowerCase())
      ) {
        return false;
      }
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.authorOrCreator.toLowerCase().includes(q) ||
        item.genres.some((g) => {
          const gl = g.toLowerCase();
          return gl.includes(q) || aliasMatches.some((a) => gl.includes(a));
        })
      );
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'title') return a.title.localeCompare(b.title);
      if (sortBy === 'year') return (b.releaseYear || 0) - (a.releaseYear || 0);
      if (sortBy === 'popular') return (b.viewCount || 0) - (a.viewCount || 0);
      return 0;
    });
  }, [baseItems, searchTerm, selectedGenre, sortBy]);

  const hasTextOrGenreFilter = Boolean(searchTerm.trim() || selectedGenre !== 'all');
  const activeExpectedCount =
    !hasTextOrGenreFilter
      ? expectedCounts?.[effectiveQueryCategory] ??
        (category === 'videos' && videoSubFilter === 'all' ? totalCount : totalCount && category !== 'videos' ? totalCount : undefined)
      : undefined;
  const displayCount =
    typeof activeExpectedCount === 'number' && activeExpectedCount > filteredItems.length
      ? activeExpectedCount
      : filteredItems.length;

  const canLoadMoreLocal = filteredItems.length > visibleCount;
  const canLoadMoreRemote = !searchTerm.trim() && selectedGenre === 'all' && hasMorePages;

  return (
    <div className="space-y-6 min-w-0 w-full">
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
            <p className="text-xs text-neutral-500 font-mono-tabular" title={displayCount.toLocaleString()}>
              {formatCompactNumber(displayCount)} {displayCount === 1 ? 'item' : 'items'}
            </p>
          </div>
        </div>
      </div>

      {/* Filters & Sort using minimalist CustomSelect */}
      <div className="flex flex-col sm:flex-row gap-3">
        <input
          type="text"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          placeholder={`Filter ${categoryPluralLabel(category).toLowerCase()}...`}
          className="flex-1 h-11 px-4 rounded-full bg-black border border-neutral-800 text-sm text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-500"
        />
        <CustomSelect
          value={selectedGenre}
          options={genreOptions}
          onChange={setSelectedGenre}
          variant="pill"
          ariaLabel="Filter by genre"
          className="sm:w-44"
        />
        <CustomSelect
          value={sortBy}
          options={sortOptions}
          onChange={(v) => setSortBy(v as SortOption)}
          variant="pill"
          ariaLabel="Sort items"
          className="sm:w-44"
        />
      </div>

      {category === 'videos' && (
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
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

      {loadingInitial && filteredItems.length === 0 ? (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
            <div key={n} className="space-y-2">
              <div className="aspect-[4/3] rounded-2xl bg-neutral-950 border border-neutral-900 animate-pulse" />
              <div className="h-3.5 w-3/4 rounded bg-neutral-950 animate-pulse" />
            </div>
          ))}
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="border border-neutral-800 rounded-2xl p-8 text-center">
          <p className="text-sm text-neutral-400">
            {loadingRemoteFilter
              ? `Searching ${categoryPluralLabel(category).toLowerCase()}...`
              : `No ${categoryPluralLabel(category).toLowerCase()} match your current filter.`}
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
            {filteredItems.slice(0, visibleCount).map((item) => {
              const lock = getMediaLock?.(item);
              return (
                <MediaCard
                  key={item.id}
                  item={item}
                  libraryEntry={libraryMap[item.id]}
                  onSelect={(id) => onSelectMedia(id, item)}
                  onToggleBookmark={onToggleBookmark}
                  isLocked={lock?.locked}
                  requiredTierBadge={lock?.badge}
                />
              );
            })}
          </div>
          {(canLoadMoreLocal || canLoadMoreRemote) && (
            <div className="text-center pt-2">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => {
                  if (canLoadMoreLocal) {
                    setVisibleCount((c) => c + 48);
                  } else {
                    void handleLoadMoreFromServer();
                  }
                }}
                className="h-10 px-6 rounded-full border border-neutral-800 text-xs font-medium text-white hover:bg-neutral-900 disabled:opacity-50"
              >
                {loadingMore ? 'Loading...' : 'Load more'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

