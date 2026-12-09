import popularCatalog3000 from '../data/popularCatalog3000.json';
import {
  batchSaveMediaItems,
  deleteMediaItem,
  fetchAllMediaSourcesAdmin,
  fetchCategories,
  syncGenreCategories,
  type MediaDraftInput,
} from './firestoreService';
import type { MediaItem, MediaSourceSecret } from '../types';

export interface RequestedUniversalMovie {
  tmdbId: number;
  universalUrl: string;
  mediaUrl: string;
  extractedAt?: number;
  fallback: {
    title: string;
    description: string;
    releaseYear: number;
    posterUrl: string;
    durationSeconds: number;
    authorOrCreator: string;
    genres: string[];
    imdbId: string;
  };
}

export interface UniversalSeedSyncSummary {
  added: number;
  updated: number;
  removedDuplicates: number;
  survivingCatalog: MediaItem[];
}

interface RawCatalogMovieEntry {
  tmdbId: number;
  imdbId: string;
  title: string;
  description: string;
  releaseYear: number;
  posterUrl: string;
  durationSeconds: number;
  authorOrCreator: string;
  genres: string[];
  universalUrl: string;
  mediaUrl?: string;
  extractedAt?: number;
}

export const REQUESTED_UNIVERSAL_MOVIES: RequestedUniversalMovie[] = (
  popularCatalog3000 as RawCatalogMovieEntry[]
).map((m) => ({
  tmdbId: m.tmdbId,
  universalUrl: m.universalUrl,
  mediaUrl: m.mediaUrl || '',
  extractedAt: typeof m.extractedAt === 'number' ? m.extractedAt : undefined,
  fallback: {
    title: m.title,
    description: m.description,
    releaseYear: m.releaseYear,
    posterUrl: m.posterUrl,
    durationSeconds: m.durationSeconds,
    authorOrCreator: m.authorOrCreator,
    genres: m.genres,
    imdbId: m.imdbId,
  },
}));

