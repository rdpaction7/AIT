import {
  collection,
  deleteDoc,
  doc,
  documentId,
  getCountFromServer,
  getDoc,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type QueryConstraint,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import type { User } from 'firebase/auth';
import {
  ADMIN_EMAILS,
  auth,
  db,
  handleFirestoreError,
  OperationType,
  storage,
} from '../lib/firebase';
import { clampString, generateSafeId, sanitizeUrlOrEmpty, slugify } from '../lib/validators';
import { fetchWith429Retry, safeParseJsonResponse } from '../lib/safeJson';
import type {
  CategoryItem,
  EpisodeItem,
  ExternalSource,
  HomepageConfig,
  JellyfinConfig,
  MediaCategory,
  MediaItem,
  MediaSourceSecret,
  SearchHistoryEntry,
  UserLibraryEntry,
  UserPreferences,
  UserProfile,
} from '../types';

export const DEFAULT_HOMEPAGE_SECTIONS = [
  'featured',
  'continue_watching',
  'recently_added',
  'trending',
  'recommended',
  'movie',
  'tv_show',
  'anime',
  'music',
  'course',
  'pdf',
];

export const DEFAULT_PREFERENCES: UserPreferences = {
  defaultPlaybackSpeed: 1,
  autoplayNext: true,
  preferredQuality: 'auto',
};

export function isVerifiedAdminEmail(user: User | null): boolean {
  const emailLower = (user?.email || '').trim().toLowerCase();
  return Boolean(
    user &&
      user.emailVerified &&
      emailLower &&
      ADMIN_EMAILS.some((adminEmail) => adminEmail.toLowerCase() === emailLower)
  );
}

// --- Server-Side Source Sealing (Opaque streamRef tokens) ---

export async function sealSourceOnServer(payload: {
  mediaUrl: string;
  embedUrl: string;
  subtitleUrl: string;
  universalUrl?: string;
  sourceType: string;
}): Promise<{ streamRef: string; hasSubtitle: boolean }> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Admin authentication required to seal media streams.');
  }
  const idToken = await currentUser.getIdToken();
  const res = await fetchWith429Retry('/api/admin/seal-source', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await safeParseJsonResponse<{
    streamRef?: string;
    hasSubtitle?: boolean;
    error?: string;
  }>(res, 'Failed to seal media stream source.');
  if (!res.ok) {
    throw new Error(data.error || 'Failed to seal media stream source.');
  }
  return {
    streamRef: data.streamRef || '',
    hasSubtitle: Boolean(data.hasSubtitle),
  };
}

export async function sealSourcesBatchOnServer(
  items: Array<{
    id: string;
    mediaUrl: string;
    embedUrl: string;
    subtitleUrl: string;
    universalUrl?: string;
    sourceType: string;
  }>
): Promise<Record<string, { streamRef: string; hasSubtitle: boolean }>> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Admin authentication required to seal media streams.');
  }
  const idToken = await currentUser.getIdToken();
  const res = await fetchWith429Retry('/api/admin/seal-sources-batch', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ items }),
  });
  const data = await safeParseJsonResponse<{
    results?: Record<string, { streamRef: string; hasSubtitle: boolean }>;
    error?: string;
  }>(res, 'Failed to batch seal media stream sources.');
  if (!res.ok) {
    throw new Error(data.error || 'Failed to batch seal media stream sources.');
  }
  return data.results || {};
}

// --- Client-Side Lightweight Catalog Cache (localStorage + in-memory with TTL) ---
const CATALOG_CACHE_KEY = 'ait_catalog_metadata_cache_v2';
const CATALOG_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes TTL

let inMemoryCatalogCache: MediaItem[] | null = null;
let inMemoryCatalogCacheAt = 0;

export function getCachedCatalogMetadata(): MediaItem[] | null {
  const now = Date.now();
  if (inMemoryCatalogCache && now - inMemoryCatalogCacheAt < CATALOG_CACHE_TTL_MS) {
    return inMemoryCatalogCache;
  }
  try {
    const raw = localStorage.getItem(CATALOG_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { cachedAt: number; items: MediaItem[] };
      if (parsed && Array.isArray(parsed.items) && now - parsed.cachedAt < CATALOG_CACHE_TTL_MS) {
        inMemoryCatalogCache = parsed.items;
        inMemoryCatalogCacheAt = parsed.cachedAt;
        return parsed.items;
      }
    }
  } catch {}
  return inMemoryCatalogCache || null;
}

export function setCachedCatalogMetadata(items: MediaItem[]): void {
  const now = Date.now();
  inMemoryCatalogCache = items;
  inMemoryCatalogCacheAt = now;
  try {
    localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify({ cachedAt: now, items }));
  } catch {}
}

export function invalidateCatalogMetadataCache(): void {
  inMemoryCatalogCache = null;
  inMemoryCatalogCacheAt = 0;
  try {
    localStorage.removeItem(CATALOG_CACHE_KEY);
  } catch {}
}

// --- Media Catalog ---

export async function fetchAllMedia(maxItems = 6000, force = false): Promise<MediaItem[]> {
  if (!force) {
    const cached = getCachedCatalogMetadata();
    if (cached && cached.length > 0) {
      return cached;
    }
  }
  const path = 'media';
  try {
    const q = query(collection(db, path), orderBy('createdAt', 'desc'), limit(maxItems));
    const snap = await getDocs(q);
    const items = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MediaItem, 'id'>) }));
    setCachedCatalogMetadata(items);
    return items;
  } catch (error) {
    const fallback = getCachedCatalogMetadata();
    if (fallback && fallback.length > 0) return fallback;
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export function subscribeToCatalog(
  onData: (items: MediaItem[]) => void,
  onError: (error: Error) => void,
  maxItems = 6000
): () => void {
  // Immediately emit cached metadata to avoid blank screen or waiting
  const cached = getCachedCatalogMetadata();
  if (cached && cached.length > 0) {
    onData(cached);
  }

  const path = 'media';
  const q = query(collection(db, path), orderBy('createdAt', 'desc'), limit(maxItems));
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MediaItem, 'id'>) }));
      setCachedCatalogMetadata(items);
      onData(items);
    },
    (err) => {
      onError(err instanceof Error ? err : new Error('Unable to load media catalog.'));
    }
  );
}

