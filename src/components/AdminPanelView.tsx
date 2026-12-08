import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Edit3,
  Film,
  Plus,
  RefreshCw,
  Star,
  Trash2,
  Zap,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  DEFAULT_HOMEPAGE_SECTIONS,
  deleteCategory,
  deleteEpisodeItem,
  deleteExternalSource,
  deleteMediaItem,
  fetchAllMediaSourcesAdmin,
  fetchAllUsersAdmin,
  fetchEpisodes,
  fetchMediaSourceSecret,
  isVerifiedAdminEmail,
  reSealAllAdminSources,
  saveCategory,
  saveEpisodeItem,
  saveExternalSource,
  saveHomepageConfig,
  saveMediaItem,
  syncGenreCategories,
} from '../services/firestoreService';
import { auth } from '../lib/firebase';
import { fetchWith429Retry, safeParseJsonResponse } from '../lib/safeJson';
import {
  buildEmbedTemplateUrl,
  fetchOmdbSeasonEpisodes,
} from '../services/omdbService';
import {
  fetchTmdbDetails,
  parseTmdbCodeInput,
  parseUniversalUrlTmdb,
  resolveTmdbPosterUrl,
} from '../services/tmdbService';
import {
  authenticateJellyfin,
  fetchJellyfinLibraryItems,
} from '../services/jellyfinService';
import { categoryLabel, categoryPluralLabel, extractReadableError } from '../lib/validators';
import { ensureRequestedUniversalMovies } from '../services/universalSeed';
import type {
  CategoryItem,
  EpisodeItem,
  ExternalSource,
  ExternalSourceKind,
  HomepageConfig,
  MediaCategory,
  MediaItem,
  MediaSourceSecret,
  MediaSourceType,
  NvidiaAiConfig,
  OmdbApiConfig,
  TmdbApiConfig,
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
  tmdbConfig?: TmdbApiConfig;
  onBack: () => void;
  onRefreshData: () => Promise<void>;
  initialSection?: string;
}

type AdminSection = 'overview' | 'content' | 'premium' | 'categories' | 'homepage' | 'sources' | 'users';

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
  { value: 'tmdb_embed', label: 'TMDB Provider Template' },
  { value: 'provider', label: 'Provider' },
  { value: 'embed', label: 'Video Embed' },
  { value: 'direct_video', label: 'Direct Video' },
  { value: 'audio', label: 'Audio Source' },
  { value: 'pdf', label: 'PDF Repository' },
  { value: 'jellyfin', label: 'Jellyfin' },
];

const SOURCE_TYPE_OPTIONS: { value: 'direct' | 'embed'; label: string }[] = [
  { value: 'direct', label: 'Direct (Universal / Stream URL)' },
  { value: 'embed', label: 'Embed URL' },
];

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.includes('.');
  } catch {
    return false;
  }
}

