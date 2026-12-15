/**
 * Server 2 Anime Engine (ryanwtf7/hianime-api architecture) & Jikan v4 Metadata (`md`) Resolver.
 * Runs strictly on the server; upstream stream/embed URLs never leave the backend.
 */
import type { SafeUrlValidator } from './vumetoEngine.ts';
import type { MediaCategory } from '../src/types.ts';

const _env = typeof process !== 'undefined' && process.env ? process.env : undefined;
const JIKAN_BASE = (_env?.JIKAN_API_BASE || 'https://api.jikan.moe/v4').replace(/\/+$/, '');
const HIANIME_BASE = (_env?.HIANIME_BASE_URL || 'https://zanix.tr').replace(/\/+$/, '');
const HIANIME_API_URL = (_env?.HIANIME_API_URL || '').replace(/\/+$/, '');
const ANIZIP_BASE = 'https://api.ani.zip';
const ANILIST_GRAPHQL = 'https://graphql.anilist.co';
const KITSU_BASE = 'https://kitsu.io/api/edge';
const ANIEMBED_BASE = 'https://aniembed.se';
const ANIMEX_API_BASE = 'https://pp.animex.one';

const FIREFOX_UA =
  'Mozilla/5.0 (X11; Linux x86_64; rv:122.0) Gecko/20100101 Firefox/122.0';
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface HiAnimeStreamResult {
  url: string;
  format: 'hls' | 'mp4';
  headers: Record<string, string>;
  subtitleUrl?: string;
  durationSeconds?: number | null;
  provider: string;
}

export interface AnimeCrossIds {
  anilistId: number | null;
  malId: number | null;
  tmdbId: number | null;
  imdbId: string;
  kitsuId: number | null;
  episodeCount: number | null;
  episodesMap?: Record<
    string,
    {
      episodeNumber?: number;
      seasonNumber?: number;
      title?: { en?: string; 'x-jat'?: string; ja?: string };
      overview?: string;
      summary?: string;
      runtime?: number;
      length?: number;
    }
  >;
}

export interface JikanAnimeMetadata {
  malId: number | null;
  anilistId: number | null;
  tmdbId: number | null;
  imdbId: string;
  title: string;
  description: string;
  releaseYear: number | null;
  posterUrl: string;
  durationSeconds: number | null;
  authorOrCreator: string;
  category: MediaCategory;
  genres: string[];
  totalEpisodes: number | null;
  mediaFormat: 'movie' | 'tv';
}

export interface JikanEpisodeSummary {
  episodeNumber: number;
  seasonNumber: number;
  title: string;
  description: string;
  durationSeconds: number | null;
}

const crossIdCache = new Map<string, { value: AnimeCrossIds; cachedAt: number }>();
const jikanMetaCache = new Map<string, { value: JikanAnimeMetadata; cachedAt: number }>();
const jikanEpisodesCache = new Map<string, { value: JikanEpisodeSummary[]; cachedAt: number }>();
const hianimeStreamCache = new Map<string, { value: HiAnimeStreamResult; cachedAt: number }>();

const META_TTL_MS = 30 * 60 * 1000;
const STREAM_TTL_MS = 4 * 60 * 1000;

function trimCache<K, V>(map: Map<K, V>, max = 400) {
  if (map.size <= max) return;
  const excess = map.size - max;
  let removed = 0;
  for (const k of map.keys()) {
    map.delete(k);
    removed += 1;
    if (removed >= excess) break;
  }
}

