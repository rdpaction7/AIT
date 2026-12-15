// firebase-applet-config.json
var firebase_applet_config_default = {
  projectId: "aliveinternet-2be17",
  appId: "1:751301300344:web:e3b44874e7a3a1bac75d8d",
  apiKey: "AIzaSyBjS1-Azse3PAYxsqCB-m6ZF6eTtAX4rhI",
  authDomain: "aliveinternet-2be17.firebaseapp.com",
  firestoreDatabaseId: "ai-studio-ait-aac2f48d-67ee-4897-bb11-6b1f8f24d762",
  storageBucket: "aliveinternet-2be17.firebasestorage.app",
  messagingSenderId: "751301300344",
  measurementId: "",
  oAuthClientId: "751301300344-3hpm9ev8c6dc9smbsc3k1g7o4njqa48i.apps.googleusercontent.com",
  recaptchaSiteKey: ""
};

// license-supabase-config.json
var license_supabase_config_default = {
  supabaseUrl: "https://hqaliqmofztrusdmnbjo.supabase.co",
  publishableKey: "sb_publishable_e9lhu3NJK9MMZ1hSvphSaA_nEKgNWw6",
  edgeFunctionName: "rapid-endpoint"
};

// server/vumetoEngine.ts
var VUMETO_BASE = "https://vumeto.xyz";
var ANIEMBED_BASE = "https://aniembed.se";
var ANIMEX_API_BASE = "https://pp.animex.one";
var VIDROCK_BASE = "https://vidrock.net";
var VIDROCK_KEY_HEX = "7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f";
function getEnv(name) {
  if (typeof process === "undefined" || !process.env) return "";
  const val = process.env[name];
  return typeof val === "string" ? val.trim() : "";
}
var BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var streamResolveCache = /* @__PURE__ */ new Map();
var STREAM_RESOLVE_TTL_MS = 4 * 60 * 1e3;
var metadataCache = /* @__PURE__ */ new Map();
var METADATA_CACHE_TTL_MS = 30 * 60 * 1e3;
var seasonEpisodesCache = /* @__PURE__ */ new Map();
var SEASON_CACHE_TTL_MS = 30 * 60 * 1e3;
function pruneMapIfLarge(map, maxEntries = 500) {
  if (map.size <= maxEntries) return;
  const excess = map.size - maxEntries;
  let removed = 0;
  for (const key of map.keys()) {
    map.delete(key);
    removed += 1;
    if (removed >= excess) break;
  }
}
function stripHtml(raw) {
  return String(raw || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
}
function parseMetaAttr(html, name) {
  const tagMatch = html.match(new RegExp(`<meta[^>]+name=["']${name}["'][^>]*>`, "i"));
  if (!tagMatch) return { content: "", providers: [], primary: "" };
  const tag = tagMatch[0];
  const content = (tag.match(/content=["']([^"']+)["']/i)?.[1] || "").trim();
  const providersStr = (tag.match(/data-providers=["']([^"']+)["']/i)?.[1] || "").trim();
  const primary = (tag.match(/data-primary-provider=["']([^"']+)["']/i)?.[1] || "").trim();
  const providers = providersStr ? providersStr.split(",").map((p) => p.trim()).filter(Boolean) : [];
  return { content, providers, primary };
}
function parseVumetoBootJson(html) {
  const m = html.match(/window\.VumetoPlayer3Boot\s*=\s*(\{[\s\S]*?\})\s*;/);
  if (!m || !m[1]) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}
async function verifyHlsFirstSegment(playlistUrl, playlistText, probeHdrs, validateUrl, timeoutMs) {
  try {
    let targetPlaylistUrl = playlistUrl;
    let lines = playlistText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"))) {
      const variantRef = lines.find((l) => !l.startsWith("#"));
      if (!variantRef) return false;
      const variantUrl = validateUrl(new URL(variantRef, targetPlaylistUrl).toString(), false).toString();
      const varRes = await fetch(variantUrl, {
        method: "GET",
        headers: probeHdrs,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!varRes.ok) {
        await varRes.body?.cancel().catch(() => {
        });
        return false;
      }
      const varTxt = await varRes.text().catch(() => "");
      if (!varTxt.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
        return false;
      }
      targetPlaylistUrl = variantUrl;
      lines = varTxt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }
    const firstSegRef = lines.find((l) => !l.startsWith("#"));
    if (!firstSegRef) return false;
    const firstSegUrl = validateUrl(new URL(firstSegRef, targetPlaylistUrl).toString(), false).toString();
    const segHdrs = { ...probeHdrs, Range: "bytes=0-2047" };
    let segRes = await fetch(firstSegUrl, {
      method: "GET",
      headers: segHdrs,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if ((segRes.status === 403 || segRes.status === 416) && segHdrs.Range) {
      await segRes.body?.cancel().catch(() => {
      });
      const noRangeHdrs = { ...probeHdrs };
      segRes = await fetch(firstSegUrl, {
        method: "GET",
        headers: noRangeHdrs,
        signal: AbortSignal.timeout(timeoutMs)
      });
    }
    if (!segRes.ok && segRes.status !== 206) {
      await segRes.body?.cancel().catch(() => {
      });
      return false;
    }
    const segCt = (segRes.headers.get("content-type") || "").toLowerCase();
    if (segCt.includes("text/html") || segCt.includes("application/json")) {
      await segRes.body?.cancel().catch(() => {
      });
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
      await reader.cancel().catch(() => {
      });
    }
    return totalBytes >= 512;
  } catch {
    return false;
  }
}
async function quickProbeStreamUrl(url, headers, formatHint, validateUrl, timeoutMs = 3500, verifyFirstSegment = false) {
  try {
    const safeUrl = validateUrl(url, false).toString();
    const isHls = formatHint === "hls" || /\.m3u8(\?|$)/i.test(safeUrl);
    if (!isHls && /\/h265\//i.test(safeUrl)) {
      return { ok: true, isHevc: true };
    }
    const probeHdrs = {
      "User-Agent": BROWSER_UA,
      Accept: "*/*",
      ...headers
    };
    if (!isHls) {
      probeHdrs.Range = "bytes=0-1";
    }
    let res = await fetch(safeUrl, {
      method: "GET",
      headers: probeHdrs,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!isHls && (res.status === 403 || res.status === 416) && probeHdrs.Range) {
      await res.body?.cancel().catch(() => {
      });
      const noRangeHdrs = { ...probeHdrs };
      delete noRangeHdrs.Range;
      res = await fetch(safeUrl, {
        method: "GET",
        headers: noRangeHdrs,
        signal: AbortSignal.timeout(timeoutMs)
      });
    }
    if (!res.ok && res.status !== 206) {
      await res.body?.cancel().catch(() => {
      });
      return { ok: false };
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html") && !isHls) {
      await res.body?.cancel().catch(() => {
      });
      return { ok: false };
    }
    if (isHls) {
      const txt = await res.text().catch(() => "");
      const valid = txt.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
      if (!valid) return { ok: false };
      if (verifyFirstSegment) {
        const segOk = await verifyHlsFirstSegment(safeUrl, txt, probeHdrs, validateUrl, timeoutMs);
        return { ok: segOk };
      }
      return { ok: true };
    }
    await res.body?.cancel().catch(() => {
    });
    return { ok: true, isHevc: false };
  } catch {
    return { ok: false };
  }
}
async function probeSealedMediaUrl(url, headers, category, sourceType, validateUrl) {
  try {
    const safeUrl = validateUrl(url, false).toString();
    const parsedHost = new URL(safeUrl).hostname.toLowerCase();
    if (/^(?:www\.)?(vidsrc|vsembed|2embed|vidfast|multiembed|embedsu|autoembed|superembed|smashy)\./i.test(
      parsedHost
    ) || /vumeto\.xyz\/embed/i.test(safeUrl)) {
      return "html_embed";
    }
    const isPdf = sourceType === "pdf" || category === "pdf";
    const isHls = !isPdf && /\.m3u8(\?|$)/i.test(safeUrl);
    const probeHdrs = {
      "User-Agent": BROWSER_UA,
      Accept: "*/*",
      ...headers
    };
    if (!isHls && !isPdf) {
      probeHdrs.Range = "bytes=0-1";
    }
    let res = await fetch(safeUrl, {
      method: "GET",
      headers: probeHdrs,
      signal: AbortSignal.timeout(3500)
    });
    if ((res.status === 403 || res.status === 416) && probeHdrs.Range) {
      await res.body?.cancel().catch(() => {
      });
      const noRange = { ...probeHdrs };
      delete noRange.Range;
      res = await fetch(safeUrl, {
        method: "GET",
        headers: noRange,
        signal: AbortSignal.timeout(3500)
      });
    }
    if (!res.ok && res.status !== 206) {
      await res.body?.cancel().catch(() => {
      });
      return "dead";
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html")) {
      const snippet = (await res.text().catch(() => "")).slice(0, 512);
      if (snippet.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
        return "live";
      }
      return "html_embed";
    }
    await res.body?.cancel().catch(() => {
    });
    return "live";
  } catch {
    return "dead";
  }
}
function extractStreamIdsFromUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return { tmdbId: null, mediaType: "", imdbId: null };
  const imdbMatch = s.match(/(tt\d{6,10})/i);
  const imdbId = imdbMatch ? imdbMatch[1] : null;
  const tmdbPathMatch = s.match(
    /(?:themoviedb\.org|sleepy\.lat|vumeto\.xyz|vidsrc\.[^/]+|vsembed\.[^/]+|vidrock\.[^/]+|2embed\.[^/]+|vidfast\.[^/]+)[^?#]*\/(?:embed\/)?(movie|tv)[/-](\d{1,10})/i
  );
  if (tmdbPathMatch) {
    return {
      tmdbId: Number(tmdbPathMatch[2]) || null,
      mediaType: tmdbPathMatch[1].toLowerCase() === "tv" ? "tv" : "movie",
      imdbId
    };
  }
  const sleepyMatch = s.match(/sleepy\.lat[^?#]*\/(\d{1,10})(?:[/?#]|$)/i);
  if (sleepyMatch) {
    return {
      tmdbId: Number(sleepyMatch[1]) || null,
      mediaType: /tv|series/i.test(s) ? "tv" : "movie",
      imdbId
    };
  }
  const queryTmdb = s.match(/[?&](?:tmdb|tmdbId|id)=(\d{1,10})(?:&|$)/i);
  if (queryTmdb) {
    return {
      tmdbId: Number(queryTmdb[1]) || null,
      mediaType: /type=tv|tv_show|season=/i.test(s) ? "tv" : /type=movie/i.test(s) ? "movie" : "",
      imdbId
    };
  }
  return { tmdbId: null, mediaType: "", imdbId };
}
function buildVumetoApiHeaders(embedUrl, sessionToken) {
  return {
    "User-Agent": BROWSER_UA,
    Accept: "application/json, */*",
    Origin: VUMETO_BASE,
    Referer: embedUrl,
    "X-Vumeto-Session": sessionToken,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin"
  };
}
async function canLoadHlsSegmentWithoutReferer(playlistUrl, upstreamHeaders, validateUrl) {
  try {
    let currentUrl = validateUrl(playlistUrl, false).toString();
    let baseHeaders = { "User-Agent": BROWSER_UA, Accept: "*/*", ...upstreamHeaders };
    for (let depth = 0; depth < 2; depth += 1) {
      const res = await fetch(currentUrl, {
        headers: baseHeaders,
        signal: AbortSignal.timeout(3e3)
      });
      if (!res.ok) return false;
      const text = await res.text();
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const firstRef = lines.find((l) => !l.startsWith("#"));
      if (!firstRef) return false;
      const resolved = validateUrl(new URL(firstRef, currentUrl).toString(), false).toString();
      if (/\.m3u8(\?|$)/i.test(new URL(resolved).pathname)) {
        currentUrl = resolved;
        continue;
      }
      const segProbe = await fetch(resolved, {
        method: "GET",
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "*/*",
          Origin: "https://example.com",
          Range: "bytes=0-1"
        },
        signal: AbortSignal.timeout(3e3)
      });
      const acao = segProbe.headers.get("access-control-allow-origin") || "";
      await segProbe.body?.cancel().catch(() => {
      });
      return (segProbe.ok || segProbe.status === 206) && (acao === "*" || Boolean(acao));
    }
    return false;
  } catch {
    return false;
  }
}
async function resolveFromAniembed(aniembedUrl, episode, dub, validateUrl, animeSlugHint = "") {
  try {
    let animeSlug = String(animeSlugHint || "").trim();
    if (!animeSlug) {
      const safeEmbed = validateUrl(aniembedUrl, true).toString();
      const res = await fetch(safeEmbed, {
        headers: {
          "User-Agent": BROWSER_UA,
          Referer: `${VUMETO_BASE}/`,
          Accept: "text/html,application/xhtml+xml,*/*"
        },
        signal: AbortSignal.timeout(7e3)
      });
      if (!res.ok) return null;
      const html = await res.text();
      const slugMatch = html.match(/animeId["']?\s*[:=]\s*["']([a-z0-9-]+)["']/i) || html.match(/id\s*:\s*["']([a-z0-9]+(?:-[a-z0-9]+)+)["']/i);
      animeSlug = slugMatch?.[1] || "";
    }
    if (!animeSlug) return null;
    const preferredProviders = dub === "dub" ? ["zuna", "yuki", "nero", "sora"] : ["zuna", "yuki", "nero", "sora"];
    for (const providerId of preferredProviders) {
      try {
        const srcUrl = `${ANIMEX_API_BASE}/rest/api/sources?id=${encodeURIComponent(
          animeSlug
        )}&epNum=${encodeURIComponent(String(episode))}&type=${encodeURIComponent(
          dub
        )}&providerId=${encodeURIComponent(providerId)}`;
        const apiRes = await fetch(srcUrl, {
          headers: {
            "User-Agent": BROWSER_UA,
            Origin: ANIEMBED_BASE,
            Referer: `${ANIEMBED_BASE}/`,
            Accept: "application/json"
          },
          signal: AbortSignal.timeout(6500)
        });
        if (!apiRes.ok) continue;
        const data = await apiRes.json().catch(() => null);
        const sources = Array.isArray(data?.sources) ? data.sources : [];
        if (sources.length === 0) continue;
        const apiHeaders = {};
        if (data?.headers && typeof data.headers === "object") {
          for (const [k, v] of Object.entries(data.headers)) {
            if (typeof v === "string" && v.trim()) {
              apiHeaders[k] = v.trim();
              if (k.toLowerCase() === "referer") {
                try {
                  apiHeaders.Origin = new URL(v.trim()).origin;
                } catch {
                }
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
          const labelKind = `${t.kind || ""} ${t.label || ""}`.toLowerCase();
          if (/thumb|storyboard|chapter/.test(labelKind)) return false;
          if (/thumbnail|storyboard/i.test(t.url)) return false;
          return true;
        });
        const engSub = validSubs.find(
          (t) => /en/i.test(String(t.lang || "")) || /english/i.test(String(t.label || "")) || t.default
        ) || validSubs[0];
        for (const s of sources) {
          const rawStream = String(s.url || s.file || "").trim();
          if (!rawStream) continue;
          try {
            const safeStream = validateUrl(rawStream, false).toString();
            const isHls = /mpegurl|m3u8/i.test(String(s.type || "")) || /\.m3u8(\?|$)|deeznuts\.txt/i.test(safeStream);
            const check = await quickProbeStreamUrl(
              safeStream,
              apiHeaders,
              isHls ? "hls" : "mp4",
              validateUrl
            );
            if (!check.ok) continue;
            const directSegmentProxy = isHls ? await canLoadHlsSegmentWithoutReferer(safeStream, apiHeaders, validateUrl) : false;
            return {
              url: safeStream,
              format: isHls ? "hls" : "mp4",
              headers: apiHeaders,
              subtitleUrl: engSub?.url ? validateUrl(engSub.url, false).toString() : void 0,
              provider: `anime-${providerId}`,
              directSegmentProxy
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
async function getVidrockCryptoKey() {
  const keyBytes = new Uint8Array(VIDROCK_KEY_HEX.length / 2);
  for (let i = 0; i < keyBytes.length; i += 1) {
    keyBytes[i] = parseInt(VIDROCK_KEY_HEX.slice(i * 2, i * 2 + 2), 16);
  }
  return crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt"]);
}
function base64UrlToBytes(b64u) {
  const norm = b64u.replace(/-/g, "+").replace(/_/g, "/");
  const padded = norm + "=".repeat((4 - norm.length % 4) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}
async function decryptVidrockToken(b64u, keyOverride) {
  const raw = base64UrlToBytes(b64u);
  if (raw.length < 28) throw new Error("Invalid ciphertext");
  const iv = new Uint8Array(raw.buffer.slice(0, 12));
  const ctAndTag = new Uint8Array(raw.buffer.slice(12));
  const key = keyOverride || await getVidrockCryptoKey();
  const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ctAndTag);
  return new TextDecoder().decode(plainBuf);
}
async function fetchOpenSubtitleUrl(params) {
  try {
    const subVdrkPromise = (async () => {
      try {
        const subUrl = params.mediaType === "tv" ? `https://sub.vdrk.site/v2/tv/${params.tmdbId}/${params.season}/${params.episode}` : `https://sub.vdrk.site/v2/movie/${params.tmdbId}`;
        const r = await fetch(subUrl, {
          headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
          signal: AbortSignal.timeout(1200)
        });
        if (!r.ok) return void 0;
        const arr = await r.json().catch(() => null);
        if (!Array.isArray(arr) || arr.length === 0) return void 0;
        const eng = arr.find((s) => /en/i.test(String(s.lang || s.label || "")) && (s.file || s.url)) || arr[0];
        const u = eng?.file || eng?.url;
        return u ? params.validateUrl(u, false).toString() : void 0;
      } catch {
        return void 0;
      }
    })();
    const openSubPromise = (async () => {
      try {
        let resolvedImdb = String(params.imdbId || "").trim();
        if (!/^tt\d+$/i.test(resolvedImdb)) {
          const wd = await fetchWikidataImdbByTmdb(params.tmdbId, params.mediaType, 1100);
          resolvedImdb = wd.imdbId;
        }
        if (!/^tt\d+$/i.test(resolvedImdb)) return void 0;
        const pathPart = params.mediaType === "tv" ? `series/${encodeURIComponent(resolvedImdb)}:${params.season}:${params.episode}` : `movie/${encodeURIComponent(resolvedImdb)}`;
        const res = await fetch(`https://opensubtitles-v3.strem.io/subtitles/${pathPart}.json`, {
          headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
          signal: AbortSignal.timeout(1200)
        });
        if (!res.ok) return void 0;
        const json = await res.json().catch(() => null);
        const list = Array.isArray(json?.subtitles) ? json.subtitles : [];
        const eng = list.find((s) => /^(en|eng)$/i.test(String(s.lang || "").trim()) && s.url) || list.find((s) => /en/i.test(String(s.lang || "")) && s.url);
        if (!eng?.url) return void 0;
        return params.validateUrl(eng.url, false).toString();
      } catch {
        return void 0;
      }
    })();
    const first = await Promise.any([
      subVdrkPromise.then((u) => u ? u : Promise.reject()),
      openSubPromise.then((u) => u ? u : Promise.reject())
    ]).catch(() => void 0);
    return first;
  } catch {
    return void 0;
  }
}
async function unwrapVidrockCdnUrl(rawUrl, vidrockHeaders, validateUrl) {
  try {
    const safeUrl = validateUrl(rawUrl, false).toString();
    const isHls2 = /hls2\.vdrk\.site/i.test(safeUrl);
    if (!isHls2) {
      const isHls = /\.m3u8(\?|$)/i.test(safeUrl);
      return { url: safeUrl, format: isHls ? "hls" : "mp4" };
    }
    const res = await fetch(safeUrl, {
      headers: { ...vidrockHeaders, Accept: "application/json, */*" },
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) return null;
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const txt = await res.text().catch(() => "");
    if (txt.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
      return { url: safeUrl, format: "hls" };
    }
    if (ct.includes("json") || txt.trimStart().startsWith("[") || txt.trimStart().startsWith("{")) {
      const parsed = JSON.parse(txt);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.sources) ? parsed.sources : parsed?.url || parsed?.file ? [parsed] : [];
      const sorted = [...list].sort((a, b) => {
        const ra = Number(a?.resolution || String(a?.quality || "").replace(/\D/g, "")) || 0;
        const rb = Number(b?.resolution || String(b?.quality || "").replace(/\D/g, "")) || 0;
        const prefA = ra > 0 && ra <= 1080 ? ra : ra > 1080 ? 900 : 500;
        const prefB = rb > 0 && rb <= 1080 ? rb : rb > 1080 ? 900 : 500;
        return prefB - prefA;
      });
      for (const entry of sorted) {
        const u = String(entry?.url || entry?.file || "").trim();
        if (!u) continue;
        const clean = validateUrl(u, false).toString();
        return { url: clean, format: /\.m3u8(\?|$)/i.test(clean) ? "hls" : "mp4" };
      }
    }
    return { url: safeUrl, format: /\.m3u8(\?|$)/i.test(safeUrl) ? "hls" : "mp4" };
  } catch {
    return null;
  }
}
async function resolveVidrockStream(params) {
  const { tmdbId, mediaType, season, episode, imdbId = "", language = null, validateUrl } = params;
  if (!tmdbId) return null;
  const apiUrl = mediaType === "tv" ? `${VIDROCK_BASE}/api/tv/${tmdbId}/${season}/${episode}` : `${VIDROCK_BASE}/api/movie/${tmdbId}`;
  const vidrockHeaders = {
    "User-Agent": BROWSER_UA,
    Origin: VIDROCK_BASE,
    Referer: `${VIDROCK_BASE}/`
  };
  try {
    let apiRes = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await fetch(apiUrl, {
          headers: { ...vidrockHeaders, Accept: "application/json" },
          signal: AbortSignal.timeout(6e3)
        });
        if (res.ok) {
          apiRes = res;
          break;
        }
        await res.body?.cancel().catch(() => {
        });
        if (res.status === 404) return null;
      } catch {
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (!apiRes) return null;
    const json = await apiRes.json().catch(() => null);
    if (!json || typeof json !== "object") return null;
    const discoveredLangs = /* @__PURE__ */ new Set();
    for (const entry of Object.values(json)) {
      if (entry?.language && typeof entry.language === "string") {
        const clean = entry.language.trim();
        if (clean) discoveredLangs.add(clean);
      }
    }
    const availableLanguages = Array.from(discoveredLangs);
    if (!availableLanguages.some((l) => l.toLowerCase() === "english")) {
      availableLanguages.unshift("English");
    }
    const reqLang = String(language || "").toLowerCase().trim();
    const serverOrder = [
      "Lyra",
      "Elara",
      "Vega",
      "Aether",
      "Atlas",
      "Nova",
      "Solara",
      "Altair",
      "Cyra",
      "Seren",
      "Aeris",
      "Vela",
      "Orion",
      "Luna",
      "Astra"
    ];
    const candidates = [];
    const vidrockKey = await getVidrockCryptoKey();
    for (const [srv, entry] of Object.entries(json)) {
      if (!entry || typeof entry !== "object" || !entry.url) continue;
      try {
        const rawEntryUrl = String(entry.url).trim();
        if (!rawEntryUrl) continue;
        const decrypted = /^https?:\/\//i.test(rawEntryUrl) ? rawEntryUrl : await decryptVidrockToken(rawEntryUrl, vidrockKey);
        const safeUrl = validateUrl(decrypted, false).toString();
        const isHls = String(entry.type || "").toLowerCase() === "hls" || /\.m3u8(\?|$)/i.test(safeUrl);
        const isPreview = /_preview_/i.test(safeUrl);
        const lang = String(entry.language || "").trim();
        const langLower = lang.toLowerCase();
        const flag = String(entry.flag || "").toLowerCase();
        let langScore = 100;
        if (reqLang && reqLang !== "default" && reqLang !== "auto") {
          if (langLower === reqLang || langLower.includes(reqLang)) {
            langScore = 0;
          } else if (reqLang === "english" && (langLower.includes("english") || langLower.includes("original") || flag === "us" || flag === "uk" || flag === "gb" || !lang)) {
            langScore = 0;
          } else if ((reqLang.includes("hindi") || reqLang.includes("tamil") || reqLang.includes("telugu") || reqLang.includes("kannada")) && flag === "ind") {
            langScore = 150;
          } else {
            langScore = 400;
          }
        } else {
          if (langLower.includes("english") || langLower.includes("original") || flag === "us" || flag === "uk" || flag === "gb" || flag === "default" || !lang) {
            langScore = 0;
          } else if (langLower.includes("hindi") || langLower.includes("tamil") || langLower.includes("telugu") || langLower.includes("malayalam") || flag === "ind") {
            langScore = 200;
          }
        }
        const srvIdx = serverOrder.indexOf(srv);
        const srvScore = srvIdx >= 0 ? srvIdx : 50;
        const previewPenalty = isPreview ? 1e3 : 0;
        candidates.push({
          srv,
          url: safeUrl,
          format: isHls ? "hls" : "mp4",
          score: previewPenalty + langScore + srvScore,
          isPreview,
          language: lang || (flag === "ind" ? "Hindi" : "English")
        });
      } catch {
        continue;
      }
    }
    if (candidates.length === 0) return null;
    const subPromise = fetchOpenSubtitleUrl({
      tmdbId,
      mediaType,
      season,
      episode,
      imdbId,
      validateUrl
    });
    candidates.sort((a, b) => a.score - b.score);
    const probeCandidate = async (c) => {
      const unwrapped = await unwrapVidrockCdnUrl(c.url, vidrockHeaders, validateUrl);
      if (!unwrapped) throw new Error("unwrap_failed");
      const check = await quickProbeStreamUrl(
        unwrapped.url,
        vidrockHeaders,
        unwrapped.format,
        validateUrl,
        4e3,
        true
      );
      if (!check.ok || check.isHevc) throw new Error("probe_failed");
      return {
        ...c,
        url: unwrapped.url,
        format: unwrapped.format
      };
    };
    const fullCandidates = candidates.filter((c) => !c.isPreview);
    const previewCandidates = candidates.filter((c) => c.isPreview);
    const matchingFull = reqLang && reqLang !== "default" && reqLang !== "auto" ? fullCandidates.filter((c) => c.score < 100) : [];
    const remainingFull = fullCandidates.filter((c) => !matchingFull.includes(c));
    const probeBatchBest = async (batch) => {
      const settled = await Promise.allSettled(batch.map(probeCandidate));
      const winners = settled.filter((r) => r.status === "fulfilled").map((r) => r.value);
      if (winners.length === 0) return null;
      winners.sort((a, b) => a.score - b.score);
      return winners[0];
    };
    let winner = null;
    if (matchingFull.length > 0) {
      for (let i = 0; i < matchingFull.length; i += 4) {
        winner = await probeBatchBest(matchingFull.slice(i, i + 4));
        if (winner) break;
      }
    }
    if (!winner && remainingFull.length > 0) {
      for (let i = 0; i < remainingFull.length; i += 4) {
        winner = await probeBatchBest(remainingFull.slice(i, i + 4));
        if (winner) break;
      }
    }
    if (!winner && previewCandidates.length > 0) {
      winner = await Promise.any(previewCandidates.slice(0, 3).map(probeCandidate)).catch(() => null);
    }
    if (winner) {
      const subUrl = await Promise.race([
        subPromise,
        new Promise((r) => setTimeout(() => r(void 0), 450))
      ]);
      const resolvedLang = winner.language || (reqLang && reqLang !== "auto" ? params.language : "English") || "English";
      return {
        url: winner.url,
        format: winner.format,
        headers: vidrockHeaders,
        subtitleUrl: subUrl,
        provider: `cinepro-vidrock-${winner.srv.toLowerCase()}`,
        directSegmentProxy: false,
        language: resolvedLang,
        availableLanguages
      };
    }
    await Promise.race([
      subPromise,
      new Promise((r) => setTimeout(() => r(void 0), 50))
    ]);
    return null;
  } catch {
    return null;
  }
}
async function resolveTmdbIdFromImdbOrTitle(params) {
  const cleanImdb = String(params.imdbId || "").trim();
  const cleanTitle = String(params.title || "").trim();
  const preferredType = params.category === "tv_show" ? "tv" : "movie";
  if (/^tt\d+$/i.test(cleanImdb)) {
    try {
      const sparql = `SELECT ?movieTmdb ?tvTmdb WHERE {
        ?item wdt:P345 "${cleanImdb}" .
        OPTIONAL { ?item wdt:P4947 ?movieTmdb }
        OPTIONAL { ?item wdt:P4983 ?tvTmdb }
      } LIMIT 1`;
      const res = await fetch(
        `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
        {
          headers: { "User-Agent": "AITCatalogBot/1.0", Accept: "application/sparql-results+json" },
          signal: AbortSignal.timeout(4500)
        }
      );
      if (res.ok) {
        const json = await res.json();
        const row = json?.results?.bindings?.[0];
        const mId = Number(row?.movieTmdb?.value || 0);
        const tId = Number(row?.tvTmdb?.value || 0);
        if (preferredType === "tv" && tId > 0) return { tmdbId: tId, mediaType: "tv" };
        if (mId > 0) return { tmdbId: mId, mediaType: "movie" };
        if (tId > 0) return { tmdbId: tId, mediaType: "tv" };
      }
    } catch {
    }
  }
  if (cleanTitle) {
    try {
      const cmType = preferredType === "tv" ? "series" : "movie";
      const res = await fetch(
        `https://v3-cinemeta.strem.io/catalog/${cmType}/top/search=${encodeURIComponent(cleanTitle)}.json`,
        {
          headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
          signal: AbortSignal.timeout(4500)
        }
      );
      if (res.ok) {
        const json = await res.json().catch(() => null);
        const firstImdb = String(json?.metas?.[0]?.imdb_id || json?.metas?.[0]?.id || "").trim();
        if (/^tt\d+$/i.test(firstImdb)) {
          const sparql = `SELECT ?movieTmdb ?tvTmdb WHERE {
            ?item wdt:P345 "${firstImdb}" .
            OPTIONAL { ?item wdt:P4947 ?movieTmdb }
            OPTIONAL { ?item wdt:P4983 ?tvTmdb }
          } LIMIT 1`;
          const wRes = await fetch(
            `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
            {
              headers: { "User-Agent": "AITCatalogBot/1.0", Accept: "application/sparql-results+json" },
              signal: AbortSignal.timeout(4500)
            }
          );
          if (wRes.ok) {
            const wJson = await wRes.json();
            const row = wJson?.results?.bindings?.[0];
            const mId = Number(row?.movieTmdb?.value || 0);
            const tId = Number(row?.tvTmdb?.value || 0);
            if (preferredType === "tv" && tId > 0) return { tmdbId: tId, mediaType: "tv" };
            if (mId > 0) return { tmdbId: mId, mediaType: "movie" };
            if (tId > 0) return { tmdbId: tId, mediaType: "tv" };
          }
        }
      }
    } catch {
    }
  }
  return null;
}
async function resolveFromExternalServiceJson(params) {
  for (const endpoint of params.urls) {
    try {
      const safeEndpoint = params.validateUrl(endpoint, false).toString();
      const res = await fetch(safeEndpoint, {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
        signal: AbortSignal.timeout(params.timeoutMs || 3500)
      });
      if (!res.ok) continue;
      const json = await res.json().catch(() => null);
      if (!json || typeof json !== "object") continue;
      const list = Array.isArray(json.sources) ? json.sources : json.url || json.stream ? [{ url: json.url || json.stream }] : [];
      for (const s of list) {
        const raw = String(s?.url || s?.file || "").trim();
        if (!raw) continue;
        try {
          const safeStream = params.validateUrl(raw, false).toString();
          const hdrs = {
            "User-Agent": BROWSER_UA,
            ...s?.headers || {}
          };
          if (s?.referer && !hdrs.Referer) hdrs.Referer = s.referer;
          const isHls = /hls|mpegurl/i.test(String(s?.type || "")) || /\.m3u8(\?|$)/i.test(safeStream);
          const check = await quickProbeStreamUrl(
            safeStream,
            hdrs,
            isHls ? "hls" : "mp4",
            params.validateUrl,
            2600
          );
          if (!check.ok) continue;
          const engSub = (json.subtitles || []).find(
            (sub) => /en/i.test(String(sub?.lang || ""))
          )?.url;
          return {
            url: safeStream,
            format: isHls ? "hls" : "mp4",
            headers: hdrs,
            subtitleUrl: engSub ? params.validateUrl(engSub, false).toString() : void 0,
            provider: params.providerName,
            directSegmentProxy: false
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
}
async function resolveServer1Cinepro(params) {
  const {
    tmdbId,
    mediaType,
    season,
    episode,
    imdbId,
    title = "",
    releaseYear = null,
    language = null,
    validateUrl
  } = params;
  const cineproBase = getEnv("CINEPRO_BASE_URL").replace(/\/+$/, "");
  if (cineproBase) {
    const ext = await resolveFromExternalServiceJson({
      urls: mediaType === "tv" ? [
        `${cineproBase}/tv/${tmdbId}/${season}/${episode}`,
        `${cineproBase}/api/tv/${tmdbId}/${season}/${episode}`
      ] : [`${cineproBase}/movie/${tmdbId}`, `${cineproBase}/api/movie/${tmdbId}`],
      providerName: "cinepro-core",
      validateUrl
    });
    if (ext) return ext;
  }
  return resolveVidrockStream({
    tmdbId,
    mediaType,
    season,
    episode,
    imdbId,
    language,
    validateUrl
  });
}
async function resolveServer2StreamProvider(params) {
  const { tmdbId, mediaType, season, episode, validateUrl } = params;
  const base = getEnv("STREAM_PROVIDER_BASE_URL").replace(/\/+$/, "");
  if (!base) return null;
  return resolveFromExternalServiceJson({
    urls: mediaType === "tv" ? [
      `${base}/tv/${tmdbId}/${season}/${episode}`,
      `${base}/api/streams?type=tv&tmdbId=${tmdbId}&season=${season}&episode=${episode}`
    ] : [
      `${base}/movie/${tmdbId}`,
      `${base}/api/streams?type=movie&tmdbId=${tmdbId}`
    ],
    providerName: "stream-provider",
    validateUrl
  });
}
async function resolveServer3VidsrcScraper(params) {
  const { tmdbId, mediaType, season, episode, validateUrl } = params;
  const base = getEnv("VIDSRC_SCRAPER_BASE_URL").replace(/\/+$/, "");
  if (!base) return null;
  return resolveFromExternalServiceJson({
    urls: mediaType === "tv" ? [
      `${base}/tv/${tmdbId}?s=${season}&e=${episode}`,
      `${base}/vidsrc/${tmdbId}?s=${season}&e=${episode}`,
      `${base}/api/scrape?tmdb=${tmdbId}&season=${season}&episode=${episode}`
    ] : [
      `${base}/movie/${tmdbId}`,
      `${base}/vidsrc/${tmdbId}`,
      `${base}/api/scrape?tmdb=${tmdbId}`
    ],
    providerName: "vidsrc-scraper",
    validateUrl
  });
}
async function resolveVumetoStream(params) {
  const {
    tmdbId,
    category,
    tmdbMediaType = "",
    season = 1,
    episode = 1,
    dub = "sub",
    anilistId = null,
    imdbId = null,
    title = "",
    language = null,
    forceRefresh = false,
    validateUrl
  } = params;
  if (!tmdbId && !anilistId) return null;
  const isMovie = category === "movie" || category === "anime" && tmdbMediaType === "movie";
  const normSeason = isMovie ? 1 : Math.max(1, Number(season) || 1);
  const normEp = isMovie ? 1 : Math.max(1, Number(episode) || 1);
  let normDub = dub === "dub" ? "dub" : "sub";
  if (category === "anime" && language) {
    const l = language.toLowerCase();
    if (l.includes("dub") || l.includes("english")) {
      normDub = "dub";
    } else if (l.includes("sub") || l.includes("japanese")) {
      normDub = "sub";
    }
  }
  const cacheKey = `${category}:${tmdbMediaType || "auto"}:${tmdbId}:${anilistId || 0}:${normSeason}:${normEp}:${normDub}:${language || "default"}`;
  if (!forceRefresh) {
    const hit = streamResolveCache.get(cacheKey);
    if (hit && Date.now() - hit.cachedAt < STREAM_RESOLVE_TTL_MS) {
      return hit.value;
    }
  }
  let resolved = null;
  if (category === "anime" && anilistId) {
    resolved = await resolveFromAniembed(
      `${ANIEMBED_BASE}/e/${anilistId}/${normEp}?lang=${normDub}`,
      normEp,
      normDub,
      validateUrl
    );
  }
  if (!resolved && tmdbId) {
    const mediaType = isMovie ? "movie" : "tv";
    resolved = await resolveServer1Cinepro({
      tmdbId,
      mediaType,
      season: normSeason,
      episode: normEp,
      imdbId,
      title,
      language,
      validateUrl
    });
    if (!resolved) {
      resolved = await resolveServer2StreamProvider({
        tmdbId,
        mediaType,
        season: normSeason,
        episode: normEp,
        validateUrl
      });
    }
    if (!resolved) {
      resolved = await resolveServer3VidsrcScraper({
        tmdbId,
        mediaType,
        season: normSeason,
        episode: normEp,
        validateUrl
      });
    }
  }
  if (resolved) {
    if (category === "anime") {
      resolved.language = normDub === "dub" ? "English (Dub)" : "Japanese (Sub)";
      resolved.availableLanguages = ["Japanese (Sub)", "English (Dub)"];
    } else if (!resolved.availableLanguages || resolved.availableLanguages.length === 0) {
      resolved.availableLanguages = [resolved.language || language || "English"];
    }
    streamResolveCache.set(cacheKey, { value: resolved, cachedAt: Date.now() });
    pruneMapIfLarge(streamResolveCache, 400);
  }
  return resolved;
}
function parseTmdbAdminInput(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return { tmdbId: null, mediaTypeHint: "", titleQuery: "" };
  if (/^\d{1,10}$/.test(clean)) {
    return { tmdbId: Number(clean), mediaTypeHint: "", titleQuery: "" };
  }
  const urlMatch = clean.match(/themoviedb\.org\/(movie|tv)\/(\d{1,10})/i);
  if (urlMatch) {
    return {
      tmdbId: Number(urlMatch[2]),
      mediaTypeHint: urlMatch[1].toLowerCase() === "tv" ? "tv" : "movie",
      titleQuery: ""
    };
  }
  const slashMatch = clean.match(/(?:^|\/)(movie|tv)\/(\d{1,10})(?:[/?#]|$)/i);
  if (slashMatch) {
    return {
      tmdbId: Number(slashMatch[2]),
      mediaTypeHint: slashMatch[1].toLowerCase() === "tv" ? "tv" : "movie",
      titleQuery: ""
    };
  }
  return { tmdbId: null, mediaTypeHint: "", titleQuery: clean };
}
var wikidataImdbCache = /* @__PURE__ */ new Map();
async function fetchWikidataImdbByTmdb(tmdbId, mediaType, timeoutMs = 4500) {
  const key = `${mediaType}:${tmdbId}`;
  const hit = wikidataImdbCache.get(key);
  if (hit && Date.now() - hit.cachedAt < 60 * 60 * 1e3) {
    return { imdbId: hit.imdbId, title: hit.title };
  }
  try {
    const prop = mediaType === "tv" ? "wdt:P4983" : "wdt:P4947";
    const sparql = `SELECT ?imdb ?title WHERE {
      ?item ${prop} "${tmdbId}" .
      OPTIONAL { ?item wdt:P345 ?imdb }
      OPTIONAL { ?item rdfs:label ?title . FILTER(LANG(?title)="en") }
    } LIMIT 1`;
    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: { "User-Agent": "AITCatalogBot/1.0", Accept: "application/sparql-results+json" },
        signal: AbortSignal.timeout(timeoutMs)
      }
    );
    if (!res.ok) return { imdbId: "", title: "" };
    const json = await res.json();
    const row = json?.results?.bindings?.[0];
    const result = {
      imdbId: (row?.imdb?.value || "").trim(),
      title: (row?.title?.value || "").trim()
    };
    if (result.imdbId || result.title) {
      wikidataImdbCache.set(key, { ...result, cachedAt: Date.now() });
      pruneMapIfLarge(wikidataImdbCache, 500);
    }
    return result;
  } catch {
    return { imdbId: "", title: "" };
  }
}
async function fetchCinemetaByImdb(imdbId, mediaType) {
  if (!/^tt\d+$/i.test(imdbId)) return null;
  try {
    const cmType = mediaType === "tv" ? "series" : "movie";
    const res = await fetch(
      `https://v3-cinemeta.strem.io/meta/${cmType}/${encodeURIComponent(imdbId)}.json`,
      {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
        signal: AbortSignal.timeout(6e3)
      }
    );
    if (!res.ok) return null;
    const json = await res.json();
    return json?.meta || null;
  } catch {
    return null;
  }
}
async function lookupTmdbAutoMagic(params) {
  const {
    tmdbId,
    categoryHint = "auto",
    tmdbMediaTypeHint = "",
    catalogEntry = null,
    omdbFetchJson: omdbFetchJson2
  } = params;
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null;
  const preferredType = tmdbMediaTypeHint || (categoryHint === "tv_show" ? "tv" : categoryHint === "movie" ? "movie" : "") || (catalogEntry?.tmdbMediaType === "tv" ? "tv" : catalogEntry?.tmdbMediaType === "movie" ? "movie" : "movie");
  const cacheKey = `${tmdbId}:${categoryHint || "auto"}:${preferredType}`;
  const cached = metadataCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < METADATA_CACHE_TTL_MS) {
    return cached.value;
  }
  const tmdbApiKey = getEnv("TMDB_API_KEY");
  const tryMediaOrder = preferredType === "tv" ? ["tv", "movie"] : ["movie", "tv"];
  if (tmdbApiKey) {
    for (const mType of tryMediaOrder) {
      try {
        const res = await fetch(
          `https://api.themoviedb.org/3/${mType}/${tmdbId}?api_key=${encodeURIComponent(
            tmdbApiKey
          )}&append_to_response=external_ids,credits`,
          { signal: AbortSignal.timeout(6e3) }
        );
        if (!res.ok) continue;
        const d = await res.json();
        const title = String(d.title || d.name || "").trim();
        if (!title) continue;
        const genres = Array.isArray(d.genres) ? d.genres.map((g) => String(g.name || "")).filter(Boolean) : [];
        const dateStr = String(d.release_date || d.first_air_date || "");
        const yearMatch = dateStr.match(/^(\d{4})/);
        const runtimeMin = typeof d.runtime === "number" ? d.runtime : Array.isArray(d.episode_run_time) && typeof d.episode_run_time[0] === "number" ? d.episode_run_time[0] : mType === "movie" ? 110 : 45;
        const posterPath = String(d.poster_path || "");
        const ext = d.external_ids || {};
        const imdbId = String(d.imdb_id || ext.imdb_id || "").trim();
        const credits = d.credits || {};
        const director = credits.crew?.find((c) => c.job === "Director")?.name;
        const creators = Array.isArray(d.created_by) ? d.created_by.map((c) => c.name).filter(Boolean) : [];
        const origLang = String(d.original_language || "").toLowerCase();
        const isAnime = categoryHint === "anime" || genres.some((g) => g.toLowerCase() === "animation") && origLang === "ja";
        const resolvedCategory = isAnime ? "anime" : mType === "tv" ? "tv_show" : "movie";
        const seasons = Array.isArray(d.seasons) ? d.seasons.filter((s) => (s.season_number || 0) > 0).map((s) => ({
          seasonNumber: Number(s.season_number),
          name: String(s.name || `Season ${s.season_number}`),
          episodeCount: Number(s.episode_count) || 0
        })) : [];
        const result = {
          tmdbId,
          tmdbMediaType: mType,
          imdbId,
          title,
          description: String(d.overview || "").trim(),
          releaseYear: yearMatch ? Number(yearMatch[1]) : null,
          posterUrl: posterPath ? `https://image.tmdb.org/t/p/w780${posterPath}` : "",
          durationSeconds: runtimeMin ? runtimeMin * 60 : null,
          authorOrCreator: director || creators[0] || "",
          category: resolvedCategory,
          genres: genres.slice(0, 6),
          totalSeasons: Number(d.number_of_seasons) || seasons.length,
          totalEpisodes: Number(d.number_of_episodes) || null,
          seasons
        };
        metadataCache.set(cacheKey, { value: result, cachedAt: Date.now() });
        pruneMapIfLarge(metadataCache, 500);
        return result;
      } catch {
        continue;
      }
    }
  }
  if (categoryHint === "anime") {
    for (const fmt of ["tv", "movie"]) {
      try {
        const embedPath = `/embed/anime/tmdb/${tmdbId}/1?season=1&format=${fmt}&dub=sub`;
        const embedUrl = `${VUMETO_BASE}${embedPath}`;
        const htmlRes = await fetch(embedUrl, {
          headers: { "User-Agent": BROWSER_UA },
          signal: AbortSignal.timeout(6500)
        });
        if (!htmlRes.ok) continue;
        const html = await htmlRes.text();
        const meta = parseMetaAttr(html, "vumeto-session");
        if (!meta.content) continue;
        const mapRes = await fetch(
          `${VUMETO_BASE}/_player/anime/map?idType=tmdb&id=${tmdbId}&episode=1&season=1&format=${fmt}&dub=sub`,
          {
            headers: buildVumetoApiHeaders(embedUrl, meta.content),
            signal: AbortSignal.timeout(6500)
          }
        );
        if (!mapRes.ok) continue;
        const mapData = await mapRes.json().catch(() => null);
        if (mapData?.media?.title) {
          const totalSeasons = Number(mapData.media.totalSeasons) || (fmt === "tv" ? 1 : 0);
          const result = {
            tmdbId,
            tmdbMediaType: fmt,
            imdbId: String(mapData.media.imdbId || catalogEntry?.imdbId || "").trim(),
            anilistId: Number(mapData.media.anilistId) || catalogEntry?.anilistId || null,
            title: String(mapData.media.title).trim(),
            description: String(mapData.media.overview || catalogEntry?.description || "").trim(),
            releaseYear: mapData.media.year ? Number(mapData.media.year) : catalogEntry?.releaseYear || null,
            posterUrl: String(mapData.media.cover || mapData.media.poster || catalogEntry?.thumbnailUrl || ""),
            durationSeconds: catalogEntry?.durationSeconds || (fmt === "movie" ? 6e3 : 1440),
            authorOrCreator: catalogEntry?.authorOrCreator || "Animation Studio",
            category: "anime",
            genres: Array.isArray(mapData.media.genres) && mapData.media.genres.length ? mapData.media.genres.slice(0, 6) : ["Anime"],
            totalSeasons,
            seasons: Array.from({ length: totalSeasons }, (_, i) => ({
              seasonNumber: i + 1,
              name: `Season ${i + 1}`,
              episodeCount: 0
            }))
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
    const embedUrl = mType === "movie" ? `${VUMETO_BASE}/embed/movie/${tmdbId}` : `${VUMETO_BASE}/embed/tv/${tmdbId}/1/1`;
    let boot = null;
    try {
      const htmlRes = await fetch(embedUrl, {
        headers: { "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(6500)
      });
      if (htmlRes.ok) {
        const html = await htmlRes.text();
        boot = parseVumetoBootJson(html);
      }
    } catch {
    }
    if (!boot?.title && (!catalogEntry || catalogEntry.tmdbMediaType !== mType)) {
      const wdCheck = await fetchWikidataImdbByTmdb(tmdbId, mType);
      if (!wdCheck.imdbId && !wdCheck.title) {
        continue;
      }
      boot = { title: wdCheck.title };
    }
    const wd = await fetchWikidataImdbByTmdb(tmdbId, mType);
    const imdbId = (catalogEntry?.tmdbMediaType === mType && catalogEntry?.imdbId ? catalogEntry.imdbId : "") || wd.imdbId;
    const [cmMeta, omdbRes] = await Promise.all([
      imdbId ? fetchCinemetaByImdb(imdbId, mType) : Promise.resolve(null),
      imdbId ? omdbFetchJson2({ i: imdbId, plot: "full" }).catch(() => ({
        ok: false,
        status: 500,
        data: {}
      })) : boot?.title ? omdbFetchJson2({
        t: boot.title,
        type: mType === "tv" ? "series" : "movie",
        plot: "full"
      }).catch(() => ({
        ok: false,
        status: 500,
        data: {}
      })) : Promise.resolve({
        ok: false,
        status: 500,
        data: {}
      })
    ]);
    const rawOmdbData = omdbRes?.data || {};
    const omdbData = omdbRes.ok && rawOmdbData.Response !== "False" ? rawOmdbData : {};
    const title = String(
      boot?.title || cmMeta?.name || omdbData.Title || catalogEntry?.title || ""
    ).trim();
    if (!title) continue;
    const genresRaw = (Array.isArray(boot?.genres) && boot.genres.length ? boot.genres : null) || (Array.isArray(cmMeta?.genres) && cmMeta.genres.length ? cmMeta.genres : null) || (typeof omdbData.Genre === "string" && omdbData.Genre !== "N/A" ? omdbData.Genre.split(",").map((g) => g.trim()).filter(Boolean) : null) || catalogEntry?.genres || [];
    const yearStr = String(boot?.year || omdbData.Year || cmMeta?.year || "").match(/(\d{4})/);
    const releaseYear = yearStr ? Number(yearStr[1]) : catalogEntry?.releaseYear ?? null;
    const posterUrl = String(
      boot?.poster || cmMeta?.poster || (omdbData.Poster && omdbData.Poster !== "N/A" ? omdbData.Poster : "") || catalogEntry?.thumbnailUrl || ""
    ).trim();
    const description = String(
      cmMeta?.description || (omdbData.Plot && omdbData.Plot !== "N/A" ? omdbData.Plot : "") || catalogEntry?.description || `${title} (${releaseYear || "Feature"}).`
    ).trim();
    const creator = String(
      Array.isArray(cmMeta?.director) && cmMeta.director[0] || Array.isArray(cmMeta?.writer) && cmMeta.writer[0] || (omdbData.Director && omdbData.Director !== "N/A" ? String(omdbData.Director).split(",")[0].trim() : "") || (omdbData.Writer && omdbData.Writer !== "N/A" ? String(omdbData.Writer).split(",")[0].trim() : "") || catalogEntry?.authorOrCreator || (mType === "tv" ? "Television Series" : "Feature Film")
    ).trim();
    const rtStr = String(omdbData.Runtime || cmMeta?.runtime || "").match(/(\d+)/);
    const durationSeconds = rtStr ? Number(rtStr[1]) * 60 : catalogEntry?.durationSeconds || (mType === "tv" ? 2700 : 6300);
    const seasonCounts = /* @__PURE__ */ new Map();
    if (Array.isArray(cmMeta?.videos)) {
      for (const v of cmMeta.videos) {
        const s = Number(v?.season);
        if (s > 0) seasonCounts.set(s, (seasonCounts.get(s) || 0) + 1);
      }
    }
    const omdbSeasons = Number(omdbData.totalSeasons) || 0;
    const maxSeasonNum = Math.max(
      omdbSeasons,
      seasonCounts.size > 0 ? Math.max(...seasonCounts.keys()) : 0,
      mType === "tv" ? 1 : 0
    );
    const seasons = mType === "tv" ? Array.from({ length: maxSeasonNum }, (_, idx) => {
      const sn = idx + 1;
      return {
        seasonNumber: sn,
        name: `Season ${sn}`,
        episodeCount: seasonCounts.get(sn) || 0
      };
    }) : [];
    const omdbLang = String(omdbData.Language || "").toLowerCase();
    const omdbCountry = String(omdbData.Country || "").toLowerCase();
    const looksJapaneseAnim = genresRaw.some((g) => g.toLowerCase() === "animation") && (omdbLang.includes("japanese") || omdbCountry.includes("japan"));
    const resolvedCategory = categoryHint && categoryHint !== "auto" ? categoryHint : looksJapaneseAnim ? "anime" : mType === "tv" ? "tv_show" : "movie";
    const finalImdb = String(
      imdbId || (omdbData.imdbID && omdbData.imdbID !== "N/A" ? omdbData.imdbID : "")
    ).trim();
    const result = {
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
      seasons
    };
    metadataCache.set(cacheKey, { value: result, cachedAt: Date.now() });
    pruneMapIfLarge(metadataCache, 500);
    return result;
  }
  return null;
}
async function fetchSeasonEpisodesMetadata(params) {
  const {
    tmdbId,
    mediaType,
    seasonNumber = 1,
    imdbId = "",
    totalEpisodesHint = null,
    omdbFetchJson: omdbFetchJson2
  } = params;
  const normSeason = Math.max(1, Number(seasonNumber) || 1);
  if (mediaType === "movie") {
    return {
      tmdbId,
      mediaType: "movie",
      totalSeasons: 0,
      seasons: [],
      activeSeason: 1,
      episodes: []
    };
  }
  const cacheKey = `${tmdbId}:${normSeason}:${imdbId || "none"}`;
  const cached = seasonEpisodesCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < SEASON_CACHE_TTL_MS) {
    return cached.value;
  }
  const tmdbApiKey = getEnv("TMDB_API_KEY");
  if (tmdbApiKey) {
    try {
      const [showRes, seasonRes] = await Promise.all([
        fetch(`https://api.themoviedb.org/3/tv/${tmdbId}?api_key=${encodeURIComponent(tmdbApiKey)}`, {
          signal: AbortSignal.timeout(5e3)
        }),
        fetch(
          `https://api.themoviedb.org/3/tv/${tmdbId}/season/${normSeason}?api_key=${encodeURIComponent(
            tmdbApiKey
          )}`,
          { signal: AbortSignal.timeout(5e3) }
        )
      ]);
      if (seasonRes.ok) {
        const showJson = showRes.ok ? await showRes.json() : {};
        const sJson = await seasonRes.json();
        const seasons = Array.isArray(showJson.seasons) ? showJson.seasons.filter((s) => (s.season_number || 0) > 0).map((s) => ({
          seasonNumber: Number(s.season_number),
          name: String(s.name || `Season ${s.season_number}`),
          episodeCount: Number(s.episode_count) || 0
        })) : [{ seasonNumber: normSeason, name: `Season ${normSeason}`, episodeCount: sJson.episodes?.length || 0 }];
        const episodes = Array.isArray(sJson.episodes) ? sJson.episodes.map((ep) => ({
          episodeNumber: Number(ep.episode_number) || 1,
          seasonNumber: Number(ep.season_number) || normSeason,
          title: String(ep.name || `Episode ${ep.episode_number}`),
          description: String(ep.overview || "").trim(),
          durationSeconds: typeof ep.runtime === "number" && ep.runtime > 0 ? ep.runtime * 60 : null
        })) : [];
        const payload2 = {
          tmdbId,
          mediaType: "tv",
          totalSeasons: seasons.length || 1,
          seasons,
          activeSeason: normSeason,
          episodes
        };
        seasonEpisodesCache.set(cacheKey, { value: payload2, cachedAt: Date.now() });
        pruneMapIfLarge(seasonEpisodesCache, 500);
        return payload2;
      }
    } catch {
    }
  }
  let resolvedImdb = imdbId.trim();
  if (!resolvedImdb) {
    const wd = await fetchWikidataImdbByTmdb(tmdbId, "tv");
    resolvedImdb = wd.imdbId;
  }
  const cmMeta = resolvedImdb ? await fetchCinemetaByImdb(resolvedImdb, "tv") : null;
  if (cmMeta && Array.isArray(cmMeta.videos) && cmMeta.videos.length > 0) {
    const videos = cmMeta.videos;
    const seasonMap = /* @__PURE__ */ new Map();
    const episodes = [];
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
          description: stripHtml(String(v.overview || "")),
          durationSeconds: null
        });
      }
    }
    episodes.sort((a, b) => a.episodeNumber - b.episodeNumber);
    const seasons = Array.from(seasonMap.entries()).sort((a, b) => a[0] - b[0]).map(([sn, count]) => ({
      seasonNumber: sn,
      name: `Season ${sn}`,
      episodeCount: count
    }));
    if (episodes.length > 0) {
      const payload2 = {
        tmdbId,
        mediaType: "tv",
        totalSeasons: seasons.length,
        seasons,
        activeSeason: normSeason,
        episodes
      };
      seasonEpisodesCache.set(cacheKey, { value: payload2, cachedAt: Date.now() });
      pruneMapIfLarge(seasonEpisodesCache, 500);
      return payload2;
    }
  }
  if (resolvedImdb) {
    try {
      const [showInfo, seasonInfo] = await Promise.all([
        omdbFetchJson2({ i: resolvedImdb }),
        omdbFetchJson2({ i: resolvedImdb, Season: String(normSeason) })
      ]);
      const totalSeasons = Math.max(1, Number(showInfo.data?.totalSeasons) || 1);
      const rawEps = Array.isArray(seasonInfo.data?.Episodes) ? seasonInfo.data.Episodes : [];
      if (rawEps.length > 0) {
        const episodes = rawEps.map((ep) => ({
          episodeNumber: Number(ep.Episode) || 1,
          seasonNumber: normSeason,
          title: String(ep.Title || `Episode ${ep.Episode}`),
          description: `Released: ${ep.Released || "N/A"}`,
          durationSeconds: null
        }));
        const seasons = Array.from({ length: totalSeasons }, (_, i) => ({
          seasonNumber: i + 1,
          name: `Season ${i + 1}`,
          episodeCount: i + 1 === normSeason ? episodes.length : 0
        }));
        const payload2 = {
          tmdbId,
          mediaType: "tv",
          totalSeasons,
          seasons,
          activeSeason: normSeason,
          episodes
        };
        seasonEpisodesCache.set(cacheKey, { value: payload2, cachedAt: Date.now() });
        pruneMapIfLarge(seasonEpisodesCache, 500);
        return payload2;
      }
    } catch {
    }
  }
  const epCount = Math.max(1, Math.min(100, Number(totalEpisodesHint) || 12));
  const payload = {
    tmdbId,
    mediaType: "tv",
    totalSeasons: 1,
    seasons: [{ seasonNumber: 1, name: "Season 1", episodeCount: epCount }],
    activeSeason: 1,
    episodes: Array.from({ length: epCount }, (_, i) => ({
      episodeNumber: i + 1,
      seasonNumber: 1,
      title: `Episode ${i + 1}`,
      description: "",
      durationSeconds: null
    }))
  };
  seasonEpisodesCache.set(cacheKey, { value: payload, cachedAt: Date.now() });
  pruneMapIfLarge(seasonEpisodesCache, 500);
  return payload;
}

// server/hianimeEngine.ts
var _env = typeof process !== "undefined" && process.env ? process.env : void 0;
var JIKAN_BASE = (_env?.JIKAN_API_BASE || "https://api.jikan.moe/v4").replace(/\/+$/, "");
var HIANIME_BASE = (_env?.HIANIME_BASE_URL || "https://zanix.tr").replace(/\/+$/, "");
var HIANIME_API_URL = (_env?.HIANIME_API_URL || "").replace(/\/+$/, "");
var ANIZIP_BASE = "https://api.ani.zip";
var ANILIST_GRAPHQL = "https://graphql.anilist.co";
var ANIEMBED_BASE2 = "https://aniembed.se";
var ANIMEX_API_BASE2 = "https://pp.animex.one";
var FIREFOX_UA = "Mozilla/5.0 (X11; Linux x86_64; rv:122.0) Gecko/20100101 Firefox/122.0";
var CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var crossIdCache = /* @__PURE__ */ new Map();
var hianimeStreamCache = /* @__PURE__ */ new Map();
var META_TTL_MS = 30 * 60 * 1e3;
var STREAM_TTL_MS = 4 * 60 * 1e3;
function trimCache(map, max = 400) {
  if (map.size <= max) return;
  const excess = map.size - max;
  let removed = 0;
  for (const k of map.keys()) {
    map.delete(k);
    removed += 1;
    if (removed >= excess) break;
  }
}
async function fetchJikanJson(endpointPath, timeoutMs = 3500) {
  try {
    const url = `${JIKAN_BASE}${endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`}`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": CHROME_UA,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch {
    return null;
  }
}
async function fetchAniZipMappings(params) {
  const qs = new URLSearchParams();
  if (params.anilistId) qs.set("anilist_id", String(params.anilistId));
  else if (params.malId) qs.set("mal_id", String(params.malId));
  else if (params.tmdbId) qs.set("tmdb_id", String(params.tmdbId));
  else return null;
  try {
    const res = await fetch(`${ANIZIP_BASE}/mappings?${qs.toString()}`, {
      headers: { "User-Agent": CHROME_UA, Accept: "application/json" },
      signal: AbortSignal.timeout(4500)
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    const m = json?.mappings;
    if (!m) return null;
    return {
      anilistId: Number(m.anilist_id) || params.anilistId || null,
      malId: Number(m.mal_id) || params.malId || null,
      tmdbId: Number(m.themoviedb_id) || params.tmdbId || null,
      imdbId: typeof m.imdb_id === "string" ? m.imdb_id : "",
      kitsuId: Number(m.kitsu_id) || null,
      episodeCount: Number(json?.episodeCount) || null,
      episodesMap: json?.episodes
    };
  } catch {
    return null;
  }
}
async function resolveAnimeCrossIds(params) {
  const cacheKey = `${params.anilistId || 0}:${params.malId || 0}:${params.tmdbId || 0}:${(params.title || "").toLowerCase().trim()}`;
  const cached = crossIdCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < META_TTL_MS) {
    return cached.value;
  }
  let out = {
    anilistId: params.anilistId || null,
    malId: params.malId || null,
    tmdbId: params.tmdbId || null,
    imdbId: "",
    kitsuId: null,
    episodeCount: null
  };
  if (params.anilistId || params.malId || params.tmdbId) {
    const az = await fetchAniZipMappings(params);
    if (az) {
      out = {
        ...az,
        anilistId: az.anilistId || out.anilistId,
        malId: az.malId || out.malId,
        tmdbId: az.tmdbId || out.tmdbId
      };
    }
  }
  if ((!out.anilistId || !out.malId) && params.title) {
    const jSearch = await fetchJikanJson(`/anime?q=${encodeURIComponent(params.title)}&limit=1`);
    const jHit = jSearch?.data?.[0];
    if (jHit?.mal_id && !out.malId) {
      out.malId = Number(jHit.mal_id);
      if (!out.episodeCount && jHit.episodes) out.episodeCount = Number(jHit.episodes);
    }
    if (!out.anilistId || !out.malId) {
      try {
        const gRes = await fetch(ANILIST_GRAPHQL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            query: `query ($search: String, $id: Int, $idMal: Int) {
              Media(search: $search, id: $id, idMal: $idMal, type: ANIME) {
                id idMal episodes format
              }
            }`,
            variables: {
              ...out.anilistId ? { id: out.anilistId } : {},
              ...out.malId && !out.anilistId ? { idMal: out.malId } : {},
              ...!out.anilistId && !out.malId && params.title ? { search: params.title } : {}
            }
          }),
          signal: AbortSignal.timeout(4500)
        });
        if (gRes.ok) {
          const gJson = await gRes.json().catch(() => null);
          const m = gJson?.data?.Media;
          if (m?.id && !out.anilistId) out.anilistId = Number(m.id);
          if (m?.idMal && !out.malId) out.malId = Number(m.idMal);
          if (m?.episodes && !out.episodeCount) out.episodeCount = Number(m.episodes);
        }
      } catch {
      }
    }
    if (!out.episodesMap && (out.anilistId || out.malId)) {
      const az2 = await fetchAniZipMappings({
        anilistId: out.anilistId,
        malId: out.malId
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
async function verifyHiAnimeHlsSegment(playlistUrl, playlistText, hdrs, validateUrl) {
  try {
    let targetPlaylistUrl = playlistUrl;
    let lines = playlistText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"))) {
      const variantRef = lines.find((l) => !l.startsWith("#"));
      if (!variantRef) return false;
      const variantUrl = validateUrl(new URL(variantRef, targetPlaylistUrl).toString(), false).toString();
      const varRes = await fetch(variantUrl, {
        method: "GET",
        headers: hdrs,
        signal: AbortSignal.timeout(4500)
      });
      if (!varRes.ok) {
        await varRes.body?.cancel().catch(() => {
        });
        return false;
      }
      const varTxt = await varRes.text().catch(() => "");
      if (!varTxt.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
        return false;
      }
      targetPlaylistUrl = variantUrl;
      lines = varTxt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }
    const firstSegRef = lines.find((l) => !l.startsWith("#"));
    if (!firstSegRef) return false;
    const firstSegUrl = validateUrl(new URL(firstSegRef, targetPlaylistUrl).toString(), false).toString();
    let segRes = await fetch(firstSegUrl, {
      method: "GET",
      headers: { ...hdrs, Range: "bytes=0-2047" },
      signal: AbortSignal.timeout(4500)
    });
    if (segRes.status === 403 || segRes.status === 416) {
      await segRes.body?.cancel().catch(() => {
      });
      segRes = await fetch(firstSegUrl, {
        method: "GET",
        headers: hdrs,
        signal: AbortSignal.timeout(4500)
      });
    }
    if (!segRes.ok && segRes.status !== 206) {
      await segRes.body?.cancel().catch(() => {
      });
      return false;
    }
    const segCt = (segRes.headers.get("content-type") || "").toLowerCase();
    if (segCt.includes("text/html") || segCt.includes("application/json")) {
      await segRes.body?.cancel().catch(() => {
      });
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
      await reader.cancel().catch(() => {
      });
    }
    return totalBytes >= 512;
  } catch {
    return false;
  }
}
async function quickVerifyPlayableUrl(url, headers, formatHint, validateUrl) {
  try {
    const safeUrl = validateUrl(url, false).toString();
    const isHls = formatHint === "hls" || /\.m3u8(\?|$)/i.test(safeUrl);
    const hdrs = {
      "User-Agent": CHROME_UA,
      Accept: "*/*",
      ...headers
    };
    if (!isHls) hdrs.Range = "bytes=0-1";
    let res = await fetch(safeUrl, {
      method: "GET",
      headers: hdrs,
      signal: AbortSignal.timeout(4500)
    });
    if (!isHls && (res.status === 403 || res.status === 416) && hdrs.Range) {
      await res.body?.cancel().catch(() => {
      });
      const noRangeHdrs = { ...hdrs };
      delete noRangeHdrs.Range;
      res = await fetch(safeUrl, {
        method: "GET",
        headers: noRangeHdrs,
        signal: AbortSignal.timeout(4500)
      });
    }
    if (!res.ok && res.status !== 206) {
      await res.body?.cancel().catch(() => {
      });
      return false;
    }
    if (isHls) {
      const txt = await res.text().catch(() => "");
      if (!txt.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
        return false;
      }
      return await verifyHiAnimeHlsSegment(safeUrl, txt, hdrs, validateUrl);
    }
    await res.body?.cancel().catch(() => {
    });
    return true;
  } catch {
    return false;
  }
}
async function extractMediaFromEmbedUrl(embedUrl, refererOrigin, validateUrl) {
  try {
    const safeEmbed = validateUrl(embedUrl, false).toString();
    const res = await fetch(safeEmbed, {
      headers: {
        "User-Agent": CHROME_UA,
        Referer: `${refererOrigin}/`,
        Origin: refererOrigin,
        Accept: "text/html,application/xhtml+xml,*/*"
      },
      signal: AbortSignal.timeout(5500)
    });
    if (!res.ok) return null;
    const html = await res.text();
    const directMatch = html.match(/https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]+)?/i);
    if (directMatch?.[0]) {
      const safeMedia = validateUrl(directMatch[0], false).toString();
      const isHls = /\.m3u8(\?|$)/i.test(safeMedia);
      const embedOrigin = new URL(safeEmbed).origin;
      const hdrs = {
        "User-Agent": CHROME_UA,
        Referer: `${embedOrigin}/`,
        Origin: embedOrigin
      };
      if (await quickVerifyPlayableUrl(safeMedia, hdrs, isHls ? "hls" : "mp4", validateUrl)) {
        return {
          url: safeMedia,
          format: isHls ? "hls" : "mp4",
          headers: hdrs,
          provider: "hianime-embed"
        };
      }
    }
  } catch {
  }
  return null;
}
async function resolveFromHiAnimeApiOrZanix(params) {
  const { title, episode, dub, aniId, malId, validateUrl } = params;
  if (HIANIME_API_URL && title) {
    try {
      const searchRes = await fetch(
        `${HIANIME_API_URL}/api/v2/search?keyword=${encodeURIComponent(title)}`,
        { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5e3) }
      );
      if (searchRes.ok) {
        const sJson = await searchRes.json().catch(() => null);
        const hits = sJson?.animes || sJson?.data?.animes || [];
        const animeId = hits[0]?.id;
        if (animeId) {
          const epsRes = await fetch(
            `${HIANIME_API_URL}/api/v2/episodes/${encodeURIComponent(animeId)}`,
            { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5e3) }
          );
          if (epsRes.ok) {
            const eJson = await epsRes.json().catch(() => null);
            const epList = eJson?.episodes || eJson?.data?.episodes || [];
            const epObj = epList.find((e) => (e.episodeNumber || e.number) === episode) || epList[episode - 1] || epList[0];
            if (epObj?.id) {
              const epNumericId = epObj.id.split("?ep=").pop() || epObj.id;
              const srvQs = new URLSearchParams({ type: dub });
              if (aniId) srvQs.set("ani", String(aniId));
              if (malId) srvQs.set("mal", String(malId));
              const srvRes = await fetch(
                `${HIANIME_API_URL}/api/v2/servers/${encodeURIComponent(epNumericId)}?${srvQs.toString()}`,
                { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5e3) }
              );
              if (srvRes.ok) {
                const srvJson = await srvRes.json().catch(() => null);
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
                      provider: `hianime-${srv.serverName || "s1"}`
                    };
                  }
                }
              }
            }
          }
        }
      }
    } catch {
    }
  }
  if (!title) return null;
  try {
    const homeRes = await fetch(`${HIANIME_BASE}/watch/12?ep=1`, {
      headers: {
        "User-Agent": FIREFOX_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        Referer: `${HIANIME_BASE}/home`
      },
      signal: AbortSignal.timeout(5e3)
    });
    if (!homeRes.ok) return null;
    const html = await homeRes.text();
    const ajaxToken = html.match(/window\.AJAX_TOKEN\s*=\s*"([^"]+)"/)?.[1];
    if (!ajaxToken) return null;
    const cdn = html.match(/const\s+CDN\s*=\s*"([^"]+)"/)?.[1] || "";
    const zcdn = html.match(/const\s+ZCDN\s*=\s*"([^"]+)"/)?.[1] || "";
    const flixera = html.match(/https:\/\/flixera\.[a-z]+/)?.[0] || "";
    const rawCookies = typeof homeRes.headers.getSetCookie === "function" ? homeRes.headers.getSetCookie() : [];
    const cookie = rawCookies.map((c) => c.split(";")[0].trim()).join("; ");
    const ajaxHeaders = {
      "User-Agent": FIREFOX_UA,
      Accept: "application/json",
      Referer: `${HIANIME_BASE}/watch/12?ep=1`,
      "X-Requested-With": "XMLHttpRequest",
      "X-Page-Token": ajaxToken,
      ...cookie ? { Cookie: cookie } : {}
    };
    const searchAjax = await fetch(
      `${HIANIME_BASE}/ajax/search?keyword=${encodeURIComponent(title.trim().replace(/\s+/g, "+"))}`,
      { headers: ajaxHeaders, signal: AbortSignal.timeout(4500) }
    );
    if (!searchAjax.ok) return null;
    const searchJson = await searchAjax.json().catch(() => null);
    const slugMatch = searchJson?.html?.match(/href="\/(?:watch\/)?([^"?#]+)"/i);
    if (!slugMatch?.[1]) return null;
    const numericId = slugMatch[1].split("-").pop() || slugMatch[1];
    const epsAjax = await fetch(
      `${HIANIME_BASE}/ajax/episodes?animeId=${encodeURIComponent(numericId)}`,
      { headers: ajaxHeaders, signal: AbortSignal.timeout(4500) }
    );
    if (!epsAjax.ok) return null;
    const epsJson = await epsAjax.json().catch(() => null);
    const epIdRegex = new RegExp(`data-number="${episode}"[^>]*data-id="(\\d+)"`, "i");
    const epIdAltRegex = new RegExp(`data-id="(\\d+)"[^>]*data-number="${episode}"`, "i");
    const epId = epsJson?.html?.match(epIdRegex)?.[1] || epsJson?.html?.match(epIdAltRegex)?.[1] || epsJson?.html?.match(/data-id="(\d+)"/i)?.[1];
    if (!epId) return null;
    const srvAjax = await fetch(
      `${HIANIME_BASE}/ajax/server?episodeId=${encodeURIComponent(epId)}&sub=${dub === "sub" ? 1 : 0}&dub=${dub === "dub" ? 1 : 0}`,
      { headers: ajaxHeaders, signal: AbortSignal.timeout(4500) }
    );
    if (!srvAjax.ok) return null;
    const srvPayload = await srvAjax.json().catch(() => null);
    const entries = (dub === "dub" ? srvPayload?.dub : srvPayload?.sub) || srvPayload?.sub || [];
    for (const entry of entries) {
      let embedBase = "";
      if (entry.serverName === "s-1" && flixera) {
        if (aniId) embedBase = `${flixera}/embed/ani/${aniId}/${dub}?autoplay=0&skipintro=0&skipoutro=0`;
        else if (malId) embedBase = `${flixera}/embed/mal/${malId}/${dub}?autoplay=0&skipintro=0&skipoutro=0`;
      } else if (entry.serverName === "s-2" && zcdn) {
        embedBase = `${zcdn}/e/${epId}/${dub}?autoplay=0&skipintro=0&skipoutro=0`;
      } else if (entry.serverName === "s-3" && cdn) {
        if (aniId) embedBase = `${cdn}/embed/hd-2/ani/${aniId}/${dub}?k=1`;
        else if (malId) embedBase = `${cdn}/embed/hd-2/mal/${malId}/${dub}?k=1`;
      }
      if (!embedBase) continue;
      const extracted = await extractMediaFromEmbedUrl(embedBase, HIANIME_BASE, validateUrl);
      if (extracted) {
        return { ...extracted, provider: `zanix-${entry.serverName || "s1"}` };
      }
    }
  } catch {
  }
  return null;
}
async function resolveHiAnimeStream(params) {
  const {
    anilistId = null,
    malId = null,
    tmdbId = null,
    title = "",
    episode = 1,
    dub = "sub",
    validateUrl
  } = params;
  const normEp = Math.max(1, Number(episode) || 1);
  const normDub = dub === "dub" ? "dub" : "sub";
  const cacheKey = `${anilistId || 0}:${malId || 0}:${tmdbId || 0}:${normEp}:${normDub}:${title.toLowerCase().trim()}`;
  const hit = hianimeStreamCache.get(cacheKey);
  if (hit && Date.now() - hit.cachedAt < STREAM_TTL_MS) {
    return hit.value;
  }
  const ids = await resolveAnimeCrossIds({ anilistId, malId, tmdbId, title });
  const targetTitle = title.trim();
  let resolved = null;
  if (ids.anilistId) {
    try {
      const embedUrl = `${ANIEMBED_BASE2}/e/${ids.anilistId}/${normEp}?lang=${normDub}&autoplay=1`;
      const embedRes = await fetch(embedUrl, {
        headers: {
          "User-Agent": CHROME_UA,
          Referer: `${ANIEMBED_BASE2}/`,
          Accept: "text/html,application/xhtml+xml,*/*"
        },
        signal: AbortSignal.timeout(6e3)
      });
      if (embedRes.ok) {
        const html = await embedRes.text();
        const slugMatch = html.match(/dubProviders:[^\]]*\]\},id:"([a-z0-9-]+)"/i) || html.match(/\},id:"([a-z0-9]+-[a-z0-9-]+)"/i);
        const animeSlug = slugMatch?.[1] || "";
        if (animeSlug) {
          const providers = normDub === "dub" ? ["yuki", "sora", "zuna", "nero"] : ["yuki", "zuna", "sora", "nero"];
          for (const providerId of providers) {
            try {
              const srcUrl = `${ANIMEX_API_BASE2}/rest/api/sources?id=${encodeURIComponent(
                animeSlug
              )}&epNum=${encodeURIComponent(String(normEp))}&type=${encodeURIComponent(
                normDub
              )}&providerId=${encodeURIComponent(providerId)}`;
              const apiRes = await fetch(srcUrl, {
                headers: {
                  "User-Agent": CHROME_UA,
                  Origin: ANIEMBED_BASE2,
                  Referer: `${ANIEMBED_BASE2}/`,
                  Accept: "application/json"
                },
                signal: AbortSignal.timeout(5500)
              });
              if (!apiRes.ok) continue;
              const data = await apiRes.json().catch(() => null);
              const sources = Array.isArray(data?.sources) ? data.sources : [];
              if (sources.length === 0) continue;
              const apiHeaders = {};
              if (data?.headers && typeof data.headers === "object") {
                for (const [k, v] of Object.entries(data.headers)) {
                  if (typeof v === "string" && v.trim()) {
                    apiHeaders[k] = v.trim();
                    if (k.toLowerCase() === "referer") {
                      try {
                        apiHeaders.Origin = new URL(v.trim()).origin;
                      } catch {
                      }
                    }
                  }
                }
              }
              if (!apiHeaders.Referer) {
                apiHeaders.Referer = `${ANIEMBED_BASE2}/`;
                apiHeaders.Origin = ANIEMBED_BASE2;
              }
              const tracks = Array.isArray(data?.tracks) ? data.tracks : [];
              const validSubs = tracks.filter((t) => {
                if (!t?.url) return false;
                const lk = `${t.kind || ""} ${t.label || ""}`.toLowerCase();
                return !/thumb|storyboard|chapter/.test(lk) && !/thumbnail|storyboard/i.test(t.url);
              });
              const engSub = validSubs.find(
                (t) => /en/i.test(String(t.lang || "")) || /english/i.test(String(t.label || "")) || t.default
              ) || validSubs[0];
              for (const s of sources) {
                const rawUrl = String(s.url || s.file || "").trim();
                if (!rawUrl) continue;
                try {
                  const safeStream = validateUrl(rawUrl, false).toString();
                  const isHls = /mpegurl|m3u8/i.test(String(s.type || "")) || /\.m3u8(\?|$)|deeznuts\.txt/i.test(safeStream);
                  const ok = await quickVerifyPlayableUrl(
                    safeStream,
                    apiHeaders,
                    isHls ? "hls" : "mp4",
                    validateUrl
                  );
                  if (!ok) continue;
                  resolved = {
                    url: safeStream,
                    format: isHls ? "hls" : "mp4",
                    headers: apiHeaders,
                    subtitleUrl: engSub?.url ? validateUrl(engSub.url, false).toString() : void 0,
                    provider: `hianime-${providerId}`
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
    } catch {
    }
  }
  if (!resolved) {
    resolved = await resolveFromHiAnimeApiOrZanix({
      title: targetTitle,
      episode: normEp,
      dub: normDub,
      aniId: ids.anilistId,
      malId: ids.malId,
      validateUrl
    });
  }
  if (resolved) {
    hianimeStreamCache.set(cacheKey, { value: resolved, cachedAt: Date.now() });
    trimCache(hianimeStreamCache, 400);
  }
  return resolved;
}

// server/consumetEngine.ts
var BROWSER_UA2 = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var DEFAULT_CF_M3U8_WORKER_URL = "https://orange-pond-d48f.tanishqlalwani202.workers.dev";
function getAnimeApiBaseUrl() {
  const env = typeof process !== "undefined" && process.env ? process.env : void 0;
  const primary = (env?.ANIME_API_BASE_URL || "").trim().replace(/\/+$/, "");
  if (primary) return primary;
  const worker = (env?.CF_M3U8_WORKER_URL || "").trim().replace(/\/+$/, "");
  if (worker && worker !== DEFAULT_CF_M3U8_WORKER_URL) return worker;
  return "";
}
async function resolveFromAnimeApi(params) {
  const { baseUrl, anilistId, title = "", episode, dub, validateUrl } = params;
  const safeBase = validateUrl(baseUrl, false).toString().replace(/\/+$/, "");
  const queryCandidates = Array.from(
    new Set(
      [title.trim(), anilistId ? String(anilistId).trim() : ""].filter(Boolean)
    )
  );
  if (queryCandidates.length === 0) return null;
  for (const q of queryCandidates) {
    const extractEndpoints = [
      `${safeBase}/anime/extract/${encodeURIComponent(q)}?e=${encodeURIComponent(String(episode))}&type=${encodeURIComponent(dub)}`,
      ...anilistId ? [
        `${safeBase}/anime/extract?id=${encodeURIComponent(String(anilistId))}&e=${encodeURIComponent(
          String(episode)
        )}&type=${encodeURIComponent(dub)}`
      ] : []
    ];
    for (const endpoint of extractEndpoints) {
      try {
        const res = await fetch(endpoint, {
          headers: {
            "User-Agent": BROWSER_UA2,
            Accept: "application/json"
          },
          signal: AbortSignal.timeout(5e3)
        });
        if (!res.ok) continue;
        const data = await res.json().catch(() => null);
        if (!data || typeof data !== "object" || data.service === "anime-m3u8-cloudflare-worker") continue;
        const rawHeaders = {
          "User-Agent": BROWSER_UA2
        };
        if (data.headers && typeof data.headers === "object") {
          for (const [k, v] of Object.entries(data.headers)) {
            if (typeof v === "string" && v.trim()) {
              rawHeaders[k] = v.trim();
            }
          }
        }
        if (typeof data.referer === "string" && data.referer.trim() && !rawHeaders.Referer) {
          rawHeaders.Referer = data.referer.trim();
        }
        if (rawHeaders.Referer && !rawHeaders.Origin) {
          try {
            rawHeaders.Origin = new URL(rawHeaders.Referer).origin;
          } catch {
          }
        }
        const candidateList = [];
        if (Array.isArray(data.sources)) {
          candidateList.push(...data.sources);
        }
        if (data.url || data.stream) {
          candidateList.push({ url: data.url || data.stream });
        }
        const subList = [...data.subtitles || [], ...data.tracks || []].filter((t) => {
          const u = t?.url || t?.file;
          if (!u) return false;
          const kind = `${t.kind || ""} ${t.label || ""}`.toLowerCase();
          return !/thumb|storyboard|chapter/.test(kind) && !/thumbnail|storyboard/i.test(u);
        });
        const bestSub = subList.find(
          (t) => /en/i.test(String(t.lang || "")) || /english/i.test(String(t.label || "")) || t.default
        ) || subList[0];
        const rawSubUrl = bestSub?.url || bestSub?.file;
        let subtitleUrl;
        if (rawSubUrl) {
          try {
            subtitleUrl = validateUrl(rawSubUrl, false).toString();
          } catch {
            subtitleUrl = void 0;
          }
        }
        for (const src of candidateList) {
          const rawUrl = String(src.url || src.file || src.stream || "").trim();
          if (!rawUrl) continue;
          try {
            const safeStream = validateUrl(rawUrl, false).toString();
            const isHls = Boolean(src.isM3U8) || /hls|mpegurl/i.test(String(src.type || "")) || /\.m3u8(\?|$)/i.test(safeStream);
            return {
              url: safeStream,
              format: isHls ? "hls" : "mp4",
              headers: rawHeaders,
              subtitleUrl,
              provider: "anime-api",
              directSegmentProxy: isHls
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
async function resolveConsumetAnimeStream(params) {
  const { anilistId, malId, tmdbId, title = "", season = 1, episode = 1, dub = "sub", validateUrl } = params;
  try {
    const animeApiBase = getAnimeApiBaseUrl();
    if (animeApiBase) {
      const primaryResult = await resolveFromAnimeApi({
        baseUrl: animeApiBase,
        anilistId,
        title,
        episode,
        dub,
        validateUrl
      });
      if (primaryResult) {
        return { ...primaryResult, directSegmentProxy: false };
      }
    }
    const hiResult = await resolveHiAnimeStream({
      anilistId: Number(anilistId) || null,
      malId: Number(malId) || null,
      tmdbId: Number(tmdbId) || null,
      title,
      season,
      episode,
      dub,
      validateUrl
    });
    if (hiResult) {
      return {
        url: hiResult.url,
        format: hiResult.format,
        headers: hiResult.headers,
        subtitleUrl: hiResult.subtitleUrl,
        durationSeconds: hiResult.durationSeconds ?? null,
        provider: hiResult.provider,
        directSegmentProxy: false
      };
    }
    let resolvedAniId = Number(anilistId) || 0;
    if (!resolvedAniId && title) {
      try {
        const anilistRes = await fetch("https://graphql.anilist.co", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            query: `query ($search: String) { Media (search: $search, type: ANIME) { id episodes } }`,
            variables: { search: title }
          }),
          signal: AbortSignal.timeout(4500)
        });
        if (anilistRes.ok) {
          const json = await anilistRes.json().catch(() => null);
          resolvedAniId = Number(json?.data?.Media?.id) || 0;
        }
      } catch {
      }
    }
    if (resolvedAniId > 0) {
      const aniembedUrl = `https://aniembed.se/e/${resolvedAniId}/${episode}?lang=${dub}`;
      const res = await fetch(aniembedUrl, {
        headers: { "User-Agent": BROWSER_UA2, Referer: "https://aniembed.se/" },
        signal: AbortSignal.timeout(5500)
      });
      if (res.ok) {
        const html = await res.text();
        const sourceMatch = html.match(/https?:\/\/[^\s"'<>]+?\.(m3u8|mp4)(\?[^\s"'<>]+)?/i);
        if (sourceMatch?.[0]) {
          const streamUrl = validateUrl(sourceMatch[0], false).toString();
          const isHls = /\.m3u8(\?|$)/i.test(streamUrl);
          return {
            url: streamUrl,
            format: isHls ? "hls" : "mp4",
            headers: { "User-Agent": BROWSER_UA2, Referer: "https://aniembed.se/" },
            provider: "consumet-aniembed",
            directSegmentProxy: false
          };
        }
      }
    }
  } catch {
  }
  return null;
}
async function resolveConsumetBookOrPdf(params) {
  const { query = "", mangaId = "", validateUrl } = params;
  const cleanQuery = query.trim();
  try {
    let targetMangaId = mangaId.trim();
    if (!targetMangaId && cleanQuery) {
      const searchUrl = `https://api.mangadex.org/manga?title=${encodeURIComponent(cleanQuery)}&limit=5`;
      const res = await fetch(searchUrl, {
        headers: { "User-Agent": BROWSER_UA2, Accept: "application/json" },
        signal: AbortSignal.timeout(5e3)
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        const candidates = Array.isArray(json?.data) ? json.data : [];
        for (const cand of candidates) {
          if (!cand?.id) continue;
          const feedRes = await fetch(
            `https://api.mangadex.org/manga/${encodeURIComponent(cand.id)}/feed?translatedLanguage[]=en&order[chapter]=asc&limit=10`,
            {
              headers: { "User-Agent": BROWSER_UA2, Accept: "application/json" },
              signal: AbortSignal.timeout(5e3)
            }
          );
          if (!feedRes.ok) continue;
          const feedJson = await feedRes.json().catch(() => null);
          const readable = (feedJson?.data || []).find(
            (ch) => ch?.id && !ch.attributes?.externalUrl && Number(ch.attributes?.pages ?? 1) > 0
          );
          if (readable?.id) {
            targetMangaId = cand.id;
            const serverRes = await fetch(
              `https://api.mangadex.org/at-home/server/${encodeURIComponent(readable.id)}`,
              {
                headers: { "User-Agent": BROWSER_UA2, Accept: "application/json" },
                signal: AbortSignal.timeout(5e3)
              }
            );
            if (serverRes.ok) {
              const serverJson = await serverRes.json().catch(() => null);
              const baseUrl = serverJson?.baseUrl;
              const hash = serverJson?.chapter?.hash;
              const dataFile = serverJson?.chapter?.data?.[0];
              if (baseUrl && hash && dataFile) {
                const safePage = validateUrl(`${baseUrl}/data/${hash}/${dataFile}`, false).toString();
                return {
                  url: safePage,
                  format: "pdf",
                  headers: { "User-Agent": BROWSER_UA2, Referer: "https://mangadex.org/" },
                  provider: "consumet-mangadex"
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
          headers: { "User-Agent": BROWSER_UA2, Accept: "application/json" },
          signal: AbortSignal.timeout(5e3)
        }
      );
      if (feedRes.ok) {
        const feedJson = await feedRes.json().catch(() => null);
        const readable = (feedJson?.data || []).find(
          (ch) => ch?.id && !ch.attributes?.externalUrl && Number(ch.attributes?.pages ?? 1) > 0
        );
        if (readable?.id) {
          const serverRes = await fetch(
            `https://api.mangadex.org/at-home/server/${encodeURIComponent(readable.id)}`,
            {
              headers: { "User-Agent": BROWSER_UA2, Accept: "application/json" },
              signal: AbortSignal.timeout(5e3)
            }
          );
          if (serverRes.ok) {
            const serverJson = await serverRes.json().catch(() => null);
            const baseUrl = serverJson?.baseUrl;
            const hash = serverJson?.chapter?.hash;
            const dataFile = serverJson?.chapter?.data?.[0];
            if (baseUrl && hash && dataFile) {
              const safePage = validateUrl(`${baseUrl}/data/${hash}/${dataFile}`, false).toString();
              return {
                url: safePage,
                format: "pdf",
                headers: { "User-Agent": BROWSER_UA2, Referer: "https://mangadex.org/" },
                provider: "consumet-mangadex"
              };
            }
          }
        }
      }
    }
  } catch {
  }
  if (cleanQuery) {
    try {
      const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(
        `title:(${cleanQuery}) AND mediatype:texts AND format:PDF`
      )}&fl[]=identifier&rows=5&output=json`;
      const sRes = await fetch(searchUrl, {
        headers: { "User-Agent": BROWSER_UA2, Accept: "application/json" },
        signal: AbortSignal.timeout(5e3)
      });
      if (sRes.ok) {
        const sJson = await sRes.json().catch(() => null);
        const docs = Array.isArray(sJson?.response?.docs) ? sJson.response.docs : [];
        for (const doc of docs) {
          if (!doc?.identifier) continue;
          const metaRes = await fetch(
            `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
            {
              headers: { "User-Agent": BROWSER_UA2, Accept: "application/json" },
              signal: AbortSignal.timeout(4500)
            }
          );
          if (!metaRes.ok) continue;
          const metaJson = await metaRes.json().catch(() => null);
          const pdfFile = (metaJson?.result || []).find(
            (f) => f?.name && (/\.pdf$/i.test(f.name) || /pdf/i.test(String(f.format || "")))
          );
          if (pdfFile?.name) {
            const pdfUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${pdfFile.name.split("/").map(encodeURIComponent).join("/")}`;
            const safePdf = validateUrl(pdfUrl, false).toString();
            return {
              url: safePdf,
              format: "pdf",
              headers: { "User-Agent": BROWSER_UA2, Referer: "https://archive.org/" },
              provider: "archive-org-pdf"
            };
          }
        }
      }
    } catch {
    }
  }
  return null;
}
async function resolveConsumetAudio(params) {
  const cleanQuery = String(params.query || "").trim();
  if (!cleanQuery) return null;
  try {
    const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(
      `(${cleanQuery}) AND mediatype:audio`
    )}&fl[]=identifier&rows=4&output=json`;
    const sRes = await fetch(searchUrl, {
      headers: { "User-Agent": BROWSER_UA2, Accept: "application/json" },
      signal: AbortSignal.timeout(4500)
    });
    if (!sRes.ok) return null;
    const sJson = await sRes.json().catch(() => null);
    const docs = Array.isArray(sJson?.response?.docs) ? sJson.response.docs : [];
    for (const doc of docs) {
      if (!doc?.identifier) continue;
      const metaRes = await fetch(
        `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
        {
          headers: { "User-Agent": BROWSER_UA2, Accept: "application/json" },
          signal: AbortSignal.timeout(4500)
        }
      );
      if (!metaRes.ok) continue;
      const metaJson = await metaRes.json().catch(() => null);
      const audioFile = (metaJson?.result || []).find(
        (f) => f?.name && /\.(mp3|m4a|ogg|aac)$/i.test(f.name)
      );
      if (audioFile?.name) {
        const audioUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${audioFile.name.split("/").map(encodeURIComponent).join("/")}`;
        const safeAudio = params.validateUrl(audioUrl, false).toString();
        return {
          url: safeAudio,
          format: "mp4",
          headers: { "User-Agent": BROWSER_UA2, Referer: "https://archive.org/" },
          provider: "archive-org-audio"
        };
      }
    }
  } catch {
  }
  return null;
}

// functions/proxy_m3u8.ts
var BROWSER_UA3 = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range"
};
function isBlockedHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host === "0.0.0.0" || host === "::1" || host === "metadata.google.internal" || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (a === 127 || a === 10 || a === 0 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168) {
      return true;
    }
  }
  if (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
    return true;
  }
  return false;
}
function validatePublicUrl(rawUrl) {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS protocols are permitted.");
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error("Target host is restricted for security reasons.");
  }
  return parsed;
}
async function safeFetchWithRedirects(initialUrl, headers, signal, maxRedirects = 5) {
  let currentUrl = validatePublicUrl(initialUrl).toString();
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetch(currentUrl, {
      method: "GET",
      headers,
      redirect: "manual",
      signal
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        return { response: res, finalUrl: currentUrl };
      }
      await res.body?.cancel().catch(() => {
      });
      const resolved = new URL(location, currentUrl).toString();
      currentUrl = validatePublicUrl(resolved).toString();
      continue;
    }
    return { response: res, finalUrl: currentUrl };
  }
  throw new Error("Too many redirects from external media source.");
}
function buildProxyLink(proxyPath, targetUrl, referer) {
  const qs = new URLSearchParams({ url: targetUrl });
  if (referer) qs.set("referer", referer);
  return `${proxyPath}?${qs.toString()}`;
}
function rewriteDirectSegmentM3u8(playlistText, baseUrl, proxyPath, referer = "") {
  return playlistText.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) {
      return line.replace(/URI="([^"]+)"/g, (_match, uriVal) => {
        try {
          const abs = new URL(uriVal, baseUrl).toString();
          const parsed = validatePublicUrl(abs);
          if (parsed.pathname.toLowerCase().endsWith(".m3u8")) {
            return `URI="${buildProxyLink(proxyPath, abs, referer)}"`;
          }
          return `URI="${abs}"`;
        } catch {
          return 'URI=""';
        }
      });
    }
    try {
      const abs = new URL(trimmed, baseUrl).toString();
      const parsed = validatePublicUrl(abs);
      if (parsed.pathname.toLowerCase().endsWith(".m3u8")) {
        return buildProxyLink(proxyPath, abs, referer);
      }
      return abs;
    } catch {
      return line;
    }
  }).join("\n");
}
async function handleProxyM3u8Request(request, proxyPath) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  const reqUrl = new URL(request.url);
  const rawUrl = (reqUrl.searchParams.get("url") || "").trim();
  if (!rawUrl) {
    return new Response(JSON.stringify({ error: 'Missing required "url" query parameter.' }), {
      status: 400,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
    });
  }
  let safeTarget;
  try {
    safeTarget = validatePublicUrl(rawUrl);
  } catch {
    return new Response(JSON.stringify({ error: "Invalid or restricted upstream playlist URL." }), {
      status: 400,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
    });
  }
  let safeReferer = "";
  const rawReferer = (reqUrl.searchParams.get("referer") || "").replace(/[\r\n]+/g, "").trim();
  if (rawReferer) {
    try {
      safeReferer = validatePublicUrl(rawReferer).toString();
    } catch {
      safeReferer = "";
    }
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15e3);
  try {
    const headers = {
      "User-Agent": BROWSER_UA3,
      Accept: "application/vnd.apple.mpegurl, application/x-mpegurl, text/plain, */*"
    };
    if (safeReferer) {
      headers.Referer = safeReferer;
      try {
        headers.Origin = new URL(safeReferer).origin;
      } catch {
      }
    }
    const { response: upstream, finalUrl } = await safeFetchWithRedirects(
      safeTarget.toString(),
      headers,
      controller.signal
    );
    clearTimeout(timeoutId);
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {
      });
      return new Response(
        JSON.stringify({ error: `Upstream playlist returned status ${upstream.status}.` }),
        {
          status: upstream.status === 403 ? 403 : 502,
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
        }
      );
    }
    const text = await upstream.text();
    if (!text.slice(0, 128).replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
      return new Response(JSON.stringify({ error: "Upstream response is not a valid M3U8 playlist." }), {
        status: 502,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
      });
    }
    if (text.length > 2 * 1024 * 1024) {
      return new Response(JSON.stringify({ error: "Playlist exceeded maximum size." }), {
        status: 413,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
      });
    }
    const rewritten = rewriteDirectSegmentM3u8(text, finalUrl, proxyPath, safeReferer);
    return new Response(rewritten, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "public, max-age=120"
      }
    });
  } catch {
    clearTimeout(timeoutId);
    return new Response(JSON.stringify({ error: "Unable to fetch upstream M3U8 playlist." }), {
      status: 502,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
    });
  }
}

// functions/lib/licenseValidator.ts
var SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1e3;
var PENDING_LINK_TTL_MS = 15 * 60 * 1e3;
var DAILY_KEY_QUOTA = 1e3;
var ADMIN_EMAILS = /* @__PURE__ */ new Set(["sapnalalwani0000@gmail.com", "tanishqlalwani202@gmail.com"]);
var KEY_COLUMNS = [
  "key",
  "license_key",
  "code",
  "token",
  "key_code",
  "access_key",
  "license",
  "licenseKey",
  "license_code",
  "secret",
  "value"
];
var textEncoder = new TextEncoder();
var textDecoder = new TextDecoder();
var cachedGoogleJwks = null;
var hmacKeyCache = /* @__PURE__ */ new Map();
function envStr(env, key) {
  const val = env?.[key];
  return typeof val === "string" ? val.trim() : "";
}
function isJwtFormat(token) {
  return token.split(".").length === 3;
}
function toBase64Url(bytes) {
  let binary = "";
  const chunkSize = 32768;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function fromBase64Url(input) {
  const norm = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = norm + "=".repeat((4 - norm.length % 4) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}
function getHmacKey(secret) {
  let cached = hmacKeyCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey(
      "raw",
      textEncoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"]
    );
    hmacKeyCache.set(secret, cached);
  }
  return cached;
}
async function signTokenWithPrefix(prefix, payload, secret) {
  const encodedPayload = toBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const key = await getHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, textEncoder.encode(encodedPayload))
  );
  return `${prefix}.${encodedPayload}.${toBase64Url(sig)}`;
}
async function verifyTokenWithPrefix(token, expectedPrefix, secret) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== expectedPrefix) return null;
    const key = await getHmacKey(secret);
    const sigBytes = fromBase64Url(parts[2]);
    const ok = await crypto.subtle.verify("HMAC", key, sigBytes, textEncoder.encode(parts[1]));
    if (!ok) return null;
    const payload = JSON.parse(textDecoder.decode(fromBase64Url(parts[1])));
    if (!payload?.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}
function decodeTokenPayloadUnsafe(token, expectedPrefix) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== expectedPrefix) return null;
    return JSON.parse(textDecoder.decode(fromBase64Url(parts[1])));
  } catch {
    return null;
  }
}
async function fetchGooglePublicJwks() {
  if (cachedGoogleJwks && Date.now() < cachedGoogleJwks.expiresAt) {
    return cachedGoogleJwks.keys;
  }
  const res = await fetch(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
  );
  if (!res.ok) {
    throw new Error("Failed to fetch Google authentication certificates.");
  }
  const cacheControl = res.headers.get("cache-control") || "";
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Math.min(3600, Number(maxAgeMatch[1])) * 1e3 : 3e5;
  const json = await res.json();
  const keys = Array.isArray(json.keys) ? json.keys : [];
  cachedGoogleJwks = { keys, expiresAt: Date.now() + ttlMs };
  return keys;
}
async function verifyJwtSignatureWithJwk(parts, jwk, payload) {
  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const sigBytes = fromBase64Url(parts[2]);
  const signedData = textEncoder.encode(`${parts[0]}.${parts[1]}`);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sigBytes, signedData);
  if (!ok) {
    throw new Error("Invalid Google authentication signature.");
  }
  const email = String(payload.email || "").trim().toLowerCase();
  if (!email || !payload.email_verified && !ADMIN_EMAILS.has(email)) {
    throw new Error("A verified Google account email is required.");
  }
  return {
    uid: String(payload.sub),
    email,
    emailVerified: Boolean(payload.email_verified)
  };
}
async function verifyFirebaseIdToken(env, idToken) {
  const parts = idToken.trim().split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid Google authentication token.");
  }
  const header = JSON.parse(textDecoder.decode(fromBase64Url(parts[0])));
  const payload = JSON.parse(textDecoder.decode(fromBase64Url(parts[1])));
  const projectId = (envStr(env, "FIREBASE_PROJECT_ID") || firebase_applet_config_default.projectId || "aliveinternet-2be17").trim();
  const nowSec = Math.floor(Date.now() / 1e3);
  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported authentication token algorithm.");
  }
  if (payload.aud !== projectId) {
    throw new Error("Authentication token audience mismatch.");
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error("Authentication token issuer mismatch.");
  }
  if (!payload.sub || typeof payload.sub !== "string") {
    throw new Error("Authentication token missing user ID.");
  }
  if (!payload.exp || payload.exp <= nowSec) {
    throw new Error("Google authentication session expired. Please sign in again.");
  }
  if (payload.iat && payload.iat > nowSec + 300) {
    throw new Error("Authentication token timestamp invalid.");
  }
  const signInProvider = String(payload.firebase?.sign_in_provider || "").toLowerCase();
  const emailLower = String(payload.email || "").trim().toLowerCase();
  const isAdminPasswordLogin = signInProvider === "password" && ADMIN_EMAILS.has(emailLower);
  if (signInProvider !== "google.com" && !isAdminPasswordLogin) {
    throw new Error("Google sign-in is required to link or unlock a license key.");
  }
  let jwks = await fetchGooglePublicJwks();
  let jwk = jwks.find((k) => k.kid === header.kid);
  if (!jwk) {
    cachedGoogleJwks = null;
    jwks = await fetchGooglePublicJwks();
    jwk = jwks.find((k) => k.kid === header.kid);
    if (!jwk) {
      throw new Error("Google signing certificate not found.");
    }
  }
  return await verifyJwtSignatureWithJwk(parts, jwk, payload);
}
function getLicenseSupabaseConfig(env) {
  const url = (envStr(env, "LICENSE_SUPABASE_URL") || license_supabase_config_default.supabaseUrl || "").replace(/\/+$/, "");
  const anonKey = envStr(env, "LICENSE_SUPABASE_ANON_KEY") || license_supabase_config_default.publishableKey || "";
  const serviceRoleKey = envStr(env, "LICENSE_SUPABASE_SERVICE_ROLE_KEY");
  const edgeFunctionName = (envStr(env, "LICENSE_EDGE_FUNCTION_NAME") || license_supabase_config_default.edgeFunctionName || "rapid-endpoint").replace(/[^a-zA-Z0-9_-]/g, "");
  return {
    url,
    anonKey,
    serviceRoleKey,
    edgeFunctionName: edgeFunctionName || "rapid-endpoint",
    bearerKey: serviceRoleKey || anonKey
  };
}
async function supabaseRestFetch(supabaseUrl, serviceRoleKey, restPath, init = {}) {
  const base = supabaseUrl.replace(/\/+$/, "");
  const headers = new Headers(init.headers || {});
  headers.set("apikey", serviceRoleKey);
  headers.set("Authorization", `Bearer ${serviceRoleKey}`);
  if (!headers.has("Content-Type") && init.body) {
    headers.set("Content-Type", "application/json");
  }
  return fetch(`${base}${restPath}`, { ...init, headers });
}
function getUtcDayStartIso() {
  const now = /* @__PURE__ */ new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}
