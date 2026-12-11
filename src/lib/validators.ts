import type { MediaCategory, TopFilterPill } from '../types';

export function normalizeHttpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?:[:/?#]|$)/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  const trimmed = normalizeHttpUrl(rawUrl);
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function sanitizeUrlOrEmpty(rawUrl: string, maxLen = 8192): string {
  const trimmed = normalizeHttpUrl(rawUrl).slice(0, maxLen);
  if (!trimmed) return '';
  return isSafeHttpUrl(trimmed) ? trimmed : '';
}

export function extractReadableError(err: unknown, fallback = 'Operation failed.'): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : fallback;
  const trimmed = (raw || fallback).trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: string; operationType?: string; path?: string };
      if (parsed?.error) {
        if (parsed.error.toLowerCase().includes('missing or insufficient permissions')) {
          return `Permission denied on ${parsed.path || 'database'}. Verify you are signed in with your verified admin account.`;
        }
        return parsed.error;
      }
    } catch {
      // keep trimmed message
    }
  }
  return trimmed || fallback;
}

export function clampString(value: string, maxLen: number): string {
  return value.trim().slice(0, maxLen);
}

export function generateSafeId(prefix = 'id'): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const ts = Date.now().toString(36);
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'id';
  return `${cleanPrefix}_${ts}_${rand}`;
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

export function normalizeMediaTitleKey(title: string): string {
  return (title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatCompactNumber(value: number | null | undefined): string {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return '0';
  const sign = num < 0 ? '-' : '';
  const abs = Math.abs(num);
  if (abs < 1000) {
    return `${sign}${Math.round(abs)}`;
  }

  const units: { threshold: number; suffix: string }[] = [
    { threshold: 1e12, suffix: 'Tril' },
    { threshold: 1e9, suffix: 'Bil' },
    { threshold: 1e6, suffix: 'Mil' },
    { threshold: 1e3, suffix: 'K' },
  ];

  for (let i = 0; i < units.length; i++) {
    const { threshold, suffix } = units[i];
    if (abs >= threshold) {
      const scaled = abs / threshold;
      const rounded = scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10;
      if (rounded >= 1000 && i > 0) {
        return `${sign}1${units[i - 1].suffix}`;
      }
      return `${sign}${rounded}${suffix}`;
    }
  }
  return `${sign}${Math.round(abs)}`;
}

export function categoryLabel(cat: MediaCategory | 'videos' | 'all'): string {
  switch (cat) {
    case 'movie':
      return 'Movie';
    case 'tv_show':
      return 'TV Show';
    case 'anime':
      return 'Anime';
    case 'music':
      return 'Music';
    case 'course':
      return 'Course';
    case 'pdf':
      return 'PDF';
    case 'videos':
      return 'Videos';
    case 'all':
      return 'All';
  }
}

export function categoryPluralLabel(cat: MediaCategory | 'videos' | 'all'): string {
  switch (cat) {
    case 'movie':
      return 'Movies';
    case 'tv_show':
      return 'TV Shows';
    case 'anime':
      return 'Anime';
    case 'music':
      return 'Music';
    case 'course':
      return 'Courses';
    case 'pdf':
      return 'PDFs';
    case 'videos':
      return 'Videos';
    case 'all':
      return 'All';
  }
}

export function matchesTopPill(cat: MediaCategory, pill: TopFilterPill): boolean {
  if (pill === 'all') return true;
  if (pill === 'videos') return cat === 'movie' || cat === 'tv_show' || cat === 'anime';
  if (pill === 'music') return cat === 'music';
  if (pill === 'courses') return cat === 'course';
  if (pill === 'pdfs') return cat === 'pdf';
  return true;
}

/**
 * Converts common authorised share URLs (YouTube, Vimeo, Google Drive preview, Archive.org)
 * into safe embed URLs when an admin pastes a watch link into the embed field.
 */
export function normalizeEmbedUrl(rawUrl: string): string {
  const safe = sanitizeUrlOrEmpty(rawUrl);
  if (!safe) return '';
  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase();

    if (host.includes('youtube.com')) {
      const v = parsed.searchParams.get('v');
      if (v) return `https://www.youtube.com/embed/${encodeURIComponent(v)}`;
      if (parsed.pathname.startsWith('/embed/')) return safe;
    }
    if (host === 'youtu.be') {
      const id = parsed.pathname.replace(/^\//, '');
      if (id) return `https://www.youtube.com/embed/${encodeURIComponent(id)}`;
    }
    if (host === 'vimeo.com') {
      const id = parsed.pathname.replace(/^\//, '').split('/')[0];
      if (/^\d+$/.test(id)) return `https://player.vimeo.com/video/${id}`;
    }
    if (host === 'drive.google.com' && parsed.pathname.includes('/view')) {
      return safe.replace(/\/view(\?.*)?$/, '/preview');
    }
    return safe;
  } catch {
    return safe;
  }
}
