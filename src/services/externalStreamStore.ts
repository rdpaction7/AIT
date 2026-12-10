import { SUPABASE_CONFIG } from '../App';

export interface StreamRecord {
  id: string; // Item / media ID (e.g. u_1339713 or Firestore doc ID)
  streamUrl: string; // Extracted .m3u8 or direct video URL
  universalUrl?: string; // Source URL (e.g. https://sleepy.lat/m/...)
  title?: string;
  updatedAt?: number;
  verifiedAt?: number;
  streamRef?: string;
}

export interface CachedStreamEntry {
  streamUrl: string;
  streamRef: string;
  universalUrl?: string;
  cachedAt: number;
}

// In-memory session cache: 0 network reads once loaded in session
const sessionStreamCache = new Map<string, CachedStreamEntry>();
const sessionUniversalCache = new Map<string, CachedStreamEntry>();

export function getCachedStream(itemId: string, universalUrl?: string): CachedStreamEntry | null {
  if (itemId && sessionStreamCache.has(itemId)) {
    return sessionStreamCache.get(itemId)!;
  }
  if (universalUrl && sessionUniversalCache.has(universalUrl.trim())) {
    return sessionUniversalCache.get(universalUrl.trim())!;
  }
  return null;
}

export function setCachedStream(
  itemId: string,
  entry: CachedStreamEntry,
  universalUrl?: string
): void {
  if (itemId) {
    sessionStreamCache.set(itemId, entry);
  }
  const cleanUniv = (universalUrl || entry.universalUrl || '').trim();
  if (cleanUniv) {
    sessionUniversalCache.set(cleanUniv, entry);
  }
}

export function clearSessionStreamCache(): void {
  sessionStreamCache.clear();
  sessionUniversalCache.clear();
}

/**
 * Fetch stream URL on-demand ONLY when user taps Play.
 * 1. Checks in-memory session cache (0 network/db reads)
 * 2. Queries External Stream Store (Supabase Postgres `streams` table)
 * 3. Falls back to backend stream resolver (/api/stream/resolve)
 */
export async function fetchStreamOnDemand(
  itemId: string,
  universalUrl?: string,
  authToken?: string
): Promise<CachedStreamEntry | null> {
  const cleanId = (itemId || '').trim();
  const cleanUniv = (universalUrl || '').trim();

  // 1. In-memory check (0 latency)
  const cached = getCachedStream(cleanId, cleanUniv);
  if (cached && cached.streamUrl) {
    return cached;
  }

  // 2. Query Supabase Postgres `streams` table via PostgREST
  const supabaseUrl = (
    (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_URL) ||
    SUPABASE_CONFIG.url ||
    ''
  ).replace(/\/+$/, '');
  const supabaseKey =
    (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_ANON_KEY) ||
    SUPABASE_CONFIG.anonKey ||
    '';
  const table = SUPABASE_CONFIG.table || 'streams';

  if (supabaseUrl && !supabaseUrl.includes('xyzcompany') && supabaseKey) {
    try {
      const orFilters: string[] = [];
      if (cleanId) orFilters.push(`id.eq.${encodeURIComponent(cleanId)}`);
      if (cleanUniv) orFilters.push(`universal_url.eq.${encodeURIComponent(cleanUniv)}`);

      if (orFilters.length > 0) {
        const queryUrl = `${supabaseUrl}/rest/v1/${table}?or=(${orFilters.join(',')})&select=id,stream_url,universal_url,stream_ref,updated_at&limit=1`;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 4000);

        const res = await fetch(queryUrl, {
          method: 'GET',
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`,
            Accept: 'application/json',
          },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        if (res.ok) {
          const rows = (await res.json()) as Array<{
            id?: string;
            stream_url?: string;
            universal_url?: string;
            stream_ref?: string;
            updated_at?: number;
          }>;
          if (Array.isArray(rows) && rows.length > 0 && rows[0]?.stream_url) {
            const hit = rows[0];
            const entry: CachedStreamEntry = {
              streamUrl: String(hit.stream_url).trim(),
              streamRef: hit.stream_ref || '',
              universalUrl: hit.universal_url || cleanUniv,
              cachedAt: Date.now(),
            };
            setCachedStream(cleanId, entry, cleanUniv);
            return entry;
          }
        }
      }
    } catch {
      // Supabase query failed or network timeout - proceed to fallback
    }
  }

  // 3. Fallback: Query backend stream resolver (/api/stream/resolve)
  try {
    const params = new URLSearchParams();
    if (cleanId) params.set('id', cleanId);
    if (cleanUniv) params.set('universalUrl', cleanUniv);

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    const res = await fetch(`/api/stream/resolve?${params.toString()}`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (res.ok) {
      const data = (await res.json()) as {
        found: boolean;
        streamUrl?: string;
        streamRef?: string;
        universalUrl?: string;
      };
      if (data.found && data.streamUrl) {
        const entry: CachedStreamEntry = {
          streamUrl: data.streamUrl,
          streamRef: data.streamRef || '',
          universalUrl: data.universalUrl || cleanUniv,
          cachedAt: Date.now(),
        };
        setCachedStream(cleanId, entry, cleanUniv);
        return entry;
      }
    }
  } catch {
    // Resolver unavailable
  }

  return null;
}

/**
 * Save an extracted stream link to the external store (Supabase and server ingest API)
 */
export async function saveStreamToExternalStore(record: StreamRecord): Promise<boolean> {
  const cleanId = (record.id || '').trim();
  const cleanStream = (record.streamUrl || '').trim();
  const cleanUniv = (record.universalUrl || '').trim();

  if (!cleanStream) return false;

  // Immediate in-memory cache update
  const entry: CachedStreamEntry = {
    streamUrl: cleanStream,
    streamRef: record.streamRef || '',
    universalUrl: cleanUniv,
    cachedAt: Date.now(),
  };
  setCachedStream(cleanId, entry, cleanUniv);

  // 1. Upsert to Supabase if configured
  const supabaseUrl = (
    (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_URL) ||
    SUPABASE_CONFIG.url ||
    ''
  ).replace(/\/+$/, '');
  const supabaseKey =
    (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_ANON_KEY) ||
    SUPABASE_CONFIG.anonKey ||
    '';
  const table = SUPABASE_CONFIG.table || 'streams';

  if (supabaseUrl && !supabaseUrl.includes('xyzcompany') && supabaseKey) {
    try {
      await fetch(`${supabaseUrl}/rest/v1/${table}`, {
        method: 'POST',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates',
        },
        body: JSON.stringify({
          id: cleanId,
          stream_url: cleanStream,
          universal_url: cleanUniv,
          stream_ref: record.streamRef || '',
          title: record.title || '',
          updated_at: record.updatedAt || Date.now(),
        }),
      });
    } catch {
      // Continue to server ingest
    }
  }

  // 2. Ingest to server stream cache
  try {
    const res = await fetch('/api/stream/ingest', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'ait-stream-key-2026',
      },
      body: JSON.stringify({
        id: cleanId,
        universalUrl: cleanUniv,
        streamUrl: cleanStream,
        title: record.title,
      }),
    });
    if (res.ok) {
      const respData = (await res.json().catch(() => ({}))) as {
        streams?: Array<{ streamRef?: string }>;
      };
      if (respData.streams?.[0]?.streamRef) {
        entry.streamRef = respData.streams[0].streamRef;
        setCachedStream(cleanId, entry, cleanUniv);
      }
      return true;
    }
  } catch {
    // Ingest fallback
  }

  return true;
}
