import popularCatalog5000 from '../data/popularCatalog5000.json';
import { deleteMediaItem } from './firestoreService';
import type { MediaCategory, MediaItem } from '../types';

export interface UniversalSeedSyncSummary {
  added: number;
  updated: number;
  removedDuplicates: number;
  survivingCatalog: MediaItem[];
}

interface RawCatalogEntry {
  id: string;
  tmdbId: number | null;
  tmdbMediaType?: 'movie' | 'tv';
  anilistId?: number | null;
  malId?: number | null;
  imdbId?: string | null;
  title: string;
  description: string;
  releaseYear: number | null;
  posterUrl: string;
  durationSeconds: number | null;
  authorOrCreator: string;
  genres: string[];
  category: MediaCategory;
  totalEpisodes?: number | null;
}

let cachedBundledItems: MediaItem[] | null = null;
let cachedFullItems: MediaItem[] | null = null;
let fullCatalogInFlight: Promise<MediaItem[]> | null = null;

export function normalizeMediaTitleKey(title: string): string {
  return (title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function mapRawEntriesToMediaItems(raw: RawCatalogEntry[]): MediaItem[] {
  return raw.map((entry, idx) => ({
    id: entry.id || `u_${entry.tmdbId || entry.anilistId || entry.malId || idx}_${idx}`,
    title: entry.title,
    description:
      entry.description ||
      (entry.title
        ? `Stream ${entry.title}${entry.releaseYear ? ` (${entry.releaseYear})` : ''} in HD.`
        : ''),
    category: entry.category || 'movie',
    genres: Array.isArray(entry.genres) ? entry.genres : [],
    releaseYear: typeof entry.releaseYear === 'number' ? entry.releaseYear : null,
    thumbnailUrl: entry.posterUrl || '',
    sourceType: 'direct',
    streamRef: '',
    hasSubtitle: entry.category === 'movie' || entry.category === 'tv_show' || entry.category === 'anime',
    durationSeconds: typeof entry.durationSeconds === 'number' ? entry.durationSeconds : null,
    authorOrCreator: entry.authorOrCreator || '',
    featured: idx < 12,
    viewCount: Math.max(0, 120000 - idx),
    imdbId: entry.imdbId || null,
    tmdbId: typeof entry.tmdbId === 'number' ? entry.tmdbId : null,
    tmdbMediaType:
      entry.tmdbMediaType === 'tv' || entry.tmdbMediaType === 'movie'
        ? entry.tmdbMediaType
        : entry.category === 'tv_show'
        ? 'tv'
        : 'movie',
    anilistId: typeof entry.anilistId === 'number' ? entry.anilistId : null,
    malId: typeof entry.malId === 'number' ? entry.malId : null,
    totalEpisodes: typeof entry.totalEpisodes === 'number' ? entry.totalEpisodes : null,
    createdBy: 'system',
  }));
}

/**
 * Returns the instant boot catalog items synchronously (or full 120,000 catalog once hydrated)
 * with zero Firestore write quota usage.
 */
export function getBundledCatalogItems(): MediaItem[] {
  if (cachedFullItems) return cachedFullItems;
  if (cachedBundledItems) return cachedBundledItems;

  const raw = popularCatalog5000 as RawCatalogEntry[];
  cachedBundledItems = mapRawEntriesToMediaItems(raw);
  return cachedBundledItems;
}

/**
 * Asynchronously fetches the full 120,000-item catalog JSON from static /data/catalog120000.json
 * after initial first paint so the JS bundle stays lean and startup remains instantaneous.
 */
export async function loadFullCatalogAsync(): Promise<MediaItem[]> {
  if (cachedFullItems) return cachedFullItems;
  if (fullCatalogInFlight) return fullCatalogInFlight;

  fullCatalogInFlight = (async () => {
    try {
      const res = await fetch('/data/catalog120000.json');
      if (!res.ok) return getBundledCatalogItems();
      const raw = (await res.json()) as RawCatalogEntry[];
      if (!Array.isArray(raw) || raw.length === 0) {
        return getBundledCatalogItems();
      }
      cachedFullItems = mapRawEntriesToMediaItems(raw);
      return cachedFullItems;
    } catch {
      return getBundledCatalogItems();
    } finally {
      fullCatalogInFlight = null;
    }
  })();

  return fullCatalogInFlight;
}

/**
 * Merges Firestore-persisted custom/admin items on top of bundled catalog items.
 * Firestore items win on ID or (category + tmdbId) collision so admin edits, custom posters,
 * featured flags, and manual streams always override bundled defaults without duplicating rows.
 */
export function mergeCatalogWithFirestore(
  bundled: MediaItem[],
  firestoreItems: MediaItem[]
): MediaItem[] {
  if (!firestoreItems || firestoreItems.length === 0) return bundled;

  const byId = new Map<string, MediaItem>();
  const byCategoryTmdb = new Map<string, MediaItem>();

  for (const item of firestoreItems) {
    byId.set(item.id, item);
    if (item.tmdbId) {
      byCategoryTmdb.set(`${item.category}:${item.tmdbId}`, item);
    }
  }

  const merged: MediaItem[] = [];
  const consumedFirestoreIds = new Set<string>();

  for (const fsItem of firestoreItems) {
    merged.push(fsItem);
    consumedFirestoreIds.add(fsItem.id);
  }

  for (const bItem of bundled) {
    if (byId.has(bItem.id)) {
      const override = byId.get(bItem.id)!;
      if (!override.anilistId && bItem.anilistId) {
        override.anilistId = bItem.anilistId;
      }
      if (!override.malId && bItem.malId) {
        override.malId = bItem.malId;
      }
      if (!override.totalEpisodes && bItem.totalEpisodes) {
        override.totalEpisodes = bItem.totalEpisodes;
      }
      if (!override.tmdbMediaType && bItem.tmdbMediaType) {
        override.tmdbMediaType = bItem.tmdbMediaType;
      }
      continue;
    }

    if (bItem.tmdbId) {
      const key = `${bItem.category}:${bItem.tmdbId}`;
      const match = byCategoryTmdb.get(key);
      const animeConflict =
        bItem.category === 'anime' &&
        match &&
        ((bItem.anilistId && match.anilistId && bItem.anilistId !== match.anilistId) ||
          (bItem.malId && match.malId && bItem.malId !== match.malId));
      if (match && !animeConflict && consumedFirestoreIds.has(match.id)) {
        if (!match.anilistId && bItem.anilistId) match.anilistId = bItem.anilistId;
        if (!match.malId && bItem.malId) match.malId = bItem.malId;
        if (!match.totalEpisodes && bItem.totalEpisodes) match.totalEpisodes = bItem.totalEpisodes;
        continue;
      }
    }

    merged.push(bItem);
  }

  return merged;
}

/**
 * Lightweight deduplication cleanup for Firestore-stored items only.
 */
export async function ensureRequestedUniversalMovies(
  catalog: MediaItem[],
  _adminUid: string,
  _syncExistingStreams = false
): Promise<UniversalSeedSyncSummary> {
  const bundled = getBundledCatalogItems();
  const firestoreOnly = catalog.filter(
    (item) =>
      !item.isJellyfin &&
      !item.id.startsWith('jf_') &&
      item.createdBy !== 'system'
  );

  const seenByKey = new Map<string, MediaItem>();
  let removedDuplicates = 0;
  const survivingFirestore: MediaItem[] = [];

  for (const item of firestoreOnly) {
    const key = item.tmdbId
      ? `${item.category}:tmdb:${item.tmdbId}`
      : item.imdbId
      ? `${item.category}:imdb:${item.imdbId.toLowerCase()}`
      : `${item.category}:title:${normalizeMediaTitleKey(item.title)}:${item.releaseYear || ''}`;

    const existing = seenByKey.get(key);
    if (existing && existing.id !== item.id && removedDuplicates < 50) {
      try {
        await deleteMediaItem(item.id);
        removedDuplicates += 1;
        continue;
      } catch {
        // Keep item if delete fails
      }
    } else if (!existing) {
      seenByKey.set(key, item);
    }
    survivingFirestore.push(item);
  }

  return {
    added: 0,
    updated: 0,
    removedDuplicates,
    survivingCatalog: mergeCatalogWithFirestore(bundled, survivingFirestore),
  };
}
