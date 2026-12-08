import { auth } from '../lib/firebase';
import { fetchWith429Retry, safeParseJsonResponse } from '../lib/safeJson';
import type {
  TmdbApiConfig,
  TmdbEpisodePreview,
  TmdbMediaDetails,
  TmdbSearchResult,
} from '../types';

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
 * Parses a TMDB code or URL such as "550", "movie/550", "tv/1399",
 * or "https://www.themoviedb.org/movie/550-fight-club".
 */
export function parseTmdbCodeInput(raw: string): {
  tmdbId: number;
  mediaType?: 'movie' | 'tv';
} | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const id = Number(trimmed);
    return id > 0 ? { tmdbId: id } : null;
  }

  const slashMatch = trimmed.match(/^(movie|tv)\s*[/:\s#-]\s*(\d+)$/i);
  if (slashMatch) {
    return {
      mediaType: slashMatch[1].toLowerCase() === 'tv' ? 'tv' : 'movie',
      tmdbId: Number(slashMatch[2]),
    };
  }

  const urlMatch = trimmed.match(/themoviedb\.org\/(movie|tv)\/(\d+)/i);
  if (urlMatch) {
    return {
      mediaType: urlMatch[1].toLowerCase() === 'tv' ? 'tv' : 'movie',
      tmdbId: Number(urlMatch[2]),
    };
  }

  return null;
}

/**
 * Extracts a TMDB ID and mediaType from Universal URLs such as
 * "https://sleepy.lat/m/3-idiots-20453/w" or "https://sleepy.lat/s/show-1399/w".
 */
export function parseUniversalUrlTmdb(raw: string): {
  tmdbId: number;
  mediaType?: 'movie' | 'tv';
} | null {
  try {
    const u = new URL(raw.trim());
    const mMatch = u.pathname.match(/\/m\/(?:[^/]*-)?(\d{1,10})(?:\/|$)/i);
    if (mMatch) return { tmdbId: Number(mMatch[1]), mediaType: 'movie' };
    const sMatch = u.pathname.match(/\/(?:s|tv)\/(?:[^/]*-)?(\d{1,10})(?:\/|$)/i);
    if (sMatch) return { tmdbId: Number(sMatch[1]), mediaType: 'tv' };
  } catch {}
  return null;
}

export function resolveTmdbPosterUrl(posterPath: string, imageBaseUrl = 'https://image.tmdb.org/t/p/w780'): string {
  const clean = (posterPath || '').trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  return `${imageBaseUrl.replace(/\/+$/, '')}${clean.startsWith('/') ? '' : '/'}${clean}`;
}

export async function searchTmdb(
  config: TmdbApiConfig,
  query: string,
  mediaType: 'multi' | 'movie' | 'tv' = 'multi'
): Promise<TmdbSearchResult[]> {
  const headers = await getAdminAuthHeaders();
  const res = await fetchWith429Retry('/api/tmdb/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      query,
      mediaType,
      endpoint: config.endpoint,
      apiKey: config.apiKey,
    }),
  });
  const data = await safeParseJsonResponse<{ results?: TmdbSearchResult[]; error?: string }>(
    res,
    'TMDB search failed.'
  );
  if (!res.ok) {
    throw new Error(data.error || 'TMDB search failed.');
  }
  return data.results || [];
}

export async function fetchTmdbDetails(
  config: TmdbApiConfig,
  tmdbId: number,
  mediaType: 'auto' | 'movie' | 'tv' = 'auto'
): Promise<TmdbMediaDetails> {
  const headers = await getAdminAuthHeaders();
  const res = await fetchWith429Retry('/api/tmdb/details', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      tmdbId,
      mediaType,
      endpoint: config.endpoint,
      apiKey: config.apiKey,
    }),
  });
  const data = await safeParseJsonResponse<TmdbMediaDetails & { error?: string }>(
    res,
    'Failed to fetch TMDB item details.'
  );
  if (!res.ok) {
    throw new Error(data.error || 'Failed to fetch TMDB item details.');
  }
  return data;
}

export async function fetchTmdbSeasonEpisodes(
  config: TmdbApiConfig,
  tmdbId: number,
  seasonNumber: number
): Promise<TmdbEpisodePreview[]> {
  const headers = await getAdminAuthHeaders();
  const res = await fetchWith429Retry('/api/tmdb/season', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      tmdbId,
      seasonNumber,
      endpoint: config.endpoint,
      apiKey: config.apiKey,
    }),
  });
  const data = await safeParseJsonResponse<{ episodes?: TmdbEpisodePreview[]; error?: string }>(
    res,
    'Failed to fetch TMDB season episodes.'
  );
  if (!res.ok) {
    throw new Error(data.error || 'Failed to fetch TMDB season episodes.');
  }
  return data.episodes || [];
}

export function buildTmdbTemplateUrl(
  templateUrl: string,
  params: {
    tmdbId: number;
    mediaType: 'movie' | 'tv';
    season?: number;
    episode?: number;
  }
): string {
  const clean = templateUrl.trim();
  if (!clean) return '';

  const s = String(params.season || 1);
  const e = String(params.episode || 1);
  const id = String(params.tmdbId);
  const type = params.mediaType;

  if (/\{(?:id|tmdb_id|type|media_type|season|episode)\}/i.test(clean)) {
    return clean
      .replace(/\{(?:id|tmdb_id)\}/gi, id)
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
