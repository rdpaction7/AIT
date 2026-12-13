import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Edit3,
  Film,
  Plus,
  Radiation,
  RefreshCw,
  Sparkles,
  Star,
  Trash2,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  DEFAULT_HOMEPAGE_SECTIONS,
  deleteCategory,
  deleteExternalSource,
  deleteMediaItem,
  fetchAllMedia,
  fetchAllUsersAdmin,
  fetchMediaSourceSecret,
  isVerifiedAdminEmail,
  saveCategory,
  saveExternalSource,
  saveHomepageConfig,
  saveMediaItem,
  setRadioactiveEventStatus,
  syncGenreCategories,
  toggleMediaFeaturedStatus,
} from '../services/firestoreService';
import {
  fetchOmdbDetails,
  lookupTmdbAutoMagicAdmin,
  parseImdbInput,
} from '../services/omdbService';
import {
  ensureRequestedUniversalMovies,
  getBundledCatalogItems,
  loadFullCatalogAsync,
  mergeCatalogWithFirestore,
} from '../services/universalSeed';
import {
  authenticateJellyfin,
  fetchJellyfinLibraryItems,
} from '../services/jellyfinService';
import {
  categoryLabel,
  categoryPluralLabel,
  extractReadableError,
  formatCompactNumber,
  normalizeMediaTitleKey,
} from '../lib/validators';
import type {
  CategoryItem,
  ExternalSource,
  ExternalSourceKind,
  HomepageConfig,
  MediaCategory,
  MediaItem,
  MediaSourceType,
  NvidiaAiConfig,
  OmdbApiConfig,
  UserProfile,
} from '../types';
import { CustomSelect } from './CustomSelect';
import { AdminPremiumManager } from './AdminPremiumManager';

interface AdminPanelViewProps {
  user: User | null;
  catalog: MediaItem[];
  categories: CategoryItem[];
  externalSources: ExternalSource[];
  homepageConfig: HomepageConfig;
  aiConfig: NvidiaAiConfig;
  omdbConfig?: OmdbApiConfig;
  expectedCounts?: Record<MediaCategory | 'videos', number>;
  fullCatalogLoaded?: boolean;
  onBack: () => void;
  onRefreshData: () => Promise<void>;
  initialSection?: string;
}

type AdminSection = 'overview' | 'content' | 'premium' | 'categories' | 'homepage' | 'sources' | 'users';
type PublishMode = 'tmdb' | 'manual';

const ALL_CATEGORIES: MediaCategory[] = ['movie', 'tv_show', 'anime', 'music', 'course', 'pdf'];

const SECTION_LABELS: Record<string, string> = {
  featured: 'Featured',
  continue_watching: 'Continue Watching',
  recently_added: 'Recently Added',
  trending: 'Trending',
  recommended: 'Recommended for You',
  movie: 'Movies',
  tv_show: 'TV Shows',
  anime: 'Anime',
  music: 'Music',
  course: 'Courses',
  pdf: 'PDFs',
};

const SOURCE_KIND_OPTIONS: { value: ExternalSourceKind; label: string }[] = [
  { value: 'omdb_embed', label: 'IMDb / OMDb Provider Template' },
  { value: 'provider', label: 'Provider' },
  { value: 'embed', label: 'Video Embed' },
  { value: 'direct_video', label: 'Direct Video' },
  { value: 'audio', label: 'Audio Source' },
  { value: 'pdf', label: 'PDF Repository' },
  { value: 'jellyfin', label: 'Jellyfin' },
];

const TMDB_CATEGORY_OPTIONS: { value: 'auto' | 'movie' | 'tv_show' | 'anime'; label: string }[] = [
  { value: 'auto', label: 'Auto Detect' },
  { value: 'movie', label: 'Movie' },
  { value: 'tv_show', label: 'TV Show / Series' },
  { value: 'anime', label: 'Anime' },
];

const MANUAL_CATEGORY_OPTIONS: { value: MediaCategory; label: string }[] = [
  { value: 'movie', label: 'Movie' },
  { value: 'tv_show', label: 'TV Show' },
  { value: 'anime', label: 'Anime' },
  { value: 'music', label: 'Music' },
  { value: 'course', label: 'Course' },
  { value: 'pdf', label: 'PDF Document' },
];

const MANUAL_SOURCE_OPTIONS: { value: 'direct' | 'embed' | 'pdf'; label: string }[] = [
  { value: 'direct', label: 'Direct Media / Audio File URL' },
  { value: 'embed', label: 'Embed Player URL' },
  { value: 'pdf', label: 'PDF Document URL' },
];

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.includes('.');
  } catch {
    return false;
  }
}