function stripTags(raw: string): string {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseJikanDurationSeconds(raw: string | undefined): number | null {
  if (!raw) return null;
  const hr = raw.match(/(\d+)\s*hr/i);
  const min = raw.match(/(\d+)\s*min/i);
  const totalMin = (hr ? Number(hr[1]) * 60 : 0) + (min ? Number(min[1]) : 0);
  return totalMin > 0 ? totalMin * 60 : null;
}

async function fetchJikanJson<T>(endpointPath: string, timeoutMs = 3500): Promise<T | null> {
  try {
    const url = `${JIKAN_BASE}${endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': CHROME_UA,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json().catch(() => null)) as T | null;
  } catch {
    return null;
  }
}

async function fetchAniZipMappings(params: {
  anilistId?: number | null;
  malId?: number | null;
  tmdbId?: number | null;
}): Promise<AnimeCrossIds | null> {
  const qs = new URLSearchParams();
  if (params.anilistId) qs.set('anilist_id', String(params.anilistId));
  else if (params.malId) qs.set('mal_id', String(params.malId));
  else if (params.tmdbId) qs.set('tmdb_id', String(params.tmdbId));
  else return null;

  try {
    const res = await fetch(`${ANIZIP_BASE}/mappings?${qs.toString()}`, {
      headers: { 'User-Agent': CHROME_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as {
      mappings?: {
        anilist_id?: number;
        mal_id?: number;
        themoviedb_id?: number;
        imdb_id?: string;
        kitsu_id?: number;
      };
      episodeCount?: number;
      episodes?: AnimeCrossIds['episodesMap'];
    } | null;

    const m = json?.mappings;
    if (!m) return null;
    return {
      anilistId: Number(m.anilist_id) || params.anilistId || null,
      malId: Number(m.mal_id) || params.malId || null,
      tmdbId: Number(m.themoviedb_id) || params.tmdbId || null,
      imdbId: typeof m.imdb_id === 'string' ? m.imdb_id : '',
      kitsuId: Number(m.kitsu_id) || null,
      episodeCount: Number(json?.episodeCount) || null,
      episodesMap: json?.episodes,
    };
  } catch {
    return null;
  }
}

export async function resolveAnimeCrossIds(params: {
  anilistId?: number | null;
  malId?: number | null;
  tmdbId?: number | null;
  title?: string;
}): Promise<AnimeCrossIds> {
  const cacheKey = `${params.anilistId || 0}:${params.malId || 0}:${params.tmdbId || 0}:${(params.title || '').toLowerCase().trim()}`;
  const cached = crossIdCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < META_TTL_MS) {
    return cached.value;
  }

  let out: AnimeCrossIds = {
    anilistId: params.anilistId || null,
    malId: params.malId || null,
    tmdbId: params.tmdbId || null,
    imdbId: '',
    kitsuId: null,
    episodeCount: null,
  };

  if (params.anilistId || params.malId || params.tmdbId) {
    const az = await fetchAniZipMappings(params);
    if (az) {
      out = {
        ...az,
        anilistId: az.anilistId || out.anilistId,
        malId: az.malId || out.malId,
        tmdbId: az.tmdbId || out.tmdbId,
      };
    }
  }

  if ((!out.anilistId || !out.malId) && params.title) {
    // Try Jikan first for MAL ID, then AniList GraphQL for both AniList + MAL ID
    const jSearch = await fetchJikanJson<{
      data?: Array<{ mal_id?: number; episodes?: number }>;
    }>(`/anime?q=${encodeURIComponent(params.title)}&limit=1`);
    const jHit = jSearch?.data?.[0];
    if (jHit?.mal_id && !out.malId) {
      out.malId = Number(jHit.mal_id);
      if (!out.episodeCount && jHit.episodes) out.episodeCount = Number(jHit.episodes);
    }

    if (!out.anilistId || !out.malId) {
      try {
        const gRes = await fetch(ANILIST_GRAPHQL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            query: `query ($search: String, $id: Int, $idMal: Int) {
              Media(search: $search, id: $id, idMal: $idMal, type: ANIME) {
                id idMal episodes format
              }
            }`,
            variables: {
              ...(out.anilistId ? { id: out.anilistId } : {}),
              ...(out.malId && !out.anilistId ? { idMal: out.malId } : {}),
              ...(!out.anilistId && !out.malId && params.title ? { search: params.title } : {}),
            },
          }),
          signal: AbortSignal.timeout(4500),
        });
        if (gRes.ok) {
          const gJson = (await gRes.json().catch(() => null)) as {
            data?: { Media?: { id?: number; idMal?: number; episodes?: number } };
          } | null;
          const m = gJson?.data?.Media;
          if (m?.id && !out.anilistId) out.anilistId = Number(m.id);
          if (m?.idMal && !out.malId) out.malId = Number(m.idMal);
          if (m?.episodes && !out.episodeCount) out.episodeCount = Number(m.episodes);
        }
      } catch {}
    }

    if (!out.episodesMap && (out.anilistId || out.malId)) {
      const az2 = await fetchAniZipMappings({
        anilistId: out.anilistId,
        malId: out.malId,
      });
      if (az2) {
        out.tmdbId = out.tmdbId || az2.tmdbId;
        out.imdbId = out.imdbId || az2.imdbId;
        out.kitsuId = out.kitsuId || az2.kitsuId;
        out.episodeCount = out.episodeCount || az2.episodeCount;
        out.episodesMap = az2.episodesMap;
      }
    }
  }

  crossIdCache.set(cacheKey, { value: out, cachedAt: Date.now() });
  trimCache(crossIdCache, 400);
  return out;
}

export async function fetchJikanAnimeMetadata(params: {
  malId?: number | null;
  anilistId?: number | null;
  tmdbId?: number | null;
  title?: string;
}): Promise<JikanAnimeMetadata | null> {
  const key = `${params.malId || 0}:${params.anilistId || 0}:${params.tmdbId || 0}:${(params.title || '').toLowerCase().trim()}`;
  const cached = jikanMetaCache.get(key);
  if (cached && Date.now() - cached.cachedAt < META_TTL_MS) {
    return cached.value;
  }

  const ids = await resolveAnimeCrossIds(params);
  let meta: JikanAnimeMetadata | null = null;

  // 1. Primary Metadata (`md`): Jikan v4 (https://jikan.moe)
  interface JikanAnimeRecord {
    mal_id?: number;
    title?: string;
    title_english?: string;
    synopsis?: string;
    year?: number;
    aired?: { prop?: { from?: { year?: number } } };
    images?: { jpg?: { large_image_url?: string; image_url?: string } };
    duration?: string;
    episodes?: number;
    type?: string;
    studios?: Array<{ name?: string }>;
    genres?: Array<{ name?: string }>;
    themes?: Array<{ name?: string }>;
  }

  let jRecord: JikanAnimeRecord | null = null;
  if (ids.malId) {
    const res = await fetchJikanJson<{ data?: JikanAnimeRecord }>(`/anime/${ids.malId}/full`);
    jRecord = res?.data || null;
  }
  if (!jRecord && params.title) {
    const res = await fetchJikanJson<{ data?: JikanAnimeRecord[] }>(
      `/anime?q=${encodeURIComponent(params.title)}&limit=1`
    );
    jRecord = res?.data?.[0] || null;
  }

  if (jRecord?.title || jRecord?.title_english) {
    const title = (jRecord.title_english || jRecord.title || '').trim();
    const isMovie = String(jRecord.type || '').toUpperCase() === 'MOVIE';
    const genres = [
      ...(jRecord.genres || []).map((g) => g.name || ''),
      ...(jRecord.themes || []).map((t) => t.name || ''),
    ]
      .filter(Boolean)
      .slice(0, 6);

    meta = {
      malId: Number(jRecord.mal_id) || ids.malId,
      anilistId: ids.anilistId,
      tmdbId: ids.tmdbId,
      imdbId: ids.imdbId,
      title,
      description: stripTags(jRecord.synopsis || ''),
      releaseYear: jRecord.year || jRecord.aired?.prop?.from?.year || null,
      posterUrl:
        jRecord.images?.jpg?.large_image_url || jRecord.images?.jpg?.image_url || '',
      durationSeconds: parseJikanDurationSeconds(jRecord.duration) || (isMovie ? 5400 : 1440),
      authorOrCreator: jRecord.studios?.[0]?.name || 'Anime Studio',
      category: 'anime',
      genres: genres.length ? genres : ['Anime'],
      totalEpisodes: Number(jRecord.episodes) || ids.episodeCount || (isMovie ? 1 : null),
      mediaFormat: isMovie ? 'movie' : 'tv',
    };
  }

  // 2. Fallback: AniList GraphQL if Jikan is unreachable or rate-limited
  if (!meta && (ids.anilistId || ids.malId || params.title)) {
    try {
      const gRes = await fetch(ANILIST_GRAPHQL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          query: `query ($id: Int, $idMal: Int, $search: String) {
            Media(id: $id, idMal: $idMal, search: $search, type: ANIME) {
              id idMal format episodes duration seasonYear
              title { english romaji }
              description(asHtml: false)
              genres
              coverImage { extraLarge large }
              studios(isMain: true) { nodes { name } }
            }
          }`,
          variables: {
            ...(ids.anilistId ? { id: ids.anilistId } : {}),
            ...(!ids.anilistId && ids.malId ? { idMal: ids.malId } : {}),
            ...(!ids.anilistId && !ids.malId && params.title ? { search: params.title } : {}),
          },
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (gRes.ok) {
        const gJson = (await gRes.json().catch(() => null)) as {
          data?: {
            Media?: {
              id?: number;
              idMal?: number;
              format?: string;
              episodes?: number;
              duration?: number;
              seasonYear?: number;
              title?: { english?: string; romaji?: string };
              description?: string;
              genres?: string[];
              coverImage?: { extraLarge?: string; large?: string };
              studios?: { nodes?: Array<{ name?: string }> };
            };
          };
        } | null;
        const m = gJson?.data?.Media;
        if (m && (m.title?.english || m.title?.romaji)) {
          const isMovie = String(m.format || '').toUpperCase() === 'MOVIE';
          meta = {
            malId: Number(m.idMal) || ids.malId,
            anilistId: Number(m.id) || ids.anilistId,
            tmdbId: ids.tmdbId,
            imdbId: ids.imdbId,
            title: String(m.title?.english || m.title?.romaji || '').trim(),
            description: stripTags(m.description || ''),
            releaseYear: m.seasonYear || null,
            posterUrl: m.coverImage?.extraLarge || m.coverImage?.large || '',
            durationSeconds: m.duration ? m.duration * 60 : isMovie ? 5400 : 1440,
            authorOrCreator: m.studios?.nodes?.[0]?.name || 'Anime Studio',
            category: 'anime',
            genres: Array.isArray(m.genres) && m.genres.length ? m.genres.slice(0, 6) : ['Anime'],
            totalEpisodes: Number(m.episodes) || ids.episodeCount || (isMovie ? 1 : null),
            mediaFormat: isMovie ? 'movie' : 'tv',
          };
        }
      }
    } catch {}
  }

  // 3. Secondary Fallback: Kitsu Edge API
  if (!meta && params.title) {
    try {
      const kRes = await fetch(
        `${KITSU_BASE}/anime?filter[text]=${encodeURIComponent(params.title)}&page[limit]=1`,
        { headers: { Accept: 'application/vnd.api+json' }, signal: AbortSignal.timeout(4500) }
      );
      if (kRes.ok) {
        const kJson = (await kRes.json().catch(() => null)) as {
          data?: Array<{
            id?: string;
            attributes?: {
              canonicalTitle?: string;
              synopsis?: string;
              startDate?: string;
              episodeCount?: number;
              episodeLength?: number;
              subtype?: string;
              posterImage?: { large?: string; original?: string };
            };
          }>;
        } | null;
        const kItem = kJson?.data?.[0]?.attributes;
        if (kItem?.canonicalTitle) {
          const isMovie = String(kItem.subtype || '').toLowerCase() === 'movie';
          const yMatch = String(kItem.startDate || '').match(/^(\d{4})/);
          meta = {
            malId: ids.malId,
            anilistId: ids.anilistId,
            tmdbId: ids.tmdbId,
            imdbId: ids.imdbId,
            title: kItem.canonicalTitle,
            description: stripTags(kItem.synopsis || ''),
            releaseYear: yMatch ? Number(yMatch[1]) : null,
            posterUrl: kItem.posterImage?.large || kItem.posterImage?.original || '',
            durationSeconds: kItem.episodeLength ? kItem.episodeLength * 60 : 1440,
            authorOrCreator: 'Anime Studio',
            category: 'anime',
            genres: ['Anime'],
            totalEpisodes: Number(kItem.episodeCount) || ids.episodeCount || null,
            mediaFormat: isMovie ? 'movie' : 'tv',
          };
        }
      }
    } catch {}
  }

  if (meta) {
    jikanMetaCache.set(key, { value: meta, cachedAt: Date.now() });
    trimCache(jikanMetaCache, 400);
  }
  return meta;
}

export async function fetchJikanEpisodes(params: {
  malId?: number | null;
  anilistId?: number | null;
  tmdbId?: number | null;
  title?: string;
  seasonNumber?: number;
  totalEpisodesHint?: number | null;
}): Promise<JikanEpisodeSummary[]> {
  const season = Math.max(1, Number(params.seasonNumber) || 1);
  const key = `${params.malId || 0}:${params.anilistId || 0}:${params.tmdbId || 0}:${season}`;
  const cached = jikanEpisodesCache.get(key);
  if (cached && Date.now() - cached.cachedAt < META_TTL_MS) {
    return cached.value;
  }

  const ids = await resolveAnimeCrossIds(params);
  let episodes: JikanEpisodeSummary[] = [];

  // 1. Try Jikan v4 /anime/{malId}/episodes
  if (ids.malId) {
    const jEps = await fetchJikanJson<{
      data?: Array<{
        mal_id?: number;
        title?: string;
        title_romanji?: string;
        aired?: string;
      }>;
    }>(`/anime/${ids.malId}/episodes?page=${season}`);
    if (Array.isArray(jEps?.data) && jEps.data.length > 0) {
      episodes = jEps.data.map((ep, idx) => {
        const epNum = Number(ep.mal_id) || (season - 1) * 100 + idx + 1;
        return {
          episodeNumber: epNum,
          seasonNumber: 1,
          title: String(ep.title || ep.title_romanji || `Episode ${epNum}`).trim(),
          description: ep.aired ? `Aired: ${String(ep.aired).slice(0, 10)}` : '',
          durationSeconds: 1440,
        };
      });
    }
  }

  // 2. Try ani.zip episode map if Jikan failed or returned empty
  if (episodes.length === 0 && ids.episodesMap) {
    const mapped: JikanEpisodeSummary[] = [];
    for (const [k, v] of Object.entries(ids.episodesMap)) {
      if (!/^\d+$/.test(k)) continue;
      const epNum = Number(v.episodeNumber || k) || 0;
      if (epNum <= 0) continue;
      const sNum = Number(v.seasonNumber) || 1;
      const t = v.title?.en || v.title?.['x-jat'] || v.title?.ja || `Episode ${epNum}`;
      mapped.push({
        episodeNumber: epNum,
        seasonNumber: sNum,
        title: String(t).trim(),
        description: stripTags(v.overview || v.summary || ''),
        durationSeconds: v.runtime ? v.runtime * 60 : v.length ? v.length * 60 : 1440,
      });
    }
    mapped.sort((a, b) => a.episodeNumber - b.episodeNumber);
    if (mapped.length > 0) {
      episodes = mapped.slice(0, 200);
    }
  }

  // 3. Synthetic Episode Fallback from exact episodeCount / totalEpisodesHint
  if (episodes.length === 0) {
    const count = Math.max(
      1,
      Math.min(200, Number(ids.episodeCount || params.totalEpisodesHint) || 12)
    );
    episodes = Array.from({ length: count }, (_, i) => ({
      episodeNumber: i + 1,
      seasonNumber: 1,
      title: `Episode ${i + 1}`,
      description: '',
      durationSeconds: 1440,
    }));
  }

  jikanEpisodesCache.set(key, { value: episodes, cachedAt: Date.now() });
  trimCache(jikanEpisodesCache, 400);
  return episodes;
}

export async function fetchJikanMangaMetadata(query: string): Promise<{
  malId?: number;
  title?: string;
  synopsis?: string;
  chapters?: number;
} | null> {
  if (!query.trim()) return null;
  const res = await fetchJikanJson<{
    data?: Array<{
      mal_id?: number;
      title?: string;
      title_english?: string;
      synopsis?: string;
      chapters?: number;
    }>;
  }>(`/manga?q=${encodeURIComponent(query.trim())}&limit=1`);
  const top = res?.data?.[0];
  if (!top) return null;
  return {
    malId: top.mal_id,
    title: top.title_english || top.title,
    synopsis: stripTags(top.synopsis || ''),
    chapters: top.chapters,
  };
}

async function verifyHiAnimeHlsSegment(
  playlistUrl: string,
  playlistText: string,
  hdrs: Record<string, string>,
  validateUrl: SafeUrlValidator
): Promise<boolean> {
  try {
    let targetPlaylistUrl = playlistUrl;
    let lines = playlistText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
      const variantRef = lines.find((l) => !l.startsWith('#'));
      if (!variantRef) return false;
      const variantUrl = validateUrl(new URL(variantRef, targetPlaylistUrl).toString(), false).toString();
      const varRes = await fetch(variantUrl, {
        method: 'GET',
        headers: hdrs,
        signal: AbortSignal.timeout(4500),
      });
      if (!varRes.ok) {
        await varRes.body?.cancel().catch(() => {});
        return false;
      }
      const varTxt = await varRes.text().catch(() => '');
      if (!varTxt.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) {
        return false;
      }
      targetPlaylistUrl = variantUrl;
      lines = varTxt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }

    const firstSegRef = lines.find((l) => !l.startsWith('#'));
    if (!firstSegRef) return false;
    const firstSegUrl = validateUrl(new URL(firstSegRef, targetPlaylistUrl).toString(), false).toString();

    let segRes = await fetch(firstSegUrl, {
      method: 'GET',
      headers: { ...hdrs, Range: 'bytes=0-2047' },
      signal: AbortSignal.timeout(4500),
    });
    if (segRes.status === 403 || segRes.status === 416) {
      await segRes.body?.cancel().catch(() => {});
      segRes = await fetch(firstSegUrl, {
        method: 'GET',
        headers: hdrs,
        signal: AbortSignal.timeout(4500),
      });
    }
    if (!segRes.ok && segRes.status !== 206) {
      await segRes.body?.cancel().catch(() => {});
      return false;
    }
    const segCt = (segRes.headers.get('content-type') || '').toLowerCase();
    if (segCt.includes('text/html') || segCt.includes('application/json')) {
      await segRes.body?.cancel().catch(() => {});
      return false;
    }

    const reader = segRes.body?.getReader();
    if (!reader) return true;
    let totalBytes = 0;
    try {
      while (totalBytes < 512) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) totalBytes += value.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return totalBytes >= 512;
  } catch {
    return false;
  }
}

async function quickVerifyPlayableUrl(
  url: string,
  headers: Record<string, string>,
  formatHint: 'hls' | 'mp4',
  validateUrl: SafeUrlValidator
): Promise<boolean> {
  try {
    const safeUrl = validateUrl(url, false).toString();
    const isHls = formatHint === 'hls' || /\.m3u8(\?|$)/i.test(safeUrl);
    const hdrs: Record<string, string> = {
      'User-Agent': CHROME_UA,
      Accept: '*/*',
      ...headers,
    };
    if (!isHls) hdrs.Range = 'bytes=0-1';

    let res = await fetch(safeUrl, {
      method: 'GET',
      headers: hdrs,
      signal: AbortSignal.timeout(4500),
    });
    if (!isHls && (res.status === 403 || res.status === 416) && hdrs.Range) {
      await res.body?.cancel().catch(() => {});
      const noRangeHdrs = { ...hdrs };
      delete noRangeHdrs.Range;
      res = await fetch(safeUrl, {
        method: 'GET',
        headers: noRangeHdrs,
        signal: AbortSignal.timeout(4500),
      });
    }
    if (!res.ok && res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      return false;
    }
    if (isHls) {
      const txt = await res.text().catch(() => '');
      if (!txt.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) {
        return false;
      }
      return await verifyHiAnimeHlsSegment(safeUrl, txt, hdrs, validateUrl);
    }
    await res.body?.cancel().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function extractMediaFromEmbedUrl(
  embedUrl: string,
  refererOrigin: string,
  validateUrl: SafeUrlValidator
): Promise<HiAnimeStreamResult | null> {
  try {
    const safeEmbed = validateUrl(embedUrl, false).toString();
    const res = await fetch(safeEmbed, {
      headers: {
        'User-Agent': CHROME_UA,
        Referer: `${refererOrigin}/`,
        Origin: refererOrigin,
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
      signal: AbortSignal.timeout(5500),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const directMatch = html.match(/https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]+)?/i);
    if (directMatch?.[0]) {
      const safeMedia = validateUrl(directMatch[0], false).toString();
      const isHls = /\.m3u8(\?|$)/i.test(safeMedia);
      const embedOrigin = new URL(safeEmbed).origin;
      const hdrs = {
        'User-Agent': CHROME_UA,
        Referer: `${embedOrigin}/`,
        Origin: embedOrigin,
      };
      if (await quickVerifyPlayableUrl(safeMedia, hdrs, isHls ? 'hls' : 'mp4', validateUrl)) {
        return {
          url: safeMedia,
          format: isHls ? 'hls' : 'mp4',
          headers: hdrs,
          provider: 'hianime-embed',
        };
      }
    }
  } catch {}
  return null;
}

/**
 * Queries a deployed ryanwtf7/hianime-api `/api/v2` endpoint if configured via HIANIME_API_URL,
 * or scrapes zanix.tr directly using ryanwtf7/hianime-api's token + AJAX protocol.
 */
async function resolveFromHiAnimeApiOrZanix(params: {
  title: string;
  episode: number;
  dub: 'sub' | 'dub';
  aniId?: number | null;
  malId?: number | null;
  validateUrl: SafeUrlValidator;
}): Promise<HiAnimeStreamResult | null> {
  const { title, episode, dub, aniId, malId, validateUrl } = params;

  // Path A: Remote ryanwtf7/hianime-api REST server (when HIANIME_API_URL is set)
  if (HIANIME_API_URL && title) {
    try {
      const searchRes = await fetch(
        `${HIANIME_API_URL}/api/v2/search?keyword=${encodeURIComponent(title)}`,
        { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) }
      );
      if (searchRes.ok) {
        const sJson = (await searchRes.json().catch(() => null)) as {
          animes?: Array<{ id?: string; name?: string }>;
          data?: { animes?: Array<{ id?: string; name?: string }> };
        } | null;
        const hits = sJson?.animes || sJson?.data?.animes || [];
        const animeId = hits[0]?.id;
        if (animeId) {
          const epsRes = await fetch(
            `${HIANIME_API_URL}/api/v2/episodes/${encodeURIComponent(animeId)}`,
            { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) }
          );
          if (epsRes.ok) {
            const eJson = (await epsRes.json().catch(() => null)) as {
              episodes?: Array<{ id?: string; episodeNumber?: number; number?: number }>;
              data?: { episodes?: Array<{ id?: string; episodeNumber?: number; number?: number }> };
            } | null;
            const epList = eJson?.episodes || eJson?.data?.episodes || [];
            const epObj =
              epList.find((e) => (e.episodeNumber || e.number) === episode) || epList[episode - 1] || epList[0];
            if (epObj?.id) {
              const epNumericId = epObj.id.split('?ep=').pop() || epObj.id;
              const srvQs = new URLSearchParams({ type: dub });
              if (aniId) srvQs.set('ani', String(aniId));
              if (malId) srvQs.set('mal', String(malId));
              const srvRes = await fetch(
                `${HIANIME_API_URL}/api/v2/servers/${encodeURIComponent(epNumericId)}?${srvQs.toString()}`,
                { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) }
              );
              if (srvRes.ok) {
                const srvJson = (await srvRes.json().catch(() => null)) as {
                  servers?: Array<{ serverName?: string; iframe?: string }>;
                  data?: { servers?: Array<{ serverName?: string; iframe?: string }> };
                } | null;
                const servers = srvJson?.servers || srvJson?.data?.servers || [];
                for (const srv of servers) {
                  if (!srv?.iframe) continue;
                  const extracted = await extractMediaFromEmbedUrl(
                    srv.iframe,
                    HIANIME_BASE,
                    validateUrl
                  );
                  if (extracted) {
                    return {
                      ...extracted,
                      provider: `hianime-${srv.serverName || 's1'}`,
                    };
                  }
                }
              }
            }
          }
        }
      }
    } catch {}
  }

  // Path B: Native zanix.tr AJAX_TOKEN + /ajax/search + /ajax/episodes + /ajax/server (ryanwtf7/hianime-api)
  if (!title) return null;
  try {
    const homeRes = await fetch(`${HIANIME_BASE}/watch/12?ep=1`, {
      headers: {
        'User-Agent': FIREFOX_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        Referer: `${HIANIME_BASE}/home`,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!homeRes.ok) return null;
    const html = await homeRes.text();
    const ajaxToken = html.match(/window\.AJAX_TOKEN\s*=\s*"([^"]+)"/)?.[1];
    if (!ajaxToken) return null;

    const cdn = html.match(/const\s+CDN\s*=\s*"([^"]+)"/)?.[1] || '';
    const zcdn = html.match(/const\s+ZCDN\s*=\s*"([^"]+)"/)?.[1] || '';
    const flixera = html.match(/https:\/\/flixera\.[a-z]+/)?.[0] || '';

    const rawCookies =
      typeof (homeRes.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie === 'function'
        ? (homeRes.headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
        : [];
    const cookie = rawCookies.map((c) => c.split(';')[0].trim()).join('; ');

    const ajaxHeaders: Record<string, string> = {
      'User-Agent': FIREFOX_UA,
      Accept: 'application/json',
      Referer: `${HIANIME_BASE}/watch/12?ep=1`,
      'X-Requested-With': 'XMLHttpRequest',
      'X-Page-Token': ajaxToken,
      ...(cookie ? { Cookie: cookie } : {}),
    };

    const searchAjax = await fetch(
      `${HIANIME_BASE}/ajax/search?keyword=${encodeURIComponent(title.trim().replace(/\s+/g, '+'))}`,
      { headers: ajaxHeaders, signal: AbortSignal.timeout(4500) }
    );
    if (!searchAjax.ok) return null;
    const searchJson = (await searchAjax.json().catch(() => null)) as { html?: string } | null;
    const slugMatch = searchJson?.html?.match(/href="\/(?:watch\/)?([^"?#]+)"/i);
    if (!slugMatch?.[1]) return null;
    const numericId = slugMatch[1].split('-').pop() || slugMatch[1];

    const epsAjax = await fetch(
      `${HIANIME_BASE}/ajax/episodes?animeId=${encodeURIComponent(numericId)}`,
      { headers: ajaxHeaders, signal: AbortSignal.timeout(4500) }
    );
    if (!epsAjax.ok) return null;
    const epsJson = (await epsAjax.json().catch(() => null)) as { html?: string } | null;
    const epIdRegex = new RegExp(`data-number="${episode}"[^>]*data-id="(\\d+)"`, 'i');
    const epIdAltRegex = new RegExp(`data-id="(\\d+)"[^>]*data-number="${episode}"`, 'i');
    const epId =
      epsJson?.html?.match(epIdRegex)?.[1] ||
      epsJson?.html?.match(epIdAltRegex)?.[1] ||
      epsJson?.html?.match(/data-id="(\d+)"/i)?.[1];
    if (!epId) return null;

    const srvAjax = await fetch(
      `${HIANIME_BASE}/ajax/server?episodeId=${encodeURIComponent(epId)}&sub=${dub === 'sub' ? 1 : 0}&dub=${dub === 'dub' ? 1 : 0}`,
      { headers: ajaxHeaders, signal: AbortSignal.timeout(4500) }
    );
    if (!srvAjax.ok) return null;
    const srvPayload = (await srvAjax.json().catch(() => null)) as {
      sub?: Array<{ serverName?: string }>;
      dub?: Array<{ serverName?: string }>;
    } | null;

    const entries = (dub === 'dub' ? srvPayload?.dub : srvPayload?.sub) || srvPayload?.sub || [];
    for (const entry of entries) {
      let embedBase = '';
      if (entry.serverName === 's-1' && flixera) {
        if (aniId) embedBase = `${flixera}/embed/ani/${aniId}/${dub}?autoplay=0&skipintro=0&skipoutro=0`;
        else if (malId) embedBase = `${flixera}/embed/mal/${malId}/${dub}?autoplay=0&skipintro=0&skipoutro=0`;
      } else if (entry.serverName === 's-2' && zcdn) {
        embedBase = `${zcdn}/e/${epId}/${dub}?autoplay=0&skipintro=0&skipoutro=0`;
      } else if (entry.serverName === 's-3' && cdn) {
        if (aniId) embedBase = `${cdn}/embed/hd-2/ani/${aniId}/${dub}?k=1`;
        else if (malId) embedBase = `${cdn}/embed/hd-2/mal/${malId}/${dub}?k=1`;
      }
      if (!embedBase) continue;
      const extracted = await extractMediaFromEmbedUrl(embedBase, HIANIME_BASE, validateUrl);
      if (extracted) {
        return { ...extracted, provider: `zanix-${entry.serverName || 's1'}` };
      }
    }
  } catch {}

  return null;
}

/**
 * Direct Server 2 Anime stream resolution:
 * 1) Bridges IDs via Jikan / ani.zip / AniList (`anilistId`, `malId`)
 * 2) Queries HiAnime-API / Zanix.tr servers (`s-1`, `s-2`, `s-3`)
 * 3) Queries secondary AniEmbed/Animex servers (`zuna`, `yuki`, `sora`, `nero`) directly with AniList ID
 */
export async function resolveHiAnimeStream(params: {
  anilistId?: number | null;
  malId?: number | null;
  tmdbId?: number | null;
  title?: string;
  season?: number;
  episode?: number;
  dub?: 'sub' | 'dub';
  validateUrl: SafeUrlValidator;
}): Promise<HiAnimeStreamResult | null> {
  const {
    anilistId = null,
    malId = null,
    tmdbId = null,
    title = '',
    episode = 1,
    dub = 'sub',
    validateUrl,
  } = params;

  const normEp = Math.max(1, Number(episode) || 1);
  const normDub: 'sub' | 'dub' = dub === 'dub' ? 'dub' : 'sub';
  const cacheKey = `${anilistId || 0}:${malId || 0}:${tmdbId || 0}:${normEp}:${normDub}:${title.toLowerCase().trim()}`;

  const hit = hianimeStreamCache.get(cacheKey);
  if (hit && Date.now() - hit.cachedAt < STREAM_TTL_MS) {
    return hit.value;
  }

  // Resolve complete cross-IDs (AniList, MAL, TMDB) using Jikan + ani.zip + AniList
  const ids = await resolveAnimeCrossIds({ anilistId, malId, tmdbId, title });
  const targetTitle = title.trim();

  let resolved: HiAnimeStreamResult | null = null;

  // 1. Primary fast path: AniEmbed/Animex (`yuki`, `zuna`, `sora`, `nero`) when AniList ID is known
  if (ids.anilistId) {
    try {
      const embedUrl = `${ANIEMBED_BASE}/e/${ids.anilistId}/${normEp}?lang=${normDub}&autoplay=1`;
      const embedRes = await fetch(embedUrl, {
        headers: {
          'User-Agent': CHROME_UA,
          Referer: `${ANIEMBED_BASE}/`,
          Accept: 'text/html,application/xhtml+xml,*/*',
        },
        signal: AbortSignal.timeout(6000),
      });
      if (embedRes.ok) {
        const html = await embedRes.text();
        const slugMatch =
          html.match(/dubProviders:[^\]]*\]\},id:"([a-z0-9-]+)"/i) ||
          html.match(/\},id:"([a-z0-9]+-[a-z0-9-]+)"/i);
        const animeSlug = slugMatch?.[1] || '';

        if (animeSlug) {
          const providers =
            normDub === 'dub' ? ['yuki', 'sora', 'zuna', 'nero'] : ['yuki', 'zuna', 'sora', 'nero'];
          for (const providerId of providers) {
            try {
              const srcUrl = `${ANIMEX_API_BASE}/rest/api/sources?id=${encodeURIComponent(
                animeSlug
              )}&epNum=${encodeURIComponent(String(normEp))}&type=${encodeURIComponent(
                normDub
              )}&providerId=${encodeURIComponent(providerId)}`;

              const apiRes = await fetch(srcUrl, {
                headers: {
                  'User-Agent': CHROME_UA,
                  Origin: ANIEMBED_BASE,
                  Referer: `${ANIEMBED_BASE}/`,
                  Accept: 'application/json',
                },
                signal: AbortSignal.timeout(5500),
              });
              if (!apiRes.ok) continue;

              const data = (await apiRes.json().catch(() => null)) as {
                sources?: Array<{ url?: string; file?: string; type?: string }>;
                tracks?: Array<{ url?: string; lang?: string; label?: string; kind?: string; default?: boolean }>;
                headers?: Record<string, string>;
              } | null;

              const sources = Array.isArray(data?.sources) ? data.sources : [];
              if (sources.length === 0) continue;

              const apiHeaders: Record<string, string> = {};
              if (data?.headers && typeof data.headers === 'object') {
                for (const [k, v] of Object.entries(data.headers)) {
                  if (typeof v === 'string' && v.trim()) {
                    apiHeaders[k] = v.trim();
                    if (k.toLowerCase() === 'referer') {
                      try {
                        apiHeaders.Origin = new URL(v.trim()).origin;
                      } catch {}
                    }
                  }
                }
              }
              if (!apiHeaders.Referer) {
                apiHeaders.Referer = `${ANIEMBED_BASE}/`;
                apiHeaders.Origin = ANIEMBED_BASE;
              }

              const tracks = Array.isArray(data?.tracks) ? data.tracks : [];
              const validSubs = tracks.filter((t) => {
                if (!t?.url) return false;
                const lk = `${t.kind || ''} ${t.label || ''}`.toLowerCase();
                return !/thumb|storyboard|chapter/.test(lk) && !/thumbnail|storyboard/i.test(t.url);
              });
              const engSub =
                validSubs.find(
                  (t) =>
                    /en/i.test(String(t.lang || '')) || /english/i.test(String(t.label || '')) || t.default
                ) || validSubs[0];

              for (const s of sources) {
                const rawUrl = String(s.url || s.file || '').trim();
                if (!rawUrl) continue;
                try {
                  const safeStream = validateUrl(rawUrl, false).toString();
                  const isHls =
                    /mpegurl|m3u8/i.test(String(s.type || '')) ||
                    /\.m3u8(\?|$)|deeznuts\.txt/i.test(safeStream);
                  const ok = await quickVerifyPlayableUrl(
                    safeStream,
                    apiHeaders,
                    isHls ? 'hls' : 'mp4',
                    validateUrl
                  );
                  if (!ok) continue;

                  resolved = {
                    url: safeStream,
                    format: isHls ? 'hls' : 'mp4',
                    headers: apiHeaders,
                    subtitleUrl: engSub?.url ? validateUrl(engSub.url, false).toString() : undefined,
                    provider: `hianime-${providerId}`,
                  };
                  break;
                } catch {
                  continue;
                }
              }
              if (resolved) break;
            } catch {
              continue;
            }
          }
        }
      }
    } catch {}
  }

  // 2. Fallback: HiAnime-API / Zanix server cluster
  if (!resolved) {
    resolved = await resolveFromHiAnimeApiOrZanix({
      title: targetTitle,
      episode: normEp,
      dub: normDub,
      aniId: ids.anilistId,
      malId: ids.malId,
      validateUrl,
    });
  }

  if (resolved) {
    hianimeStreamCache.set(cacheKey, { value: resolved, cachedAt: Date.now() });
    trimCache(hianimeStreamCache, 400);
  }
  return resolved;
}
