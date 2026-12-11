/**
 * Server-side Vumeto Streaming Resolver, TMDB Auto-Magic Lookup, and Season/Episode Resolver.
 * Runs exclusively on the server; upstream URLs and headers never leave the backend.
 */
import type { MediaCategory } from '../src/types.ts';

const VUMETO_BASE = 'https://vumeto.xyz';
const ANIEMBED_BASE = 'https://aniembed.se';
const ANIMEX_API_BASE = 'https://pp.animex.one';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface ResolvedVumetoStream {
  url: string;
  format: 'hls' | 'mp4';
  headers: Record<string, string>;
  subtitleUrl?: string;
  durationSeconds?: number | null;
  provider: string;
  directSegmentProxy?: boolean;
}

export interface TmdbLookupResult {
  tmdbId: number;
  tmdbMediaType: 'movie' | 'tv';
  imdbId: string;
  anilistId?: number | null;
  title: string;
  description: string;
  releaseYear: number | null;
  posterUrl: string;
  durationSeconds: number | null;
  authorOrCreator: string;
  category: MediaCategory;
  genres: string[];
  totalSeasons: number;
  totalEpisodes?: number | null;
  seasons: Array<{ seasonNumber: number; name: string; episodeCount: number }>;
}

export interface SeasonEpisodeSummary {
  episodeNumber: number;
  seasonNumber: number;
  title: string;
  description: string;
  durationSeconds: number | null;
}

export interface SeasonMetadataPayload {
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  totalSeasons: number;
  seasons: Array<{ seasonNumber: number; name: string; episodeCount: number }>;
  activeSeason: number;
  episodes: SeasonEpisodeSummary[];
}

export type SafeUrlValidator = (rawUrl: string, requireHttps?: boolean) => URL;
export type OmdbFetcher = (
  params: Record<string, string>
) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>;

const streamResolveCache = new Map<string, { value: ResolvedVumetoStream; cachedAt: number }>();
const STREAM_RESOLVE_TTL_MS = 4 * 60 * 1000;

const metadataCache = new Map<string, { value: TmdbLookupResult; cachedAt: number }>();
const METADATA_CACHE_TTL_MS = 30 * 60 * 1000;

const seasonEpisodesCache = new Map<string, { value: SeasonMetadataPayload; cachedAt: number }>();
const SEASON_CACHE_TTL_MS = 30 * 60 * 1000;

function pruneMapIfLarge<K, V>(map: Map<K, V>, maxEntries = 500) {
  if (map.size <= maxEntries) return;
  const excess = map.size - maxEntries;
  let removed = 0;
  for (const key of map.keys()) {
    map.delete(key);
    removed += 1;
    if (removed >= excess) break;
  }
}

