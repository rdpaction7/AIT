import { auth } from '../lib/firebase';
import { fetchWith429Retry, safeParseJsonResponse } from '../lib/safeJson';
import type {
  OmdbApiConfig,
  OmdbEpisodePreview,
  OmdbMediaDetails,
  OmdbSearchResult,
} from '../types';

export const OMDB_API_CONFIG: OmdbApiConfig = {
  apiKey: '493ad2ce',
  apiKeys: ['493ad2ce', '74ec3cf3', 'e6de6623'],
  endpoint: 'https://www.omdbapi.com/',
};

async function getAdminAuthHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Admin authentication required.');
  }
  const idToken = await user.getIdToken();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${idToken}`,
  };
}

/**
 * Parses user input to determine if it is an IMDb ID (e.g. "tt1375666",
 * "https://www.imdb.com/title/tt1375666/") or a title query (e.g. "Inception").
 */
export function parseImdbInput(raw: string): {
  imdbId?: string;
  title?: string;
} | null {
  const clean = raw.trim();
  if (!clean) return null;

  // Direct IMDb ID (e.g. tt1234567) or IMDb title URL
  const match = clean.match(/(?:imdb\.com\/title\/)?(tt\d{5,12})/i);
  if (match) {
    return { imdbId: match[1].toLowerCase() };
  }

  // Check if raw is a web URL containing a title slug:
  try {
    const u = new URL(clean);
    const slugMatch = u.pathname.match(/\/(?:m|s|tv)\/([a-z0-9-]+?)(?:-\d{1,10})?(?:\/|$)/i);
    if (slugMatch && slugMatch[1]) {
      const derived = slugMatch[1].replace(/[-_]+/g, ' ').trim();
      if (derived) return { title: derived };
    }
  } catch {}

  return { title: clean };
}

export interface TmdbAutoMagicResponse {
  tmdbId: number;
  tmdbMediaType: 'movie' | 'tv';
  imdbId: string | null;
  title: string;
  description: string;
  releaseYear: number | null;
  posterUrl: string;
  durationSeconds: number | null;
  authorOrCreator: string;
  genres: string[];
  category: 'movie' | 'tv_show' | 'anime';
  totalSeasons: number;
  totalEpisodes?: number | null;
  seasons: Array<{ seasonNumber: number; name: string; episodeCount: number }>;
  matchedFromCatalog?: boolean;
}

export async function lookupTmdbAutoMagicAdmin(
  input: string,
  category: 'auto' | 'movie' | 'tv_show' | 'anime' = 'auto'
): Promise<TmdbAutoMagicResponse> {
  const headers = await getAdminAuthHeaders();
  const res = await fetchWith429Retry('/api/admin/tmdb-lookup', {
    method: 'POST',
    headers,
    body: JSON.stringify({ input: input.trim(), category }),
  });

  const data = await safeParseJsonResponse<TmdbAutoMagicResponse & { error?: string }>(
    res,
    'TMDB Auto-Magic lookup failed.'
  );
  if (!res.ok) {
    throw new Error(data.error || 'TMDB Auto-Magic lookup failed.');
  }
  return data;
}

const seasonEpisodesCache = new Map<string, Promise<import('../types').SeasonEpisodesResponse>>();

export async function fetchSeasonEpisodesPublic(params: {
  tmdbId?: number | null;
  category: string;
  mediaType?: 'movie' | 'tv';
  season?: number;
  imdbId?: string | null;
  anilistId?: number | null;
  malId?: number | null;
  title?: string;
}): Promise<import('../types').SeasonEpisodesResponse> {
  const qs = new URLSearchParams({
    tmdbId: String(params.tmdbId || 0),
    category: params.category,
    mediaType: params.mediaType || (params.category === 'movie' ? 'movie' : 'tv'),
    season: String(Math.max(1, params.season || 1)),
  });
  if (params.imdbId) qs.set('imdbId', params.imdbId);
  if (params.anilistId) qs.set('anilistId', String(params.anilistId));
  if (params.malId) qs.set('malId', String(params.malId));
  if (params.title) qs.set('title', params.title);

  const cacheKey = qs.toString();
  const cached = seasonEpisodesCache.get(cacheKey);
  if (cached) return cached;

  const task = (async () => {
    const res = await fetchWith429Retry(`/api/tmdb/seasons?${cacheKey}`);
    const data = await safeParseJsonResponse<
      import('../types').SeasonEpisodesResponse & { error?: string }
    >(res, 'Unable to load seasons and episodes.');
    if (!res.ok) {
      throw new Error(data.error || 'Unable to load seasons and episodes.');
    }
    return data;
  })().catch((err) => {
    seasonEpisodesCache.delete(cacheKey);
    throw err;
  });

  if (seasonEpisodesCache.size > 100) {
    const firstKey = seasonEpisodesCache.keys().next().value;
    if (firstKey) seasonEpisodesCache.delete(firstKey);
  }
  seasonEpisodesCache.set(cacheKey, task);
  return task;
}

/**
 * Searches OMDb by title and returns list of matching movies/series.
 */
export async function searchOmdb(
  query: string,
  mediaType: 'auto' | 'movie' | 'tv' | 'series' = 'auto'
): Promise<OmdbSearchResult[]> {
  const headers = await getAdminAuthHeaders();
  const omdbType =
    mediaType === 'tv' || mediaType === 'series'
      ? 'series'
      : mediaType === 'movie'
      ? 'movie'
      : '';

  const res = await fetchWith429Retry('/api/omdb/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      query: query.trim(),
      mediaType: omdbType,
    }),
  });

  const data = await safeParseJsonResponse<{ results?: OmdbSearchResult[]; error?: string }>(
    res,
    'OMDb search failed.'
  );
  if (!res.ok) {
    throw new Error(data.error || 'OMDb search failed.');
  }
  return data.results || [];
}

/**
 * Fetches complete details from OMDb by IMDb ID or Title.
 */
export async function fetchOmdbDetails(params: {
  imdbId?: string;
  title?: string;
  mediaType?: 'auto' | 'movie' | 'tv' | 'series';
}): Promise<OmdbMediaDetails> {
  const headers = await getAdminAuthHeaders();
  const omdbType =
    params.mediaType === 'tv' || params.mediaType === 'series'
      ? 'series'
      : params.mediaType === 'movie'
      ? 'movie'
      : '';

  const res = await fetchWith429Retry('/api/omdb/details', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      imdbId: params.imdbId?.trim(),
      title: params.title?.trim(),
      mediaType: omdbType,
    }),
  });

  const data = await safeParseJsonResponse<OmdbMediaDetails & { error?: string }>(
    res,
    'Failed to fetch OMDb details.'
  );
  if (!res.ok) {
    throw new Error(data.error || 'Failed to fetch OMDb details.');
  }
  return data;
}

/**
 * Fetches episodes for a specific season from OMDb by IMDb ID.
 */
export async function fetchOmdbSeasonEpisodes(
  imdbId: string,
  seasonNumber: number
): Promise<OmdbEpisodePreview[]> {
  const headers = await getAdminAuthHeaders();
  const res = await fetchWith429Retry('/api/omdb/season', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      imdbId: imdbId.trim(),
      seasonNumber,
    }),
  });

  const data = await safeParseJsonResponse<{ episodes?: OmdbEpisodePreview[]; error?: string }>(
    res,
    'Failed to fetch OMDb season episodes.'
  );
  if (!res.ok) {
    throw new Error(data.error || 'Failed to fetch OMDb season episodes.');
  }
  return data.episodes || [];
}

/**
 * Builds an embed player URL from template, supporting {id}, {imdb}, {imdb_id}, {type}, {season}, {episode}.
 */
export function buildEmbedTemplateUrl(
  templateUrl: string,
  params: {
    id: string;
    imdbId?: string | null;
    mediaType: 'movie' | 'tv';
    season?: number;
    episode?: number;
  }
): string {
  const clean = templateUrl.trim();
  if (!clean) return '';

  const s = String(params.season || 1);
  const e = String(params.episode || 1);
  const id = params.imdbId || params.id;
  const type = params.mediaType;

  if (/\{(?:id|imdb|imdb_id|tmdb_id|type|media_type|season|episode)\}/i.test(clean)) {
    return clean
      .replace(/\{(?:id|imdb|imdb_id|tmdb_id)\}/gi, id)
      .replace(/\{(?:type|media_type)\}/gi, type)
      .replace(/\{season\}/gi, s)
      .replace(/\{episode\}/gi, e);
  }

  const base = clean.replace(/\/+$/, '');
  if (type === 'tv' && params.season && params.episode) {
    return `${base}/tv/${id}/${s}/${e}`;
  }
  return `${base}/${type}/${id}`;
}
