import { safeParseJsonResponse } from '../lib/safeJson';
import type { MediaCategory, MediaItem, NvidiaAiConfig } from '../types';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

async function callNvidiaChat(
  config: NvidiaAiConfig,
  messages: ChatMessage[],
  temperature = 0.2,
  maxTokens = 700
): Promise<string> {
  const payload = {
    endpoint: config.endpoint,
    model: config.model,
    apiKey: config.apiKey,
    messages,
    temperature,
    max_tokens: maxTokens,
  };

  let res: Response;
  try {
    res = await fetch('/api/nvidia/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Fallback to direct call if running without Express backend
    if (!config.apiKey || config.apiKey === 'YOUR_NVIDIA_API_KEY_HERE') {
      throw new Error(
        'NVIDIA API key is not configured. Update NVIDIA_AI_CONFIG inside src/App.tsx.'
      );
    }
    res = await fetch(config.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      }),
    });
  }

  const data = await safeParseJsonResponse<{
    error?: string;
    details?: { detail?: string; error?: { message?: string } };
    choices?: Array<{ message?: { content?: string } }>;
  }>(res, `NVIDIA API request failed (${res.status})`);
  if (!res.ok) {
    const detail =
      data?.error ||
      data?.details?.detail ||
      data?.details?.error?.message ||
      `NVIDIA API request failed (${res.status})`;
    throw new Error(String(detail));
  }

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('NVIDIA API returned an empty completion.');
  }
  return content.trim();
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface AiSearchResult {
  matchedIds: string[];
  interpretation: string;
  detectedCategory?: MediaCategory | 'all';
}

export async function aiSearchCatalog(
  config: NvidiaAiConfig,
  naturalQuery: string,
  catalog: MediaItem[]
): Promise<AiSearchResult> {
  const compactCatalog = catalog.slice(0, 80).map((item) => ({
    id: item.id,
    title: item.title,
    category: item.category,
    genres: item.genres,
    year: item.releaseYear,
    creator: item.authorOrCreator,
    summary: item.description.slice(0, 140),
  }));

  const reply = await callNvidiaChat(
    config,
    [
      {
        role: 'system',
        content:
          'You are the search intent parser for AIT (Alive Internet Theory). Given a user search query and a JSON catalog of real media items, return ONLY valid JSON with keys: "matchedIds" (array of matching item IDs ordered by relevance, empty array if none match), "interpretation" (1 concise sentence explaining the search intent), and "detectedCategory" (one of "all", "movie", "tv_show", "anime", "music", "course", "pdf"). Never invent IDs not present in the catalog.',
      },
      {
        role: 'user',
        content: `Query: "${naturalQuery}"\nCatalog: ${JSON.stringify(compactCatalog)}`,
      },
    ],
    0.1,
    500
  );

  const parsed = extractJsonObject(reply);
  if (!parsed) {
    throw new Error('Could not parse structured search response from NVIDIA AI.');
  }

  const validIds = new Set(catalog.map((c) => c.id));
  const matchedIds = Array.isArray(parsed.matchedIds)
    ? parsed.matchedIds.filter((id): id is string => typeof id === 'string' && validIds.has(id))
    : [];

  return {
    matchedIds,
    interpretation:
      typeof parsed.interpretation === 'string'
        ? parsed.interpretation
        : 'Natural language search applied.',
    detectedCategory:
      typeof parsed.detectedCategory === 'string'
        ? (parsed.detectedCategory as MediaCategory | 'all')
        : 'all',
  };
}

export async function aiGenerateDescription(
  config: NvidiaAiConfig,
  title: string,
  category: MediaCategory,
  extraNotes = ''
): Promise<string> {
  const reply = await callNvidiaChat(
    config,
    [
      {
        role: 'system',
        content:
          'Write a crisp, editorial 2-to-3 sentence media synopsis for a minimalist streaming platform. Return only plain text with no markdown or quotes.',
      },
      {
        role: 'user',
        content: `Title: ${title}\nCategory: ${category}\nNotes/Creator: ${extraNotes || 'None'}`,
      },
    ],
    0.4,
    250
  );
  return reply.replace(/^["']|["']$/g, '').trim();
}

export async function aiSuggestMetadata(
  config: NvidiaAiConfig,
  title: string,
  description: string
): Promise<{ category: MediaCategory; genres: string[] }> {
  const reply = await callNvidiaChat(
    config,
    [
      {
        role: 'system',
        content:
          'Classify the media item and suggest up to 4 concise genres. Return ONLY JSON: {"category": "movie"|"tv_show"|"anime"|"music"|"course"|"pdf", "genres": ["Genre1", "Genre2"]}.',
      },
      {
        role: 'user',
        content: `Title: ${title}\nDescription: ${description}`,
      },
    ],
    0.1,
    200
  );

  const parsed = extractJsonObject(reply);
  const validCategories: MediaCategory[] = ['movie', 'tv_show', 'anime', 'music', 'course', 'pdf'];
  const cat =
    typeof parsed?.category === 'string' && validCategories.includes(parsed.category as MediaCategory)
      ? (parsed.category as MediaCategory)
      : 'movie';
  const genres = Array.isArray(parsed?.genres)
    ? parsed.genres.filter((g): g is string => typeof g === 'string' && g.trim().length > 0).slice(0, 4)
    : [];

  return { category: cat, genres };
}

export async function aiRecommendMedia(
  config: NvidiaAiConfig,
  recentTitles: string[],
  catalog: MediaItem[]
): Promise<{ recommendedIds: string[]; rationale: string }> {
  if (catalog.length === 0) {
    return { recommendedIds: [], rationale: 'Add media items to receive AI recommendations.' };
  }
  const compactCatalog = catalog.slice(0, 60).map((item) => ({
    id: item.id,
    title: item.title,
    category: item.category,
    genres: item.genres,
  }));

  const reply = await callNvidiaChat(
    config,
    [
      {
        role: 'system',
        content:
          'Recommend up to 6 items from the given catalog based on the user history. Return ONLY JSON: {"recommendedIds": ["id1", ...], "rationale": "1 short sentence"}. Never invent IDs.',
      },
      {
        role: 'user',
        content: `Recent history: ${JSON.stringify(recentTitles)}\nCatalog: ${JSON.stringify(compactCatalog)}`,
      },
    ],
    0.2,
    300
  );

  const parsed = extractJsonObject(reply);
  const validIds = new Set(catalog.map((c) => c.id));
  const recommendedIds = Array.isArray(parsed?.recommendedIds)
    ? parsed.recommendedIds.filter((id): id is string => typeof id === 'string' && validIds.has(id))
    : [];

  return {
    recommendedIds,
    rationale: typeof parsed?.rationale === 'string' ? parsed.rationale : '',
  };
}
