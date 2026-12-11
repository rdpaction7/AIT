/**
 * Anime & Books Resolver Engine
 * Primary Anime Server: aryaniiil/anime-api (configured via ANIME_API_BASE_URL or CF_M3U8_WORKER_URL)
 * Fallbacks: AniList + AniEmbed.se, MangaDex for PDF/books.
 * All upstream provider calls and media URLs stay strictly on the server.
 */
import type { SafeUrlValidator } from './vumetoEngine.ts';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface ConsumetStreamResult {
  url: string;
  format: 'hls' | 'mp4' | 'pdf';
  headers: Record<string, string>;
  subtitleUrl?: string;
  durationSeconds?: number | null;
  provider: string;
  directSegmentProxy?: boolean;
}

const DEFAULT_CF_M3U8_WORKER_URL = 'https://orange-pond-d48f.tanishqlalwani202.workers.dev';

function getAnimeApiBaseUrl(): string {
  const primary = (process.env.ANIME_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (primary) return primary;
  const worker = (process.env.CF_M3U8_WORKER_URL || DEFAULT_CF_M3U8_WORKER_URL).trim().replace(/\/+$/, '');
  return worker;
}

interface AnimeApiSourceCandidate {
  url?: string;
  file?: string;
  stream?: string;
  type?: string;
  quality?: string;
  isM3U8?: boolean;
}

interface AnimeApiResponseShape {
  url?: string;
  stream?: string;
  referer?: string;
  headers?: Record<string, string>;
  sources?: AnimeApiSourceCandidate[];
  subtitles?: Array<{ url?: string; file?: string; lang?: string; label?: string; kind?: string; default?: boolean }>;
  tracks?: Array<{ url?: string; file?: string; lang?: string; label?: string; kind?: string; default?: boolean }>;
}

async function resolveFromAnimeApi(params: {
  baseUrl: string;
  anilistId?: number | string | null;
  title?: string;
  episode: number;
  dub: 'sub' | 'dub';
  validateUrl: SafeUrlValidator;
}): Promise<ConsumetStreamResult | null> {
  const { baseUrl, anilistId, title = '', episode, dub, validateUrl } = params;
  const safeBase = validateUrl(baseUrl, false).toString().replace(/\/+$/, '');

  const queryCandidates = Array.from(
    new Set(
      [title.trim(), anilistId ? String(anilistId).trim() : ''].filter(Boolean)
    )
  );
  if (queryCandidates.length === 0) return null;

  for (const q of queryCandidates) {
    const extractEndpoints = [
      `${safeBase}/anime/extract/${encodeURIComponent(q)}?e=${encodeURIComponent(String(episode))}&type=${encodeURIComponent(dub)}`,
      ...(anilistId
        ? [
            `${safeBase}/anime/extract?id=${encodeURIComponent(String(anilistId))}&e=${encodeURIComponent(
              String(episode)
            )}&type=${encodeURIComponent(dub)}`,
          ]
        : []),
    ];

    for (const endpoint of extractEndpoints) {
      try {
        const res = await fetch(endpoint, {
          headers: {
            'User-Agent': BROWSER_UA,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(9000),
        });
        if (!res.ok) continue;

        const data = (await res.json().catch(() => null)) as AnimeApiResponseShape | null;
        if (!data || typeof data !== 'object') continue;

        const rawHeaders: Record<string, string> = {
          'User-Agent': BROWSER_UA,
        };
        if (data.headers && typeof data.headers === 'object') {
          for (const [k, v] of Object.entries(data.headers)) {
            if (typeof v === 'string' && v.trim()) {
              rawHeaders[k] = v.trim();
            }
          }
        }
        if (typeof data.referer === 'string' && data.referer.trim() && !rawHeaders.Referer) {
          rawHeaders.Referer = data.referer.trim();
        }
        if (rawHeaders.Referer && !rawHeaders.Origin) {
          try {
            rawHeaders.Origin = new URL(rawHeaders.Referer).origin;
          } catch {}
        }

        const candidateList: AnimeApiSourceCandidate[] = [];
        if (Array.isArray(data.sources)) {
          candidateList.push(...data.sources);
        }
        if (data.url || data.stream) {
          candidateList.push({ url: data.url || data.stream });
        }

        const subList = [...(data.subtitles || []), ...(data.tracks || [])].filter((t) => {
          const u = t?.url || t?.file;
          if (!u) return false;
          const kind = `${t.kind || ''} ${t.label || ''}`.toLowerCase();
          return !/thumb|storyboard|chapter/.test(kind) && !/thumbnail|storyboard/i.test(u);
        });
        const bestSub =
          subList.find(
            (t) =>
              /en/i.test(String(t.lang || '')) ||
              /english/i.test(String(t.label || '')) ||
              t.default
          ) || subList[0];
        const rawSubUrl = bestSub?.url || bestSub?.file;
        let subtitleUrl: string | undefined;
        if (rawSubUrl) {
          try {
            subtitleUrl = validateUrl(rawSubUrl, false).toString();
          } catch {
            subtitleUrl = undefined;
          }
        }

        for (const src of candidateList) {
          const rawUrl = String(src.url || src.file || src.stream || '').trim();
          if (!rawUrl) continue;
          try {
            const safeStream = validateUrl(rawUrl, false).toString();
            const isHls =
              Boolean(src.isM3U8) ||
              /hls|mpegurl/i.test(String(src.type || '')) ||
              /\.m3u8(\?|$)/i.test(safeStream);

            return {
              url: safeStream,
              format: isHls ? 'hls' : 'mp4',
              headers: rawHeaders,
              subtitleUrl,
              provider: 'anime-api',
              directSegmentProxy: isHls,
            };
          } catch {
            continue;
          }
        }
      } catch {
        continue;
      }
    }
  }

  return null;
}

export async function resolveConsumetAnimeStream(params: {
  anilistId?: number | string | null;
  tmdbId?: number | string | null;
  title?: string;
  season?: number;
  episode?: number;
  dub?: 'sub' | 'dub';
  validateUrl: SafeUrlValidator;
}): Promise<ConsumetStreamResult | null> {
  const { anilistId, tmdbId, title = '', episode = 1, dub = 'sub', validateUrl } = params;

  try {
    // 1. Primary Anime Server: aryaniiil/anime-api (FastAPI / Cloudflare Worker)
    const animeApiBase = getAnimeApiBaseUrl();
    if (animeApiBase) {
      const primaryResult = await resolveFromAnimeApi({
        baseUrl: animeApiBase,
        anilistId,
        title,
        episode,
        dub,
        validateUrl,
      });
      if (primaryResult) {
        return primaryResult;
      }
    }

    // 2. Fallback: AniList + AniEmbed resolver
    const query = title ? encodeURIComponent(title) : anilistId ? String(anilistId) : String(tmdbId || '');
    if (!query) return null;

    let resolvedAniId = anilistId;
    if (!resolvedAniId && title) {
      try {
        const anilistRes = await fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            query: `query ($search: String) { Media (search: $search, type: ANIME) { id episodes } }`,
            variables: { search: title },
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (anilistRes.ok) {
          const json = await anilistRes.json();
          resolvedAniId = json?.data?.Media?.id;
        }
      } catch {}
    }

    const targetAniId = resolvedAniId || 1;
    const aniembedUrl = `https://aniembed.se/embed/${targetAniId}/${episode}?dub=${dub}`;
    const res = await fetch(aniembedUrl, {
      headers: { 'User-Agent': BROWSER_UA, Referer: 'https://aniembed.se/' },
      signal: AbortSignal.timeout(7000),
    });

    if (res.ok) {
      const html = await res.text();
      const sourceMatch = html.match(/https?:\/\/[^\s"'<>]+?\.(m3u8|mp4)(\?[^\s"'<>]+)?/i);
      if (sourceMatch?.[0]) {
        const streamUrl = validateUrl(sourceMatch[0], false).toString();
        const isHls = streamUrl.includes('.m3u8');
        return {
          url: streamUrl,
          format: isHls ? 'hls' : 'mp4',
          headers: { 'User-Agent': BROWSER_UA, Referer: 'https://aniembed.se/' },
          provider: 'consumet-aniembed',
        };
      }
    }
  } catch {}

  return null;
}

export async function resolveConsumetBookOrPdf(params: {
  query?: string;
  mangaId?: string;
  validateUrl: SafeUrlValidator;
}): Promise<ConsumetStreamResult | null> {
  const { query = '', mangaId = '', validateUrl } = params;
  try {
    let targetMangaId = mangaId.trim();
    if (!targetMangaId && query.trim()) {
      const searchUrl = `https://api.mangadex.org/manga?title=${encodeURIComponent(query.trim())}&limit=1`;
      const res = await fetch(searchUrl, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) return null;
      const json = (await res.json().catch(() => null)) as { data?: Array<{ id?: string }> } | null;
      targetMangaId = String(json?.data?.[0]?.id || '').trim();
    }
    if (!targetMangaId) return null;

    const feedRes = await fetch(
      `https://api.mangadex.org/manga/${encodeURIComponent(targetMangaId)}/feed?translatedLanguage[]=en&order[chapter]=asc&limit=3`,
      {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      }
    );
    if (!feedRes.ok) return null;
    const feedJson = (await feedRes.json().catch(() => null)) as {
      data?: Array<{ id?: string }>;
    } | null;
    const targetChapter = String(feedJson?.data?.[0]?.id || '').trim();
    if (!targetChapter) return null;

    const serverRes = await fetch(
      `https://api.mangadex.org/at-home/server/${encodeURIComponent(targetChapter)}`,
      {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      }
    );
    if (!serverRes.ok) return null;
    const serverJson = (await serverRes.json().catch(() => null)) as {
      baseUrl?: string;
      chapter?: { hash?: string; data?: string[] };
    } | null;
    const baseUrl = serverJson?.baseUrl;
    const hash = serverJson?.chapter?.hash;
    const dataFile = serverJson?.chapter?.data?.[0];

    if (baseUrl && hash && dataFile) {
      const pageUrl = `${baseUrl}/data/${hash}/${dataFile}`;
      const safePage = validateUrl(pageUrl, false).toString();
      return {
        url: safePage,
        format: 'pdf',
        headers: { 'User-Agent': BROWSER_UA, Referer: 'https://mangadex.org/' },
        provider: 'consumet-mangadex',
      };
    }
  } catch {}

  return null;
}
