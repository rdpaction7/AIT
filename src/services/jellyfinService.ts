import { safeParseJsonResponse } from '../lib/safeJson';
import type { JellyfinSession, MediaCategory, MediaItem } from '../types';

function buildEmbyAuthHeader(token?: string): string {
  const base = 'MediaBrowser Client="Luffi", Device="Web", DeviceId="luffi-web-client", Version="1.0.0"';
  return token ? `${base}, Token="${token}"` : base;
}

async function jellyfinRequest<T>(
  serverUrl: string,
  apiPath: string,
  method: 'GET' | 'POST' = 'GET',
  accessToken?: string,
  body?: unknown
): Promise<T> {
  const cleanServer = serverUrl.trim().replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Emby-Authorization': buildEmbyAuthHeader(accessToken),
  };
  if (accessToken) {
    headers['X-Emby-Token'] = accessToken;
  }

  // Try direct browser fetch first (works for LAN / CORS-enabled Jellyfin servers)
  try {
    const directRes = await fetch(`${cleanServer}${apiPath}`, {
      method,
      headers,
      body: method === 'POST' && body ? JSON.stringify(body) : undefined,
    });
    if (directRes.ok) {
      return (await directRes.json()) as T;
    }
    const errText = await directRes.text();
    throw new Error(`Jellyfin returned ${directRes.status}: ${errText.slice(0, 150)}`);
  } catch (directErr) {
    // If CORS or network blocked direct browser access, route public servers via Express proxy
    const proxyRes = await fetch('/api/jellyfin/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverUrl: cleanServer,
        apiPath,
        method,
        headers,
        body,
      }),
    });
    const data = await safeParseJsonResponse<T & { error?: string }>(
      proxyRes,
      'Unable to reach Jellyfin server.'
    );
    if (!proxyRes.ok) {
      const msg =
        data?.error ||
        (directErr instanceof Error ? directErr.message : 'Unable to reach Jellyfin server.');
      throw new Error(msg);
    }
    return data as T;
  }
}

export async function authenticateJellyfin(
  serverUrl: string,
  username: string,
  password: string
): Promise<JellyfinSession> {
  const cleanServer = serverUrl.trim().replace(/\/+$/, '');
  if (!cleanServer) {
    throw new Error('Enter a valid Jellyfin server URL.');
  }

  const authResp = await jellyfinRequest<{
    AccessToken?: string;
    User?: { Id?: string; Name?: string };
    ServerId?: string;
  }>(cleanServer, '/Users/AuthenticateByName', 'POST', undefined, {
    Username: username.trim(),
    Pw: password,
  });

  if (!authResp.AccessToken || !authResp.User?.Id) {
    throw new Error('Jellyfin authentication did not return a valid session token.');
  }

  let serverName = 'Jellyfin Server';
  try {
    const sysInfo = await jellyfinRequest<{ ServerName?: string }>(
      cleanServer,
      '/System/Info/Public',
      'GET'
    );
    if (sysInfo.ServerName) serverName = sysInfo.ServerName;
  } catch {
    // Non-fatal
  }

  return {
    serverUrl: cleanServer,
    username: authResp.User.Name || username.trim(),
    jellyfinUserId: authResp.User.Id,
    serverName,
    accessToken: authResp.AccessToken,
  };
}

interface JellyfinRawItem {
  Id: string;
  Name?: string;
  Overview?: string;
  Type?: string;
  Genres?: string[];
  ProductionYear?: number;
  RunTimeTicks?: number;
  AlbumArtist?: string;
  Artists?: string[];
  Studios?: { Name?: string }[];
}

function mapJellyfinType(type?: string): MediaCategory {
  switch (type) {
    case 'Series':
    case 'Episode':
      return 'tv_show';
    case 'Audio':
    case 'MusicAlbum':
      return 'music';
    case 'Book':
      return 'pdf';
    default:
      return 'movie';
  }
}

export async function fetchJellyfinLibraryItems(session: JellyfinSession): Promise<MediaItem[]> {
  const data = await jellyfinRequest<{ Items?: JellyfinRawItem[] }>(
    session.serverUrl,
    `/Users/${encodeURIComponent(session.jellyfinUserId)}/Items?Recursive=true&Fields=Overview,Genres,ProductionYear,RunTimeTicks,Studios&IncludeItemTypes=Movie,Series,Audio,Book&Limit=80`,
    'GET',
    session.accessToken
  );

  const items = Array.isArray(data.Items) ? data.Items : [];
  return items.map((item) => {
    const category = mapJellyfinType(item.Type);
    const isAudio = category === 'music';
    const cleanBase = session.serverUrl.replace(/\/+$/, '');
    const streamUrl = isAudio
      ? `${cleanBase}/Audio/${encodeURIComponent(item.Id)}/stream?static=true&api_key=${encodeURIComponent(session.accessToken)}`
      : `${cleanBase}/Videos/${encodeURIComponent(item.Id)}/stream?static=true&api_key=${encodeURIComponent(session.accessToken)}`;

    const thumbnailUrl = `${cleanBase}/Items/${encodeURIComponent(item.Id)}/Images/Primary?maxWidth=600&quality=90`;

    return {
      id: `jf_${item.Id}`,
      jellyfinItemId: item.Id,
      isJellyfin: true,
      title: item.Name || 'Untitled Jellyfin Item',
      description: item.Overview || 'Streamed from your connected Jellyfin library.',
      category,
      genres: Array.isArray(item.Genres) ? item.Genres.slice(0, 6) : ['Jellyfin'],
      releaseYear: typeof item.ProductionYear === 'number' ? item.ProductionYear : null,
      thumbnailUrl,
      sourceType: 'jellyfin',
      streamRef: '',
      hasSubtitle: false,
      jellyfinStreamUrl: streamUrl,
      durationSeconds: item.RunTimeTicks ? Math.round(item.RunTimeTicks / 10_000_000) : null,
      authorOrCreator:
        item.AlbumArtist ||
        item.Artists?.[0] ||
        item.Studios?.[0]?.Name ||
        session.serverName,
      featured: false,
      viewCount: 0,
      createdBy: 'jellyfin',
    };
  });
}