function stripHtml(raw: string): string {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseMetaAttr(html: string, name: string): { content: string; providers: string[]; primary: string } {
  const tagMatch = html.match(new RegExp(`<meta[^>]+name=["']${name}["'][^>]*>`, 'i'));
  if (!tagMatch) return { content: '', providers: [], primary: '' };
  const tag = tagMatch[0];
  const content = (tag.match(/content=["']([^"']+)["']/i)?.[1] || '').trim();
  const providersStr = (tag.match(/data-providers=["']([^"']+)["']/i)?.[1] || '').trim();
  const primary = (tag.match(/data-primary-provider=["']([^"']+)["']/i)?.[1] || '').trim();
  const providers = providersStr
    ? providersStr
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
    : [];
  return { content, providers, primary };
}

function parseVumetoBootJson(html: string): {
  title?: string;
  year?: string | number;
  poster?: string;
  genres?: string[];
} | null {
  const m = html.match(/window\.VumetoPlayer3Boot\s*=\s*(\{[\s\S]*?\})\s*;/);
  if (!m || !m[1]) return null;
  try {
    return JSON.parse(m[1]) as {
      title?: string;
      year?: string | number;
      poster?: string;
      genres?: string[];
    };
  } catch {
    return null;
  }
}

function normalizeVumetoUrl(rawUrl: string): string {
  const s = (rawUrl || '').trim();
  if (!s) return '';
  if (s.startsWith('http://') || s.startsWith('https://')) return s;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/')) return `${VUMETO_BASE}${s}`;
  return `${VUMETO_BASE}/${s}`;
}

async function quickProbeStreamUrl(
  url: string,
  headers: Record<string, string>,
  formatHint: 'hls' | 'mp4',
  validateUrl: SafeUrlValidator
): Promise<{ ok: boolean; isHevc?: boolean }> {
  try {
    const safeUrl = validateUrl(url, false).toString();
    const isVumetoMedia = safeUrl.startsWith(`${VUMETO_BASE}/media/`);
    const isHls = formatHint === 'hls' || /\.m3u8(\?|$)/i.test(safeUrl);
    if (!isHls && /\/h265\//i.test(safeUrl)) {
      return { ok: true, isHevc: true };
    }
    const probeHdrs: Record<string, string> = {
      'User-Agent': BROWSER_UA,
      Accept: '*/*',
      ...headers,
    };
    if (!isHls && !isVumetoMedia) {
      probeHdrs.Range = 'bytes=0-1';
    } else if (!isHls && isVumetoMedia) {
      probeHdrs.Range = 'bytes=0-1';
    }

    const res = await fetch(safeUrl, {
      method: 'GET',
      headers: probeHdrs,
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok && res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      return { ok: false };
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') && !isHls) {
      await res.body?.cancel().catch(() => {});
      return { ok: false };
    }
    if (isHls) {
      const txt = await res.text().catch(() => '');
      const valid = txt.trimStart().startsWith('#EXTM3U');
      return { ok: valid };
    }
    await res.body?.cancel().catch(() => {});
    return { ok: true, isHevc: false };
  } catch {
    return { ok: false };
  }
}

function buildVumetoApiHeaders(embedUrl: string, sessionToken: string): Record<string, string> {
  return {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, */*',
    Origin: VUMETO_BASE,
    Referer: embedUrl,
    'X-Vumeto-Session': sessionToken,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
  };
}

function buildVumetoMediaHeaders(embedUrl: string, sessionToken: string): Record<string, string> {
  return {
    'User-Agent': BROWSER_UA,
    Accept: '*/*',
    Origin: VUMETO_BASE,
    Referer: embedUrl,
    'X-Vumeto-Session': sessionToken,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
  };
}

async function canLoadHlsSegmentWithoutReferer(
  playlistUrl: string,
  upstreamHeaders: Record<string, string>,
  validateUrl: SafeUrlValidator
): Promise<boolean> {
  try {
    let currentUrl = validateUrl(playlistUrl, false).toString();
    let baseHeaders = { 'User-Agent': BROWSER_UA, Accept: '*/*', ...upstreamHeaders };
    for (let depth = 0; depth < 2; depth += 1) {
      const res = await fetch(currentUrl, {
        headers: baseHeaders,
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return false;
      const text = await res.text();
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const firstRef = lines.find((l) => !l.startsWith('#'));
      if (!firstRef) return false;
      const resolved = validateUrl(new URL(firstRef, currentUrl).toString(), false).toString();
      if (/\.m3u8(\?|$)/i.test(new URL(resolved).pathname)) {
        currentUrl = resolved;
        continue;
      }
      const segProbe = await fetch(resolved, {
        method: 'GET',
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: '*/*',
          Origin: 'https://example.com',
          Range: 'bytes=0-1',
        },
        signal: AbortSignal.timeout(3000),
      });
      const acao = segProbe.headers.get('access-control-allow-origin') || '';
      await segProbe.body?.cancel().catch(() => {});
      return (segProbe.ok || segProbe.status === 206) && (acao === '*' || Boolean(acao));
    }
    return false;
  } catch {
    return false;
  }
}

async function resolveFromAniembed(
  aniembedUrl: string,
  episode: number,
  dub: 'sub' | 'dub',
  validateUrl: SafeUrlValidator,
  animeSlugHint = ''
): Promise<ResolvedVumetoStream | null> {
  try {
    let animeSlug = String(animeSlugHint || '').trim();
    if (!animeSlug) {
      const safeEmbed = validateUrl(aniembedUrl, true).toString();
      const res = await fetch(safeEmbed, {
        headers: {
          'User-Agent': BROWSER_UA,
          Referer: `${VUMETO_BASE}/`,
          Accept: 'text/html,application/xhtml+xml,*/*',
        },
        signal: AbortSignal.timeout(7000),
      });
      if (!res.ok) return null;
      const html = await res.text();
      const slugMatch =
        html.match(/animeId["']?\s*[:=]\s*["']([a-z0-9-]+)["']/i) ||
        html.match(/id\s*:\s*["']([a-z0-9]+(?:-[a-z0-9]+)+)["']/i);
      animeSlug = slugMatch?.[1] || '';
    }
    if (!animeSlug) return null;

    const preferredProviders =
      dub === 'dub' ? ['zuna', 'yuki', 'nero', 'sora'] : ['zuna', 'yuki', 'nero', 'sora'];

    for (const providerId of preferredProviders) {
      try {
        const srcUrl = `${ANIMEX_API_BASE}/rest/api/sources?id=${encodeURIComponent(
          animeSlug
        )}&epNum=${encodeURIComponent(String(episode))}&type=${encodeURIComponent(
          dub
        )}&providerId=${encodeURIComponent(providerId)}`;

        const apiRes = await fetch(srcUrl, {
          headers: {
            'User-Agent': BROWSER_UA,
            Origin: ANIEMBED_BASE,
            Referer: `${ANIEMBED_BASE}/`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(6500),
        });
        if (!apiRes.ok) continue;

        const data = (await apiRes.json().catch(() => null)) as {
          sources?: Array<{ url?: string; file?: string; type?: string; quality?: string }>;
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

        // Subtitle track (skip thumbnails/storyboard .vtt)
        const tracks = Array.isArray(data?.tracks) ? data.tracks : [];
        const validSubs = tracks.filter((t) => {
          if (!t?.url) return false;
          const labelKind = `${t.kind || ''} ${t.label || ''}`.toLowerCase();
          if (/thumb|storyboard|chapter/.test(labelKind)) return false;
          if (/thumbnail|storyboard/i.test(t.url)) return false;
          return true;
        });
        const engSub =
          validSubs.find(
            (t) =>
              /en/i.test(String(t.lang || '')) || /english/i.test(String(t.label || '')) || t.default
          ) || validSubs[0];

        for (const s of sources) {
          const rawStream = String(s.url || s.file || '').trim();
          if (!rawStream) continue;
          try {
            const safeStream = validateUrl(rawStream, false).toString();
            const isHls =
              /mpegurl|m3u8/i.test(String(s.type || '')) ||
              /\.m3u8(\?|$)|deeznuts\.txt/i.test(safeStream);
            const check = await quickProbeStreamUrl(
              safeStream,
              apiHeaders,
              isHls ? 'hls' : 'mp4',
              validateUrl
            );
            if (!check.ok) continue;

            const directSegmentProxy = isHls
              ? await canLoadHlsSegmentWithoutReferer(safeStream, apiHeaders, validateUrl)
              : false;

            return {
              url: safeStream,
              format: isHls ? 'hls' : 'mp4',
              headers: apiHeaders,
              subtitleUrl: engSub?.url ? validateUrl(engSub.url, false).toString() : undefined,
              provider: `anime-${providerId}`,
              directSegmentProxy,
            };
          } catch {
            continue;
          }
        }
      } catch {
        continue;
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveStandardVumeto(params: {
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  season: number;
  episode: number;
  validateUrl: SafeUrlValidator;
}): Promise<ResolvedVumetoStream | null> {
  const { tmdbId, mediaType, season, episode, validateUrl } = params;
  const embedPath =
    mediaType === 'movie' ? `/embed/movie/${tmdbId}` : `/embed/tv/${tmdbId}/${season}/${episode}`;
  const embedUrl = `${VUMETO_BASE}${embedPath}`;

  try {
    const htmlRes = await fetch(embedUrl, {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!htmlRes.ok) return null;
    const html = await htmlRes.text();
    const meta = parseMetaAttr(html, 'vumeto-session');
    if (!meta.content) return null;

    // Prefer reliable H.264 / HLS providers before H.265-heavy direct CDN links
    const priorityOrder = ['stream-library', 'uwu', 'streamm4u', 'moviebox-0930'];
    const orderedProviders = Array.from(
      new Set([...priorityOrder, ...(meta.primary ? [meta.primary] : []), ...meta.providers])
    );

    const apiHdrs = buildVumetoApiHeaders(embedUrl, meta.content);
    const mediaHdrs = buildVumetoMediaHeaders(embedUrl, meta.content);
    let hevcFallback: ResolvedVumetoStream | null = null;

    for (const provider of orderedProviders) {
      try {
        const resolveUrl = new URL(`${VUMETO_BASE}/_player/resolve`);
        resolveUrl.searchParams.set('type', mediaType);
        resolveUrl.searchParams.set('id', String(tmdbId));
        if (mediaType === 'tv') {
          resolveUrl.searchParams.set('season', String(season));
          resolveUrl.searchParams.set('episode', String(episode));
        }
        resolveUrl.searchParams.set('provider', provider);

        const rRes = await fetch(resolveUrl.toString(), {
          headers: apiHdrs,
          signal: AbortSignal.timeout(7000),
        });
        if (!rRes.ok) continue;
        const json = (await rRes.json().catch(() => null)) as {
          sources?: Array<{
            url?: string;
            directUrl?: string;
            type?: string;
            quality?: string;
          }>;
          subtitles?: Array<{ url?: string; lang?: string; label?: string }>;
          tracks?: Array<{ url?: string; lang?: string; label?: string }>;
          duration?: number;
        } | null;

        const sources = Array.isArray(json?.sources) ? json.sources : [];
        if (sources.length === 0) continue;

        const subList = [...(json?.subtitles || []), ...(json?.tracks || [])].filter((s) => s?.url);
        const bestSub =
          subList.find((s) => /en/i.test(String(s.lang || '')) || /english/i.test(String(s.label || ''))) ||
          subList[0];
        let subtitleUrl: string | undefined;
        if (bestSub?.url) {
          try {
            subtitleUrl = validateUrl(normalizeVumetoUrl(bestSub.url), false).toString();
          } catch {
            subtitleUrl = undefined;
          }
        }

        // Build candidate URLs in preference order: proxy/H.264 first, non-H.265 direct, then H.265 fallback
        const candidates: Array<{ url: string; hdrs: Record<string, string>; format: 'hls' | 'mp4' }> = [];
        for (const s of sources) {
          const proxyUrl = s.url ? normalizeVumetoUrl(s.url) : '';
          const directUrl = s.directUrl ? normalizeVumetoUrl(s.directUrl) : '';
          const typeLower = String(s.type || '').toLowerCase();

          // If directUrl is on a public non-h265 CDN (e.g. silvered.lol or img1), or proxy is vumeto /media/
          if (proxyUrl) {
            const isHls = typeLower.includes('hls') || typeLower.includes('mpegurl') || /\.m3u8(\?|$)/i.test(proxyUrl);
            candidates.push({
              url: proxyUrl,
              hdrs: proxyUrl.startsWith(VUMETO_BASE) ? mediaHdrs : { 'User-Agent': BROWSER_UA, Referer: `${VUMETO_BASE}/` },
              format: isHls ? 'hls' : 'mp4',
            });
          }
          if (directUrl && directUrl !== proxyUrl) {
            const isHls = typeLower.includes('hls') || typeLower.includes('mpegurl') || /\.m3u8(\?|$)/i.test(directUrl);
            const isVumetoHost = directUrl.startsWith(VUMETO_BASE);
            candidates.push({
              url: directUrl,
              hdrs: isVumetoHost
                ? mediaHdrs
                : { 'User-Agent': BROWSER_UA, Origin: VUMETO_BASE, Referer: `${VUMETO_BASE}/` },
              format: isHls ? 'hls' : 'mp4',
            });
          }
        }

        for (const cand of candidates) {
          try {
            const safeUrl = validateUrl(cand.url, false).toString();
            const probe = await quickProbeStreamUrl(safeUrl, cand.hdrs, cand.format, validateUrl);
            if (!probe.ok) continue;

            const resolved: ResolvedVumetoStream = {
              url: safeUrl,
              format: cand.format,
              headers: cand.hdrs,
              subtitleUrl,
              durationSeconds: typeof json?.duration === 'number' && json.duration > 0 ? json.duration : null,
              provider,
            };

            if (probe.isHevc) {
              if (!hevcFallback) hevcFallback = resolved;
              continue;
            }
            return resolved;
          } catch {
            continue;
          }
        }
      } catch {
        continue;
      }
    }

    return hevcFallback;
  } catch {
    return null;
  }
}

export async function resolveVumetoStream(params: {
  tmdbId: number;
  category: MediaCategory | string;
  tmdbMediaType?: 'movie' | 'tv' | '';
  season?: number;
  episode?: number;
  dub?: 'sub' | 'dub';
  anilistId?: number | null;
  forceRefresh?: boolean;
  validateUrl: SafeUrlValidator;
}): Promise<ResolvedVumetoStream | null> {
  const {
    tmdbId,
    category,
    tmdbMediaType = '',
    season = 1,
    episode = 1,
    dub = 'sub',
    anilistId = null,
    forceRefresh = false,
    validateUrl,
  } = params;

  if (!tmdbId && !anilistId) return null;

  const isMovie =
    category === 'movie' || (category === 'anime' && tmdbMediaType === 'movie');
  const normSeason = isMovie ? 1 : Math.max(1, Number(season) || 1);
  const normEp = isMovie ? 1 : Math.max(1, Number(episode) || 1);
  const normDub: 'sub' | 'dub' = dub === 'dub' ? 'dub' : 'sub';

  const cacheKey = `${category}:${tmdbMediaType || 'auto'}:${tmdbId}:${anilistId || 0}:${normSeason}:${normEp}:${normDub}`;
  if (!forceRefresh) {
    const hit = streamResolveCache.get(cacheKey);
    if (hit && Date.now() - hit.cachedAt < STREAM_RESOLVE_TTL_MS) {
      return hit.value;
    }
  }

  let resolved: ResolvedVumetoStream | null = null;

  // For Anime: use Vumeto's anime embed + aniembed/pp.animex.one first, then standard TV/movie embed fallback
  if (category === 'anime') {
    const attempts: Array<{ idType: 'tmdb' | 'anilist'; idVal: number }> = [];
    if (tmdbId) attempts.push({ idType: 'tmdb', idVal: tmdbId });
    if (anilistId) attempts.push({ idType: 'anilist', idVal: anilistId });

    for (const attempt of attempts) {
      const formatStr = tmdbMediaType === 'movie' ? 'movie' : 'tv';
      const embedPath = `/embed/anime/${attempt.idType}/${attempt.idVal}/${normEp}?season=${normSeason}&format=${formatStr}&dub=${normDub}`;
      const embedUrl = `${VUMETO_BASE}${embedPath}`;
      try {
        const htmlRes = await fetch(embedUrl, {
          headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' },
          signal: AbortSignal.timeout(7000),
        });
        if (!htmlRes.ok) continue;
        const html = await htmlRes.text();
        const meta = parseMetaAttr(html, 'vumeto-session');
        if (!meta.content) continue;

        const resolveUrl = `${VUMETO_BASE}/_player/anime/resolve?idType=${attempt.idType}&id=${attempt.idVal}&episode=${normEp}&season=${normSeason}&format=${formatStr}&dub=${normDub}`;
        const rRes = await fetch(resolveUrl, {
          headers: buildVumetoApiHeaders(embedUrl, meta.content),
          signal: AbortSignal.timeout(7000),
        });
        if (!rRes.ok) continue;
        const json = (await rRes.json().catch(() => null)) as {
          target?: { animeId?: string };
          sources?: Array<{ url?: string; label?: string; type?: string }>;
        } | null;
        const sources = Array.isArray(json?.sources) ? json.sources : [];
        const animeSlugHint = String(json?.target?.animeId || '').trim();

        const matchingSource =
          sources.find((s) => String(s.url || '').includes(`lang=${normDub}`)) ||
          sources[0];
        if ((matchingSource?.url && matchingSource.url.includes('aniembed.se')) || animeSlugHint) {
          resolved = await resolveFromAniembed(
            matchingSource?.url || `${ANIEMBED_BASE}/e/${attempt.idVal}/${normEp}?lang=${normDub}`,
            normEp,
            normDub,
            validateUrl,
            animeSlugHint
          );
          if (resolved) break;
        }
      } catch {
        continue;
      }
    }
  }

  // Standard TV/Movie Vumeto resolution (also fallback for Anime if aniembed didn't resolve)
  if (!resolved && tmdbId) {
    resolved = await resolveStandardVumeto({
      tmdbId,
      mediaType: isMovie ? 'movie' : 'tv',
      season: normSeason,
      episode: normEp,
      validateUrl,
    });
  }

  if (resolved) {
    streamResolveCache.set(cacheKey, { value: resolved, cachedAt: Date.now() });
    pruneMapIfLarge(streamResolveCache, 400);
  }
  return resolved;
}

export function parseTmdbAdminInput(raw: string): {
  tmdbId: number | null;
  mediaTypeHint: 'movie' | 'tv' | '';
  titleQuery: string;
} {
  const clean = String(raw || '').trim();
  if (!clean) return { tmdbId: null, mediaTypeHint: '', titleQuery: '' };

  if (/^\d{1,10}$/.test(clean)) {
    return { tmdbId: Number(clean), mediaTypeHint: '', titleQuery: '' };
  }

  const urlMatch = clean.match(/themoviedb\.org\/(movie|tv)\/(\d{1,10})/i);
  if (urlMatch) {
    return {
      tmdbId: Number(urlMatch[2]),
      mediaTypeHint: urlMatch[1].toLowerCase() === 'tv' ? 'tv' : 'movie',
      titleQuery: '',
    };
  }

  const slashMatch = clean.match(/(?:^|\/)(movie|tv)\/(\d{1,10})(?:[/?#]|$)/i);
  if (slashMatch) {
    return {
      tmdbId: Number(slashMatch[2]),
      mediaTypeHint: slashMatch[1].toLowerCase() === 'tv' ? 'tv' : 'movie',
      titleQuery: '',
    };
  }

  return { tmdbId: null, mediaTypeHint: '', titleQuery: clean };
}

async function fetchWikidataImdbByTmdb(
  tmdbId: number,
  mediaType: 'movie' | 'tv'
): Promise<{ imdbId: string; title: string }> {
  try {
    const prop = mediaType === 'tv' ? 'wdt:P4983' : 'wdt:P4947';
    const sparql = `SELECT ?imdb ?title WHERE {
      ?item ${prop} "${tmdbId}" .
      OPTIONAL { ?item wdt:P345 ?imdb }
      OPTIONAL { ?item rdfs:label ?title . FILTER(LANG(?title)="en") }
    } LIMIT 1`;
    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: { 'User-Agent': 'AITCatalogBot/1.0', Accept: 'application/sparql-results+json' },
        signal: AbortSignal.timeout(5500),
      }
    );
    if (!res.ok) return { imdbId: '', title: '' };
    const json = (await res.json()) as {
      results?: { bindings?: Array<{ imdb?: { value?: string }; title?: { value?: string } }> };
    };
    const row = json?.results?.bindings?.[0];
    return {
      imdbId: (row?.imdb?.value || '').trim(),
      title: (row?.title?.value || '').trim(),
    };
  } catch {
    return { imdbId: '', title: '' };
  }
}

async function fetchCinemetaByImdb(
  imdbId: string,
  mediaType: 'movie' | 'tv'
): Promise<Record<string, unknown> | null> {
  if (!/^tt\d+$/i.test(imdbId)) return null;
  try {
    const cmType = mediaType === 'tv' ? 'series' : 'movie';
    const res = await fetch(
      `https://v3-cinemeta.strem.io/meta/${cmType}/${encodeURIComponent(imdbId)}.json`,
      {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { meta?: Record<string, unknown> };
    return json?.meta || null;
  } catch {
    return null;
  }
}

export async function lookupTmdbAutoMagic(params: {
  tmdbId: number;
  categoryHint?: MediaCategory | 'auto' | '';
  tmdbMediaTypeHint?: 'movie' | 'tv' | '';
  catalogEntry?: {
    title?: string;
    description?: string;
    releaseYear?: number | null;
    thumbnailUrl?: string;
    durationSeconds?: number | null;
    authorOrCreator?: string;
    genres?: string[];
    imdbId?: string | null;
    tmdbMediaType?: 'movie' | 'tv' | '';
    category?: MediaCategory;
    anilistId?: number | null;
  } | null;
  omdbFetchJson: OmdbFetcher;
}): Promise<TmdbLookupResult | null> {
  const {
    tmdbId,
    categoryHint = 'auto',
    tmdbMediaTypeHint = '',
    catalogEntry = null,
    omdbFetchJson,
  } = params;

  if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null;

  const preferredType: 'movie' | 'tv' =
    tmdbMediaTypeHint ||
    (categoryHint === 'tv_show' ? 'tv' : categoryHint === 'movie' ? 'movie' : '') ||
    (catalogEntry?.tmdbMediaType === 'tv' ? 'tv' : catalogEntry?.tmdbMediaType === 'movie' ? 'movie' : 'movie');

  const cacheKey = `${tmdbId}:${categoryHint || 'auto'}:${preferredType}`;
  const cached = metadataCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < METADATA_CACHE_TTL_MS) {
    return cached.value;
  }

  // 1. Optional direct TMDB API if TMDB_API_KEY is present in server env
  const tmdbApiKey = (process.env.TMDB_API_KEY || '').trim();
  const tryMediaOrder: Array<'movie' | 'tv'> =
    preferredType === 'tv' ? ['tv', 'movie'] : ['movie', 'tv'];

  if (tmdbApiKey) {
    for (const mType of tryMediaOrder) {
      try {
        const res = await fetch(
          `https://api.themoviedb.org/3/${mType}/${tmdbId}?api_key=${encodeURIComponent(
            tmdbApiKey
          )}&append_to_response=external_ids,credits`,
          { signal: AbortSignal.timeout(6000) }
        );
        if (!res.ok) continue;
        const d = (await res.json()) as Record<string, unknown>;
        const title = String(d.title || d.name || '').trim();
        if (!title) continue;

        const genres = Array.isArray(d.genres)
          ? (d.genres as Array<{ name?: string }>).map((g) => String(g.name || '')).filter(Boolean)
          : [];
        const dateStr = String(d.release_date || d.first_air_date || '');
        const yearMatch = dateStr.match(/^(\d{4})/);
        const runtimeMin =
          typeof d.runtime === 'number'
            ? d.runtime
            : Array.isArray(d.episode_run_time) && typeof d.episode_run_time[0] === 'number'
            ? (d.episode_run_time[0] as number)
            : mType === 'movie'
            ? 110
            : 45;
        const posterPath = String(d.poster_path || '');
        const ext = (d.external_ids as Record<string, unknown> | undefined) || {};
        const imdbId = String(d.imdb_id || ext.imdb_id || '').trim();

        const credits = (d.credits as { crew?: Array<{ job?: string; name?: string }> }) || {};
        const director = credits.crew?.find((c) => c.job === 'Director')?.name;
        const creators = Array.isArray(d.created_by)
          ? (d.created_by as Array<{ name?: string }>).map((c) => c.name).filter(Boolean)
          : [];
        const origLang = String(d.original_language || '').toLowerCase();
        const isAnime =
          categoryHint === 'anime' ||
          (genres.some((g) => g.toLowerCase() === 'animation') && origLang === 'ja');
        const resolvedCategory: MediaCategory = isAnime
          ? 'anime'
          : mType === 'tv'
          ? 'tv_show'
          : 'movie';

        const seasons = Array.isArray(d.seasons)
          ? (d.seasons as Array<{ season_number?: number; name?: string; episode_count?: number }>)
              .filter((s) => (s.season_number || 0) > 0)
              .map((s) => ({
                seasonNumber: Number(s.season_number),
                name: String(s.name || `Season ${s.season_number}`),
                episodeCount: Number(s.episode_count) || 0,
              }))
          : [];

        const result: TmdbLookupResult = {
          tmdbId,
          tmdbMediaType: mType,
          imdbId,
          title,
          description: String(d.overview || '').trim(),
          releaseYear: yearMatch ? Number(yearMatch[1]) : null,
          posterUrl: posterPath ? `https://image.tmdb.org/t/p/w780${posterPath}` : '',
          durationSeconds: runtimeMin ? runtimeMin * 60 : null,
          authorOrCreator: director || creators[0] || '',
          category: resolvedCategory,
          genres: genres.slice(0, 6),
          totalSeasons: Number(d.number_of_seasons) || seasons.length,
          totalEpisodes: Number(d.number_of_episodes) || null,
          seasons,
        };
        metadataCache.set(cacheKey, { value: result, cachedAt: Date.now() });
        pruneMapIfLarge(metadataCache, 500);
        return result;
      } catch {
        continue;
      }
    }
  }

  // 2. Zero-Key Auto-Magic via Vumeto Boot/Anime Map + Wikidata + Cinemeta + OMDb
  if (categoryHint === 'anime') {
    for (const fmt of ['tv', 'movie'] as const) {
      try {
        const embedPath = `/embed/anime/tmdb/${tmdbId}/1?season=1&format=${fmt}&dub=sub`;
        const embedUrl = `${VUMETO_BASE}${embedPath}`;
        const htmlRes = await fetch(embedUrl, {
          headers: { 'User-Agent': BROWSER_UA },
          signal: AbortSignal.timeout(6500),
        });
        if (!htmlRes.ok) continue;
        const html = await htmlRes.text();
        const meta = parseMetaAttr(html, 'vumeto-session');
        if (!meta.content) continue;
        const mapRes = await fetch(
          `${VUMETO_BASE}/_player/anime/map?idType=tmdb&id=${tmdbId}&episode=1&season=1&format=${fmt}&dub=sub`,
          {
            headers: buildVumetoApiHeaders(embedUrl, meta.content),
            signal: AbortSignal.timeout(6500),
          }
        );
        if (!mapRes.ok) continue;
        const mapData = (await mapRes.json().catch(() => null)) as {
          media?: {
            title?: string;
            year?: string | number;
            imdbId?: string;
            totalSeasons?: number;
            genres?: string[];
            overview?: string;
            cover?: string;
            poster?: string;
            anilistId?: number;
          };
        } | null;
        if (mapData?.media?.title) {
          const totalSeasons = Number(mapData.media.totalSeasons) || (fmt === 'tv' ? 1 : 0);
          const result: TmdbLookupResult = {
            tmdbId,
            tmdbMediaType: fmt,
            imdbId: String(mapData.media.imdbId || catalogEntry?.imdbId || '').trim(),
            anilistId: Number(mapData.media.anilistId) || catalogEntry?.anilistId || null,
            title: String(mapData.media.title).trim(),
            description: String(mapData.media.overview || catalogEntry?.description || '').trim(),
            releaseYear: mapData.media.year ? Number(mapData.media.year) : catalogEntry?.releaseYear || null,
            posterUrl: String(mapData.media.cover || mapData.media.poster || catalogEntry?.thumbnailUrl || ''),
            durationSeconds: catalogEntry?.durationSeconds || (fmt === 'movie' ? 6000 : 1440),
            authorOrCreator: catalogEntry?.authorOrCreator || 'Animation Studio',
            category: 'anime',
            genres: Array.isArray(mapData.media.genres) && mapData.media.genres.length
              ? mapData.media.genres.slice(0, 6)
              : ['Anime'],
            totalSeasons,
            seasons: Array.from({ length: totalSeasons }, (_, i) => ({
              seasonNumber: i + 1,
              name: `Season ${i + 1}`,
              episodeCount: 0,
            })),
          };
          metadataCache.set(cacheKey, { value: result, cachedAt: Date.now() });
          pruneMapIfLarge(metadataCache, 500);
          return result;
        }
      } catch {
        continue;
      }
    }
  }

  for (const mType of tryMediaOrder) {
    const embedUrl =
      mType === 'movie'
        ? `${VUMETO_BASE}/embed/movie/${tmdbId}`
        : `${VUMETO_BASE}/embed/tv/${tmdbId}/1/1`;
    let boot: { title?: string; year?: string | number; poster?: string; genres?: string[] } | null = null;
    try {
      const htmlRes = await fetch(embedUrl, {
        headers: { 'User-Agent': BROWSER_UA },
        signal: AbortSignal.timeout(6500),
      });
      if (htmlRes.ok) {
        const html = await htmlRes.text();
        boot = parseVumetoBootJson(html);
      }
    } catch {}

    // If neither Vumeto boot nor catalogEntry has info on first try, try next mediaType
    if (!boot?.title && (!catalogEntry || catalogEntry.tmdbMediaType !== mType)) {
      const wdCheck = await fetchWikidataImdbByTmdb(tmdbId, mType);
      if (!wdCheck.imdbId && !wdCheck.title) {
        continue;
      }
      boot = { title: wdCheck.title };
    }

    const wd = await fetchWikidataImdbByTmdb(tmdbId, mType);
    const imdbId =
      (catalogEntry?.tmdbMediaType === mType && catalogEntry?.imdbId ? catalogEntry.imdbId : '') ||
      wd.imdbId;

    const [cmMeta, omdbRes] = await Promise.all([
      imdbId ? fetchCinemetaByImdb(imdbId, mType) : Promise.resolve(null),
      imdbId
        ? omdbFetchJson({ i: imdbId, plot: 'full' }).catch(() => ({
            ok: false,
            status: 500,
            data: {} as Record<string, unknown>,
          }))
        : boot?.title
        ? omdbFetchJson({
            t: boot.title,
            type: mType === 'tv' ? 'series' : 'movie',
            plot: 'full',
          }).catch(() => ({
            ok: false,
            status: 500,
            data: {} as Record<string, unknown>,
          }))
        : Promise.resolve({
            ok: false,
            status: 500,
            data: {} as Record<string, unknown>,
          }),
    ]);

    const rawOmdbData = (omdbRes?.data || {}) as Record<string, unknown>;
    const omdbData: Record<string, unknown> =
      omdbRes.ok && rawOmdbData.Response !== 'False' ? rawOmdbData : {};

    const title = String(
      boot?.title || cmMeta?.name || omdbData.Title || catalogEntry?.title || ''
    ).trim();
    if (!title) continue;

    const genresRaw =
      (Array.isArray(boot?.genres) && boot.genres.length ? boot.genres : null) ||
      (Array.isArray(cmMeta?.genres) && (cmMeta.genres as string[]).length
        ? (cmMeta.genres as string[])
        : null) ||
      (typeof omdbData.Genre === 'string' && omdbData.Genre !== 'N/A'
        ? omdbData.Genre.split(',').map((g: string) => g.trim()).filter(Boolean)
        : null) ||
      catalogEntry?.genres ||
      [];

    const yearStr = String(boot?.year || omdbData.Year || cmMeta?.year || '').match(/(\d{4})/);
    const releaseYear = yearStr ? Number(yearStr[1]) : catalogEntry?.releaseYear ?? null;

    const posterUrl = String(
      boot?.poster ||
        cmMeta?.poster ||
        (omdbData.Poster && omdbData.Poster !== 'N/A' ? omdbData.Poster : '') ||
        catalogEntry?.thumbnailUrl ||
        ''
    ).trim();

    const description = String(
      cmMeta?.description ||
        (omdbData.Plot && omdbData.Plot !== 'N/A' ? omdbData.Plot : '') ||
        catalogEntry?.description ||
        `${title} (${releaseYear || 'Feature'}).`
    ).trim();

    const creator = String(
      (Array.isArray(cmMeta?.director) && (cmMeta.director as string[])[0]) ||
        (Array.isArray(cmMeta?.writer) && (cmMeta.writer as string[])[0]) ||
        (omdbData.Director && omdbData.Director !== 'N/A'
          ? String(omdbData.Director).split(',')[0].trim()
          : '') ||
        (omdbData.Writer && omdbData.Writer !== 'N/A'
          ? String(omdbData.Writer).split(',')[0].trim()
          : '') ||
        catalogEntry?.authorOrCreator ||
        (mType === 'tv' ? 'Television Series' : 'Feature Film')
    ).trim();

    const rtStr = String(omdbData.Runtime || cmMeta?.runtime || '').match(/(\d+)/);
    const durationSeconds = rtStr
      ? Number(rtStr[1]) * 60
      : catalogEntry?.durationSeconds || (mType === 'tv' ? 2700 : 6300);

    // Determine seasons from Cinemeta videos or OMDb totalSeasons
    const seasonCounts = new Map<number, number>();
    if (Array.isArray(cmMeta?.videos)) {
      for (const v of cmMeta.videos as Array<{ season?: number }>) {
        const s = Number(v?.season);
        if (s > 0) seasonCounts.set(s, (seasonCounts.get(s) || 0) + 1);
      }
    }
    const omdbSeasons = Number(omdbData.totalSeasons) || 0;
    const maxSeasonNum = Math.max(
      omdbSeasons,
      seasonCounts.size > 0 ? Math.max(...seasonCounts.keys()) : 0,
      mType === 'tv' ? 1 : 0
    );
    const seasons =
      mType === 'tv'
        ? Array.from({ length: maxSeasonNum }, (_, idx) => {
            const sn = idx + 1;
            return {
              seasonNumber: sn,
              name: `Season ${sn}`,
              episodeCount: seasonCounts.get(sn) || 0,
            };
          })
        : [];

    const omdbLang = String(omdbData.Language || '').toLowerCase();
    const omdbCountry = String(omdbData.Country || '').toLowerCase();
    const looksJapaneseAnim =
      genresRaw.some((g) => g.toLowerCase() === 'animation') &&
      (omdbLang.includes('japanese') || omdbCountry.includes('japan'));

    const resolvedCategory: MediaCategory =
      categoryHint && categoryHint !== 'auto'
        ? categoryHint
        : looksJapaneseAnim
        ? 'anime'
        : mType === 'tv'
        ? 'tv_show'
        : 'movie';

    const finalImdb = String(
      imdbId || (omdbData.imdbID && omdbData.imdbID !== 'N/A' ? omdbData.imdbID : '')
    ).trim();

    const result: TmdbLookupResult = {
      tmdbId,
      tmdbMediaType: mType,
      imdbId: finalImdb,
      anilistId: catalogEntry?.anilistId || null,
      title,
      description,
      releaseYear,
      posterUrl,
      durationSeconds,
      authorOrCreator: creator,
      category: resolvedCategory,
      genres: genresRaw.slice(0, 6),
      totalSeasons: maxSeasonNum,
      seasons,
    };

    metadataCache.set(cacheKey, { value: result, cachedAt: Date.now() });
    pruneMapIfLarge(metadataCache, 500);
    return result;
  }

  return null;
}

export async function fetchSeasonEpisodesMetadata(params: {
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  seasonNumber: number;
  imdbId?: string;
  totalEpisodesHint?: number | null;
  omdbFetchJson: OmdbFetcher;
}): Promise<SeasonMetadataPayload> {
  const {
    tmdbId,
    mediaType,
    seasonNumber = 1,
    imdbId = '',
    totalEpisodesHint = null,
    omdbFetchJson,
  } = params;

  const normSeason = Math.max(1, Number(seasonNumber) || 1);
  if (mediaType === 'movie') {
    return {
      tmdbId,
      mediaType: 'movie',
      totalSeasons: 0,
      seasons: [],
      activeSeason: 1,
      episodes: [],
    };
  }

  const cacheKey = `${tmdbId}:${normSeason}:${imdbId || 'none'}`;
  const cached = seasonEpisodesCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < SEASON_CACHE_TTL_MS) {
    return cached.value;
  }

  // 1. Optional direct TMDB API if configured
  const tmdbApiKey = (process.env.TMDB_API_KEY || '').trim();
  if (tmdbApiKey) {
    try {
      const [showRes, seasonRes] = await Promise.all([
        fetch(`https://api.themoviedb.org/3/tv/${tmdbId}?api_key=${encodeURIComponent(tmdbApiKey)}`, {
          signal: AbortSignal.timeout(5000),
        }),
        fetch(
          `https://api.themoviedb.org/3/tv/${tmdbId}/season/${normSeason}?api_key=${encodeURIComponent(
            tmdbApiKey
          )}`,
          { signal: AbortSignal.timeout(5000) }
        ),
      ]);
      if (seasonRes.ok) {
        const showJson = showRes.ok
          ? ((await showRes.json()) as {
              seasons?: Array<{ season_number?: number; name?: string; episode_count?: number }>;
            })
          : {};
        const sJson = (await seasonRes.json()) as {
          episodes?: Array<{
            episode_number?: number;
            season_number?: number;
            name?: string;
            overview?: string;
            runtime?: number;
          }>;
        };
        const seasons = Array.isArray(showJson.seasons)
          ? showJson.seasons
              .filter((s) => (s.season_number || 0) > 0)
              .map((s) => ({
                seasonNumber: Number(s.season_number),
                name: String(s.name || `Season ${s.season_number}`),
                episodeCount: Number(s.episode_count) || 0,
              }))
          : [{ seasonNumber: normSeason, name: `Season ${normSeason}`, episodeCount: sJson.episodes?.length || 0 }];

        const episodes = Array.isArray(sJson.episodes)
          ? sJson.episodes.map((ep) => ({
              episodeNumber: Number(ep.episode_number) || 1,
              seasonNumber: Number(ep.season_number) || normSeason,
              title: String(ep.name || `Episode ${ep.episode_number}`),
              description: String(ep.overview || '').trim(),
              durationSeconds: typeof ep.runtime === 'number' && ep.runtime > 0 ? ep.runtime * 60 : null,
            }))
          : [];

        const payload: SeasonMetadataPayload = {
          tmdbId,
          mediaType: 'tv',
          totalSeasons: seasons.length || 1,
          seasons,
          activeSeason: normSeason,
          episodes,
        };
        seasonEpisodesCache.set(cacheKey, { value: payload, cachedAt: Date.now() });
        pruneMapIfLarge(seasonEpisodesCache, 500);
        return payload;
      }
    } catch {}
  }

  // 2. Resolve IMDb ID via Wikidata if missing, then query Cinemeta & OMDb
  let resolvedImdb = imdbId.trim();
  if (!resolvedImdb) {
    const wd = await fetchWikidataImdbByTmdb(tmdbId, 'tv');
    resolvedImdb = wd.imdbId;
  }

  const cmMeta = resolvedImdb ? await fetchCinemetaByImdb(resolvedImdb, 'tv') : null;
  if (cmMeta && Array.isArray(cmMeta.videos) && (cmMeta.videos as unknown[]).length > 0) {
    const videos = cmMeta.videos as Array<{
      season?: number;
      episode?: number;
      number?: number;
      name?: string;
      title?: string;
      overview?: string;
    }>;
    const seasonMap = new Map<number, number>();
    const episodes: SeasonEpisodeSummary[] = [];
    for (const v of videos) {
      const s = Number(v.season) || 0;
      const e = Number(v.episode ?? v.number) || 0;
      if (s <= 0 || e <= 0) continue;
      seasonMap.set(s, (seasonMap.get(s) || 0) + 1);
      if (s === normSeason) {
        episodes.push({
          episodeNumber: e,
          seasonNumber: s,
          title: String(v.name || v.title || `Episode ${e}`),
          description: stripHtml(String(v.overview || '')),
          durationSeconds: null,
        });
      }
    }
    episodes.sort((a, b) => a.episodeNumber - b.episodeNumber);
    const seasons = Array.from(seasonMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([sn, count]) => ({
        seasonNumber: sn,
        name: `Season ${sn}`,
        episodeCount: count,
      }));

    if (episodes.length > 0) {
      const payload: SeasonMetadataPayload = {
        tmdbId,
        mediaType: 'tv',
        totalSeasons: seasons.length,
        seasons,
        activeSeason: normSeason,
        episodes,
      };
      seasonEpisodesCache.set(cacheKey, { value: payload, cachedAt: Date.now() });
      pruneMapIfLarge(seasonEpisodesCache, 500);
      return payload;
    }
  }

  // 3. OMDb Season Fallback
  if (resolvedImdb) {
    try {
      const [showInfo, seasonInfo] = await Promise.all([
        omdbFetchJson({ i: resolvedImdb }),
        omdbFetchJson({ i: resolvedImdb, Season: String(normSeason) }),
      ]);
      const totalSeasons = Math.max(1, Number(showInfo.data?.totalSeasons) || 1);
      const rawEps = Array.isArray(seasonInfo.data?.Episodes)
        ? (seasonInfo.data.Episodes as Array<Record<string, unknown>>)
        : [];
      if (rawEps.length > 0) {
        const episodes = rawEps.map((ep) => ({
          episodeNumber: Number(ep.Episode) || 1,
          seasonNumber: normSeason,
          title: String(ep.Title || `Episode ${ep.Episode}`),
          description: `Released: ${ep.Released || 'N/A'}`,
          durationSeconds: null,
        }));
        const seasons = Array.from({ length: totalSeasons }, (_, i) => ({
          seasonNumber: i + 1,
          name: `Season ${i + 1}`,
          episodeCount: i + 1 === normSeason ? episodes.length : 0,
        }));
        const payload: SeasonMetadataPayload = {
          tmdbId,
          mediaType: 'tv',
          totalSeasons,
          seasons,
          activeSeason: normSeason,
          episodes,
        };
        seasonEpisodesCache.set(cacheKey, { value: payload, cachedAt: Date.now() });
        pruneMapIfLarge(seasonEpisodesCache, 500);
        return payload;
      }
    } catch {}
  }

  // 4. Synthetic Episode List fallback (e.g., from anime totalEpisodesHint)
  const epCount = Math.max(1, Math.min(100, Number(totalEpisodesHint) || 12));
  const payload: SeasonMetadataPayload = {
    tmdbId,
    mediaType: 'tv',
    totalSeasons: 1,
    seasons: [{ seasonNumber: 1, name: 'Season 1', episodeCount: epCount }],
    activeSeason: 1,
    episodes: Array.from({ length: epCount }, (_, i) => ({
      episodeNumber: i + 1,
      seasonNumber: 1,
      title: `Episode ${i + 1}`,
      description: '',
      durationSeconds: null,
    })),
  };
  seasonEpisodesCache.set(cacheKey, { value: payload, cachedAt: Date.now() });
  pruneMapIfLarge(seasonEpisodesCache, 500);
  return payload;
}