export function normalizeMediaTitleKey(title: string): string {
  return (title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normalizeUniversalUrlKey(url: string): string {
  return (url || '').trim().toLowerCase().replace(/\/+$/, '');
}

function areLikelyDuplicates(
  a: MediaItem,
  b: MediaItem,
  secretsMap: Record<string, MediaSourceSecret>
): boolean {
  if (a.id === b.id) return false;
  if (a.isJellyfin || b.isJellyfin || a.id.startsWith('jf_') || b.id.startsWith('jf_')) {
    return false;
  }

  const aImdb = (a.imdbId || '').trim().toLowerCase();
  const bImdb = (b.imdbId || '').trim().toLowerCase();
  if (aImdb && bImdb) {
    return aImdb === bImdb;
  }

  if (a.tmdbId && b.tmdbId) {
    return a.tmdbId === b.tmdbId;
  }

  const aUniv = normalizeUniversalUrlKey(secretsMap[a.id]?.universalUrl || '');
  const bUniv = normalizeUniversalUrlKey(secretsMap[b.id]?.universalUrl || '');
  if (aUniv && bUniv && aUniv === bUniv) {
    return true;
  }

  if (a.category !== b.category) return false;

  const aTitle = normalizeMediaTitleKey(a.title);
  const bTitle = normalizeMediaTitleKey(b.title);
  if (!aTitle || !bTitle || aTitle !== bTitle) return false;

  if (a.releaseYear && b.releaseYear && Math.abs(a.releaseYear - b.releaseYear) > 1) {
    return false;
  }

  return true;
}

function scoreCanonicalCandidate(
  item: MediaItem,
  secretsMap: Record<string, MediaSourceSecret>
): number {
  const sec = secretsMap[item.id];
  let score = 0;
  if (sec?.mediaUrl) score += 100;
  if (sec?.universalUrl) score += 50;
  if (item.tmdbId) score += 30;
  if (item.imdbId) score += 20;
  if (item.thumbnailUrl) score += 10;
  if (item.description) score += 5;
  score += Math.min(item.viewCount || 0, 500) * 0.01;
  return score;
}

export async function ensureRequestedUniversalMovies(
  catalog: MediaItem[],
  adminUid: string,
  syncExistingStreams = false
): Promise<UniversalSeedSyncSummary> {
  const firestoreItems = catalog.filter((item) => !item.isJellyfin && !item.id.startsWith('jf_'));
  let secretsMap: Record<string, MediaSourceSecret> = {};
  try {
    secretsMap = await fetchAllMediaSourcesAdmin(4000);
  } catch {
    secretsMap = {};
  }

  // 1. Remove duplicate movies in Firestore catalog while keeping the highest-quality canonical doc
  const clusters: MediaItem[][] = [];
  const clusterByImdb = new Map<string, MediaItem[]>();
  const clusterByTmdb = new Map<number, MediaItem[]>();
  const clusterByUniv = new Map<string, MediaItem[]>();
  const clusterByTitle = new Map<string, MediaItem[][]>();

  for (const item of firestoreItems) {
    if (item.isJellyfin || item.id.startsWith('jf_')) {
      clusters.push([item]);
      continue;
    }

    const imdbKey = (item.imdbId || '').trim().toLowerCase();
    const tmdbKey = item.tmdbId ?? null;
    const univKey = normalizeUniversalUrlKey(secretsMap[item.id]?.universalUrl || '');
    const titleKey = `${item.category}:${normalizeMediaTitleKey(item.title)}`;

    let matchedCluster: MediaItem[] | undefined =
      (imdbKey ? clusterByImdb.get(imdbKey) : undefined) ||
      (tmdbKey ? clusterByTmdb.get(tmdbKey) : undefined) ||
      (univKey ? clusterByUniv.get(univKey) : undefined);

    if (!matchedCluster && titleKey.length > item.category.length + 1) {
      const sameTitleClusters = clusterByTitle.get(titleKey);
      if (sameTitleClusters) {
        matchedCluster = sameTitleClusters.find((cluster) =>
          cluster.some((member) => areLikelyDuplicates(member, item, secretsMap))
        );
      }
    }

    if (matchedCluster) {
      matchedCluster.push(item);
      if (imdbKey && !clusterByImdb.has(imdbKey)) clusterByImdb.set(imdbKey, matchedCluster);
      if (tmdbKey && !clusterByTmdb.has(tmdbKey)) clusterByTmdb.set(tmdbKey, matchedCluster);
      if (univKey && !clusterByUniv.has(univKey)) clusterByUniv.set(univKey, matchedCluster);
    } else {
      const nextCluster = [item];
      clusters.push(nextCluster);
      if (imdbKey) clusterByImdb.set(imdbKey, nextCluster);
      if (tmdbKey) clusterByTmdb.set(tmdbKey, nextCluster);
      if (univKey) clusterByUniv.set(univKey, nextCluster);
      if (titleKey.length > item.category.length + 1) {
        const list = clusterByTitle.get(titleKey) || [];
        list.push(nextCluster);
        clusterByTitle.set(titleKey, list);
      }
    }
  }

  let removedDuplicates = 0;
  const survivingCatalog: MediaItem[] = [];
  const mergedSecrets = new Map<
    string,
    Partial<MediaSourceSecret> & { imdbId?: string | null; tmdbId?: number | null }
  >();

  for (const cluster of clusters) {
    if (cluster.length === 1) {
      survivingCatalog.push(cluster[0]);
      continue;
    }

    const sorted = [...cluster].sort(
      (a, b) => scoreCanonicalCandidate(b, secretsMap) - scoreCanonicalCandidate(a, secretsMap)
    );
    const keeper = sorted[0];
    const duplicates = sorted.slice(1);

    let bestImdb = keeper.imdbId || null;
    let bestTmdb = keeper.tmdbId ?? null;
    const keeperSec = secretsMap[keeper.id];
    let bestUniversal = keeperSec?.universalUrl || '';
    let bestMediaUrl = keeperSec?.mediaUrl || '';
    let bestEmbedUrl = keeperSec?.embedUrl || '';
    let bestSubtitleUrl = keeperSec?.subtitleUrl || '';

    for (const dup of duplicates) {
      if (!bestImdb && dup.imdbId) bestImdb = dup.imdbId;
      if (!bestTmdb && dup.tmdbId) bestTmdb = dup.tmdbId;
      const dupSec = secretsMap[dup.id];
      if (!bestUniversal && dupSec?.universalUrl) bestUniversal = dupSec.universalUrl;
      if (!bestMediaUrl && dupSec?.mediaUrl) bestMediaUrl = dupSec.mediaUrl;
      if (!bestEmbedUrl && dupSec?.embedUrl) bestEmbedUrl = dupSec.embedUrl;
      if (!bestSubtitleUrl && dupSec?.subtitleUrl) bestSubtitleUrl = dupSec.subtitleUrl;

      if (removedDuplicates < 100) {
        try {
          await deleteMediaItem(dup.id);
          removedDuplicates += 1;
        } catch (err) {
          console.error(`Failed deleting duplicate media item ${dup.id}:`, err);
        }
      }
    }

    mergedSecrets.set(keeper.id, {
      universalUrl: bestUniversal,
      mediaUrl: bestMediaUrl,
      embedUrl: bestEmbedUrl,
      subtitleUrl: bestSubtitleUrl,
      imdbId: bestImdb,
      tmdbId: bestTmdb,
    });
    survivingCatalog.push({
      ...keeper,
      imdbId: bestImdb,
      tmdbId: bestTmdb,
    });
  }

  // Fast O(1) lookup maps across surviving catalog
  const byImdb = new Map<string, MediaItem>();
  const byTmdb = new Map<number, MediaItem>();
  const byUniv = new Map<string, MediaItem>();
  const byMovieTitle = new Map<string, MediaItem>();
  const usedIds = new Set<string>();

  for (const item of survivingCatalog) {
    usedIds.add(item.id);
    const imdb = (item.imdbId || '').trim().toLowerCase();
    if (imdb && !byImdb.has(imdb)) byImdb.set(imdb, item);
    if (item.tmdbId && !byTmdb.has(item.tmdbId)) byTmdb.set(item.tmdbId, item);
    const univ = normalizeUniversalUrlKey(secretsMap[item.id]?.universalUrl || '');
    if (univ && !byUniv.has(univ)) byUniv.set(univ, item);
    if (item.category === 'movie') {
      const tk = normalizeMediaTitleKey(item.title);
      if (tk && !byMovieTitle.has(tk)) byMovieTitle.set(tk, item);
    }
  }

  // 2. Collect batch updates + all missing movies out of the 3,000-movie catalog
  const batchEntries: Array<{ input: MediaDraftInput; mediaId: string; isNew: boolean }> = [];
  let updatedCount = 0;
  let addedCount = 0;
  const allNewGenres = new Set<string>();

  for (const req of REQUESTED_UNIVERSAL_MOVIES) {
    const reqImdb = req.fallback.imdbId.trim().toLowerCase();
    const reqUniv = normalizeUniversalUrlKey(req.universalUrl);
    const reqTitleKey = normalizeMediaTitleKey(req.fallback.title);

    const existingItem =
      (reqImdb ? byImdb.get(reqImdb) : undefined) ||
      byTmdb.get(req.tmdbId) ||
      (reqUniv ? byUniv.get(reqUniv) : undefined) ||
      (reqTitleKey ? byMovieTitle.get(reqTitleKey) : undefined);

    if (existingItem) {
      const merged = mergedSecrets.get(existingItem.id);
      const sec = secretsMap[existingItem.id];
      const curMediaUrl = (merged?.mediaUrl ?? sec?.mediaUrl ?? '').trim();
      const curUnivUrl = (merged?.universalUrl ?? sec?.universalUrl ?? '').trim();
      const rawUpdatedAt = sec?.updatedAt as { toMillis?: () => number; seconds?: number } | undefined;
      const secUpdatedAtMs =
        typeof rawUpdatedAt?.toMillis === 'function'
          ? rawUpdatedAt.toMillis()
          : typeof rawUpdatedAt?.seconds === 'number'
          ? rawUpdatedAt.seconds * 1000
          : 0;
      const hasNewerWorkflowExtract = Boolean(
        req.mediaUrl &&
          req.extractedAt &&
          curMediaUrl !== req.mediaUrl &&
          req.extractedAt > secUpdatedAtMs
      );
      const hasLegacySheguToken =
        Boolean(req.mediaUrl) &&
        curMediaUrl.includes('hls.shegu.net') &&
        curMediaUrl !== req.mediaUrl;
      const needsSync =
        mergedSecrets.has(existingItem.id) ||
        !curUnivUrl ||
        !existingItem.imdbId ||
        !existingItem.tmdbId ||
        (syncExistingStreams &&
          Boolean(req.mediaUrl) &&
          (!curMediaUrl || hasLegacySheguToken || hasNewerWorkflowExtract));

      if (needsSync) {
        const nextMediaUrl =
          syncExistingStreams &&
          req.mediaUrl &&
          (!curMediaUrl || hasLegacySheguToken || hasNewerWorkflowExtract)
            ? req.mediaUrl
            : curMediaUrl || req.mediaUrl;
        const nextUnivUrl = curUnivUrl || req.universalUrl;

        batchEntries.push({
          mediaId: existingItem.id,
          isNew: false,
          input: {
            id: existingItem.id,
            title: existingItem.title,
            description: existingItem.description || req.fallback.description,
            category: existingItem.category,
            genres: existingItem.genres.length > 0 ? existingItem.genres : req.fallback.genres,
            releaseYear: existingItem.releaseYear ?? req.fallback.releaseYear,
            thumbnailUrl: existingItem.thumbnailUrl || req.fallback.posterUrl,
            sourceType: 'direct',
            mediaUrl: nextMediaUrl,
            embedUrl: merged?.embedUrl ?? sec?.embedUrl ?? '',
            universalUrl: nextUnivUrl,
            subtitleUrl: merged?.subtitleUrl ?? sec?.subtitleUrl ?? '',
            durationSeconds: existingItem.durationSeconds ?? req.fallback.durationSeconds,
            authorOrCreator: existingItem.authorOrCreator || req.fallback.authorOrCreator,
            featured: existingItem.featured,
            externalSourceId: sec?.externalSourceId || '',
            imdbId: existingItem.imdbId || req.fallback.imdbId,
            tmdbId: existingItem.tmdbId ?? req.tmdbId,
            tmdbMediaType: existingItem.tmdbMediaType || 'movie',
          },
        });
        updatedCount += 1;
      }
      continue;
    }

    // Deterministic, Firestore-valid ID prevents creating duplicates if re-run
    const deterministicId = `u_${req.tmdbId}`;
    if (usedIds.has(deterministicId)) continue;
    usedIds.add(deterministicId);

    for (const g of req.fallback.genres) allNewGenres.add(g);

    batchEntries.push({
      mediaId: deterministicId,
      isNew: true,
      input: {
        id: deterministicId,
        title: req.fallback.title,
        description: req.fallback.description,
        category: 'movie',
        genres: req.fallback.genres,
        releaseYear: req.fallback.releaseYear,
        thumbnailUrl: req.fallback.posterUrl,
        sourceType: 'direct',
        mediaUrl: req.mediaUrl,
        embedUrl: '',
        universalUrl: req.universalUrl,
        subtitleUrl: '',
        durationSeconds: req.fallback.durationSeconds,
        authorOrCreator: req.fallback.authorOrCreator,
        featured: false,
        externalSourceId: '',
        imdbId: req.fallback.imdbId,
        tmdbId: req.tmdbId,
        tmdbMediaType: 'movie',
      },
    });
    survivingCatalog.push({
      id: deterministicId,
      title: req.fallback.title,
      description: req.fallback.description,
      category: 'movie',
      genres: req.fallback.genres,
      releaseYear: req.fallback.releaseYear,
      thumbnailUrl: req.fallback.posterUrl,
      sourceType: 'direct',
      streamRef: '',
      hasSubtitle: false,
      durationSeconds: req.fallback.durationSeconds,
      authorOrCreator: req.fallback.authorOrCreator,
      featured: false,
      viewCount: 0,
      imdbId: req.fallback.imdbId,
      tmdbId: req.tmdbId,
      tmdbMediaType: 'movie',
      createdBy: adminUid,
    });
    addedCount += 1;
  }

  if (batchEntries.length > 0) {
    await batchSaveMediaItems(batchEntries, adminUid);
  }

  if (allNewGenres.size > 0) {
    const existingCategories = await fetchCategories().catch(() => []);
    await syncGenreCategories(Array.from(allNewGenres), 'movie', existingCategories).catch(
      () => {}
    );
  }

  return {
    added: addedCount,
    updated: updatedCount,
    removedDuplicates,
    survivingCatalog,
  };
}