export interface MediaPageResult {
  items: MediaItem[];
  cursor: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}

export interface CatalogCounts {
  total: number;
  videos: number;
  movie: number;
  tv_show: number;
  anime: number;
  music: number;
  course: number;
  pdf: number;
}

export async function fetchMediaPage(options?: {
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
  category?: MediaCategory | 'videos';
}): Promise<MediaPageResult> {
  const path = 'media';
  const pageSize = Math.max(1, Math.min(100, options?.pageSize ?? 48));
  const constraints: QueryConstraint[] = [];

  if (options?.category === 'videos') {
    constraints.push(where('category', 'in', ['movie', 'tv_show', 'anime']));
  } else if (options?.category) {
    constraints.push(where('category', '==', options.category));
  } else {
    constraints.push(orderBy('createdAt', 'desc'), orderBy(documentId(), 'desc'));
  }

  if (options?.cursor) {
    constraints.push(startAfter(options.cursor));
  }
  constraints.push(limit(pageSize + 1));

  try {
    const snap = await getDocs(query(collection(db, path), ...constraints));
    const hasMore = snap.docs.length > pageSize;
    const docs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
    const items = docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MediaItem, 'id'>) }));
    const nextCursor = docs.length > 0 ? docs[docs.length - 1] : null;
    return { items, cursor: nextCursor, hasMore };
  } catch (error) {
    // Fallback if composite index on (createdAt, __name__) is absent
    if (!options?.category) {
      try {
        const fbConstraints: QueryConstraint[] = [orderBy('createdAt', 'desc')];
        if (options?.cursor) fbConstraints.push(startAfter(options.cursor));
        fbConstraints.push(limit(pageSize + 1));
        const fbSnap = await getDocs(query(collection(db, path), ...fbConstraints));
        const hasMore = fbSnap.docs.length > pageSize;
        const docs = hasMore ? fbSnap.docs.slice(0, pageSize) : fbSnap.docs;
        const items = docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MediaItem, 'id'>) }));
        const nextCursor = docs.length > 0 ? docs[docs.length - 1] : null;
        return { items, cursor: nextCursor, hasMore };
      } catch (fbErr) {
        handleFirestoreError(fbErr, OperationType.LIST, path);
      }
    }
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function fetchCatalogCounts(): Promise<CatalogCounts> {
  const path = 'media';
  const cats: MediaCategory[] = ['movie', 'tv_show', 'anime', 'music', 'course', 'pdf'];
  try {
    const counts = await Promise.all(
      cats.map(async (cat) => {
        const snap = await getCountFromServer(
          query(collection(db, path), where('category', '==', cat))
        );
        return [cat, snap.data().count] as const;
      })
    );
    const map = Object.fromEntries(counts) as Record<MediaCategory, number>;
    const videos = (map.movie || 0) + (map.tv_show || 0) + (map.anime || 0);
    const total = videos + (map.music || 0) + (map.course || 0) + (map.pdf || 0);
    return {
      total,
      videos,
      movie: map.movie || 0,
      tv_show: map.tv_show || 0,
      anime: map.anime || 0,
      music: map.music || 0,
      course: map.course || 0,
      pdf: map.pdf || 0,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function fetchFeaturedMedia(maxItems = 8): Promise<MediaItem[]> {
  try {
    const snap = await getDocs(
      query(collection(db, 'media'), where('featured', '==', true), limit(maxItems))
    );
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MediaItem, 'id'>) }));
  } catch {
    return [];
  }
}

export async function fetchTrendingMedia(maxItems = 8): Promise<MediaItem[]> {
  try {
    const snap = await getDocs(
      query(
        collection(db, 'media'),
        where('viewCount', '>', 0),
        orderBy('viewCount', 'desc'),
        limit(maxItems)
      )
    );
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MediaItem, 'id'>) }));
  } catch {
    return [];
  }
}

export async function fetchMediaById(mediaId: string): Promise<MediaItem | null> {
  const path = `media/${mediaId}`;
  try {
    const snap = await getDoc(doc(db, 'media', mediaId));
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<MediaItem, 'id'>) };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function fetchMediaByIds(ids: string[]): Promise<MediaItem[]> {
  const uniqueIds = Array.from(new Set(ids.filter((id) => id && !id.startsWith('jf_')))).slice(0, 16);
  if (uniqueIds.length === 0) return [];
  const results = await Promise.all(
    uniqueIds.map((id) => fetchMediaById(id).catch(() => null))
  );
  return results.filter((m): m is MediaItem => Boolean(m));
}

export async function fetchMediaByTmdbId(tmdbId: number): Promise<MediaItem | null> {
  if (!Number.isInteger(tmdbId) || tmdbId < 1) return null;
  const byDeterministic = await fetchMediaById(`u_${tmdbId}`).catch(() => null);
  if (byDeterministic) return byDeterministic;
  try {
    const snap = await getDocs(
      query(collection(db, 'media'), where('tmdbId', '==', tmdbId), limit(1))
    );
    if (snap.empty) return null;
    const d = snap.docs[0];
    return { id: d.id, ...(d.data() as Omit<MediaItem, 'id'>) };
  } catch {
    return null;
  }
}

