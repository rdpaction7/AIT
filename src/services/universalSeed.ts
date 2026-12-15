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

export interface CatalogStatsSnapshot {
  total: number;
  counts: Record<MediaCategory | 'videos', number>;
  catalogUrl: string;
  mtimeMs: number;
}

const CATALOG_CACHE_NAME = 'ait-catalog-full-v1';

let cachedBundledItems: MediaItem[] | null = null;
let cachedFullItems: MediaItem[] | null = null;
let fullCatalogInFlight: Promise<MediaItem[]> | null = null;
let statsInFlight: Promise<CatalogStatsSnapshot | null> | null = null;

export function normalizeMediaTitleKey(title: string): string {
  return (title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function mapRawEntriesToMediaItems(raw: RawCatalogEntry[]): MediaItem[] {
  const totalCount = raw.length;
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
    viewCount: Math.max(0, totalCount - idx),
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
 * Fetches lightweight dynamic catalog totals + active catalog JSON URL (~150 bytes)
 * so UI category counts reflect the true catalog size (120k today, any future size tomorrow)
 * on first paint before full JSON hydration completes.
 */
export async function fetchCatalogStatsAsync(force = false): Promise<CatalogStatsSnapshot | null> {
  if (!force && statsInFlight) return statsInFlight;
  const run = (async () => {
    const endpoints = ['/data/catalog-stats.json', '/api/catalog/stats'];
    for (const ep of endpoints) {
      try {
        const res = await fetch(ep, { cache: 'no-store' });
        if (!res.ok) continue;
        const data = (await res.json()) as Partial<CatalogStatsSnapshot>;
        if (data && data.counts && typeof data.total === 'number' && data.total > 0) {
          return {
            total: data.total,
            counts: {
              videos: Number(data.counts.videos) || 0,
              movie: Number(data.counts.movie) || 0,
              tv_show: Number(data.counts.tv_show) || 0,
              anime: Number(data.counts.anime) || 0,
              music: Number(data.counts.music) || 0,
              course: Number(data.counts.course) || 0,
              pdf: Number(data.counts.pdf) || 0,
            },
            catalogUrl:
              typeof data.catalogUrl === 'string' && data.catalogUrl.startsWith('/data/')
                ? data.catalogUrl
                : '/data/catalog120000.json',
            mtimeMs: Number(data.mtimeMs) || 0,
          };
        }
      } catch {
        // try next endpoint
      }
    }
    return null;
  })();
  if (!force) {
    statsInFlight = run.finally(() => {
      statsInFlight = null;
    });
    return statsInFlight;
  }
  return run;
}

/**
 * Returns the instant boot catalog items synchronously (or full catalog once hydrated)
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
 * Asynchronously loads the full catalog JSON (cached persistently in Cache Storage keyed by URL + version)
 * with retry support so refreshes hydrate all items instantaneously without re-downloading.
 */
export async function loadFullCatalogAsync(
  catalogUrlHint?: string,
  versionTag?: number | string
): Promise<MediaItem[]> {
  if (cachedFullItems) return cachedFullItems;
  if (fullCatalogInFlight) return fullCatalogInFlight;

  fullCatalogInFlight = (async () => {
    let targetUrl = catalogUrlHint || '';
    let ver = versionTag ?? '';
    if (!targetUrl) {
      const stats = await fetchCatalogStatsAsync().catch(() => null);
      targetUrl = stats?.catalogUrl || '/data/catalog120000.json';
      if (!ver && stats?.mtimeMs) ver = stats.mtimeMs;
    }
    const cacheKey = ver ? `${targetUrl}?v=${ver}` : targetUrl;

    // 1. Fast local hit from Cache Storage on repeat visits / refreshes
    if (typeof window !== 'undefined' && 'caches' in window) {
      try {
        const cache = await window.caches.open(CATALOG_CACHE_NAME);
        const cachedResp = await cache.match(cacheKey);
        if (cachedResp && cachedResp.ok) {
          const raw = (await cachedResp.json()) as RawCatalogEntry[];
          if (Array.isArray(raw) && raw.length > 0) {
            cachedFullItems = mapRawEntriesToMediaItems(raw);
            return cachedFullItems;
          }
        }
      } catch {
        // Cache API unavailable or corrupt entry; fall through to network fetch
      }
    }

    // 2. Network fetch with retries (gzip-compressed by /data/*.json route, with .json.gz fallback)
    const parseCatalogResponse = async (res: Response): Promise<RawCatalogEntry[] | null> => {
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) return null;
      if (res.url.endsWith('.gz') && !res.headers.get('content-encoding') && res.body && 'DecompressionStream' in window) {
        const ds = new DecompressionStream('gzip');
        const decompressed = new Response(res.body.pipeThrough(ds));
        const raw = (await decompressed.json()) as RawCatalogEntry[];
        return Array.isArray(raw) ? raw : null;
      }
      const raw = (await res.json()) as RawCatalogEntry[];
      return Array.isArray(raw) ? raw : null;
    };

    const candidateUrls = targetUrl.endsWith('.json')
      ? [targetUrl, `${targetUrl}.gz`]
      : [targetUrl];

    for (let attempt = 0; attempt < 3; attempt++) {
      for (const fetchUrl of candidateUrls) {
        try {
          const res = await fetch(fetchUrl);
          if (!res.ok) continue;
          const cloneForCache = res.clone();
          const raw = await parseCatalogResponse(res);
          if (!raw || raw.length === 0) continue;
          cachedFullItems = mapRawEntriesToMediaItems(raw);

          if (typeof window !== 'undefined' && 'caches' in window && !fetchUrl.endsWith('.gz')) {
            void window.caches
              .open(CATALOG_CACHE_NAME)
              .then(async (cache) => {
                const keys = await cache.keys();
                for (const k of keys) {
                  if (k.url !== new URL(cacheKey, window.location.origin).href) {
                    await cache.delete(k);
                  }
                }
                await cache.put(cacheKey, cloneForCache);
              })
              .catch(() => {});
          }
          return cachedFullItems;
        } catch {
          // try next candidate or retry
        }
      }
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
    return getBundledCatalogItems();
  })();

  try {
    return await fullCatalogInFlight;
  } finally {
    fullCatalogInFlight = null;
  }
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
