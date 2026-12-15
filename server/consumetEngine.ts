/**
 * Anime & Books Resolver Engine
 * Primary Anime Server: aryaniiil/anime-api (configured via ANIME_API_BASE_URL or CF_M3U8_WORKER_URL)
 * Fallbacks: AniList + AniEmbed.se, MangaDex for PDF/books.
 * All upstream provider calls and media URLs stay strictly on the server.
 */
import type { SafeUrlValidator } from './vumetoEngine.ts';
import { resolveHiAnimeStream } from './hianimeEngine.ts';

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
  const env = typeof process !== 'undefined' && process.env ? process.env : undefined;
  const primary = (env?.ANIME_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (primary) return primary;
  const worker = (env?.CF_M3U8_WORKER_URL || '').trim().replace(/\/+$/, '');
  if (worker && worker !== DEFAULT_CF_M3U8_WORKER_URL) return worker;
  return '';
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
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) continue;

        const data = (await res.json().catch(() => null)) as (AnimeApiResponseShape & { service?: string }) | null;
        if (!data || typeof data !== 'object' || data.service === 'anime-m3u8-cloudflare-worker') continue;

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
  malId?: number | string | null;
  tmdbId?: number | string | null;
  title?: string;
  season?: number;
  episode?: number;
  dub?: 'sub' | 'dub';
  validateUrl: SafeUrlValidator;
}): Promise<ConsumetStreamResult | null> {
  const { anilistId, malId, tmdbId, title = '', season = 1, episode = 1, dub = 'sub', validateUrl } = params;

  try {
    // 1. Optional custom Anime API endpoint (only when explicitly configured via env)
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
        return { ...primaryResult, directSegmentProxy: false };
      }
    }

    // 2. Direct HiAnime + AniEmbed/Animex + Zanix engine (supports AniList, MAL, TMDB & title cross-ID lookup)
    const hiResult = await resolveHiAnimeStream({
      anilistId: Number(anilistId) || null,
      malId: Number(malId) || null,
      tmdbId: Number(tmdbId) || null,
      title,
      season,
      episode,
      dub,
      validateUrl,
    });
    if (hiResult) {
      return {
        url: hiResult.url,
        format: hiResult.format,
        headers: hiResult.headers,
        subtitleUrl: hiResult.subtitleUrl,
        durationSeconds: hiResult.durationSeconds ?? null,
        provider: hiResult.provider,
        directSegmentProxy: false,
      };
    }

    // 3. Last-chance direct HTML scan on corrected AniEmbed `/e/` path if AniList ID is resolved
    let resolvedAniId = Number(anilistId) || 0;
    if (!resolvedAniId && title) {
      try {
        const anilistRes = await fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            query: `query ($search: String) { Media (search: $search, type: ANIME) { id episodes } }`,
            variables: { search: title },
          }),
          signal: AbortSignal.timeout(4500),
        });
        if (anilistRes.ok) {
          const json = (await anilistRes.json().catch(() => null)) as {
            data?: { Media?: { id?: number } };
          } | null;
          resolvedAniId = Number(json?.data?.Media?.id) || 0;
        }
      } catch {}
    }

    if (resolvedAniId > 0) {
      const aniembedUrl = `https://aniembed.se/e/${resolvedAniId}/${episode}?lang=${dub}`;
      const res = await fetch(aniembedUrl, {
        headers: { 'User-Agent': BROWSER_UA, Referer: 'https://aniembed.se/' },
        signal: AbortSignal.timeout(5500),
      });

      if (res.ok) {
        const html = await res.text();
        const sourceMatch = html.match(/https?:\/\/[^\s"'<>]+?\.(m3u8|mp4)(\?[^\s"'<>]+)?/i);
        if (sourceMatch?.[0]) {
          const streamUrl = validateUrl(sourceMatch[0], false).toString();
          const isHls = /\.m3u8(\?|$)/i.test(streamUrl);
          return {
            url: streamUrl,
            format: isHls ? 'hls' : 'mp4',
            headers: { 'User-Agent': BROWSER_UA, Referer: 'https://aniembed.se/' },
            provider: 'consumet-aniembed',
            directSegmentProxy: false,
          };
        }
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
  const cleanQuery = query.trim();

  // 1. MangaDex readable chapters (skip externalUrl-only licensed entries & 0-page entries)
  try {
    let targetMangaId = mangaId.trim();
    if (!targetMangaId && cleanQuery) {
      const searchUrl = `https://api.mangadex.org/manga?title=${encodeURIComponent(cleanQuery)}&limit=5`;
      const res = await fetch(searchUrl, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as { data?: Array<{ id?: string }> } | null;
        const candidates = Array.isArray(json?.data) ? json.data : [];
        for (const cand of candidates) {
          if (!cand?.id) continue;
          const feedRes = await fetch(
            `https://api.mangadex.org/manga/${encodeURIComponent(cand.id)}/feed?translatedLanguage[]=en&order[chapter]=asc&limit=10`,
            {
              headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
              signal: AbortSignal.timeout(5000),
            }
          );
          if (!feedRes.ok) continue;
          const feedJson = (await feedRes.json().catch(() => null)) as {
            data?: Array<{ id?: string; attributes?: { externalUrl?: string | null; pages?: number } }>;
          } | null;
          const readable = (feedJson?.data || []).find(
            (ch) => ch?.id && !ch.attributes?.externalUrl && Number(ch.attributes?.pages ?? 1) > 0
          );
          if (readable?.id) {
            targetMangaId = cand.id;
            const serverRes = await fetch(
              `https://api.mangadex.org/at-home/server/${encodeURIComponent(readable.id)}`,
              {
                headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
                signal: AbortSignal.timeout(5000),
              }
            );
            if (serverRes.ok) {
              const serverJson = (await serverRes.json().catch(() => null)) as {
                baseUrl?: string;
                chapter?: { hash?: string; data?: string[] };
              } | null;
              const baseUrl = serverJson?.baseUrl;
              const hash = serverJson?.chapter?.hash;
              const dataFile = serverJson?.chapter?.data?.[0];
              if (baseUrl && hash && dataFile) {
                const safePage = validateUrl(`${baseUrl}/data/${hash}/${dataFile}`, false).toString();
                return {
                  url: safePage,
                  format: 'pdf',
                  headers: { 'User-Agent': BROWSER_UA, Referer: 'https://mangadex.org/' },
                  provider: 'consumet-mangadex',
                };
              }
            }
          }
        }
      }
    } else if (targetMangaId) {
      const feedRes = await fetch(
        `https://api.mangadex.org/manga/${encodeURIComponent(targetMangaId)}/feed?translatedLanguage[]=en&order[chapter]=asc&limit=10`,
        {
          headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        }
      );
      if (feedRes.ok) {
        const feedJson = (await feedRes.json().catch(() => null)) as {
          data?: Array<{ id?: string; attributes?: { externalUrl?: string | null; pages?: number } }>;
        } | null;
        const readable = (feedJson?.data || []).find(
          (ch) => ch?.id && !ch.attributes?.externalUrl && Number(ch.attributes?.pages ?? 1) > 0
        );
        if (readable?.id) {
          const serverRes = await fetch(
            `https://api.mangadex.org/at-home/server/${encodeURIComponent(readable.id)}`,
            {
              headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
              signal: AbortSignal.timeout(5000),
            }
          );
          if (serverRes.ok) {
            const serverJson = (await serverRes.json().catch(() => null)) as {
              baseUrl?: string;
              chapter?: { hash?: string; data?: string[] };
            } | null;
            const baseUrl = serverJson?.baseUrl;
            const hash = serverJson?.chapter?.hash;
            const dataFile = serverJson?.chapter?.data?.[0];
            if (baseUrl && hash && dataFile) {
              const safePage = validateUrl(`${baseUrl}/data/${hash}/${dataFile}`, false).toString();
              return {
                url: safePage,
                format: 'pdf',
                headers: { 'User-Agent': BROWSER_UA, Referer: 'https://mangadex.org/' },
                provider: 'consumet-mangadex',
              };
            }
          }
        }
      }
    }
  } catch {}

  // 2. Internet Archive public PDF fallback for books, documents, and courses
  if (cleanQuery) {
    try {
      const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(
        `title:(${cleanQuery}) AND mediatype:texts AND format:PDF`
      )}&fl[]=identifier&rows=5&output=json`;
      const sRes = await fetch(searchUrl, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (sRes.ok) {
        const sJson = (await sRes.json().catch(() => null)) as {
          response?: { docs?: Array<{ identifier?: string }> };
        } | null;
        const docs = Array.isArray(sJson?.response?.docs) ? sJson.response.docs : [];
        for (const doc of docs) {
          if (!doc?.identifier) continue;
          const metaRes = await fetch(
            `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
            {
              headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
              signal: AbortSignal.timeout(4500),
            }
          );
          if (!metaRes.ok) continue;
          const metaJson = (await metaRes.json().catch(() => null)) as {
            result?: Array<{ name?: string; format?: string }>;
          } | null;
          const pdfFile = (metaJson?.result || []).find(
            (f) => f?.name && (/\.pdf$/i.test(f.name) || /pdf/i.test(String(f.format || '')))
          );
          if (pdfFile?.name) {
            const pdfUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${pdfFile.name
              .split('/')
              .map(encodeURIComponent)
              .join('/')}`;
            const safePdf = validateUrl(pdfUrl, false).toString();
            return {
              url: safePdf,
              format: 'pdf',
              headers: { 'User-Agent': BROWSER_UA, Referer: 'https://archive.org/' },
              provider: 'archive-org-pdf',
            };
          }
        }
      }
    } catch {}
  }

  return null;
}

export async function resolveConsumetAudio(params: {
  query?: string;
  validateUrl: SafeUrlValidator;
}): Promise<{
  url: string;
  format: 'mp4';
  headers: Record<string, string>;
  provider: string;
} | null> {
  const cleanQuery = String(params.query || '').trim();
  if (!cleanQuery) return null;

  try {
    const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(
      `(${cleanQuery}) AND mediatype:audio`
    )}&fl[]=identifier&rows=4&output=json`;
    const sRes = await fetch(searchUrl, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(4500),
    });
    if (!sRes.ok) return null;
    const sJson = (await sRes.json().catch(() => null)) as {
      response?: { docs?: Array<{ identifier?: string }> };
    } | null;
    const docs = Array.isArray(sJson?.response?.docs) ? sJson.response.docs : [];
    for (const doc of docs) {
      if (!doc?.identifier) continue;
      const metaRes = await fetch(
        `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
        {
          headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(4500),
        }
      );
      if (!metaRes.ok) continue;
      const metaJson = (await metaRes.json().catch(() => null)) as {
        result?: Array<{ name?: string; format?: string }>;
      } | null;
      const audioFile = (metaJson?.result || []).find(
        (f) => f?.name && /\.(mp3|m4a|ogg|aac)$/i.test(f.name)
      );
      if (audioFile?.name) {
        const audioUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${audioFile.name
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`;
        const safeAudio = params.validateUrl(audioUrl, false).toString();
        return {
          url: safeAudio,
          format: 'mp4',
          headers: { 'User-Agent': BROWSER_UA, Referer: 'https://archive.org/' },
          provider: 'archive-org-audio',
        };
      }
    }
  } catch {}

  return null;
}

