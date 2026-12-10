import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  deleteExternalSource,
  deleteMediaItem,
  fetchAllMedia,
  fetchAllMediaSourcesAdmin,
  fetchAllUsersAdmin,
  fetchMediaSourceSecret,
  isVerifiedAdminEmail,
  saveCategory,
  saveExternalSource,
  saveHomepageConfig,
  saveMediaItem,
  syncGenreCategories,
} from '../services/firestoreService';
import {
  fetchStreamOnDemand,
  saveStreamToExternalStore,
} from '../services/externalStreamStore';
import { auth } from '../lib/firebase';
import { fetchWith429Retry, safeParseJsonResponse } from '../lib/safeJson';
import {
  fetchOmdbDetails,
  parseImdbInput,
} from '../services/omdbService';
import {
  authenticateJellyfin,
  fetchJellyfinLibraryItems,
} from '../services/jellyfinService';
import { categoryLabel, categoryPluralLabel, extractReadableError } from '../lib/validators';
import type {
  CategoryItem,
  ExternalSource,
  ExternalSourceKind,
  HomepageConfig,
  MediaCategory,
  MediaItem,
  MediaSourceSecret,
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

export const AdminPanelView: React.FC<AdminPanelViewProps> = ({
  user,
  catalog: initialCatalog,
  categories,
  externalSources,
  homepageConfig,
  aiConfig: _aiConfig,
  omdbConfig: _omdbConfig,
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

  // Content form state (strictly Stream Selector + Single URL + Auto-Fetching IMDb/OMDb Metadata)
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

  const [omdbInput, setOmdbInput] = useState('');
  const [omdbBusy, setOmdbBusy] = useState(false);
  const lastAutoFetchedOmdbRef = useRef<string>('');
  const bgExtractPromisesRef = useRef<Map<string, Promise<string | null>>>(new Map());
  const extractedUrlCacheRef = useRef<Map<string, string>>(new Map());
  const [bgExtractingUrl, setBgExtractingUrl] = useState<string | null>(null);
  const [bgExtractNote, setBgExtractNote] = useState<string>('');
  const [extractedStreamUrl, setExtractedStreamUrl] = useState<string>('');
  const [lastExtractError, setLastExtractError] = useState<string | null>(null);
  const [batchExtracting, setBatchExtracting] = useState(false);
  const batchExtractAbortRef = useRef(false);
  const [catalogSearch, setCatalogSearch] = useState('');
  const [catalogVisibleCount, setCatalogVisibleCount] = useState(50);
  const lastExtractErrorRef = useRef<string | null>(null);
  const sourceUrlInputRef = useRef<string>('');
  sourceUrlInputRef.current = sourceUrlInput;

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
      authorized ? fetchAllMedia(4000, true).then(setFullCatalog).catch(() => {}) : Promise.resolve(),
    ]);
  };

  useEffect(() => {
    if (!authorized) return;
    let active = true;
    fetchAllMedia(4000)
      .then((list) => {
        if (active) setFullCatalog(list);
      })
      .catch(() => {});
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
    setOmdbInput('');
    lastAutoFetchedOmdbRef.current = '';
    setBgExtractingUrl(null);
    setBgExtractNote('');
    setExtractedStreamUrl('');
    setLastExtractError(null);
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
        if (sourceUrlInputRef.current.trim() === cleanUrl) {
          setExtractedStreamUrl(cached);
          setBgExtractNote('Stream extracted & added.');
        }
        return Promise.resolve(cached);
      }
    }
    const inFlight = bgExtractPromisesRef.current.get(cleanUrl);
    if (inFlight && !force) return inFlight;

    lastExtractErrorRef.current = null;
    setLastExtractError(null);
    setBgExtractingUrl(cleanUrl);
    setBgExtractNote(force ? 'Extracting stream...' : 'Auto-extracting stream in background...');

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
        const data: {
          streamUrl?: string;
          detectedTitle?: string | null;
          error?: string;
        } = await safeParseJsonResponse<{
          streamUrl?: string;
          detectedTitle?: string | null;
          error?: string;
        }>(res, 'Failed to extract stream.').catch((parseErr) => ({
          error:
            parseErr instanceof Error
              ? parseErr.message
              : `Stream extraction failed (HTTP ${res.status}).`,
        }));

        const stillCurrent = sourceUrlInputRef.current.trim() === cleanUrl;
        if (res.ok && data?.streamUrl) {
          extractedUrlCacheRef.current.set(cleanUrl, data.streamUrl);
          void saveStreamToExternalStore({
            id: editingId || '',
            universalUrl: cleanUrl,
            streamUrl: data.streamUrl,
            title: title.trim() || data.detectedTitle || undefined,
          });
          if (stillCurrent) {
            setExtractedStreamUrl(data.streamUrl);
            const derivedTitle = data.detectedTitle || parseImdbInput(cleanUrl)?.title || '';
            if (derivedTitle) {
              setOmdbInput((prev: string) => (prev.trim() ? prev : derivedTitle));
            }
            setBgExtractNote('Stream extracted & saved.');
            lastExtractErrorRef.current = null;
            setLastExtractError(null);
          }
          return data.streamUrl;
        }
        const errMessage =
          data?.error ||
          'No stream (.m3u8 or video file) could be extracted from this URL.';
        lastExtractErrorRef.current = errMessage;
        if (stillCurrent) {
          setLastExtractError(errMessage);
          setBgExtractNote(force ? errMessage : 'Resolves on play from external store.');
        }
        return null;
      } catch (err) {
        const errMessage =
          err instanceof Error ? err.message : 'Stream extraction failed.';
        lastExtractErrorRef.current = errMessage;
        if (sourceUrlInputRef.current.trim() === cleanUrl) {
          setLastExtractError(errMessage);
          setBgExtractNote(force ? errMessage : 'Resolves on play from external store.');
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
      setErrorMsg('Please enter a valid URL to extract.');
      return;
    }
    setErrorMsg(null);
    setStatusMsg('Extracting stream from URL...');
    const stream = await triggerBackgroundExtraction(clean, true);
    if (stream) {
      setExtractedStreamUrl(stream);
      setStatusMsg('Stream extracted & saved to external stream store!');
    } else {
      setStatusMsg(null);
      setErrorMsg(
        lastExtractErrorRef.current ||
          lastExtractError ||
          'No stream (.m3u8 or video file) could be extracted from this URL.'
      );
    }
  };

  const runOmdbFetch = async (rawInput: string, force = false) => {
    const parsed = parseImdbInput(rawInput);
    if (!parsed) return;
    const key = parsed.imdbId ? `id:${parsed.imdbId}` : `title:${(parsed.title || '').toLowerCase()}`;
    if (!force && lastAutoFetchedOmdbRef.current === key) return;
    lastAutoFetchedOmdbRef.current = key;

    setOmdbBusy(true);
    setErrorMsg(null);
    try {
      const details = await fetchOmdbDetails({
        imdbId: parsed.imdbId,
        title: parsed.title,
      });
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

  // Auto-fetch OMDb details when admin enters or pastes an IMDb ID / URL or title
  useEffect(() => {
    const trimmed = omdbInput.trim();
    if (!trimmed) return;
    const parsed = parseImdbInput(trimmed);
    if (!parsed?.imdbId && (!parsed?.title || parsed.title.length < 2)) return;

    const timer = setTimeout(() => {
      void runOmdbFetch(trimmed);
    }, 400);
    return () => clearTimeout(timer);
  }, [omdbInput]);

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
    setOmdbInput(item.imdbId || item.title || '');
    lastAutoFetchedOmdbRef.current = item.imdbId
      ? `id:${item.imdbId}`
      : item.title
      ? `title:${item.title.toLowerCase()}`
      : '';
    setFeatured(item.featured);
    setSection('content');
    window.scrollTo({ top: 0, behavior: 'smooth' });

    try {
      const token = auth.currentUser ? await auth.currentUser.getIdToken().catch(() => '') : '';
      const extStream =
        activeMode === 'direct'
          ? await fetchStreamOnDemand(item.id, undefined, token).catch(() => null)
          : null;
      const secret = await fetchMediaSourceSecret(item.id).catch(() => null);
      if (activeMode === 'embed') {
        setSourceUrlInput(secret?.embedUrl || '');
        setExtractedStreamUrl('');
      } else {
        const univ = extStream?.universalUrl || secret?.universalUrl || '';
        const med = extStream?.streamUrl || secret?.mediaUrl || '';
        setSourceUrlInput(univ || med);
        if (univ && med) {
          extractedUrlCacheRef.current.set(univ.trim(), med.trim());
          setExtractedStreamUrl(med.trim());
          setBgExtractNote('Loaded from external stream store.');
        } else if (med) {
          setExtractedStreamUrl(med.trim());
          setBgExtractNote('Loaded from external stream store.');
        } else {
          setExtractedStreamUrl('');
          setBgExtractNote('');
        }
      }
      setSubtitleUrl(secret?.subtitleUrl || '');
      setExternalSourceId(secret?.externalSourceId || '');
    } catch {
      setSourceUrlInput('');
      setExtractedStreamUrl('');
      setSubtitleUrl('');
      setExternalSourceId('');
    }
  };

  const publishMediaItem = async () => {
    const cleanUrl = sourceUrlInput.trim();
    if (!title.trim()) {
      setErrorMsg('Enter an IMDb ID or Title so metadata is fetched before publishing.');
      return;
    }
    if (!cleanUrl || !isValidHttpUrl(cleanUrl)) {
      setErrorMsg('Provide a valid http:// or https:// URL.');
      return;
    }

    const activeType: MediaSourceType = sourceType === 'embed' ? 'embed' : 'direct';
    const isDirectFile = activeType === 'direct' && isDirectStreamFileUrl(cleanUrl);

    const wasEditing = Boolean(editingId);
    setBusy(true);
    setErrorMsg(null);
    try {
      let resolvedExtracted =
        activeType === 'direct' && !isDirectFile
          ? extractedStreamUrl.trim() || extractedUrlCacheRef.current.get(cleanUrl) || ''
          : '';

      if (activeType === 'direct' && !isDirectFile && !resolvedExtracted) {
        const autoStream = await triggerBackgroundExtraction(cleanUrl, false);
        if (autoStream) {
          resolvedExtracted = autoStream;
          setExtractedStreamUrl(autoStream);
        }
      }

      const cleanEmbed = activeType === 'embed' ? cleanUrl : '';
      const cleanUniversal = activeType === 'direct' && !isDirectFile ? cleanUrl : '';
      // Keep extracted stream links out of Firestore catalog/media_sources; direct files keep their URL
      const cleanFirestoreDirect = activeType === 'direct' && isDirectFile ? cleanUrl : '';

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
        mediaUrl: cleanFirestoreDirect,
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

      const savedId = await saveMediaItem(snapshotPayload, user.uid);
      const externalStream = resolvedExtracted || cleanFirestoreDirect;
      if (activeType === 'direct' && externalStream) {
        await saveStreamToExternalStore({
          id: savedId,
          streamUrl: externalStream,
          universalUrl: cleanUniversal,
          title: snapshotPayload.title,
        });
      }
      if (parsedGenres.length > 0) {
        await syncGenreCategories(parsedGenres, category, categories).catch(() => {});
      }
      await onRefreshData();

      setStatusMsg(
        wasEditing
          ? `"${snapshotPayload.title}" updated successfully.`
          : `"${snapshotPayload.title}" published to catalog!`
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
            disabled={busy && !batchExtracting}
            onClick={async () => {
              if (batchExtracting) {
                batchExtractAbortRef.current = true;
                setStatusMsg('Stopping background HLS extraction...');
                return;
              }
              batchExtractAbortRef.current = false;
              setBatchExtracting(true);
              setErrorMsg(null);
              try {
                const latestCatalog = await fetchAllMedia(4000).catch(() => catalog);
                const { REQUESTED_UNIVERSAL_MOVIES } = await import('../services/universalSeed');
                const univById = new Map<string, string>();
                for (const req of REQUESTED_UNIVERSAL_MOVIES) {
                  univById.set(`u_${req.tmdbId}`, req.universalUrl);
                }
                const extCacheResp = await fetch('/api/stream/cache')
                  .then((r) => (r.ok ? r.json() : null))
                  .catch(() => null) as { streams?: Record<string, { streamUrl?: string }> } | null;
                const extStreams = extCacheResp?.streams || {};

                let secretsMap: Record<string, MediaSourceSecret> = {};
                const needsAdminSecrets = latestCatalog.some(
                  (item) =>
                    !item.isJellyfin &&
                    !item.id.startsWith('jf_') &&
                    item.sourceType !== 'embed' &&
                    !univById.has(item.id)
                );
                if (needsAdminSecrets) {
                  secretsMap = await fetchAllMediaSourcesAdmin(4000).catch(
                    (): Record<string, MediaSourceSecret> => ({})
                  );
                }

                const pending = latestCatalog.filter((item) => {
                  if (item.isJellyfin || item.id.startsWith('jf_') || item.sourceType === 'embed') {
                    return false;
                  }
                  const univ = (univById.get(item.id) || secretsMap[item.id]?.universalUrl || '').trim();
                  if (!univ) return false;
                  const alreadyInExt = Boolean(
                    extStreams[item.id]?.streamUrl || extStreams[univ]?.streamUrl
                  );
                  return !alreadyInExt;
                });

                if (pending.length === 0) {
                  setStatusMsg('All Universal URL movies already have extracted HLS streams in external store.');
                  return;
                }

                const token = auth.currentUser ? await auth.currentUser.getIdToken() : '';
                let doneCount = 0;
                let extractedCount = 0;
                for (const item of pending) {
                  if (batchExtractAbortRef.current) break;
                  const univ = (univById.get(item.id) || secretsMap[item.id]?.universalUrl || '').trim();
                  doneCount += 1;
                  setStatusMsg(
                    `Extracting HLS (${doneCount}/${pending.length}): ${item.title}... (${extractedCount} saved)`
                  );
                  try {
                    const extractRes = await fetchWith429Retry('/api/admin/extract-hls', {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json',
                        ...(token ? { Authorization: `Bearer ${token}` } : {}),
                      },
                      body: JSON.stringify({ targetUrl: univ, force: false }),
                    });
                    const extractData = await safeParseJsonResponse<{ streamUrl?: string }>(
                      extractRes,
                      'Extraction failed'
                    ).catch(() => null);
                    if (extractRes.ok && extractData?.streamUrl) {
                      await saveStreamToExternalStore({
                        id: item.id,
                        universalUrl: univ,
                        streamUrl: extractData.streamUrl,
                        title: item.title,
                      });
                      extractedCount += 1;
                    }
                  } catch {
                    // Continue remaining movies cleanly
                  }
                }
                setStatusMsg(
                  batchExtractAbortRef.current
                    ? `Stopped HLS extraction (${extractedCount} stream URLs saved to external store).`
                    : `Completed HLS extraction: saved ${extractedCount} stream URLs to external store.`
                );
              } catch (err) {
                setErrorMsg(extractReadableError(err, 'Failed during batch HLS extraction.'));
              } finally {
                setBatchExtracting(false);
              }
            }}
            className="h-9 px-3.5 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 disabled:opacity-40 flex items-center gap-1.5"
          >
            <Zap className="w-3.5 h-3.5" />
            <span>{batchExtracting ? 'Stop Extract' : 'Extract HLS'}</span>
          </button>

          <button
            type="button"
            disabled={busy || batchExtracting}
            onClick={async () => {
              setBusy(true);
              setErrorMsg(null);
              try {
                const { ensureRequestedUniversalMovies } = await import('../services/universalSeed');
                const syncSummary = await ensureRequestedUniversalMovies(
                  catalog,
                  user.uid,
                  false
                );

                const latestCatalog = await fetchAllMedia(4000, true).catch(
                  () => syncSummary.survivingCatalog
                );
                setFullCatalog(latestCatalog);
                await onRefreshData();
                const totalSynced = syncSummary.added + syncSummary.updated;
                const parts: string[] = [];
                if (syncSummary.removedDuplicates > 0) {
                  parts.push(
                    `removed ${syncSummary.removedDuplicates} duplicate${syncSummary.removedDuplicates === 1 ? '' : 's'}`
                  );
                }
                if (totalSynced > 0) {
                  parts.push(
                    `synced ${totalSynced} movie${totalSynced === 1 ? '' : 's'}`
                  );
                }
                const summaryText = parts.length > 0 ? parts.join(', ') + '.' : 'Catalog metadata is up to date.';
                setStatusMsg(summaryText.charAt(0).toUpperCase() + summaryText.slice(1));
              } catch (err) {
                setErrorMsg(extractReadableError(err, 'Failed to sync catalog metadata.'));
              } finally {
                setBusy(false);
              }
            }}
            className="h-9 px-3.5 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 disabled:opacity-40 flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Sync Streams</span>
          </button>
        </div>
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
              {imdbId && (
                <span className="px-2.5 py-0.5 rounded-full border border-neutral-800 text-[11px] font-mono text-neutral-300">
                  {`IMDb #${imdbId}`}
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
              <div className="space-y-2">
                <input
                  type="text"
                  inputMode="url"
                  value={sourceUrlInput}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSourceUrlInput(next);
                    const trimmedNext = next.trim();
                    const cached = trimmedNext ? extractedUrlCacheRef.current.get(trimmedNext) || '' : '';
                    setExtractedStreamUrl(cached);
                    setLastExtractError(null);
                    if (!trimmedNext) setBgExtractNote('');
                    if (sourceType !== 'embed' && trimmedNext) {
                      const tmdbMatch = trimmedNext.match(
                        /\/(m|s|tv)\/[a-z0-9-]+-(\d{1,10})(?:\/|$)/i
                      );
                      if (tmdbMatch) {
                        const parsedId = Number(tmdbMatch[2]);
                        if (Number.isInteger(parsedId) && parsedId > 0) {
                          setTmdbId(parsedId);
                          setTmdbMediaType(tmdbMatch[1].toLowerCase() === 'm' ? 'movie' : 'tv');
                        }
                      }
                      if (!omdbInput.trim()) {
                        const detected = parseImdbInput(next);
                        if (detected?.imdbId) {
                          setOmdbInput(detected.imdbId);
                        } else if (detected?.title) {
                          setOmdbInput(detected.title);
                        }
                      }
                    }
                  }}
                  placeholder={
                    sourceType === 'embed'
                      ? 'https://...'
                      : 'https://sleepy.lat/m/3-idiots-20453/w'
                  }
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                />
                {sourceType !== 'embed' && (
                  <button
                    type="button"
                    disabled={!sourceUrlInput.trim() || Boolean(bgExtractingUrl)}
                    onClick={handleForceExtractFormUrl}
                    className="w-full h-11 rounded-xl border border-neutral-700 bg-neutral-900 hover:bg-neutral-800 text-xs font-medium text-white flex items-center justify-center gap-1.5 disabled:opacity-40 transition-colors"
                    title="Re-extract stream immediately"
                  >
                    {bgExtractingUrl ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Zap className="w-3.5 h-3.5 text-white" />
                    )}
                    <span>{bgExtractingUrl ? 'Extracting...' : 'Extract Stream URL'}</span>
                  </button>
                )}
                {sourceType !== 'embed' &&
                  sourceUrlInput.trim() &&
                  !isDirectStreamFileUrl(sourceUrlInput) && (
                    <div className="pt-1 space-y-1">
                      <label className="block text-[11px] text-neutral-400">
                        Extracted Stream URL (.m3u8 / Video)
                      </label>
                      <input
                        type="text"
                        inputMode="url"
                        value={extractedStreamUrl}
                        onChange={(e) => setExtractedStreamUrl(e.target.value)}
                        placeholder={
                          bgExtractingUrl
                            ? 'Auto-extracting stream URL...'
                            : 'Auto-populated once extracted (or paste .m3u8 / .mp4)'
                        }
                        className="w-full h-10 px-3 rounded-xl bg-black border border-neutral-800 text-xs font-mono text-neutral-200 focus:outline-none focus:border-neutral-500"
                      />
                    </div>
                  )}
              </div>
            </div>

            {/* 3. IMDb ID or Title (Auto-Fetches Metadata via OMDb) */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label className="block text-xs text-neutral-400">
                  IMDb ID or Title * (Auto-Fetches Metadata via OMDb)
                </label>
                {omdbBusy && (
                  <span className="text-[11px] text-neutral-400 flex items-center gap-1">
                    <RefreshCw className="w-3 h-3 animate-spin" />
                    Fetching OMDb...
                  </span>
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
                placeholder="e.g. tt1375666 or Inception or https://www.imdb.com/title/..."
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

            <div className="flex items-center gap-3 pt-1">
              <button
                type="submit"
                disabled={busy || omdbBusy || !title.trim() || !sourceUrlInput.trim()}
                className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50 transition-colors"
              >
                {busy ? 'Publishing...' : editingId ? 'Save Changes' : 'Publish Media'}
              </button>
              {editingId && (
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
                  <span>Existing Catalog ({filteredAdminCatalog.length})</span>
                  <input
                    type="text"
                    value={catalogSearch}
                    onChange={(e) => {
                      setCatalogSearch(e.target.value);
                      setCatalogVisibleCount(50);
                    }}
                    placeholder="Filter catalog..."
                    className="h-8 px-3 rounded-full bg-black border border-neutral-800 text-xs text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-500 w-44 sm:w-56"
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
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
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
                      ))}
                    </div>
                    {hasMoreRows && (
                      <div className="p-3 border-t border-neutral-900 text-center">
                        <button
                          type="button"
                          onClick={() => setCatalogVisibleCount((c) => c + 100)}
                          className="h-9 px-5 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900"
                        >
                          Show more ({filteredAdminCatalog.length - visibleRows.length} remaining)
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

            {statusMsg && (
              <div className="border border-neutral-700 rounded-xl px-3.5 py-2.5 text-xs text-neutral-200 bg-neutral-950">
                {statusMsg}
              </div>
            )}
            {errorMsg && (
              <div className="border border-white/50 rounded-xl px-3.5 py-2.5 text-xs text-white bg-neutral-950">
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
            {srcKind === 'omdb_embed' && (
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
              <div className="border border-neutral-700 rounded-xl px-3.5 py-2.5 text-xs text-neutral-200 bg-neutral-950">
                {statusMsg}
              </div>
            )}
            {errorMsg && (
              <div className="border border-white/50 rounded-xl px-3.5 py-2.5 text-xs text-white bg-neutral-950">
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

      {/* AIT PREMIUM MANAGER */}
      {section === 'premium' && (
        <AdminPremiumManager catalog={catalog} />
      )}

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