export async function searchFirestoreMediaByPrefix(
  searchText: string,
  maxItems = 20
): Promise<MediaItem[]> {
  const raw = searchText.trim();
  if (!raw) return [];
  const variants = Array.from(
    new Set([raw, raw.charAt(0).toUpperCase() + raw.slice(1)])
  );
  const found = new Map<string, MediaItem>();
  await Promise.all(
    variants.map(async (prefix) => {
      try {
        const snap = await getDocs(
          query(
            collection(db, 'media'),
            orderBy('title'),
            where('title', '>=', prefix),
            where('title', '<=', `${prefix}\uf8ff`),
            limit(maxItems)
          )
        );
        for (const d of snap.docs) {
          if (!found.has(d.id)) {
            found.set(d.id, { id: d.id, ...(d.data() as Omit<MediaItem, 'id'>) });
          }
        }
      } catch {
        // Ignore transient search errors
      }
    })
  );
  return Array.from(found.values()).slice(0, maxItems);
}

export async function fetchMediaSourceSecret(
  sourceDocId: string
): Promise<MediaSourceSecret | null> {
  const path = `media_sources/${sourceDocId}`;
  try {
    const snap = await getDoc(doc(db, 'media_sources', sourceDocId));
    if (!snap.exists()) return null;
    return snap.data() as MediaSourceSecret;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function fetchAllMediaSourcesAdmin(
  maxItems = 6000
): Promise<Record<string, MediaSourceSecret>> {
  const path = 'media_sources';
  try {
    const snap = await getDocs(query(collection(db, 'media_sources'), limit(maxItems)));
    const result: Record<string, MediaSourceSecret> = {};
    for (const d of snap.docs) {
      result[d.id] = d.data() as MediaSourceSecret;
    }
    return result;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export interface MediaDraftInput {
  id?: string;
  title: string;
  description: string;
  category: MediaItem['category'];
  genres: string[];
  releaseYear: number | null;
  thumbnailUrl: string;
  sourceType: MediaItem['sourceType'];
  mediaUrl: string;
  embedUrl: string;
  universalUrl?: string;
  subtitleUrl: string;
  durationSeconds: number | null;
  authorOrCreator: string;
  featured: boolean;
  externalSourceId?: string;
  imdbId?: string | null;
  tmdbId?: number | null;
  tmdbMediaType?: 'movie' | 'tv' | '';
}

export async function saveMediaItem(
  input: MediaDraftInput,
  adminUid: string
): Promise<string> {
  const isNew = !input.id;
  const mediaId = input.id || generateSafeId('media');
  const path = `media/${mediaId}`;

  const cleanGenres = input.genres
    .map((g) => clampString(g, 50))
    .filter(Boolean)
    .slice(0, 10);

  const cleanYear =
    input.releaseYear && input.releaseYear >= 1888 && input.releaseYear <= 2100
      ? Math.round(input.releaseYear)
      : null;

  const cleanDuration =
    input.durationSeconds && input.durationSeconds >= 0 && input.durationSeconds <= 864000
      ? Math.round(input.durationSeconds)
      : null;

  const cleanMediaUrl = sanitizeUrlOrEmpty(input.mediaUrl, 8192);
  if (input.mediaUrl.trim() && !cleanMediaUrl) {
    throw new Error('Direct stream URL must be a valid http:// or https:// URL.');
  }
  const cleanEmbedUrl = sanitizeUrlOrEmpty(input.embedUrl, 8192);
  if (input.embedUrl.trim() && !cleanEmbedUrl) {
    throw new Error('Embed URL must be a valid http:// or https:// URL.');
  }
  const cleanUniversalUrl = sanitizeUrlOrEmpty(input.universalUrl || '', 8192);
  if ((input.universalUrl || '').trim() && !cleanUniversalUrl) {
    throw new Error('Universal URL must be a valid http:// or https:// URL.');
  }
  const cleanSubtitleUrl = sanitizeUrlOrEmpty(input.subtitleUrl, 8192);
  if (input.subtitleUrl.trim() && !cleanSubtitleUrl) {
    throw new Error('Subtitle URL must be a valid http:// or https:// URL.');
  }
  const rawThumb = input.thumbnailUrl.trim();
  const cleanThumbUrl = rawThumb.startsWith('/') ? clampString(rawThumb, 2048) : sanitizeUrlOrEmpty(rawThumb, 2048);
  if (rawThumb && !cleanThumbUrl) {
    throw new Error('Poster / Thumbnail URL must be a valid http:// or https:// image URL.');
  }
  const cleanImdbId =
    typeof input.imdbId === 'string' && /^tt\d{1,15}$/i.test(input.imdbId.trim())
      ? input.imdbId.trim()
      : null;
  const cleanTmdbId =
    input.tmdbId && Number.isInteger(input.tmdbId) && input.tmdbId >= 1 && input.tmdbId <= 999999999
      ? input.tmdbId
      : null;
  const cleanTmdbMediaType: 'movie' | 'tv' | '' =
    input.tmdbMediaType === 'movie' || input.tmdbMediaType === 'tv' ? input.tmdbMediaType : '';

  const sealed = await sealSourceOnServer({
    mediaUrl: cleanMediaUrl,
    embedUrl: cleanEmbedUrl,
    universalUrl: cleanUniversalUrl,
    subtitleUrl: cleanSubtitleUrl,
    sourceType: input.sourceType,
  });

  try {
    await setDoc(doc(db, 'media_sources', mediaId), {
      mediaUrl: cleanMediaUrl,
      embedUrl: cleanEmbedUrl,
      universalUrl: cleanUniversalUrl,
      subtitleUrl: cleanSubtitleUrl,
      externalSourceId: clampString(input.externalSourceId || '', 128),
      updatedAt: serverTimestamp(),
    });

    if (isNew) {
      await setDoc(doc(db, 'media', mediaId), {
        title: clampString(input.title, 200),
        description: clampString(input.description, 3000),
        category: input.category,
        genres: cleanGenres,
        releaseYear: cleanYear,
        thumbnailUrl: cleanThumbUrl,
        sourceType: input.sourceType,
        streamRef: sealed.streamRef,
        hasSubtitle: sealed.hasSubtitle,
        durationSeconds: cleanDuration,
        authorOrCreator: clampString(input.authorOrCreator, 200),
        featured: Boolean(input.featured),
        viewCount: 0,
        imdbId: cleanImdbId,
        tmdbId: cleanTmdbId,
        tmdbMediaType: cleanTmdbMediaType,
        createdBy: adminUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'media', mediaId), {
        title: clampString(input.title, 200),
        description: clampString(input.description, 3000),
        category: input.category,
        genres: cleanGenres,
        releaseYear: cleanYear,
        thumbnailUrl: cleanThumbUrl,
        sourceType: input.sourceType,
        streamRef: sealed.streamRef,
        hasSubtitle: sealed.hasSubtitle,
        durationSeconds: cleanDuration,
        authorOrCreator: clampString(input.authorOrCreator, 200),
        featured: Boolean(input.featured),
        imdbId: cleanImdbId,
        tmdbId: cleanTmdbId,
        tmdbMediaType: cleanTmdbMediaType,
        updatedAt: serverTimestamp(),
      });
    }
    invalidateCatalogMetadataCache();
    return mediaId;
  } catch (error) {
    handleFirestoreError(error, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function batchSaveMediaItems(
  entries: Array<{ input: MediaDraftInput; mediaId: string; isNew: boolean }>,
  adminUid: string
): Promise<number> {
  if (entries.length === 0) return 0;
  let savedCount = 0;

  // 200 items * 2 writes (media_sources + media) = 400 ops per Firestore writeBatch (limit 500)
  const CHUNK_SIZE = 200;
  for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
    const chunk = entries.slice(i, i + CHUNK_SIZE);
    const sanitized = chunk.map(({ input, mediaId, isNew }) => {
      const cleanGenres = input.genres
        .map((g) => clampString(g, 50))
        .filter(Boolean)
        .slice(0, 10);
      const cleanYear =
        input.releaseYear && input.releaseYear >= 1888 && input.releaseYear <= 2100
          ? Math.round(input.releaseYear)
          : null;
      const cleanDuration =
        input.durationSeconds && input.durationSeconds >= 0 && input.durationSeconds <= 864000
          ? Math.round(input.durationSeconds)
          : null;
      const cleanMediaUrl = sanitizeUrlOrEmpty(input.mediaUrl, 8192);
      const cleanEmbedUrl = sanitizeUrlOrEmpty(input.embedUrl, 8192);
      const cleanUniversalUrl = sanitizeUrlOrEmpty(input.universalUrl || '', 8192);
      const cleanSubtitleUrl = sanitizeUrlOrEmpty(input.subtitleUrl, 8192);
      const rawThumb = input.thumbnailUrl.trim();
      const cleanThumbUrl = rawThumb.startsWith('/')
        ? clampString(rawThumb, 2048)
        : sanitizeUrlOrEmpty(rawThumb, 2048);
      const cleanImdbId =
        typeof input.imdbId === 'string' && /^tt\d{1,15}$/i.test(input.imdbId.trim())
          ? input.imdbId.trim()
          : null;
      const cleanTmdbId =
        input.tmdbId && Number.isInteger(input.tmdbId) && input.tmdbId >= 1 && input.tmdbId <= 999999999
          ? input.tmdbId
          : null;
      const cleanTmdbMediaType: 'movie' | 'tv' | '' =
        input.tmdbMediaType === 'movie' || input.tmdbMediaType === 'tv' ? input.tmdbMediaType : '';

      return {
        mediaId,
        isNew,
        input,
        cleanGenres,
        cleanYear,
        cleanDuration,
        cleanMediaUrl,
        cleanEmbedUrl,
        cleanUniversalUrl,
        cleanSubtitleUrl,
        cleanThumbUrl,
        cleanImdbId,
        cleanTmdbId,
        cleanTmdbMediaType,
      };
    });

    const sealedMap = await sealSourcesBatchOnServer(
      sanitized.map((s) => ({
        id: s.mediaId,
        mediaUrl: s.cleanMediaUrl,
        embedUrl: s.cleanEmbedUrl,
        universalUrl: s.cleanUniversalUrl,
        subtitleUrl: s.cleanSubtitleUrl,
        sourceType: s.input.sourceType,
      }))
    );

    const batch = writeBatch(db);
    for (const s of sanitized) {
      const sealed = sealedMap[s.mediaId] || { streamRef: '', hasSubtitle: Boolean(s.cleanSubtitleUrl) };
      batch.set(doc(db, 'media_sources', s.mediaId), {
        mediaUrl: s.cleanMediaUrl,
        embedUrl: s.cleanEmbedUrl,
        universalUrl: s.cleanUniversalUrl,
        subtitleUrl: s.cleanSubtitleUrl,
        externalSourceId: clampString(s.input.externalSourceId || '', 128),
        updatedAt: serverTimestamp(),
      });

      const mediaDocRef = doc(db, 'media', s.mediaId);
      if (s.isNew) {
        batch.set(mediaDocRef, {
          title: clampString(s.input.title, 200),
          description: clampString(s.input.description, 3000),
          category: s.input.category,
          genres: s.cleanGenres,
          releaseYear: s.cleanYear,
          thumbnailUrl: s.cleanThumbUrl,
          sourceType: s.input.sourceType,
          streamRef: sealed.streamRef,
          hasSubtitle: sealed.hasSubtitle,
          durationSeconds: s.cleanDuration,
          authorOrCreator: clampString(s.input.authorOrCreator, 200),
          featured: Boolean(s.input.featured),
          viewCount: 0,
          imdbId: s.cleanImdbId,
          tmdbId: s.cleanTmdbId,
          tmdbMediaType: s.cleanTmdbMediaType,
          createdBy: adminUid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.update(mediaDocRef, {
          title: clampString(s.input.title, 200),
          description: clampString(s.input.description, 3000),
          category: s.input.category,
          genres: s.cleanGenres,
          releaseYear: s.cleanYear,
          thumbnailUrl: s.cleanThumbUrl,
          sourceType: s.input.sourceType,
          streamRef: sealed.streamRef,
          hasSubtitle: sealed.hasSubtitle,
          durationSeconds: s.cleanDuration,
          authorOrCreator: clampString(s.input.authorOrCreator, 200),
          featured: Boolean(s.input.featured),
          imdbId: s.cleanImdbId,
          tmdbId: s.cleanTmdbId,
          tmdbMediaType: s.cleanTmdbMediaType,
          updatedAt: serverTimestamp(),
        });
      }
    }

    try {
      await batch.commit();
      savedCount += sanitized.length;
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'media');
    }
  }

  if (savedCount > 0) {
    invalidateCatalogMetadataCache();
  }
  return savedCount;
}

export async function deleteMediaItem(mediaId: string): Promise<void> {
  const path = `media/${mediaId}`;
  try {
    const epsSnap = await getDocs(query(collection(db, 'media', mediaId, 'episodes'), limit(150)));
    for (const epDoc of epsSnap.docs) {
      await deleteDoc(doc(db, 'media_sources', epDoc.id)).catch(() => {});
      await deleteDoc(epDoc.ref);
    }
    await deleteDoc(doc(db, 'media_sources', mediaId)).catch(() => {});
    await deleteDoc(doc(db, 'media', mediaId));
    invalidateCatalogMetadataCache();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function incrementMediaViewCount(mediaId: string): Promise<void> {
  if (mediaId.startsWith('jf_')) return;
  const path = `media/${mediaId}`;
  try {
    await updateDoc(doc(db, 'media', mediaId), {
      viewCount: increment(1),
      updatedAt: serverTimestamp(),
    });
  } catch {
    // Non-fatal if unauthenticated or offline; do not interrupt playback
  }
}

// --- Episodes / Tracks / Modules ---

export async function fetchEpisodes(mediaId: string): Promise<EpisodeItem[]> {
  if (mediaId.startsWith('jf_')) return [];
  const path = `media/${mediaId}/episodes`;
  try {
    if (mediaId.startsWith('u_')) {
      const parentSnap = await getDoc(doc(db, 'media', mediaId));
      if (!parentSnap.exists()) return [];
    }
    const q = query(collection(db, 'media', mediaId, 'episodes'), limit(150));
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<EpisodeItem, 'id'>) }))
      .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  } catch (error) {
    const code = (error as { code?: string })?.code || '';
    const msg = error instanceof Error ? error.message : String(error);
    if (code === 'permission-denied' || msg.includes('Missing or insufficient permissions')) {
      return [];
    }
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export interface EpisodeDraftInput {
  id?: string;
  title: string;
  episodeNumber: number;
  seasonNumber: number;
  description: string;
  sourceType: EpisodeItem['sourceType'];
  mediaUrl: string;
  embedUrl: string;
  subtitleUrl: string;
  durationSeconds: number | null;
}

export async function saveEpisodeItem(
  mediaId: string,
  input: EpisodeDraftInput
): Promise<string> {
  const isNew = !input.id;
  const episodeId = input.id || generateSafeId('ep');
  const path = `media/${mediaId}/episodes/${episodeId}`;
  const cleanDuration =
    input.durationSeconds && input.durationSeconds >= 0 && input.durationSeconds <= 864000
      ? Math.round(input.durationSeconds)
      : null;

  const cleanMediaUrl = sanitizeUrlOrEmpty(input.mediaUrl, 8192);
  if (input.mediaUrl.trim() && !cleanMediaUrl) {
    throw new Error('Episode stream URL must be a valid http:// or https:// URL.');
  }
  const cleanEmbedUrl = sanitizeUrlOrEmpty(input.embedUrl, 8192);
  if (input.embedUrl.trim() && !cleanEmbedUrl) {
    throw new Error('Episode embed URL must be a valid http:// or https:// URL.');
  }
  const cleanSubtitleUrl = sanitizeUrlOrEmpty(input.subtitleUrl, 8192);
  if (input.subtitleUrl.trim() && !cleanSubtitleUrl) {
    throw new Error('Episode subtitle URL must be a valid http:// or https:// URL.');
  }

  const sealed = await sealSourceOnServer({
    mediaUrl: cleanMediaUrl,
    embedUrl: cleanEmbedUrl,
    subtitleUrl: cleanSubtitleUrl,
    sourceType: input.sourceType,
  });

  try {
    await setDoc(doc(db, 'media_sources', episodeId), {
      mediaUrl: cleanMediaUrl,
      embedUrl: cleanEmbedUrl,
      subtitleUrl: cleanSubtitleUrl,
      externalSourceId: '',
      updatedAt: serverTimestamp(),
    });

    if (isNew) {
      await setDoc(doc(db, 'media', mediaId, 'episodes', episodeId), {
        title: clampString(input.title, 200),
        episodeNumber: Math.max(1, Math.round(input.episodeNumber)),
        seasonNumber: Math.max(1, Math.round(input.seasonNumber)),
        description: clampString(input.description, 1500),
        sourceType: input.sourceType,
        streamRef: sealed.streamRef,
        hasSubtitle: sealed.hasSubtitle,
        durationSeconds: cleanDuration,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'media', mediaId, 'episodes', episodeId), {
        title: clampString(input.title, 200),
        episodeNumber: Math.max(1, Math.round(input.episodeNumber)),
        seasonNumber: Math.max(1, Math.round(input.seasonNumber)),
        description: clampString(input.description, 1500),
        sourceType: input.sourceType,
        streamRef: sealed.streamRef,
        hasSubtitle: sealed.hasSubtitle,
        durationSeconds: cleanDuration,
        updatedAt: serverTimestamp(),
      });
    }
    return episodeId;
  } catch (error) {
    handleFirestoreError(error, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function deleteEpisodeItem(mediaId: string, episodeId: string): Promise<void> {
  const path = `media/${mediaId}/episodes/${episodeId}`;
  try {
    await deleteDoc(doc(db, 'media_sources', episodeId)).catch(() => {});
    await deleteDoc(doc(db, 'media', mediaId, 'episodes', episodeId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function reSealAllAdminSources(catalog: MediaItem[]): Promise<number> {
  const firestoreItems = catalog.filter((item) => !item.isJellyfin && !item.id.startsWith('jf_'));
  if (firestoreItems.length === 0) return 0;

  const secretsMap = await fetchAllMediaSourcesAdmin(Math.max(6000, firestoreItems.length + 100));
  const pendingUpdates: Array<{
    mediaId: string;
    mediaUrl: string;
    embedUrl: string;
    universalUrl: string;
    subtitleUrl: string;
    sourceType: string;
  }> = [];

  for (const item of firestoreItems) {
    const secret = secretsMap[item.id];
    if (secret && (secret.mediaUrl || secret.embedUrl || secret.universalUrl)) {
      pendingUpdates.push({
        mediaId: item.id,
        mediaUrl: secret.mediaUrl || '',
        embedUrl: secret.embedUrl || '',
        universalUrl: secret.universalUrl || '',
        subtitleUrl: secret.subtitleUrl || '',
        sourceType: item.sourceType,
      });
    }
  }

  let updatedCount = 0;
  const CHUNK_SIZE = 400;
  for (let i = 0; i < pendingUpdates.length; i += CHUNK_SIZE) {
    const chunk = pendingUpdates.slice(i, i + CHUNK_SIZE);
    const sealedMap = await sealSourcesBatchOnServer(
      chunk.map((c) => ({
        id: c.mediaId,
        mediaUrl: c.mediaUrl,
        embedUrl: c.embedUrl,
        universalUrl: c.universalUrl,
        subtitleUrl: c.subtitleUrl,
        sourceType: c.sourceType,
      }))
    );
    const batch = writeBatch(db);
    for (const c of chunk) {
      const sealed = sealedMap[c.mediaId];
      if (!sealed) continue;
      batch.update(doc(db, 'media', c.mediaId), {
        streamRef: sealed.streamRef,
        hasSubtitle: sealed.hasSubtitle,
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
      updatedCount += chunk.length;
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, 'media');
    }
  }

  return updatedCount;
}

// --- Categories & Genres ---

export async function fetchCategories(): Promise<CategoryItem[]> {
  const path = 'categories';
  try {
    const q = query(collection(db, path), limit(100));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<CategoryItem, 'id'>) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export function subscribeToCategories(
  onData: (cats: CategoryItem[]) => void,
  onError?: (error: Error) => void
): () => void {
  const q = query(collection(db, 'categories'), limit(100));
  return onSnapshot(
    q,
    (snap) => {
      onData(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<CategoryItem, 'id'>) })));
    },
    (err) => {
      if (onError) onError(err instanceof Error ? err : new Error('Failed to sync categories.'));
    }
  );
}

export async function saveCategory(
  name: string,
  mediaType: CategoryItem['mediaType'],
  id?: string
): Promise<string> {
  const isNew = !id;
  const catId = id || generateSafeId('cat');
  const path = `categories/${catId}`;
  const cleanName = clampString(name, 80);
  const cleanSlug = slugify(cleanName) || catId.toLowerCase().replace(/[^a-z0-9-]/g, '-');

  try {
    if (isNew) {
      await setDoc(doc(db, 'categories', catId), {
        name: cleanName,
        slug: cleanSlug,
        mediaType,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'categories', catId), {
        name: cleanName,
        slug: cleanSlug,
        mediaType,
        updatedAt: serverTimestamp(),
      });
    }
    return catId;
  } catch (error) {
    handleFirestoreError(error, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function syncGenreCategories(
  genres: string[],
  mediaType: MediaCategory,
  existingCategories: CategoryItem[]
): Promise<void> {
  const seenSlugs = new Set(existingCategories.map((c) => c.slug.toLowerCase()));
  for (const rawGenre of genres.slice(0, 10)) {
    const clean = clampString(rawGenre, 80);
    const slug = slugify(clean);
    if (!clean || !slug || seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    await saveCategory(clean, mediaType).catch(() => {});
  }
}

export async function deleteCategory(categoryId: string): Promise<void> {
  const path = `categories/${categoryId}`;
  try {
    await deleteDoc(doc(db, 'categories', categoryId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// --- External Authorized Content Sources ---

export async function fetchExternalSources(): Promise<ExternalSource[]> {
  const path = 'external_sources';
  try {
    const snap = await getDocs(query(collection(db, path), limit(100)));
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ExternalSource, 'id'>) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveExternalSource(
  input: Omit<ExternalSource, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<string> {
  const isNew = !input.id;
  const sourceId = input.id || generateSafeId('src');
  const path = `external_sources/${sourceId}`;
  try {
    if (isNew) {
      await setDoc(doc(db, 'external_sources', sourceId), {
        name: clampString(input.name, 120),
        baseUrl: sanitizeUrlOrEmpty(input.baseUrl, 500) || clampString(input.baseUrl, 500),
        sourceKind: input.sourceKind,
        enabled: Boolean(input.enabled),
        notes: clampString(input.notes, 500),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'external_sources', sourceId), {
        name: clampString(input.name, 120),
        baseUrl: sanitizeUrlOrEmpty(input.baseUrl, 500) || clampString(input.baseUrl, 500),
        sourceKind: input.sourceKind,
        enabled: Boolean(input.enabled),
        notes: clampString(input.notes, 500),
        updatedAt: serverTimestamp(),
      });
    }
    return sourceId;
  } catch (error) {
    handleFirestoreError(error, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function deleteExternalSource(sourceId: string): Promise<void> {
  const path = `external_sources/${sourceId}`;
  try {
    await deleteDoc(doc(db, 'external_sources', sourceId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// --- Homepage Config ---

export const RADIOACTIVE_EVENT_FLAG = '__event_radioactive_active__';

function normalizeHomepageConfigDoc(raw?: HomepageConfig | null): HomepageConfig {
  const rawSections = Array.isArray(raw?.enabledSections) ? raw!.enabledSections : [];
  const hasFlag = rawSections.includes(RADIOACTIVE_EVENT_FLAG) || Boolean(raw?.radioactiveEvent);
  const cleanSections = rawSections.filter((s) => Boolean(s) && s !== RADIOACTIVE_EVENT_FLAG);
  return {
    featuredIds: Array.isArray(raw?.featuredIds) ? raw!.featuredIds : [],
    enabledSections: cleanSections.length > 0 ? cleanSections : DEFAULT_HOMEPAGE_SECTIONS,
    radioactiveEvent: hasFlag,
    updatedAt: raw?.updatedAt,
  };
}

export async function fetchHomepageConfig(): Promise<HomepageConfig> {
  const path = 'homepage_config/main';
  try {
    const snap = await getDoc(doc(db, 'homepage_config', 'main'));
    if (!snap.exists()) {
      return {
        featuredIds: [],
        enabledSections: DEFAULT_HOMEPAGE_SECTIONS,
        radioactiveEvent: false,
      };
    }
    return normalizeHomepageConfigDoc(snap.data() as HomepageConfig);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export function subscribeToHomepageConfig(
  onData: (cfg: HomepageConfig) => void,
  onError?: (error: Error) => void
): () => void {
  return onSnapshot(
    doc(db, 'homepage_config', 'main'),
    (snap) => {
      if (!snap.exists()) {
        onData({
          featuredIds: [],
          enabledSections: DEFAULT_HOMEPAGE_SECTIONS,
          radioactiveEvent: false,
        });
      } else {
        onData(normalizeHomepageConfigDoc(snap.data() as HomepageConfig));
      }
    },
    (err) => {
      if (onError) onError(err instanceof Error ? err : new Error('Failed to sync homepage config.'));
    }
  );
}

export async function saveHomepageConfig(
  featuredIds: string[],
  enabledSections: string[],
  radioactiveEvent = false
): Promise<void> {
  const path = 'homepage_config/main';
  try {
    const cleanSections = enabledSections
      .filter((s) => Boolean(s) && s !== RADIOACTIVE_EVENT_FLAG)
      .slice(0, 29);
    if (radioactiveEvent) {
      cleanSections.push(RADIOACTIVE_EVENT_FLAG);
    }
    await setDoc(doc(db, 'homepage_config', 'main'), {
      featuredIds: featuredIds.filter(Boolean).slice(0, 100),
      enabledSections: cleanSections,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function setRadioactiveEventStatus(
  enabled: boolean,
  currentConfig?: HomepageConfig
): Promise<void> {
  const featuredIds = Array.isArray(currentConfig?.featuredIds) ? currentConfig.featuredIds : [];
  const enabledSections =
    Array.isArray(currentConfig?.enabledSections) && currentConfig.enabledSections.length > 0
      ? currentConfig.enabledSections
      : DEFAULT_HOMEPAGE_SECTIONS;

  await saveHomepageConfig(featuredIds, enabledSections, Boolean(enabled));
}

// --- User Profiles & Preferences ---

export async function ensureUserProfile(user: User): Promise<UserProfile> {
  const path = `users/${user.uid}`;
  try {
    const refDoc = doc(db, 'users', user.uid);
    const snap = await getDoc(refDoc);
    if (snap.exists()) {
      return snap.data() as UserProfile;
    }
    const newProfile = {
      uid: user.uid,
      email: clampString(user.email || '', 254),
      displayName: clampString(user.displayName || user.email?.split('@')[0] || 'Member', 120),
      photoURL: sanitizeUrlOrEmpty(user.photoURL || '', 2048),
      role: 'member' as const,
      status: 'active' as const,
      preferences: DEFAULT_PREFERENCES,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(refDoc, newProfile);
    const createdSnap = await getDoc(refDoc);
    return createdSnap.data() as UserProfile;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function updateUserProfileSelf(
  uid: string,
  updates: { displayName?: string; preferences?: UserPreferences }
): Promise<void> {
  const path = `users/${uid}`;
  try {
    const payload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };
    if (typeof updates.displayName === 'string') {
      payload.displayName = clampString(updates.displayName, 120);
    }
    if (updates.preferences) {
      payload.preferences = {
        defaultPlaybackSpeed: Math.min(Math.max(updates.preferences.defaultPlaybackSpeed || 1, 0.25), 3),
        autoplayNext: Boolean(updates.preferences.autoplayNext),
        preferredQuality: clampString(updates.preferences.preferredQuality || 'auto', 20),
      };
    }
    await updateDoc(doc(db, 'users', uid), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function fetchAllUsersAdmin(): Promise<UserProfile[]> {
  const path = 'users';
  try {
    const snap = await getDocs(query(collection(db, 'users'), limit(100)));
    return snap.docs.map((d) => d.data() as UserProfile);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function updateUserStatusAdmin(
  uid: string,
  status: 'active' | 'suspended'
): Promise<void> {
  const path = `users/${uid}`;
  try {
    await updateDoc(doc(db, 'users', uid), {
      status,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

// --- User Library (Bookmarks, Favorites, Continue Watching, History) ---

export async function fetchUserLibrary(uid: string): Promise<UserLibraryEntry[]> {
  const path = `users/${uid}/library`;
  try {
    const snap = await getDocs(query(collection(db, 'users', uid, 'library'), limit(200)));
    return snap.docs.map((d) => d.data() as UserLibraryEntry);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function upsertUserLibraryEntry(
  uid: string,
  media: Pick<MediaItem, 'id' | 'title' | 'category' | 'thumbnailUrl'>,
  existingEntry: UserLibraryEntry | undefined,
  patch: Partial<
    Pick<
      UserLibraryEntry,
      | 'bookmarked'
      | 'favorited'
      | 'progressSeconds'
      | 'durationSeconds'
      | 'progressPercent'
      | 'lastEpisodeId'
      | 'lastPage'
      | 'completed'
    >
  > & { markWatched?: boolean }
): Promise<void> {
  const safeMediaId = media.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const path = `users/${uid}/library/${safeMediaId}`;
  try {
    const docRef = doc(db, 'users', uid, 'library', safeMediaId);
    const merged = {
      mediaId: safeMediaId,
      mediaTitle: clampString(media.title, 200),
      mediaCategory: clampString(media.category, 40),
      thumbnailUrl: sanitizeUrlOrEmpty(media.thumbnailUrl, 2048),
      bookmarked: patch.bookmarked ?? existingEntry?.bookmarked ?? false,
      favorited: patch.favorited ?? existingEntry?.favorited ?? false,
      progressSeconds: Math.max(0, patch.progressSeconds ?? existingEntry?.progressSeconds ?? 0),
      durationSeconds: Math.max(0, patch.durationSeconds ?? existingEntry?.durationSeconds ?? 0),
      progressPercent: Math.min(
        100,
        Math.max(0, patch.progressPercent ?? existingEntry?.progressPercent ?? 0)
      ),
      lastEpisodeId: clampString(patch.lastEpisodeId ?? existingEntry?.lastEpisodeId ?? '', 128),
      lastPage: Math.max(0, Math.round(patch.lastPage ?? existingEntry?.lastPage ?? 0)),
      completed: patch.completed ?? existingEntry?.completed ?? false,
      lastWatchedAt: patch.markWatched
        ? serverTimestamp()
        : existingEntry?.lastWatchedAt ?? null,
      updatedAt: serverTimestamp(),
    };
    await setDoc(docRef, merged);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

// --- Search History ---

export async function fetchSearchHistory(uid: string): Promise<SearchHistoryEntry[]> {
  const path = `users/${uid}/search_history`;
  try {
    const q = query(
      collection(db, 'users', uid, 'search_history'),
      orderBy('createdAt', 'desc'),
      limit(20)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<SearchHistoryEntry, 'id'>) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function addSearchHistory(
  uid: string,
  queryText: string,
  category: string
): Promise<void> {
  const clean = clampString(queryText, 200);
  if (!clean) return;
  const entryId = generateSafeId('sh');
  const path = `users/${uid}/search_history/${entryId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'search_history', entryId), {
      query: clean,
      category: clampString(category, 40),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteSearchHistoryEntry(uid: string, entryId: string): Promise<void> {
  const path = `users/${uid}/search_history/${entryId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'search_history', entryId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// --- Jellyfin Integration Config ---

export async function fetchJellyfinConfig(uid: string): Promise<JellyfinConfig | null> {
  const path = `users/${uid}/integrations/jellyfin`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'integrations', 'jellyfin'));
    if (!snap.exists()) return null;
    return snap.data() as JellyfinConfig;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveJellyfinConfig(
  uid: string,
  config: Omit<JellyfinConfig, 'updatedAt'>
): Promise<void> {
  const path = `users/${uid}/integrations/jellyfin`;
  try {
    await setDoc(doc(db, 'users', uid, 'integrations', 'jellyfin'), {
      serverUrl: sanitizeUrlOrEmpty(config.serverUrl, 500) || clampString(config.serverUrl, 500),
      username: clampString(config.username, 120),
      jellyfinUserId: clampString(config.jellyfinUserId, 128),
      serverName: clampString(config.serverName, 120),
      connected: Boolean(config.connected),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function clearJellyfinConfig(uid: string): Promise<void> {
  const path = `users/${uid}/integrations/jellyfin`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'integrations', 'jellyfin'));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// --- Poster Upload (Firebase Storage) ---

export async function uploadPosterImage(file: File): Promise<string> {
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);
  const storageRef = ref(storage, `posters/${Date.now()}_${safeName}`);
  await uploadBytes(storageRef, file, { contentType: file.type || 'image/jpeg' });
  return getDownloadURL(storageRef);
}

export async function toggleMediaFeaturedStatus(mediaId: string, featured: boolean): Promise<void> {
  const path = `media/${mediaId}`;
  try {
    await updateDoc(doc(db, 'media', mediaId), {
      featured: Boolean(featured),
      updatedAt: serverTimestamp(),
    });
    invalidateCatalogMetadataCache();
  } catch {
    try {
      await setDoc(
        doc(db, 'media', mediaId),
        {
          featured: Boolean(featured),
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      invalidateCatalogMetadataCache();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  }
}