async function countTodayActivatedKeys(supabaseUrl, serviceRoleKey) {
  try {
    const dayStart = getUtcDayStartIso();
    const res = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?bound_at=gte.${encodeURIComponent(dayStart)}&select=id`,
      {
        method: "HEAD",
        headers: { Prefer: "count=exact" }
      }
    );
    const range = res.headers.get("content-range") || "";
    const slashIdx = range.indexOf("/");
    if (slashIdx !== -1) {
      const total = Number(range.slice(slashIdx + 1));
      if (Number.isFinite(total)) return total;
    }
  } catch {
  }
  return 0;
}
async function findKeyRecordDirect(supabaseUrl, serviceRoleKey, rawKey) {
  for (const col of KEY_COLUMNS) {
    const res = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?${encodeURIComponent(col)}=eq.${encodeURIComponent(rawKey)}&select=*&limit=1`,
      { method: "GET" }
    );
    if (res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length > 0) {
        return { row: rows[0], keyColumn: col };
      }
    }
  }
  return null;
}
function evaluateKeyRowForPrecheck(row) {
  const keyId = String(row.id ?? row.key ?? row.code ?? "");
  const status = String(row.status ?? "active").trim().toLowerCase();
  const revoked = Boolean(row.revoked) || Boolean(row.is_revoked) || row.is_active === false;
  const usedFlag = Boolean(row.used) || Boolean(row.is_used);
  const expiresAtRaw = row.expires_at ?? row.expired_at ?? null;
  const maxAct = Math.max(1, Number(row.max_activations ?? row.max_uses ?? 1) || 1);
  const actCount = Math.max(0, Number(row.activations_count ?? row.uses ?? 0) || 0);
  const boundUid = String(row.bound_user_id ?? "").trim();
  const boundEmail = String(row.bound_email ?? "").trim();
  if (revoked || ["revoked", "disabled", "inactive", "banned"].includes(status)) {
    return { valid: false, errorCode: "REVOKED_KEY", error: "This license key has been revoked." };
  }
  if (status === "expired" || expiresAtRaw && Date.parse(expiresAtRaw) <= Date.now()) {
    return { valid: false, errorCode: "EXPIRED_KEY", error: "This license key has expired." };
  }
  const alreadyAtLimit = usedFlag || status === "used" || actCount >= maxAct;
  if (alreadyAtLimit && !boundUid && !boundEmail) {
    return { valid: false, errorCode: "ALREADY_USED", error: "This license key has already been redeemed." };
  }
  return {
    valid: true,
    keyId,
    expiresAt: expiresAtRaw || null,
    tier: String(row.tier ?? row.plan ?? "standard"),
    alreadyBound: Boolean(boundUid || boundEmail)
  };
}
function rpcJson(status, data) {
  return {
    ok: status >= 200 && status < 300 && Boolean(data.valid),
    status,
    data,
    via: "supabase-rpc"
  };
}
async function executeDirectSupabaseRpc(env, supabaseUrl, serviceRoleKey, payload, meta) {
  const sessionSecret = (envStr(env, "LICENSE_SESSION_SECRET") || `luffi-edge-session-v1:${serviceRoleKey}`).trim();
  const action = String(payload.action || "precheck").trim().toLowerCase();
  const deviceId = String(payload.deviceId || meta.deviceId || "").trim().slice(0, 128);
  const userAgent = String(meta.userAgent || "").slice(0, 240);
  const ipHash = await sha256Hex(String(meta.forwardedFor || "unknown"));
  const now = Date.now();
  const effectiveDevice = deviceId || `dev_${ipHash.slice(0, 16)}`;
  if (action === "validate") {
    const rawToken = String(payload.sessionToken || "").trim();
    if (!rawToken) {
      return rpcJson(401, {
        valid: false,
        errorCode: "MISSING_SESSION",
        error: "Authorization session is required."
      });
    }
    const decoded = await verifyTokenWithPrefix(rawToken, "lfk1", sessionSecret);
    const unsafeDecoded = decoded || decodeTokenPayloadUnsafe(rawToken, "lfk1");
    if (!unsafeDecoded || !unsafeDecoded.keyId || !unsafeDecoded.exp || Date.now() > unsafeDecoded.exp) {
      return rpcJson(401, {
        valid: false,
        errorCode: "INVALID_SESSION",
        error: "Authorization session expired or invalid."
      });
    }
    if (deviceId && unsafeDecoded.deviceId && unsafeDecoded.deviceId !== deviceId) {
      return rpcJson(403, {
        valid: false,
        errorCode: "DEVICE_MISMATCH",
        error: "Authorization session is bound to a different device."
      });
    }
    const decodedEmailLower = String(unsafeDecoded.userEmail || "").trim().toLowerCase();
    if (decoded && decoded.keyId === "admin-unlimited" && ADMIN_EMAILS.has(decodedEmailLower)) {
      return rpcJson(200, {
        valid: true,
        keyId: "admin-unlimited",
        expiresAt: null,
        tier: "admin",
        boundEmail: decodedEmailLower
      });
    }
    const tokenHash = await sha256Hex(rawToken);
    const rpcRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      "/rest/v1/rpc/validate_luffi_license_session",
      {
        method: "POST",
        body: JSON.stringify({
          p_session_token_hash: tokenHash,
          p_device_id: deviceId || unsafeDecoded.deviceId || ""
        })
      }
    );
    if (rpcRes.ok) {
      const rpcData = await rpcRes.json();
      if (!rpcData?.valid) {
        return rpcJson(401, {
          valid: false,
          errorCode: String(rpcData?.error_code || "INVALID_SESSION"),
          error: String(rpcData?.error_message || "License key is no longer valid.")
        });
      }
      return rpcJson(200, {
        valid: true,
        keyId: rpcData.key_id || unsafeDecoded.keyId,
        expiresAt: rpcData.expires_at ?? null,
        tier: rpcData.tier ?? "standard",
        boundEmail: rpcData.bound_email || unsafeDecoded.userEmail || ""
      });
    }
    if (!decoded) {
      return rpcJson(401, {
        valid: false,
        errorCode: "INVALID_SESSION",
        error: "Authorization session expired or invalid."
      });
    }
    const keyRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?id=eq.${encodeURIComponent(decoded.keyId)}&select=*&limit=1`,
      { method: "GET" }
    );
    if (!keyRes.ok) {
      return rpcJson(401, {
        valid: false,
        errorCode: "VALIDATION_FAILED",
        error: "Unable to validate license key."
      });
    }
    const rows = await keyRes.json();
    if (!Array.isArray(rows) || rows.length === 0) {
      return rpcJson(401, {
        valid: false,
        errorCode: "INVALID_KEY",
        error: "License key no longer exists."
      });
    }
    const row = rows[0];
    const status = String(row.status ?? "active").trim().toLowerCase();
    const revoked = Boolean(row.revoked) || Boolean(row.is_revoked);
    const expiresAtRaw = row.expires_at ?? row.expired_at ?? null;
    if (revoked || ["revoked", "disabled", "inactive", "banned"].includes(status)) {
      return rpcJson(403, {
        valid: false,
        errorCode: "REVOKED_KEY",
        error: "This license key has been revoked."
      });
    }
    if (status === "expired" || expiresAtRaw && Date.parse(expiresAtRaw) <= Date.now()) {
      return rpcJson(403, {
        valid: false,
        errorCode: "EXPIRED_KEY",
        error: "This license key has expired."
      });
    }
    return rpcJson(200, {
      valid: true,
      keyId: decoded.keyId,
      expiresAt: expiresAtRaw || null,
      tier: String(row.tier ?? row.plan ?? "standard"),
      boundEmail: String(row.bound_email ?? decoded.userEmail ?? "")
    });
  }
  if (action === "precheck") {
    const rawKey = String(payload.licenseKey || payload.key || "").trim();
    if (!rawKey) {
      return rpcJson(400, {
        valid: false,
        errorCode: "MISSING_KEY",
        error: "Please enter your license key."
      });
    }
    if (rawKey.length > 256) {
      return rpcJson(400, {
        valid: false,
        errorCode: "INVALID_KEY",
        error: "Invalid license key format."
      });
    }
    const rpcRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      "/rest/v1/rpc/precheck_luffi_license_key",
      {
        method: "POST",
        body: JSON.stringify({ p_raw_key: rawKey })
      }
    );
    let keyId = "";
    let expiresAt = null;
    let tier = "standard";
    let alreadyBound = false;
    if (rpcRes.ok) {
      const rpcData = await rpcRes.json();
      if (!rpcData?.valid) {
        const errCode = String(rpcData?.error_code || "INVALID_KEY");
        return rpcJson(errCode === "DAILY_QUOTA_EXCEEDED" ? 429 : 403, {
          valid: false,
          errorCode: errCode,
          error: String(rpcData?.error_message || "Invalid license key.")
        });
      }
      keyId = String(rpcData.key_id || "");
      expiresAt = rpcData.expires_at ?? null;
      tier = String(rpcData.tier || "standard");
      alreadyBound = Boolean(rpcData.already_bound);
    } else {
      const found = await findKeyRecordDirect(supabaseUrl, serviceRoleKey, rawKey);
      if (!found) {
        return rpcJson(403, {
          valid: false,
          errorCode: "INVALID_KEY",
          error: "Invalid license key. Please check your key and try again."
        });
      }
      const checked = evaluateKeyRowForPrecheck(found.row);
      if (!checked.valid) {
        return rpcJson(403, {
          valid: false,
          errorCode: checked.errorCode,
          error: checked.error
        });
      }
      if (!checked.alreadyBound) {
        const activatedToday = await countTodayActivatedKeys(supabaseUrl, serviceRoleKey);
        if (activatedToday >= DAILY_KEY_QUOTA) {
          return rpcJson(429, {
            valid: false,
            errorCode: "DAILY_QUOTA_EXCEEDED",
            error: `Daily quota of ${DAILY_KEY_QUOTA} keys per day has been reached. Please try again tomorrow.`
          });
        }
      }
      keyId = checked.keyId;
      expiresAt = checked.expiresAt;
      tier = checked.tier;
      alreadyBound = checked.alreadyBound;
    }
    const keyHash = await sha256Hex(rawKey);
    const pendingToken = await signTokenWithPrefix(
      "lfp1",
      {
        kind: "pending_link",
        rawKey,
        keyId,
        keyHash,
        deviceId: effectiveDevice,
        iat: now,
        exp: now + PENDING_LINK_TTL_MS
      },
      sessionSecret
    );
    return rpcJson(200, {
      valid: true,
      requiresGoogleLink: true,
      pendingToken,
      keyId,
      expiresAt,
      tier,
      alreadyBound
    });
  }
  if (action === "bind_google" || action === "activate") {
    const firebaseIdToken = String(payload.firebaseIdToken || "").trim();
    if (!firebaseIdToken) {
      return rpcJson(400, {
        valid: false,
        errorCode: "GOOGLE_AUTH_REQUIRED",
        error: "Please sign in with Google to bind your license key."
      });
    }
    let googleUser;
    try {
      googleUser = await verifyFirebaseIdToken(env, firebaseIdToken);
    } catch (err) {
      return rpcJson(401, {
        valid: false,
        errorCode: "INVALID_GOOGLE_TOKEN",
        error: err instanceof Error ? err.message : "Unable to verify Google account."
      });
    }
    if (ADMIN_EMAILS.has(googleUser.email.trim().toLowerCase())) {
      const adminToken = await signTokenWithPrefix(
        "lfk1",
        {
          keyId: "admin-unlimited",
          keyHash: await sha256Hex("admin-unlimited"),
          userId: googleUser.uid,
          userEmail: googleUser.email,
          deviceId: effectiveDevice,
          iat: now,
          exp: now + SESSION_TTL_MS
        },
        sessionSecret
      );
      return rpcJson(200, {
        valid: true,
        sessionToken: adminToken,
        keyId: "admin-unlimited",
        expiresAt: null,
        tier: "admin",
        boundEmail: googleUser.email
      });
    }
    let rawKey = String(payload.licenseKey || payload.key || "").trim();
    const pendingToken = String(payload.pendingToken || "").trim();
    if (pendingToken) {
      const decodedPending = await verifyTokenWithPrefix(
        pendingToken,
        "lfp1",
        sessionSecret
      );
      if (!decodedPending || decodedPending.kind !== "pending_link" || !decodedPending.rawKey) {
        return rpcJson(401, {
          valid: false,
          errorCode: "PENDING_EXPIRED",
          error: "Key verification timed out. Please enter your license key again."
        });
      }
      rawKey = decodedPending.rawKey;
    }
    if (!rawKey) {
      return rpcJson(400, {
        valid: false,
        errorCode: "MISSING_KEY",
        error: "Please enter your license key."
      });
    }
    const keyHash = await sha256Hex(rawKey);
    const draftPayload = {
      keyId: keyHash.slice(0, 24),
      keyHash,
      userId: googleUser.uid,
      userEmail: googleUser.email,
      deviceId: effectiveDevice,
      iat: now,
      exp: now + SESSION_TTL_MS
    };
    const preliminaryToken = await signTokenWithPrefix("lfk1", draftPayload, sessionSecret);
    const preliminaryHash = await sha256Hex(preliminaryToken);
    const rpcRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      "/rest/v1/rpc/bind_and_activate_luffi_key",
      {
        method: "POST",
        body: JSON.stringify({
          p_raw_key: rawKey,
          p_key_hash: keyHash,
          p_user_id: googleUser.uid,
          p_user_email: googleUser.email,
          p_device_id: effectiveDevice,
          p_session_token_hash: preliminaryHash,
          p_user_agent: userAgent,
          p_ip_hash: ipHash
        })
      }
    );
    if (rpcRes.ok) {
      const rpcData = await rpcRes.json();
      if (!rpcData?.valid) {
        const errCode = String(rpcData?.error_code || "INVALID_KEY");
        return rpcJson(errCode === "DAILY_QUOTA_EXCEEDED" ? 429 : 403, {
          valid: false,
          errorCode: errCode,
          error: String(rpcData?.error_message || "Unable to bind license key.")
        });
      }
      const finalKeyId = String(rpcData.key_id || draftPayload.keyId);
      const expiresAtStr = rpcData.expires_at ?? null;
      const keyExpMs2 = expiresAtStr ? Date.parse(expiresAtStr) : 0;
      const effectiveExp2 = keyExpMs2 && !Number.isNaN(keyExpMs2) ? Math.min(now + SESSION_TTL_MS, keyExpMs2) : now + SESSION_TTL_MS;
      let finalToken2 = preliminaryToken;
      if (finalKeyId !== draftPayload.keyId || effectiveExp2 !== draftPayload.exp) {
        finalToken2 = await signTokenWithPrefix(
          "lfk1",
          {
            ...draftPayload,
            keyId: finalKeyId,
            exp: effectiveExp2
          },
          sessionSecret
        );
        const finalHash = await sha256Hex(finalToken2);
        await supabaseRestFetch(
          supabaseUrl,
          serviceRoleKey,
          `/rest/v1/key_activations?session_token_hash=eq.${encodeURIComponent(preliminaryHash)}`,
          {
            method: "PATCH",
            body: JSON.stringify({ session_token_hash: finalHash })
          }
        ).catch(() => {
        });
      }
      return rpcJson(200, {
        valid: true,
        sessionToken: finalToken2,
        keyId: finalKeyId,
        expiresAt: expiresAtStr,
        tier: String(rpcData.tier || "standard"),
        boundEmail: googleUser.email
      });
    }
    const found = await findKeyRecordDirect(supabaseUrl, serviceRoleKey, rawKey);
    if (!found) {
      return rpcJson(403, {
        valid: false,
        errorCode: "INVALID_KEY",
        error: "Invalid license key."
      });
    }
    const row = found.row;
    const pre = evaluateKeyRowForPrecheck(row);
    if (!pre.valid) {
      return rpcJson(403, { valid: false, errorCode: pre.errorCode, error: pre.error });
    }
    const existingBoundUid = String(row.bound_user_id ?? "").trim();
    const existingBoundEmail = String(row.bound_email ?? "").trim().toLowerCase();
    if (existingBoundUid && existingBoundUid !== googleUser.uid || existingBoundEmail && existingBoundEmail !== googleUser.email) {
      return rpcJson(403, {
        valid: false,
        errorCode: "KEY_BOUND_TO_OTHER_ACCOUNT",
        error: "This license key is already bound to another Google account."
      });
    }
    if (!existingBoundUid && !existingBoundEmail) {
      const activatedToday = await countTodayActivatedKeys(supabaseUrl, serviceRoleKey);
      if (activatedToday >= DAILY_KEY_QUOTA) {
        return rpcJson(429, {
          valid: false,
          errorCode: "DAILY_QUOTA_EXCEEDED",
          error: `Daily quota of ${DAILY_KEY_QUOTA} keys per day has been reached. Please try again tomorrow.`
        });
      }
      const maxAct = Math.max(1, Number(row.max_activations ?? row.max_uses ?? 1) || 1);
      const curCount = Math.max(0, Number(row.activations_count ?? row.uses ?? 0) || 0);
      const patchBody = {
        bound_user_id: googleUser.uid,
        bound_email: googleUser.email,
        bound_at: (/* @__PURE__ */ new Date()).toISOString()
      };
      const filters = [
        `${encodeURIComponent(found.keyColumn)}=eq.${encodeURIComponent(rawKey)}`,
        "bound_user_id=is.null"
      ];
      if (Object.prototype.hasOwnProperty.call(row, "activations_count")) {
        patchBody.activations_count = curCount + 1;
        filters.push(`activations_count=eq.${curCount}`);
      }
      if (Object.prototype.hasOwnProperty.call(row, "status") && curCount + 1 >= maxAct) {
        patchBody.status = "used";
      }
      const patchRes = await supabaseRestFetch(
        supabaseUrl,
        serviceRoleKey,
        `/rest/v1/keys?${filters.join("&")}`,
        {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify(patchBody)
        }
      );
      if (patchRes.ok) {
        const updated = await patchRes.json();
        if (!Array.isArray(updated) || updated.length === 0) {
          return rpcJson(409, {
            valid: false,
            errorCode: "ALREADY_USED",
            error: "This license key was already bound to another account."
          });
        }
      }
    }
    const keyExpMs = pre.expiresAt ? Date.parse(pre.expiresAt) : 0;
    const effectiveExp = keyExpMs && !Number.isNaN(keyExpMs) ? Math.min(now + SESSION_TTL_MS, keyExpMs) : now + SESSION_TTL_MS;
    const finalToken = await signTokenWithPrefix(
      "lfk1",
      {
        keyId: pre.keyId,
        keyHash,
        userId: googleUser.uid,
        userEmail: googleUser.email,
        deviceId: effectiveDevice,
        iat: now,
        exp: effectiveExp
      },
      sessionSecret
    );
    return rpcJson(200, {
      valid: true,
      sessionToken: finalToken,
      keyId: pre.keyId,
      expiresAt: pre.expiresAt,
      tier: pre.tier,
      boundEmail: googleUser.email
    });
  }
  if (action === "google_login") {
    const firebaseIdToken = String(payload.firebaseIdToken || "").trim();
    if (!firebaseIdToken) {
      return rpcJson(400, {
        valid: false,
        errorCode: "GOOGLE_AUTH_REQUIRED",
        error: "Google sign-in is required."
      });
    }
    let googleUser;
    try {
      googleUser = await verifyFirebaseIdToken(env, firebaseIdToken);
    } catch (err) {
      return rpcJson(401, {
        valid: false,
        errorCode: "INVALID_GOOGLE_TOKEN",
        error: err instanceof Error ? err.message : "Unable to verify Google account."
      });
    }
    const emailLower = googleUser.email.trim().toLowerCase();
    if (ADMIN_EMAILS.has(emailLower)) {
      const adminToken = await signTokenWithPrefix(
        "lfk1",
        {
          keyId: "admin-unlimited",
          keyHash: await sha256Hex("admin-unlimited"),
          userId: googleUser.uid,
          userEmail: googleUser.email,
          deviceId: effectiveDevice,
          iat: now,
          exp: now + SESSION_TTL_MS
        },
        sessionSecret
      );
      return rpcJson(200, {
        valid: true,
        sessionToken: adminToken,
        keyId: "admin-unlimited",
        expiresAt: null,
        tier: "admin",
        boundEmail: googleUser.email
      });
    }
    const placeholderPayload = {
      keyId: "pending",
      keyHash: "pending",
      userId: googleUser.uid,
      userEmail: googleUser.email,
      deviceId: effectiveDevice,
      iat: now,
      exp: now + SESSION_TTL_MS
    };
    const preliminaryToken = await signTokenWithPrefix("lfk1", placeholderPayload, sessionSecret);
    const preliminaryHash = await sha256Hex(preliminaryToken);
    const rpcRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      "/rest/v1/rpc/lookup_luffi_license_by_account",
      {
        method: "POST",
        body: JSON.stringify({
          p_user_id: googleUser.uid,
          p_user_email: googleUser.email,
          p_device_id: effectiveDevice,
          p_session_token_hash: preliminaryHash,
          p_user_agent: userAgent,
          p_ip_hash: ipHash
        })
      }
    );
    if (rpcRes.ok) {
      const rpcData = await rpcRes.json();
      if (!rpcData?.valid) {
        const code = String(rpcData?.error_code || "NO_BOUND_KEY");
        return rpcJson(code === "NO_BOUND_KEY" ? 404 : 403, {
          valid: false,
          errorCode: code,
          error: String(
            rpcData?.error_message || `No license key is linked to ${googleUser.email} yet. Enter your license key to activate.`
          ),
          googleEmail: googleUser.email
        });
      }
      const finalKeyId = String(rpcData.key_id || "");
      const expiresAtStr2 = rpcData.expires_at ?? null;
      const keyExpMs2 = expiresAtStr2 ? Date.parse(expiresAtStr2) : 0;
      const effectiveExp2 = keyExpMs2 && !Number.isNaN(keyExpMs2) ? Math.min(now + SESSION_TTL_MS, keyExpMs2) : now + SESSION_TTL_MS;
      const finalToken2 = await signTokenWithPrefix(
        "lfk1",
        {
          keyId: finalKeyId,
          keyHash: await sha256Hex(finalKeyId),
          userId: googleUser.uid,
          userEmail: googleUser.email,
          deviceId: effectiveDevice,
          iat: now,
          exp: effectiveExp2
        },
        sessionSecret
      );
      const finalHash = await sha256Hex(finalToken2);
      await supabaseRestFetch(
        supabaseUrl,
        serviceRoleKey,
        `/rest/v1/key_activations?session_token_hash=eq.${encodeURIComponent(preliminaryHash)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ session_token_hash: finalHash })
        }
      ).catch(() => {
      });
      return rpcJson(200, {
        valid: true,
        sessionToken: finalToken2,
        keyId: finalKeyId,
        expiresAt: expiresAtStr2,
        tier: String(rpcData.tier || "standard"),
        boundEmail: googleUser.email
      });
    }
    const listRes = await supabaseRestFetch(
      supabaseUrl,
      serviceRoleKey,
      `/rest/v1/keys?or=(bound_user_id.eq.${encodeURIComponent(googleUser.uid)},bound_email.eq.${encodeURIComponent(googleUser.email)})&select=*&limit=10`,
      { method: "GET" }
    );
    if (!listRes.ok) {
      return rpcJson(404, {
        valid: false,
        errorCode: "NO_BOUND_KEY",
        error: `No license key is linked to ${googleUser.email} yet. Enter your license key to activate.`,
        googleEmail: googleUser.email
      });
    }
    const candidates = await listRes.json();
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return rpcJson(404, {
        valid: false,
        errorCode: "NO_BOUND_KEY",
        error: `No license key is linked to ${googleUser.email} yet. Enter your license key to activate.`,
        googleEmail: googleUser.email
      });
    }
    const activeMatch = candidates.find((row) => {
      const s = String(row.status ?? "active").toLowerCase();
      const rev = Boolean(row.revoked) || Boolean(row.is_revoked);
      const exp = row.expires_at ?? row.expired_at ?? null;
      return !rev && !["revoked", "disabled", "inactive", "banned", "expired"].includes(s) && (!exp || Date.parse(exp) > Date.now());
    });
    if (!activeMatch) {
      return rpcJson(403, {
        valid: false,
        errorCode: "REVOKED_KEY",
        error: "The license key linked to this Google account has expired or been revoked.",
        googleEmail: googleUser.email
      });
    }
    const keyId = String(activeMatch.id ?? activeMatch.key ?? "");
    const expiresAtStr = activeMatch.expires_at ?? activeMatch.expired_at ?? null;
    const keyExpMs = expiresAtStr ? Date.parse(expiresAtStr) : 0;
    const effectiveExp = keyExpMs && !Number.isNaN(keyExpMs) ? Math.min(now + SESSION_TTL_MS, keyExpMs) : now + SESSION_TTL_MS;
    const finalToken = await signTokenWithPrefix(
      "lfk1",
      {
        keyId,
        keyHash: await sha256Hex(keyId),
        userId: googleUser.uid,
        userEmail: googleUser.email,
        deviceId: effectiveDevice,
        iat: now,
        exp: effectiveExp
      },
      sessionSecret
    );
    return rpcJson(200, {
      valid: true,
      sessionToken: finalToken,
      keyId,
      expiresAt: expiresAtStr,
      tier: String(activeMatch.tier ?? activeMatch.plan ?? "standard"),
      boundEmail: googleUser.email
    });
  }
  return rpcJson(400, {
    valid: false,
    errorCode: "UNKNOWN_ACTION",
    error: "Unsupported license verification action."
  });
}
async function callSupabaseEdgeFallback(cfg, payload, meta) {
  if (!cfg.url || !cfg.bearerKey) {
    return {
      ok: false,
      status: 503,
      data: {
        valid: false,
        errorCode: "LICENSE_NOT_CONFIGURED",
        error: "License verification is not configured on this server."
      },
      via: "supabase-edge-fallback"
    };
  }
  const endpoint = `${cfg.url}/functions/v1/${cfg.edgeFunctionName}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12e3);
  try {
    const headers = {
      "Content-Type": "application/json",
      apikey: cfg.bearerKey,
      "x-luffi-device-id": meta.deviceId || "",
      "x-forwarded-for": meta.forwardedFor || "",
      "user-agent": meta.userAgent || ""
    };
    const firebaseJwt = typeof payload.firebaseIdToken === "string" && isJwtFormat(payload.firebaseIdToken) ? payload.firebaseIdToken.trim() : "";
    if (firebaseJwt) {
      headers.Authorization = `Bearer ${firebaseJwt}`;
    } else if (isJwtFormat(cfg.bearerKey)) {
      headers.Authorization = `Bearer ${cfg.bearerKey}`;
    }
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timer);
    const data = await res.json().catch(() => ({}));
    const isMissingFunction404 = data.code === "NOT_FOUND" || res.status === 404 && !data.errorCode && typeof data.valid !== "boolean";
    if (isMissingFunction404) {
      return {
        ok: false,
        status: 502,
        data: {
          valid: false,
          errorCode: "EDGE_FUNCTION_NOT_DEPLOYED",
          error: `License Edge Function "${cfg.edgeFunctionName}" is not deployed yet on Supabase.`
        },
        via: "supabase-edge-fallback"
      };
    }
    return {
      ok: res.ok && Boolean(data.valid),
      status: res.status,
      data,
      via: "supabase-edge-fallback"
    };
  } catch {
    clearTimeout(timer);
    return {
      ok: false,
      status: 502,
      data: {
        valid: false,
        errorCode: "EDGE_FUNCTION_UNREACHABLE",
        error: "Unable to reach license verification service. Please try again."
      },
      via: "supabase-edge-fallback"
    };
  }
}
async function callSupabaseLicenseRpc(env, payload, meta = {}) {
  const cfg = getLicenseSupabaseConfig(env);
  if (cfg.url && cfg.serviceRoleKey) {
    return executeDirectSupabaseRpc(env, cfg.url, cfg.serviceRoleKey, payload, meta);
  }
  return callSupabaseEdgeFallback(cfg, payload, meta);
}

// functions/api/[[path]].ts
var BROWSER_UA4 = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var ADMIN_EMAILS2 = /* @__PURE__ */ new Set(["sapnalalwani0000@gmail.com", "tanishqlalwani202@gmail.com"]);
var PLAYBACK_COOKIE_NAME = "ait_ps";
var LICENSE_COOKIE_NAME = "luffi_lic";
var PAUSE_EXPIRY_MS = 30 * 60 * 1e3;
var HARD_SESSION_MAX_MS = 12 * 60 * 60 * 1e3;
var LICENSE_SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1e3;
var VALIDATED_CACHE_TTL_MS = 15 * 60 * 1e3;
var SESSION_REVALIDATE_TTL_MS = 5 * 60 * 1e3;
var revokedSessionIds = /* @__PURE__ */ new Set();
var verifiedSessionCache = /* @__PURE__ */ new Map();
var cachedGoogleJwks2 = null;
var streamKeyCache = /* @__PURE__ */ new Map();
var licenseKeyCache = /* @__PURE__ */ new Map();
var textEncoder2 = new TextEncoder();
var textDecoder2 = new TextDecoder();
function envStr2(env, key) {
  const val = env[key];
  return typeof val === "string" ? val.trim() : "";
}
function isAdminEmailServer(email) {
  const clean = String(email || "").trim().toLowerCase();
  return Boolean(clean && ADMIN_EMAILS2.has(clean));
}
function jsonResponse(body, status = 200, extraHeaders = {}, setCookies = []) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders
  });
  for (const cookie of setCookies) {
    if (cookie) headers.append("Set-Cookie", cookie);
  }
  return new Response(JSON.stringify(body), { status, headers });
}
function bytesToBase64Url(bytes) {
  let bin = "";
  const chunkSize = 32768;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    bin += String.fromCharCode(...sub);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function base64UrlToBytes2(b64u) {
  const norm = b64u.replace(/-/g, "+").replace(/_/g, "/");
  const padded = norm + "=".repeat((4 - norm.length % 4) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}
function randomBase64Url(byteLength) {
  const buf = new Uint8Array(new ArrayBuffer(byteLength));
  crypto.getRandomValues(buf);
  return bytesToBase64Url(buf);
}
async function sha256Hex2(input) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder2.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}
async function computeUaHash(ua) {
  return (await sha256Hex2(ua.trim().toLowerCase())).slice(0, 24);
}
async function importAesGcmKeyFromMaterial(material) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder2.encode(material));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
function getStreamAesKey(env) {
  const secret = envStr2(env, "STREAM_SIGNING_SECRET");
  const fallback = `ait-serverless-stream-key-2026:${envStr2(env, "FIREBASE_API_KEY") || firebase_applet_config_default.apiKey || "ufmkryifvrcxxggpeogm"}`;
  const material = secret || envStr2(env, "SUPABASE_SERVICE_ROLE_KEY") || fallback;
  let cached = streamKeyCache.get(material);
  if (!cached) {
    cached = importAesGcmKeyFromMaterial(material);
    streamKeyCache.set(material, cached);
  }
  return cached;
}
function getLicenseAesKey(env) {
  const explicit = envStr2(env, "LICENSE_SESSION_SECRET");
  const serviceRole = envStr2(env, "LICENSE_SUPABASE_SERVICE_ROLE_KEY");
  const anon = envStr2(env, "LICENSE_SUPABASE_ANON_KEY") || license_supabase_config_default.publishableKey || "";
  const material = explicit ? explicit : serviceRole ? `luffi-license-cookie-v1:${serviceRole}` : `luffi-license-serverless-v1:${anon || "luffi"}`;
  let cached = licenseKeyCache.get(material);
  if (!cached) {
    cached = importAesGcmKeyFromMaterial(material);
    licenseKeyCache.set(material, cached);
  }
  return cached;
}
async function sealAesToken(keyPromise, prefix, payload) {
  const key = await keyPromise;
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const plaintext = textEncoder2.encode(JSON.stringify(payload));
  const encryptedBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  const combined = new Uint8Array(encryptedBuf);
  const ct = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  return `${prefix}.${bytesToBase64Url(iv)}.${bytesToBase64Url(tag)}.${bytesToBase64Url(ct)}`;
}
async function unsealAesToken(keyPromise, expectedPrefix, token) {
  try {
    if (!token) return null;
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== expectedPrefix) return null;
    const iv = base64UrlToBytes2(parts[1]);
    const tag = base64UrlToBytes2(parts[2]);
    const ct = base64UrlToBytes2(parts[3]);
    if (iv.length !== 12 || tag.length !== 16) return null;
    const ctAndTag = new Uint8Array(new ArrayBuffer(ct.length + tag.length));
    ctAndTag.set(ct, 0);
    ctAndTag.set(tag, ct.length);
    const key = await keyPromise;
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ctAndTag);
    return JSON.parse(textDecoder2.decode(plainBuf));
  } catch {
    return null;
  }
}
function parseCookies(request) {
  const raw = request.headers.get("cookie") || "";
  const out = {};
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}
function isHttpsRequest(request) {
  const url = new URL(request.url);
  if (url.protocol === "https:") return true;
  const xfProto = (request.headers.get("x-forwarded-proto") || "").toLowerCase();
  return xfProto.includes("https");
}
function formatCookie(request, name, cookiePath, value, maxAgeSeconds) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${cookiePath}`,
    "HttpOnly",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`
  ];
  if (isHttpsRequest(request)) {
    const secFetchDest = (request.headers.get("sec-fetch-dest") || "").toLowerCase();
    if (secFetchDest === "iframe") {
      parts.push("Secure", "SameSite=None", "Partitioned");
    } else {
      parts.push("Secure", "SameSite=Lax");
    }
  } else {
    parts.push("SameSite=Lax");
  }
  return parts.join("; ");
}
function isAllowedPlaybackOrigin(origin, reqHost) {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === reqHost || host === "luffi.tech" || host.endsWith(".luffi.tech") || host === "localhost" || host === "127.0.0.1" || host.endsWith(".pages.dev") || host.endsWith(".workers.dev") || host.endsWith(".run.app");
  } catch {
    return false;
  }
}
function isAllowedSameOriginPost(request) {
  const reqHost = new URL(request.url).host.toLowerCase();
  const origin = (request.headers.get("origin") || "").trim();
  if (origin && isAllowedPlaybackOrigin(origin, reqHost)) {
    return true;
  }
  const referer = (request.headers.get("referer") || "").trim();
  if (referer && isAllowedPlaybackOrigin(referer, reqHost)) {
    return true;
  }
  const secFetchSite = (request.headers.get("sec-fetch-site") || "").toLowerCase();
  if (secFetchSite === "cross-site") return false;
  return true;
}
var BLOCKED_DOWNLOADER_UA_RE = /\b(curl|wget|yt-dlp|youtube-dl|aria2|idm|fdm|python-requests|python-urllib|aiohttp|httpx|scrapy|httpie|go-http-client|libwww-perl|axel|jdownloader|streamlink|ffmpeg|vlc|mpv)\b/i;
function isBlockedExtractionRequest(request, opts) {
  const ua = (request.headers.get("user-agent") || "").trim();
  if (!ua || BLOCKED_DOWNLOADER_UA_RE.test(ua)) return true;
  const origin = (request.headers.get("origin") || request.headers.get("referer") || "").trim();
  const reqHost = new URL(request.url).hostname.toLowerCase();
  const isAllowedCaller = isAllowedPlaybackOrigin(origin, reqHost);
  const secFetchSite = (request.headers.get("sec-fetch-site") || "").toLowerCase();
  if (secFetchSite === "cross-site" && !isAllowedCaller) return true;
  const secFetchDest = (request.headers.get("sec-fetch-dest") || "").toLowerCase();
  if (secFetchDest === "document") return true;
  const secFetchMode = (request.headers.get("sec-fetch-mode") || "").toLowerCase();
  if (secFetchMode === "navigate" && !(opts?.allowIframeDest && secFetchDest === "iframe")) {
    return true;
  }
  return false;
}
function applyStreamSecurityHeaders(headers) {
  headers.set("Content-Disposition", "inline");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Robots-Tag", "noindex, noarchive, nosnippet");
  headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  headers.set("Pragma", "no-cache");
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  headers.set("Access-Control-Allow-Origin", "*");
}
function isBlockedHost2(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host === "0.0.0.0" || host === "::1" || host === "metadata.google.internal" || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (a === 127 || a === 10 || a === 0 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168) {
      return true;
    }
  }
  if (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
    return true;
  }
  return false;
}
function validatePublicUrl2(rawUrl, requireHttps = false) {
  const parsed = new URL(rawUrl.trim());
  if (requireHttps && parsed.protocol !== "https:") {
    throw new Error("Only HTTPS endpoints are permitted.");
  }
  if (!requireHttps && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS protocols are permitted.");
  }
  if (isBlockedHost2(parsed.hostname)) {
    throw new Error("Target host is restricted for security reasons.");
  }
  return parsed;
}
function unwrapWrapperPlayerUrl(rawUrl, depth = 0) {
  const trimmed = rawUrl.trim();
  if (!trimmed || depth >= 2) return trimmed;
  try {
    const parsed = validatePublicUrl2(trimmed, false);
    const candidateKeys = ["u", "url", "file", "src", "link", "video"];
    for (const key of candidateKeys) {
      const val = parsed.searchParams.get(key)?.trim();
      if (!val) continue;
      let candidate = "";
      if (/^https?:\/\//i.test(val)) {
        candidate = val;
      } else if (/^https?%3A%2F%2F/i.test(val)) {
        try {
          candidate = decodeURIComponent(val);
        } catch {
          candidate = "";
        }
      } else if (/^[A-Za-z0-9+/_-]{16,}={0,2}$/.test(val)) {
        try {
          const decoded = textDecoder2.decode(base64UrlToBytes2(val)).trim();
          if (/^https?:\/\//i.test(decoded)) {
            candidate = decoded;
          } else if (/^https?%3A%2F%2F/i.test(decoded)) {
            candidate = decodeURIComponent(decoded);
          }
        } catch {
          candidate = "";
        }
      }
      if (candidate) {
        try {
          const safeInner = validatePublicUrl2(candidate, false).toString();
          return unwrapWrapperPlayerUrl(safeInner, depth + 1);
        } catch {
        }
      }
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}
function resolveUpstreamReferer(fallbackRef) {
  if (fallbackRef) {
    try {
      const u = new URL(fallbackRef);
      if (u.protocol === "http:" || u.protocol === "https:") {
        return `${u.origin}/`;
      }
    } catch {
    }
  }
  return "";
}
function buildUpstreamHeaders(targetUrl, fallbackRef, extra) {
  const isPresignedS3 = /X-Amz-|r2\.cloudflarestorage\.com|amazonaws\.com/i.test(targetUrl);
  if (isPresignedS3 && !extra?.range) {
    return {};
  }
  const hdrs = {
    "User-Agent": BROWSER_UA4,
    Accept: "*/*",
    ...extra?.customHeaders || {}
  };
  if (!extra?.skipReferer && !hdrs.Referer) {
    const ref = extra?.referer || resolveUpstreamReferer(fallbackRef);
    if (ref) {
      hdrs.Referer = ref;
      try {
        if (!hdrs.Origin) hdrs.Origin = new URL(ref).origin;
      } catch {
      }
    }
  }
  if (extra?.range) {
    hdrs.Range = extra.range;
  }
  return hdrs;
}
async function safeFetchWithRedirects2(initialUrl, options, maxRedirects = 5) {
  let currentUrl = validatePublicUrl2(initialUrl, false).toString();
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetch(currentUrl, {
      method: options.method || "GET",
      headers: options.headers,
      redirect: "manual",
      signal: options.signal
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return { response: res, finalUrl: currentUrl };
      await res.body?.cancel().catch(() => {
      });
      const resolved = new URL(location, currentUrl).toString();
      currentUrl = validatePublicUrl2(resolved, false).toString();
      continue;
    }
    return { response: res, finalUrl: currentUrl };
  }
  throw new Error("Too many redirects from external media source.");
}
async function fetchGoogleJwks() {
  if (cachedGoogleJwks2 && Date.now() < cachedGoogleJwks2.expiresAt) {
    return cachedGoogleJwks2.keys;
  }
  const res = await fetch(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
  );
  if (!res.ok) throw new Error("Failed to fetch Google signing certificates.");
  const cc = res.headers.get("cache-control") || "";
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Math.min(3600, Number(maxAgeMatch[1])) * 1e3 : 3e5;
  const json = await res.json();
  const keys = Array.isArray(json.keys) ? json.keys : [];
  cachedGoogleJwks2 = { keys, expiresAt: Date.now() + ttlMs };
  return keys;
}
async function verifyFirebaseIdTokenEdge(env, idToken) {
  try {
    const parts = idToken.trim().split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(textDecoder2.decode(base64UrlToBytes2(parts[0])));
    const payload = JSON.parse(textDecoder2.decode(base64UrlToBytes2(parts[1])));
    const projectId = envStr2(env, "FIREBASE_PROJECT_ID") || firebase_applet_config_default.projectId || "aliveinternet-2be17";
    const nowSec = Math.floor(Date.now() / 1e3);
    if (header.alg !== "RS256" || !header.kid) return null;
    if (payload.aud !== projectId) return null;
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
    if (!payload.sub || typeof payload.sub !== "string") return null;
    if (!payload.exp || payload.exp <= nowSec) return null;
    if (payload.iat && payload.iat > nowSec + 300) return null;
    let jwks = await fetchGoogleJwks();
    let jwk = jwks.find((k) => k.kid === header.kid);
    if (!jwk) {
      cachedGoogleJwks2 = null;
      jwks = await fetchGoogleJwks();
      jwk = jwks.find((k) => k.kid === header.kid);
      if (!jwk) return null;
    }
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const sigBytes = base64UrlToBytes2(parts[2]);
    const dataBytes = textEncoder2.encode(`${parts[0]}.${parts[1]}`);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sigBytes, dataBytes);
    if (!ok) return null;
    const email = String(payload.email || "").trim().toLowerCase();
    const signInProvider = String(payload.firebase?.sign_in_provider || "").toLowerCase();
    const emailVerified = Boolean(payload.email_verified);
    const isAdmin = isAdminEmailServer(email);
    if (!email) return null;
    if (signInProvider !== "google.com" && !(signInProvider === "password" && isAdmin)) {
      return null;
    }
    if (!emailVerified && !isAdmin) {
      return null;
    }
    return {
      uid: payload.sub,
      email,
      emailVerified,
      signInProvider,
      isAdmin: Boolean(isAdmin && (emailVerified || signInProvider === "password"))
    };
  } catch {
    return null;
  }
}
function maskLicenseKey(rawKey) {
  const clean = rawKey.trim();
  if (clean.length <= 6) return "\u2022\u2022\u2022\u2022";
  return `${clean.slice(0, 4)}\u2022\u2022\u2022\u2022${clean.slice(-4)}`;
}
async function invokeEdgeVerifyLicense(env, payload, deviceId, userAgent, forwardedFor) {
  return callSupabaseLicenseRpc(env, payload, {
    deviceId,
    userAgent,
    forwardedFor
  });
}
function getDefaultEdgeCache() {
  try {
    const g = globalThis;
    return g.caches?.default || null;
  } catch {
    return null;
  }
}
async function readEdgeLicenseCache(cacheKey) {
  const mem = verifiedSessionCache.get(cacheKey);
  if (mem) return mem;
  const cfCache = getDefaultEdgeCache();
  if (!cfCache) return null;
  try {
    const hit = await cfCache.match(`https://luffi-cache.internal/lic/${cacheKey}`);
    if (!hit) return null;
    const parsed = await hit.json();
    if (parsed && typeof parsed.verifiedAt === "number") {
      verifiedSessionCache.set(cacheKey, parsed);
      return parsed;
    }
  } catch {
  }
  return null;
}
async function writeEdgeLicenseCache(cacheKey, entry) {
  verifiedSessionCache.set(cacheKey, entry);
  if (verifiedSessionCache.size > 2e3) {
    const oldest = verifiedSessionCache.keys().next().value;
    if (oldest) verifiedSessionCache.delete(oldest);
  }
  const cfCache = getDefaultEdgeCache();
  if (!cfCache) return;
  try {
    await cfCache.put(
      `https://luffi-cache.internal/lic/${cacheKey}`,
      new Response(JSON.stringify(entry), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${Math.floor(VALIDATED_CACHE_TTL_MS / 1e3)}`
        }
      })
    );
  } catch {
  }
}
async function deleteEdgeLicenseCache(cacheKey) {
  verifiedSessionCache.delete(cacheKey);
  const cfCache = getDefaultEdgeCache();
  if (!cfCache) return;
  try {
    await cfCache.delete(`https://luffi-cache.internal/lic/${cacheKey}`);
  } catch {
  }
}
async function resolveDeviceId(request, bodyDeviceId) {
  const raw = typeof bodyDeviceId === "string" && bodyDeviceId.trim() ? bodyDeviceId.trim().slice(0, 128) : (request.headers.get("x-luffi-device-id") || "").trim().slice(0, 128);
  if (raw) return raw;
  const ua = request.headers.get("user-agent") || "";
  const ip = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "";
  return (await sha256Hex2(`${ua}:${ip}`)).slice(0, 24);
}
async function verifyLicenseRequest(request, env, forceLiveCheck) {
  const cookies = parseCookies(request);
  const rawCookie = cookies[LICENSE_COOKIE_NAME] || "";
  const licKey = getLicenseAesKey(env);
  const sealed = await unsealAesToken(licKey, "lc1", rawCookie);
  if (sealed && sealed.exp && Date.now() <= sealed.exp) {
    const now = Date.now();
    if (sealed.expiresAt && Date.parse(sealed.expiresAt) <= now) {
      return {
        authorized: false,
        errorCode: "EXPIRED_KEY",
        error: "Your license key has expired."
      };
    }
    if ((sealed.edgeToken === "admin-bypass" || sealed.keyId === "admin-unlimited") && isAdminEmailServer(sealed.boundEmail)) {
      return {
        authorized: true,
        keyId: "admin-unlimited",
        keyHint: sealed.keyHint || "Admin",
        boundEmail: sealed.boundEmail,
        tier: "admin",
        expiresAt: null
      };
    }
    const freshWindowMs = forceLiveCheck ? SESSION_REVALIDATE_TTL_MS : VALIDATED_CACHE_TTL_MS;
    const cookieVerifiedAt = sealed.lastVerifiedAt ?? sealed.iat ?? 0;
    if (forceLiveCheck !== "strict" && cookieVerifiedAt && now - cookieVerifiedAt < freshWindowMs) {
      return {
        authorized: true,
        keyId: sealed.keyId,
        keyHint: sealed.keyHint,
        boundEmail: sealed.boundEmail,
        tier: sealed.tier,
        expiresAt: sealed.expiresAt
      };
    }
    const cacheKey = await sha256Hex2(sealed.edgeToken);
    const cached = forceLiveCheck === "strict" ? null : await readEdgeLicenseCache(cacheKey);
    if (cached && now - cached.verifiedAt < freshWindowMs) {
      if (!cached.valid) {
        return {
          authorized: false,
          errorCode: "REVOKED_KEY",
          error: "This license key is no longer active."
        };
      }
      let upgradeCookie;
      if (now - cookieVerifiedAt >= 6e4) {
        const refreshedMaxAge2 = Math.max(60, Math.floor((sealed.exp - now) / 1e3));
        const refreshedCookie2 = await sealAesToken(licKey, "lc1", {
          ...sealed,
          expiresAt: cached.expiresAt,
          tier: cached.tier,
          keyId: cached.keyId,
          boundEmail: cached.boundEmail || sealed.boundEmail,
          lastVerifiedAt: cached.verifiedAt
        });
        upgradeCookie = formatCookie(request, LICENSE_COOKIE_NAME, "/", refreshedCookie2, refreshedMaxAge2);
      }
      return {
        authorized: true,
        keyId: cached.keyId,
        keyHint: sealed.keyHint,
        boundEmail: cached.boundEmail || sealed.boundEmail,
        tier: cached.tier,
        expiresAt: cached.expiresAt,
        upgradeCookie
      };
    }
    const edgeRes = await invokeEdgeVerifyLicense(
      env,
      {
        action: "validate",
        sessionToken: sealed.edgeToken,
        deviceId: sealed.deviceId
      },
      sealed.deviceId,
      request.headers.get("user-agent") || "",
      request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || ""
    );
    if (!edgeRes.ok) {
      await deleteEdgeLicenseCache(cacheKey);
      return {
        authorized: false,
        errorCode: String(edgeRes.data.errorCode || "INVALID_SESSION"),
        error: String(edgeRes.data.error || "License authorization is invalid or revoked.")
      };
    }
    const verifiedNow = Date.now();
    const expiresAt = edgeRes.data.expiresAt ?? sealed.expiresAt ?? null;
    const tier = String(edgeRes.data.tier || sealed.tier || "standard");
    const keyId = String(edgeRes.data.keyId || sealed.keyId);
    const boundEmail = String(edgeRes.data.boundEmail || sealed.boundEmail || "");
    await writeEdgeLicenseCache(cacheKey, {
      valid: true,
      verifiedAt: verifiedNow,
      expiresAt,
      tier,
      keyId,
      boundEmail
    });
    const refreshedMaxAge = Math.max(60, Math.floor((sealed.exp - verifiedNow) / 1e3));
    const refreshedCookie = await sealAesToken(licKey, "lc1", {
      ...sealed,
      keyId,
      boundEmail,
      tier,
      expiresAt,
      lastVerifiedAt: verifiedNow
    });
    return {
      authorized: true,
      keyId,
      keyHint: sealed.keyHint,
      boundEmail,
      tier,
      expiresAt,
      upgradeCookie: formatCookie(request, LICENSE_COOKIE_NAME, "/", refreshedCookie, refreshedMaxAge)
    };
  }
  const headerEdgeToken = (request.headers.get("x-luffi-edge-token") || "").trim();
  if (headerEdgeToken && headerEdgeToken !== "admin-bypass") {
    const deviceId = await resolveDeviceId(request);
    const edgeRes = await invokeEdgeVerifyLicense(
      env,
      {
        action: "validate",
        sessionToken: headerEdgeToken,
        deviceId
      },
      deviceId,
      request.headers.get("user-agent") || "",
      request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || ""
    );
    if (edgeRes.ok) {
      const now = Date.now();
      const expiresAt = edgeRes.data.expiresAt ?? null;
      const keyExpMs = expiresAt ? Date.parse(expiresAt) : 0;
      const cookieExpMs = keyExpMs && !Number.isNaN(keyExpMs) ? Math.min(now + LICENSE_SESSION_MAX_MS, keyExpMs) : now + LICENSE_SESSION_MAX_MS;
      const maxAgeSeconds = Math.max(60, Math.floor((cookieExpMs - now) / 1e3));
      const boundEmail = String(edgeRes.data.boundEmail || "");
      const tier = String(edgeRes.data.tier || "standard");
      const keyId = String(edgeRes.data.keyId || "");
      const payload = {
        edgeToken: headerEdgeToken,
        keyId,
        keyHint: boundEmail ? "Google-linked" : "\u2022\u2022\u2022\u2022",
        boundEmail,
        deviceId,
        tier,
        expiresAt,
        iat: now,
        lastVerifiedAt: now,
        exp: cookieExpMs
      };
      const cacheKey = await sha256Hex2(headerEdgeToken);
      await writeEdgeLicenseCache(cacheKey, {
        valid: true,
        verifiedAt: now,
        expiresAt,
        tier,
        keyId,
        boundEmail
      });
      const sealedCookie = await sealAesToken(licKey, "lc1", payload);
      return {
        authorized: true,
        keyId,
        keyHint: payload.keyHint,
        boundEmail,
        tier,
        expiresAt,
        upgradeCookie: formatCookie(request, LICENSE_COOKIE_NAME, "/", sealedCookie, maxAgeSeconds)
      };
    }
  }
  return {
    authorized: false,
    errorCode: "LICENSE_REQUIRED",
    error: "Valid Luffi license key required."
  };
}
async function issueAuthorizedCookieResponse(request, env, edgeData, keyHint, deviceId) {
  const now = Date.now();
  const expiresAt = edgeData.expiresAt ?? null;
  const keyExpMs = expiresAt ? Date.parse(expiresAt) : 0;
  const cookieExpMs = keyExpMs && !Number.isNaN(keyExpMs) ? Math.min(now + LICENSE_SESSION_MAX_MS, keyExpMs) : now + LICENSE_SESSION_MAX_MS;
  const maxAgeSeconds = Math.max(60, Math.floor((cookieExpMs - now) / 1e3));
  const boundEmail = String(edgeData.boundEmail || "");
  const payload = {
    edgeToken: String(edgeData.sessionToken),
    keyId: String(edgeData.keyId || ""),
    keyHint,
    boundEmail,
    deviceId,
    tier: String(edgeData.tier || "standard"),
    expiresAt,
    iat: now,
    lastVerifiedAt: now,
    exp: cookieExpMs
  };
  const sealedCookie = await sealAesToken(getLicenseAesKey(env), "lc1", payload);
  const cacheKey = await sha256Hex2(payload.edgeToken);
  await writeEdgeLicenseCache(cacheKey, {
    valid: true,
    verifiedAt: now,
    expiresAt,
    tier: payload.tier,
    keyId: payload.keyId,
    boundEmail
  });
  return jsonResponse(
    {
      authorized: true,
      keyHint: payload.keyHint,
      boundEmail,
      tier: payload.tier,
      expiresAt
    },
    200,
    {},
    [formatCookie(request, LICENSE_COOKIE_NAME, "/", sealedCookie, maxAgeSeconds)]
  );
}
function isPlaylistBody(text) {
  return text.slice(0, 128).replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}
function detectFormatFromHints(urlStr, contentType, contentDisposition) {
  const ct = (contentType || "").toLowerCase();
  const cd = (contentDisposition || "").toLowerCase();
  const cleanPath = urlStr.split("?")[0].split("#")[0].toLowerCase();
  if (ct.includes("mpegurl") || cleanPath.endsWith(".m3u8") || cd.includes(".m3u8")) return "hls";
  if (ct.includes("video/webm") || cleanPath.endsWith(".webm") || cd.includes(".webm")) return "webm";
  if (ct.includes("matroska") || ct.includes("video/mkv") || ct.includes("/x-mkv") || cleanPath.endsWith(".mkv") || cd.includes(".mkv")) {
    return "mkv";
  }
  if (ct.includes("video/mp4") || cleanPath.endsWith(".mp4") || cleanPath.endsWith(".m4v") || cd.includes(".mp4") || cd.includes(".m4v")) {
    return "mp4";
  }
  if (ct.startsWith("audio/") || cleanPath.endsWith(".mp3") || cleanPath.endsWith(".aac") || cleanPath.endsWith(".ogg") || cleanPath.endsWith(".flac") || cd.includes(".mp3") || cd.includes(".flac")) {
    return "audio";
  }
  if (ct.includes("application/pdf") || cleanPath.endsWith(".pdf") || cd.includes(".pdf")) {
    return "pdf";
  }
  if (ct.startsWith("video/")) return "mp4";
  return "unknown";
}
function inferInlineContentType(urlStr, upstreamCt, contentDisposition, isHlsSegment = false) {
  const ct = (upstreamCt || "").split(";")[0].trim().toLowerCase();
  const cd = (contentDisposition || "").toLowerCase();
  const cleanPath = urlStr.split("?")[0].split("#")[0].toLowerCase();
  if (isHlsSegment) {
    if (cleanPath.endsWith(".m4s") || cleanPath.endsWith(".mp4") || ct.includes("iso.segment") || ct === "video/mp4") {
      return "video/iso.segment";
    }
    if (cleanPath.endsWith(".vtt")) return "text/vtt";
    if (cleanPath.endsWith(".key")) return "application/octet-stream";
    if (cleanPath.endsWith(".ts") || cleanPath.endsWith(".jpg") || cleanPath.endsWith(".jpeg") || cleanPath.endsWith(".png") || cleanPath.endsWith(".txt") || ct.startsWith("image/") || ct.startsWith("text/plain") || ct.includes("octet-stream") || !ct) {
      return "video/mp2t";
    }
    return ct;
  }
  if (cleanPath.endsWith(".mkv") || cd.includes(".mkv") || ct === "video/x-matroska" || ct === "video/mkv" || ct === "video/x-mkv") {
    return "video/webm";
  }
  if (ct && ct !== "application/octet-stream" && ct !== "binary/octet-stream") {
    return ct;
  }
  if (cleanPath.endsWith(".m3u8") || cd.includes(".m3u8")) return "application/vnd.apple.mpegurl";
  if (cleanPath.endsWith(".ts")) return "video/mp2t";
  if (cleanPath.endsWith(".m4s")) return "video/iso.segment";
  if (cleanPath.endsWith(".webm") || cd.includes(".webm")) return "video/webm";
  if (cleanPath.endsWith(".mp3") || cd.includes(".mp3")) return "audio/mpeg";
  if (cleanPath.endsWith(".ogg") || cd.includes(".ogg")) return "audio/ogg";
  if (cleanPath.endsWith(".pdf") || cd.includes(".pdf")) return "application/pdf";
  return "video/mp4";
}
function convertSrtToVtt(srtText) {
  const normalized = srtText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const converted = normalized.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  return `WEBVTT

${converted}`;
}
async function rewriteHlsPlaylist(env, playlistText, baseUrl, sid, ua = "", upstreamHeaders = {}, originPrefix = "") {
  const lines = playlistText.split(/\r?\n/);
  const uaHash = await computeUaHash(ua);
  const now = Date.now();
  const exp = now + HARD_SESSION_MAX_MS;
  const keyPromise = Promise.resolve(await getStreamAesKey(env));
  let segIndex = 0;
  const lineIndices = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return segIndex;
    return segIndex++;
  });
  const outLines = await Promise.all(
    lines.map(async (line, idx) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      const currentIdx = lineIndices[idx];
      if (trimmed.startsWith("#")) {
        const uriMatches = Array.from(line.matchAll(/URI="([^"]+)"/g));
        if (uriMatches.length === 0) return line;
        let rebuilt = line;
        for (const m of uriMatches) {
          const uriVal = m[1];
          let replacement = 'URI=""';
          try {
            const abs = new URL(uriVal, baseUrl).toString();
            validatePublicUrl2(abs, false);
            const segToken = await sealAesToken(keyPromise, "v1", {
              sid,
              url: abs,
              uaHash,
              exp,
              iat: now,
              headers: upstreamHeaders,
              seqIndex: currentIdx
            });
            replacement = `URI="${originPrefix}/api/stream/hls-seg?t=${encodeURIComponent(segToken)}"`;
          } catch {
            replacement = 'URI=""';
          }
          rebuilt = rebuilt.replace(m[0], replacement);
        }
        return rebuilt;
      }
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        validatePublicUrl2(abs, false);
        const segToken = await sealAesToken(keyPromise, "v1", {
          sid,
          url: abs,
          uaHash,
          exp,
          iat: now,
          headers: upstreamHeaders,
          seqIndex: currentIdx
        });
        return `${originPrefix}/api/stream/hls-seg?t=${encodeURIComponent(segToken)}`;
      } catch {
        return line;
      }
    })
  );
  return outLines.join("\n");
}
function rewriteDirectBrowserPlaylist(playlistText, baseUrl) {
  return playlistText.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) {
      return line.replace(/URI="([^"]+)"/g, (_match, uriVal) => {
        try {
          const abs = new URL(uriVal, baseUrl).toString();
          validatePublicUrl2(abs, false);
          return `URI="${abs}"`;
        } catch {
          return 'URI=""';
        }
      });
    }
    try {
      const abs = new URL(trimmed, baseUrl).toString();
      validatePublicUrl2(abs, false);
      return abs;
    } catch {
      return line;
    }
  }).join("\n");
}
async function checkDirectBrowserCors(url, reqOrigin, rangeBytes = false) {
  try {
    const safe = validatePublicUrl2(url, false).toString();
    const hdrs = {
      "User-Agent": BROWSER_UA4,
      Accept: "*/*",
      Origin: reqOrigin,
      Referer: `${reqOrigin}/`
    };
    if (rangeBytes) hdrs.Range = "bytes=0-1";
    const res = await fetch(safe, {
      method: "GET",
      headers: hdrs,
      signal: AbortSignal.timeout(2500)
    });
    const acao = (res.headers.get("access-control-allow-origin") || "").trim();
    const corsOk = acao === "*" || acao === reqOrigin;
    if (!res.ok && res.status !== 206 || !corsOk) {
      await res.body?.cancel().catch(() => {
      });
      return { ok: false, finalUrl: res.url || safe };
    }
    if (rangeBytes) {
      await res.body?.cancel().catch(() => {
      });
      return { ok: true, finalUrl: res.url || safe };
    }
    const text = await res.text().catch(() => "");
    return { ok: true, responseText: text, finalUrl: res.url || safe };
  } catch {
    return { ok: false, finalUrl: url };
  }
}
async function prepareInlineHlsAndSubtitles(request, env, reqOrigin, params) {
  const { sid, targetUrl, headers, subtitleUrl = "", format, skipPlaylist = false } = params;
  const ua = request.headers.get("user-agent") || "";
  const subTask = (async () => {
    if (!subtitleUrl) return void 0;
    try {
      const { response: subRes, finalUrl } = await safeFetchWithRedirects2(subtitleUrl, {
        method: "GET",
        headers: {
          "User-Agent": BROWSER_UA4,
          ...headers.Referer ? { Referer: headers.Referer } : {}
        },
        signal: AbortSignal.timeout(2500)
      });
      if (!subRes.ok) {
        await subRes.body?.cancel().catch(() => {
        });
        return void 0;
      }
      const text = await subRes.text();
      if (!text || text.length > 512 * 1024) return void 0;
      return finalUrl.toLowerCase().includes(".srt") || !text.trimStart().startsWith("WEBVTT") ? convertSrtToVtt(text) : text;
    } catch {
      return void 0;
    }
  })();
  const hlsTask = (async () => {
    if (format !== "hls" || skipPlaylist) {
      return { directBrowser: false };
    }
    try {
      validatePublicUrl2(targetUrl, false);
      const { response: upstream, finalUrl } = await safeFetchWithRedirects2(targetUrl, {
        method: "GET",
        headers: buildUpstreamHeaders(targetUrl, void 0, { customHeaders: headers }),
        signal: AbortSignal.timeout(5e3)
      });
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {
        });
        return { directBrowser: false };
      }
      const text = await upstream.text();
      if (!isPlaylistBody(text) || text.length > 2 * 1024 * 1024) {
        return { directBrowser: false };
      }
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const isMaster = lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"));
      const nonCommentLines = lines.filter((l) => !l.startsWith("#"));
      let directBrowser = false;
      let singleVariantText = "";
      let singleVariantUrl = "";
      if (isMaster && nonCommentLines.length > 0) {
        const firstVariantUrl = validatePublicUrl2(
          new URL(nonCommentLines[0], finalUrl).toString(),
          false
        ).toString();
        const varCors = await checkDirectBrowserCors(firstVariantUrl, reqOrigin, false);
        if (varCors.ok && varCors.responseText && isPlaylistBody(varCors.responseText)) {
          const vLines = varCors.responseText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const firstSegRef = vLines.find((l) => !l.startsWith("#"));
          if (firstSegRef) {
            const firstSegUrl = validatePublicUrl2(
              new URL(firstSegRef, varCors.finalUrl).toString(),
              false
            ).toString();
            const segCors = await checkDirectBrowserCors(firstSegUrl, reqOrigin, true);
            directBrowser = segCors.ok;
          }
          if (nonCommentLines.length === 1) {
            singleVariantText = varCors.responseText;
            singleVariantUrl = varCors.finalUrl;
          }
        }
      } else if (nonCommentLines.length > 0) {
        const firstSegUrl = validatePublicUrl2(
          new URL(nonCommentLines[0], finalUrl).toString(),
          false
        ).toString();
        const segCors = await checkDirectBrowserCors(firstSegUrl, reqOrigin, true);
        directBrowser = segCors.ok;
      }
      if (directBrowser) {
        const chosenText2 = singleVariantText || text;
        const chosenBase2 = singleVariantUrl || finalUrl;
        return {
          inlinePlaylist: rewriteDirectBrowserPlaylist(chosenText2, chosenBase2),
          directBrowser: true
        };
      }
      if (isMaster && nonCommentLines.length === 1 && !singleVariantText) {
        try {
          const vUrl = validatePublicUrl2(new URL(nonCommentLines[0], finalUrl).toString(), false).toString();
          const { response: vRes, finalUrl: vFinal } = await safeFetchWithRedirects2(vUrl, {
            method: "GET",
            headers: buildUpstreamHeaders(vUrl, void 0, { customHeaders: headers }),
            signal: AbortSignal.timeout(4e3)
          });
          if (vRes.ok) {
            const vTxt = await vRes.text();
            if (isPlaylistBody(vTxt) && vTxt.length <= 2 * 1024 * 1024) {
              singleVariantText = vTxt;
              singleVariantUrl = vFinal;
            }
          } else {
            await vRes.body?.cancel().catch(() => {
            });
          }
        } catch {
        }
      }
      const chosenText = singleVariantText || text;
      const chosenBase = singleVariantUrl || finalUrl;
      const rewritten = await rewriteHlsPlaylist(
        env,
        chosenText,
        chosenBase,
        sid,
        ua,
        headers,
        reqOrigin
      );
      return {
        inlinePlaylist: rewritten,
        directBrowser: false
      };
    } catch {
      return { directBrowser: false };
    }
  })();
  const [inlineSubtitleVtt, hlsResult] = await Promise.all([subTask, hlsTask]);
  return {
    inlinePlaylist: hlsResult.inlinePlaylist,
    inlineSubtitleVtt,
    directBrowser: hlsResult.directBrowser,
    disableSessionHeartbeat: hlsResult.directBrowser
  };
}
async function mintSessionAndCookie(request, env, params) {
  const sid = randomBase64Url(18);
  const now = Date.now();
  const ua = request.headers.get("user-agent") || "";
  const uaLower = ua.toLowerCase();
  const allowAppleCoreMedia = uaLower.includes("safari") || uaLower.includes("iphone") || uaLower.includes("ipad") || uaLower.includes("macintosh");
  const cookiePayload = {
    sid,
    uid: params.uid,
    uaHash: await computeUaHash(ua),
    allowAppleCoreMedia,
    lastActiveAt: now,
    createdAt: now,
    exp: now + HARD_SESSION_MAX_MS
  };
  const leasePayload = {
    sid,
    url: params.url,
    headers: params.headers,
    subtitleUrl: params.subtitleUrl || "",
    format: params.format,
    category: params.category,
    sourceType: params.sourceType,
    mediaId: params.mediaId,
    iat: now,
    exp: now + HARD_SESSION_MAX_MS
  };
  const keyPromise = getStreamAesKey(env);
  const [sealedCookie, leaseToken] = await Promise.all([
    sealAesToken(keyPromise, "v1", cookiePayload),
    sealAesToken(keyPromise, "v1", leasePayload)
  ]);
  const setCookieHeader = formatCookie(
    request,
    PLAYBACK_COOKIE_NAME,
    "/api",
    sealedCookie,
    Math.floor(HARD_SESSION_MAX_MS / 1e3)
  );
  return { sid, leaseToken, setCookieHeader };
}
async function validatePlaybackSession(request, env, requiredSid) {
  if (!requiredSid || revokedSessionIds.has(requiredSid)) {
    return {
      ok: false,
      response: jsonResponse(
        {
          status: "error",
          errorCode: "SESSION_REVOKED",
          error: "Playback session closed. Reload the player to watch."
        },
        410
      )
    };
  }
  const cookies = parseCookies(request);
  const rawCookie = cookies[PLAYBACK_COOKIE_NAME] || "";
  const cookiePayload = await unsealAesToken(
    getStreamAesKey(env),
    "v1",
    rawCookie
  );
  if (!cookiePayload || cookiePayload.sid !== requiredSid || !cookiePayload.uid) {
    return {
      ok: false,
      response: jsonResponse(
        {
          status: "error",
          errorCode: "SESSION_UNAUTHORIZED",
          error: "Sign in required inside the Luffi player to stream."
        },
        403
      )
    };
  }
  const ua = request.headers.get("user-agent") || "";
  const uaLower = ua.trim().toLowerCase();
  const expectedUaHash = await computeUaHash(ua);
  const uaOk = cookiePayload.uaHash === expectedUaHash || Boolean(cookiePayload.allowAppleCoreMedia && uaLower.includes("applecoremedia/"));
  if (!uaOk) {
    return {
      ok: false,
      response: jsonResponse(
        {
          status: "error",
          errorCode: "SESSION_UA_MISMATCH",
          error: "Browser session mismatch."
        },
        403
      )
    };
  }
  const now = Date.now();
  if (now > cookiePayload.exp || now - cookiePayload.lastActiveAt > PAUSE_EXPIRY_MS) {
    revokedSessionIds.add(requiredSid);
    return {
      ok: false,
      response: jsonResponse(
        {
          status: "error",
          errorCode: "SESSION_EXPIRED_PAUSED",
          error: "Playback session expired after 30 minutes paused. Reload stream to continue."
        },
        410,
        {},
        [formatCookie(request, PLAYBACK_COOKIE_NAME, "/api", "", 0)]
      )
    };
  }
  return { ok: true, cookiePayload };
}
function extractBearerToken(request, url) {
  const header = request.headers.get("authorization") || "";
  if (header.startsWith("Bearer ")) return header.slice(7).trim();
  const qToken = url.searchParams.get("token");
  return qToken ? qToken.trim() : "";
}
async function readJsonBody(request) {
  const raw = await request.text();
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}
async function readJsonBodySafe(request) {
  try {
    return await readJsonBody(request);
  } catch {
    return {};
  }
}
var currentOmdbKeyIndex = 0;
var omdbCooldownUntil = /* @__PURE__ */ new Map();
function isOmdbQuotaOrAuthError(status, data) {
  if (status === 401 || status === 403 || status === 429) return true;
  const errText = typeof data.Error === "string" ? data.Error.toLowerCase() : "";
  return errText.includes("limit") || errText.includes("quota") || errText.includes("invalid api key") || errText.includes("unauthorized");
}
async function omdbFetchJson(env, params) {
  const envKeys = (envStr2(env, "OMDB_API_KEYS") || envStr2(env, "OMDB_API_KEY")).split(",").map((k) => k.trim()).filter(Boolean);
  const keys = Array.from(/* @__PURE__ */ new Set([...envKeys, "493ad2ce", "74ec3cf3", "e6de6623"]));
  const now = Date.now();
  const total = keys.length;
  const orderedIndices = [];
  for (let offset = 0; offset < total; offset += 1) {
    const idx = (currentOmdbKeyIndex + offset) % total;
    if ((omdbCooldownUntil.get(keys[idx]) || 0) <= now) {
      orderedIndices.push(idx);
    }
  }
  if (orderedIndices.length === 0) {
    for (let offset = 0; offset < total; offset += 1) {
      orderedIndices.push((currentOmdbKeyIndex + offset) % total);
    }
  }
  let lastResult = {
    ok: false,
    status: 502,
    data: { Response: "False", Error: "All OMDb API keys exhausted." }
  };
  for (const idx of orderedIndices) {
    const apiKey = keys[idx];
    const url = new URL("https://www.omdbapi.com/");
    url.searchParams.set("apikey", apiKey);
    for (const [k, v] of Object.entries(params)) {
      if (v) url.searchParams.set(k, v);
    }
    const upstream = await fetch(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" }
    });
    const data = await upstream.json().catch(() => ({}));
    lastResult = { ok: upstream.ok, status: upstream.status, data };
    if (isOmdbQuotaOrAuthError(upstream.status, data)) {
      omdbCooldownUntil.set(apiKey, Date.now() + 6 * 60 * 60 * 1e3);
      currentOmdbKeyIndex = (idx + 1) % total;
      continue;
    }
    currentOmdbKeyIndex = idx;
    omdbCooldownUntil.delete(apiKey);
    return lastResult;
  }
  return lastResult;
}
var DEFAULT_PREMIUM_SETTINGS = {
  resetHourUtc: 0,
  adProviderEnabled: true,
  adProviderName: "Luffi Verified Ad Network",
  adDurationSeconds: 15,
  freeTierDailyShowLimit: 3,
  freeTierMaxProfiles: 1,
  updatedAt: "2026-01-01T00:00:00.000Z"
};
var DEFAULT_PREMIUM_TIERS = [
  {
    id: "tier_gold",
    name: "Luffi Gold Pass",
    description: "Unlock full catalog access, HD streams, and up to 3 device profiles for 24 hours by watching 3 verified ads.",
    badge: "GOLD",
    color: "#EAB308",
    icon: "Crown",
    adsRequired: 3,
    validityDuration: 1,
    validityUnit: "days",
    validityHours: 24,
    maxProfiles: 3,
    dailyShowLimit: 12,
    order: 1,
    enabled: true,
    accessScope: "all",
    includedMediaIds: [],
    excludedMediaIds: [],
    includedEpisodeIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tier_vip",
    name: "Luffi VIP Pass",
    description: "Unlimited viewing across movies, series, and masterclasses with 6 family profiles for 3 days.",
    badge: "VIP",
    color: "#A855F7",
    icon: "Sparkles",
    adsRequired: 5,
    validityDuration: 3,
    validityUnit: "days",
    validityHours: 72,
    maxProfiles: 6,
    dailyShowLimit: 0,
    order: 2,
    enabled: true,
    accessScope: "all",
    includedMediaIds: [],
    excludedMediaIds: [],
    includedEpisodeIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "tier_cinema",
    name: "Cinema Explorer Pass",
    description: "Watch 1 quick verified ad to unlock 6 hours of movie playback and 2 profiles.",
    badge: "CINEMA",
    color: "#3B82F6",
    icon: "Film",
    adsRequired: 1,
    validityDuration: 6,
    validityUnit: "hours",
    validityHours: 6,
    maxProfiles: 2,
    dailyShowLimit: 5,
    order: 3,
    enabled: true,
    accessScope: "all",
    includedMediaIds: [],
    excludedMediaIds: [],
    includedEpisodeIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  }
];
function applyCors(request, response) {
  const origin = (request.headers.get("origin") || "").trim();
  const reqHost = new URL(request.url).hostname.toLowerCase();
  let allowedOrigin = "*";
  if (origin && isAllowedPlaybackOrigin(origin, reqHost)) {
    allowedOrigin = origin;
  }
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", allowedOrigin);
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS, HEAD");
  headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Range, x-luffi-device-id, x-luffi-edge-token"
  );
  if (allowedOrigin !== "*") {
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Vary", "Origin");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
async function handleApiRequestInner(context, extraCookies) {
  const { request, env } = context;
  const reqUrl = new URL(request.url);
  const path = reqUrl.pathname;
  const method = request.method.toUpperCase();
  const apiOrigin = envStr2(env, "API_ORIGIN").replace(/\/+$/, "");
  if (apiOrigin) {
    try {
      const targetUrl = `${apiOrigin}${reqUrl.pathname}${reqUrl.search}`;
      const fwdHeaders = new Headers(request.headers);
      fwdHeaders.delete("host");
      const proxied = await fetch(targetUrl, {
        method: request.method,
        headers: fwdHeaders,
        body: method === "GET" || method === "HEAD" ? void 0 : request.body,
        redirect: "manual"
      });
      return proxied;
    } catch {
      return jsonResponse({ error: "Upstream API origin unreachable." }, 502);
    }
  }
  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        Allow: "GET, POST, OPTIONS",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, Range, x-luffi-device-id, x-luffi-edge-token"
      }
    });
  }
  if (path === "/api/health" && method === "GET") {
    return jsonResponse({
      status: "ok",
      service: "luffi-media-platform",
      runtime: "cloudflare-pages"
    });
  }
  if (path === "/api/license/session" && method === "GET") {
    const strictForce = reqUrl.searchParams.get("force") === "1";
    const result = await verifyLicenseRequest(request, env, strictForce ? "strict" : true);
    if (!result.authorized) {
      return jsonResponse(
        {
          authorized: false,
          errorCode: result.errorCode || "LICENSE_REQUIRED",
          error: result.errorCode === "LICENSE_REQUIRED" ? void 0 : result.error
        },
        200,
        { "Cache-Control": "no-store" },
        [formatCookie(request, LICENSE_COOKIE_NAME, "/", "", 0)]
      );
    }
    return jsonResponse(
      {
        authorized: true,
        keyHint: result.keyHint,
        boundEmail: result.boundEmail,
        tier: result.tier,
        expiresAt: result.expiresAt
      },
      200,
      { "Cache-Control": "no-store" },
      result.upgradeCookie ? [result.upgradeCookie] : []
    );
  }
  if (path === "/api/license/activate" && method === "POST") {
    if (!isAllowedSameOriginPost(request)) {
      return jsonResponse(
        { authorized: false, errorCode: "FORBIDDEN_ORIGIN", error: "Cross-site request blocked." },
        403,
        { "Cache-Control": "no-store" }
      );
    }
    const body = await readJsonBody(request).catch(
      () => ({ licenseKey: "", deviceId: "" })
    );
    const licenseKey = typeof body.licenseKey === "string" ? body.licenseKey.trim() : "";
    if (!licenseKey) {
      return jsonResponse(
        { authorized: false, errorCode: "MISSING_KEY", error: "Please enter your license key." },
        400,
        { "Cache-Control": "no-store" }
      );
    }
    const deviceId = await resolveDeviceId(request, body.deviceId);
    const edgeRes = await invokeEdgeVerifyLicense(
      env,
      { action: "precheck", licenseKey, deviceId },
      deviceId,
      request.headers.get("user-agent") || "",
      request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || ""
    );
    if (!edgeRes.ok || typeof edgeRes.data.pendingToken !== "string") {
      return jsonResponse(
        {
          authorized: false,
          errorCode: String(edgeRes.data.errorCode || "INVALID_KEY"),
          error: String(edgeRes.data.error || "Invalid license key.")
        },
        edgeRes.status >= 400 ? edgeRes.status : 403,
        { "Cache-Control": "no-store" }
      );
    }
    return jsonResponse(
      {
        authorized: false,
        requiresGoogleLink: true,
        pendingToken: edgeRes.data.pendingToken,
        keyHint: maskLicenseKey(licenseKey),
        alreadyBound: Boolean(edgeRes.data.alreadyBound),
        tier: String(edgeRes.data.tier || "standard"),
        expiresAt: edgeRes.data.expiresAt ?? null
      },
      200,
      { "Cache-Control": "no-store" }
    );
  }
  if (path === "/api/license/bind-google" && method === "POST") {
    if (!isAllowedSameOriginPost(request)) {
      return jsonResponse(
        { authorized: false, errorCode: "FORBIDDEN_ORIGIN", error: "Cross-site request blocked." },
        403,
        { "Cache-Control": "no-store" }
      );
    }
    const body = await readJsonBodySafe(request);
    const firebaseIdToken = typeof body.firebaseIdToken === "string" ? body.firebaseIdToken.trim() : "";
    const pendingToken = typeof body.pendingToken === "string" ? body.pendingToken.trim() : "";
    const licenseKey = typeof body.licenseKey === "string" ? body.licenseKey.trim() : "";
    if (!firebaseIdToken) {
      return jsonResponse(
        {
          authorized: false,
          errorCode: "GOOGLE_AUTH_REQUIRED",
          error: "Please sign in with Google to bind your license key."
        },
        400,
        { "Cache-Control": "no-store" }
      );
    }
    if (!pendingToken && !licenseKey) {
      return jsonResponse(
        {
          authorized: false,
          errorCode: "MISSING_KEY",
          error: "License verification expired. Please enter your license key again."
        },
        400,
        { "Cache-Control": "no-store" }
      );
    }
    const deviceId = await resolveDeviceId(request, body.deviceId);
    const verifiedUser = await verifyFirebaseIdTokenEdge(env, firebaseIdToken);
    if (verifiedUser && verifiedUser.isAdmin) {
      return issueAuthorizedCookieResponse(
        request,
        env,
        {
          sessionToken: "admin-bypass",
          keyId: "admin-unlimited",
          tier: "admin",
          expiresAt: null,
          boundEmail: verifiedUser.email
        },
        "Admin",
        deviceId
      );
    }
    const edgeRes = await invokeEdgeVerifyLicense(
      env,
      {
        action: "bind_google",
        pendingToken: pendingToken || void 0,
        licenseKey: licenseKey || void 0,
        firebaseIdToken,
        deviceId
      },
      deviceId,
      request.headers.get("user-agent") || "",
      request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || ""
    );
    if (!edgeRes.ok || typeof edgeRes.data.sessionToken !== "string") {
      return jsonResponse(
        {
          authorized: false,
          errorCode: String(edgeRes.data.errorCode || "BIND_FAILED"),
          error: String(edgeRes.data.error || "Unable to bind license key to Google account.")
        },
        edgeRes.status >= 400 ? edgeRes.status : 403,
        { "Cache-Control": "no-store" }
      );
    }
    const hint = typeof body.keyHint === "string" && body.keyHint.trim() ? body.keyHint.trim() : licenseKey ? maskLicenseKey(licenseKey) : "\u2022\u2022\u2022\u2022";
    return issueAuthorizedCookieResponse(request, env, edgeRes.data, hint, deviceId);
  }
  if (path === "/api/license/google-login" && method === "POST") {
    if (!isAllowedSameOriginPost(request)) {
      return jsonResponse(
        { authorized: false, errorCode: "FORBIDDEN_ORIGIN", error: "Cross-site request blocked." },
        403,
        { "Cache-Control": "no-store" }
      );
    }
    const body = await readJsonBodySafe(request);
    const firebaseIdToken = typeof body.firebaseIdToken === "string" ? body.firebaseIdToken.trim() : "";
    if (!firebaseIdToken) {
      return jsonResponse(
        {
          authorized: false,
          errorCode: "GOOGLE_AUTH_REQUIRED",
          error: "Please sign in with Google to continue."
        },
        400,
        { "Cache-Control": "no-store" }
      );
    }
    const deviceId = await resolveDeviceId(request, body.deviceId);
    const verifiedUser = await verifyFirebaseIdTokenEdge(env, firebaseIdToken);
    if (verifiedUser && verifiedUser.isAdmin) {
      return issueAuthorizedCookieResponse(
        request,
        env,
        {
          sessionToken: "admin-bypass",
          keyId: "admin-unlimited",
          tier: "admin",
          expiresAt: null,
          boundEmail: verifiedUser.email
        },
        "Admin",
        deviceId
      );
    }
    const edgeRes = await invokeEdgeVerifyLicense(
      env,
      { action: "google_login", firebaseIdToken, deviceId },
      deviceId,
      request.headers.get("user-agent") || "",
      request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || ""
    );
    if (!edgeRes.ok || typeof edgeRes.data.sessionToken !== "string") {
      const explicitCode = typeof edgeRes.data.errorCode === "string" ? edgeRes.data.errorCode : "";
      const resolvedCode = explicitCode || (edgeRes.status === 404 ? "NO_BOUND_KEY" : "AUTH_ERROR");
      return jsonResponse(
        {
          authorized: false,
          errorCode: resolvedCode,
          error: String(
            edgeRes.data.error || (resolvedCode === "NO_BOUND_KEY" ? "No license key is linked to this Google account yet." : "Unable to verify license status.")
          ),
          googleEmail: edgeRes.data.googleEmail || verifiedUser?.email
        },
        edgeRes.status >= 400 ? edgeRes.status : 404,
        { "Cache-Control": "no-store" }
      );
    }
    return issueAuthorizedCookieResponse(request, env, edgeRes.data, "Google-linked", deviceId);
  }
  if (path === "/api/license/logout" && method === "POST") {
    const cookies = parseCookies(request);
    const rawCookie = cookies[LICENSE_COOKIE_NAME] || "";
    const sealed = await unsealAesToken(
      getLicenseAesKey(env),
      "lc1",
      rawCookie
    );
    if (sealed?.edgeToken) {
      await deleteEdgeLicenseCache(await sha256Hex2(sealed.edgeToken));
    }
    return jsonResponse(
      { authorized: false },
      200,
      { "Cache-Control": "no-store" },
      [formatCookie(request, LICENSE_COOKIE_NAME, "/", "", 0)]
    );
  }
  const licCheck = await verifyLicenseRequest(request, env, false);
  if (licCheck.authorized && licCheck.upgradeCookie) {
    extraCookies.push(licCheck.upgradeCookie);
  }
  if (!licCheck.authorized) {
    const bearer = extractBearerToken(request, reqUrl);
    const bearerUser = bearer ? await verifyFirebaseIdTokenEdge(env, bearer) : null;
    if (!bearerUser?.isAdmin) {
      return jsonResponse(
        {
          status: "error",
          errorCode: licCheck.errorCode || "LICENSE_REQUIRED",
          error: licCheck.error || "Valid Luffi license key required."
        },
        401
      );
    }
  }
  if (path === "/api/proxy_m3u8" && (method === "GET" || method === "OPTIONS")) {
    return handleProxyM3u8Request(request, "/api/proxy_m3u8");
  }
  if (path === "/api/player/session" && method === "POST") {
    if (isBlockedExtractionRequest(request) || !isAllowedSameOriginPost(request)) {
      return jsonResponse({ status: "error", error: "Direct stream extraction is blocked." }, 403);
    }
    const token = extractBearerToken(request, reqUrl);
    if (!token) {
      return jsonResponse(
        {
          status: "error",
          errorCode: "AUTH_REQUIRED",
          error: "Sign in required to load and play streams."
        },
        401,
        {},
        [formatCookie(request, PLAYBACK_COOKIE_NAME, "/api", "", 0)]
      );
    }
    const fbUser = await verifyFirebaseIdTokenEdge(env, token);
    if (!fbUser) {
      return jsonResponse(
        {
          status: "error",
          errorCode: "AUTH_REQUIRED",
          error: "Sign in expired. Please sign in again to load this stream."
        },
        401,
        {},
        [formatCookie(request, PLAYBACK_COOKIE_NAME, "/api", "", 0)]
      );
    }
    const body = await readJsonBodySafe(request);
    const mediaId = typeof body.mediaId === "string" ? body.mediaId.trim() : "";
    const category = String(body.category || "movie").trim();
    const rawRef = typeof body.streamRef === "string" ? body.streamRef.trim() : "";
    const sealed = rawRef ? await unsealAesToken(getStreamAesKey(env), "v1", rawRef) : null;
    let tmdbIdNum = Number(body.tmdbId ?? 0) || 0;
    let tmdbMediaType = body.tmdbMediaType === "tv" || body.tmdbMediaType === "movie" ? body.tmdbMediaType : category === "tv_show" ? "tv" : category === "movie" ? "movie" : "";
    const anilistIdNum = Number(body.anilistId ?? 0) || null;
    const malIdNum = Number(body.malId ?? 0) || null;
    const itemTitle = String(body.title || "").trim();
    let itemImdbId = String(body.imdbId || "").trim() || null;
    for (const candidateUrl of [sealed?.mediaUrl, sealed?.universalUrl, sealed?.embedUrl]) {
      if (!candidateUrl) continue;
      const extracted = extractStreamIdsFromUrl(candidateUrl);
      if (!tmdbIdNum && extracted.tmdbId) tmdbIdNum = extracted.tmdbId;
      if (!tmdbMediaType && extracted.mediaType) tmdbMediaType = extracted.mediaType;
      if (!itemImdbId && extracted.imdbId) itemImdbId = extracted.imdbId;
    }
    if (sealed?.sourceType === "embed" && !sealed.mediaUrl && sealed.embedUrl && !tmdbIdNum && !itemImdbId && !anilistIdNum) {
      return jsonResponse({
        status: "ready",
        format: "embed",
        rangeSupported: false,
        embedUrl: sealed.embedUrl,
        pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1e3)
      });
    }
    let capturedEmbedFallback = "";
    const directCandidates = [
      sealed?.mediaUrl && !/sleepy\.lat/i.test(sealed.mediaUrl) ? sealed.mediaUrl : "",
      sealed?.universalUrl && !/sleepy\.lat/i.test(sealed.universalUrl) ? sealed.universalUrl : ""
    ].filter(Boolean);
    const rawCfWorker = envStr2(env, "CF_M3U8_WORKER_URL").replace(/\/+$/, "");
    const cfWorkerBase = rawCfWorker && rawCfWorker !== "https://orange-pond-d48f.tanishqlalwani202.workers.dev" ? rawCfWorker : "";
    for (const rawDirectUrl of directCandidates) {
      try {
        const targetUrl = validatePublicUrl2(unwrapWrapperPlayerUrl(rawDirectUrl), false).toString();
        const hdrs = buildUpstreamHeaders(targetUrl);
        const probeState = await probeSealedMediaUrl(
          targetUrl,
          hdrs,
          category,
          sealed?.sourceType || "direct",
          validatePublicUrl2
        );
        if (probeState === "html_embed") {
          if (!capturedEmbedFallback) capturedEmbedFallback = targetUrl;
          continue;
        }
        if (probeState === "dead") continue;
        const detected = sealed?.sourceType === "pdf" ? "pdf" : detectFormatFromHints(targetUrl, null);
        const format = detected === "unknown" ? category === "music" ? "audio" : "mp4" : detected;
        const { sid: sid2, leaseToken: leaseToken2, setCookieHeader: setCookieHeader2 } = await mintSessionAndCookie(request, env, {
          uid: fbUser.uid,
          url: targetUrl,
          headers: hdrs,
          subtitleUrl: sealed?.subtitleUrl || "",
          format: detected === "pdf" ? "pdf" : detectFormatFromHints(targetUrl, null),
          category,
          sourceType: sealed?.sourceType || (detected === "pdf" ? "pdf" : "direct"),
          mediaId
        });
        const useWorkerProxyForSealed = format === "hls" && (category === "anime" || Boolean(anilistIdNum)) && Boolean(cfWorkerBase);
        const sealedStreamUrl = useWorkerProxyForSealed ? `${cfWorkerBase}/proxy_m3u8?${new URLSearchParams({
          url: targetUrl,
          ...hdrs.Referer ? { referer: hdrs.Referer } : {}
        }).toString()}` : `/api/stream/play?sid=${encodeURIComponent(sid2)}&lt=${encodeURIComponent(leaseToken2)}`;
        const inlineSealed = await prepareInlineHlsAndSubtitles(request, env, reqUrl.origin, {
          sid: sid2,
          targetUrl,
          headers: hdrs,
          subtitleUrl: sealed?.subtitleUrl || "",
          format,
          skipPlaylist: useWorkerProxyForSealed
        });
        return jsonResponse(
          {
            status: "ready",
            sessionId: sid2,
            streamUrl: sealedStreamUrl,
            ...inlineSealed.inlinePlaylist ? { inlinePlaylist: inlineSealed.inlinePlaylist } : {},
            ...inlineSealed.inlineSubtitleVtt ? { inlineSubtitleVtt: inlineSealed.inlineSubtitleVtt } : sealed?.subtitleUrl ? {
              subtitleUrl: `/api/stream/sub?sid=${encodeURIComponent(sid2)}&lt=${encodeURIComponent(leaseToken2)}`
            } : {},
            directBrowser: inlineSealed.directBrowser,
            disableSessionHeartbeat: inlineSealed.disableSessionHeartbeat,
            format,
            seekSupported: format !== "hls" && format !== "pdf",
            rangeSupported: format !== "hls" && format !== "pdf",
            hasSubtitle: Boolean(inlineSealed.inlineSubtitleVtt || sealed?.subtitleUrl),
            pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1e3)
          },
          200,
          {},
          [setCookieHeader2]
        );
      } catch {
        continue;
      }
    }
    let resolved = null;
    const season = Math.max(1, Number(body.season) || 1);
    const episode = Math.max(1, Number(body.episode) || 1);
    const dub = body.dub === "dub" ? "dub" : "sub";
    if (category === "anime" || anilistIdNum || malIdNum || tmdbIdNum || itemImdbId || itemTitle || category === "pdf" || category === "course" || category === "music") {
      if (category === "anime" || anilistIdNum || malIdNum) {
        resolved = await resolveConsumetAnimeStream({
          anilistId: anilistIdNum,
          malId: malIdNum,
          tmdbId: tmdbIdNum,
          title: itemTitle,
          season,
          episode,
          dub,
          validateUrl: validatePublicUrl2
        });
      }
      if (!resolved && (category === "pdf" || category === "course")) {
        resolved = await resolveConsumetBookOrPdf({
          query: itemTitle || mediaId,
          validateUrl: validatePublicUrl2
        });
      }
      if (!resolved && category === "music") {
        resolved = await resolveConsumetAudio({
          query: itemTitle || mediaId,
          validateUrl: validatePublicUrl2
        });
      }
      if (!resolved && !tmdbIdNum && (category === "movie" || category === "tv_show" || category === "anime") && (itemImdbId || itemTitle)) {
        const lookedUp = await resolveTmdbIdFromImdbOrTitle({
          imdbId: itemImdbId,
          title: itemTitle,
          category
        });
        if (lookedUp?.tmdbId) {
          tmdbIdNum = lookedUp.tmdbId;
          if (!tmdbMediaType) tmdbMediaType = lookedUp.mediaType;
        }
      }
      if (!resolved && (tmdbIdNum || anilistIdNum)) {
        resolved = await resolveVumetoStream({
          tmdbId: tmdbIdNum,
          category,
          tmdbMediaType,
          season,
          episode,
          dub,
          anilistId: anilistIdNum,
          imdbId: itemImdbId,
          title: itemTitle,
          language: body.language || null,
          forceRefresh: Boolean(body.forceRefresh),
          validateUrl: validatePublicUrl2
        });
      }
    }
    if (!resolved) {
      const legacyEmbed = sealed?.embedUrl || capturedEmbedFallback;
      if (legacyEmbed) {
        try {
          const safeEmbed = validatePublicUrl2(legacyEmbed, false).toString();
          return jsonResponse({
            status: "ready",
            format: "embed",
            rangeSupported: false,
            embedUrl: safeEmbed,
            pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1e3)
          });
        } catch {
        }
      }
      return jsonResponse(
        {
          status: "error",
          errorCode: "SOURCE_UNAVAILABLE",
          error: "This title is currently not available for streaming (unreleased or awaiting upstream source). Please try another title or check back closer to release."
        },
        404
      );
    }
    const effectiveSubtitleUrl = resolved.subtitleUrl || sealed?.subtitleUrl || "";
    const { sid, leaseToken, setCookieHeader } = await mintSessionAndCookie(request, env, {
      uid: fbUser.uid,
      url: resolved.url,
      headers: resolved.headers,
      subtitleUrl: effectiveSubtitleUrl,
      format: resolved.format,
      category,
      sourceType: resolved.format === "pdf" ? "pdf" : "direct",
      mediaId
    });
    const useDirectSegmentProxy = resolved.format === "hls" && Boolean(resolved.directSegmentProxy) && Boolean(cfWorkerBase);
    let finalStreamUrl = `/api/stream/play?sid=${encodeURIComponent(sid)}&lt=${encodeURIComponent(leaseToken)}`;
    if (useDirectSegmentProxy) {
      const qs = new URLSearchParams({ url: resolved.url });
      const refHeader = resolved.headers?.Referer || resolved.headers?.referer || "";
      if (refHeader) qs.set("referer", refHeader);
      finalStreamUrl = cfWorkerBase ? `${cfWorkerBase}/proxy_m3u8?${qs.toString()}` : `/api/proxy_m3u8?${qs.toString()}`;
    }
    const inlineResolved = await prepareInlineHlsAndSubtitles(request, env, reqUrl.origin, {
      sid,
      targetUrl: resolved.url,
      headers: resolved.headers,
      subtitleUrl: effectiveSubtitleUrl,
      format: resolved.format,
      skipPlaylist: useDirectSegmentProxy
    });
    const responseFormat = category === "music" ? "audio" : resolved.format;
    return jsonResponse(
      {
        status: "ready",
        sessionId: sid,
        streamUrl: finalStreamUrl,
        ...inlineResolved.inlinePlaylist ? { inlinePlaylist: inlineResolved.inlinePlaylist } : {},
        ...inlineResolved.inlineSubtitleVtt ? { inlineSubtitleVtt: inlineResolved.inlineSubtitleVtt } : effectiveSubtitleUrl ? {
          subtitleUrl: `/api/stream/sub?sid=${encodeURIComponent(sid)}&lt=${encodeURIComponent(leaseToken)}`
        } : {},
        directBrowser: inlineResolved.directBrowser,
        disableSessionHeartbeat: inlineResolved.disableSessionHeartbeat,
        format: responseFormat,
        durationSeconds: resolved.durationSeconds ?? null,
        seekSupported: resolved.format !== "hls" && resolved.format !== "pdf",
        rangeSupported: resolved.format !== "hls" && resolved.format !== "pdf",
        hasSubtitle: Boolean(inlineResolved.inlineSubtitleVtt || effectiveSubtitleUrl),
        pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1e3),
        language: resolved.language || body.language || (category === "anime" ? dub === "dub" ? "English (Dub)" : "Japanese (Sub)" : "English"),
        availableLanguages: resolved.availableLanguages || (category === "anime" ? ["Japanese (Sub)", "English (Dub)"] : ["English"])
      },
      200,
      {},
      [setCookieHeader]
    );
  }
  if (path === "/api/player/heartbeat" && method === "POST") {
    if (!isAllowedSameOriginPost(request)) {
      return jsonResponse({ error: "Forbidden." }, 403);
    }
    const body = await readJsonBody(request).catch(() => ({ sid: "" }));
    const sid = typeof body.sid === "string" ? body.sid.trim() : "";
    const check = await validatePlaybackSession(request, env, sid);
    if (!check.ok) return check.response;
    const bearer = extractBearerToken(request, reqUrl);
    if (bearer) {
      const u = await verifyFirebaseIdTokenEdge(env, bearer);
      if (!u) {
        revokedSessionIds.add(sid);
        return jsonResponse(
          { errorCode: "AUTH_REQUIRED", error: "Session expired." },
          401,
          {},
          [formatCookie(request, PLAYBACK_COOKIE_NAME, "/api", "", 0)]
        );
      }
      if (u.uid !== check.cookiePayload.uid) {
        revokedSessionIds.add(sid);
        return jsonResponse(
          { errorCode: "AUTH_REQUIRED", error: "Account mismatch." },
          401,
          {},
          [formatCookie(request, PLAYBACK_COOKIE_NAME, "/api", "", 0)]
        );
      }
    }
    const now = Date.now();
    const updatedCookie = {
      ...check.cookiePayload,
      lastActiveAt: now
    };
    const remainingMs = Math.max(0, updatedCookie.exp - now);
    const sealedCookie = await sealAesToken(getStreamAesKey(env), "v1", updatedCookie);
    return jsonResponse(
      { ok: true, pauseTimeoutSeconds: Math.floor(PAUSE_EXPIRY_MS / 1e3) },
      200,
      {},
      [formatCookie(request, PLAYBACK_COOKIE_NAME, "/api", sealedCookie, Math.floor(remainingMs / 1e3))]
    );
  }
  if (path === "/api/player/revoke" && method === "POST") {
    if (!isAllowedSameOriginPost(request)) {
      return new Response(null, { status: 403 });
    }
    const body = await readJsonBody(request).catch(() => ({ sid: "" }));
    const sid = typeof body.sid === "string" ? body.sid.trim() : "";
    if (sid) revokedSessionIds.add(sid);
    const cookies = parseCookies(request);
    const cookiePayload = await unsealAesToken(
      getStreamAesKey(env),
      "v1",
      cookies[PLAYBACK_COOKIE_NAME] || ""
    );
    if (cookiePayload?.sid) revokedSessionIds.add(cookiePayload.sid);
    if (revokedSessionIds.size > 1e4) {
      const oldest = revokedSessionIds.values().next().value;
      if (oldest) revokedSessionIds.delete(oldest);
    }
    return new Response(null, {
      status: 204,
      headers: {
        "Set-Cookie": formatCookie(request, PLAYBACK_COOKIE_NAME, "/api", "", 0)
      }
    });
  }
  if (path === "/api/stream/play" && (method === "GET" || method === "HEAD")) {
    const sid = (reqUrl.searchParams.get("sid") || "").trim();
    const lt = (reqUrl.searchParams.get("lt") || "").trim();
    if (!sid || !lt) {
      return jsonResponse({ error: "Playback session missing or expired." }, 403);
    }
    const lease = await unsealAesToken(getStreamAesKey(env), "v1", lt);
    if (!lease || lease.sid !== sid || lease.exp <= Date.now() || !lease.url) {
      return jsonResponse({ error: "Playback session invalid or expired." }, 403);
    }
    const sessionCheck = await validatePlaybackSession(request, env, sid);
    if (!sessionCheck.ok) return sessionCheck.response;
    if (isBlockedExtractionRequest(request, {
      allowIframeDest: lease.category === "pdf" || lease.sourceType === "pdf"
    })) {
      return jsonResponse({ error: "Direct stream extraction is blocked." }, 403);
    }
    const secFetchDest = (request.headers.get("sec-fetch-dest") || "").toLowerCase();
    if (secFetchDest === "iframe" && lease.category !== "pdf" && lease.sourceType !== "pdf") {
      return jsonResponse({ error: "Direct frame extraction is blocked." }, 403);
    }
    const targetUrl = lease.url;
    const baseUpstreamHeaders = lease.headers || {};
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3e4);
    try {
      validatePublicUrl2(targetUrl, false);
      const reqRange = request.headers.get("range") || void 0;
      const reqHdrs = buildUpstreamHeaders(targetUrl, void 0, {
        range: reqRange,
        customHeaders: baseUpstreamHeaders
      });
      let { response: upstream, finalUrl } = await safeFetchWithRedirects2(targetUrl, {
        method: method === "HEAD" ? "HEAD" : "GET",
        headers: reqHdrs,
        signal: controller.signal
      });
      if ((upstream.status === 403 || upstream.status === 416) && reqRange) {
        await upstream.body?.cancel().catch(() => {
        });
        const retry = await safeFetchWithRedirects2(finalUrl, {
          method: method === "HEAD" ? "HEAD" : "GET",
          headers: buildUpstreamHeaders(finalUrl, void 0, { customHeaders: baseUpstreamHeaders }),
          signal: controller.signal
        });
        upstream = retry.response;
        finalUrl = retry.finalUrl;
      }
      clearTimeout(timeoutId);
      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {
        });
        return jsonResponse(
          { error: "Stream source temporarily unavailable. Please retry playback." },
          upstream.status === 401 || upstream.status === 403 ? 403 : 502
        );
      }
      const ct = upstream.headers.get("content-type");
      const cd = upstream.headers.get("content-disposition");
      const format = lease.format === "hls" ? "hls" : detectFormatFromHints(finalUrl, ct, cd);
      if (format === "hls" || (ct || "").toLowerCase().includes("mpegurl")) {
        const text = await upstream.text();
        if (!isPlaylistBody(text)) {
          return jsonResponse({ error: "Stream playlist unavailable. Please try again." }, 502);
        }
        if (text.length > 2 * 1024 * 1024) {
          return jsonResponse({ error: "Playlist exceeded maximum size." }, 413);
        }
        const ua = request.headers.get("user-agent") || "";
        const rewritten = await rewriteHlsPlaylist(env, text, finalUrl, sid, ua, baseUpstreamHeaders);
        const outHeaders2 = new Headers({
          "Content-Type": "application/vnd.apple.mpegurl"
        });
        applyStreamSecurityHeaders(outHeaders2);
        return new Response(rewritten, { status: 200, headers: outHeaders2 });
      }
      if (ct && ct.toLowerCase().includes("text/html")) {
        await upstream.body?.cancel().catch(() => {
        });
        return jsonResponse({ error: "Media source did not return playable content." }, 415);
      }
      const contentType = inferInlineContentType(finalUrl, ct, cd, false);
      const contentLength = upstream.headers.get("content-length");
      const contentRange = upstream.headers.get("content-range");
      const upstreamAcceptRanges = (upstream.headers.get("accept-ranges") || "").toLowerCase();
      const supportsRanges = upstream.status === 206 || upstreamAcceptRanges.includes("bytes");
      const outHeaders = new Headers({
        "Content-Type": contentType,
        "Accept-Ranges": supportsRanges ? "bytes" : "none"
      });
      applyStreamSecurityHeaders(outHeaders);
      if (contentLength) outHeaders.set("Content-Length", contentLength);
      if (contentRange) outHeaders.set("Content-Range", contentRange);
      return new Response(method === "HEAD" ? null : upstream.body, {
        status: upstream.status === 206 ? 206 : 200,
        headers: outHeaders
      });
    } catch {
      clearTimeout(timeoutId);
      return jsonResponse({ error: "Unable to connect to media stream. Please retry." }, 502);
    }
  }
  if (path === "/api/stream/hls-seg" && (method === "GET" || method === "HEAD")) {
    if (isBlockedExtractionRequest(request)) {
      return new Response(null, { status: 403 });
    }
    const token = reqUrl.searchParams.get("t") || "";
    const ua = request.headers.get("user-agent") || "";
    const sealed = await unsealAesToken(getStreamAesKey(env), "v1", token);
    if (!sealed?.url || !sealed.sid) {
      return jsonResponse({ error: "Invalid HLS segment token." }, 403);
    }
    if (typeof sealed.exp === "number" && sealed.exp <= Date.now()) {
      return jsonResponse({ error: "Expired HLS segment token." }, 410);
    }
    const sessionCheck = await validatePlaybackSession(request, env, sealed.sid);
    if (!sessionCheck.ok) return sessionCheck.response;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2e4);
    try {
      const segHeaders = buildUpstreamHeaders(sealed.url, void 0, {
        range: request.headers.get("range") || void 0,
        customHeaders: sealed.headers || {}
      });
      let { response: upstream, finalUrl } = await safeFetchWithRedirects2(sealed.url, {
        method: method === "HEAD" ? "HEAD" : "GET",
        headers: segHeaders,
        signal: controller.signal
      });
      if ((upstream.status === 429 || upstream.status === 502 || upstream.status === 503) && !controller.signal.aborted) {
        await upstream.body?.cancel().catch(() => {
        });
        await new Promise((r) => setTimeout(r, 350));
        const retry = await safeFetchWithRedirects2(sealed.url, {
          method: method === "HEAD" ? "HEAD" : "GET",
          headers: segHeaders,
          signal: controller.signal
        });
        upstream = retry.response;
        finalUrl = retry.finalUrl;
      }
      clearTimeout(timeoutId);
      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {
        });
        const isExpiredStatus = upstream.status === 401 || upstream.status === 403 || upstream.status === 404 || upstream.status === 410;
        return jsonResponse(
          { error: isExpiredStatus ? "EXPIRED_STREAM_SEGMENT" : "UPSTREAM_SEGMENT_ERROR" },
          upstream.status === 429 ? 429 : isExpiredStatus ? 410 : 502
        );
      }
      const ct = upstream.headers.get("content-type");
      if (detectFormatFromHints(finalUrl, ct) === "hls") {
        const text = await upstream.text();
        if (!isPlaylistBody(text)) {
          return jsonResponse({ error: "EXPIRED_STREAM_PLAYLIST" }, 410);
        }
        const outHeaders2 = new Headers({
          "Content-Type": "application/vnd.apple.mpegurl"
        });
        applyStreamSecurityHeaders(outHeaders2);
        const rewritten = await rewriteHlsPlaylist(
          env,
          text,
          finalUrl,
          sealed.sid,
          ua,
          sealed.headers || {}
        );
        return new Response(rewritten, { status: 200, headers: outHeaders2 });
      }
      if (ct && ct.toLowerCase().includes("text/html")) {
        await upstream.body?.cancel().catch(() => {
        });
        return jsonResponse({ error: "EXPIRED_STREAM_SEGMENT" }, 410);
      }
      const outHeaders = new Headers({
        "Content-Type": inferInlineContentType(finalUrl, ct, null, true)
      });
      applyStreamSecurityHeaders(outHeaders);
      const len = upstream.headers.get("content-length");
      const range = upstream.headers.get("content-range");
      if (len) outHeaders.set("Content-Length", len);
      if (range) outHeaders.set("Content-Range", range);
      return new Response(method === "HEAD" ? null : upstream.body, {
        status: upstream.status === 206 ? 206 : 200,
        headers: outHeaders
      });
    } catch {
      clearTimeout(timeoutId);
      return new Response(null, { status: 502 });
    }
  }
  if (path === "/api/stream/sub" && method === "GET") {
    if (isBlockedExtractionRequest(request)) {
      return new Response(null, { status: 403 });
    }
    const sid = (reqUrl.searchParams.get("sid") || "").trim();
    const lt = (reqUrl.searchParams.get("lt") || "").trim();
    const lease = lt ? await unsealAesToken(getStreamAesKey(env), "v1", lt) : null;
    if (!sid || !lease || lease.sid !== sid || lease.exp <= Date.now()) {
      return new Response(null, { status: 403 });
    }
    const sessionCheck = await validatePlaybackSession(request, env, sid);
    if (!sessionCheck.ok) return sessionCheck.response;
    const subUrl = lease.subtitleUrl || "";
    if (!subUrl) return new Response(null, { status: 404 });
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 1e4);
    try {
      const { response: upstream, finalUrl } = await safeFetchWithRedirects2(subUrl, {
        method: "GET",
        headers: {
          "User-Agent": BROWSER_UA4,
          ...lease.headers?.Referer ? { Referer: lease.headers.Referer } : {}
        },
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      if (!upstream.ok) return new Response(null, { status: 404 });
      const text = await upstream.text();
      const vtt = finalUrl.toLowerCase().includes(".srt") || !text.trim().startsWith("WEBVTT") ? convertSrtToVtt(text) : text;
      const outHeaders = new Headers({ "Content-Type": "text/vtt; charset=utf-8" });
      applyStreamSecurityHeaders(outHeaders);
      return new Response(vtt, { status: 200, headers: outHeaders });
    } catch {
      clearTimeout(timeoutId);
      return new Response(null, { status: 502 });
    }
  }
  if (path === "/api/catalog/stats" && method === "GET") {
    if (env.ASSETS) {
      try {
        const assetRes = await env.ASSETS.fetch(new URL("/data/catalog-stats.json", reqUrl.origin).toString());
        if (assetRes.ok) {
          const text = await assetRes.text();
          return new Response(text, {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store"
            }
          });
        }
      } catch {
      }
    }
    return jsonResponse(
      {
        total: 12e4,
        counts: { videos: 12e4, movie: 8e4, tv_show: 2e4, anime: 2e4, music: 0, course: 0, pdf: 0 },
        catalogUrl: "/data/catalog120000.json",
        mtimeMs: 0
      },
      200,
      { "Cache-Control": "no-store" }
    );
  }
  if (path === "/api/catalog/search" && method === "GET") {
    return jsonResponse({ items: [], totalIndexed: 0 });
  }
  if (path === "/api/tmdb/seasons" && method === "GET") {
    try {
      const tmdbId = Number(reqUrl.searchParams.get("tmdbId")) || 0;
      const category = String(reqUrl.searchParams.get("category") || "tv_show").trim();
      const mediaType = reqUrl.searchParams.get("mediaType") === "movie" || category === "movie" ? "movie" : "tv";
      const seasonNumber = Math.max(1, Number(reqUrl.searchParams.get("season")) || 1);
      const imdbIdParam = (reqUrl.searchParams.get("imdbId") || "").trim();
      if (!tmdbId) {
        return jsonResponse({ error: "Valid tmdbId is required." }, 400);
      }
      const data = await fetchSeasonEpisodesMetadata({
        tmdbId,
        mediaType,
        seasonNumber,
        imdbId: imdbIdParam,
        totalEpisodesHint: null,
        omdbFetchJson: (p) => omdbFetchJson(env, p)
      });
      return jsonResponse(data);
    } catch {
      return jsonResponse({ error: "Unable to load season and episode list." }, 502);
    }
  }
  if (path === "/api/admin/seal-source" && method === "POST") {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? "Admin authorization required." : "Authentication required." }, admin ? 403 : 401);
    }
    try {
      const body = await readJsonBody(request);
      const cleanMediaRaw = typeof body.mediaUrl === "string" && body.mediaUrl.trim() ? validatePublicUrl2(body.mediaUrl).toString() : "";
      const cleanMedia = cleanMediaRaw ? unwrapWrapperPlayerUrl(cleanMediaRaw) : "";
      const cleanEmbed = typeof body.embedUrl === "string" && body.embedUrl.trim() ? validatePublicUrl2(body.embedUrl).toString() : "";
      const cleanSub = typeof body.subtitleUrl === "string" && body.subtitleUrl.trim() ? validatePublicUrl2(body.subtitleUrl).toString() : "";
      const cleanUniversal = typeof body.universalUrl === "string" && body.universalUrl.trim() ? validatePublicUrl2(body.universalUrl).toString() : "";
      if (!cleanMedia && !cleanEmbed && !cleanUniversal) {
        return jsonResponse({ streamRef: "", hasSubtitle: Boolean(cleanSub) });
      }
      const payload = {
        mediaUrl: cleanMedia,
        embedUrl: cleanEmbed,
        subtitleUrl: cleanSub,
        ...cleanUniversal ? { universalUrl: cleanUniversal } : {},
        sourceType: typeof body.sourceType === "string" ? body.sourceType : "direct",
        iat: Date.now()
      };
      return jsonResponse({
        streamRef: await sealAesToken(getStreamAesKey(env), "v1", payload),
        hasSubtitle: Boolean(cleanSub)
      });
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : "Failed to seal media source." },
        400
      );
    }
  }
  if (path === "/api/admin/seal-sources-batch" && method === "POST") {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? "Admin authorization required." : "Authentication required." }, admin ? 403 : 401);
    }
    try {
      const body = await readJsonBody(request);
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) return jsonResponse({ results: {} });
      if (items.length > 500) {
        return jsonResponse({ error: "Maximum 500 items per batch seal request." }, 400);
      }
      const results = {};
      const now = Date.now();
      const keyPromise = getStreamAesKey(env);
      for (const rawItem of items) {
        const id = typeof rawItem?.id === "string" ? rawItem.id.trim() : "";
        if (!id) continue;
        const cleanMediaRaw = typeof rawItem.mediaUrl === "string" && rawItem.mediaUrl.trim() ? validatePublicUrl2(rawItem.mediaUrl).toString() : "";
        const cleanMedia = cleanMediaRaw ? unwrapWrapperPlayerUrl(cleanMediaRaw) : "";
        const cleanEmbed = typeof rawItem.embedUrl === "string" && rawItem.embedUrl.trim() ? validatePublicUrl2(rawItem.embedUrl).toString() : "";
        const cleanSub = typeof rawItem.subtitleUrl === "string" && rawItem.subtitleUrl.trim() ? validatePublicUrl2(rawItem.subtitleUrl).toString() : "";
        const cleanUniversal = typeof rawItem.universalUrl === "string" && rawItem.universalUrl.trim() ? validatePublicUrl2(rawItem.universalUrl).toString() : "";
        if (!cleanMedia && !cleanEmbed && !cleanUniversal) {
          results[id] = { streamRef: "", hasSubtitle: Boolean(cleanSub) };
          continue;
        }
        const payload = {
          mediaUrl: cleanMedia,
          embedUrl: cleanEmbed,
          subtitleUrl: cleanSub,
          ...cleanUniversal ? { universalUrl: cleanUniversal } : {},
          sourceType: typeof rawItem.sourceType === "string" ? rawItem.sourceType : "direct",
          iat: now
        };
        results[id] = {
          streamRef: await sealAesToken(keyPromise, "v1", payload),
          hasSubtitle: Boolean(cleanSub)
        };
      }
      return jsonResponse({ results });
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : "Failed to batch seal media sources." },
        400
      );
    }
  }
  if (path === "/api/admin/tmdb-lookup" && method === "POST") {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? "Admin authorization required." : "Authentication required." }, admin ? 403 : 401);
    }
    try {
      const body = await readJsonBody(request);
      const rawInput = String(body.input || body.tmdbId || "").trim();
      const parsed = parseTmdbAdminInput(rawInput);
      const categoryHint = body.category || "auto";
      if (!parsed.tmdbId) {
        return jsonResponse(
          { error: "Enter a numeric TMDB ID (e.g. 27205) or full themoviedb.org URL." },
          400
        );
      }
      const preferredType = parsed.mediaTypeHint || (categoryHint === "tv_show" ? "tv" : categoryHint === "movie" ? "movie" : "");
      const result = await lookupTmdbAutoMagic({
        tmdbId: parsed.tmdbId,
        categoryHint,
        tmdbMediaTypeHint: preferredType,
        catalogEntry: null,
        omdbFetchJson: (p) => omdbFetchJson(env, p)
      });
      if (!result) {
        return jsonResponse(
          { error: `Could not resolve metadata for TMDB ID ${parsed.tmdbId}. Check the ID and category.` },
          404
        );
      }
      return jsonResponse(result);
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : "TMDB lookup failed." }, 400);
    }
  }
  if (path === "/api/omdb/search" && method === "POST") {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? "Admin authorization required." : "Authentication required." }, admin ? 403 : 401);
    }
    const body = await readJsonBody(request).catch(() => ({
      query: "",
      mediaType: ""
    }));
    const q = String(body.query || "").trim();
    if (!q) return jsonResponse({ error: "Enter a movie or series title to search." }, 400);
    const params = { s: q, page: "1" };
    if (body.mediaType === "movie" || body.mediaType === "series") params.type = body.mediaType;
    const { ok, status, data } = await omdbFetchJson(env, params);
    if (!ok) {
      return jsonResponse(
        { error: data.Error || `OMDb returned HTTP ${status}.` },
        status === 401 ? 401 : 502
      );
    }
    if (data.Response === "False") return jsonResponse({ results: [] });
    const rawResults = Array.isArray(data.Search) ? data.Search : [];
    const items = rawResults.filter((r) => r.Title && r.imdbID).slice(0, 10).map((r) => {
      const yMatch = String(r.Year || "").match(/(\d{4})/);
      return {
        imdbId: String(r.imdbID),
        title: String(r.Title),
        releaseYear: yMatch ? Number(yMatch[1]) : null,
        posterUrl: r.Poster && r.Poster !== "N/A" ? String(r.Poster) : "",
        mediaType: String(r.Type || "").toLowerCase() === "series" ? "tv" : "movie"
      };
    });
    return jsonResponse({ results: items });
  }
  if (path === "/api/omdb/details" && method === "POST") {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? "Admin authorization required." : "Authentication required." }, admin ? 403 : 401);
    }
    const body = await readJsonBody(
      request
    ).catch(() => ({ imdbId: "", title: "", mediaType: "" }));
    const cleanImdb = String(body.imdbId || "").trim();
    const cleanTitle = String(body.title || "").trim();
    if (!cleanImdb && !cleanTitle) {
      return jsonResponse({ error: "Enter an IMDb ID (e.g. tt1375666) or Title." }, 400);
    }
    const params = { plot: "full" };
    if (cleanImdb) params.i = cleanImdb;
    else {
      params.t = cleanTitle;
      if (body.mediaType === "movie" || body.mediaType === "series") params.type = body.mediaType;
    }
    const { ok, status, data } = await omdbFetchJson(env, params);
    if (!ok) {
      return jsonResponse(
        { error: data.Error || `OMDb returned HTTP ${status}.` },
        status === 401 ? 401 : 502
      );
    }
    if (data.Response === "False") {
      return jsonResponse({ error: data.Error || "Movie/Show not found on OMDb." }, 404);
    }
    const rawType = String(data.Type || "").toLowerCase();
    const rawGenres = String(data.Genre || "");
    const rawLang = String(data.Language || "");
    const rawCountry = String(data.Country || "");
    const isAnime = rawGenres.toLowerCase().includes("animation") && (rawLang.toLowerCase().includes("japanese") || rawCountry.toLowerCase().includes("japan"));
    const category = isAnime ? "anime" : rawType === "series" ? "tv_show" : "movie";
    const yMatch = String(data.Year || "").match(/(\d{4})/);
    const rtMatch = String(data.Runtime || "").match(/(\d+)\s*min/i);
    const totalSeasons = Number(data.totalSeasons) || 0;
    const director = String(data.Director || "");
    const writer = String(data.Writer || "");
    const actors = String(data.Actors || "");
    const author = director && director !== "N/A" ? director.split(",")[0].trim() : writer && writer !== "N/A" ? writer.split(",")[0].trim() : actors && actors !== "N/A" ? actors.split(",")[0].trim() : "";
    return jsonResponse({
      imdbId: String(data.imdbID || cleanImdb || ""),
      title: String(data.Title || cleanTitle),
      description: data.Plot && data.Plot !== "N/A" ? String(data.Plot) : "",
      releaseYear: yMatch ? Number(yMatch[1]) : null,
      posterUrl: data.Poster && data.Poster !== "N/A" ? String(data.Poster) : "",
      durationSeconds: rtMatch ? Number(rtMatch[1]) * 60 : null,
      authorOrCreator: author,
      category,
      genres: rawGenres && rawGenres !== "N/A" ? rawGenres.split(",").map((g) => g.trim()).filter(Boolean).slice(0, 8) : [],
      seasons: totalSeasons > 0 ? Array.from({ length: totalSeasons }, (_, i) => ({
        seasonNumber: i + 1,
        name: `Season ${i + 1}`
      })) : [],
      totalSeasons,
      imdbRating: data.imdbRating && data.imdbRating !== "N/A" ? String(data.imdbRating) : "",
      mediaType: rawType === "series" ? "tv" : "movie"
    });
  }
  if (path === "/api/omdb/season" && method === "POST") {
    const token = extractBearerToken(request, reqUrl);
    const admin = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!admin?.isAdmin) {
      return jsonResponse({ error: admin ? "Admin authorization required." : "Authentication required." }, admin ? 403 : 401);
    }
    const body = await readJsonBody(
      request
    ).catch(() => ({ imdbId: "", seasonNumber: 1 }));
    const cleanImdb = String(body.imdbId || "").trim();
    const sNum = Number(body.seasonNumber) || 1;
    if (!cleanImdb) return jsonResponse({ error: "Valid IMDb ID is required." }, 400);
    const { ok, status, data } = await omdbFetchJson(env, { i: cleanImdb, Season: String(sNum) });
    if (!ok) {
      return jsonResponse(
        { error: data.Error || `OMDb returned HTTP ${status}.` },
        status === 401 ? 401 : 502
      );
    }
    if (data.Response === "False") {
      return jsonResponse(
        { error: data.Error || `No episodes found for Season ${sNum}.` },
        404
      );
    }
    const rawEps = Array.isArray(data.Episodes) ? data.Episodes : [];
    return jsonResponse({
      episodes: rawEps.map((ep) => ({
        episodeNumber: Number(ep.Episode) || 1,
        seasonNumber: sNum,
        title: String(ep.Title || `Episode ${ep.Episode}`),
        description: `Released: ${ep.Released || "N/A"} \xB7 IMDb Rating: ${ep.imdbRating || "N/A"}`,
        durationSeconds: null,
        imdbId: ep.imdbID && ep.imdbID !== "N/A" ? String(ep.imdbID) : void 0
      }))
    });
  }
  if (path === "/api/nvidia/chat" && method === "POST") {
    try {
      const body = await readJsonBody(request);
      if (typeof body.endpoint !== "string" || typeof body.model !== "string" || !Array.isArray(body.messages)) {
        return jsonResponse(
          { error: "Invalid request payload: endpoint, model, and messages are required." },
          400
        );
      }
      const parsedEndpoint = validatePublicUrl2(body.endpoint, true);
      const clientKey = typeof body.apiKey === "string" && body.apiKey !== "YOUR_NVIDIA_API_KEY_HERE" ? body.apiKey.trim() : "";
      const serverKey = envStr2(env, "NVIDIA_API_KEY");
      const effectiveKey = clientKey || serverKey;
      if (!effectiveKey) {
        return jsonResponse({ error: "NVIDIA API key is not configured." }, 400);
      }
      const upstream = await fetch(parsedEndpoint.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${effectiveKey}`
        },
        body: JSON.stringify({
          model: body.model,
          messages: body.messages,
          temperature: typeof body.temperature === "number" ? Math.min(Math.max(body.temperature, 0), 1.5) : 0.2,
          max_tokens: typeof body.max_tokens === "number" ? Math.min(Math.max(body.max_tokens, 64), 2048) : 1024,
          stream: false
        })
      });
      const responseText = await upstream.text();
      let responseJson;
      try {
        responseJson = JSON.parse(responseText);
      } catch {
        responseJson = { raw: responseText };
      }
      if (!upstream.ok) {
        return jsonResponse(
          { error: `NVIDIA API returned ${upstream.status}`, details: responseJson },
          upstream.status
        );
      }
      return jsonResponse(responseJson);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : "Failed to reach NVIDIA AI endpoint." },
        502
      );
    }
  }
  if (path === "/api/jellyfin/proxy" && method === "POST") {
    try {
      const body = await readJsonBody(request);
      if (typeof body.serverUrl !== "string" || typeof body.apiPath !== "string") {
        return jsonResponse({ error: "serverUrl and apiPath are required." }, 400);
      }
      if (!body.apiPath.startsWith("/") || body.apiPath.includes("..") || body.apiPath.includes("://")) {
        return jsonResponse({ error: "Invalid Jellyfin API path." }, 400);
      }
      const safeMethod = body.method === "POST" ? "POST" : "GET";
      const base = validatePublicUrl2(body.serverUrl.replace(/\/+$/, ""), false);
      const targetUrl = new URL(`${base.origin}${base.pathname.replace(/\/+$/, "")}${body.apiPath}`);
      if (targetUrl.origin !== base.origin) {
        return jsonResponse({ error: "Origin mismatch detected." }, 400);
      }
      const forwardHeaders = { Accept: "application/json" };
      const reqHeaders = body.headers || {};
      if (typeof reqHeaders["Content-Type"] === "string") forwardHeaders["Content-Type"] = reqHeaders["Content-Type"];
      if (typeof reqHeaders["X-Emby-Authorization"] === "string") {
        forwardHeaders["X-Emby-Authorization"] = reqHeaders["X-Emby-Authorization"];
      }
      if (typeof reqHeaders["X-Emby-Token"] === "string") forwardHeaders["X-Emby-Token"] = reqHeaders["X-Emby-Token"];
      const upstream = await fetch(targetUrl.toString(), {
        method: safeMethod,
        headers: forwardHeaders,
        body: safeMethod === "POST" && body.body ? JSON.stringify(body.body) : void 0
      });
      const text = await upstream.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
      if (!upstream.ok) {
        return jsonResponse(
          { error: `Jellyfin server returned ${upstream.status}`, details: parsed },
          upstream.status
        );
      }
      return jsonResponse(parsed);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : "Failed to connect to Jellyfin server." },
        502
      );
    }
  }
  if (path === "/api/premium/tiers" && method === "GET") {
    return jsonResponse({ tiers: DEFAULT_PREMIUM_TIERS });
  }
  if (path === "/api/premium/settings" && method === "GET") {
    return jsonResponse(DEFAULT_PREMIUM_SETTINGS);
  }
  if (path === "/api/premium/entitlement" && method === "GET") {
    const token = extractBearerToken(request, reqUrl);
    const user = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!user) return jsonResponse({ error: "Authentication required." }, 401);
    const today = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    return jsonResponse({
      entitlement: null,
      dailyUsage: {
        userId: user.uid,
        dateKey: today,
        showsCount: 0,
        movieCount: 0,
        episodeCount: 0,
        viewedMediaIds: [],
        limit: DEFAULT_PREMIUM_SETTINGS.freeTierDailyShowLimit,
        remainingShows: DEFAULT_PREMIUM_SETTINGS.freeTierDailyShowLimit
      },
      maxProfiles: DEFAULT_PREMIUM_SETTINGS.freeTierMaxProfiles,
      profilesCount: 0
    });
  }
  if (path === "/api/premium/profiles" && method === "GET") {
    const token = extractBearerToken(request, reqUrl);
    const user = token ? await verifyFirebaseIdTokenEdge(env, token) : null;
    if (!user) return jsonResponse({ error: "Authentication required." }, 401);
    return jsonResponse({
      profiles: [],
      maxProfiles: DEFAULT_PREMIUM_SETTINGS.freeTierMaxProfiles
    });
  }
  return jsonResponse({ error: "Not found." }, 404);
}
async function onRequest(context) {
  const extraCookies = [];
  let res = await handleApiRequestInner(context, extraCookies);
  if (extraCookies.length > 0) {
    const headers = new Headers(res.headers);
    for (const c of extraCookies) {
      if (c) headers.append("Set-Cookie", c);
    }
    res = new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers
    });
  }
  return applyCors(context.request, res);
}

// workers/edge-worker.ts
var CORS_HEADERS2 = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS, HEAD",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Range, x-luffi-device-id, x-luffi-edge-token, apikey",
  "Access-Control-Allow-Credentials": "true"
};
var edge_worker_default = {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS2 });
    }
    const reqUrl = new URL(request.url);
    const path = reqUrl.pathname;
    const waitUntil = ctx && typeof ctx.waitUntil === "function" ? ctx.waitUntil.bind(ctx) : () => {
    };
    if (path === "/proxy_m3u8" || path === "/proxy_m3u8/" || path === "/api/proxy_m3u8") {
      return handleProxyM3u8Request(request, path);
    }
    const isApiRoute = path === "/api" || path.startsWith("/api/");
    const isDirectPlaybackRoute = path.startsWith("/player/") || path.startsWith("/stream/") || path.startsWith("/license/");
    if (isApiRoute || isDirectPlaybackRoute) {
      const normalizedPath = isApiRoute ? path : `/api${path}`;
      const rest = normalizedPath.length > 5 ? normalizedPath.slice(5) : "";
      const segments = rest ? rest.split("/").filter(Boolean) : [];
      const normalizedRequest = isApiRoute ? request : new Request(new URL(normalizedPath, request.url).toString(), request);
      return onRequest({
        request: normalizedRequest,
        env,
        params: { path: segments },
        waitUntil,
        next: () => env.ASSETS ? env.ASSETS.fetch(request) : Promise.resolve(new Response("Not found.", { status: 404 }))
      });
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response(
      JSON.stringify({
        ok: true,
        service: "luffi-playback-worker",
        endpoints: [
          "/api/player/session",
          "/api/player/heartbeat",
          "/api/player/revoke",
          "/api/stream/play",
          "/proxy_m3u8?url=<m3u8>"
        ]
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          ...CORS_HEADERS2
        }
      }
    );
  }
};
export {
  edge_worker_default as default
};
