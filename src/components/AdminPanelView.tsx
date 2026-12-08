import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  DownloadCloud,
  Edit3,
  Film,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Trash2,
  Upload,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  DEFAULT_HOMEPAGE_SECTIONS,
  deleteCategory,
  deleteEpisodeItem,
  deleteExternalSource,
  deleteMediaItem,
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
  uploadPosterImage,
} from '../services/firestoreService';
import { auth } from '../lib/firebase';
import {
  aiGenerateDescription,
  aiSuggestMetadata,
} from '../services/nvidiaAiService';
import {
  buildEmbedTemplateUrl,
  fetchOmdbDetails,
  fetchOmdbSeasonEpisodes,
  parseImdbInput,
  searchOmdb,
} from '../services/omdbService';
import {
  authenticateJellyfin,
  fetchJellyfinLibraryItems,
} from '../services/jellyfinService';
import { categoryLabel, categoryPluralLabel, extractReadableError } from '../lib/validators';
import type {
  CategoryItem,
  EpisodeItem,
  ExternalSource,
  ExternalSourceKind,
  HomepageConfig,
  MediaCategory,
  MediaItem,
  MediaSourceType,
  NvidiaAiConfig,
  OmdbApiConfig,
  OmdbMediaDetails,
  OmdbSearchResult,
  OmdbSeasonSummary,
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

const SOURCE_TYPE_OPTIONS: { value: MediaSourceType; label: string }[] = [
  { value: 'direct', label: 'Direct Media URL (MP4 / WebM / MKV / HLS)' },
  { value: 'embed', label: 'External Embed URL' },
  { value: 'pdf', label: 'PDF Document URL' },
];

const EPISODE_SOURCE_OPTIONS: { value: MediaSourceType; label: string }[] = [
  { value: 'direct', label: 'Direct Stream URL' },
  { value: 'embed', label: 'Embed URL' },
  { value: 'pdf', label: 'PDF URL' },
];

const OMDB_MODE_OPTIONS = [
  { value: 'auto', label: 'Auto (ID or Title)' },
  { value: 'movie', label: 'Movie Only' },
  { value: 'tv', label: 'TV Series Only' },
];

export const AdminPanelView: React.FC<AdminPanelViewProps> = ({
  user,
  catalog,
  categories,
  externalSources,
  homepageConfig,
  aiConfig,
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

  // Content form state
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<MediaCategory>('movie');
  const [genresText, setGenresText] = useState('');
  const [releaseYear, setReleaseYear] = useState('');
  const [thumbnailUrl, setThumbnailUrl] = useState('');
  const [sourceType, setSourceType] = useState<MediaSourceType>('direct');
  const [mediaUrl, setMediaUrl] = useState('');
  const [embedUrl, setEmbedUrl] = useState('');
  const [subtitleUrl, setSubtitleUrl] = useState('');
  const [durationSeconds, setDurationSeconds] = useState('');
  const [authorOrCreator, setAuthorOrCreator] = useState('');
  const [externalSourceId, setExternalSourceId] = useState('');
  const [imdbId, setImdbId] = useState('');
  const [tmdbId, setTmdbId] = useState<number | null>(null);
  const [tmdbMediaType, setTmdbMediaType] = useState<'movie' | 'tv' | ''>('');
  const [featured, setFeatured] = useState(false);
  const [extractPageUrl, setExtractPageUrl] = useState('');
  const [extractingStream, setExtractingStream] = useState(false);
  const [extractedCandidates, setExtractedCandidates] = useState<
    Array<{ url: string; format: string; label: string }>
  >([]);

  // OMDb / IMDb Lookup & Auto-fetch state
  const [omdbQuery, setOmdbQuery] = useState('');
  const [omdbMode, setOmdbMode] = useState<'auto' | 'movie' | 'tv'>('auto');
  const [omdbResults, setOmdbResults] = useState<OmdbSearchResult[]>([]);
  const [omdbSeasons, setOmdbSeasons] = useState<OmdbSeasonSummary[]>([]);
  const [omdbBusy, setOmdbBusy] = useState(false);
  const lastAutoFetchedRef = useRef<string>('');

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

  const categoryOptions = useMemo(
    () => ALL_CATEGORIES.map((c) => ({ value: c, label: categoryLabel(c) })),
    []
  );

  const catMediaTypeOptions = useMemo(
    () => [
      { value: 'all', label: 'All Media Types' },
      ...ALL_CATEGORIES.map((c) => ({ value: c, label: categoryPluralLabel(c) })),
    ],
    []
  );

  const providerOptions = useMemo(
    () => [
      { value: '', label: 'None' },
      ...externalSources.map((s) => ({ value: s.id, label: s.name })),
    ],
    [externalSources]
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
    setMediaUrl('');
    setEmbedUrl('');
    setSubtitleUrl('');
    setDurationSeconds('');
    setAuthorOrCreator('');
    setExternalSourceId('');
    setImdbId('');
    setTmdbId(null);
    setTmdbMediaType('');
    setOmdbQuery('');
    setOmdbResults([]);
    setOmdbSeasons([]);
    setFeatured(false);
  };

  const applyOmdbDetails = (details: OmdbMediaDetails) => {
    setTitle(details.title);
    setDescription(details.description);
    setCategory(details.category);
    setGenresText(details.genres.join(', '));
    setReleaseYear(details.releaseYear ? String(details.releaseYear) : '');
    setDurationSeconds(details.durationSeconds ? String(details.durationSeconds) : '');
    setAuthorOrCreator(details.authorOrCreator);
    setImdbId(details.imdbId);
    setTmdbMediaType(details.mediaType);
    setOmdbSeasons(details.seasons || []);
    setOmdbResults([]);

    if (details.posterUrl) {
      setThumbnailUrl(details.posterUrl);
    }

    // Auto-fill embed URL if a provider template source is selected or enabled
    const selectedSrc = externalSources.find((s) => s.id === externalSourceId);
    const embedTemplateSrc =
      (selectedSrc &&
      (selectedSrc.sourceKind === 'omdb_embed' ||
        selectedSrc.sourceKind === 'tmdb_embed' ||
        selectedSrc.sourceKind === 'embed')
        ? selectedSrc
        : null) ||
      externalSources.find(
        (s) =>
          s.enabled &&
          (s.sourceKind === 'omdb_embed' ||
            s.sourceKind === 'tmdb_embed' ||
            s.sourceKind === 'embed')
      );

    if (embedTemplateSrc && !embedUrl.trim() && !mediaUrl.trim()) {
      const built = buildEmbedTemplateUrl(embedTemplateSrc.baseUrl, {
        id: details.imdbId,
        imdbId: details.imdbId,
        mediaType: details.mediaType,
        season: 1,
        episode: 1,
      });
      if (built) {
        setExternalSourceId(embedTemplateSrc.id);
        setSourceType('embed');
        setEmbedUrl(built);
      }
    }

    setStatusMsg(
      `Auto-fetched "${details.title}" (${categoryLabel(details.category)}${
        details.genres.length ? ` · ${details.genres.join(', ')}` : ''
      }) from IMDb ${details.imdbId}.`
    );
  };

  const handleOmdbLookup = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? omdbQuery).trim();
    if (!q) {
      setErrorMsg('Enter an IMDb ID (e.g. tt1375666) or Title (e.g. Inception).');
      return;
    }
    setErrorMsg(null);
    setStatusMsg(null);
    setOmdbBusy(true);
    try {
      const parsed = parseImdbInput(q);
      const effectiveType = omdbMode;
      if (parsed?.imdbId) {
        const details = await fetchOmdbDetails({
          imdbId: parsed.imdbId,
          mediaType: effectiveType,
        });
        applyOmdbDetails(details);
      } else {
        // Try direct exact title fetch first
        try {
          const directDetails = await fetchOmdbDetails({
            title: q,
            mediaType: effectiveType,
          });
          if (directDetails && directDetails.title.toLowerCase() === q.toLowerCase()) {
            applyOmdbDetails(directDetails);
            return;
          }
        } catch {
          // Fall back to title search
        }

        const results = await searchOmdb(q, effectiveType);
        setOmdbResults(results);
        if (results.length === 1) {
          const details = await fetchOmdbDetails({
            imdbId: results[0].imdbId,
            mediaType: results[0].mediaType,
          });
          applyOmdbDetails(details);
        } else if (results.length === 0) {
          setErrorMsg(`No OMDb results found for "${q}".`);
        }
      }
    } catch (err) {
      setErrorMsg(extractReadableError(err, 'OMDb lookup failed.'));
    } finally {
      setOmdbBusy(false);
    }
  };

  const handleSelectOmdbResult = async (result: OmdbSearchResult) => {
    setErrorMsg(null);
    setOmdbBusy(true);
    try {
      const details = await fetchOmdbDetails({
        imdbId: result.imdbId,
        mediaType: result.mediaType,
      });
      applyOmdbDetails(details);
    } catch (err) {
      setErrorMsg(extractReadableError(err, 'Failed to load OMDb details.'));
    } finally {
      setOmdbBusy(false);
    }
  };

  // Auto-fetch hook: automatically fetches when admin enters an IMDb ID or pauses typing a title
  useEffect(() => {
    const trimmed = omdbQuery.trim();
    if (!trimmed) {
      setOmdbResults([]);
      return;
    }

    // 1. Instant auto-fetch if it's an IMDb ID (e.g. tt1234567 or imdb URL)
    const imdbMatch = trimmed.match(/(?:imdb\.com\/title\/)?(tt\d{5,12})/i);
    if (imdbMatch) {
      const id = imdbMatch[1].toLowerCase();
      if (id !== lastAutoFetchedRef.current) {
        lastAutoFetchedRef.current = id;
        void handleOmdbLookup(id);
      }
      return;
    }

    // 2. Debounced search/fetch if it's a title of at least 3 characters
    if (trimmed.length < 3) return;
    const timer = setTimeout(() => {
      if (trimmed !== lastAutoFetchedRef.current) {
        lastAutoFetchedRef.current = trimmed;
        void handleOmdbLookup(trimmed);
      }
    }, 600);

    return () => clearTimeout(timer);
  }, [omdbQuery, omdbMode]);

  const startEditItem = async (item: MediaItem) => {
    setErrorMsg(null);
    setEditingId(item.id);
    setTitle(item.title);
    setDescription(item.description);
    setCategory(item.category);
    setGenresText(item.genres.join(', '));
    setReleaseYear(item.releaseYear ? String(item.releaseYear) : '');
    setThumbnailUrl(item.thumbnailUrl);
    setSourceType(item.sourceType);
    setDurationSeconds(item.durationSeconds ? String(item.durationSeconds) : '');
    setAuthorOrCreator(item.authorOrCreator);
    setImdbId(item.imdbId || (item.tmdbId ? `tt${item.tmdbId}` : ''));
    setTmdbId(item.tmdbId ?? null);
    setTmdbMediaType(item.tmdbMediaType ?? '');
    setFeatured(item.featured);
    setSection('content');
    window.scrollTo({ top: 0, behavior: 'smooth' });

    try {
      const secret = await fetchMediaSourceSecret(item.id);
      setMediaUrl(secret?.mediaUrl || '');
      setEmbedUrl(secret?.embedUrl || '');
      setSubtitleUrl(secret?.subtitleUrl || '');
      setExternalSourceId(secret?.externalSourceId || '');
    } catch {
      setMediaUrl('');
      setEmbedUrl('');
      setSubtitleUrl('');
      setExternalSourceId('');
    }
  };

  const handleSaveMedia = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setStatusMsg(null);
    if (!title.trim()) {
      setErrorMsg('Title is required.');
      return;
    }
    setBusy(true);
    try {
      const parsedGenres = genresText
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean);

      await saveMediaItem(
        {
          id: editingId,
          title,
          description,
          category,
          genres: parsedGenres,
          releaseYear: releaseYear ? Number(releaseYear) : null,
          thumbnailUrl,
          sourceType,
          mediaUrl,
          embedUrl,
          subtitleUrl,
          durationSeconds: durationSeconds ? Number(durationSeconds) : null,
          authorOrCreator,
          featured,
          externalSourceId,
          imdbId: imdbId.trim() || null,
          tmdbId,
          tmdbMediaType,
        },
        user.uid
      );
      if (parsedGenres.length > 0) {
        await syncGenreCategories(parsedGenres, category, categories);
      }
      await onRefreshData();
      setStatusMsg(
        editingId
          ? 'Media item updated and stream token sealed.'
          : 'Media item published and live for all users.'
      );
      resetContentForm();
    } catch (err) {
      setErrorMsg(extractReadableError(err, 'Failed to save media item.'));
    } finally {
      setBusy(false);
    }
  };

  const handlePosterFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    setBusy(true);
    try {
      const url = await uploadPosterImage(file);
      setThumbnailUrl(url);
      setStatusMsg('Poster uploaded.');
    } catch (err) {
      setErrorMsg(
        `${extractReadableError(err, 'Upload failed.')} (You can paste a direct image URL instead.)`
      );
    } finally {
      setBusy(false);
    }
  };

  const handleAiGenerateDesc = async () => {
    if (!title.trim()) {
      setErrorMsg('Enter a title first so NVIDIA AI can generate a description.');
      return;
    }
    setErrorMsg(null);
    setBusy(true);
    try {
      const generated = await aiGenerateDescription(aiConfig, title, category, authorOrCreator);
      setDescription(generated);
      setStatusMsg('Description generated via NVIDIA AI.');
    } catch (err) {
      setErrorMsg(extractReadableError(err, 'NVIDIA AI request failed.'));
    } finally {
      setBusy(false);
    }
  };

  const handleAiSuggestMeta = async () => {
    if (!title.trim()) {
      setErrorMsg('Enter a title first for AI metadata suggestions.');
      return;
    }
    setErrorMsg(null);
    setBusy(true);
    try {
      const suggested = await aiSuggestMetadata(aiConfig, title, description);
      setCategory(suggested.category);
      if (suggested.genres.length > 0) {
        setGenresText(suggested.genres.join(', '));
      }
      setStatusMsg('Category & genres suggested via NVIDIA AI.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'NVIDIA AI request failed.');
    } finally {
      setBusy(false);
    }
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
          disabled={busy || catalog.length === 0}
          onClick={async () => {
            setBusy(true);
            setErrorMsg(null);
            try {
              const updated = await reSealAllAdminSources(catalog);
              await onRefreshData();
              setStatusMsg(`Re-sealed ${updated} stream tokens.`);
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
            onClick={() => setSection(key)}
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
          {/* OMDb / IMDb Auto-Import Bar */}
          <div className="border border-neutral-800 rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-white flex items-center gap-2">
                  <span>Import from OMDb / IMDb</span>
                  <span className="text-[10px] font-semibold tracking-wider uppercase px-2 py-0.5 rounded-full bg-neutral-900 border border-neutral-800 text-neutral-300">
                    Auto-Fetch
                  </span>
                </h2>
                <p className="text-xs text-neutral-400 mt-0.5">
                  Enter an IMDb ID (e.g. <span className="text-neutral-200 font-mono">tt1375666</span>) or Title (e.g. <span className="text-neutral-200">Inception</span>) — poster, category, genres, and metadata auto-fetch instantly.
                </p>
              </div>
              {imdbId && (
                <a
                  href={`https://www.imdb.com/title/${imdbId}/`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3 py-1 rounded-full border border-neutral-800 text-xs font-mono text-neutral-300 hover:text-white hover:border-neutral-700 transition-colors inline-flex items-center gap-1.5"
                >
                  <span>IMDb #{imdbId}</span>
                </a>
              )}
            </div>

            <div className="flex flex-col sm:flex-row gap-2.5">
              <div className="relative flex-1">
                <Search
                  className="w-4 h-4 text-neutral-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  strokeWidth={1.75}
                />
                <input
                  type="text"
                  value={omdbQuery}
                  onChange={(e) => setOmdbQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleOmdbLookup();
                    }
                  }}
                  placeholder="IMDb ID (e.g. tt1375666) or Title (e.g. Inception)..."
                  className="w-full h-11 pl-10 pr-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-500"
                />
              </div>

              <CustomSelect
                value={omdbMode}
                options={OMDB_MODE_OPTIONS}
                onChange={(v) => setOmdbMode(v as 'auto' | 'movie' | 'tv')}
                ariaLabel="OMDb Lookup Mode"
                className="sm:w-48"
              />

              <button
                type="button"
                disabled={omdbBusy}
                onClick={() => void handleOmdbLookup()}
                className="h-11 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 disabled:opacity-50 flex items-center justify-center gap-1.5 shrink-0 transition-colors"
              >
                {omdbBusy ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <DownloadCloud className="w-4 h-4" />
                )}
                <span>{omdbBusy ? 'Fetching...' : 'Fetch OMDb'}</span>
              </button>
            </div>

            {omdbResults.length > 0 && (
              <div className="border border-neutral-800 rounded-xl divide-y divide-neutral-900 max-h-72 overflow-y-auto">
                {omdbResults.map((res) => (
                  <button
                    key={res.imdbId}
                    type="button"
                    onClick={() => handleSelectOmdbResult(res)}
                    className="w-full p-3 text-left hover:bg-neutral-950 transition-colors flex items-center gap-3"
                  >
                    {res.posterUrl ? (
                      <img
                        src={res.posterUrl}
                        alt={res.title}
                        className="w-10 h-14 rounded-lg object-cover border border-neutral-800 shrink-0"
                      />
                    ) : (
                      <div className="w-10 h-14 rounded-lg border border-neutral-800 bg-neutral-950 flex items-center justify-center shrink-0">
                        <Film className="w-4 h-4 text-neutral-600" />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-white truncate">{res.title}</div>
                      <div className="text-xs text-neutral-500 font-mono-tabular mt-0.5">
                        {res.mediaType === 'tv' ? 'TV Series' : 'Movie'}
                        {res.releaseYear ? ` · ${res.releaseYear}` : ''} · IMDb {res.imdbId}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {omdbSeasons.length > 0 && (
              <p className="text-xs text-neutral-400">
                Detected {omdbSeasons.length} seasons on OMDb. Publish this series first, then click <span className="text-white">Episodes</span> below to batch-import any season.
              </p>
            )}
          </div>

          <form
            onSubmit={handleSaveMedia}
            className="border border-neutral-800 rounded-2xl p-5 space-y-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-white">
                {editingId ? 'Edit Media Item' : 'Add Media Item'}
              </h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleAiSuggestMeta}
                  className="h-8 px-3 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 flex items-center gap-1.5"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>AI Categorize</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleAiGenerateDesc}
                  className="h-8 px-3 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 flex items-center gap-1.5"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>AI Description</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">Title *</label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                />
              </div>

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">Category *</label>
                <CustomSelect
                  value={category}
                  options={categoryOptions}
                  onChange={(val) => {
                    const nextCat = val as MediaCategory;
                    setCategory(nextCat);
                    if (nextCat === 'pdf') setSourceType('pdf');
                  }}
                  ariaLabel="Media Category"
                />
              </div>

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">
                  Creator / Artist / Instructor
                </label>
                <input
                  type="text"
                  value={authorOrCreator}
                  onChange={(e) => setAuthorOrCreator(e.target.value)}
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                />
              </div>

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">
                  Genres (comma-separated)
                </label>
                <input
                  type="text"
                  value={genresText}
                  onChange={(e) => setGenresText(e.target.value)}
                  placeholder="Sci-Fi, Documentary, Ambient"
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                />
              </div>

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">Release Year</label>
                <input
                  type="number"
                  min={1888}
                  max={2100}
                  value={releaseYear}
                  onChange={(e) => setReleaseYear(e.target.value)}
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                />
              </div>

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">IMDb ID</label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={imdbId}
                    onChange={(e) => setImdbId(e.target.value)}
                    placeholder="e.g. tt1375666"
                    className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm font-mono text-white focus:outline-none focus:border-neutral-500"
                  />
                  {imdbId && (
                    <a
                      href={`https://www.imdb.com/title/${imdbId}/`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="h-11 px-3 rounded-xl border border-neutral-800 text-xs text-neutral-300 hover:text-white flex items-center shrink-0 transition-colors"
                    >
                      IMDb
                    </a>
                  )}
                </div>
              </div>

              {/* Auto-Extract Stream URL from page */}
              <div className="sm:col-span-2 border border-neutral-800 rounded-2xl p-4 space-y-2.5 bg-neutral-950 overflow-hidden">
                <label className="block text-xs font-semibold text-white">
                  Auto-Extract HLS / Stream from Web Page
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    inputMode="url"
                    value={extractPageUrl}
                    onChange={(e) => setExtractPageUrl(e.target.value)}
                    placeholder="Paste page or player URL (e.g. https://sleepy.lat/m/...)"
                    className="w-full sm:flex-1 min-w-0 h-10 px-3.5 rounded-xl bg-black border border-neutral-800 text-xs text-white focus:outline-none focus:border-neutral-500"
                  />
                  <button
                    type="button"
                    disabled={busy || extractingStream}
                    onClick={async () => {
                      const targetUrl = extractPageUrl.trim();
                      if (!targetUrl) {
                        setErrorMsg('Enter a URL to extract from.');
                        return;
                      }
                      setExtractingStream(true);
                      setErrorMsg(null);
                      setStatusMsg(null);
                      setExtractedCandidates([]);
                      try {
                        let token = '';
                        if (auth.currentUser) {
                          token = await auth.currentUser.getIdToken();
                        }
                        const res = await fetch('/api/admin/extract-hls', {
                          method: 'POST',
                          headers: {
                            'Content-Type': 'application/json',
                            ...(token ? { Authorization: `Bearer ${token}` } : {}),
                          },
                          body: JSON.stringify({ targetUrl }),
                        });
                        const data = (await res.json().catch(() => null)) as {
                          streamUrl?: string;
                          format?: string;
                          candidates?: Array<{ url: string; format: string; label: string }>;
                          error?: string;
                        } | null;
                        if (!res.ok || !data?.streamUrl) {
                          throw new Error(data?.error || 'Failed to extract stream from URL.');
                        }
                        if (Array.isArray(data.candidates)) {
                          setExtractedCandidates(data.candidates);
                        }
                        // Direct playable HLS/MP4 streams belong in Direct Media URL so the native player handles them
                        setSourceType('direct');
                        setMediaUrl(data.streamUrl);
                        setStatusMsg(`Successfully extracted and assigned nicest stream: ${data.streamUrl}`);
                      } catch (err) {
                        setErrorMsg(extractReadableError(err, 'Extraction failed.'));
                      } finally {
                        setExtractingStream(false);
                      }
                    }}
                    className="w-full sm:w-auto h-10 px-4 rounded-xl bg-white text-black text-xs font-semibold hover:bg-neutral-200 disabled:opacity-50 shrink-0 whitespace-nowrap transition-colors"
                  >
                    {extractingStream ? 'Extracting Stream...' : 'Extract Nicest Stream'}
                  </button>
                </div>

                {extractedCandidates.length > 1 && (
                  <div className="pt-1 space-y-1.5">
                    <p className="text-[11px] text-neutral-400">
                      Other detected streams ({extractedCandidates.length}):
                    </p>
                    <div className="space-y-1 max-h-32 overflow-y-auto">
                      {extractedCandidates.map((cand) => {
                        const active = mediaUrl === cand.url;
                        return (
                          <button
                            key={cand.url}
                            type="button"
                            onClick={() => {
                              setSourceType('direct');
                              setMediaUrl(cand.url);
                              setStatusMsg(`Selected ${cand.label}: ${cand.url}`);
                            }}
                            className={`w-full text-left px-2.5 py-1.5 rounded-lg border text-[11px] transition-colors flex items-center justify-between gap-2 ${
                              active
                                ? 'border-white bg-neutral-900 text-white'
                                : 'border-neutral-800 bg-black text-neutral-400 hover:text-white'
                            }`}
                          >
                            <span className="font-medium shrink-0">{cand.label}</span>
                            <span className="truncate font-mono text-[10px] opacity-80">{cand.url}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">Source Type *</label>
                <CustomSelect
                  value={sourceType}
                  options={SOURCE_TYPE_OPTIONS}
                  onChange={(val) => setSourceType(val as MediaSourceType)}
                  ariaLabel="Source Type"
                />
              </div>

              {sourceType === 'direct' && (
                <div>
                  <label className="block text-xs text-neutral-400 mb-1.5">
                    Direct Stream URL (.m3u8, .mp4, .mkv) *
                  </label>
                  <input
                    type="text"
                    inputMode="url"
                    value={mediaUrl}
                    onChange={(e) => setMediaUrl(e.target.value)}
                    placeholder="https://... (.m3u8, .mp4, .mkv)"
                    className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                  />
                </div>
              )}

              {sourceType === 'embed' && (
                <div>
                  <label className="block text-xs text-neutral-400 mb-1.5">
                    External Embed URL *
                  </label>
                  <input
                    type="text"
                    inputMode="url"
                    value={embedUrl}
                    onChange={(e) => setEmbedUrl(e.target.value)}
                    placeholder="https://..."
                    className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                  />
                </div>
              )}

              {sourceType === 'pdf' && (
                <div>
                  <label className="block text-xs text-neutral-400 mb-1.5">
                    PDF Document URL *
                  </label>
                  <input
                    type="text"
                    inputMode="url"
                    value={mediaUrl}
                    onChange={(e) => setMediaUrl(e.target.value)}
                    placeholder="https://... (.pdf)"
                    className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">
                  Subtitle Track URL (.vtt or .srt)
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

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">
                  Duration (seconds)
                </label>
                <input
                  type="number"
                  min={0}
                  value={durationSeconds}
                  onChange={(e) => setDurationSeconds(e.target.value)}
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs text-neutral-400 mb-1.5">
                Poster / Thumbnail URL (or upload image)
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  inputMode="url"
                  value={thumbnailUrl}
                  onChange={(e) => setThumbnailUrl(e.target.value)}
                  placeholder="https://..."
                  className="flex-1 h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                />
                <label className="h-11 px-4 rounded-xl border border-neutral-800 text-xs text-white hover:bg-neutral-900 flex items-center gap-1.5 cursor-pointer shrink-0">
                  <Upload className="w-3.5 h-3.5" />
                  <span>Upload</span>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handlePosterFile}
                    className="hidden"
                  />
                </label>
              </div>
            </div>

            {externalSources.length > 0 && (
              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">
                  Authorized Provider
                </label>
                <CustomSelect
                  value={externalSourceId}
                  options={providerOptions}
                  onChange={setExternalSourceId}
                  ariaLabel="Authorized Provider"
                />
              </div>
            )}

            <div>
              <label className="block text-xs text-neutral-400 mb-1.5">Description</label>
              <textarea
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full p-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
              />
            </div>

            <label className="flex items-center gap-2.5 text-sm text-neutral-300 cursor-pointer">
              <input
                type="checkbox"
                checked={featured}
                onChange={(e) => setFeatured(e.target.checked)}
                className="accent-white w-4 h-4"
              />
              <span>Feature on homepage</span>
            </label>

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

            <div className="flex items-center gap-3">
              <button
                type="submit"
                disabled={busy}
                className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50 transition-colors"
              >
                {busy ? 'Saving...' : editingId ? 'Save Changes' : 'Publish Media'}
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
            <div className="px-4 py-3 border-b border-neutral-900 text-xs text-neutral-400">
              Existing Catalog ({catalog.length})
            </div>
            {catalog.length === 0 ? (
              <div className="p-6 text-center text-sm text-neutral-500">
                No catalog items published yet.
              </div>
            ) : (
              <div className="divide-y divide-neutral-900">
                {catalog.map((item) => (
                  <div
                    key={item.id}
                    className="px-4 py-3 flex items-center justify-between gap-3"
                  >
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
