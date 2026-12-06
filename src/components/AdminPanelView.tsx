import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Edit3,
  Plus,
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
  isVerifiedAdminEmail,
  saveCategory,
  saveEpisodeItem,
  saveExternalSource,
  saveHomepageConfig,
  saveMediaItem,
  updateUserStatusAdmin,
  uploadPosterImage,
} from '../services/firestoreService';
import {
  aiGenerateDescription,
  aiSuggestMetadata,
} from '../services/nvidiaAiService';
import { categoryLabel, categoryPluralLabel } from '../lib/validators';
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
  UserProfile,
} from '../types';

interface AdminPanelViewProps {
  user: User | null;
  catalog: MediaItem[];
  categories: CategoryItem[];
  externalSources: ExternalSource[];
  homepageConfig: HomepageConfig;
  aiConfig: NvidiaAiConfig;
  onBack: () => void;
  onRefreshData: () => Promise<void>;
}

type AdminSection = 'overview' | 'content' | 'categories' | 'homepage' | 'sources' | 'users';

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

export const AdminPanelView: React.FC<AdminPanelViewProps> = ({
  user,
  catalog,
  categories,
  externalSources,
  homepageConfig,
  aiConfig,
  onBack,
  onRefreshData,
}) => {
  const [section, setSection] = useState<AdminSection>('overview');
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
  const [featured, setFeatured] = useState(false);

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

  // Categories form
  const [catName, setCatName] = useState('');
  const [catMediaType, setCatMediaType] = useState<CategoryItem['mediaType']>('all');

  // External sources form
  const [srcName, setSrcName] = useState('');
  const [srcBaseUrl, setSrcBaseUrl] = useState('');
  const [srcKind, setSrcKind] = useState<ExternalSourceKind>('provider');
  const [srcNotes, setSrcNotes] = useState('');

  // Homepage section order/enabled
  const [enabledSections, setEnabledSections] = useState<string[]>(
    homepageConfig.enabledSections?.length
      ? homepageConfig.enabledSections
      : DEFAULT_HOMEPAGE_SECTIONS
  );

  // Users
  const [usersList, setUsersList] = useState<UserProfile[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);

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
    setFeatured(false);
  };

  const startEditItem = (item: MediaItem) => {
    setEditingId(item.id);
    setTitle(item.title);
    setDescription(item.description);
    setCategory(item.category);
    setGenresText(item.genres.join(', '));
    setReleaseYear(item.releaseYear ? String(item.releaseYear) : '');
    setThumbnailUrl(item.thumbnailUrl);
    setSourceType(item.sourceType);
    setMediaUrl(item.mediaUrl);
    setEmbedUrl(item.embedUrl);
    setSubtitleUrl(item.subtitleUrl);
    setDurationSeconds(item.durationSeconds ? String(item.durationSeconds) : '');
    setAuthorOrCreator(item.authorOrCreator);
    setExternalSourceId(item.externalSourceId || '');
    setFeatured(item.featured);
    setSection('content');
    window.scrollTo({ top: 0, behavior: 'smooth' });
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
      await saveMediaItem(
        {
          id: editingId,
          title,
          description,
          category,
          genres: genresText
            .split(',')
            .map((g) => g.trim())
            .filter(Boolean),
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
        },
        user.uid
      );
      await onRefreshData();
      setStatusMsg(editingId ? 'Media item updated.' : 'Media item published.');
      resetContentForm();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save media item.');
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
        err instanceof Error
          ? `${err.message} (You can paste a direct image URL instead.)`
          : 'Upload failed — paste a direct image URL instead.'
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
      setErrorMsg(err instanceof Error ? err.message : 'NVIDIA AI request failed.');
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
    try {
      const list = await fetchEpisodes(item.id);
      setEpisodes(list);
      setEpNumber(String(list.length + 1));
    } catch {
      setEpisodes([]);
    }
  };

  const handleAddEpisode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!episodeParent || !epTitle.trim()) return;
    setBusy(true);
    setErrorMsg(null);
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
      setStatusMsg('Episode added.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save episode.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="min-w-[44px] min-h-[44px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900"
            aria-label="Back to profile"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-white">Admin Panel</h1>
            <p className="text-xs text-neutral-500">{user.email}</p>
          </div>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {(
          [
            ['overview', 'Overview'],
            ['content', 'Content'],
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
        <div className="border border-neutral-700 rounded-xl px-4 py-3 text-xs text-white bg-neutral-950">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="border border-neutral-700 rounded-xl px-4 py-3 text-xs text-neutral-200 bg-neutral-950">
          {errorMsg}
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
            className="border border-neutral-800 rounded-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between gap-2">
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
                <select
                  value={category}
                  onChange={(e) => {
                    const nextCat = e.target.value as MediaCategory;
                    setCategory(nextCat);
                    if (nextCat === 'pdf') setSourceType('pdf');
                  }}
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none"
                >
                  {ALL_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {categoryLabel(c)}
                    </option>
                  ))}
                </select>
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
                <label className="block text-xs text-neutral-400 mb-1.5">Source Type</label>
                <select
                  value={sourceType}
                  onChange={(e) => setSourceType(e.target.value as MediaSourceType)}
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none"
                >
                  <option value="direct">Direct Media URL</option>
                  <option value="embed">External Embed URL</option>
                  <option value="pdf">PDF Document URL</option>
                </select>
              </div>

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">
                  Direct Media / Audio / PDF URL
                </label>
                <input
                  type="url"
                  value={mediaUrl}
                  onChange={(e) => setMediaUrl(e.target.value)}
                  placeholder="https://..."
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                />
              </div>

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">
                  External Embed URL
                </label>
                <input
                  type="url"
                  value={embedUrl}
                  onChange={(e) => setEmbedUrl(e.target.value)}
                  placeholder="https://..."
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
                />
              </div>

              <div>
                <label className="block text-xs text-neutral-400 mb-1.5">
                  Subtitle Track URL (.vtt)
                </label>
                <input
                  type="url"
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
                  type="url"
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
                <select
                  value={externalSourceId}
                  onChange={(e) => setExternalSourceId(e.target.value)}
                  className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none"
                >
                  <option value="">None</option>
                  {externalSources.map((src) => (
                    <option key={src.id} value={src.id}>
                      {src.name}
                    </option>
                  ))}
                </select>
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

              <form onSubmit={handleAddEpisode} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <input
                  type="text"
                  required
                  placeholder="Episode / lesson title"
                  value={epTitle}
                  onChange={(e) => setEpTitle(e.target.value)}
                  className="sm:col-span-2 h-10 px-3 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <div className="flex gap-2">
                  <input
                    type="number"
                    min={1}
                    placeholder="S"
                    value={epSeason}
                    onChange={(e) => setEpSeason(e.target.value)}
                    className="w-1/2 h-10 px-3 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                  />
                  <input
                    type="number"
                    min={1}
                    placeholder="E"
                    value={epNumber}
                    onChange={(e) => setEpNumber(e.target.value)}
                    className="w-1/2 h-10 px-3 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                  />
                </div>
                <select
                  value={epSourceType}
                  onChange={(e) => setEpSourceType(e.target.value as MediaSourceType)}
                  className="h-10 px-3 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                >
                  <option value="direct">Direct URL</option>
                  <option value="embed">Embed URL</option>
                  <option value="pdf">PDF URL</option>
                </select>
                <input
                  type="url"
                  placeholder="Direct media URL"
                  value={epMediaUrl}
                  onChange={(e) => setEpMediaUrl(e.target.value)}
                  className="h-10 px-3 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <input
                  type="url"
                  placeholder="Embed URL"
                  value={epEmbedUrl}
                  onChange={(e) => setEpEmbedUrl(e.target.value)}
                  className="h-10 px-3 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <input
                  type="url"
                  placeholder="Subtitle .vtt URL"
                  value={epSubtitleUrl}
                  onChange={(e) => setEpSubtitleUrl(e.target.value)}
                  className="h-10 px-3 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <input
                  type="text"
                  placeholder="Short episode description"
                  value={epDescription}
                  onChange={(e) => setEpDescription(e.target.value)}
                  className="sm:col-span-2 h-10 px-3 rounded-xl bg-black border border-neutral-800 text-sm text-white"
                />
                <button
                  type="submit"
                  disabled={busy}
                  className="h-10 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 flex items-center justify-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Episode</span>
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
                        onClick={async () => {
                          await deleteEpisodeItem(episodeParent.id, ep.id);
                          setEpisodes(await fetchEpisodes(episodeParent.id));
                        }}
                        className="p-1.5 text-neutral-400 hover:text-white"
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
                        onClick={async () => {
                          await deleteMediaItem(item.id);
                          await onRefreshData();
                          setStatusMsg(`Deleted "${item.title}".`);
                        }}
                        className="min-w-[36px] min-h-[36px] rounded-full border border-neutral-800 flex items-center justify-center text-neutral-300 hover:text-white"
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
              try {
                await saveCategory(catName, catMediaType);
                setCatName('');
                await onRefreshData();
                setStatusMsg('Category/genre saved.');
              } catch (err) {
                setErrorMsg(err instanceof Error ? err.message : 'Failed to add category.');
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
            <select
              value={catMediaType}
              onChange={(e) => setCatMediaType(e.target.value as CategoryItem['mediaType'])}
              className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
            >
              <option value="all">All Media Types</option>
              {ALL_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {categoryPluralLabel(c)}
                </option>
              ))}
            </select>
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
                    onClick={async () => {
                      await deleteCategory(c.id);
                      await onRefreshData();
                    }}
                    className="p-2 text-neutral-400 hover:text-white"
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
                try {
                  const featuredIds = catalog.filter((m) => m.featured).map((m) => m.id);
                  await saveHomepageConfig(featuredIds, enabledSections);
                  await onRefreshData();
                  setStatusMsg('Homepage sections saved.');
                } catch (err) {
                  setErrorMsg(err instanceof Error ? err.message : 'Failed to save layout.');
                } finally {
                  setBusy(false);
                }
              }}
              className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200"
            >
              Save Homepage Layout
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
                      onClick={async () => {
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
                            mediaUrl: item.mediaUrl,
                            embedUrl: item.embedUrl,
                            subtitleUrl: item.subtitleUrl,
                            durationSeconds: item.durationSeconds,
                            authorOrCreator: item.authorOrCreator,
                            featured: !item.featured,
                            externalSourceId: item.externalSourceId,
                          },
                          user.uid
                        );
                        await onRefreshData();
                      }}
                      className={`h-8 px-3 rounded-full border text-xs flex items-center gap-1.5 ${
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
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!srcName.trim() || !srcBaseUrl.trim()) return;
              setBusy(true);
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
                setStatusMsg('Authorized source added.');
              } catch (err) {
                setErrorMsg(err instanceof Error ? err.message : 'Failed to save source.');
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
                placeholder="Provider name"
                value={srcName}
                onChange={(e) => setSrcName(e.target.value)}
                className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
              />
              <input
                type="url"
                required
                placeholder="https://example.org"
                value={srcBaseUrl}
                onChange={(e) => setSrcBaseUrl(e.target.value)}
                className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
              />
              <select
                value={srcKind}
                onChange={(e) => setSrcKind(e.target.value as ExternalSourceKind)}
                className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
              >
                <option value="provider">Provider</option>
                <option value="embed">Video Embed</option>
                <option value="direct_video">Direct Video</option>
                <option value="audio">Audio Source</option>
                <option value="pdf">PDF Repository</option>
                <option value="jellyfin">Jellyfin</option>
              </select>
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
              className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200"
            >
              Add Source
            </button>
          </form>

          <div className="border border-neutral-800 rounded-2xl divide-y divide-neutral-900">
            {externalSources.length === 0 ? (
              <div className="p-6 text-center text-sm text-neutral-500">
                No external content sources configured.
              </div>
            ) : (
              externalSources.map((src) => (
                <div key={src.id} className="px-4 py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm text-white truncate">{src.name}</div>
                    <div className="text-xs text-neutral-500 truncate">
                      {src.sourceKind} · {src.baseUrl}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={async () => {
                        await saveExternalSource({ ...src, enabled: !src.enabled });
                        await onRefreshData();
                      }}
                      className={`h-8 px-3 rounded-full border text-xs ${
                        src.enabled
                          ? 'bg-white text-black border-white'
                          : 'border-neutral-800 text-neutral-400'
                      }`}
                    >
                      {src.enabled ? 'Enabled' : 'Disabled'}
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await deleteExternalSource(src.id);
                        await onRefreshData();
                      }}
                      className="p-2 text-neutral-400 hover:text-white"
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
            usersList.map((u) => (
              <div key={u.uid} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm text-white truncate">{u.displayName || u.email}</div>
                  <div className="text-xs text-neutral-500 truncate">
                    {u.email} · {u.status}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const nextStatus = u.status === 'active' ? 'suspended' : 'active';
                    await updateUserStatusAdmin(u.uid, nextStatus);
                    setUsersList(await fetchAllUsersAdmin());
                  }}
                  className="h-8 px-3 rounded-full border border-neutral-800 text-xs text-white hover:bg-neutral-900 shrink-0"
                >
                  {u.status === 'active' ? 'Suspend' : 'Activate'}
                </button>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