function isDirectStreamFileUrl(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return (
    /\.(m3u8|mp4|mkv|webm|mp3|m4a|ogg|aac|flac|pdf)(\?|$|#)/i.test(lower) ||
    lower.includes('/api/stream/') ||
    lower.includes('/manifest')
  );
}

const EPISODE_SOURCE_OPTIONS: { value: MediaSourceType; label: string }[] = [
  { value: 'direct', label: 'Direct Stream URL' },
  { value: 'embed', label: 'Embed URL' },
  { value: 'pdf', label: 'PDF URL' },
];

export const AdminPanelView: React.FC<AdminPanelViewProps> = ({
  user,
  catalog,
  categories,
  externalSources,
  homepageConfig,
  aiConfig: _aiConfig,
  tmdbConfig,
  onBack,
  onRefreshData,
  initialSection,
}) => {
  const [section, setSection] = useState<AdminSection>(
    () => (initialSection as AdminSection) || 'overview'
  );
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Content form state (strictly Stream Selector + Single URL + Auto-Fetching TMDB ID)
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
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

  const [tmdbInput, setTmdbInput] = useState('');
  const [tmdbBusy, setTmdbBusy] = useState(false);
  const lastAutoFetchedTmdbRef = useRef<string>('');
  const lastAutoPublishedKeyRef = useRef<string>('');
  const bgExtractPromisesRef = useRef<Map<string, Promise<string | null>>>(new Map());
  const extractedUrlCacheRef = useRef<Map<string, string>>(new Map());
  const [bgExtractingUrl, setBgExtractingUrl] = useState<string | null>(null);
  const [bgExtractNote, setBgExtractNote] = useState<string>('');
  const sourceUrlInputRef = useRef<string>('');
  sourceUrlInputRef.current = sourceUrlInput;

  // Episode manager state
  const [episodeParent, setEpisodeParent] = useState<MediaItem | null>(null);
  const [episodes, setEpisodes] = useState<EpisodeItem[]>([]);
  const [epTitle, setEpTitle] = useState('');
  const [epSeason, setEpSeason] = useState('1');
  const [epNumber, setEpNumber] = useState('1');
  const [epSourceType, setEpSourceType] = useState<MediaSourceType>('direct');
  const [epMediaUrl, setEpMediaUrl] = useState('');
  const [epEmbedUrl, setEpEmbedUrl] = useState('');
  const [epSubtitleUrl, setEpSubtitleUrl] = useState('');
  const [epDescription, setEpDescription] = useState('');
  const [epOmdbSeason, setEpOmdbSeason] = useState('1');
  const [epEmbedTemplate, setEpEmbedTemplate] = useState('');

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

  // Users & Published Stream URLs
  const [usersList, setUsersList] = useState<UserProfile[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [copiedUid, setCopiedUid] = useState<string | null>(null);
  const [sourceSecretsMap, setSourceSecretsMap] = useState<Record<string, MediaSourceSecret>>({});
  const [serverStreamCache, setServerStreamCache] = useState<
    Record<string, { streamUrl: string; updatedAt: number }>
  >({});
  const [copiedStreamId, setCopiedStreamId] = useState<string | null>(null);
  const [forceExtractingItemId, setForceExtractingItemId] = useState<string | null>(null);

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

  const handleCopyStreamUrl = async (itemId: string, streamUrl: string) => {
    try {
      await navigator.clipboard.writeText(streamUrl);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = streamUrl;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    setCopiedStreamId(itemId);
    setTimeout(() => setCopiedStreamId((prev) => (prev === itemId ? null : prev)), 1800);
  };

  const authorized = isVerifiedAdminEmail(user);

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

  const lastStreamSyncAtRef = useRef<number>(0);

  const refreshStreamStatuses = useCallback(async (force = false) => {
    if (!authorized) return;
    const now = Date.now();
    if (!force && now - lastStreamSyncAtRef.current < 1500) {
      return;
    }
    lastStreamSyncAtRef.current = now;
    try {
      const token = auth.currentUser ? await auth.currentUser.getIdToken() : '';
      const [secrets, cacheRes] = await Promise.all([
        fetchAllMediaSourcesAdmin().catch(() => null),
        token
          ? fetchWith429Retry('/api/admin/universal-cache', {
              headers: { Authorization: `Bearer ${token}` },
            })
              .then((r) =>
                safeParseJsonResponse<{
                  streams?: Record<string, { streamUrl: string; updatedAt: number }>;
                }>(r, 'Failed to load cache.').catch(() => null)
              )
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      if (secrets) {
        setSourceSecretsMap(secrets);
      }
      if (cacheRes && typeof cacheRes === 'object' && 'streams' in cacheRes) {
        const payload = cacheRes as {
          streams?: Record<string, { streamUrl: string; updatedAt: number }>;
        };
        if (payload.streams) {
          setServerStreamCache(payload.streams);
        }
      }
    } catch {
      // Non-fatal
    }
  }, [authorized]);

  useEffect(() => {
    if (!authorized || section !== 'content') return;
    void refreshStreamStatuses(false);
  }, [authorized, section, catalog.length, bgExtractingUrl, refreshStreamStatuses]);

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
    return {
      totalItems: catalog.length,
      byCategory,
      totalViews,
      featuredCount,
      totalUsers: usersList.length,
      totalSources: externalSources.length,
    };
  }, [catalog, usersList.length, externalSources.length]);

  const catMediaTypeOptions = useMemo(
    () => [
      { value: 'all', label: 'All Media Types' },
      ...ALL_CATEGORIES.map((c) => ({ value: c, label: categoryPluralLabel(c) })),
    ],
    []
  );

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

  const effectiveTmdbConfig: TmdbApiConfig = tmdbConfig || {
    apiKey: '',
    endpoint: 'https://api.themoviedb.org/3',
    imageBaseUrl: 'https://image.tmdb.org/t/p/w780',
  };

  const resetContentForm = () => {
    setEditingId(undefined);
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
    setTmdbInput('');
    lastAutoFetchedTmdbRef.current = '';
    setBgExtractingUrl(null);
    setBgExtractNote('');
    setFeatured(false);
  };

  const triggerBackgroundExtraction = (targetUrl: string, force = false): Promise<string | null> => {
    const cleanUrl = targetUrl.trim();
    if (!cleanUrl || !isValidHttpUrl(cleanUrl) || isDirectStreamFileUrl(cleanUrl)) {
      return Promise.resolve(null);
    }
    if (force) {
      extractedUrlCacheRef.current.delete(cleanUrl);
    } else {
      const cached = extractedUrlCacheRef.current.get(cleanUrl);
      if (cached) {
        setBgExtractNote('Stream extracted in background.');
        return Promise.resolve(cached);
      }
    }
    const inFlight = bgExtractPromisesRef.current.get(cleanUrl);
    if (inFlight && !force) return inFlight;

    setBgExtractingUrl(cleanUrl);
    setBgExtractNote(force ? 'Force extracting stream...' : 'Extracting stream in background...');

    const job = (async (): Promise<string | null> => {
      try {
        let token = '';
        if (auth.currentUser) {
          token = await auth.currentUser.getIdToken();
        }
        const res = await fetchWith429Retry('/api/admin/extract-hls', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ targetUrl: cleanUrl, force }),
        });
        const data = await safeParseJsonResponse<{
          streamUrl?: string;
          detectedTmdbId?: number | null;
          detectedTmdbType?: 'movie' | 'tv' | '';
        }>(res, 'Failed to extract stream.').catch(() => null);

        const stillCurrent = sourceUrlInputRef.current.trim() === cleanUrl;
        if (res.ok && data?.streamUrl) {
          extractedUrlCacheRef.current.set(cleanUrl, data.streamUrl);
          if (stillCurrent) {
            if (data.detectedTmdbId) {
              setTmdbInput((prev) =>
                prev.trim()
                  ? prev
                  : data.detectedTmdbType
                  ? `${data.detectedTmdbType}/${data.detectedTmdbId}`
                  : String(data.detectedTmdbId)
              );
            }
            setBgExtractNote(
              force ? 'Stream force-extracted successfully!' : 'Stream extracted & cached in background.'
            );
          }
          return data.streamUrl;
        }
        if (stillCurrent) {
          setBgExtractNote(force ? 'Force extract failed to find stream.' : 'Auto-resolves on playback.');
        }
        return null;
      } catch {
        if (sourceUrlInputRef.current.trim() === cleanUrl) {
          setBgExtractNote(force ? 'Force extraction error.' : 'Auto-resolves on playback.');
        }
        return null;
      } finally {
        bgExtractPromisesRef.current.delete(cleanUrl);
        setBgExtractingUrl((prev) => (prev === cleanUrl ? null : prev));
      }
    })();

    bgExtractPromisesRef.current.set(cleanUrl, job);
    return job;
  };

  const handleForceExtractFormUrl = async () => {
    const clean = sourceUrlInput.trim();
    if (!clean || !isValidHttpUrl(clean)) {
      setErrorMsg('Please enter a valid URL to force extract.');
      return;
    }
    setErrorMsg(null);
    setStatusMsg('Force extracting stream from web source...');
    const stream = await triggerBackgroundExtraction(clean, true);
    if (stream) {
      setStatusMsg('Stream force-extracted successfully!');
    } else {
      setErrorMsg('No stream (.m3u8 or video file) could be extracted from this URL.');
    }
  };

  const handleForceExtractCatalogItem = async (item: MediaItem) => {
    if (forceExtractingItemId) return;
    setErrorMsg(null);
    setStatusMsg(null);

    let secret: MediaSourceSecret | undefined = sourceSecretsMap[item.id];
    if (!secret) {
      try {
        const fetched = await fetchMediaSourceSecret(item.id);
        if (fetched) secret = fetched;
      } catch {}
    }
    const targetUrl = (secret?.universalUrl || secret?.mediaUrl || secret?.embedUrl || '').trim();
    if (!targetUrl || !isValidHttpUrl(targetUrl)) {
      setErrorMsg(`No extractable URL configured for "${item.title}".`);
      return;
    }

    setForceExtractingItemId(item.id);
    setStatusMsg(`Force extracting stream for "${item.title}"...`);
    try {
      let token = '';
      if (auth.currentUser) {
        token = await auth.currentUser.getIdToken();
      }
      const res = await fetchWith429Retry('/api/admin/extract-hls', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ targetUrl, force: true }),
      });
      const data = await safeParseJsonResponse<{
        streamUrl?: string;
        detectedTmdbId?: number | null;
        detectedTmdbType?: 'movie' | 'tv' | '';
      }>(res, 'Failed to extract stream.').catch(() => null);

      if (res.ok && data?.streamUrl) {
        extractedUrlCacheRef.current.set(targetUrl, data.streamUrl);

        await saveMediaItem(
          {
            id: item.id,
            title: item.title,
            description: item.description,
            category: item.category,
            genres: item.genres,
            releaseYear: item.releaseYear,
            thumbnailUrl: item.thumbnailUrl,
            sourceType: item.sourceType,
            mediaUrl: data.streamUrl,
            embedUrl: secret?.embedUrl || '',
            universalUrl: secret?.universalUrl || (targetUrl !== data.streamUrl ? targetUrl : ''),
            subtitleUrl: secret?.subtitleUrl || '',
            durationSeconds: item.durationSeconds,
            authorOrCreator: item.authorOrCreator,
            featured: item.featured,
            externalSourceId: secret?.externalSourceId,
            imdbId: item.imdbId,
            tmdbId: item.tmdbId,
            tmdbMediaType: item.tmdbMediaType,
          },
          user.uid
        );

        await onRefreshData();
        await refreshStreamStatuses(true);
        setStatusMsg(`"${item.title}" fresh HLS stream extracted & saved!`);
      } else {
        setErrorMsg(`Could not extract playable stream for "${item.title}".`);
      }
    } catch (err) {
      setErrorMsg(extractReadableError(err, `Force extract failed for "${item.title}".`));
    } finally {
      setForceExtractingItemId(null);
    }
  };

  const runTmdbFetch = async (rawInput: string, force = false) => {
    const parsed = parseTmdbCodeInput(rawInput) || parseUniversalUrlTmdb(rawInput);
    if (!parsed?.tmdbId) return;
    const key = `${parsed.mediaType || 'auto'}:${parsed.tmdbId}`;
    if (!force && lastAutoFetchedTmdbRef.current === key) return;
    lastAutoFetchedTmdbRef.current = key;

    setTmdbBusy(true);
    setErrorMsg(null);
    try {
      const details = await fetchTmdbDetails(
        effectiveTmdbConfig,
        parsed.tmdbId,
        parsed.mediaType || 'auto'
      );
      setTitle(details.title);
      setDescription(details.description || '');
      setCategory(details.category || 'movie');
      setGenresText((details.genres || []).join(', '));
      setReleaseYear(details.releaseYear ? String(details.releaseYear) : '');
      setDurationSeconds(details.durationSeconds ? String(details.durationSeconds) : '');
      setAuthorOrCreator(details.authorOrCreator || '');
      setTmdbId(details.tmdbId);
      setTmdbMediaType(details.tmdbMediaType);
      const resolvedPoster = resolveTmdbPosterUrl(
        details.posterPath,
        effectiveTmdbConfig.imageBaseUrl
      );
      if (resolvedPoster) {
        setThumbnailUrl(resolvedPoster);
      }
    } catch (err) {
      setErrorMsg(extractReadableError(err, 'TMDB auto-fetch failed.'));
    } finally {
      setTmdbBusy(false);
    }
  };

  // Auto-fetch TMDB details when admin enters or pastes a TMDB ID / URL
  useEffect(() => {
    const trimmed = tmdbInput.trim();
    if (!trimmed) return;
    const parsed = parseTmdbCodeInput(trimmed) || parseUniversalUrlTmdb(trimmed);
    if (!parsed?.tmdbId) return;

    const timer = setTimeout(() => {
      void runTmdbFetch(trimmed);
    }, 300);
    return () => clearTimeout(timer);
  }, [tmdbInput]);

  // Automatically extract stream in background whenever a Universal URL is entered in Direct mode
  useEffect(() => {
    if (sourceType !== 'direct') {
      setBgExtractNote('');
      return;
    }
    const clean = sourceUrlInput.trim();
    if (!clean || !isValidHttpUrl(clean) || isDirectStreamFileUrl(clean)) {
      setBgExtractNote('');
      return;
    }
    const timer = setTimeout(() => {
      void triggerBackgroundExtraction(clean);
    }, 350);
    return () => clearTimeout(timer);
  }, [sourceType, sourceUrlInput]);

  const publishCurrentMedia = async (isAutoTrigger: boolean) => {
    const cleanUrl = sourceUrlInput.trim();
    if (!title.trim() || !tmdbId) {
      if (!isAutoTrigger) {
        setErrorMsg('Enter a valid TMDB ID so metadata is fetched before publishing.');
      }
      return;
    }
    if (!cleanUrl || !isValidHttpUrl(cleanUrl)) {
      if (!isAutoTrigger) {
        setErrorMsg('Provide a valid http:// or https:// URL.');
      }
      return;
    }

    const activeType: MediaSourceType = sourceType === 'embed' ? 'embed' : 'direct';
    const isDirectFile = activeType === 'direct' && isDirectStreamFileUrl(cleanUrl);
    const cachedExtracted =
      activeType === 'direct' && !isDirectFile
        ? extractedUrlCacheRef.current.get(cleanUrl) || ''
        : '';

    const cleanEmbed = activeType === 'embed' ? cleanUrl : '';
    const cleanUniversal = activeType === 'direct' && !isDirectFile ? cleanUrl : '';
    const cleanDirect = activeType === 'direct' ? (isDirectFile ? cleanUrl : cachedExtracted) : '';

    const parsedGenres = genresText
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean);

    const snapshotPayload = {
      id: editingId,
      title: title.trim(),
      description,
      category,
      genres: parsedGenres,
      releaseYear: releaseYear ? Number(releaseYear) : null,
      thumbnailUrl,
      sourceType: activeType,
      mediaUrl: cleanDirect,
      embedUrl: cleanEmbed,
      universalUrl: cleanUniversal,
      subtitleUrl,
      durationSeconds: durationSeconds ? Number(durationSeconds) : null,
      authorOrCreator,
      featured,
      externalSourceId,
      imdbId: imdbId.trim() || null,
      tmdbId,
      tmdbMediaType,
    };

    const wasEditing = Boolean(editingId);
    setBusy(true);
    setErrorMsg(null);
    try {
      const savedId = await saveMediaItem(snapshotPayload, user.uid);
      if (parsedGenres.length > 0) {
        await syncGenreCategories(parsedGenres, category, categories).catch(() => {});
      }
      await onRefreshData();
      void refreshStreamStatuses();

      if (cleanUniversal && !cleanDirect) {
        setStatusMsg(
          `"${snapshotPayload.title}" published! Extracting stream in background...`
        );
        void triggerBackgroundExtraction(cleanUniversal).then(async (extractedStream) => {
          if (!extractedStream) {
            setStatusMsg(
              `"${snapshotPayload.title}" published (auto-extracts on playback).`
            );
            void refreshStreamStatuses();
            return;
          }
          try {
            await saveMediaItem(
              {
                ...snapshotPayload,
                id: savedId,
                mediaUrl: extractedStream,
              },
              user.uid
            );
            await onRefreshData();
            void refreshStreamStatuses();
            setStatusMsg(`"${snapshotPayload.title}" published & stream extracted in background!`);
          } catch {
            // Cache on server already holds extractedStream; playback works regardless
            void refreshStreamStatuses();
          }
        });
      } else {
        setStatusMsg(
          wasEditing
            ? `"${snapshotPayload.title}" updated and stream token sealed.`
            : `"${snapshotPayload.title}" published to catalog!`
        );
      }

      resetContentForm();
    } catch (err) {
      if (isAutoTrigger) {
        lastAutoPublishedKeyRef.current = '';
      }
      setErrorMsg(extractReadableError(err, 'Failed to save media item.'));
    } finally {
      setBusy(false);
    }
  };

  // Zero-click auto-publish once both TMDB ID metadata and a valid URL are present
  useEffect(() => {
    if (section !== 'content' || editingId || busy || tmdbBusy) return;
    if (!title.trim() || !tmdbId) return;

    const parsedInput = parseTmdbCodeInput(tmdbInput) || parseUniversalUrlTmdb(tmdbInput);
    if (!parsedInput?.tmdbId || parsedInput.tmdbId !== tmdbId) return;

    const cleanUrl = sourceUrlInput.trim();
    if (!isValidHttpUrl(cleanUrl)) return;

    const publishKey = `${tmdbId}|${sourceType}|${cleanUrl}`;
    if (lastAutoPublishedKeyRef.current === publishKey) return;

    const timer = setTimeout(() => {
      lastAutoPublishedKeyRef.current = publishKey;
      void publishCurrentMedia(true);
    }, 700);

    return () => clearTimeout(timer);
  }, [section, editingId, busy, tmdbBusy, title, tmdbId, tmdbInput, sourceType, sourceUrlInput]);

  const startEditItem = async (item: MediaItem) => {
    setErrorMsg(null);
    setEditingId(item.id);
    setTitle(item.title);
    setDescription(item.description);
    setCategory(item.category);
    setGenresText(item.genres.join(', '));
    setReleaseYear(item.releaseYear ? String(item.releaseYear) : '');
    setThumbnailUrl(item.thumbnailUrl);
    const activeMode: MediaSourceType = item.sourceType === 'embed' ? 'embed' : 'direct';
    setSourceType(activeMode);
    setDurationSeconds(item.durationSeconds ? String(item.durationSeconds) : '');
    setAuthorOrCreator(item.authorOrCreator);
    setImdbId(item.imdbId || '');
    setTmdbId(item.tmdbId ?? null);
    setTmdbMediaType(item.tmdbMediaType ?? '');
    setTmdbInput(item.tmdbId ? String(item.tmdbId) : '');
    lastAutoFetchedTmdbRef.current = item.tmdbId
      ? `${item.tmdbMediaType || 'auto'}:${item.tmdbId}`
      : '';
    setFeatured(item.featured);
    setSection('content');
    window.scrollTo({ top: 0, behavior: 'smooth' });

    try {
      const secret = await fetchMediaSourceSecret(item.id);
      if (activeMode === 'embed') {
        setSourceUrlInput(secret?.embedUrl || '');
      } else {
        setSourceUrlInput(secret?.universalUrl || secret?.mediaUrl || '');
      }
      setSubtitleUrl(secret?.subtitleUrl || '');
      setExternalSourceId(secret?.externalSourceId || '');
    } catch {
      setSourceUrlInput('');
      setSubtitleUrl('');
      setExternalSourceId('');
    }
  };

  const handleSaveMedia = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const cleanUrl = sourceUrlInput.trim();
    if (tmdbId && isValidHttpUrl(cleanUrl)) {
      lastAutoPublishedKeyRef.current = `${tmdbId}|${sourceType}|${cleanUrl}`;
    }
    await publishCurrentMedia(false);
  };

  const openEpisodesManager = async (item: MediaItem) => {
    setEpisodeParent(item);
    const defaultTpl =
      externalSources.find(
        (s) =>
          s.enabled &&
          (s.sourceKind === 'omdb_embed' ||
            s.sourceKind === 'tmdb_embed' ||
            s.sourceKind === 'embed')
      )?.baseUrl || '';
    setEpEmbedTemplate(defaultTpl);
    try {
      const list = await fetchEpisodes(item.id);
      setEpisodes(list);
      setEpNumber(String(list.length + 1));
    } catch {
      setEpisodes([]);
    }
  };

  const handleImportOmdbSeason = async () => {
    if (!episodeParent) return;
    const parentImdbId =
      episodeParent.imdbId || (episodeParent.tmdbId ? `tt${episodeParent.tmdbId}` : '');
    if (!parentImdbId) {
      setErrorMsg('Series IMDb ID is required to import episodes from OMDb.');
      return;
    }
    const seasonNum = Math.max(1, Number(epOmdbSeason) || 1);
    setErrorMsg(null);
    setBusy(true);
    try {
      const seasonEps = await fetchOmdbSeasonEpisodes(parentImdbId, seasonNum);
      if (seasonEps.length === 0) {
        setErrorMsg(`No episodes found on OMDb for Season ${seasonNum}.`);
        return;
      }
      let addedCount = 0;
      for (const ep of seasonEps) {
        const builtEmbed = epEmbedTemplate.trim()
          ? buildEmbedTemplateUrl(epEmbedTemplate.trim(), {
              id: ep.imdbId || parentImdbId,
              imdbId: ep.imdbId || parentImdbId,
              mediaType: 'tv',
              season: ep.seasonNumber,
              episode: ep.episodeNumber,
            })
          : '';
        await saveEpisodeItem(episodeParent.id, {
          title: ep.title,
          seasonNumber: ep.seasonNumber,
          episodeNumber: ep.episodeNumber,
          description: ep.description,
          sourceType: builtEmbed ? 'embed' : 'direct',
          mediaUrl: '',
          embedUrl: builtEmbed,
          subtitleUrl: '',
          durationSeconds: ep.durationSeconds,
        });
        addedCount += 1;
      }
      setEpisodes(await fetchEpisodes(episodeParent.id));
      setStatusMsg(`Imported ${addedCount} Season ${seasonNum} episodes from OMDb.`);
    } catch (err) {
      setErrorMsg(extractReadableError(err, 'Failed to import OMDb season episodes.'));
    } finally {
      setBusy(false);
    }
  };

  const handleAddEpisode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!episodeParent || !epTitle.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await saveEpisodeItem(episodeParent.id, {
        title: epTitle,
        seasonNumber: Number(epSeason) || 1,
        episodeNumber: Number(epNumber) || 1,
        description: epDescription,
        sourceType: epSourceType,
        mediaUrl: epMediaUrl,
        embedUrl: epEmbedUrl,
        subtitleUrl: epSubtitleUrl,
        durationSeconds: null,
      });
      const list = await fetchEpisodes(episodeParent.id);
      setEpisodes(list);
      setEpTitle('');
      setEpMediaUrl('');
      setEpEmbedUrl('');
      setEpSubtitleUrl('');
      setEpDescription('');
      setEpNumber(String(list.length + 1));
      setStatusMsg('Episode added with protected stream token.');
    } catch (err) {
      setErrorMsg(extractReadableError(err, 'Failed to save episode.'));
    } finally {
      setBusy(false);
    }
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

        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setErrorMsg(null);
            try {
              const seeded = await ensureRequestedUniversalMovies(
                catalog,
                user.uid,
                effectiveTmdbConfig
              );
              const updated = await reSealAllAdminSources(catalog);
              await onRefreshData();
              setStatusMsg(
                seeded > 0
                  ? `Added ${seeded} universal movie${seeded === 1 ? '' : 's'} and re-sealed ${updated} stream tokens.`
                  : `Re-sealed ${updated} stream tokens.`
              );
            } catch (err) {
              setErrorMsg(extractReadableError(err, 'Failed to sync stream tokens.'));
            } finally {
              setBusy(false);
            }
          }}
          className="h-9 px-3.5 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 disabled:opacity-40 flex items-center gap-1.5 shrink-0 ml-auto"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Sync Streams</span>
        </button>
      </div>

      {/* Navigation Tabs */}
      <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
        {(
          [
            ['overview', 'Overview'],
            ['content', 'Content'],
            ['premium', 'AIT Premium'],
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
        <div className="border border-emerald-500/40 rounded-xl px-4 py-3 text-xs text-emerald-200 bg-emerald-950/30 flex items-center justify-between gap-2">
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
        <div className="border border-red-500/40 rounded-xl px-4 py-3 text-xs text-red-200 bg-red-950/30 flex items-center justify-between gap-2">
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
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="border border-neutral-800 rounded-2xl p-4">
              <div className="text-xs text-neutral-500">Catalog Items</div>
              <div className="text-2xl font-semibold font-mono-tabular mt-1">
                {stats.totalItems}
              </div>
            </div>
            <div className="border border-neutral-800 rounded-2xl p-4">
              <div className="text-xs text-neutral-500">Registered Users</div>
              <div className="text-2xl font-semibold font-mono-tabular mt-1">
                {loadingUsers ? '…' : stats.totalUsers}
              </div>
            </div>
            <div className="border border-neutral-800 rounded-2xl p-4">
              <div className="text-xs text-neutral-500">Total Plays</div>
              <div className="text-2xl font-semibold font-mono-tabular mt-1">
                {stats.totalViews}
              </div>
            </div>
            <div className="border border-neutral-800 rounded-2xl p-4">
              <div className="text-xs text-neutral-500">External Sources</div>
              <div className="text-2xl font-semibold font-mono-tabular mt-1">
                {stats.totalSources}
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
                  <span className="text-sm font-mono-tabular text-white">
                    {stats.byCategory[cat]}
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
                {editingId ? 'Edit Media Item' : 'Add Media Item'}
              </h2>
              {tmdbId && (
                <span className="px-2.5 py-0.5 rounded-full border border-neutral-800 text-[11px] font-mono text-neutral-300">
                  TMDB #{tmdbId}
                </span>
              )}
            </div>

            {/* 1. Stream Selector (Direct vs Embed — mutually exclusive) */}
            <div>
              <label className="block text-xs text-neutral-400 mb-1.5">Stream Selector *</label>
              <CustomSelect
                value={sourceType === 'embed' ? 'embed' : 'direct'}
                options={SOURCE_TYPE_OPTIONS}
                onChange={(val) => {
                  setSourceType(val as MediaSourceType);
                  setSourceUrlInput('');
                  setBgExtractNote('');
                }}
                ariaLabel="Stream Selector"
              />
            </div>

            {/* 2. Single URL Input (Universal/Direct OR Embed based on Stream Selector) */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="block text-xs text-neutral-400">
                  {sourceType === 'embed' ? 'Embed URL *' : 'Universal URL *'}
                </label>
                {sourceType !== 'embed' && (bgExtractingUrl || bgExtractNote) && (
                  <span className="text-[11px] text-neutral-400 flex items-center gap-1">
                    {bgExtractingUrl && <RefreshCw className="w-3 h-3 animate-spin" />}
                    <span>{bgExtractNote}</span>
                  </span>
                )}
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  inputMode="url"
                  value={sourceUrlInput}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSourceUrlInput(next);
                    if (sourceType !== 'embed' && !tmdbInput.trim()) {
                      const detected = parseUniversalUrlTmdb(next);
                      if (detected?.tmdbId) {
                        setTmdbInput(
                          detected.mediaType
                            ? `${detected.mediaType}/${detected.tmdbId}`
                            : String(detected.tmdbId)
                        );
                      }
                    }
                  }}
                  placeholder={
                    sourceType === 'embed'
                      ? 'https://...'
                      : 'https://sleepy.lat/m/3-idiots-20453/w'
                  }
                  className="flex-1 min-w-0 h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                />
                <button
                  type="button"
                  disabled={!sourceUrlInput.trim() || Boolean(bgExtractingUrl)}
                  onClick={handleForceExtractFormUrl}
                  className="h-11 px-4 rounded-xl border border-neutral-700 bg-neutral-900 hover:bg-neutral-800 text-xs font-medium text-amber-400 hover:text-amber-300 flex items-center justify-center gap-1.5 disabled:opacity-40 transition-colors shrink-0"
                  title="Force a fresh stream extraction immediately"
                >
                  {bgExtractingUrl ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Zap className="w-3.5 h-3.5" />
                  )}
                  <span>{bgExtractingUrl ? 'Extracting...' : 'Force Extract'}</span>
                </button>
              </div>
            </div>

            {/* 3. TMDB ID (Auto-Fetches Metadata & Auto-Publishes) */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label className="block text-xs text-neutral-400">
                  TMDB ID * (Auto-Fetches Metadata)
                </label>
                {tmdbBusy && (
                  <span className="text-[11px] text-neutral-400 flex items-center gap-1">
                    <RefreshCw className="w-3 h-3 animate-spin" />
                    Fetching TMDB...
                  </span>
                )}
              </div>
              <input
                type="text"
                value={tmdbInput}
                onChange={(e) => setTmdbInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void runTmdbFetch(tmdbInput, true);
                  }
                }}
                placeholder="e.g. 20453 or movie/579974"
                className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm font-mono text-white focus:outline-none focus:border-neutral-500"
              />

              {title && (
                <div className="border border-neutral-800 rounded-xl p-3 bg-neutral-950 flex items-start gap-3">
                  {thumbnailUrl ? (
                    <img
                      src={thumbnailUrl}
                      alt={title}
                      className="w-12 h-16 rounded-lg object-cover border border-neutral-800 shrink-0"
                    />
                  ) : (
                    <div className="w-12 h-16 rounded-lg border border-neutral-800 bg-black flex items-center justify-center shrink-0">
                      <Film className="w-4 h-4 text-neutral-600" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-sm font-semibold text-white truncate">{title}</div>
                    <div className="text-[11px] text-neutral-400">
                      {categoryLabel(category)}
                      {releaseYear ? ` · ${releaseYear}` : ''}
                      {authorOrCreator ? ` · ${authorOrCreator}` : ''}
                      {genresText ? ` · ${genresText}` : ''}
                    </div>
                    {description && (
                      <p className="text-[11px] text-neutral-500 line-clamp-2">{description}</p>
                    )}
                  </div>
                </div>
              )}
            </div>

            {editingId ? (
              <div className="flex items-center gap-3">
                <button
                  type="submit"
                  disabled={busy || tmdbBusy}
                  className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50 transition-colors"
                >
                  {busy ? 'Saving...' : 'Save Changes'}
                </button>
                <button
                  type="button"
                  onClick={resetContentForm}
                  className="h-11 px-5 rounded-full border border-neutral-800 text-sm text-white hover:bg-neutral-900"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-3 pt-1">
                <span className="text-xs text-neutral-400">
                  {busy
                    ? 'Auto-publishing to catalog...'
                    : 'Auto-extracts in background and publishes automatically once ID and URL are entered.'}
                </span>
              </div>
            )}
          </form>

          {/* Episode / Module Manager */}
          {episodeParent && (
            <div className="border border-neutral-700 rounded-2xl p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-white">
                  Episodes / Lessons for: {episodeParent.title}
                </h3>
                <button
                  type="button"
                  onClick={() => setEpisodeParent(null)}
                  className="text-xs text-neutral-400 hover:text-white"
                >
                  Close
                </button>
              </div>

              {(episodeParent.imdbId || episodeParent.tmdbId) && (
                <div className="border border-neutral-800 rounded-xl p-3.5 space-y-2.5">
                  <div className="text-xs font-medium text-neutral-300">
                    Batch Import Season from OMDb ({episodeParent.imdbId || (episodeParent.tmdbId ? `tt${episodeParent.tmdbId}` : '')})
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="number"
                      min={1}
                      value={epOmdbSeason}
                      onChange={(e) => setEpOmdbSeason(e.target.value)}
                      placeholder="Season #"
                      className="sm:w-28 h-10 px-3 rounded-xl bg-black border border-neutral-800 text-xs text-white"
                    />
                    <input
                      type="text"
                      value={epEmbedTemplate}
                      onChange={(e) => setEpEmbedTemplate(e.target.value)}
                      placeholder="Optional embed template: https://.../{type}/{id}/{season}/{episode}"
                      className="flex-1 h-10 px-3 rounded-xl bg-black border border-neutral-800 text-xs text-white"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleImportOmdbSeason}
                      className="h-10 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 disabled:opacity-50 shrink-0"
                    >
                      Import Season
                    </button>
                  </div>
                </div>
              )}

              <form onSubmit={handleAddEpisode} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <input
                  type="text"
                  required
                  placeholder="Episode / lesson title"
                  value={epTitle}
                  onChange={(e) => setEpTitle(e.target.value)}
                  className="sm:col-span-2 h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <div className="flex gap-2">
                  <input
                    type="number"
                    min={1}
                    placeholder="Season"
                    value={epSeason}
                    onChange={(e) => setEpSeason(e.target.value)}
                    className="w-1/2 h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                  />
                  <input
                    type="number"
                    min={1}
                    placeholder="Ep"
                    value={epNumber}
                    onChange={(e) => setEpNumber(e.target.value)}
                    className="w-1/2 h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                  />
                </div>
                <CustomSelect
                  value={epSourceType}
                  options={EPISODE_SOURCE_OPTIONS}
                  onChange={(val) => setEpSourceType(val as MediaSourceType)}
                  ariaLabel="Episode Source Type"
                />
                <input
                  type="text"
                  inputMode="url"
                  placeholder="Direct stream URL"
                  value={epMediaUrl}
                  onChange={(e) => setEpMediaUrl(e.target.value)}
                  className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <input
                  type="text"
                  inputMode="url"
                  placeholder="Embed URL"
                  value={epEmbedUrl}
                  onChange={(e) => setEpEmbedUrl(e.target.value)}
                  className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <input
                  type="text"
                  inputMode="url"
                  placeholder="Subtitle .vtt / .srt URL"
                  value={epSubtitleUrl}
                  onChange={(e) => setEpSubtitleUrl(e.target.value)}
                  className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <input
                  type="text"
                  placeholder="Short episode description"
                  value={epDescription}
                  onChange={(e) => setEpDescription(e.target.value)}
                  className="sm:col-span-2 h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <button
                  type="submit"
                  disabled={busy}
                  className="h-11 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 flex items-center justify-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{busy ? 'Saving...' : 'Add Episode'}</span>
                </button>
              </form>

              {episodes.length > 0 && (
                <div className="divide-y divide-neutral-900 border border-neutral-900 rounded-xl">
                  {episodes.map((ep) => (
                    <div key={ep.id} className="flex items-center justify-between px-3 py-2.5">
                      <span className="text-xs text-white">
                        S{ep.seasonNumber}·E{ep.episodeNumber} — {ep.title}
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          setErrorMsg(null);
                          try {
                            await deleteEpisodeItem(episodeParent.id, ep.id);
                            setEpisodes(await fetchEpisodes(episodeParent.id));
                            setStatusMsg(`Deleted episode "${ep.title}".`);
                          } catch (err) {
                            setErrorMsg(extractReadableError(err, 'Failed to delete episode.'));
                          } finally {
                            setBusy(false);
                          }
                        }}
                        className="p-1.5 text-neutral-400 hover:text-white disabled:opacity-40"
                        aria-label="Delete episode"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Catalog Table */}
          <div className="border border-neutral-800 rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-neutral-900 flex items-center justify-between text-xs text-neutral-400">
              <span>Existing Catalog ({catalog.length})</span>
              <button
                type="button"
                onClick={() => void refreshStreamStatuses(true)}
                className="inline-flex items-center gap-1.5 text-neutral-400 hover:text-white transition-colors"
                title="Refresh active HLS stream URLs"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Refresh URLs</span>
              </button>
            </div>
            {catalog.length === 0 ? (
              <div className="p-6 text-center text-sm text-neutral-500">
                No catalog items published yet.
              </div>
            ) : (
              <div className="divide-y divide-neutral-900">
                {catalog.map((item) => {
                  const secret = sourceSecretsMap[item.id];
                  const liveCachedUrl = secret?.universalUrl
                    ? serverStreamCache[secret.universalUrl]?.streamUrl ||
                      extractedUrlCacheRef.current.get(secret.universalUrl) ||
                      ''
                    : '';
                  const currentHlsUrl =
                    item.sourceType === 'embed' ? '' : liveCachedUrl || secret?.mediaUrl || '';
                  const isExtractingNow = Boolean(
                    secret?.universalUrl && bgExtractingUrl === secret.universalUrl
                  );
                  const displayUrl =
                    currentHlsUrl ||
                    (item.sourceType === 'embed' ? secret?.embedUrl || '' : '') ||
                    secret?.universalUrl ||
                    '';

                  return (
                    <div
                      key={item.id}
                      className="px-4 py-3 flex flex-col gap-2"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-white truncate">{item.title}</div>
                          <div className="text-xs text-neutral-500">
                            {categoryLabel(item.category)}
                            {item.imdbId ? ` · ${item.imdbId}` : ''}
                            {item.featured ? ' · Featured' : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={Boolean(forceExtractingItemId)}
                            onClick={() => void handleForceExtractCatalogItem(item)}
                            className="h-8 px-2.5 rounded-full border border-neutral-800 text-xs text-amber-400 hover:text-amber-300 hover:border-amber-500/50 flex items-center gap-1 transition-colors disabled:opacity-40"
                            title="Force extract fresh HLS stream from web source"
                          >
                            {forceExtractingItemId === item.id ? (
                              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Zap className="w-3.5 h-3.5" />
                            )}
                            <span className="hidden sm:inline">Force Extract</span>
                            <span className="sm:hidden">Extract</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => openEpisodesManager(item)}
                            className="h-8 px-3 rounded-full border border-neutral-800 text-xs text-neutral-300 hover:text-white"
                          >
                            Episodes
                          </button>
                          <button
                            type="button"
                            onClick={() => startEditItem(item)}
                            className="min-w-[36px] min-h-[36px] rounded-full border border-neutral-800 flex items-center justify-center text-neutral-300 hover:text-white"
                            aria-label="Edit item"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              setErrorMsg(null);
                              try {
                                await deleteMediaItem(item.id);
                                await onRefreshData();
                                void refreshStreamStatuses();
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
                        </div>
                      </div>

                      {currentHlsUrl ? (
                        <div className="bg-neutral-950 border border-neutral-900 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1 flex items-start gap-1.5">
                            <span className="text-[11px] font-medium text-neutral-400 shrink-0">
                              Current HLS:
                            </span>
                            <span
                              className="text-[11px] font-mono text-emerald-400 break-all"
                              title={currentHlsUrl}
                            >
                              {currentHlsUrl}
                            </span>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={Boolean(forceExtractingItemId)}
                              onClick={() => void handleForceExtractCatalogItem(item)}
                              className="p-1.5 rounded-md text-amber-400 hover:text-amber-300 hover:bg-neutral-900 transition-colors disabled:opacity-40"
                              aria-label="Force re-extract HLS stream"
                              title="Force Re-extract stream"
                            >
                              <RefreshCw
                                className={`w-3.5 h-3.5 ${
                                  forceExtractingItemId === item.id ? 'animate-spin' : ''
                                }`}
                              />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleCopyStreamUrl(item.id, currentHlsUrl)}
                              className="p-1.5 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-900 shrink-0"
                              aria-label="Copy current HLS URL"
                              title="Copy URL"
                            >
                              {copiedStreamId === item.id ? (
                                <Check className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                        </div>
                      ) : isExtractingNow ? (
                        <div className="bg-neutral-950 border border-neutral-900 rounded-lg px-2.5 py-1.5 flex items-center gap-2 text-[11px] text-neutral-400">
                          <RefreshCw className="w-3 h-3 animate-spin shrink-0 text-white" />
                          <span>Extracting current HLS stream in background...</span>
                        </div>
                      ) : displayUrl ? (
                        <div className="bg-neutral-950 border border-neutral-900 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1 flex items-start gap-1.5">
                            <span className="text-[11px] font-medium text-neutral-400 shrink-0">
                              {item.sourceType === 'embed' ? 'Embed:' : 'Universal:'}
                            </span>
                            <span
                              className="text-[11px] font-mono text-neutral-400 break-all"
                              title={displayUrl}
                            >
                              {displayUrl}
                            </span>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={Boolean(forceExtractingItemId)}
                              onClick={() => void handleForceExtractCatalogItem(item)}
                              className="p-1.5 rounded-md text-amber-400 hover:text-amber-300 hover:bg-neutral-900 transition-colors disabled:opacity-40"
                              aria-label="Force extract stream"
                              title="Force extract stream now"
                            >
                              <Zap
                                className={`w-3.5 h-3.5 ${
                                  forceExtractingItemId === item.id ? 'animate-pulse' : ''
                                }`}
                              />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleCopyStreamUrl(item.id, displayUrl)}
                              className="p-1.5 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-900 shrink-0"
                              aria-label="Copy stream URL"
                              title="Copy URL"
                            >
                              {copiedStreamId === item.id ? (
                                <Check className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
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

            {statusMsg && (
              <div className="border border-emerald-500/40 rounded-xl px-3.5 py-2.5 text-xs text-emerald-200 bg-emerald-950/30">
                {statusMsg}
              </div>
            )}
            {errorMsg && (
              <div className="border border-red-500/40 rounded-xl px-3.5 py-2.5 text-xs text-red-200 bg-red-950/30">
                {errorMsg}
              </div>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setErrorMsg(null);
                setStatusMsg(null);
                try {
                  const featuredIds = catalog.filter((m) => m.featured).map((m) => m.id);
                  await saveHomepageConfig(featuredIds, enabledSections);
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
            <h2 className="text-base font-semibold text-white">Quick Featured Toggle</h2>
            {catalog.length === 0 ? (
              <p className="text-sm text-neutral-500">No media items available to feature.</p>
            ) : (
              <div className="divide-y divide-neutral-900">
                {catalog.map((item) => (
                  <div key={item.id} className="py-2.5 flex items-center justify-between">
                    <span className="text-sm text-white truncate">{item.title}</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setErrorMsg(null);
                        setStatusMsg(null);
                        try {
                          const secret = await fetchMediaSourceSecret(item.id);
                          await saveMediaItem(
                            {
                              id: item.id,
                              title: item.title,
                              description: item.description,
                              category: item.category,
                              genres: item.genres,
                              releaseYear: item.releaseYear,
                              thumbnailUrl: item.thumbnailUrl,
                              sourceType: item.sourceType,
                              mediaUrl: secret?.mediaUrl || '',
                              embedUrl: secret?.embedUrl || '',
                              universalUrl: secret?.universalUrl || '',
                              subtitleUrl: secret?.subtitleUrl || '',
                              durationSeconds: item.durationSeconds,
                              authorOrCreator: item.authorOrCreator,
                              featured: !item.featured,
                              externalSourceId: secret?.externalSourceId || '',
                              imdbId: item.imdbId ?? null,
                              tmdbId: item.tmdbId ?? null,
                              tmdbMediaType: item.tmdbMediaType ?? '',
                            },
                            user.uid
                          );
                          await onRefreshData();
                          setStatusMsg(
                            `${!item.featured ? 'Featured' : 'Unfeatured'} "${item.title}".`
                          );
                        } catch (err) {
                          setErrorMsg(
                            extractReadableError(err, 'Failed to toggle featured state.')
                          );
                        } finally {
                          setBusy(false);
                        }
                      }}
                      className={`h-8 px-3 rounded-full border text-xs flex items-center gap-1.5 disabled:opacity-40 ${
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
            )}
          </div>
        </div>
      )}

      {/* EXTERNAL SOURCES */}
      {section === 'sources' && (
        <div className="space-y-6">
          <div className="border border-neutral-800 rounded-2xl px-4 py-3 text-xs text-neutral-400 leading-relaxed">
            Providers saved here remain <span className="text-white">admin-only</span> so regular users cannot see real source URLs. To make titles visible to all users, publish content via <span className="text-white">Import / Use Source</span> or sync a Jellyfin library below—streams are automatically sealed before publishing.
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
                  srcKind === 'omdb_embed' || srcKind === 'tmdb_embed'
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
            {(srcKind === 'omdb_embed' || srcKind === 'tmdb_embed') && (
              <p className="text-xs text-neutral-500">
                Template placeholders supported: <span className="text-neutral-300">{'{type}'}</span> (movie/tv), <span className="text-neutral-300">{'{id}'}</span> or <span className="text-neutral-300">{'{imdb}'}</span> (IMDb ID), <span className="text-neutral-300">{'{season}'}</span>, <span className="text-neutral-300">{'{episode}'}</span>.
              </p>
            )}
            <input
              type="text"
              placeholder="Notes or licensing details"
              value={srcNotes}
              onChange={(e) => setSrcNotes(e.target.value)}
              className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
            />
            {statusMsg && (
              <div className="border border-emerald-500/40 rounded-xl px-3.5 py-2.5 text-xs text-emerald-200 bg-emerald-950/30">
                {statusMsg}
              </div>
            )}
            {errorMsg && (
              <div className="border border-red-500/40 rounded-xl px-3.5 py-2.5 text-xs text-red-200 bg-red-950/30">
                {errorMsg}
              </div>
            )}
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
                          setSourceType(
                            src.sourceKind === 'pdf'
                              ? 'pdf'
                              : src.sourceKind === 'embed' ||
                                src.sourceKind === 'omdb_embed' ||
                                src.sourceKind === 'tmdb_embed'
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

      {/* AIT PREMIUM MANAGER */}
      {section === 'premium' && (
        <AdminPremiumManager catalog={catalog} />
      )}

      {/* Floating Save Feedback Toast */}
      {(statusMsg || errorMsg) && (
        <div className="fixed bottom-20 md:bottom-6 right-4 z-50 max-w-sm space-y-2 pointer-events-auto">
          {statusMsg && (
            <div className="border border-emerald-500/40 bg-neutral-950/95 backdrop-blur-md text-emerald-200 px-4 py-3 rounded-xl text-xs shadow-2xl flex items-center justify-between gap-3">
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
            <div className="border border-red-500/40 bg-neutral-950/95 backdrop-blur-md text-red-200 px-4 py-3 rounded-xl text-xs shadow-2xl flex items-center justify-between gap-3">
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