export const AdminPanelView: React.FC<AdminPanelViewProps> = ({
  user,
  catalog: initialCatalog,
  categories,
  externalSources,
  homepageConfig,
  aiConfig: _aiConfig,
  omdbConfig: _omdbConfig,
  expectedCounts,
  fullCatalogLoaded = false,
  onBack,
  onRefreshData: onParentRefreshData,
  initialSection,
}) => {
  const [fullCatalog, setFullCatalog] = useState<MediaItem[] | null>(null);
  const catalog = fullCatalog ?? initialCatalog;
  const [section, setSection] = useState<AdminSection>(
    () => (initialSection as AdminSection) || 'overview'
  );
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Content Publisher state
  const [publishMode, setPublishMode] = useState<PublishMode>('tmdb');
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [editingIsBundled, setEditingIsBundled] = useState(false);

  // TMDB Auto-Magic state
  const [tmdbInput, setTmdbInput] = useState('');
  const [tmdbCategoryHint, setTmdbCategoryHint] = useState<'auto' | 'movie' | 'tv_show' | 'anime'>('auto');
  const [tmdbBusy, setTmdbBusy] = useState(false);
  const [tmdbSeasonsSummary, setTmdbSeasonsSummary] = useState<number>(0);
  const [tmdbEpisodesSummary, setTmdbEpisodesSummary] = useState<number | null>(null);
  const lastAutoTmdbKeyRef = useRef<string>('');

  // Shared Metadata & Manual URL fields
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<MediaCategory>('movie');
  const [genresText, setGenresText] = useState('');
  const [releaseYear, setReleaseYear] = useState('');
  const [thumbnailUrl, setThumbnailUrl] = useState('');
  const [sourceType, setSourceType] = useState<MediaSourceType>('direct');
  const [sourceUrlInput, setSourceUrlInput] = useState('');
  const [subtitleUrl, setSubtitleUrl] = useState('');
  const [durationSeconds, setDurationSeconds] = useState('');
  const [authorOrCreator, setAuthorOrCreator] = useState('');
  const [externalSourceId, setExternalSourceId] = useState('');
  const [imdbId, setImdbId] = useState('');
  const [tmdbId, setTmdbId] = useState<number | null>(null);
  const [tmdbMediaType, setTmdbMediaType] = useState<'movie' | 'tv' | ''>('');
  const [featured, setFeatured] = useState(false);

  // Secondary OMDb autofill helper (for Custom/Manual mode)
  const [omdbInput, setOmdbInput] = useState('');
  const [omdbBusy, setOmdbBusy] = useState(false);
  const lastAutoFetchedOmdbRef = useRef<string>('');

  // Catalog table filter
  const [catalogSearch, setCatalogSearch] = useState('');
  const [catalogVisibleCount, setCatalogVisibleCount] = useState(50);

  // Homepage Quick Featured filter
  const [featuredSearch, setFeaturedSearch] = useState('');

  // Categories form
  const [catName, setCatName] = useState('');
  const [catMediaType, setCatMediaType] = useState<CategoryItem['mediaType']>('all');

  // External sources form & Jellyfin publish helper
  const [srcName, setSrcName] = useState('');
  const [srcBaseUrl, setSrcBaseUrl] = useState('');
  const [srcKind, setSrcKind] = useState<ExternalSourceKind>('omdb_embed');
  const [srcNotes, setSrcNotes] = useState('');
  const [publishingJellyfinSource, setPublishingJellyfinSource] = useState<ExternalSource | null>(null);
  const [jfAdminUser, setJfAdminUser] = useState('');
  const [jfAdminPass, setJfAdminPass] = useState('');

  // Homepage section order/enabled
  const [enabledSections, setEnabledSections] = useState<string[]>(
    homepageConfig.enabledSections?.length
      ? homepageConfig.enabledSections
      : DEFAULT_HOMEPAGE_SECTIONS
  );

  // Users
  const [usersList, setUsersList] = useState<UserProfile[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [copiedUid, setCopiedUid] = useState<string | null>(null);

  const handleCopyUid = async (uid: string) => {
    try {
      await navigator.clipboard.writeText(uid);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = uid;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    setCopiedUid(uid);
    setTimeout(() => setCopiedUid((prev) => (prev === uid ? null : prev)), 1800);
  };

  const authorized = isVerifiedAdminEmail(user);

  const onRefreshData = async () => {
    await Promise.all([
      onParentRefreshData(),
      authorized
        ? Promise.all([loadFullCatalogAsync(), fetchAllMedia(6000, true)])
            .then(([fullList, fsItems]) =>
              setFullCatalog(mergeCatalogWithFirestore(fullList, fsItems))
            )
            .catch(() => {})
        : Promise.resolve(),
    ]);
  };

  useEffect(() => {
    if (!authorized) return;
    let active = true;
    Promise.all([loadFullCatalogAsync(), fetchAllMedia(6000).catch(() => [] as MediaItem[])])
      .then(([fullList, fsItems]) => {
        if (active) {
          setFullCatalog(mergeCatalogWithFirestore(fullList, fsItems));
        }
      })
      .catch(() => {
        if (active) {
          setFullCatalog(getBundledCatalogItems());
        }
      });
    return () => {
      active = false;
    };
  }, [authorized]);

  const selectSection = (nextSection: AdminSection) => {
    setSection(nextSection);
    if (typeof window !== 'undefined') {
      const targetPath = nextSection === 'overview' ? '/admin' : `/admin/${nextSection}`;
      if (window.location.pathname !== targetPath) {
        window.history.replaceState(null, '', targetPath);
      }
    }
  };

  useEffect(() => {
    const valid: AdminSection[] = [
      'overview',
      'content',
      'premium',
      'categories',
      'homepage',
      'sources',
      'users',
    ];
    if (initialSection && valid.includes(initialSection as AdminSection)) {
      setSection(initialSection as AdminSection);
    }
  }, [initialSection]);

  useEffect(() => {
    setEnabledSections(
      homepageConfig.enabledSections?.length
        ? homepageConfig.enabledSections
        : DEFAULT_HOMEPAGE_SECTIONS
    );
  }, [homepageConfig]);

  useEffect(() => {
    if (!authorized || (section !== 'users' && section !== 'overview')) return;
    setLoadingUsers(true);
    fetchAllUsersAdmin()
      .then((list) => setUsersList(list))
      .catch((err) => setErrorMsg(err instanceof Error ? err.message : 'Failed to load users.'))
      .finally(() => setLoadingUsers(false));
  }, [authorized, section]);

  const stats = useMemo(() => {
    const byCategory: Record<MediaCategory, number> = {
      movie: 0,
      tv_show: 0,
      anime: 0,
      music: 0,
      course: 0,
      pdf: 0,
    };
    let totalViews = 0;
    let featuredCount = 0;
    for (const item of catalog) {
      byCategory[item.category] = (byCategory[item.category] || 0) + 1;
      totalViews += item.viewCount || 0;
      if (item.featured) featuredCount += 1;
    }
    const effectiveLoaded = fullCatalogLoaded || Boolean(fullCatalog);
    if (!effectiveLoaded && expectedCounts) {
      for (const cat of ALL_CATEGORIES) {
        byCategory[cat] = Math.max(byCategory[cat], expectedCounts[cat] || 0);
      }
    }
    const totalItems =
      !effectiveLoaded && expectedCounts
        ? ALL_CATEGORIES.reduce((sum, c) => sum + byCategory[c], 0)
        : catalog.length;
    return {
      totalItems,
      byCategory,
      totalViews,
      featuredCount,
      totalUsers: usersList.length,
      totalSources: externalSources.length,
    };
  }, [catalog, expectedCounts, fullCatalogLoaded, fullCatalog, usersList.length, externalSources.length]);

  const catMediaTypeOptions = useMemo(
    () => [
      { value: 'all', label: 'All Media Types' },
      ...ALL_CATEGORIES.map((c) => ({ value: c, label: categoryPluralLabel(c) })),
    ],
    []
  );

  const catalogDuplicateIndex = useMemo(() => {
    const byTmdb = new Map<number, MediaItem[]>();
    const byImdb = new Map<string, MediaItem[]>();
    const byTitle = new Map<string, MediaItem[]>();
    for (const item of catalog) {
      if (item.tmdbId) {
        const list = byTmdb.get(item.tmdbId);
        if (list) list.push(item);
        else byTmdb.set(item.tmdbId, [item]);
      }
      const imdbNorm = (item.imdbId || '').trim().toLowerCase();
      if (imdbNorm) {
        const list = byImdb.get(imdbNorm);
        if (list) list.push(item);
        else byImdb.set(imdbNorm, [item]);
      }
      const tKey = normalizeMediaTitleKey(item.title);
      if (tKey) {
        const list = byTitle.get(tKey);
        if (list) list.push(item);
        else byTitle.set(tKey, [item]);
      }
    }
    return { byTmdb, byImdb, byTitle };
  }, [catalog]);

  if (!authorized || !user) {
    return (
      <div className="space-y-6">
        <button
          type="button"
          onClick={onBack}
          className="min-w-[44px] min-h-[44px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900"
          aria-label="Go back"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="border border-neutral-800 rounded-2xl p-8 text-center">
          <h1 className="text-xl font-semibold text-white mb-2">Admin Access Restricted</h1>
          <p className="text-sm text-neutral-400">
            This dashboard is restricted to the verified administrator account.
          </p>
        </div>
      </div>
    );
  }

  const resetContentForm = () => {
    setEditingId(undefined);
    setEditingIsBundled(false);
    setTmdbInput('');
    setTmdbCategoryHint('auto');
    setTmdbSeasonsSummary(0);
    setTmdbEpisodesSummary(null);
    lastAutoTmdbKeyRef.current = '';
    setTitle('');
    setDescription('');
    setCategory('movie');
    setGenresText('');
    setReleaseYear('');
    setThumbnailUrl('');
    setSourceType('direct');
    setSourceUrlInput('');
    setSubtitleUrl('');
    setDurationSeconds('');
    setAuthorOrCreator('');
    setExternalSourceId('');
    setImdbId('');
    setTmdbId(null);
    setTmdbMediaType('');
    setOmdbInput('');
    lastAutoFetchedOmdbRef.current = '';
    setFeatured(false);
  };

  const formatAlreadyExistsError = (existing: MediaItem): string => {
    const kind =
      existing.category === 'movie'
        ? 'Movie'
        : existing.category === 'tv_show'
        ? 'TV Series'
        : existing.category === 'anime'
        ? 'Anime'
        : categoryLabel(existing.category);
    const yearStr = existing.releaseYear ? ` (${existing.releaseYear})` : '';
    const idTag = existing.tmdbId
      ? ` [TMDB #${existing.tmdbId}]`
      : existing.imdbId
      ? ` [${existing.imdbId}]`
      : '';
    return `${kind} already exists in catalog: "${existing.title}"${yearStr}${idTag}.`;
  };

  const findExistingInCatalog = async (params: {
    tmdbId?: number | null;
    imdbId?: string | null;
    title?: string | null;
    releaseYear?: number | null;
    categoryHint?: 'auto' | MediaCategory;
    mediaTypeHint?: 'movie' | 'tv' | '';
    excludeId?: string;
    allowDifferentIdsForRemake?: boolean;
  }): Promise<MediaItem | null> => {
    let sourceCatalog = catalog;
    if (!fullCatalog) {
      try {
        const fullList = await loadFullCatalogAsync();
        if (fullList.length > catalog.length) {
          sourceCatalog = mergeCatalogWithFirestore(
            fullList,
            catalog.filter((m) => m.createdBy !== 'system')
          );
          setFullCatalog(sourceCatalog);
        }
      } catch {
        // fallback to current catalog
      }
    }

    const useLiveIndex = sourceCatalog === catalog;
    const catHint = params.categoryHint && params.categoryHint !== 'auto' ? params.categoryHint : undefined;
    const mediaType = params.mediaTypeHint || '';

    const matchesFilter = (item: MediaItem, relaxed = false): boolean => {
      if (params.excludeId && item.id === params.excludeId) return false;
      if (catHint) {
        if (item.category === catHint) return true;
        if (!relaxed) return false;
      }
      if (mediaType === 'movie') return item.category === 'movie' || item.tmdbMediaType === 'movie';
      if (mediaType === 'tv') return item.category === 'tv_show' || item.category === 'anime' || item.tmdbMediaType === 'tv';
      return true;
    };

    const getByTmdb = (id: number): MediaItem[] =>
      useLiveIndex
        ? catalogDuplicateIndex.byTmdb.get(id) || []
        : sourceCatalog.filter((m) => m.tmdbId === id);

    const getByImdb = (imdb: string): MediaItem[] =>
      useLiveIndex
        ? catalogDuplicateIndex.byImdb.get(imdb) || []
        : sourceCatalog.filter((m) => (m.imdbId || '').trim().toLowerCase() === imdb);

    const getByTitle = (tKey: string): MediaItem[] =>
      useLiveIndex
        ? catalogDuplicateIndex.byTitle.get(tKey) || []
        : sourceCatalog.filter((m) => normalizeMediaTitleKey(m.title) === tKey);

    if (params.tmdbId) {
      const candidates = getByTmdb(params.tmdbId);
      const exact = candidates.find((c) => matchesFilter(c, false));
      if (exact) return exact;
    }

    const cleanImdb = (params.imdbId || '').trim().toLowerCase();
    if (cleanImdb) {
      const candidates = getByImdb(cleanImdb);
      const exact = candidates.find((c) => matchesFilter(c, false)) || candidates.find((c) => matchesFilter(c, true));
      if (exact) return exact;
    }

    const cleanTitleKey = normalizeMediaTitleKey(params.title || '');
    if (cleanTitleKey) {
      const candidates = getByTitle(cleanTitleKey);
      for (const c of candidates) {
        if (!matchesFilter(c, false)) continue;
        if (params.allowDifferentIdsForRemake) {
          const sameTmdb = params.tmdbId && c.tmdbId && params.tmdbId === c.tmdbId;
          const sameImdb = cleanImdb && c.imdbId && cleanImdb === c.imdbId.trim().toLowerCase();
          const diffTmdb = params.tmdbId && c.tmdbId && params.tmdbId !== c.tmdbId;
          const diffImdb = cleanImdb && c.imdbId && cleanImdb !== c.imdbId.trim().toLowerCase();
          const diffYear =
            params.releaseYear && c.releaseYear && Math.abs(params.releaseYear - c.releaseYear) >= 1;
          if (!sameTmdb && !sameImdb && (diffTmdb || diffImdb || diffYear)) {
            continue;
          }
        }
        return c;
      }
    }

    return null;
  };

  const parseTmdbRawForPreCheck = (
    rawInput: string
  ): { tmdbId?: number; mediaTypeHint?: 'movie' | 'tv'; imdbId?: string; title?: string } => {
    const clean = rawInput.trim();
    const urlMatch = clean.match(/themoviedb\.org\/(movie|tv)\/(\d+)/i);
    if (urlMatch) {
      return {
        mediaTypeHint: urlMatch[1].toLowerCase() as 'movie' | 'tv',
        tmdbId: Number(urlMatch[2]) || undefined,
      };
    }
    const numericMatch = clean.match(/^(\d{1,10})$/);
    if (numericMatch) {
      return { tmdbId: Number(numericMatch[1]) || undefined };
    }
    const imdbMatch = clean.match(/(?:imdb\.com\/title\/)?(tt\d{5,12})/i);
    if (imdbMatch) {
      return { imdbId: imdbMatch[1].toLowerCase() };
    }
    return { title: clean };
  };

  const runTmdbAutoMagicLookup = async (
    rawInput: string,
    hint: 'auto' | 'movie' | 'tv_show' | 'anime' = tmdbCategoryHint,
    force = false
  ) => {
    const clean = rawInput.trim();
    if (!clean) return;
    const key = `${clean.toLowerCase()}::${hint}`;
    if (!force && lastAutoTmdbKeyRef.current === key) return;
    lastAutoTmdbKeyRef.current = key;

    setTmdbBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      // Pre-check existing catalog BEFORE fetching from TMDB
      if (!editingId && !editingIsBundled) {
        const parsed = parseTmdbRawForPreCheck(clean);
        const existing = await findExistingInCatalog({
          tmdbId: parsed.tmdbId,
          imdbId: parsed.imdbId,
          title: parsed.title,
          categoryHint: hint,
          mediaTypeHint: parsed.mediaTypeHint || '',
        });
        if (existing) {
          setErrorMsg(formatAlreadyExistsError(existing));
          return;
        }
      }

      const res = await lookupTmdbAutoMagicAdmin(clean, hint);

      // Post-lookup check in case a search phrase resolved to an existing TMDB/IMDb ID
      if (!editingId && !editingIsBundled) {
        const existingAfter = await findExistingInCatalog({
          tmdbId: res.tmdbId,
          imdbId: res.imdbId,
          title: res.title,
          releaseYear: res.releaseYear,
          categoryHint: res.category,
          mediaTypeHint: res.tmdbMediaType,
          allowDifferentIdsForRemake: true,
        });
        if (existingAfter) {
          setErrorMsg(formatAlreadyExistsError(existingAfter));
          return;
        }
      }

      setTmdbId(res.tmdbId);
      setTmdbMediaType(res.tmdbMediaType);
      setImdbId(res.imdbId || '');
      setTitle(res.title || '');
      setDescription(res.description || '');
      setCategory(res.category || 'movie');
      setGenresText((res.genres || []).join(', '));
      setReleaseYear(res.releaseYear ? String(res.releaseYear) : '');
      setThumbnailUrl(res.posterUrl || '');
      setAuthorOrCreator(res.authorOrCreator || '');
      setDurationSeconds(res.durationSeconds ? String(res.durationSeconds) : '');
      setTmdbSeasonsSummary(res.totalSeasons || 0);
      setTmdbEpisodesSummary(res.totalEpisodes ?? null);
      setSourceType('direct');
    } catch (err) {
      setErrorMsg(extractReadableError(err, 'TMDB Auto-Magic lookup failed.'));
    } finally {
      setTmdbBusy(false);
    }
  };

  // Auto-trigger TMDB Auto-Magic when admin enters numeric TMDB ID or URL
  useEffect(() => {
    if (publishMode !== 'tmdb' || editingId || editingIsBundled) return;
    const trimmed = tmdbInput.trim();
    if (!trimmed) return;
    const looksLikeIdOrUrl = /^\d{1,10}$/.test(trimmed) || /themoviedb\.org\//i.test(trimmed);
    if (!looksLikeIdOrUrl) return;

    const timer = setTimeout(() => {
      void runTmdbAutoMagicLookup(trimmed, tmdbCategoryHint, false);
    }, 450);
    return () => clearTimeout(timer);
  }, [tmdbInput, tmdbCategoryHint, publishMode, editingId, editingIsBundled]);

  const runOmdbFetch = async (rawInput: string, force = false) => {
    const parsed = parseImdbInput(rawInput);
    if (!parsed) return;
    const key = parsed.imdbId ? `id:${parsed.imdbId}` : `title:${(parsed.title || '').toLowerCase()}`;
    if (!force && lastAutoFetchedOmdbRef.current === key) return;
    lastAutoFetchedOmdbRef.current = key;

    setOmdbBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      // Pre-check existing catalog BEFORE fetching from OMDb
      if (!editingId && !editingIsBundled) {
        const existing = await findExistingInCatalog({
          imdbId: parsed.imdbId,
          title: parsed.title,
          categoryHint: 'auto',
        });
        if (existing) {
          setErrorMsg(formatAlreadyExistsError(existing));
          return;
        }
      }

      const details = await fetchOmdbDetails({
        imdbId: parsed.imdbId,
        title: parsed.title,
      });

      if (!editingId && !editingIsBundled) {
        const existingAfter = await findExistingInCatalog({
          imdbId: details.imdbId || parsed.imdbId,
          title: details.title,
          releaseYear: details.releaseYear,
          categoryHint: details.category || 'movie',
          allowDifferentIdsForRemake: true,
        });
        if (existingAfter) {
          setErrorMsg(formatAlreadyExistsError(existingAfter));
          return;
        }
      }

      setTitle(details.title);
      setDescription(details.description || '');
      setCategory(details.category || 'movie');
      setGenresText((details.genres || []).join(', '));
      setReleaseYear(details.releaseYear ? String(details.releaseYear) : '');
      setDurationSeconds(details.durationSeconds ? String(details.durationSeconds) : '');
      setAuthorOrCreator(details.authorOrCreator || '');
      setImdbId(details.imdbId || parsed.imdbId || '');
      if (details.posterUrl) {
        setThumbnailUrl(details.posterUrl);
      }
    } catch (err) {
      setErrorMsg(extractReadableError(err, 'OMDb metadata fetch failed.'));
    } finally {
      setOmdbBusy(false);
    }
  };

  useEffect(() => {
    if (publishMode !== 'manual' || editingId || editingIsBundled) return;
    const trimmed = omdbInput.trim();
    if (!trimmed) return;
    const parsed = parseImdbInput(trimmed);
    if (!parsed?.imdbId && (!parsed?.title || parsed.title.length < 2)) return;

    const timer = setTimeout(() => {
      void runOmdbFetch(trimmed);
    }, 450);
    return () => clearTimeout(timer);
  }, [omdbInput, publishMode, editingId, editingIsBundled]);

  const startEditItem = async (item: MediaItem) => {
    setErrorMsg(null);
    const isSystemBundled = item.createdBy === 'system';
    setEditingId(isSystemBundled ? undefined : item.id);
    setEditingIsBundled(isSystemBundled);
    setPublishMode(item.tmdbId ? 'tmdb' : 'manual');
    setTitle(item.title);
    setDescription(item.description);
    setCategory(item.category);
    setGenresText(item.genres.join(', '));
    setReleaseYear(item.releaseYear ? String(item.releaseYear) : '');
    setThumbnailUrl(item.thumbnailUrl);
    setSourceType(item.sourceType === 'embed' ? 'embed' : item.sourceType === 'pdf' ? 'pdf' : 'direct');
    setDurationSeconds(item.durationSeconds && item.durationSeconds < 86400 ? String(item.durationSeconds) : '');
    setAuthorOrCreator(item.authorOrCreator);
    setImdbId(item.imdbId || '');
    setTmdbId(item.tmdbId ?? null);
    setTmdbMediaType(item.tmdbMediaType ?? '');
    setTmdbInput(item.tmdbId ? String(item.tmdbId) : '');
    setTmdbCategoryHint(
      item.category === 'movie' || item.category === 'tv_show' || item.category === 'anime'
        ? item.category
        : 'auto'
    );
    setOmdbInput(item.imdbId || item.title || '');
    lastAutoTmdbKeyRef.current = item.tmdbId ? `${item.tmdbId}::${item.category}` : '';
    setFeatured(item.featured);
    setSection('content');
    window.scrollTo({ top: 0, behavior: 'smooth' });

    if (!isSystemBundled) {
      try {
        const secret = await fetchMediaSourceSecret(item.id).catch(() => null);
        if (item.sourceType === 'embed') {
          setSourceUrlInput(secret?.embedUrl || '');
        } else {
          setSourceUrlInput(secret?.mediaUrl || '');
        }
        setSubtitleUrl(secret?.subtitleUrl || '');
        setExternalSourceId(secret?.externalSourceId || '');
        if (secret?.mediaUrl || secret?.embedUrl) {
          setPublishMode('manual');
        }
      } catch {
        setSourceUrlInput('');
        setSubtitleUrl('');
        setExternalSourceId('');
      }
    } else {
      setSourceUrlInput('');
      setSubtitleUrl('');
      setExternalSourceId('');
    }
  };

  const publishMediaItem = async () => {
    if (publishMode === 'tmdb') {
      if (!tmdbId || !title.trim()) {
        setErrorMsg('Enter a TMDB ID or link so TMDB Auto-Magic can populate the title.');
        return;
      }
    } else {
      const cleanUrl = sourceUrlInput.trim();
      if (!title.trim()) {
        setErrorMsg('Enter a title before publishing.');
        return;
      }
      if (!cleanUrl || !isValidHttpUrl(cleanUrl)) {
        setErrorMsg('Provide a valid http:// or https:// media, audio, PDF, or embed URL.');
        return;
      }
    }

    const wasEditing = Boolean(editingId) || editingIsBundled;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);

    try {
      if (!wasEditing) {
        const existing = await findExistingInCatalog({
          tmdbId: tmdbId || null,
          imdbId: imdbId.trim() || null,
          title: title.trim(),
          releaseYear: releaseYear ? Number(releaseYear) : null,
          categoryHint: category,
          mediaTypeHint: tmdbMediaType || (category === 'tv_show' ? 'tv' : category === 'movie' ? 'movie' : ''),
          allowDifferentIdsForRemake: true,
        });
        if (existing) {
          setErrorMsg(formatAlreadyExistsError(existing));
          setBusy(false);
          return;
        }
      }
      const cleanUrl = sourceUrlInput.trim();
      const activeType: MediaSourceType =
        publishMode === 'tmdb'
          ? 'direct'
          : category === 'pdf' || sourceType === 'pdf'
          ? 'pdf'
          : sourceType === 'embed'
          ? 'embed'
          : 'direct';

      const parsedGenres = genresText
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean);

      const resolvedTmdbMediaType: 'movie' | 'tv' | '' =
        tmdbMediaType ||
        (category === 'tv_show' ? 'tv' : category === 'movie' ? 'movie' : '');

      const snapshotPayload = {
        id: editingId,
        title: title.trim(),
        description,
        category,
        genres: parsedGenres,
        releaseYear: releaseYear ? Number(releaseYear) : null,
        thumbnailUrl,
        sourceType: activeType,
        mediaUrl: publishMode === 'manual' && activeType !== 'embed' ? cleanUrl : '',
        embedUrl: publishMode === 'manual' && activeType === 'embed' ? cleanUrl : '',
        universalUrl: '',
        subtitleUrl: subtitleUrl.trim(),
        durationSeconds: durationSeconds ? Number(durationSeconds) : null,
        authorOrCreator,
        featured,
        externalSourceId,
        imdbId: imdbId.trim() || null,
        tmdbId: publishMode === 'tmdb' ? tmdbId : tmdbId || null,
        tmdbMediaType: resolvedTmdbMediaType,
      };

      await saveMediaItem(snapshotPayload, user.uid);
      if (parsedGenres.length > 0) {
        await syncGenreCategories(parsedGenres, category, categories).catch(() => {});
      }
      await onRefreshData();

      setStatusMsg(
        wasEditing
          ? `"${snapshotPayload.title}" updated in catalog.`
          : `"${snapshotPayload.title}" published cleanly via ${
              publishMode === 'tmdb' ? 'TMDB Auto-Magic' : 'Manual Source'
            }!`
      );
      resetContentForm();
    } catch (err) {
      setErrorMsg(extractReadableError(err, 'Failed to save media item.'));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveMedia = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    await publishMediaItem();
  };

  return (
    <div className="space-y-6 min-w-0 w-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <button
            type="button"
            onClick={onBack}
            className="min-w-[44px] min-h-[44px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900 shrink-0"
            aria-label="Back to profile"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-white truncate">
              Admin Panel
            </h1>
            <p className="text-xs text-neutral-500 truncate">{user.email}</p>
          </div>
        </div>

        <div className="flex items-center gap-2 ml-auto shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setErrorMsg(null);
              try {
                const { ensureRequestedUniversalMovies: cleanDups } = await import(
                  '../services/universalSeed'
                );
                const summary = await cleanDups(catalog, user.uid, false);
                setFullCatalog(summary.survivingCatalog);
                await onRefreshData();
                setStatusMsg(
                  summary.removedDuplicates > 0
                    ? `Removed ${summary.removedDuplicates} duplicate entries. Catalog ready (${summary.survivingCatalog.length} titles).`
                    : `Catalog verified (${summary.survivingCatalog.length} titles across Movies, TV Shows, and Anime).`
                );
              } catch (err) {
                setErrorMsg(extractReadableError(err, 'Failed to refresh catalog.'));
              } finally {
                setBusy(false);
              }
            }}
            className="h-9 px-3.5 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 disabled:opacity-40 flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
            <span>Sync Catalog</span>
          </button>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
        {(
          [
            ['overview', 'Overview'],
            ['content', 'Content'],
            ['premium', 'Luffi Premium'],
            ['categories', 'Categories'],
            ['homepage', 'Homepage'],
            ['sources', 'Sources'],
            ['users', 'Users'],
          ] as [AdminSection, string][]
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => selectSection(key)}
            className={`px-4 py-2 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              section === key
                ? 'bg-white text-black'
                : 'bg-black text-neutral-400 border border-neutral-800 hover:text-white'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {statusMsg && (
        <div className="border border-neutral-700 rounded-xl px-4 py-3 text-xs text-neutral-200 bg-neutral-950 flex items-center justify-between gap-2">
          <span>{statusMsg}</span>
          <button
            type="button"
            onClick={() => setStatusMsg(null)}
            className="text-neutral-400 hover:text-white shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}
      {errorMsg && (
        <div className="border border-white/50 rounded-xl px-4 py-3 text-xs text-white bg-neutral-950 flex items-center justify-between gap-2">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-neutral-400 hover:text-white shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* OVERVIEW */}
      {section === 'overview' && (
        <div className="space-y-6">
          {/* Global Radioactive Event Toggle (Off by default; live sync to every device) */}
          <div
            className={`rounded-2xl border p-4 sm:p-5 transition-all ${
              homepageConfig.radioactiveEvent
                ? 'border-[#39ff14]/60 bg-[#041404] shadow-[0_0_24px_rgba(57,255,20,0.2)]'
                : 'border-neutral-800 bg-neutral-950/60'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-start gap-3 min-w-0">
                <div
                  className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 ${
                    homepageConfig.radioactiveEvent
                      ? 'border-[#39ff14]/60 bg-[#39ff14]/15 text-[#39ff14]'
                      : 'border-neutral-800 bg-black text-neutral-400'
                  }`}
                >
                  <Radiation
                    className={`w-5 h-5 ${homepageConfig.radioactiveEvent ? 'animate-spin' : ''}`}
                    style={homepageConfig.radioactiveEvent ? { animationDuration: '5s' } : undefined}
                  />
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm sm:text-base font-semibold text-white">
                      Radioactive Event Mode
                    </h2>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-mono-tabular uppercase tracking-wider border ${
                        homepageConfig.radioactiveEvent
                          ? 'border-[#39ff14]/60 bg-[#39ff14]/15 text-[#39ff14]'
                          : 'border-neutral-800 bg-black text-neutral-500'
                      }`}
                    >
                      {homepageConfig.radioactiveEvent ? 'ACTIVE LIVE' : 'OFF (DEFAULT)'}
                    </span>
                  </div>
                  <p className="text-xs text-neutral-400 leading-relaxed">
                    Transforms the entire site across every device in real time with radioactive neon visuals, floating fallout particles, glitch scanlines, and hacked terminal errors.
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={busy}
                role="switch"
                aria-checked={Boolean(homepageConfig.radioactiveEvent)}
                onClick={async () => {
                  const nextState = !homepageConfig.radioactiveEvent;
                  setBusy(true);
                  setErrorMsg(null);
                  setStatusMsg(null);
                  try {
                    await setRadioactiveEventStatus(nextState, homepageConfig);
                    await onRefreshData();
                    setStatusMsg(
                      nextState
                        ? 'Radioactive Event ACTIVATED across all devices.'
                        : 'Radioactive Event deactivated. Site restored to normal.'
                    );
                  } catch (err) {
                    setErrorMsg(
                      extractReadableError(err, 'Failed to toggle Radioactive Event.')
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
                className={`h-10 px-4 rounded-full text-xs font-semibold transition-all inline-flex items-center gap-2 shrink-0 disabled:opacity-50 ${
                  homepageConfig.radioactiveEvent
                    ? 'bg-[#39ff14] text-black hover:bg-[#6dff4f] shadow-[0_0_18px_rgba(57,255,20,0.45)]'
                    : 'bg-white text-black hover:bg-neutral-200'
                }`}
              >
                <Radiation className="w-3.5 h-3.5" />
                <span>
                  {homepageConfig.radioactiveEvent
                    ? 'Disable Radioactive Event'
                    : 'Activate Radioactive Event'}
                </span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="border border-neutral-800 rounded-2xl p-4">
              <div className="text-xs text-neutral-500">Catalog Items</div>
              <div
                className="text-2xl font-semibold font-mono-tabular mt-1"
                title={stats.totalItems.toLocaleString()}
              >
                {formatCompactNumber(stats.totalItems)}
              </div>
            </div>
            <div className="border border-neutral-800 rounded-2xl p-4">
              <div className="text-xs text-neutral-500">Registered Users</div>
              <div
                className="text-2xl font-semibold font-mono-tabular mt-1"
                title={loadingUsers ? undefined : stats.totalUsers.toLocaleString()}
              >
                {loadingUsers ? '…' : formatCompactNumber(stats.totalUsers)}
              </div>
            </div>
            <div className="border border-neutral-800 rounded-2xl p-4">
              <div className="text-xs text-neutral-500">Total Plays</div>
              <div
                className="text-2xl font-semibold font-mono-tabular mt-1"
                title={stats.totalViews.toLocaleString()}
              >
                {formatCompactNumber(stats.totalViews)}
              </div>
            </div>
            <div className="border border-neutral-800 rounded-2xl p-4">
              <div className="text-xs text-neutral-500">External Sources</div>
              <div
                className="text-2xl font-semibold font-mono-tabular mt-1"
                title={stats.totalSources.toLocaleString()}
              >
                {formatCompactNumber(stats.totalSources)}
              </div>
            </div>
          </div>

          <div className="border border-neutral-800 rounded-2xl p-4">
            <h2 className="text-sm font-medium text-white mb-3">Breakdown by Category</h2>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {ALL_CATEGORIES.map((cat) => (
                <div
                  key={cat}
                  className="flex items-center justify-between border border-neutral-900 rounded-xl px-3.5 py-2.5"
                >
                  <span className="text-xs text-neutral-300">{categoryPluralLabel(cat)}</span>
                  <span
                    className="text-sm font-mono-tabular text-white"
                    title={stats.byCategory[cat].toLocaleString()}
                  >
                    {formatCompactNumber(stats.byCategory[cat])}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* CONTENT */}
      {section === 'content' && (
        <div className="space-y-8">
          <form
            onSubmit={handleSaveMedia}
            className="border border-neutral-800 rounded-2xl p-5 space-y-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-white">
                {editingId || editingIsBundled ? 'Edit Media Item' : 'Publish Media Item'}
              </h2>
              <div className="flex items-center gap-2">
                {tmdbId && (
                  <span className="px-2.5 py-0.5 rounded-full border border-neutral-800 text-[11px] font-mono text-neutral-300">
                    {`TMDB #${tmdbId}`}
                  </span>
                )}
                {imdbId && (
                  <span className="px-2.5 py-0.5 rounded-full border border-neutral-800 text-[11px] font-mono text-neutral-300">
                    {imdbId}
                  </span>
                )}
              </div>
            </div>

            {/* Publish Mode Switcher */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setPublishMode('tmdb')}
                className={`h-9 px-4 rounded-full text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                  publishMode === 'tmdb'
                    ? 'bg-white text-black'
                    : 'border border-neutral-800 text-neutral-400 hover:text-white'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>TMDB Auto-Magic</span>
              </button>
              <button
                type="button"
                onClick={() => setPublishMode('manual')}
                className={`h-9 px-4 rounded-full text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                  publishMode === 'manual'
                    ? 'bg-white text-black'
                    : 'border border-neutral-800 text-neutral-400 hover:text-white'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Custom File / Embed / PDF / Music</span>
              </button>
            </div>

            {publishMode === 'tmdb' ? (
              <div className="space-y-4">
                <p className="text-xs text-neutral-400 leading-relaxed">
                  Enter any TMDB ID or themoviedb.org URL. Metadata, seasons, and protected on-demand playback are wired automatically with zero exposed stream links.
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                  <div className="sm:col-span-6 space-y-1.5">
                    <label className="block text-xs text-neutral-400">TMDB ID or Link *</label>
                    <input
                      type="text"
                      value={tmdbInput}
                      onChange={(e) => setTmdbInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void runTmdbAutoMagicLookup(tmdbInput, tmdbCategoryHint, true);
                        }
                      }}
                      placeholder="e.g. 27205, 1396, 1429, or themoviedb.org/tv/1396"
                      className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm font-mono text-white focus:outline-none focus:border-neutral-500"
                    />
                  </div>

                  <div className="sm:col-span-4 space-y-1.5">
                    <label className="block text-xs text-neutral-400">Category</label>
                    <CustomSelect
                      value={tmdbCategoryHint}
                      options={TMDB_CATEGORY_OPTIONS}
                      onChange={(val) => {
                        const next = val as 'auto' | 'movie' | 'tv_show' | 'anime';
                        setTmdbCategoryHint(next);
                        if (next !== 'auto') setCategory(next);
                      }}
                      ariaLabel="TMDB Category Hint"
                    />
                  </div>

                  <div className="sm:col-span-2 flex items-end">
                    <button
                      type="button"
                      disabled={tmdbBusy || !tmdbInput.trim()}
                      onClick={() => void runTmdbAutoMagicLookup(tmdbInput, tmdbCategoryHint, true)}
                      className="w-full h-11 px-4 rounded-xl border border-neutral-700 bg-neutral-900 hover:bg-neutral-800 text-xs font-medium text-white flex items-center justify-center gap-1.5 disabled:opacity-40"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${tmdbBusy ? 'animate-spin' : ''}`} />
                      <span>{tmdbBusy ? 'Looking up...' : 'Lookup'}</span>
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="block text-xs text-neutral-400">Category *</label>
                    <CustomSelect
                      value={category}
                      options={MANUAL_CATEGORY_OPTIONS}
                      onChange={(val) => {
                        const c = val as MediaCategory;
                        setCategory(c);
                        if (c === 'pdf') setSourceType('pdf');
                      }}
                      ariaLabel="Media Category"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs text-neutral-400">Source Format *</label>
                    <CustomSelect
                      value={sourceType === 'embed' ? 'embed' : sourceType === 'pdf' ? 'pdf' : 'direct'}
                      options={MANUAL_SOURCE_OPTIONS}
                      onChange={(val) => setSourceType(val as MediaSourceType)}
                      ariaLabel="Source Format"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs text-neutral-400">
                    {sourceType === 'embed'
                      ? 'Embed Player URL *'
                      : sourceType === 'pdf' || category === 'pdf'
                      ? 'PDF File URL *'
                      : 'Direct Media / Audio URL (.mp4, .m3u8, .mp3) *'}
                  </label>
                  <input
                    type="text"
                    inputMode="url"
                    value={sourceUrlInput}
                    onChange={(e) => setSourceUrlInput(e.target.value)}
                    placeholder="https://..."
                    className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label className="block text-xs text-neutral-400">
                        Optional IMDb / Title Autofill
                      </label>
                      {omdbBusy && (
                        <span className="text-[11px] text-neutral-400">Fetching...</span>
                      )}
                    </div>
                    <input
                      type="text"
                      value={omdbInput}
                      onChange={(e) => setOmdbInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void runOmdbFetch(omdbInput, true);
                        }
                      }}
                      placeholder="e.g. tt1375666 or Inception"
                      className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="block text-xs text-neutral-400">
                      Subtitle URL (.vtt / .srt optional)
                    </label>
                    <input
                      type="text"
                      inputMode="url"
                      value={subtitleUrl}
                      onChange={(e) => setSubtitleUrl(e.target.value)}
                      placeholder="https://..."
                      className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Metadata Preview + Editable Fields */}
            {title && (
              <div className="border border-neutral-800 rounded-xl p-3 bg-neutral-950 flex items-start gap-3">
                {thumbnailUrl ? (
                  <img
                    src={thumbnailUrl}
                    alt={title}
                    className="w-14 h-20 rounded-lg object-cover border border-neutral-800 shrink-0"
                  />
                ) : (
                  <div className="w-14 h-20 rounded-lg border border-neutral-800 bg-black flex items-center justify-center shrink-0">
                    <Film className="w-4 h-4 text-neutral-600" />
                  </div>
                )}
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-sm font-semibold text-white truncate">{title}</div>
                  <div className="text-[11px] text-neutral-400">
                    {categoryLabel(category)}
                    {releaseYear ? ` · ${releaseYear}` : ''}
                    {authorOrCreator ? ` · ${authorOrCreator}` : ''}
                    {tmdbSeasonsSummary > 0 ? ` · ${tmdbSeasonsSummary} seasons` : ''}
                    {tmdbEpisodesSummary ? ` · ${tmdbEpisodesSummary} eps` : ''}
                  </div>
                  {genresText && (
                    <div className="text-[11px] text-neutral-500 truncate">{genresText}</div>
                  )}
                  {description && (
                    <p className="text-[11px] text-neutral-500 line-clamp-2">{description}</p>
                  )}
                </div>
              </div>
            )}

            {(publishMode === 'manual' || Boolean(title)) && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Title *"
                  className="h-10 px-3 rounded-xl bg-black border border-neutral-800 text-xs text-white focus:outline-none focus:border-neutral-500"
                />
                <input
                  type="text"
                  value={genresText}
                  onChange={(e) => setGenresText(e.target.value)}
                  placeholder="Genres (comma-separated)"
                  className="h-10 px-3 rounded-xl bg-black border border-neutral-800 text-xs text-white focus:outline-none focus:border-neutral-500"
                />
                {publishMode === 'manual' && (
                  <>
                    <input
                      type="text"
                      value={authorOrCreator}
                      onChange={(e) => setAuthorOrCreator(e.target.value)}
                      placeholder="Creator / Artist / Author"
                      className="h-10 px-3 rounded-xl bg-black border border-neutral-800 text-xs text-white focus:outline-none focus:border-neutral-500"
                    />
                    <input
                      type="text"
                      value={thumbnailUrl}
                      onChange={(e) => setThumbnailUrl(e.target.value)}
                      placeholder="Poster / Thumbnail URL"
                      className="h-10 px-3 rounded-xl bg-black border border-neutral-800 text-xs text-white focus:outline-none focus:border-neutral-500"
                    />
                    <input
                      type="number"
                      value={releaseYear}
                      onChange={(e) => setReleaseYear(e.target.value)}
                      placeholder="Release year"
                      className="h-10 px-3 rounded-xl bg-black border border-neutral-800 text-xs text-white focus:outline-none focus:border-neutral-500"
                    />
                    <input
                      type="number"
                      value={durationSeconds}
                      onChange={(e) => setDurationSeconds(e.target.value)}
                      placeholder="Duration (seconds)"
                      className="h-10 px-3 rounded-xl bg-black border border-neutral-800 text-xs text-white focus:outline-none focus:border-neutral-500"
                    />
                    <textarea
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="Description"
                      rows={2}
                      className="sm:col-span-2 p-3 rounded-xl bg-black border border-neutral-800 text-xs text-white focus:outline-none focus:border-neutral-500"
                    />
                  </>
                )}
              </div>
            )}

            <label className="inline-flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
              <input
                type="checkbox"
                checked={featured}
                onChange={(e) => setFeatured(e.target.checked)}
                className="accent-white w-4 h-4"
              />
              <span>Feature on Homepage</span>
            </label>

            <div className="flex items-center gap-3 pt-1">
              <button
                type="submit"
                disabled={
                  busy ||
                  tmdbBusy ||
                  omdbBusy ||
                  !title.trim() ||
                  (publishMode === 'tmdb' ? !tmdbId : !sourceUrlInput.trim())
                }
                className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50 transition-colors"
              >
                {busy
                  ? 'Publishing...'
                  : editingId || editingIsBundled
                  ? 'Save Changes'
                  : publishMode === 'tmdb'
                  ? 'Publish Auto-Magic Title'
                  : 'Publish Media'}
              </button>
              {(editingId || editingIsBundled) && (
                <button
                  type="button"
                  onClick={resetContentForm}
                  className="h-11 px-5 rounded-full border border-neutral-800 text-sm text-white hover:bg-neutral-900"
                >
                  Cancel
                </button>
              )}
            </div>
          </form>

          {/* Catalog Table */}
          {(() => {
            const q = catalogSearch.trim().toLowerCase();
            const filteredAdminCatalog = q
              ? catalog.filter(
                  (item) =>
                    item.title.toLowerCase().includes(q) ||
                    String(item.tmdbId || '').includes(q) ||
                    (item.imdbId || '').toLowerCase().includes(q)
                )
              : catalog;
            const visibleRows = filteredAdminCatalog.slice(0, catalogVisibleCount);
            const hasMoreRows = filteredAdminCatalog.length > visibleRows.length;

            return (
              <div className="border border-neutral-800 rounded-2xl overflow-hidden">
                <div className="px-4 py-3 border-b border-neutral-900 flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-400">
                  <span title={filteredAdminCatalog.length.toLocaleString()}>
                    Catalog ({formatCompactNumber(filteredAdminCatalog.length)})
                  </span>
                  <input
                    type="text"
                    value={catalogSearch}
                    onChange={(e) => {
                      setCatalogSearch(e.target.value);
                      setCatalogVisibleCount(50);
                    }}
                    placeholder="Filter by title or TMDB ID..."
                    className="h-8 px-3 rounded-full bg-black border border-neutral-800 text-xs text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-500 w-48 sm:w-64"
                  />
                </div>
                {filteredAdminCatalog.length === 0 ? (
                  <div className="p-6 text-center text-sm text-neutral-500">
                    {catalog.length === 0 ? 'No catalog items published yet.' : 'No matching titles.'}
                  </div>
                ) : (
                  <>
                    <div className="divide-y divide-neutral-900">
                      {visibleRows.map((item) => (
                        <div
                          key={item.id}
                          className="px-4 py-3 flex items-center justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-white truncate">{item.title}</div>
                            <div className="text-[11px] text-neutral-500 truncate">
                              {categoryLabel(item.category)}
                              {item.releaseYear ? ` · ${item.releaseYear}` : ''}
                              {item.tmdbId ? ` · TMDB ${item.tmdbId}` : ''}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => void startEditItem(item)}
                              className="min-w-[36px] min-h-[36px] rounded-full border border-neutral-800 flex items-center justify-center text-neutral-300 hover:text-white"
                              aria-label="Edit item"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                            {item.createdBy !== 'system' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={async () => {
                                  setBusy(true);
                                  setErrorMsg(null);
                                  try {
                                    await deleteMediaItem(item.id);
                                    await onRefreshData();
                                    setStatusMsg(`Deleted "${item.title}".`);
                                  } catch (err) {
                                    setErrorMsg(extractReadableError(err, 'Failed to delete media item.'));
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                                className="min-w-[36px] min-h-[36px] rounded-full border border-neutral-800 flex items-center justify-center text-neutral-300 hover:text-white disabled:opacity-40"
                                aria-label="Delete item"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                    {hasMoreRows && (
                      <div className="p-3 border-t border-neutral-900 text-center">
                        <button
                          type="button"
                          onClick={() => setCatalogVisibleCount((c) => c + 100)}
                          className="h-9 px-5 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900"
                        >
                          Show more ({formatCompactNumber(filteredAdminCatalog.length - visibleRows.length)} remaining)
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })()}
        </div>
      )}

      {/* CATEGORIES */}
      {section === 'categories' && (
        <div className="space-y-6">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!catName.trim()) return;
              setBusy(true);
              setErrorMsg(null);
              setStatusMsg(null);
              try {
                await saveCategory(catName, catMediaType);
                setCatName('');
                await onRefreshData();
                setStatusMsg('Category/genre saved.');
              } catch (err) {
                setErrorMsg(extractReadableError(err, 'Failed to add category.'));
              } finally {
                setBusy(false);
              }
            }}
            className="border border-neutral-800 rounded-2xl p-5 flex flex-col sm:flex-row gap-3"
          >
            <input
              type="text"
              required
              value={catName}
              onChange={(e) => setCatName(e.target.value)}
              placeholder="Genre or category name"
              className="flex-1 h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
            />
            <CustomSelect
              value={catMediaType}
              options={catMediaTypeOptions}
              onChange={(val) => setCatMediaType(val as CategoryItem['mediaType'])}
              ariaLabel="Category Media Type"
              className="sm:w-52"
            />
            <button
              type="submit"
              disabled={busy}
              className="h-11 px-5 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200"
            >
              Add Genre
            </button>
          </form>

          <div className="border border-neutral-800 rounded-2xl divide-y divide-neutral-900">
            {categories.length === 0 ? (
              <div className="p-6 text-center text-sm text-neutral-500">
                No custom genres or categories configured yet.
              </div>
            ) : (
              categories.map((c) => (
                <div key={c.id} className="px-4 py-3 flex items-center justify-between">
                  <div>
                    <div className="text-sm text-white">{c.name}</div>
                    <div className="text-xs text-neutral-500">
                      {categoryPluralLabel(c.mediaType)}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      setErrorMsg(null);
                      try {
                        await deleteCategory(c.id);
                        await onRefreshData();
                        setStatusMsg(`Deleted category "${c.name}".`);
                      } catch (err) {
                        setErrorMsg(extractReadableError(err, 'Failed to delete category.'));
                      } finally {
                        setBusy(false);
                      }
                    }}
                    className="p-2 text-neutral-400 hover:text-white disabled:opacity-40"
                    aria-label="Delete category"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* HOMEPAGE */}
      {section === 'homepage' && (
        <div className="space-y-6">
          <div className="border border-neutral-800 rounded-2xl p-5 space-y-4">
            <h2 className="text-base font-semibold text-white">Homepage Sections</h2>
            <p className="text-xs text-neutral-500">
              Empty sections remain automatically hidden until media items are added.
            </p>
            <div className="space-y-2">
              {DEFAULT_HOMEPAGE_SECTIONS.map((secKey) => {
                const enabled = enabledSections.includes(secKey);
                return (
                  <label
                    key={secKey}
                    className="flex items-center justify-between border border-neutral-900 rounded-xl px-4 py-3 cursor-pointer"
                  >
                    <span className="text-sm text-white">{SECTION_LABELS[secKey] || secKey}</span>
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={() => {
                        setEnabledSections((prev) =>
                          prev.includes(secKey)
                            ? prev.filter((k) => k !== secKey)
                            : [...prev, secKey]
                        );
                      }}
                      className="accent-white w-4 h-4"
                    />
                  </label>
                );
              })}
            </div>

            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setErrorMsg(null);
                setStatusMsg(null);
                try {
                  const featuredIds = catalog.filter((m) => m.featured).map((m) => m.id);
                  await saveHomepageConfig(
                    featuredIds,
                    enabledSections,
                    Boolean(homepageConfig.radioactiveEvent)
                  );
                  await onRefreshData();
                  setStatusMsg('Homepage sections saved.');
                } catch (err) {
                  setErrorMsg(extractReadableError(err, 'Failed to save layout.'));
                } finally {
                  setBusy(false);
                }
              }}
              className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50"
            >
              {busy ? 'Saving...' : 'Save Homepage Layout'}
            </button>
          </div>

          <div className="border border-neutral-800 rounded-2xl p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-white">Quick Featured Toggle</h2>
              <input
                type="text"
                value={featuredSearch}
                onChange={(e) => setFeaturedSearch(e.target.value)}
                placeholder="Search title to feature..."
                className="h-8 px-3 rounded-full bg-black border border-neutral-800 text-xs text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-500 w-48 sm:w-60"
              />
            </div>
            {(() => {
              const fq = featuredSearch.trim().toLowerCase();
              const filteredFeatured = (fq
                ? catalog.filter((item) => item.title.toLowerCase().includes(fq))
                : catalog
              ).slice(0, 40);

              if (filteredFeatured.length === 0) {
                return (
                  <p className="text-sm text-neutral-500">No matching media items found.</p>
                );
              }
              return (
                <div className="divide-y divide-neutral-900">
                  {filteredFeatured.map((item) => (
                    <div key={item.id} className="py-2.5 flex items-center justify-between gap-3">
                      <span className="text-sm text-white truncate">{item.title}</span>
                      <button
                        type="button"
                        onClick={async () => {
                          setErrorMsg(null);
                          setStatusMsg(null);
                          const nextFeatured = !item.featured;
                          const currentCat = fullCatalog ?? initialCatalog;
                          const nextCat = currentCat.map((m) =>
                            m.id === item.id ? { ...m, featured: nextFeatured } : m
                          );
                          setFullCatalog(nextCat);

                          try {
                            const newFeaturedIds = nextCat
                              .filter((m) => m.featured)
                              .map((m) => m.id);
                            await Promise.all([
                              saveHomepageConfig(
                                newFeaturedIds,
                                homepageConfig.enabledSections,
                                Boolean(homepageConfig.radioactiveEvent)
                              ),
                              toggleMediaFeaturedStatus(item.id, nextFeatured).catch(() => {}),
                            ]);
                            setStatusMsg(
                              `${nextFeatured ? 'Featured' : 'Unfeatured'} "${item.title}".`
                            );
                          } catch (err) {
                            setErrorMsg(
                              extractReadableError(err, 'Failed to toggle featured state.')
                            );
                            setFullCatalog(currentCat);
                          }
                        }}
                        className={`h-8 px-3 rounded-full border text-xs flex items-center gap-1.5 disabled:opacity-40 shrink-0 ${
                          item.featured
                            ? 'bg-white text-black border-white'
                            : 'border-neutral-800 text-neutral-400 hover:text-white'
                        }`}
                      >
                        <Star className="w-3.5 h-3.5" fill={item.featured ? '#000000' : 'none'} />
                        <span>{item.featured ? 'Featured' : 'Feature'}</span>
                      </button>
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* EXTERNAL SOURCES */}
      {section === 'sources' && (
        <div className="space-y-6">
          <div className="border border-neutral-800 rounded-2xl px-4 py-3 text-xs text-neutral-400 leading-relaxed">
            Providers saved here remain <span className="text-white">admin-only</span> so regular users cannot see upstream URLs.
          </div>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!srcName.trim() || !srcBaseUrl.trim()) return;
              setBusy(true);
              setErrorMsg(null);
              setStatusMsg(null);
              try {
                await saveExternalSource({
                  name: srcName,
                  baseUrl: srcBaseUrl,
                  sourceKind: srcKind,
                  enabled: true,
                  notes: srcNotes,
                });
                setSrcName('');
                setSrcBaseUrl('');
                setSrcNotes('');
                await onRefreshData();
                setStatusMsg('Authorized source added (hidden from non-admin users).');
              } catch (err) {
                setErrorMsg(extractReadableError(err, 'Failed to save source.'));
              } finally {
                setBusy(false);
              }
            }}
            className="border border-neutral-800 rounded-2xl p-5 space-y-3"
          >
            <h2 className="text-base font-semibold text-white">Add Authorized External Source</h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <input
                type="text"
                required
                placeholder="Provider name (e.g. IMDb Embed, My Jellyfin)"
                value={srcName}
                onChange={(e) => setSrcName(e.target.value)}
                className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
              />
              <input
                type="text"
                inputMode="url"
                required
                placeholder={
                  srcKind === 'omdb_embed'
                    ? 'https://provider.example/embed/{type}/{imdb}'
                    : 'https://example.org'
                }
                value={srcBaseUrl}
                onChange={(e) => setSrcBaseUrl(e.target.value)}
                className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
              />
              <CustomSelect
                value={srcKind}
                options={SOURCE_KIND_OPTIONS}
                onChange={(val) => setSrcKind(val as ExternalSourceKind)}
                ariaLabel="Source Kind"
              />
            </div>
            <input
              type="text"
              placeholder="Notes or licensing details"
              value={srcNotes}
              onChange={(e) => setSrcNotes(e.target.value)}
              className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
            />
            <button
              type="submit"
              disabled={busy}
              className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50"
            >
              {busy ? 'Saving...' : 'Add Source'}
            </button>
          </form>

          {publishingJellyfinSource && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                setErrorMsg(null);
                try {
                  const session = await authenticateJellyfin(
                    publishingJellyfinSource.baseUrl,
                    jfAdminUser,
                    jfAdminPass
                  );
                  const items = await fetchJellyfinLibraryItems(session);
                  let published = 0;
                  for (const item of items.slice(0, 40)) {
                    await saveMediaItem(
                      {
                        title: item.title,
                        description: item.description,
                        category: item.category,
                        genres: item.genres,
                        releaseYear: item.releaseYear,
                        thumbnailUrl: item.thumbnailUrl,
                        sourceType: 'direct',
                        mediaUrl: item.jellyfinStreamUrl || '',
                        embedUrl: '',
                        subtitleUrl: '',
                        durationSeconds: item.durationSeconds,
                        authorOrCreator: item.authorOrCreator,
                        featured: false,
                        externalSourceId: publishingJellyfinSource.id,
                      },
                      user.uid
                    );
                    published += 1;
                  }
                  setPublishingJellyfinSource(null);
                  setJfAdminPass('');
                  await onRefreshData();
                  setStatusMsg(
                    `Published ${published} sealed items from "${publishingJellyfinSource.name}" to the shared catalog.`
                  );
                } catch (err) {
                  setErrorMsg(
                    extractReadableError(err, 'Failed to sync Jellyfin source.')
                  );
                } finally {
                  setBusy(false);
                }
              }}
              className="border border-neutral-700 rounded-2xl p-5 space-y-3"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-white">
                  Publish Jellyfin Library: {publishingJellyfinSource.name}
                </h3>
                <button
                  type="button"
                  onClick={() => setPublishingJellyfinSource(null)}
                  className="text-xs text-neutral-400 hover:text-white"
                >
                  Cancel
                </button>
              </div>
              <p className="text-xs text-neutral-500">
                Stream URLs are sealed server-side before publishing so users can play items without seeing your server URL or token.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="text"
                  required
                  placeholder="Jellyfin username"
                  value={jfAdminUser}
                  onChange={(e) => setJfAdminUser(e.target.value)}
                  className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <input
                  type="password"
                  placeholder="Jellyfin password"
                  value={jfAdminPass}
                  onChange={(e) => setJfAdminPass(e.target.value)}
                  className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
              </div>
              <button
                type="submit"
                disabled={busy}
                className="h-10 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 disabled:opacity-50"
              >
                {busy ? 'Publishing...' : 'Sync & Publish to Catalog'}
              </button>
            </form>
          )}

          <div className="border border-neutral-800 rounded-2xl divide-y divide-neutral-900">
            {externalSources.length === 0 ? (
              <div className="p-6 text-center text-sm text-neutral-500">
                No external content sources configured.
              </div>
            ) : (
              externalSources.map((src) => (
                <div key={src.id} className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-white truncate">{src.name}</div>
                    <div className="text-xs text-neutral-500 truncate">
                      {src.sourceKind} · {src.baseUrl}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {src.sourceKind === 'jellyfin' ? (
                      <button
                        type="button"
                        onClick={() => setPublishingJellyfinSource(src)}
                        className="h-8 px-3 rounded-full border border-neutral-700 text-xs text-white hover:bg-neutral-900"
                      >
                        Publish Library
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setExternalSourceId(src.id);
                          setPublishMode('manual');
                          setSourceType(
                            src.sourceKind === 'pdf'
                              ? 'pdf'
                              : src.sourceKind === 'embed' || src.sourceKind === 'omdb_embed'
                              ? 'embed'
                              : 'direct'
                          );
                          setSection('content');
                          window.scrollTo({ top: 0, behavior: 'smooth' });
                        }}
                        className="h-8 px-3 rounded-full border border-neutral-700 text-xs text-white hover:bg-neutral-900"
                      >
                        Use in Content
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setErrorMsg(null);
                        try {
                          await saveExternalSource({ ...src, enabled: !src.enabled });
                          await onRefreshData();
                          setStatusMsg(
                            `${!src.enabled ? 'Enabled' : 'Disabled'} source "${src.name}".`
                          );
                        } catch (err) {
                          setErrorMsg(extractReadableError(err, 'Failed to update source.'));
                        } finally {
                          setBusy(false);
                        }
                      }}
                      className={`h-8 px-3 rounded-full border text-xs disabled:opacity-40 ${
                        src.enabled
                          ? 'bg-white text-black border-white'
                          : 'border-neutral-800 text-neutral-400'
                      }`}
                    >
                      {src.enabled ? 'Enabled' : 'Disabled'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setErrorMsg(null);
                        try {
                          await deleteExternalSource(src.id);
                          await onRefreshData();
                          setStatusMsg(`Deleted source "${src.name}".`);
                        } catch (err) {
                          setErrorMsg(extractReadableError(err, 'Failed to delete source.'));
                        } finally {
                          setBusy(false);
                        }
                      }}
                      className="p-2 text-neutral-400 hover:text-white disabled:opacity-40"
                      aria-label="Delete source"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* USERS */}
      {section === 'users' && (
        <div className="border border-neutral-800 rounded-2xl divide-y divide-neutral-900">
          {loadingUsers ? (
            <div className="p-6 text-sm text-neutral-500">Loading users...</div>
          ) : usersList.length === 0 ? (
            <div className="p-6 text-sm text-neutral-500">No users registered yet.</div>
          ) : (
            usersList.map((u) => {
              const isCopied = copiedUid === u.uid;
              return (
                <div
                  key={u.uid}
                  className="p-4 flex flex-col md:flex-row md:items-center md:justify-between gap-3"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-sm font-medium text-white break-words">
                      {u.displayName || u.email || 'Unnamed User'}
                    </div>
                    {u.displayName && u.email && (
                      <div className="text-xs text-neutral-400 break-all">{u.email}</div>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2.5 px-3 py-1.5 rounded-xl bg-neutral-950 border border-neutral-800 shrink-0 max-w-full">
                    <span className="font-mono text-[11px] sm:text-xs text-neutral-300 break-all select-all">
                      {u.uid}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopyUid(u.uid)}
                      aria-label={`Copy UID for ${u.displayName || u.email || u.uid}`}
                      className={`h-7 px-2.5 rounded-lg border text-xs flex items-center gap-1.5 shrink-0 transition-colors ${
                        isCopied
                          ? 'bg-white text-black border-white font-medium'
                          : 'border-neutral-800 text-white hover:bg-neutral-900'
                      }`}
                    >
                      {isCopied ? (
                        <>
                          <Check className="w-3.5 h-3.5" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* LUFFI PREMIUM MANAGER */}
      {section === 'premium' && <AdminPremiumManager catalog={catalog} />}

      {/* Floating Save Feedback Toast */}
      {(statusMsg || errorMsg) && (
        <div className="fixed bottom-20 md:bottom-6 right-4 z-50 max-w-sm space-y-2 pointer-events-auto">
          {statusMsg && (
            <div className="border border-neutral-700 bg-neutral-950/95 backdrop-blur-md text-neutral-200 px-4 py-3 rounded-xl text-xs shadow-2xl flex items-center justify-between gap-3">
              <span>{statusMsg}</span>
              <button
                type="button"
                onClick={() => setStatusMsg(null)}
                className="text-neutral-400 hover:text-white shrink-0"
              >
                ×
              </button>
            </div>
          )}
          {errorMsg && (
            <div className="border border-white/50 bg-neutral-950/95 backdrop-blur-md text-white px-4 py-3 rounded-xl text-xs shadow-2xl flex items-center justify-between gap-3">
              <span>{errorMsg}</span>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                className="text-neutral-400 hover:text-white shrink-0"
              >
                ×
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
